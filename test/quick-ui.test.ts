// Petites tâches, côté page (Playwright + Chrome): le bouton « Rapide » partout où on lance une tâche, et une question dont
// l'agent a vu des actions refusées: on lui répond en les autorisant, ou sans.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, openTab, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { writePipeline, listRoles } from '../src/brains.ts';
import { parsePipelineText } from '../src/pipeline.ts';
import { validateProjectConf, writeProjectConf } from '../src/projectconf.ts';
import type { TaskSpec } from '../src/types.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = join(import.meta.dirname, '..', 'test-output');

const EQUIPE = [
  'name: equipe', 'repo: demo', 'steps:',
  '  - { id: task, type: input }',
  '  - { id: manager, type: agent, role: manager, node_cap: build, tools: [Read, Write], prompt: "STUB say Je découpe." }',
  '  - { id: devs, type: team, role: build, node_cap: build, agents: 2, tools: [Edit, Write, "Bash(git *)"] }',
  '  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, prompt: "STUB verdict e pass" }',
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: manager, label: "Découpe la demande.", handoff: { task: true } }',
  '  - { id: e2, from: manager, to: devs, label: "Fais ta partie." }',
  '  - { id: e3, from: devs, to: test, when: pass }',
  '  - { id: e4, from: test, to: review, when: pass }', '',
].join('\n');
// l'agent bute sur deux commandes refusées, puis demande quoi faire
const REFUS = [
  'name: refus', 'repo: demo', 'steps:',
  '  - { id: task, type: input }',
  '  - id: build', '    type: agent', '    role: build', '    node_cap: build', '    tools: [Edit]', '    prompt: |',
  '      STUB deny Bash(git merge origin/v3)', '      STUB deny Bash(git fetch origin)', '      STUB ask Je fusionne v3 dans ta branche ?|Oui, fusionne|Non, laisse',
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: build, label: "Fais la tâche.", handoff: { task: true } }',
  '  - { id: e2, from: build, to: review }', '',
].join('\n');

describe('petites tâches, côté page (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });
  const toast = async () => (await page.locator('#toast').textContent()) ?? '';
  const create = (title: string, o: Record<string, unknown> = {}) => call('POST', '/api/tasks', { project: 'demo', title, ...o });
  const until = (id: string, ok: (x: any) => boolean, what: string, ms = 20_000) => waitFor(async () => { const x = await call('GET', `/api/tasks/${id}`); return ok(x) ? x : null; }, ms, what);
  const openTask = async (id: string) => {
    await page.evaluate((x) => (window as any).__hub.hooks.openDrawer({ type: 'task', id: x }), id);
    await page.waitForSelector(`#drawer:not(.hidden) .td[data-tp="${id}"] .tp-title`);
  };
  const closeDrawer = async () => { await page.click('#drawer-x'); await page.waitForSelector('#drawer.hidden', { state: 'attached' }); };
  const snap = (pr: string) => t.hub.engine.snapshot(pr)!;
  /** Une tâche dont l'agent attend ta réponse, avec ses deux actions refusées. → sa session */
  const asked = async (title: string) => {
    const k = await create(title); await call('POST', `/api/tasks/${k.id}/launch`, { pipeline: 'demo/refus.yml' });
    const pr = (await until(k.id, (x) => !!x.pipelineRunId, 'lancée')).pipelineRunId as string;
    const r = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id=? AND state='waiting_human' AND waiting_for='question'`, pr), 20_000, 'question de l\'agent');
    return { task: k, pr, run: r.id };
  };
  /** La session qui a repris après cette réponse. */
  const after1 = (run: string) => waitFor(() => { const r = t.hub.runs.get(run)!; return r.resolved_by ? JSON.parse(t.hub.runs.get(r.resolved_by)!.task) as TaskSpec : null; }, 10_000, 'l\'agent reprend');

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 6 }, { id: 'qa-hub', caps: ['qa'], max_parallel: 2 }] });
    for (const [f, y] of [['equipe', EQUIPE], ['refus', REFUS]] as const) { assert.deepEqual(parsePipelineText(y).errors, [], f); writePipeline(t.sb.brains, `demo/${f}.yml`, y); }
    const v = validateProjectConf({ workflow: 'demo/equipe.yml' }, 'demo', { nodes: t.hub.nodes(), roles: listRoles(t.sb.brains), mcp: new Set(), pipelines: t.hub.pipelinesOf('demo') });
    assert.deepEqual(v.errors, []); writeProjectConf(t.sb.brains, v.conf!); t.hub.forgetConf('demo');
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    mkdirSync(SHOTS, { recursive: true });
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    await page.goto(base); await page.waitForSelector('#tabs button[data-tab=cockpit].active');
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('cockpit vide: « Rapide » à côté de « Lancer » (la demande tapée part chez un seul dev)', async () => {
    const inp = page.locator('#ck-launch-in'); await inp.waitFor();
    const quick = page.locator('#ck-launch-fast');
    assert.equal((await quick.textContent())?.trim(), 'Rapide'); assert.match((await quick.getAttribute('title')) ?? '', /un seul dev, puis ta relecture/);
    await inp.fill('Couleur du titre\nSTUB write titre.txt bleu\nSTUB commit titre'); await shot('30-rapide-cockpit.png');
    await quick.click();
    await waitFor(async () => /créée et lancée en rapide/.test(await toast()), 8000, 'le hub dit ce qui part');
    const k = t.hub.db.get<{ id: string }>(`SELECT id FROM tasks WHERE title='Couleur du titre'`)!;
    const pr = (await until(k.id, (x) => !!x.pipelineRunId, 'lancée')).pipelineRunId;
    assert.equal(snap(pr).fast, true); assert.deepEqual(snap(pr).skip, ['manager', 'test']);
    await until(k.id, (x) => x.status === 'review', 'arrivée à ta relecture');
  });

  it('panneau d\'une tâche: « Rapide » à côté de « Lancer », la phrase le dit, la ligne « Étapes » montre ce qui est sauté', async () => {
    const k = await create('Bouton plus grand', { description: 'STUB write b.txt 1\nSTUB commit b' }); await openTask(k.id);
    const st = page.locator('#drawer .td-state');
    assert.equal((await st.locator('[data-key="tp-launch"]').textContent())?.trim(), 'Lancer');
    const quick = st.locator('[data-key="tp-fast"]'); assert.equal((await quick.textContent())?.trim(), 'Rapide');
    assert.equal(await quick.evaluate((b) => b.classList.contains('primary')), false, '« Lancer » reste l\'action principale');
    assert.match((await st.textContent()) ?? '', /Petite tâche : « Rapide » la donne à un seul dev/);
    await shot('31-rapide-panneau.png');
    await quick.click();
    await waitFor(async () => /lancée en rapide/.test(await toast()), 8000, 'le hub dit ce qui part');
    const chips = page.locator('#drawer .td-prop', { hasText: 'Étapes' });
    await waitFor(async () => /lancement rapide/.test((await chips.textContent()) ?? ''), 10_000, 'la ligne « Étapes »');
    await until(k.id, (x) => x.status === 'review', 'arrivée à ta relecture'); await shot('32-rapide-relecture.png');
    await closeDrawer();
  });

  it('« À traiter »: la question montre les actions refusées; une option remplit la réponse; « Autoriser et répondre » les accorde', async () => {
    const q = await asked('Mettre à jour la branche');
    await page.click('#inbox-btn');
    const card = page.locator('#drawer .ibx-card[data-kind=question]'); await card.waitFor();
    assert.deepEqual((await card.locator('.apr-cmd').allTextContents()).sort(), ['git fetch origin', 'git merge origin/v3']);
    const yes = card.locator('[data-key$=":q:allow"]'); const no = card.locator('[data-key$=":q:send"]');
    assert.equal(await yes.textContent(), 'Autoriser et répondre'); assert.equal(await no.textContent(), 'Répondre sans autoriser');
    await shot('33-question-refus.png');
    // sans avoir choisi: rien ne part, il le dit
    await yes.click(); await waitFor(async () => /Choisis d'abord ta réponse/.test(await toast()), 5000, 'choisir d\'abord');
    assert.equal(t.hub.runs.get(q.run)!.state, 'waiting_human');
    await card.locator('button:text-is("Oui, fusionne")').click();
    assert.equal(await card.locator('.act-q .row input').inputValue(), 'Oui, fusionne'); assert.equal(t.hub.runs.get(q.run)!.state, 'waiting_human', 'une option n\'envoie rien toute seule');
    await yes.click();
    const task = await after1(q.run);
    assert.deepEqual([...(task.allowedTools ?? [])].sort(), ['Bash(git fetch origin)', 'Bash(git merge origin/v3)', 'Edit']); assert.match(task.prompt!, /Oui, fusionne/);
    await closeDrawer();
  });

  it('terminal du cockpit: la question et ses actions refusées; Entrée répond sans rien autoriser', async () => {
    const q = await asked('Rapprocher de v3');
    await openTab(page, 'cockpit');
    const box = page.locator('#ck-terms .act-q.asks'); await box.waitFor({ timeout: 15_000 });
    assert.ok(await box.locator('[data-key$=":q:allow"]').isVisible()); assert.ok(await box.locator('[data-key$=":q:send"]').isVisible());
    await shot('34-question-terminal.png');
    // un seul endroit où répondre: la question (l'invite du terminal est cachée), et rien n'y est masqué par les boutons
    const tw = page.locator('#ck-terms .tw', { has: page.locator('.act-q.asks') }); assert.equal(await tw.locator('.cmp-row').isVisible(), false); assert.equal(await tw.locator('.tw-status').isVisible(), false);
    const y = async (sel: string) => (await box.locator(sel).last().boundingBox())!;
    const cmd = await y('.apr-item'); const btns = await y('.ans'); assert.ok(cmd.y + cmd.height <= btns.y, 'les actions refusées se lisent au-dessus des boutons');
    const frame = (await tw.boundingBox())!; assert.ok(btns.y + btns.height <= frame.y + frame.height, 'la réponse et ses boutons sont entiers dans le terminal');
    const inp = box.locator('.row input'); await inp.fill('Laisse tomber, continue sans.'); await inp.press('Enter');
    const task = await after1(q.run);
    assert.deepEqual(task.allowedTools, ['Edit'], 'Entrée n\'accorde rien'); assert.match(task.prompt!, /Laisse tomber/); assert.match(task.prompt!, /restent refusées/);
  });

  it('aucune erreur dans la page', () => assert.deepEqual(errors, []));
});
