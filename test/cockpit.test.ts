import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parse } from 'yaml';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, openTab, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { writePipeline, listRoles } from '../src/brains.ts';
import { validateProjectConf, writeProjectConf } from '../src/projectconf.ts';
import { seedDemoApps } from '../src/apps.ts';
import { DEMO_PIPELINE } from '../src/demo-pipeline.ts';
import { parsePipelineText } from '../src/pipeline.ts';
import { PKG_ROOT } from '../src/install.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = join(PKG_ROOT, 'test-output');
const XSS = '<img src=x onerror="window.__xss=1">';
// second projet: un workflow valide suffit pour qu'il apparaisse dans le sélecteur de projet
const OTHER = [
  'name: x', 'repo: other', 'steps:',
  '  - { id: task, type: input }',
  '  - { id: build, type: agent, role: build, node_cap: build, tools: [Edit] }',
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: build, label: "Fais la tâche." }',
  '  - { id: e2, from: build, to: review }', '',
].join('\n');
// une petite équipe: le faux manager découpe en deux parties, deux devs y travaillent en même temps (10 s chacun).
// Le découpage tient sur une ligne de directive: ses retours à la ligne y sont écrits \u000a (le faux claude change « \n »)
const part = (id: string) => ({ id, title: `Partie ${id}`, details: `STUB sleep 10\nSTUB write part-${id}.txt ${id}\nSTUB commit Partie ${id}` });
const TEAM = [
  'name: equipe', 'repo: demo', 'steps:',
  '  - { id: task, type: input }',
  '  - id: manager', '    type: agent', '    role: manager', '    node_cap: build', '    tools: [Read, Write]', '    prompt: |',
  `      STUB write .hub/tasks.json ${JSON.stringify({ tasks: [part('a'), part('b')] }).replace(/\\n/g, '\\u000a')}`,
  '  - { id: devs, type: team, role: build, node_cap: build, agents: 2, tools: [Edit, Write, "Bash(git *)"] }',
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: manager, label: "Découpe la demande.", handoff: { task: true } }',
  '  - { id: e2, from: manager, to: devs, label: "Fais ta partie." }',
  '  - { id: e3, from: devs, to: review, when: pass }', '',
].join('\n');

/** Clarté approchée d'une couleur calculée (0 = noir, 1 = blanc): rgb(), rgba() ou oklch(). */
function lightness(c: string): number {
  let m = /^oklch\(\s*([\d.]+)(%?)/.exec(c); if (m) return Number(m[1]) / (m[2] ? 100 : 1);
  m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(c);
  if (m) return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
  throw new Error(`couleur illisible: ${c}`);
}

describe('cockpit du projet (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const shot = (name: string) => page.screenshot({ path: join(SHOTS, `cockpit-${name}.png`) });
  const tab = (id: string) => openTab(page, id);
  // l'API du hub, appelée comme l'interface (JSON obligatoire sur tout ce qui modifie)
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const teamFile = () => join(t.sb.brains, 'projects', 'demo', 'team.yml');
  const devWorkers = () => { try { return Number(parse(readFileSync(teamFile(), 'utf8'))?.dev?.workers); } catch { return NaN; } };
  const hasClass = async (sel: string, cls: string) => ((await page.locator(sel).getAttribute('class')) ?? '').split(/\s+/).includes(cls);
  // l'élément qui a le focus: ses attributs utiles et, pour un champ, son texte et la place du curseur
  const focused = () => page.evaluate(() => {
    const a = document.activeElement as HTMLElement & { value?: string; selectionStart?: number | null };
    return { id: a?.id || '', key: a?.getAttribute('data-key') || '', task: a?.getAttribute('data-task') || '', label: a?.getAttribute('aria-label') || '',
      text: (a?.textContent || '').trim(), value: a?.value, caret: a?.selectionStart, col: a?.closest('.mb-col')?.getAttribute('data-status') || '' };
  });
  let launched = ''; let kbd = '';                             // la tâche lancée au début, la carte déplacée au clavier

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 2 }, { id: 'qa-hub', caps: ['qa'], max_parallel: 3 }] });
    writePipeline(t.sb.brains, 'demo/demo-live.yml', DEMO_PIPELINE);
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    mkdirSync(SHOTS, { recursive: true });
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} ${m.location().url}`); });
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('à l\'ouverture: le cockpit du projet, avec un terminal vide tant qu\'aucun agent ne travaille', async () => {
    await page.goto(base);
    await page.waitForSelector('#tabs button[data-tab=cockpit].active');
    await page.waitForSelector('#ck[data-p=demo] #ck-terms .tw.empty');
    assert.equal(await page.locator('#ck-terms .tw[data-key]').count(), 0, 'aucun terminal d\'agent');
    assert.equal(await page.locator('#ck-terms .tw.empty .tw-name').textContent(), 'claude — demo');
    assert.match((await page.locator('#ck-terms .tw.empty').textContent()) ?? '', /Aucun agent ne travaille en ce moment/);
    assert.equal(await page.locator('#proj-btn b').textContent(), 'demo', 'le projet actif est en haut de la barre latérale');
    await shot('1-vide');
  });

  it('le terminal vide a la forme d\'un terminal: sa barre de titre est en haut du cadre',
    async () => {
      const gap = await page.evaluate(() => {
        const tw = document.querySelector('#ck-terms .tw.empty') as HTMLElement; const bar = tw.querySelector('.tw-bar') as HTMLElement;
        return Math.round(bar.getBoundingClientRect().top - tw.getBoundingClientRect().top);
      });
      assert.ok(gap <= 2, `barre de titre décalée de ${gap} px sous le bord du terminal`);
    });

  it('tâche lancée: son terminal apparaît, passe en attente à la question de l\'agent, et la réponse tapée dans le terminal le relance', async () => {
    const task = await call('POST', '/api/tasks', { project: 'demo', title: `Page contact ${XSS}`, description: 'Un formulaire simple.' });
    launched = task.id;
    await call('POST', `/api/tasks/${task.id}/launch`, { pipeline: 'demo/demo-live.yml' });
    // l'agent build occupe la place « Dev 1 »: son terminal DEV-1 s'ouvre tout seul
    const sel = '#ck-terms .tw[data-key="dev:1"]'; const term = page.locator(sel);
    await term.waitFor({ timeout: 15_000 });
    assert.equal(await term.locator('.tw-name').textContent(), 'DEV-1');
    assert.equal(await page.locator('#ck-terms .tw.empty').count(), 0, 'le terminal vide a disparu');
    // la question: bord rouge pointillé (s-wait), la question et ses options sous le fil
    await page.waitForSelector(`${sel}.s-wait`, { timeout: 20_000 });
    await term.locator('.tw-acts .act-q .q').waitFor();
    assert.match((await term.locator('.tw-acts .act-q .q').textContent()) ?? '', /Quelle couleur pour le bouton d'envoi/);
    for (const o of ['bleu', 'vert']) assert.ok(await term.locator(`.tw-acts button:text-is("${o}")`).isVisible(), `option « ${o} » visible`);
    assert.equal(await term.locator('.composer').getAttribute('data-mode'), 'answer', 'l\'invite sert à répondre');
    assert.match((await term.locator('.tw-status').textContent()) ?? '', /Te pose une question/);
    // la barre latérale, la carte du workflow et « À traiter » le signalent aussi
    await page.waitForSelector('#side-team .tt-row.s-wait[data-agent="dev:1"]');
    await page.waitForSelector('#ck-flow-body .fs.attn[data-node=dev-hub]');
    await waitFor(async () => (await page.locator('#inbox-count').textContent()) === '1', 8000, 'badge « À traiter » à 1');
    // titre hostile: affiché comme du texte, jamais interprété
    assert.equal(await page.locator('#ck img, #ck script, #side-team img').count(), 0);
    assert.equal(await page.evaluate(() => (window as any).__xss), undefined);
    await shot('2-question');

    const waiting = (await term.getAttribute('data-run'))!;
    assert.equal(t.hub.runs.get(waiting)?.state, 'waiting_human');
    await term.locator('.cmp-in').fill('vert foncé');
    await term.locator('.cmp-in').press('Enter');
    // l'agent reprend: le terminal quitte l'attente et montre ta réponse comme un tour de la session
    await waitFor(async () => !(await hasClass(sel, 's-wait')), 15_000, 'le terminal n\'attend plus');
    const child = t.hub.runs.get(waiting)?.resolved_by;
    assert.ok(child, 'la session est reprise');
    assert.match(JSON.parse(t.hub.runs.get(child)!.task).prompt, /vert foncé/, 'la réponse arrive à l\'agent');
    await waitFor(async () => (await term.locator('.tw-body .cc-turn.me').allTextContents()).join(' ').includes('vert foncé'), 10_000, 'réponse visible dans le terminal');
    await waitFor(async () => (await page.locator('#side-team .tt-row.s-wait').count()) === 0, 8000, 'plus personne n\'attend dans la barre latérale');
    // la suite du workflow tourne jusqu'à ta relecture: la tâche passe « À relire », aussi dans le petit tableau du cockpit
    await waitFor(async () => (await call('GET', `/api/tasks/${task.id}`)).status === 'review', 40_000, 'tâche « À relire »');
    await page.waitForSelector(`#ck-board .mb-col[data-status=test] .tk[data-task="${task.id}"]:has-text("relire")`, { timeout: 10_000 });
    await shot('2b-reponse');
  });

  it('« À traiter »: ce que tu tapes (commentaire de relecture) survit aux rafraîchissements et au flux du hub: focus, curseur et texte', async () => {
    await page.click('#inbox-btn');
    const ta = page.locator('#drawer .item[data-kind=gate] textarea');
    await ta.waitFor();
    await ta.click(); await page.keyboard.type('le bouton déborde');
    await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft');
    const key = await ta.getAttribute('data-key');
    assert.ok(key, 'le champ a une clé stable');
    // un rafraîchissement, un événement du hub (la tâche touchée), « À traiter » qui change (le tiroir est redessiné),
    // puis le rafraîchissement périodique (l'élément ajouté repart: encore un redessin)
    await page.evaluate(() => (window as any).__hub.hooks.refresh());
    await call('PATCH', `/api/tasks/${launched}`, { description: 'Un formulaire simple.' });
    await page.waitForTimeout(800);
    // un workflow bloqué ajouté à la main, que le hub ne connaît pas: « À traiter » demande ses étapes (pour nommer celle qui
    // bloque); la réponse est donnée ici, sinon le hub répond 404 (une erreur de chargement dans la console)
    const fake = '**/api/pipeline-runs/p_test';
    await page.route(fake, (r) => r.fulfill({ json: { id: 'p_test', pipeline: 'test', state: 'stuck', steps: [] } }));
    await page.evaluate(() => { const S = (window as any).__hub; S.state.inbox = [...S.state.inbox, { type: 'stuck', pipelineRunId: 'p_test', pipeline: 'test', reason: 'pour le test' }]; S.hooks.render(); });
    await page.waitForSelector('#drawer .item[data-kind=stuck]');
    await page.waitForSelector('#drawer .item[data-kind=stuck]', { state: 'detached', timeout: 10_000 });
    await page.unroute(fake);
    const f = await focused();
    assert.deepEqual([f.key, f.value, f.caret], [key, 'le bouton déborde', 15], 'même champ, même texte, curseur au même endroit');
    await page.keyboard.type('!!');
    assert.equal(await ta.inputValue(), 'le bouton débor!!de', 'la frappe continue là où elle était');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#drawer.hidden', { state: 'attached' });
  });

  it('petit tableau du cockpit: Alt+Flèche déplace la carte tout de suite, le focus la suit, et le tableau reste à jour avec le focus dedans', async () => {
    const k = await call('POST', '/api/tasks', { project: 'demo', title: 'Carte au clavier' }); kbd = k.id;
    const card = page.locator(`#ck-board .tk[data-task="${k.id}"]`);
    await page.waitForSelector(`#ck-board .mb-col[data-status=todo] .tk[data-task="${k.id}"]`, { timeout: 10_000 });
    await card.focus();
    await page.keyboard.press('Alt+ArrowRight');
    // sans attendre le hub: la carte est déjà dans « En cours », et c'est toujours elle qui a le focus
    assert.deepEqual([(await focused()).task, (await focused()).col], [k.id, 'doing']);
    await waitFor(async () => (await call('GET', `/api/tasks/${k.id}`)).status === 'doing', 8000, 'statut « En cours » enregistré');
    // un changement venu d'ailleurs: le tableau se redessine avec le focus dedans, sans le perdre
    await call('PATCH', `/api/tasks/${k.id}`, { title: 'Carte au clavier, renommée' });
    await waitFor(async () => (await card.locator('.tk-title').textContent()) === 'Carte au clavier, renommée', 8000, 'titre à jour dans le petit tableau');
    assert.deepEqual([(await focused()).task, (await focused()).col], [k.id, 'doing']);
  });

  it('panneau d\'une tâche: il suit les changements faits ailleurs, sauf pendant que tu écris dedans', async () => {
    await page.click(`#ck-board .tk[data-task="${kbd}"]`);
    await page.waitForSelector('#drawer:not(.hidden) .tp-title');
    assert.equal((await focused()).id, 'drawer-title', 'le focus entre dans le tiroir, sur son titre');
    await call('PATCH', `/api/tasks/${kbd}`, { title: 'Carte au clavier (vue en direct)' });
    await waitFor(async () => (await page.inputValue('#drawer .tp-title')) === 'Carte au clavier (vue en direct)', 8000, 'le panneau suit le titre changé ailleurs');
    assert.equal((await focused()).id, 'drawer-title', 'le focus reste sur le titre du tiroir');
    // tu écris la description (« Ajoute une description… » ouvre son champ): le panneau ne bouge plus (même champ, même texte, focus gardé)
    await page.click('#drawer [data-key="tp-desc-add"]'); await page.click('#drawer .tp-desc'); await page.keyboard.type('Une note');
    await page.evaluate(() => { (document.querySelector('#drawer .tp-desc') as any).__mine = 1; });
    await call('PATCH', `/api/tasks/${kbd}`, { priority: 'high' });
    await page.evaluate(() => (window as any).__hub.hooks.refresh()); await page.waitForTimeout(1500);
    assert.deepEqual(await page.evaluate(() => { const d = document.querySelector('#drawer .tp-desc') as any; return [!!d.__mine, d.value, document.activeElement === d]; }), [true, 'Une note', true]);
    // la priorité: son menu (« Priorité : haute. Changer la priorité »)
    const prio = async () => (await page.getAttribute('#drawer [data-key="tp-prio-p"]', 'aria-label')) ?? '';
    assert.doesNotMatch(await prio(), /^Priorité : haute\b/, 'pas encore redessiné');
    // fini d'écrire (le focus passe sur un bouton): la description est enregistrée et le panneau se met à jour
    await page.focus('#drawer [data-key="tp-more"]');
    await waitFor(async () => /^Priorité : haute\b/.test(await prio()), 8000, 'priorité à jour dans le panneau');
    await waitFor(async () => (await call('GET', `/api/tasks/${kbd}`)).description === 'Une note', 8000, 'description enregistrée');
    await waitFor(async () => ((await page.textContent('#drawer .td-desc-view')) ?? '').includes('Une note'), 8000, 'description affichée après le redessin');
    assert.equal((await focused()).key, 'tp-more', 'le focus reste sur le même bouton');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#drawer.hidden', { state: 'attached' });
  });

  it('Échap ferme une seule couche (menu ou fenêtre, puis tiroir), et le focus revient à ce qui l\'avait ouverte, même redessiné', async () => {
    await page.focus('#inbox-btn'); await page.keyboard.press('Enter');
    await page.waitForSelector('#drawer:not(.hidden) .item');
    await page.click('#proj-btn'); await page.waitForSelector('#proj-menu');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#proj-menu').count(), 0, 'le menu des projets est fermé');
    assert.ok(!(await hasClass('#drawer', 'hidden')), 'le tiroir reste ouvert');
    assert.equal((await focused()).id, 'proj-btn', 'focus sur le bouton du menu');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#drawer.hidden', { state: 'attached' });
    assert.equal((await focused()).id, 'inbox-btn', 'focus sur le bouton qui avait ouvert le tiroir');
    // une fenêtre de confirmation par-dessus le panneau d'une tâche, et le petit tableau redessiné pendant ce temps
    await page.locator(`#ck-board .tk[data-task="${kbd}"]`).focus(); await page.keyboard.press('Enter');
    await page.waitForSelector('#drawer:not(.hidden) .tp-title');
    await page.evaluate(() => { document.querySelectorAll('#ck-board .tk').forEach((c) => { (c as any).__old = 1; }); (window as any).__hub.hooks.render(); });
    // « Supprimer la tâche… » est dans son menu « ⋯ »
    await page.click('#drawer [data-key="tp-more"]');
    await page.click('[role=menu] [role=menuitem]:has-text("Supprimer la tâche")');
    await page.waitForSelector('#modal:not(.hidden) #confirm-cancel');
    await page.keyboard.press('Escape');
    assert.ok(await hasClass('#modal', 'hidden'), 'la fenêtre est fermée');
    assert.ok(!(await hasClass('#drawer', 'hidden')), 'le tiroir reste ouvert');
    assert.equal((await focused()).key, 'tp-more', 'focus sur le bouton qui avait ouvert la fenêtre (son menu « ⋯ »)');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#drawer.hidden', { state: 'attached' });
    assert.deepEqual(await page.evaluate(() => { const a = document.activeElement as any; return [a.getAttribute('data-task'), !!a.__old]; }), [kbd, false], 'la carte redessinée a le focus');
    assert.equal((await call('GET', `/api/tasks/${kbd}`)).title, 'Carte au clavier (vue en direct)', 'rien n\'a été supprimé');
  });

  it('fenêtre: une sélection relâchée sur le fond ne la ferme pas; un clic sur le fond la ferme et rend le focus au bouton', async () => {
    const btn = page.getByRole('button', { name: 'Tâche', exact: true });
    await btn.click();
    const inp = page.locator('#modal:not(.hidden) input').first();
    await inp.waitFor(); await inp.fill('Un titre assez long pour être sélectionné à la souris');
    const r = (await inp.boundingBox())!;
    await page.mouse.move(r.x + r.width - 10, r.y + r.height / 2); await page.mouse.down();
    await page.mouse.move(8, 8, { steps: 6 }); await page.mouse.up();             // relâché sur le fond, hors de la fenêtre
    assert.ok(!(await hasClass('#modal', 'hidden')), 'la fenêtre reste ouverte');
    await page.mouse.click(8, 8);
    await page.waitForSelector('#modal.hidden', { state: 'attached' });
    assert.equal((await focused()).text, 'Tâche', 'focus rendu au bouton « Tâche »');
  });

  it('Tâches: ajout rapide (Entrée), glisser la carte vers « En cours » (statut enregistré), un clic ouvre son panneau', async () => {
    await tab('tasks');
    await page.waitForSelector('.kb-col[data-status=todo] .tk-new-in[data-s=todo]');
    assert.equal(await page.evaluate(() => location.hash), '#tasks', 'la page ouverte est gardée dans l\'adresse');
    // la tâche lancée plus haut est « À relire », son titre hostile reste du texte
    assert.ok(((await page.locator('.kb-col[data-status=review] .tk-title').allTextContents()).join('\n')).includes(XSS));
    assert.equal(await page.locator('.kanban img, .kanban script').count(), 0);
    const title = 'Ajouter un pied de page';
    await page.fill('.tk-new-in[data-s=todo]', title);
    await page.press('.tk-new-in[data-s=todo]', 'Enter');
    const task = await waitFor(async () => (await call('GET', '/api/tasks?project=demo')).items.find((x: any) => x.title === title), 8000, 'tâche créée');
    assert.equal(task.status, 'todo');
    const card = page.locator(`.tk[data-task="${task.id}"]`);
    await page.waitForSelector(`.kb-col[data-status=todo] .tk[data-task="${task.id}"]`);
    assert.equal(await card.locator('.tk-title').textContent(), title);
    assert.equal(await page.inputValue('.tk-new-in[data-s=todo]'), '', 'le champ est vidé');
    await page.waitForTimeout(400);                                                  // laisse passer le rafraîchissement déclenché par la création
    await card.dragTo(page.locator('.kb-col[data-status=doing] .kb-list'));
    // « En cours » demande: lancer le workflow ou juste déplacer la carte
    await page.click('#modal:not(.hidden) #tk-launch-move');
    await waitFor(async () => (await call('GET', `/api/tasks/${task.id}`)).status === 'doing', 8000, 'statut « En cours » enregistré');
    await page.waitForSelector(`.kb-col[data-status=doing] .tk[data-task="${task.id}"]`);
    await shot('3-taches');
    await page.waitForTimeout(450);                  // un clic dans les 400 ms qui suivent un glisser est ignoré (la fin du geste)
    await page.click(`.tk[data-task="${task.id}"]`);
    await page.waitForSelector('#drawer:not(.hidden) .tp-title');
    assert.equal(await page.inputValue('#drawer .tp-title'), title);
    assert.equal(await page.locator('#drawer h2 .wt').textContent(), `${task.key} · ${title}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#drawer.hidden', { state: 'attached' });
  });

  it('Réglages du projet: cartes DEV, TEST, SÉCURITÉ, Hébergement; « + » sur les devs puis Enregistrer écrit team.yml', async () => {
    await tab('settings');
    await page.reload();                                       // page toute neuve (le test suivant: une page ouverte depuis un moment)
    await page.waitForSelector('#tabs button[data-tab=settings].active');
    await page.waitForSelector('.page.settings[data-p=demo]');
    for (const k of ['dev', 'test', 'security', 'host']) assert.ok(await page.locator(`.page.settings [data-team=${k}]`).isVisible(), `carte ${k}`);
    assert.ok(!existsSync(teamFile()), 'pas encore de réglages');
    assert.ok(await page.isDisabled('#set-save'), 'rien à enregistrer au départ');
    const dev = page.locator('.page.settings [data-team=dev]');
    const n = Number(await dev.locator('.stp-v').textContent());
    await dev.getByRole('button', { name: 'Nombre de devs : plus' }).click();
    assert.equal(await dev.locator('.stp-v').textContent(), String(n + 1));
    await page.waitForSelector('#set-save:not([disabled])', { timeout: 3000 });
    await page.click('#set-save');
    await waitFor(() => devWorkers() === n + 1, 8000, `team.yml avec ${n + 1} devs`);
    assert.deepEqual(parse(readFileSync(teamFile(), 'utf8')).dev.servers, ['dev-hub']);
    await waitFor(async () => /Enregistré dans les Brains/.test((await page.locator('#set-bar').textContent()) ?? ''), 8000, 'barre « enregistré »');
    assert.ok(await page.isDisabled('#set-save'));
    // l'équipe de la barre latérale suit: un dev de plus
    await waitFor(async () => (await page.locator('#side-team [data-group=dev] .tt-row[data-agent^="dev:"]').count()) === n + 1, 8000, 'un dev de plus dans l\'équipe');
    await shot('4-reglages');
  });

  it('Réglages du projet: une modification faite après le rafraîchissement automatique s\'enregistre aussi',
    async () => {
      await page.reload();
      await page.waitForSelector('.page.settings[data-p=demo]');
      // l'utilisateur prend son temps: le rafraîchissement périodique relit les réglages du projet
      await page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/api/projects/demo/settings'), { timeout: 20_000 });
      await page.waitForTimeout(300);
      const dev = page.locator('.page.settings [data-team=dev]');
      const n = Number(await dev.locator('.stp-v').textContent());
      await dev.getByRole('button', { name: 'Nombre de devs : plus' }).click();
      assert.equal(await dev.locator('.stp-v').textContent(), String(n + 1));
      await page.waitForSelector('#set-save:not([disabled])', { timeout: 3000 });
      await page.click('#set-save');
      await waitFor(() => devWorkers() === n + 1, 8000, `team.yml avec ${n + 1} devs`);
    });

  it('tâche d\'équipe: son panneau montre chaque agent qui y travaille, une ligne et un terminal chacun (comme la carte)', async () => {
    assert.deepEqual(parsePipelineText(TEAM).errors, []);
    writePipeline(t.sb.brains, 'demo/equipe.yml', TEAM);
    const task = await call('POST', '/api/tasks', { project: 'demo', title: 'Travail d\'équipe' });
    await call('POST', `/api/tasks/${task.id}/launch`, { pipeline: 'demo/equipe.yml' });
    await tab('tasks');
    // les deux devs travaillent en même temps: deux avatars sur la carte
    await page.waitForSelector(`.tk[data-task="${task.id}"] .tk-avs .tk-av:nth-child(2)`, { timeout: 30_000 });
    await page.click(`.tk[data-task="${task.id}"]`);
    await page.waitForSelector('#drawer:not(.hidden) .tp-agent');
    const rows = await page.locator('#drawer .tp-agent').evaluateAll((els) => els.map((e) => [e.querySelector('b')?.textContent ?? '', e.querySelectorAll('button').length]));
    assert.equal(rows.length, 2, `une ligne par agent: ${JSON.stringify(rows)}`);
    for (const [who, n] of rows) { assert.match(String(who), /^Dev \d+ · dev-hub$/); assert.equal(n, 1, 'son bouton « Voir la console »'); }
    assert.equal(await page.locator('#drawer .tp-agent button:has-text("Voir la console")').count(), 2);
    await shot('3b-equipe');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#drawer.hidden', { state: 'attached' });
  });

  it('changer de projet: le hub enregistre le contexte du projet quitté (projects/demo/context.md)', async () => {
    assert.deepEqual(parsePipelineText(OTHER).errors, []);
    writePipeline(t.sb.brains, 'other/x.yml', OTHER);
    const ctx = join(t.sb.brains, 'projects', 'demo', 'context.md');
    rmSync(ctx, { force: true });                              // au cas où une fin de workflow l'aurait déjà écrit
    await tab('cockpit');
    await page.reload();
    await page.waitForSelector('#ck[data-p=demo]');
    await page.click('#proj-btn');
    await page.waitForSelector('#proj-menu [data-project=other]');
    assert.equal(await page.locator('#proj-menu [data-project=demo]').getAttribute('aria-current'), 'true', 'le projet actif est marqué');
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/projects/demo/memory'));
    await page.click('#proj-menu [data-project=other]');
    assert.equal((await (await saved).json()).changed, true, 'le hub a écrit le contexte');
    const text = await waitFor(() => existsSync(ctx) && readFileSync(ctx, 'utf8'), 8000, 'context.md écrit');
    assert.match(text, /^# Contexte du projet demo/);
    assert.match(text, /Ajouter un pied de page/, 'les tâches en cours y sont');
    assert.match(text, /demo\/demo-live\.yml/, 'les workflows y sont');
    await page.waitForSelector('#ck[data-p=other] #ck-terms .tw.empty');
    assert.equal(await page.locator('#proj-btn b').textContent(), 'other');
    assert.equal(await page.locator('#ck-terms .tw.empty .tw-name').textContent(), 'claude — other');
    assert.equal(await page.evaluate(() => localStorage.getItem('hubProject')), 'other', 'le choix est gardé dans le navigateur');
    await shot('5-projet');
  });

  it('thème clair: la page passe au clair, les terminaux restent sombres; aucune erreur de page', async () => {
    // retour sur demo: ses terminaux d'agents (ou le terminal vide) sont là
    await page.click('#proj-btn'); await page.click('#proj-menu [data-project=demo]');
    await page.waitForSelector('#ck[data-p=demo] #ck-terms .tw-body');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
    await page.click('#theme-btn');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
    const body = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    assert.ok(lightness(body) > 0.8, `la page est claire (${body})`);
    const terms = await page.$$eval('#ck-terms .tw-body', els => els.map(e => getComputedStyle(e).backgroundColor));
    assert.ok(terms.length > 0, 'au moins un terminal');
    for (const c of terms) assert.ok(lightness(c) < 0.15, `terminal sombre en thème clair (${c})`);
    await page.waitForTimeout(300);                            // fin des transitions des boutons avant la capture
    await shot('6-clair');
    await page.click('#theme-btn');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
    assert.deepEqual(errors, []);
  });
});

describe('HÉBERGEMENT en direct: les applications du projet dans la colonne de gauche (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>; let prId = '';
  const errors: string[] = [];
  const PILE = 'name: pile\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: b, type: agent, role: build, node_cap: build, prompt: "STUB sleep 60" }\nedges:\n  - { from: task, to: b }\n';
  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 2 }, { id: 'docker-vm', caps: ['docker'], max_parallel: 1 }] });
    // réglages du projet: trois applications sur la VM Docker
    const v = validateProjectConf({ hosts: [{ node: 'docker-vm', mode: 'test-host' }], apps: [{ name: 'site', server: 'docker-vm' }, { name: 'api', server: 'docker-vm' }, { name: 'blog', server: 'docker-vm' }] },
      'demo', { nodes: t.hub.nodes(), roles: listRoles(t.sb.brains), mcp: new Set(), pipelines: [] });
    assert.deepEqual(v.errors, []); writeProjectConf(t.sb.brains, v.conf!); t.hub.forgetConf('demo');
    // un workflow au travail (un dev, une minute); son équipe a lancé site et api sur la VM (faux docker, comme la démo)
    prId = await t.hub.engine.start(PILE, 'Lance la pile');
    await waitFor(() => t.hub.db.get(`SELECT id FROM runs WHERE pipeline_run_id=? AND state='running'`, prId), 20_000, 'agent au travail');
    seedDemoApps(t.sb.stubState, prId);
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    mkdirSync(SHOTS, { recursive: true });
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} ${m.location().url}`); });
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('chaque app dit si elle est en ligne et qui s\'en sert; le clic ouvre son tiroir avec ses conteneurs, puis le terminal de l\'agent', async () => {
    await page.goto(base);
    const site = page.locator('#side-team .tt-app[data-app=site]');
    await waitFor(async () => ((await site.locator('.sub').textContent({ timeout: 500 }).catch(() => '')) ?? '').startsWith('en ligne'), 20_000, 'site en ligne dans la colonne');
    assert.equal(await site.locator('.sub').textContent(), 'en ligne · utilisée par Dev 1');
    assert.match((await site.getAttribute('class')) ?? '', /\bapp-online\b/);
    assert.match((await site.getAttribute('aria-label')) ?? '', /^Application site sur docker-vm : en ligne, utilisée par Dev 1 \(workflow pile/);
    assert.equal(await page.locator('#side-team .tt-app[data-app=api] .sub').textContent(), 'en ligne · utilisée par Dev 1');
    assert.equal(await page.locator('#side-team .tt-app[data-app=blog] .sub').textContent(), 'pas encore lancée');
    assert.match((await page.locator('#side-team .tt-app[data-app=blog]').getAttribute('class')) ?? '', /\bapp-absent\b/);
    assert.equal(await page.locator('#side-team [data-group=host] .tt-h .n').textContent(), '2 en ligne');
    await site.click();
    await page.waitForSelector('#drawer .app-pane');
    assert.equal(await page.locator('#drawer-title .wt').textContent(), 'Application « site »');
    assert.equal(await page.locator('#drawer .app-pill').textContent(), 'en ligne');
    assert.deepEqual(await page.locator('#drawer table.app-ctrs tbody td.app-cn').allTextContents(), [`hub-${prId}-site-1`]);
    assert.match((await page.locator('#drawer table.app-ctrs tbody tr').textContent()) ?? '', /nginx:alpine.*en marche.*8080 → 80/);
    assert.match((await page.locator('#drawer .app-used').textContent()) ?? '', /Workflow pile/);
    assert.equal(await page.locator('#drawer .app-ag .app-ag-n').textContent(), 'Dev 1 · dev-hub');
    assert.ok(await page.locator('#drawer [data-key=app-stop]').isVisible(), 'un seul propriétaire: « Arrêter » dans les actions');
    await page.screenshot({ path: join(SHOTS, 'cockpit-apps.png') });
    // l'agent qui s'en sert: son terminal, mis en avant dans le cockpit
    await page.click('#drawer .app-ag');
    await page.waitForSelector('#ck-terms .tw.focus[data-key="dev:1"]');
    assert.ok(await page.locator('#drawer').isHidden(), 'tiroir fermé');
    await page.waitForSelector('#side-team .tt-row.on[data-agent="dev:1"]');
    assert.deepEqual(errors, []);
  });

  it('le point d\'état reste aligné sur celui des agents, avec ou sans mesures (app pas encore lancée)', async () => {
    const right = (sel: string) => page.locator(`${sel} .tt-dot`).evaluate(e => Math.round(e.getBoundingClientRect().right));
    // site: ses mesures arrivent par le flux en direct (faux « docker stats »); blog: aucune
    await waitFor(async () => ((await page.locator('#side-team .tt-app[data-app=site] .app-st').textContent()) ?? '').includes('Mio'), 15_000, 'mesures de site');
    assert.equal(await page.locator('#side-team .tt-app[data-app=blog] .app-st').textContent(), '');
    const agent = await right('#side-team .tt-row[data-agent="dev:1"]');
    assert.equal(await right('#side-team .tt-app[data-app=site]'), agent, 'app avec mesures');
    assert.equal(await right('#side-team .tt-app[data-app=blog]'), agent, 'app sans mesures');
  });

  it('nouvelles mesures du flux en direct: le nom de la ligne (lecteur d\'écran) dit les mêmes valeurs que son texte', async () => {
    // une série de mesures « docker-live » comme celles du hub, peinte sur place (sans redessin de la colonne)
    const got = await page.evaluate(async (id) => {
      const path = '/apps.js'; const m = await import(path);
      m.onAppsLive({ host: 'docker-vm', stats: [{ name: `hub-${id}-site-1`, cpu: '12.5%', mem: '100MiB / 2GiB' }, { name: `hub-${id}-api-1`, cpu: '1.35%', mem: '58.2MiB / 2GiB' }] });
      const row = document.querySelector('#side-team .tt-app[data-app=site]')!;
      return { text: row.querySelector('.app-st')!.textContent, label: row.getAttribute('aria-label') ?? '' };
    }, prId);
    assert.equal(got.text, '12,5 % · 100 Mio');
    assert.match(got.label, /^Application site sur docker-vm : en ligne, .*\. En direct : processeur 12,5 %, mémoire 100 Mio\. Ouvre le détail\.$/);
  });

  it('« Arrêter »: la confirmation dit tout ce qui sera effacé (les autres conteneurs, les données); Annuler ne touche à rien', async () => {
    await page.click('#side-team .tt-app[data-app=site]');
    await page.waitForSelector('#drawer .app-pane');
    await page.click('#drawer [data-key=app-stop]');
    await page.waitForSelector('#confirm-ok');
    try {
      const text = (await page.locator('#modal').textContent()) ?? '';
      assert.match(text, /TOUS les conteneurs du workflow pile \(DEMO-\d+\) sur docker-vm, pas seulement « site »/);
      assert.match(text, /Leurs données \(volumes\) et leurs réseaux sont effacés aussi\./, 'docker-host.sh « stop » supprime aussi les volumes de la pile');
      assert.doesNotMatch(text, /Il travaille encore/, 'un workflow, une session ou une relecture: pas de « il »');
      assert.deepEqual((await page.locator('#modal .app-stop-list li').allTextContents()).sort(), [`hub-${prId}-api-1`, `hub-${prId}-site-1`]);
    } finally { await page.click('#confirm-cancel'); }            // même en échec: la fenêtre ne bloque pas les tests suivants
    await page.waitForSelector('#modal.hidden', { state: 'attached' });
    assert.ok(JSON.parse(readFileSync(join(t.sb.stubState, 'docker.json'), 'utf8')).containers.some((x: { Name: string }) => x.Name === `/hub-${prId}-site-1`), 'rien n\'est arrêté');
    await page.click('#drawer-x');
  });

  it('« Voir le workflow » depuis la page Projets: le workflow de l\'app s\'ouvre, pas la liste des projets', async () => {
    writePipeline(t.sb.brains, 'demo/pile.yml', PILE);                  // son fichier dans Brains (le workflow lancé)
    await openTab(page, 'canvas');
    await waitFor(() => page.evaluate(() => ((window as unknown as { __hub: { state: { pipelines: { id: string }[] } } }).__hub.state.pipelines || []).some(x => x.id === 'demo/pile.yml')), 15_000, 'workflow connu de l\'interface');
    await page.click('#side-team .tt-app[data-app=site]');
    await page.waitForSelector('#drawer .app-pane');
    await page.click(`#drawer [data-key="app-wf:${prId}"]`);
    await waitFor(() => page.evaluate(id => (window as unknown as { __hub: { runId: string } }).__hub.runId === id && !!document.querySelector('#cv-bar'), prId), 15_000, 'le workflow ouvert sur la page Projets');
    assert.ok(await page.locator('#drawer').isHidden(), 'tiroir fermé');
    await openTab(page, 'cockpit');
  });

  it('un workflow bloqué qui garde un conteneur de l\'app: son état « bloqué » (pas « terminé »)', async () => {
    const stuck = 'p_eeeeee999999';
    t.hub.db.run('INSERT INTO pipeline_runs(id, pipeline, spec, task, repo, branch, state, created_at) VALUES(?,?,?,?,?,?,?,?)', stuck, 'pile', '{"name":"pile","steps":[],"edges":[]}', 'Tâche bloquée', 'demo', 'hub/bloque', 'stuck', Date.now());
    // son conteneur « blog » sur la VM (faux docker: lu, complété, réécrit d'un coup)
    const f = join(t.sb.stubState, 'docker.json'); const st = JSON.parse(readFileSync(f, 'utf8'));
    st.containers.push({ Id: 'e'.repeat(64), Name: `/hub-${stuck}-blog-1`, Created: new Date().toISOString(), State: { Status: 'running' },
      Config: { Image: 'nginx:alpine', Labels: { 'com.docker.compose.project': `hub-${stuck}`, 'com.docker.compose.service': 'blog', 'syshub.owner': stuck } }, NetworkSettings: { Ports: {} } });
    writeFileSync(`${f}.tmp`, JSON.stringify(st)); renameSync(`${f}.tmp`, f);
    await page.click('#side-team .tt-app[data-app=blog]');
    await page.waitForSelector('#drawer .app-pane');
    await page.click('#drawer [data-key=app-refresh]');
    const card = page.locator(`#drawer .app-user[data-owner="${stuck}"]`);
    await card.waitFor();
    assert.equal(await card.locator('.app-user-h .bdg').textContent(), 'bloqué');
    await page.click('#drawer-x');
  });

  it('petit écran: le menu ouvert montre l\'état des apps tout de suite; le clic sur une app le referme et montre son tiroir', async () => {
    const small = await (await browser.newContext({ viewport: { width: 760, height: 900 } })).newPage();
    small.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    try {
      await small.clock.install();
      await small.goto(base);
      const row = small.locator('#side-team .tt-app[data-app=site]');
      await row.waitFor({ state: 'attached' });
      // menu fermé: rien n'est chargé; plus aucun minuteur ne tourne ensuite (pas de rafraîchissement toutes les 6 s)
      await small.clock.pauseAt(Date.now() + 1000);
      assert.match((await row.getAttribute('class')) ?? '', /\bapp-loading\b/);
      await small.evaluate(() => document.getElementById('nav-toggle')!.click());
      await waitFor(async () => /\bapp-online\b/.test((await row.getAttribute('class')) ?? ''), 5000, 'état chargé à l\'ouverture du menu');
      await small.evaluate(() => (document.querySelector('#side-team .tt-app[data-app=site]') as HTMLElement).click());
      await waitFor(() => small.locator('#drawer .app-pane').count(), 5000, 'tiroir de l\'app');
      assert.equal(await small.evaluate(() => document.getElementById('app')!.classList.contains('nav-open')), false, 'menu refermé');
      const front = await small.evaluate(() => { const r = document.getElementById('drawer')!.getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!e && !!e.closest('#drawer'); });
      assert.ok(front, 'le tiroir est au premier plan, pas sous le voile du menu');
      // Échap ferme le tiroir: le focus revient au bouton du menu (la ligne est dans le menu fermé, invisible)
      await small.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
      await waitFor(() => small.evaluate(() => !document.querySelector('#drawer .app-pane')), 5000, 'tiroir fermé');
      assert.equal(await small.evaluate(() => document.activeElement && document.activeElement.id), 'nav-toggle', 'le clavier garde sa place');
    } finally { await small.context().close(); }
    assert.deepEqual(errors, []);
  });

  it('VM Docker injoignable: chaque app le dit, l\'en-tête ne prétend pas « 0 en ligne », le tiroir explique', async () => {
    const entry = join(t.hub.nodes().find(x => x.id === 'docker-vm')!.local!.hub_home, 'bin', 'entry.sh');
    renameSync(entry, `${entry}.off`);                              // la VM ne répond plus (son point d'entrée a disparu)
    try {
      await page.click('#side-team .tt-app[data-app=site]');
      await page.waitForSelector('#drawer .app-pane');
      await page.click('#drawer [data-key=app-refresh]');
      await waitFor(async () => /\bapp-unknown\b/.test((await page.locator('#side-team .tt-app[data-app=site]').getAttribute('class')) ?? ''), 15_000, 'site: état inconnu');
      assert.equal(await page.locator('#side-team .tt-app[data-app=site] .sub').textContent(), 'serveur injoignable');
      assert.doesNotMatch((await page.locator('#side-team [data-group=host] .tt-h .n').textContent()) ?? '', /en ligne/, 'on ne sait pas: pas « 0 en ligne »');
      assert.match((await page.locator('#drawer .app-err').textContent()) ?? '', /Impossible de lire les conteneurs de docker-vm/);
      assert.deepEqual(await page.locator('#drawer .tp-sec h4').allTextContents(), ['Utilisée par', 'Conteneurs'], 'pas « Conteneurs (0) »: la liste est inconnue');
      await page.click('#drawer-x');
    } finally { renameSync(`${entry}.off`, entry); }
    assert.deepEqual(errors, []);
  });
});

// Un workflow d'un seul agent (« b », rôle build): rapide, en échec, ou long (pour deux tâches en même temps).
const pipeOf = (name: string, prompt: string) => `name: ${name}\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: b, type: agent, role: build, node_cap: build, prompt: "${prompt}" }\nedges:\n  - { from: task, to: b }\n`;

describe('cockpit: terminaux des agents finis, tâches en parallèle, sessions reprises (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const DELAY = 2500;                                          // délai de fermeture des terminaux finis (8 s sans réglage)
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  type Launched = { task: { id: string; key: string; title: string }; prId: string; runId: string };
  /** Une carte du tableau lancée avec ce workflow: la carte, son lancement et la session de son agent. */
  async function launch(title: string, pipeline: string): Promise<Launched> {
    const task = await call('POST', '/api/tasks', { project: 'demo', title });
    const r = await call('POST', `/api/tasks/${task.id}/launch`, { pipeline: `demo/${pipeline}.yml` });
    const run = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id=? AND step_id='b'`, r.pipelineRunId), 20_000, `agent de « ${title} »`);
    return { task, prId: r.pipelineRunId, runId: run.id };
  }
  // avant d'arrêter un agent: qu'il tourne vraiment (le hub l'a démarré). « au travail » à l'écran compte aussi « starting », et un
  // arrêt reçu pendant le démarrage est perdu (aucun processus à tuer: node/run.sh cancel), l'agent continue jusqu'au bout
  const running = (runId: string) => waitFor(() => t.hub.runs.get(runId)?.state === 'running', 20_000, `${runId} démarré (hub)`);
  const term = (runId: string) => page.locator(`#ck-terms .tw[data-run="${runId}"]`);
  const counting = (runId: string) => page.waitForSelector(`#ck-terms .tw[data-run="${runId}"] .tw-auto:not(.hidden)`, { timeout: 20_000 });
  const blur = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const setDelay = (ms: number | null) => page.evaluate((v) => { (window as unknown as { __hub: { ckAutoCloseMs?: number } }).__hub.ckAutoCloseMs = v ?? undefined; }, ms);
  const tgOf = async (sel: string) => /\btg(\d)\b/.exec((await page.locator(sel).getAttribute('class')) ?? '')?.[1] ?? '';
  const delayInit = (ms: number) => { try { localStorage.setItem('ck:autoCloseMs', String(ms)); } catch { /* stockage indisponible */ } };
  let a: Launched; let b: Launched;

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 4 }] });
    for (const [n, p] of [['vite', 'STUB sleep 1'], ['echec', 'STUB exit 1'], ['lent', 'STUB sleep 60']]) writePipeline(t.sb.brains, `demo/${n}.yml`, pipeOf(n!, p!));
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
    await ctx.addInitScript(delayInit, DELAY);                  // le réglage des tests: la clé du stockage local
    page = await ctx.newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} ${m.location().url}`); });
    await page.goto(base);
    await page.waitForSelector('#ck[data-p=demo] #ck-terms .tw.empty');
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('agent fini: « Terminé » et « se ferme dans … », puis son terminal rejoint « Terminés » tout seul; rouvert, il reste ouvert', async () => {
    const x = await launch('Rapide', 'vite'); const tw = term(x.runId);
    await tw.waitFor({ timeout: 20_000 });
    const agent = (await tw.getAttribute('data-key'))!;
    // une seule tâche à l'écran: pas d'en-tête, mais la pastille de sa tâche
    assert.equal(await tw.locator('.tw-tg .tg-chip').textContent(), x.task.key);
    assert.equal(await page.locator('#ck-terms .tw-gh').count(), 0, 'pas d\'en-tête pour une seule tâche');
    await counting(x.runId);
    assert.match((await tw.locator('.tw-status .what').textContent()) ?? '', /^Terminé en \d+ s/);
    assert.match((await tw.locator('.tw-cd').textContent()) ?? '', /^se ferme dans \d s$/);
    assert.ok(await tw.locator('button.tw-keep').isVisible(), '« Garder »');
    // il s'en va tout seul: « Terminés : », marqué ✓, avec la pastille de sa tâche
    await tw.waitFor({ state: 'detached', timeout: DELAY + 5000 });
    const again = page.locator(`#ck-terms .tw-closed [data-key="reopen:${agent}"]`);
    await again.waitFor();
    assert.match((await page.locator('#ck-terms .tw-closed').textContent()) ?? '', /^Terminés :/);
    assert.equal(await again.locator('.tw-mk').textContent(), '✓');
    assert.equal(await again.locator('.tg-chip').textContent(), x.task.key);
    assert.ok(JSON.parse(await page.evaluate(() => localStorage.getItem('ck:demo') ?? '{}')).closed.length >= 1, 'fermé et retenu (stockage local)');
    // rouvert: il reste ouvert (gardé), même sans focus et bien après le délai
    await again.click();
    await tw.waitFor();
    await blur();
    await page.waitForTimeout(DELAY + 1000);
    assert.equal(await tw.count(), 1, 'rouvert: toujours là');
    assert.ok(await tw.locator('.tw-auto').isHidden(), 'plus de compte à rebours');
    // une page ouverte après coup: le terminal de l'agent fini ne s'affiche même pas un instant
    const ctx2 = await browser.newContext({ viewport: { width: 1500, height: 900 } });
    await ctx2.addInitScript(delayInit, DELAY);
    await ctx2.addInitScript(() => {
      const seen: string[] = ((window as unknown as { __seen: string[] }).__seen = []);
      new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n instanceof HTMLElement && n.matches('.tw[data-run]')) seen.push(n.dataset.run!); })
        .observe(document, { childList: true, subtree: true });
    });
    try {
      const late = await ctx2.newPage();
      await late.goto(base);
      await late.locator(`#ck-terms .tw-closed [data-key="reopen:${agent}"]`).waitFor({ timeout: 15_000 });
      assert.deepEqual(await late.evaluate(() => (window as unknown as { __seen: string[] }).__seen), [], 'aucun terminal affiché');
    } finally { await ctx2.close(); }
    await tw.locator('.lt.r').click();
    await tw.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  });

  it('agent en échec: son terminal reste ouvert (« Relancer »), sans compte à rebours', async () => {
    const x = await launch('Échoue', 'echec'); const tw = term(x.runId);
    await page.waitForSelector(`#ck-terms .tw.s-fail[data-run="${x.runId}"]`, { timeout: 20_000 });
    assert.ok(await tw.locator('button:text-is("Relancer")').isVisible(), '« Relancer »');
    assert.ok(await tw.locator('.tw-auto').isHidden(), 'pas de compte à rebours');
    await page.waitForTimeout(DELAY + 1000);
    assert.equal(await tw.count(), 1, 'toujours ouvert après le délai');
    // fermé à la main: dans « Fermés » (pas « Terminés »), marqué ✗
    const agent = (await tw.getAttribute('data-key'))!;
    await tw.locator('.lt.r').click();
    await tw.waitFor({ state: 'detached' });
    const btn = page.locator(`#ck-terms .tw-closed .tw-tray:has-text("Fermés :") [data-key="reopen:${agent}"]`);
    await btn.waitFor();
    assert.equal(await btn.locator('.tw-mk').textContent(), '✗');
    assert.deepEqual(errors, []);
  });

  it('agent fini dont tu te sers (focus ou brouillon dans son invite): son terminal ne se ferme pas', async () => {
    const x = await launch('Brouillon', 'vite'); const tw = term(x.runId);
    await counting(x.runId);
    const input = tw.locator('.cmp-in');
    // le compte à rebours s'arrête (« Garder » reste proposé)
    await input.focus();
    await waitFor(() => tw.locator('.tw-cd').isHidden(), 3000, 'compte à rebours suspendu');
    assert.ok(await tw.locator('button.tw-keep').isVisible(), '« Garder » toujours là');
    await page.waitForTimeout(DELAY + 1000);
    assert.equal(await tw.count(), 1, 'focus dans l\'invite: reste ouvert');
    await input.fill('une question pour plus tard');
    await blur();
    await page.waitForTimeout(DELAY + 1000);
    assert.equal(await tw.count(), 1, 'brouillon: reste ouvert');
    assert.ok(await tw.locator('.tw-cd').isHidden(), 'pas de compte à rebours');
    // brouillon effacé: un délai complet repart, puis il se ferme
    await input.fill(''); await blur();
    await waitFor(async () => /^se ferme dans \d s$/.test((await tw.locator('.tw-cd').textContent()) ?? ''), 3000, 'compte à rebours reparti');
    await tw.waitFor({ state: 'detached', timeout: DELAY + 5000 });
    assert.deepEqual(errors, []);
  });

  it('deux tâches en même temps: un en-tête chacune (couleur, clé, titre, workflow), la pastille de sa tâche sur chaque terminal', async () => {
    a = await launch('Page de connexion', 'lent'); b = await launch('Tableau de bord', 'lent');
    const head = (x: Launched) => page.locator(`#ck-terms .tw-gh[data-tg="${x.prId}"]`);
    for (const x of [a, b]) { await head(x).waitFor({ timeout: 20_000 }); await term(x.runId).waitFor(); }
    await page.waitForSelector(`#ck-terms .tw.s-work[data-run="${a.runId}"]`); await page.waitForSelector(`#ck-terms .tw.s-work[data-run="${b.runId}"]`);
    assert.equal(await page.locator('#ck-terms .tw-gh').count(), 2, 'deux en-têtes');
    for (const x of [a, b]) {
      assert.equal(await head(x).locator('.tw-gh-k').textContent(), x.task.key);
      assert.equal(await head(x).locator('.tw-gh-t').textContent(), x.task.title);
      assert.equal(await head(x).locator('.tw-gh-wf').textContent(), 'lent');
      await waitFor(async () => /1 agent.*1 au travail/.test((await head(x).textContent()) ?? ''), 8000, `compte de ${x.task.key}`);
      const chip = term(x.runId).locator('.tw-tg .tg-chip');
      assert.equal(await chip.textContent(), x.task.key, 'la clé écrite à côté de la couleur');
      assert.match((await chip.getAttribute('title')) ?? '', new RegExp(`^${x.task.key} — ${x.task.title}`));
      assert.equal(await term(x.runId).getAttribute('data-tg'), x.prId);
      assert.match((await term(x.runId).getAttribute('aria-label')) ?? '', new RegExp(`tâche ${x.task.key} : ${x.task.title}.*sur dev-hub`));
      // même couleur pour l'en-tête et le terminal
      assert.equal(await tgOf(`#ck-terms .tw[data-run="${x.runId}"]`), await tgOf(`#ck-terms .tw-gh[data-tg="${x.prId}"]`));
    }
    assert.notEqual(await tgOf(`#ck-terms .tw-gh[data-tg="${a.prId}"]`), await tgOf(`#ck-terms .tw-gh[data-tg="${b.prId}"]`), 'deux couleurs');
    // chaque terminal sous l'en-tête de sa tâche
    const order = await page.locator('#ck-terms > .tw-gh, #ck-terms > .tw').evaluateAll((els) => els.map((e) => [e.classList.contains('tw-gh') ? 'h' : 't', e.getAttribute('data-tg') ?? '']));
    let cur = ''; for (const [k, id] of order) { if (k === 'h') cur = id!; else assert.equal(id, cur, `terminal sous l'en-tête de sa tâche: ${JSON.stringify(order)}`); }
    // barre latérale: le liseré de la couleur de sa tâche, sa clé devant ce qu'il fait et dans l'info-bulle
    for (const x of [a, b]) {
      const row = page.locator(`#side-team .tt-row[data-run="${x.runId}"]`);
      assert.match((await row.getAttribute('class')) ?? '', new RegExp(`\\bhas-tg\\b.*\\btg${await tgOf(`#ck-terms .tw-gh[data-tg="${x.prId}"]`)}\\b`));
      assert.match((await row.getAttribute('title')) ?? '', new RegExp(`${x.task.key} « ${x.task.title} »`));
      assert.equal(await row.locator('.tt-tg').textContent(), x.task.key);
    }
    // l'en-tête ouvre la carte de sa tâche
    await head(a).click();
    await page.waitForSelector('#drawer:not(.hidden) .tp-title');
    assert.equal(await page.inputValue('#drawer .tp-title'), a.task.title);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#drawer.hidden', { state: 'attached' });
    assert.deepEqual(errors, []);
  });

  it('une tâche arrêtée: « arrêté », puis son terminal rejoint « Terminés » (■); une seule tâche reste: plus d\'en-tête, la pastille reste', async () => {
    await setDelay(60_000);                                       // le temps de voir l'état « arrêté »
    await running(b.runId);
    await call('POST', `/api/pipeline-runs/${b.prId}/cancel`, {});
    const tw = term(b.runId);
    await waitFor(async () => (await tw.locator('.tw-st').textContent()) === 'arrêté', 10_000, 'badge « arrêté »');
    assert.match((await tw.locator('.tw-status .what').textContent()) ?? '', /^Arrêté/);
    assert.ok(await tw.locator('.tw-auto').isVisible(), 'il se fermera tout seul');
    // l'en-tête de sa tâche dit la même chose que son terminal: « arrêté », pas « terminé »
    const hb = page.locator(`#ck-terms .tw-gh[data-tg="${b.prId}"]`);
    await waitFor(async () => /1 agent\s*1 arrêté$/.test(((await hb.textContent()) ?? '').trim()), 5000, 'en-tête « 1 arrêté »');
    assert.match((await hb.getAttribute('aria-label')) ?? '', /1 agent, 1 arrêté\./);
    assert.doesNotMatch(`${await hb.textContent()} ${await hb.getAttribute('aria-label')}`, /terminé/);
    await setDelay(500);
    await tw.waitFor({ state: 'detached', timeout: 8000 });
    await waitFor(async () => (await page.locator('#ck-terms .tw-gh').count()) === 0, 5000, 'plus d\'en-tête: une seule tâche');
    assert.equal(await term(a.runId).locator('.tw-tg .tg-chip').textContent(), a.task.key, 'la pastille reste');
    const agent = await page.locator(`#side-team .tt-row[data-run="${b.runId}"]`).getAttribute('data-agent');
    const btn = page.locator(`#ck-terms .tw-closed .tw-tray:has-text("Terminés :") [data-key="reopen:${agent}"]`);
    await btn.waitFor();
    assert.equal(await btn.locator('.tw-mk').textContent(), '■');
    assert.equal(await btn.locator('.tg-chip').textContent(), b.task.key);
    await setDelay(null);
    await running(a.runId);
    await call('POST', `/api/pipeline-runs/${a.prId}/cancel`, {});
    assert.deepEqual(errors, []);
  });

  it('session reprise d\'un agent du projet: « ↻ contexte » dans sa barre de titre, la taille du contexte dans sa ligne d\'état', async () => {
    await setDelay(60_000);
    try {
      const x = await launch('Reprise', 'vite'); const tw = term(x.runId);
      const r = await waitFor(() => { const y = t.hub.runs.get(x.runId); return y && y.state === 'done' ? y : null; }, 20_000, 'agent fini');
      assert.ok(r.reused_from, `le hub a repris une session précédente du projet (${r.note ?? ''})`);
      await page.waitForSelector(`#ck-terms .tw[data-run="${x.runId}"] .tw-ctx:not(.hidden)`, { timeout: 15_000 });
      assert.match((await tw.locator('.tw-ctx').getAttribute('title')) ?? '', /^Cette session continue la précédente de cet agent sur ce projet : \d+ k tokens de contexte repris\.$/);
      assert.match((await tw.getAttribute('aria-label')) ?? '', /session reprise/);
      await waitFor(async () => /^Terminé en \d+ s( · [^·]+)? · contexte \d+ k$/.test((await tw.locator('.tw-status .what').textContent()) ?? ''), 10_000, 'contexte dans la ligne d\'état');
      // « Garder »: il ne se ferme plus tout seul
      await tw.locator('button.tw-keep').click();
      assert.ok(await tw.locator('.tw-auto').isHidden(), '« Garder » enlève le compte à rebours');
      await setDelay(300); await blur(); await page.waitForTimeout(1200);
      assert.equal(await tw.count(), 1, 'gardé ouvert');
      await tw.locator('.lt.r').click();
      await tw.waitFor({ state: 'detached' });
    } finally { await setDelay(null); }
    assert.deepEqual(errors, []);
  });

  it('Réglages du projet: « Sessions » (réutiliser les sessions des agents), son aide, et Enregistrer envoie sessions.reuse', async () => {
    const teamFile = join(t.sb.brains, 'projects', 'demo', 'team.yml');
    await openTab(page, 'settings');
    const sw = page.locator('.page.settings [data-sessions] [data-key="sessions-reuse"]');
    await sw.waitFor({ timeout: 15_000 });
    assert.equal(await sw.getAttribute('role'), 'switch');
    assert.equal(await sw.getAttribute('aria-label'), 'Réutiliser les sessions des agents (même projet)');
    assert.equal(await sw.getAttribute('aria-checked'), 'true', 'oui quand rien n\'est réglé');
    assert.match((await page.locator('.page.settings [data-sessions] .hint').textContent()) ?? '', /continue sa session précédente : il connaît déjà le code\. Au-delà de 100 k tokens de contexte, il repart d'une session neuve\. Un autre projet a toujours ses propres sessions\./);
    // le texte bascule aussi l'interrupteur; revenu à la valeur enregistrée, plus rien à enregistrer
    await page.click('.page.settings [data-sessions] label.sess-l > span');
    assert.equal(await sw.getAttribute('aria-checked'), 'false');
    assert.ok(await page.locator('#set-save').isEnabled(), 'à enregistrer');
    await sw.click();
    assert.equal(await sw.getAttribute('aria-checked'), 'true');
    assert.ok(await page.locator('#set-save').isDisabled(), 'rien à enregistrer');
    // désactivé puis enregistré: sessions.reuse part avec le reste, team.yml le garde, la page le montre
    await sw.click();
    const put = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/api/projects/demo/settings'));
    await page.click('#set-save');
    const body = (await put).postDataJSON();
    assert.deepEqual(body.sessions, { reuse: false });
    assert.ok(body.dev && body.test, 'avec le reste des réglages');
    await waitFor(() => { try { return parse(readFileSync(teamFile, 'utf8'))?.sessions?.reuse === false; } catch { return false; } }, 8000, 'team.yml: sessions.reuse = false');
    await waitFor(async () => (await page.locator('.page.settings [data-key="sessions-reuse"]').getAttribute('aria-checked')) === 'false' && await page.locator('#set-save').isDisabled(), 8000, 'enregistré, l\'interrupteur le dit');
    // réactivé
    await page.click('.page.settings [data-key="sessions-reuse"]');
    const put2 = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/api/projects/demo/settings'));
    await page.click('#set-save');
    assert.deepEqual((await put2).postDataJSON().sessions, { reuse: true });
    await waitFor(() => { try { return parse(readFileSync(teamFile, 'utf8'))?.sessions?.reuse === true; } catch { return false; } }, 8000, 'team.yml: sessions.reuse = true');
    assert.deepEqual(errors, []);
  });

  it('Réglages du projet: « Mode auto » actif par défaut, dit quel serveur n\'est pas prêt, et s\'enregistre', async () => {
    const teamFile = join(t.sb.brains, 'projects', 'demo', 'team.yml'); const perm = () => { try { return parse(readFileSync(teamFile, 'utf8'))?.permissions; } catch { return null; } };
    await openTab(page, 'settings');
    const sw = page.locator('.page.settings [data-auto] [data-key="auto-mode"]'); const late = page.locator('.page.settings [data-auto-late]');
    await sw.waitFor({ timeout: 15_000 });
    assert.equal(await sw.getAttribute('aria-checked'), 'true', 'oui quand rien n\'est réglé');
    assert.match((await page.locator('.page.settings [data-auto] .hint').first().textContent()) ?? '', /Il ne te pose une question que si ta demande n'est pas claire ou si le choix est important/);
    // le faux claude est trop ancien: le serveur est nommé, avec l'étape à relancer
    assert.match((await late.textContent()) ?? '', /^Pas encore actif sur .+ : dans Infrastructure, relance l'étape « Scripts du moteur sur la machine »/);
    await page.click('.page.settings [data-auto] label.sess-l > span');
    assert.equal(await sw.getAttribute('aria-checked'), 'false'); assert.ok(await late.isHidden(), 'désactivé: rien à préparer');
    await page.click('#set-save'); await waitFor(() => perm() === 'list', 8000, 'team.yml: permissions = list');
    await waitFor(async () => await page.locator('#set-save').isDisabled(), 8000, 'enregistré');
    // une page d'avant ce réglage enregistre sans « permissions »: le choix reste
    const conf = await page.evaluate(async () => { const u = '/api/projects/demo/settings'; const { conf: c } = await (await fetch(u)).json(); delete c.permissions; return (await (await fetch(u, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(c) })).json()).conf; });
    assert.equal(conf.permissions, 'list');
    await page.click('.page.settings [data-key="auto-mode"]'); await page.click('#set-save'); await waitFor(() => perm() === 'auto', 8000, 'team.yml: permissions = auto');
    assert.deepEqual(errors, []);
  });

  // ce que montre un terminal de dev: la sous-tâche (dans la barre, ou sur sa ligne quand le terminal est étroit), sa largeur
  const subOf = (runId: string) => page.evaluate((id) => {
    const tw = document.querySelector(`#ck-terms .tw[data-run="${id}"]`); if (!tw) return null;
    const shown = (e: Element | null): e is HTMLElement => !!e && (e as HTMLElement).getClientRects().length > 0;
    const p = tw.querySelector('.tw-part'); const s = tw.querySelector('.tw-sub');
    const where = shown(p) ? 'ligne' : shown(s) && s.offsetWidth >= 60 ? 'barre' : '';
    const text = where === 'ligne' ? p!.querySelector('.pt')?.textContent ?? '' : where === 'barre' ? (s!.textContent ?? '').split(' · ')[0]! : '';
    return { where, text, w: Math.round(tw.getBoundingClientRect().width) };
  }, runId);
  const colorsOf = (ids: string[]) => Promise.all(ids.map((id) => tgOf(`#ck-terms .tw-gh[data-tg="${id}"]`)));
  /** Comme waitFor, mais le message d'échec dit la dernière valeur vue. */
  async function until<T>(get: () => Promise<T>, ok: (v: T) => boolean, ms: number, what: string): Promise<T> {
    let last: T | undefined;
    try { return await waitFor(async () => { last = await get(); return ok(last) ? last : null; }, ms, what) as T; } catch (e) { throw new Error(`${(e as Error).message}: ${JSON.stringify(last)}`); }
  }

  it('deux devs de la même tâche: chacun dit sa sous-tâche, même étroit; la rangée de la tâche se partage à parts égales; les couleurs survivent au rechargement', async () => {
    await openTab(page, 'cockpit');
    writePipeline(t.sb.brains, 'demo/equipe.yml', TEAM.replace(/STUB sleep 10/g, 'STUB sleep 60'));
    await page.setViewportSize({ width: 1440, height: 900 });
    let team = ''; let other: Launched | null = null;
    try {
      const task = await call('POST', '/api/tasks', { project: 'demo', title: 'Page de connexion' });
      team = (await call('POST', `/api/tasks/${task.id}/launch`, { pipeline: 'demo/equipe.yml' })).pipelineRunId;
      const devs = await waitFor(() => { const xs = t.hub.db.all<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id=? AND step_id='devs' AND state='running' ORDER BY id`, team); return xs.length === 2 ? xs.map((x) => x.id) : null; }, 30_000, 'deux devs au travail');
      other = await launch('Tableau de bord', 'lent');
      for (const id of [...devs, other.runId]) await page.waitForSelector(`#ck-terms .tw.s-work[data-run="${id}"]`, { timeout: 15_000 });
      await page.locator('#ck-terms .tw-gh').nth(1).waitFor();
      // 1440 px: deux colonnes de terminaux étroits; chaque dev dit sa partie (la barre de titre n'a plus la place)
      const subs = await until(() => Promise.all(devs.map(subOf)), (xs) => xs.every((x) => x && x.text), 10_000, 'sous-tâches visibles');
      assert.deepEqual(subs.map((x) => x!.text).sort(), ['Partie a', 'Partie b'], JSON.stringify(subs));
      assert.ok(subs.every((x) => x!.w <= 400 && x!.where === 'ligne'), `terminaux étroits, sous-tâche sur sa ligne: ${JSON.stringify(subs)}`);
      // la couleur de chaque tâche est retenue (stockage local), et une page rechargée la reprend telle quelle
      const [ct, co] = await colorsOf([team, other.prId]);
      assert.notEqual(ct, co);
      const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('tg:demo') ?? '{}'));
      assert.deepEqual([String(kept[team]), String(kept[other.prId])], [ct, co], 'couleurs retenues');
      // un autre onglet les avait données dans l'autre ordre (couleur libérée puis reprise): la page rechargée suit
      await page.evaluate(([x, y, cx, cy]) => { const m = JSON.parse(localStorage.getItem('tg:demo') ?? '{}'); m[x!] = Number(cy); m[y!] = Number(cx); localStorage.setItem('tg:demo', JSON.stringify(m)); }, [team, other.prId, ct, co]);
      await page.reload();
      for (const id of [...devs, other.runId]) await page.waitForSelector(`#ck-terms .tw[data-run="${id}"]`, { timeout: 15_000 });
      await page.locator('#ck-terms .tw-gh').nth(1).waitFor();
      assert.deepEqual(await colorsOf([team, other.prId]), [co, ct], 'en-têtes: les couleurs retenues');
      for (const id of devs) assert.equal(await tgOf(`#ck-terms .tw[data-run="${id}"]`), co, 'terminaux: la couleur retenue de leur tâche');
      assert.equal(await tgOf(`#side-team .tt-row[data-run="${other.runId}"]`), ct, 'barre latérale: idem');
      // 1920 px: trois colonnes; les deux devs se partagent la rangée de leur tâche à parts égales (pas 1 colonne et 2)
      await page.setViewportSize({ width: 1920, height: 1000 });
      const gridW = () => page.evaluate(() => { const el = document.querySelector('#ck-terms') as HTMLElement; const cs = getComputedStyle(el); return el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight); });
      // (juste après le changement de taille, la grille n'est pas encore refaite: on attend la rangée partagée, pas un état passager)
      const halves = async () => { const xs = await Promise.all(devs.map(subOf)); const g = await gridW(); return { xs, g, ok: xs.every(Boolean) && Math.abs(xs[0]!.w - xs[1]!.w) <= 2 && Math.abs(xs[0]!.w * 2 + 12 - g) <= 3 }; };
      const res = await until(halves, (r) => r.ok, 5000, 'deux moitiés de la rangée');
      assert.ok(res.g >= 3 * 300 + 2 * 12, `assez large pour trois colonnes (${res.g} px)`);
      assert.ok(res.xs.every((x) => x!.where === 'barre'), 'assez larges: la sous-tâche est dans la barre de titre');
      assert.deepEqual(errors, []);
    } finally {
      if (other) await running(other.runId).catch(() => {});
      for (const id of [team, other?.prId]) if (id) await call('POST', `/api/pipeline-runs/${id}/cancel`, {}).catch(() => {});
      await page.setViewportSize({ width: 1500, height: 900 });
    }
    // arrêtées: leurs terminaux se ferment tout seuls (pas de reste pour la suite)
    await waitFor(async () => (await page.locator('#ck-terms .tw[data-run]').count()) === 0, DELAY + 15_000, 'terminaux fermés');
  });

  it('discussion avec un agent fini depuis sa console complète: son terminal reste ouvert derrière, revient s\'il s\'était fermé, et la montre', async () => {
    await setDelay(1500);
    try {
      const x = await launch('Question de suivi', 'vite'); const tw = term(x.runId);
      await counting(x.runId);
      const agent = (await tw.getAttribute('data-key'))!; const win = page.locator(`#ck-terms .tw[data-key="${agent}"]`);
      // sa console complète ouverte (le focus part dans le tiroir): son terminal ne se ferme pas derrière
      await tw.locator('button[aria-label="Ouvrir la console complète"]').click();
      await page.waitForSelector('#drawer:not(.hidden)');
      await page.waitForTimeout(1500 + 1500);
      assert.equal(await tw.count(), 1, 'console ouverte: le terminal reste');
      await page.keyboard.press('Escape');
      await page.waitForSelector('#drawer.hidden', { state: 'attached' });
      await blur();
      await tw.waitFor({ state: 'detached', timeout: 1500 + 5000 });
      await page.locator(`#ck-terms .tw-closed [data-key="reopen:${agent}"]`).waitFor();
      // tu lui écris (comme depuis le tiroir): une discussion reprend sa session; son terminal revient tout seul et la montre
      const m = await call('POST', `/api/runs/${x.runId}/message`, { text: 'Ajoute aussi un test ZZSUIVI\nSTUB sleep 30' });
      assert.equal(m.mode, 'chat');
      const chat = page.locator(`#ck-terms .tw.s-work[data-key="${agent}"][data-run="${m.id}"]`);
      await chat.waitFor({ timeout: 10_000 });
      await waitFor(async () => ((await chat.locator('.tw-body').textContent()) ?? '').includes('ZZSUIVI'), 10_000, 'la discussion dans le terminal');
      assert.equal(await chat.locator('.tw-st').textContent(), 'travaille');
      assert.equal(await chat.locator('.tw-tg .tg-chip').textContent(), x.task.key, 'toujours la pastille de sa tâche');
      assert.equal(await page.locator(`#ck-terms .tw-closed [data-key="reopen:${agent}"]`).count(), 0, 'plus dans « Terminés »');
      assert.match((await page.locator('#ck-pills').textContent()) ?? '', /^1 agent au travail/);
      await page.waitForSelector(`#side-team .tt-row.s-work[data-agent="${agent}"]`);
      // mais ce n'est pas le travail de sa tâche (comme pour le hub): la carte ne le montre pas « dessus » (le module de la page)
      const onTask = await page.evaluate(async (pr) => {
        const url = '/tasks.js'; const mod = await import(url);
        return mod.workersOf({ project: 'demo', pipelineRunId: pr, parentId: null, live: null }).map((w: { runId: string }) => w.runId);
      }, x.prId);
      assert.deepEqual(onTask, [], 'la discussion ne compte pas comme le travail de la tâche');
      // arrêtée: il se referme tout seul, comme à la fin de sa session
      await running(m.id);
      await call('POST', `/api/runs/${m.id}/cancel`, {});
      await waitFor(async () => (await win.count()) === 0, 1500 + 10_000, 'refermé après la discussion');
      assert.equal(await page.locator(`#ck-terms .tw-closed [data-key="reopen:${agent}"] .tw-mk`).textContent(), '■');
    } finally { await setDelay(null); }
    assert.deepEqual(errors, []);
  });
});

// ───────────── couleurs: CIELAB, ΔE2000, daltonismes simulés, contraste WCAG (palette des tâches) ─────────────
type RGB = [number, number, number];
const rgbOf = (x: string): RGB => [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16) / 255) as RGB;
const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGam = (c: number) => Math.min(1, Math.max(0, c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
// protanopie et deutéranopie (Machado, Oliveira et Fernandes 2009, sévérité 1)
const CVD = {
  prot: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deut: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
};
const seenAs = (c: RGB, k?: 'prot' | 'deut'): RGB => { if (!k) return c; const l = c.map(toLin); return CVD[k].map((r) => toGam(r[0] * l[0] + r[1] * l[1] + r[2] * l[2])) as RGB; };
function labOf(c: RGB): RGB {
  const [r, g, b] = c.map(toLin); const f = (v: number) => (v > 216 / 24389 ? Math.cbrt(v) : ((24389 / 27) * v + 16) / 116);
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047), y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b), z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
/** CIEDE2000 entre deux couleurs CIELAB. */
function de2000([L1, a1, b1]: RGB, [L2, a2, b2]: RGB): number {
  const rad = Math.PI / 180; const Cb = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7))); const a1p = (1 + G) * a1; const a2p = (1 + G) * a2;
  const C1 = Math.hypot(a1p, b1); const C2 = Math.hypot(a2p, b2);
  const hue = (a: number, b: number) => { const v = Math.atan2(b, a) / rad; return v < 0 ? v + 360 : v; }; const h1 = hue(a1p, b1); const h2 = hue(a2p, b2);
  let dh = h2 - h1; if (C1 * C2 === 0) dh = 0; else if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
  const dH = 2 * Math.sqrt(C1 * C2) * Math.sin((dh / 2) * rad); const Lb = (L1 + L2) / 2; const Cbp = (C1 + C2) / 2;
  let hb = h1 + h2; if (C1 * C2 !== 0) { if (Math.abs(h1 - h2) > 180) hb = hb < 360 ? hb + 360 : hb - 360; hb /= 2; }
  const T = 1 - 0.17 * Math.cos((hb - 30) * rad) + 0.24 * Math.cos(2 * hb * rad) + 0.32 * Math.cos((3 * hb + 6) * rad) - 0.2 * Math.cos((4 * hb - 63) * rad);
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7)); const Rt = -Math.sin(2 * 30 * Math.exp(-(((hb - 275) / 25) ** 2)) * rad) * Rc;
  const Sl = 1 + (0.015 * (Lb - 50) ** 2) / Math.sqrt(20 + (Lb - 50) ** 2); const Sc = 1 + 0.045 * Cbp; const Sh = 1 + 0.015 * Cbp * T;
  return Math.sqrt(((L2 - L1) / Sl) ** 2 + ((C2 - C1) / Sc) ** 2 + (dH / Sh) ** 2 + Rt * ((C2 - C1) / Sc) * (dH / Sh));
}
const lumOf = (c: RGB) => { const [r, g, b] = c.map(toLin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrastOf = (a: RGB, b: RGB) => { const x = lumOf(a); const y = lumOf(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
/** Une couleur calculée par Chrome (rgb(), rgba(), oklab(), oklch(), color-mix() résolu en oklab): sRGB et opacité. */
function rgbaOf(c: string): [RGB, number] {
  let m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(c);
  if (m) return [[Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255], m[4] ? Number(m[4]) : 1];
  m = /^okl(ab|ch)\(([-\d.e]+) ([-\d.e]+) ([-\d.e]+)(?: \/ ([\d.]+))?\)/.exec(c);
  if (!m) throw new Error(`couleur illisible: ${c}`);
  const L = Number(m[2]); let a = Number(m[3]); let b = Number(m[4]);
  if (m[1] === 'ch') { const hr = (b * Math.PI) / 180; [a, b] = [a * Math.cos(hr), a * Math.sin(hr)]; }
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3; const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3; const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [[4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s].map(toGam) as RGB, m[5] ? Number(m[5]) : 1];
}
/** Une couleur translucide posée sur un fond opaque. */
const overOf = ([c, a]: [RGB, number], bg: RGB): RGB => c.map((v, i) => v * a + bg[i]! * (1 - a)) as RGB;

describe('cockpit: boutons de fenêtre des panneaux, poignée entre les rangées, couleurs des tâches (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const TITLES: Record<string, string> = { flow: 'Workflow', tasks: 'Tâches', code: 'Code', git: 'Git' };
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const panel = (id: string) => page.locator(`#ck .ck-panel[data-panel="${id}"]`);
  const formOf = (id: string) => panel(id).getAttribute('data-form');
  const formsOf = (ids: string[]) => Promise.all(ids.map(formOf));
  const sizeOf = async (sel: string) => { const b = await page.locator(sel).first().boundingBox(); return { w: Math.round(b?.width ?? 0), h: Math.round(b?.height ?? 0) }; };
  const saved = (): Promise<{ pan?: Record<string, string>; pmax?: string | null; split?: number | null }> => page.evaluate(() => JSON.parse(localStorage.getItem('ck:demo') ?? '{}'));
  // l'arbre Git dessiné: ses commits (data-sha) et son graphe (un dessin, pas une icône)
  const gitShown = () => waitFor(() => page.evaluate(() => { const b = document.querySelector('#ck-git-body'); return !!b && !!b.querySelector('[data-sha]') && !!b.querySelector('svg:not(.ico)'); }), 15_000, 'l\'arbre Git (ses commits et son graphe)');
  let x = { taskId: '', prId: '', runId: '' };
  const reload = async () => { await page.reload(); await page.waitForSelector(`#ck[data-p=demo] #ck-terms .tw[data-run="${x.runId}"]`, { timeout: 15_000 }); };
  // la fin de l'animation d'un panneau agrandi (sa taille mesurée est alors la vraie)
  const settled = (id: string) => panel(id).evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => true));
  // chaque test part des panneaux tels qu'à l'origine (un test raté n'entraîne pas les suivants)
  const reset = async () => {
    const s = await saved(); if (!Object.keys(s.pan ?? {}).length && !s.pmax && s.split == null) return;
    await page.evaluate(() => { const o = JSON.parse(localStorage.getItem('ck:demo') ?? '{}'); delete o.pan; delete o.pmax; delete o.split; localStorage.setItem('ck:demo', JSON.stringify(o)); });
    await reload();
  };

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 2 }] });
    writePipeline(t.sb.brains, 'demo/lent.yml', pipeOf('lent', 'STUB sleep 600'));       // au travail pendant tout le bloc (arrêté à la fin)
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    const task = await call('POST', '/api/tasks', { project: 'demo', title: 'Page de connexion' });
    const pr = (await call('POST', `/api/tasks/${task.id}/launch`, { pipeline: 'demo/lent.yml' })).pipelineRunId as string;
    const run = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id=? AND step_id='b'`, pr), 20_000, 'agent lancé');
    x = { taskId: task.id, prId: pr, runId: run.id };
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await ctx.newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} ${m.location().url}`); });
    await page.goto(base);
    await page.waitForSelector(`#ck[data-p=demo] #ck-terms .tw.s-work[data-run="${x.runId}"]`, { timeout: 20_000 });
    await gitShown();
  });
  after(async () => {
    await call('POST', `/api/pipeline-runs/${x.prId}/cancel`, {}).catch(() => {});
    await browser?.close(); await close?.(); await t?.close();
  });

  it('chaque panneau a les boutons de fenêtre des terminaux, au même endroit et au même pas: rouge masquer, jaune réduire, vert agrandir', async () => {
    for (const [id, title] of Object.entries(TITLES)) {
      const lights = panel(id).locator('.ck-ph > .lights > button.lt');
      assert.deepEqual(await lights.evaluateAll((bs) => bs.map((b) => b.className)), ['lt r', 'lt y', 'lt g'], id);
      assert.deepEqual(await lights.evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label'))), [`Masquer le panneau ${title}`, `Réduire le panneau ${title}`, `Agrandir le panneau ${title}`]);
      for (const tip of await lights.evaluateAll((bs) => bs.map((b) => (b as HTMLElement).title))) assert.match(tip, new RegExp(`^(Masquer|Réduire|Agrandir) le panneau ${title}`));
      // l'en-tête commun: les boutons, l'icône, le titre (puis le sous-titre et les actions à droite)
      assert.deepEqual(await panel(id).locator('.ck-ph').evaluate((ph) => [...ph.children].slice(0, 3).map((c) => c.classList[0])), ['lights', 'ico', 'ck-pt']);
      assert.equal(await panel(id).locator('.ck-pt').textContent(), title);
    }
    // la même barre que celle d'un terminal: hauteur, marge, pas entre les boutons
    const geo = (sel: string) => page.locator(sel).first().evaluate((bar) => {
      const cs = getComputedStyle(bar); const l = getComputedStyle(bar.querySelector('.lights')!);
      return [Math.round(bar.getBoundingClientRect().height), cs.paddingLeft, cs.columnGap, l.columnGap, l.marginRight];
    });
    assert.deepEqual(await geo('#ck .ck-git .ck-ph'), await geo(`#ck-terms .tw[data-run="${x.runId}"] .tw-bar`));
    // de vrais boutons: au clavier aussi; leur nom dit ce qu'ils feront
    await panel('git').locator('.lt.y').focus();
    await page.keyboard.press('Enter');
    assert.equal(await formOf('git'), 'rail');
    assert.equal(await panel('git').locator('.lt.y').getAttribute('aria-label'), 'Rétablir le panneau Git');
    await page.keyboard.press('Enter');
    assert.equal(await formOf('git'), 'open');
    assert.equal(await panel('git').locator('.lt.y').getAttribute('aria-label'), 'Réduire le panneau Git');
    assert.deepEqual(errors, []);
  });

  it('réduire (jaune): Git devient une colonne étroite et ses voisins prennent sa place; gardé au rechargement; rétabli, l\'arbre Git est redessiné à sa taille', async () => {
    await reset();
    const code0 = (await sizeOf('#ck .ck-code')).w; const git0 = (await sizeOf('#ck .ck-git')).w;
    await panel('git').locator('.lt.y').click();
    assert.equal(await formOf('git'), 'rail');
    assert.ok((await sizeOf('#ck .ck-git')).w <= 44, 'une colonne étroite');
    assert.ok((await sizeOf('#ck .ck-code')).w > code0 + 60, `Code prend une part de sa place (${code0} → ${(await sizeOf('#ck .ck-code')).w})`);
    assert.ok(await page.locator('#ck-git-body').isHidden(), 'son contenu est caché');
    assert.equal((await saved()).pan?.git, 'min', 'retenu (stockage local, par projet)');
    await reload();
    assert.equal(await formOf('git'), 'rail', 'toujours réduit après rechargement');
    // un clic sur sa barre le rétablit: l'arbre Git est là, à la largeur du panneau
    await panel('git').locator('.ck-ph').click({ position: { x: 20, y: 160 } });
    assert.equal(await formOf('git'), 'open');
    assert.ok(Math.abs((await sizeOf('#ck .ck-git')).w - git0) <= 2, 'sa largeur d\'avant');
    await gitShown();
    // l'arbre suit la taille du panneau à l'image d'après (ResizeObserver): on attend ce dessin, pas une mesure prise avant lui
    await waitFor(async () => (await sizeOf('#ck-git-body > *')).w >= git0 - 40, 5000, 'redessiné à la taille du panneau');
    assert.equal((await saved()).pan?.git, undefined);
    assert.deepEqual(errors, []);
  });

  it('agrandir (vert): Git prend toute la zone sous l\'en-tête, le reste est caché; Échap, vert ou double clic le rétablissent; le petit tableau revient', async () => {
    await reset();
    const area = (await page.locator('#ck').boundingBox())!; const head = (await page.locator('#ck .ck-head').boundingBox())!;
    await panel('git').locator('.lt.g').click();
    assert.deepEqual(await formsOf(['git', 'flow', 'tasks', 'code']), ['max', 'off', 'off', 'off']);
    await settled('git');
    assert.ok(await page.locator('#ck-terms').isHidden(), 'les terminaux aussi');
    const g = (await panel('git').boundingBox())!;
    assert.ok(Math.abs(g.y - (head.y + head.height + 12)) <= 2 && g.width >= area.width - 40 && g.y + g.height >= area.y + area.height - 20, `toute la zone: ${JSON.stringify({ g, area, head })}`);
    assert.equal(await panel('git').locator('.lt.g').getAttribute('aria-label'), 'Rétablir la taille du panneau Git');
    assert.equal((await saved()).pmax, 'git');
    await gitShown();
    assert.ok((await sizeOf('#ck-git-body > *')).w >= g.width - 40, 'l\'arbre Git, à la taille du panneau agrandi');
    await page.keyboard.press('Escape');
    assert.deepEqual(await formsOf(['git', 'flow', 'tasks', 'code']), ['open', 'open', 'open', 'open']);
    assert.ok(await page.locator('#ck-terms').isVisible());
    assert.equal((await saved()).pmax, null);
    // double clic sur sa barre: agrandi (sans surligner son titre); le vert: rétabli
    await panel('git').locator('.ck-pt').dblclick();
    assert.equal(await formOf('git'), 'max');
    assert.equal(await page.evaluate(() => getSelection()?.toString() ?? ''), '', 'le double clic ne sélectionne pas le titre');
    await panel('git').locator('.lt.g').click();
    assert.equal(await formOf('git'), 'open');
    await gitShown();
    // le petit tableau, agrandi puis rétabli (Échap): ses colonnes et la carte de la tâche lancée sont redessinées
    await panel('tasks').locator('.lt.g').click();
    assert.equal(await formOf('tasks'), 'max');
    await page.keyboard.press('Escape');
    assert.equal(await formOf('tasks'), 'open');
    assert.ok(await page.locator('#ck-board .mb-col').count() >= 3, 'les colonnes du petit tableau');
    await page.locator(`#ck-board .mb-col[data-status=doing] .tk[data-task="${x.taskId}"]`).waitFor();
    assert.ok((await sizeOf(`#ck-board .tk[data-task="${x.taskId}"]`)).w > 60, 'la carte, à sa taille');
    assert.deepEqual(errors, []);
  });

  it('masquer (rouge): « Panneaux masqués : … » dans l\'en-tête, le focus y passe et elle rouvre le panneau; gardé au rechargement', async () => {
    await reset();
    const git0 = (await sizeOf('#ck .ck-git')).w; const terms0 = (await sizeOf('#ck-terms')).w;
    await panel('code').locator('.lt.r').click();
    assert.equal(await formOf('code'), 'hide');
    assert.ok(await panel('code').isHidden());
    assert.ok((await sizeOf('#ck .ck-git')).w > git0 + 100, 'Git prend sa place');
    assert.match((await page.locator('#ck-hid').textContent()) ?? '', /^Panneaux masqués :\s*Code$/);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-key')), 'pshow:code', 'le focus passe à sa pastille');
    assert.equal(await page.locator('#ck-hid [data-key="pshow:code"]').getAttribute('aria-label'), 'Rouvrir le panneau Code');
    await panel('flow').locator('.lt.r').click();
    assert.match((await page.locator('#ck-hid').textContent()) ?? '', /^Panneaux masqués :\s*Workflow\s*Code$/);
    assert.ok((await sizeOf('#ck-terms')).w > terms0 + 300, 'les terminaux prennent la place du Workflow');
    assert.deepEqual((await saved()).pan, { code: 'hide', flow: 'hide' });
    await reload();
    assert.deepEqual(await formsOf(['code', 'flow']), ['hide', 'hide'], 'toujours masqués après rechargement');
    // rouvert d'un clic, puis au clavier; le focus va au panneau rouvert
    await page.locator('#ck-hid [data-key="pshow:code"]').click();
    assert.equal(await formOf('code'), 'open');
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.panel), 'code');
    await page.locator('#ck-hid [data-key="pshow:flow"]').focus();
    await page.keyboard.press('Enter');
    assert.equal(await formOf('flow'), 'open');
    assert.ok(await page.locator('#ck-hid').isHidden(), 'plus rien de masqué');
    assert.deepEqual((await saved()).pan, {});
    assert.deepEqual(errors, []);
  });

  it('écran moyen ou étroit (la page défile): masqué puis rouvert, ou agrandi puis rétabli, au clavier: la pastille puis le panneau viennent à l\'écran avec le focus; tout masqué, les terminaux descendent jusqu\'en bas', async () => {
    await reset();
    // l'élément qui a le focus, et s'il est à l'écran
    const focusOn = () => page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null; const r = el?.getBoundingClientRect();
      return el && r ? { key: el.dataset.key ?? el.dataset.panel ?? el.tagName, top: Math.round(r.top), bottom: Math.round(r.bottom), shown: r.top >= 0 && r.bottom <= innerHeight } : null;
    });
    try {
      for (const w of [1100, 900]) {
        await page.setViewportSize({ width: w, height: 800 });
        // Git, en bas de la page, masqué au clavier: le focus passe à sa pastille, dans l'en-tête en haut de la page
        await panel('git').locator('.lt.r').focus();
        await page.keyboard.press('Enter');
        assert.equal(await formOf('git'), 'hide');
        let f = await focusOn();
        assert.equal(f?.key, 'pshow:git');
        assert.ok(f?.shown, `${w} px: la pastille, à l'écran (${JSON.stringify(f)})`);
        // rouvert depuis la pastille: le focus va au panneau, en bas de la page, qui vient à l'écran
        await page.keyboard.press('Enter');
        assert.equal(await formOf('git'), 'open');
        f = await focusOn();
        assert.equal(f?.key, 'git');
        assert.ok(f?.shown, `${w} px: le panneau rouvert, à l'écran (${JSON.stringify(f)})`);
        // agrandi (en haut de la page), puis rétabli par le vert ou Échap: il retourne en bas de la page, qui le suit avec le focus
        for (const k of ['Enter', 'Escape']) {
          await panel('git').locator('.lt.g').focus(); await page.keyboard.press('Enter');
          assert.equal(await formOf('git'), 'max');
          await page.keyboard.press(k);
          assert.equal(await formOf('git'), 'open');
          f = await focusOn();
          assert.equal(f?.key, 'pw:max:git');
          assert.ok(f?.shown, `${w} px: rétabli (${k}), son bouton vert à l'écran (${JSON.stringify(f)})`);
        }
      }
      // 900 px, tous les panneaux masqués: pas de vide sous les terminaux, ils vont jusqu'en bas de la fenêtre
      for (const id of ['flow', 'tasks', 'code', 'git']) await panel(id).locator('.lt.r').click();
      await page.locator('#main').evaluate((el) => { el.scrollTop = 0; });
      const tw = (await page.locator(`#ck-terms .tw[data-run="${x.runId}"]`).boundingBox())!;
      assert.ok(tw.y + tw.height >= 800 - 30, `le terminal descend jusqu'en bas (${Math.round(tw.y + tw.height)} sur 800)`);
    } finally { await page.setViewportSize({ width: 1440, height: 900 }); await reset(); }
    assert.deepEqual(errors, []);
  });

  it('les trois panneaux du bas réduits: il ne reste que leurs barres, les terminaux prennent la hauteur', async () => {
    await reset();
    const top0 = (await sizeOf('#ck .ck-top')).h;
    for (const id of ['tasks', 'code', 'git']) await panel(id).locator('.lt.y').click();
    assert.deepEqual(await formsOf(['tasks', 'code', 'git']), ['bar', 'bar', 'bar']);
    assert.ok((await sizeOf('#ck .ck-bottom')).h <= 40, `leurs barres seules (${(await sizeOf('#ck .ck-bottom')).h} px)`);
    assert.ok((await sizeOf('#ck .ck-top')).h > top0 + 250, 'les terminaux et le Workflow prennent la hauteur');
    for (const id of ['tasks', 'code', 'git']) await panel(id).locator('.lt.y').click();
    assert.deepEqual(await formsOf(['tasks', 'code', 'git']), ['open', 'open', 'open']);
    assert.ok(Math.abs((await sizeOf('#ck .ck-top')).h - top0) <= 2);
  });

  it('poignée entre les rangées: glisser à la souris, flèches au clavier, double clic pour la taille d\'origine; gardée au rechargement', async () => {
    await reset();
    const split = page.locator('#ck .ck-split');
    assert.equal(await split.getAttribute('role'), 'separator');
    assert.equal(await split.getAttribute('aria-label'), 'Hauteur des terminaux et des panneaux du bas');
    const b0 = (await sizeOf('#ck .ck-bottom')).h;
    const s = (await split.boundingBox())!;
    await page.mouse.move(s.x + s.width / 2, s.y + 3); await page.mouse.down();
    await page.mouse.move(s.x + s.width / 2, s.y + 3 + 120, { steps: 6 }); await page.mouse.up();
    const b1 = (await sizeOf('#ck .ck-bottom')).h;
    assert.ok(Math.abs(b0 - 120 - b1) <= 3, `120 px de moins en bas (${b0} → ${b1})`);
    assert.equal(typeof (await saved()).split, 'number');
    await reload();
    assert.ok(Math.abs((await sizeOf('#ck .ck-bottom')).h - b1) <= 2, 'gardée au rechargement');
    await split.focus();
    await page.keyboard.press('ArrowUp');
    assert.ok((await sizeOf('#ck .ck-bottom')).h > b1 + 20, 'Flèche haut: les panneaux du bas grandissent');
    assert.match((await split.getAttribute('aria-valuetext')) ?? '', /^Terminaux \d+ %, panneaux du bas \d+ %$/);
    await split.dblclick();
    assert.ok(Math.abs((await sizeOf('#ck .ck-bottom')).h - b0) <= 2, 'double clic: la taille d\'origine');
    assert.equal((await saved()).split, null);
    await gitShown();
    assert.deepEqual(errors, []);
  });

  it('poignée: une fenêtre plus basse laisse toujours 200 px aux terminaux, rechargée aussi; une part extrême d\'une grande fenêtre reste au rechargement', async () => {
    await reset();
    const split = page.locator('#ck .ck-split');
    const top = async () => (await sizeOf('#ck .ck-top')).h;
    try {
      // les terminaux au plus petit (Début): 200 px
      await split.focus(); await page.keyboard.press('Home');
      assert.ok(Math.abs((await top()) - 200) <= 2, `Début: 200 px aux terminaux (${await top()})`);
      const s0 = (await saved()).split;
      // la fenêtre rapetisse (l'écran du portable après un grand écran)
      await page.setViewportSize({ width: 1440, height: 640 });
      await waitFor(async () => Math.abs((await top()) - 200) <= 2, 5000, 'toujours 200 px aux terminaux').catch(() => {});
      assert.ok(Math.abs((await top()) - 200) <= 2, `fenêtre plus basse: toujours 200 px (${await top()})`);
      assert.equal((await saved()).split, s0, 'la part choisie reste enregistrée');
      await reload();
      await waitFor(async () => Math.abs((await top()) - 200) <= 2, 5000, 'rechargée: 200 px').catch(() => {});
      assert.ok(Math.abs((await top()) - 200) <= 2, `rechargée: toujours 200 px (${await top()})`);
      // l'en-tête du cockpit passe sur deux lignes (pastilles, « Panneaux masqués »): les terminaux gardent leurs 200 px tout de
      // suite, pas seulement au rafraîchissement suivant
      await page.evaluate(() => { const l = document.createElement('div'); l.id = 'ck-ligne'; l.style.cssText = 'flex: 0 0 100%; height: 44px'; document.querySelector('#ck .ck-head')!.append(l); });
      await page.waitForTimeout(300);
      assert.ok(Math.abs((await top()) - 200) <= 2, `en-tête sur deux lignes: toujours 200 px (${await top()})`);
      await page.evaluate(() => document.getElementById('ck-ligne')?.remove());
      // grande fenêtre: les panneaux du bas au plus petit (Fin), moins de 10 % de la hauteur; gardé au rechargement
      await page.setViewportSize({ width: 1440, height: 1700 });
      await split.focus(); await page.keyboard.press('End');
      const b1 = (await sizeOf('#ck .ck-bottom')).h; const s1 = (await saved()).split;
      assert.ok(Math.abs(b1 - 140) <= 2 && typeof s1 === 'number' && s1 < 0.1, `Fin: 140 px en bas (${b1}, part ${s1})`);
      await reload();
      assert.equal((await saved()).split, s1, 'la part reste enregistrée');
      assert.ok(Math.abs((await sizeOf('#ck .ck-bottom')).h - b1) <= 2, `rechargée: toujours 140 px en bas (${(await sizeOf('#ck .ck-bottom')).h})`);
    } finally { await page.setViewportSize({ width: 1440, height: 900 }); await reset(); }
    assert.deepEqual(errors, []);
  });

  it('poignée: les bornes annoncées (aria-valuemin, aria-valuemax) sont celles que Début et Fin atteignent, et suivent la hauteur de la fenêtre', async () => {
    await reset();
    const split = page.locator('#ck .ck-split');
    const aria = () => split.evaluate((e) => ['aria-valuenow', 'aria-valuemin', 'aria-valuemax'].map((k) => Number(e.getAttribute(k))));
    // les bornes d'après la hauteur des deux rangées: au moins 200 px aux terminaux, 140 px aux panneaux du bas
    const expected = async () => { const total = (await sizeOf('#ck .ck-top')).h + (await sizeOf('#ck .ck-bottom')).h; return [Math.round(Math.min(0.5, 200 / total) * 100), Math.round((1 - Math.min(0.5, 140 / total)) * 100)]; };
    try {
      for (const hgt of [900, 700]) {
        await page.setViewportSize({ width: 1440, height: hgt });
        // la fenêtre change de hauteur: les bornes suivent, sans toucher la poignée
        const [lo, hi] = await expected();
        await waitFor(async () => { const a = await aria(); return Math.abs(a[1] - lo) <= 1 && Math.abs(a[2] - hi) <= 1; }, 5000, `${hgt} px: les bornes`).catch(() => {});
        let [now, min, max] = await aria();
        assert.ok(Math.abs(min - lo) <= 1 && Math.abs(max - hi) <= 1, `${hgt} px: bornes ${min}–${max}, attendues ${lo}–${hi}`);
        assert.ok(min > 0 && max < 100 && min <= now && now <= max, `${hgt} px: ${now} dans ${min}–${max}`);
        await split.focus();
        await page.keyboard.press('Home');
        [now, min, max] = await aria();
        assert.equal(now, min, `${hgt} px: Début, le minimum annoncé (${now}, ${min}–${max})`);
        await page.keyboard.press('End');
        [now, min, max] = await aria();
        assert.equal(now, max, `${hgt} px: Fin, le maximum annoncé (${now}, ${min}–${max})`);
        await page.keyboard.press('Enter');
        [now, min, max] = await aria();
        assert.ok(min <= now && now <= max, `${hgt} px: la taille d'origine, dans les bornes (${now}, ${min}–${max})`);
      }
    } finally { await page.setViewportSize({ width: 1440, height: 900 }); await reset(); }
    assert.deepEqual(errors, []);
  });

  it('un agent cliqué pendant qu\'un panneau est agrandi (Workflow, barre latérale, « Voir la console »): la disposition revient, son terminal se montre, clignote et prend le focus', async () => {
    await reset();
    const key = (await page.locator(`#ck-terms .tw[data-run="${x.runId}"]`).getAttribute('data-key'))!;
    const look = () => page.evaluate((run) => {
      const tw = document.querySelector(`#ck-terms .tw[data-run="${run}"]`) as HTMLElement; const r = tw.getBoundingClientRect();
      return { pmax: (document.querySelector('#ck') as HTMLElement).dataset.pmax ?? null, shown: r.width > 0 && r.height > 0, flash: tw.classList.contains('flash'),
        focusIn: tw.contains(document.activeElement), drawer: !!(window as unknown as { __hub: { drawer: unknown } }).__hub.drawer };
    }, x.runId);
    const shownWithFocus = async (what: string) => {
      await waitFor(async () => { const s = await look(); return s.shown && s.focusIn ? s : null; }, 5000, what).catch(() => {});
      assert.deepEqual(await look(), { pmax: null, shown: true, flash: true, focusIn: true, drawer: false }, what);
      assert.deepEqual(await formsOf(['flow', 'tasks', 'code', 'git']), ['open', 'open', 'open', 'open'], `${what}: la disposition d'avant`);
      assert.equal((await saved()).pmax, null, `${what}: rétabli aussi pour le rechargement`);
    };
    // Workflow agrandi: le bouton de l'agent, dans le panneau même
    await panel('flow').locator('.lt.g').click();
    assert.equal(await formOf('flow'), 'max');
    await page.locator(`#ck-flow-body [data-key="fb:${key}"]`).click();
    await shownWithFocus('Workflow agrandi, clic sur l\'agent dans le panneau');
    // Git agrandi: la ligne de l'agent dans la barre latérale
    await panel('git').locator('.lt.g').click();
    assert.equal(await formOf('git'), 'max');
    await page.locator(`#side-team .tt-row[data-run="${x.runId}"]`).click();
    await shownWithFocus('Git agrandi, clic sur l\'agent dans la barre latérale');
    // Tâches agrandi: la carte de la tâche, puis « Voir la console » dans son panneau
    await panel('tasks').locator('.lt.g').click();
    assert.equal(await formOf('tasks'), 'max');
    await page.locator(`#ck-board .tk[data-task="${x.taskId}"]`).first().click();
    await page.getByRole('button', { name: /Voir la console/ }).first().click();
    await shownWithFocus('Tâches agrandi, « Voir la console » de la tâche');
    assert.deepEqual(errors, []);
  });

  it('thème clair: une tâche a la même couleur sur la page et dans ses terminaux; teintes distinctes (ΔE2000 ≥ 12 entre elles, ≥ 17 avec les états, daltonismes compris) et lisibles sur la page, barre latérale comprise, comme dans le terminal', async () => {
    // la palette du thème clair (cockpit.css): les terminaux ne la remplacent plus par celle du thème sombre
    const css = readFileSync(new URL('../web/cockpit.css', import.meta.url), 'utf8');
    const block = /\[data-theme=light\]\s*\{([^}]*--tg-1[^}]*)\}/.exec(css)?.[1] ?? '';
    const pal = [0, 1, 2, 3, 4, 5].map((i) => new RegExp(`--tg-${i}:\\s*(#[0-9a-f]{6})`, 'i').exec(block)?.[1] ?? '');
    assert.ok(pal.every(Boolean), `palette claire: ${pal.join(' ')}`);
    assert.doesNotMatch(css, /(^|\})\s*\.tw\s*\{[^}]*--tg-\d/, 'les terminaux gardent les teintes du thème');
    for (const c of pal) {
      assert.ok(contrastOf(rgbOf(c), rgbOf('#ffffff')) >= 3, `${c} sur la page blanche: ${contrastOf(rgbOf(c), rgbOf('#ffffff')).toFixed(2)}`);
      assert.ok(contrastOf(rgbOf(c), rgbOf('#0f0f10')) >= 3, `${c} dans le terminal: ${contrastOf(rgbOf(c), rgbOf('#0f0f10')).toFixed(2)}`);
    }
    for (let i = 1; i <= 5; i++) for (let j = i + 1; j <= 5; j++) for (const k of [undefined, 'prot', 'deut'] as const) {
      const d = de2000(labOf(seenAs(rgbOf(pal[i]), k)), labOf(seenAs(rgbOf(pal[j]), k)));
      assert.ok(d >= 12, `tg-${i} / tg-${j} (${k ?? 'vision normale'}): ΔE2000 ${d.toFixed(1)}`);
    }
    // dans chaque thème, telles que Chrome les calcule: ses teintes à ΔE2000 ≥ 17 des couleurs d'état (celles de la page et celles
    // du terminal, daltonismes compris) et ≥ 3:1 sur les fonds de la page où sont leurs liserés et leurs points (la page, la barre
    // latérale, --panel2), le liseré de la barre latérale compris
    const colorOf = (c: string): RGB => (c.startsWith('#') ? rgbOf(c) : rgbaOf(c)[0]);
    for (const theme of ['light', 'dark']) {
      if ((await page.getAttribute('html', 'data-theme')) !== theme) await page.click('#theme-btn');
      const v = await page.evaluate((run) => {
        const root = getComputedStyle(document.documentElement); const tw = getComputedStyle(document.querySelector('#ck-terms .tw')!);
        const side = document.querySelector('#side')!; const row = document.querySelector(`#side-team .tt-row[data-run="${run}"]`)!;
        const get = (cs: CSSStyleDeclaration, k: string) => cs.getPropertyValue(k).trim();
        return { tg: [1, 2, 3, 4, 5].map((i) => get(root, `--tg-${i}`)), states: ['--ok', '--wait', '--bad'].flatMap((k) => [get(root, k), get(tw, k)]),
          bgs: { page: getComputedStyle(document.body).backgroundColor, side: getComputedStyle(side).backgroundColor, panel2: get(root, '--panel2') }, stripe: getComputedStyle(row).boxShadow };
      }, x.runId);
      for (const [where, bg] of Object.entries(v.bgs)) assert.ok(bg.startsWith('#') || rgbaOf(bg)[1] === 1, `${theme}: le fond ${where} est opaque (${bg})`);
      for (const [i, c] of v.tg.entries()) {
        for (const [where, bg] of Object.entries(v.bgs)) { const r = contrastOf(colorOf(c), colorOf(bg)); assert.ok(r >= 3, `${theme}, tg-${i + 1} ${c} sur ${where} (${bg}): ${r.toFixed(2)}:1`); }
        for (const s of v.states) for (const k of [undefined, 'prot', 'deut'] as const) {
          const d = de2000(labOf(seenAs(colorOf(c), k)), labOf(seenAs(colorOf(s), k)));
          assert.ok(d >= 17, `${theme}, tg-${i + 1} ${c} / état ${s} (${k ?? 'vision normale'}): ΔE2000 ${d.toFixed(1)}`);
        }
      }
      const stripe = /^(rgba?\([^)]*\))/.exec(v.stripe)?.[1];
      assert.ok(stripe, `${theme}: le liseré de sa tâche dans la barre latérale (${v.stripe})`);
      const r = contrastOf(rgbaOf(stripe)[0], colorOf(v.bgs.side));
      assert.ok(r >= 3, `${theme}: le liseré ${stripe} sur la barre latérale (${v.bgs.side}): ${r.toFixed(2)}:1`);
    }
    // à l'écran: le terminal (son liseré) et la barre latérale ont la même couleur pour la même tâche, en clair comme en sombre
    const colors = () => page.evaluate((run) => {
      const tw = document.querySelector(`#ck-terms .tw[data-run="${run}"]`)!; const row = document.querySelector(`#side-team .tt-row[data-run="${run}"]`)!;
      return { term: getComputedStyle(tw, '::after').backgroundColor, side: getComputedStyle(row).getPropertyValue('--tg').trim(), sideAsTerm: getComputedStyle(tw).getPropertyValue('--tg').trim(),
        all: [1, 2, 3, 4, 5].map((i) => [getComputedStyle(tw).getPropertyValue(`--tg-${i}`).trim(), getComputedStyle(document.documentElement).getPropertyValue(`--tg-${i}`).trim()]) };
    }, x.runId);
    for (const theme of ['light', 'dark']) {
      if ((await page.getAttribute('html', 'data-theme')) !== theme) await page.click('#theme-btn');
      assert.equal(await page.getAttribute('html', 'data-theme'), theme);
      const c = await colors();
      assert.ok(c.side, 'la barre latérale a la couleur de la tâche');
      assert.equal(c.sideAsTerm, c.side, `${theme}: même teinte dans le terminal et sur la page`);
      for (const [inTerm, onPage] of c.all) assert.equal(inTerm, onPage, `${theme}: le terminal garde la palette de la page`);
      const hexOf = (rgb: string) => `#${(rgb.match(/\d+/g) ?? []).slice(0, 3).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`;
      assert.equal(hexOf(c.term), c.side.toLowerCase(), `${theme}: le liseré du terminal a la couleur de la page`);
      if (theme === 'light') assert.ok(pal.map((p) => p.toLowerCase()).includes(c.side.toLowerCase()), 'une teinte de la palette claire');
      // la pastille d'une tâche, de chaque teinte, telle que Chrome la calcule: son texte ≥ 4.5:1 sur son fond teinté, dans la
      // barre de titre d'un terminal (les deux bouts de son dégradé) comme sur la page; dans la barre, son point a un liseré
      // ≥ 3:1 (le point y reste parfois seul)
      const chips = await page.evaluate((run) => {
        const chip = document.querySelector(`#ck-terms .tw[data-run="${run}"] .tw-bar .tg-chip`) as HTMLElement;
        const out: { where: string; tg: number; color: string; bg: string; ring: string }[] = [];
        for (const where of ['bar', 'page']) for (let i = 0; i <= 5; i++) {
          const k = chip.cloneNode(true) as HTMLElement; k.className = chip.className.replace(/\btg\d\b/, `tg${i}`);
          if (where === 'bar') chip.after(k); else document.querySelector('#ck .ck-head')!.append(k);
          const cs = getComputedStyle(k);
          out.push({ where, tg: i, color: cs.color, bg: cs.backgroundColor, ring: getComputedStyle(k.querySelector(':scope > i')!).boxShadow });
          k.remove();
        }
        return { bar: getComputedStyle(chip.closest('.tw-bar')!).backgroundImage, page: getComputedStyle(document.body).backgroundColor, out };
      }, x.runId);
      const barEnds = [...chips.bar.matchAll(/rgba?\([^)]*\)/g)].map((m) => rgbaOf(m[0])[0]);
      assert.equal(barEnds.length, 2, `le dégradé de la barre de titre: ${chips.bar}`);
      for (const k of chips.out) {
        const under = (k.where === 'bar' ? barEnds : [rgbaOf(chips.page)[0]]).map((g) => overOf(rgbaOf(k.bg), g));
        const text = Math.min(...under.map((g) => contrastOf(rgbaOf(k.color)[0], g)));
        assert.ok(text >= 4.5, `${theme}, pastille tg${k.tg} (${k.where === 'bar' ? 'barre de titre' : 'page'}): texte ${text.toFixed(2)}:1`);
        if (k.where !== 'bar') continue;
        const ring = /^(\w+\([^)]*\))/.exec(k.ring)?.[1];
        assert.ok(ring, `${theme}, tg${k.tg}: le point a un liseré dans la barre de titre (${k.ring})`);
        const rc = Math.min(...under.map((g) => contrastOf(rgbaOf(ring)[0], g)));
        assert.ok(rc >= 3, `${theme}, tg${k.tg}: liseré du point ${rc.toFixed(2)}:1`);
      }
    }
    assert.deepEqual(errors, []);
  });
});

describe('cockpit: barres de titre lisibles, défilement gardé quand une tâche passe devant, terminaux gardés (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const pipeN = (name: string, steps: Record<string, string[]>, roles: Record<string, string> = {}) => [`name: ${name}`, 'repo: demo', 'steps:', '  - { id: task, type: input }',
    ...Object.entries(steps).flatMap(([id, lines]) => [`  - id: ${id}`, '    type: agent', `    role: ${roles[id] ?? 'build'}`, '    node_cap: build', '    prompt: |', ...lines.map((l) => `      ${l}`)]),
    'edges:', ...Object.keys(steps).map((id) => `  - { from: task, to: ${id} }`), ''].join('\n');
  // un journal assez long pour défiler dans un terminal
  const SAYS = Array.from({ length: 40 }, (_, i) => `STUB say Ligne ${i + 1} du journal de l'agent, assez longue pour remplir son terminal.`);
  async function launch(title: string, pipeline: string) {
    const task = await call('POST', '/api/tasks', { project: 'demo', title });
    const pr = (await call('POST', `/api/tasks/${task.id}/launch`, { pipeline: `demo/${pipeline}.yml` })).pipelineRunId as string;
    const run = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id=? AND step_id='b'`, pr), 20_000, `agent de « ${title} »`);
    return { task: task as { id: string; key: string }, prId: pr, runId: run.id };
  }
  const prs: string[] = [];
  const stopAll = async () => { for (const id of prs.splice(0)) await call('POST', `/api/pipeline-runs/${id}/cancel`, {}).catch(() => {}); };
  const blur = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const refresh = (p: Page = page) => p.evaluate(() => (window as unknown as { __hub: { hooks: { refresh(): Promise<void> } } }).__hub.hooks.refresh());
  // la barre de titre de chaque terminal, mesurée: le nom (entier, pas coupé), ce qui déborde, la pastille, « ↻ », l'état
  const barsOf = (ids: string[]) => page.evaluate((ids) => ids.map((id) => {
    const tw = document.querySelector(`#ck-terms .tw[data-run="${id}"]`) as HTMLElement | null; if (!tw) return null;
    const q = (s: string) => tw.querySelector(s) as HTMLElement; const nm = q('.tw-name'); const bar = q('.tw-bar'); const br = bar.getBoundingClientRect();
    const chip = q('.tw-tg .tg-chip'); const ctx = q('.tw-ctx'); const last = q('.tw-bar > button:last-child').getBoundingClientRect();
    return { id, w: Math.round(tw.getBoundingClientRect().width), fit: tw.dataset.fit || '', name: nm.innerText, full: nm.title.split(' · ')[0],
      nameIn: nm.scrollWidth <= nm.clientWidth + 1 && nm.getBoundingClientRect().right <= br.right, fits: bar.scrollWidth <= bar.clientWidth + 1 && last.right <= br.right + 0.5,
      chip: chip?.textContent, chipAfter: chip ? getComputedStyle(chip, '::after').content : '', ctx: !ctx.classList.contains('hidden'),
      // la clé, si elle reste dans l'arbre d'accessibilité (pas display: none)
      keyRead: chip && getComputedStyle(chip.querySelector(':scope > span')!).display !== 'none' ? chip.querySelector(':scope > span')!.textContent : null, ctxLabel: !!ctx.querySelector('.lb')?.getClientRects().length, ctxTip: ctx.title,
      // l'état: son mot, et s'il se voit (pas réduit à son point)
      st: q('.tw-st').textContent, stShown: (q('.tw-st .bt')?.getBoundingClientRect().width ?? 0) > 8 };
  }), ids);

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 6 }] });
    writePipeline(t.sb.brains, 'demo/vite.yml', pipeOf('vite', 'STUB sleep 1'));
    writePipeline(t.sb.brains, 'demo/echec.yml', pipeOf('echec', 'STUB exit 1'));
    // une question, puis (la réponse donnée) une reprise qui finit: deux sessions dans la même chaîne
    writePipeline(t.sb.brains, 'demo/question.yml', pipeOf('question', 'STUB ask Quelle base de données ?|PostgreSQL|SQLite'));
    // un manager et un dev (des sessions à reprendre), puis le manager t'attend (une question) pendant que deux devs travaillent
    writePipeline(t.sb.brains, 'demo/mprep.yml', pipeN('mprep', { m: ['STUB sleep 1'], b: ['STUB sleep 1'] }, { m: 'manager' }));
    writePipeline(t.sb.brains, 'demo/mtrio.yml', pipeN('mtrio', { m: ['STUB sleep 2', 'STUB ask Quelle base de données ?|PostgreSQL|SQLite'], b: ['STUB sleep 90'], c: ['STUB sleep 90'] }, { m: 'manager' }));
    writePipeline(t.sb.brains, 'demo/prep.yml', pipeN('prep', { b: ['STUB sleep 1'], c: ['STUB sleep 1'], d: ['STUB sleep 1'] }));
    writePipeline(t.sb.brains, 'demo/trio.yml', pipeN('trio', { b: ['STUB sleep 90'], c: ['STUB sleep 90'], d: ['STUB sleep 90'] }));
    writePipeline(t.sb.brains, 'demo/bavard.yml', pipeN('bavard', { b: [...SAYS, 'STUB sleep 90'] }));
    writePipeline(t.sb.brains, 'demo/duoq.yml', pipeN('duoq', { b: [...SAYS, 'STUB sleep 90'], c: ['STUB sleep 10', 'STUB ask Quelle base de données ?|PostgreSQL|SQLite'] }));
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('ck:autoCloseMs', '1500'); } catch { /* stockage indisponible */ } });
    page = await ctx.newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} ${m.location().url}`); });
    await page.goto(base);
    await page.waitForSelector('#ck[data-p=demo] #ck-terms .tw.empty');
  });
  after(async () => { await stopAll(); await browser?.close(); await close?.(); await t?.close(); });
  // chaque test repart d'un cockpit sans agent (un test raté n'en laisse pas au suivant, ni ses serveurs occupés)
  afterEach(async () => {
    await stopAll();
    if (!page) return;
    await page.setViewportSize({ width: 1440, height: 900 });
    await waitFor(async () => (await page.locator('#ck-terms .tw[data-run]').count()) === 0, 20_000, 'terminaux fermés');
  });

  it('barre de titre étroite: le nom de l\'agent n\'est jamais coupé, avec « ↻ contexte », la pastille de sa tâche et son état; les pastilles se resserrent', async () => {
    // des sessions à reprendre (« ↻ contexte »), puis trois agents d'une même tâche au travail
    const p = await launch('Préparation', 'prep');
    await waitFor(() => t.hub.db.all(`SELECT id FROM runs WHERE pipeline_run_id=? AND state='done'`, p.prId).length === 3, 30_000, 'préparation finie');
    const x = await launch('Refonte de la page de connexion', 'trio'); prs.push(x.prId);
    const runs = await waitFor(() => { const r = t.hub.db.all<{ id: string; reused_from: string | null }>(`SELECT id, reused_from FROM runs WHERE pipeline_run_id=? AND state='running'`, x.prId); return r.length === 3 ? r : null; }, 30_000, 'trois agents au travail');
    assert.ok(runs.some((r) => r.reused_from), 'au moins une session reprise');
    const bars = () => barsOf(runs.map((r) => r.id));
    for (const w of [1920, 1728, 1440, 1400, 1366, 960, 900]) {
      await page.setViewportSize({ width: w, height: 900 });
      // la grille et les barres se refont après le changement de taille (les colonnes une image plus tard: d'ici là, les
      // terminaux encore dans les colonnes d'avant se resserrent plus): on attend l'état final, où tout tient, état écrit
      let last: Awaited<ReturnType<typeof bars>> = [];
      await waitFor(async () => { last = await bars(); return last.every((b) => b && b.nameIn && b.fits && b.stShown) ? last : null; }, 5000, `${w} px: tout tient`).catch(() => {});
      assert.equal(last.length, 3, `${w} px: les trois terminaux mesurés`);
      for (const b of last) {
        assert.ok(b, `${w} px: un terminal par agent`);
        assert.equal(b.name, b.full, `${w} px: le nom entier (${JSON.stringify(b)})`);
        assert.ok(b.nameIn, `${w} px: le nom n'est pas coupé (${JSON.stringify(b)})`);
        assert.ok(b.fits, `${w} px: rien ne sort de la barre (${JSON.stringify(b)})`);
        assert.equal(b.chip, x.task.key, 'la clé de la tâche reste dans la pastille (info-bulle, lecteurs d\'écran)');
        assert.equal(b.st, 'travaille', 'l\'état reste');
        assert.ok(b.stShown, `${w} px: le mot de l'état se voit (${JSON.stringify(b)})`);
        // dans l'ordre: d'abord « ↻ contexte » → « ↻ », ensuite la pastille → son point et « #n »
        // « #8 » pour l'œil seulement (texte de remplacement vide): les lecteurs d'écran lisent la clé entière
        if (/\b3\b/.test(b.fit)) {
          assert.match(b.fit, /^1 2 3\b/);
          if (/\b5\b/.test(b.fit)) assert.equal(b.chipAfter, 'none');
          else assert.match(b.chipAfter, new RegExp(`^"#${/-(\d+)$/.exec(x.task.key)![1]}"( / "")?$`));
          assert.equal(b.keyRead, x.task.key, 'la clé entière reste lue (cachée à l\'œil seulement)');
        }
        if (b.ctx) { assert.match(b.ctxTip, /^Cette session continue la précédente/); assert.equal(b.ctxLabel, !b.fit, `« contexte » écrit tant que la barre a la place (${JSON.stringify(b)})`); }
      }
      if (w === 1920) assert.ok(last.some((b) => b && !b.fit), '1920 px: une barre entière, sans rien resserrer');
      if (w === 900) assert.ok(last.some((b) => b && /\b3\b/.test(b.fit)), '900 px: des pastilles resserrées');
    }
    assert.deepEqual(errors, []);
  });

  it('un manager t\'attend avec une session reprise, dans un terminal étroit (900 px): son nom entier et le mot « t\'attend » restent, les pastilles cèdent d\'abord', async () => {
    const p = await launch('Préparation du manager', 'mprep');
    await waitFor(() => t.hub.db.all(`SELECT id FROM runs WHERE pipeline_run_id=? AND state='done'`, p.prId).length === 2, 30_000, 'préparation finie');
    const x = await launch('Ajouter une page de paramètres utilisateur avec export', 'mtrio'); prs.push(x.prId);
    const m = await waitFor(() => t.hub.db.get<{ id: string; reused_from: string | null }>(`SELECT id, reused_from FROM runs WHERE pipeline_run_id=? AND step_id='m' AND state='waiting_human'`, x.prId), 30_000, 'le manager t\'attend');
    assert.ok(m.reused_from, 'sa session est reprise (« ↻ »)');
    await page.waitForSelector(`#ck-terms .tw.s-wait[data-run="${m.id}"]`, { timeout: 20_000 });
    for (const w of [1366, 900]) {
      await page.setViewportSize({ width: w, height: 900 });
      let last: Awaited<ReturnType<typeof barsOf>> = [];
      // l'état final (colonnes refaites, barre réajustée): tout tient, « t'attend » écrit
      await waitFor(async () => { last = await barsOf([m.id]); return last[0] && last[0].nameIn && last[0].fits && last[0].stShown ? last : null; }, 5000, `${w} px: tout tient`).catch(() => {});
      const b = last[0];
      assert.ok(b, `${w} px: le terminal du manager`);
      assert.ok(b.ctx, 'session reprise: « ↻ »');
      assert.equal(b.name, b.full, `${w} px: le nom entier (${JSON.stringify(b)})`);
      assert.ok(b.nameIn && b.fits, `${w} px: le nom n'est pas coupé, rien ne déborde (${JSON.stringify(b)})`);
      assert.equal(b.st, 't\'attend');
      assert.ok(b.stShown, `${w} px: « t'attend » se voit, pas seulement son point (${JSON.stringify(b)})`);
    }
    assert.deepEqual(errors, []);
  });

  it('une tâche passe devant (un de ses agents t\'attend): les terminaux gardent leur défilement, et le moins possible bouge', async () => {
    const a = await launch('Journal A', 'bavard'); prs.push(a.prId);
    const b = await launch('Journal B', 'duoq'); prs.push(b.prId);
    const c = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id=? AND step_id='c'`, b.prId), 20_000, 'B2');
    const feed = (run: string) => page.locator(`#ck-terms .tw[data-run="${run}"] .tw-body`);
    for (const run of [a.runId, b.runId]) {
      await feed(run).waitFor({ timeout: 15_000 });
      await waitFor(async () => ((await feed(run).textContent()) ?? '').includes('Ligne 40') && await feed(run).evaluate((el) => el.scrollHeight > el.clientHeight + 120), 20_000, 'un journal qui défile');
    }
    assert.equal(await page.locator('#ck-terms .tw-gh').first().getAttribute('data-tg'), a.prId, 'A d\'abord');
    // chaque journal lu au milieu (plus collé à la fin)
    const mid = (run: string) => feed(run).evaluate((el) => { el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2); el.dispatchEvent(new Event('scroll')); return el.scrollTop; });
    const at: Record<string, number> = { [a.runId]: await mid(a.runId), [b.runId]: await mid(b.runId) };
    await page.waitForTimeout(300);
    for (const run of [a.runId, b.runId]) assert.equal(await feed(run).evaluate((el) => (el as HTMLElement & { __cc?: { pinned: boolean } }).__cc?.pinned), false, 'lu au milieu: plus collé à la fin');
    assert.equal(await page.locator(`#ck-terms .tw.s-wait[data-run="${c.id}"]`).count(), 0, 'B2 ne t\'attend pas encore');
    // les terminaux remis dans la grille (retirés puis réinsérés)
    await page.evaluate(() => {
      const w = window as unknown as { __moves: string[] }; w.__moves = [];
      new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n instanceof HTMLElement && n.matches('.tw[data-run]')) w.__moves.push(n.dataset.run!); })
        .observe(document.querySelector('#ck-terms')!, { childList: true });
    });
    // B2 pose sa question: la tâche B passe devant la tâche A
    await page.waitForSelector(`#ck-terms .tw.s-wait[data-run="${c.id}"]`, { timeout: 30_000 });
    await waitFor(async () => (await page.locator('#ck-terms .tw-gh').first().getAttribute('data-tg')) === b.prId, 10_000, 'B devant A');
    await page.waitForTimeout(400);
    for (const run of [a.runId, b.runId]) {
      const top = await feed(run).evaluate((el) => el.scrollTop);
      assert.ok(Math.abs(top - at[run]) <= 2, `${run === a.runId ? 'A1' : 'B1'}: défilement gardé (${at[run]} → ${top})`);
    }
    const moves = await page.evaluate(() => (window as unknown as { __moves: string[] }).__moves);
    assert.ok(moves.some((r) => r === a.runId || r === b.runId), `un des deux journaux a bien été déplacé: ${JSON.stringify(moves)}`);
    assert.ok(new Set(moves).size < 3, `le moins possible bouge: ${JSON.stringify(moves)}`);
    assert.deepEqual(errors, []);
  });

  it('« Garder » et rouvert: le terminal reste là plus de 3 minutes après la fin de l\'agent; fermé, il reste un moment dans « Terminés »', async () => {
    // une page à part, avec une horloge qu'on peut avancer (la fin des agents, elle, est l'heure du hub)
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('ck:autoCloseMs', '1500'); } catch { /* stockage indisponible */ } });
    const p2 = await ctx.newPage(); const errs: string[] = [];
    p2.on('pageerror', e => errs.push(`pageerror: ${e.message}`));
    try {
      await p2.clock.install();
      await p2.goto(base); await p2.waitForSelector('#ck[data-p=demo] #ck-terms');
      const x = await launch('Garder longtemps', 'vite'); const y = await launch('Rouvrir longtemps', 'vite');
      const tw = p2.locator(`#ck-terms .tw[data-run="${x.runId}"]`); const ytw = p2.locator(`#ck-terms .tw[data-run="${y.runId}"]`);
      await p2.waitForSelector(`#ck-terms .tw[data-run="${x.runId}"] .tw-auto:not(.hidden)`, { timeout: 20_000 });
      await tw.locator('button.tw-keep').click();
      await p2.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      // l'autre se ferme tout seul, puis il est rouvert depuis « Terminés »
      await ytw.waitFor({ state: 'detached', timeout: 20_000 });
      const yKey = (await p2.locator(`#side-team .tt-row[data-run="${y.runId}"]`).getAttribute('data-agent'))!;
      await p2.locator(`#ck-terms .tw-closed [data-key="reopen:${yKey}"]`).click();
      await ytw.waitFor();
      await p2.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      // quatre minutes plus tard (le hub, lui, oublie une session finie au bout de 3 minutes): toujours là
      await p2.clock.fastForward('04:00');
      await p2.waitForTimeout(7000);                         // un rafraîchissement (toutes les 6 s) au moins
      assert.equal(await tw.count(), 1, '« Garder »: toujours ouvert');
      assert.equal(await ytw.count(), 1, 'rouvert: toujours ouvert');
      // fermé: il rejoint « Terminés » (il n'en disparaît pas aussitôt)
      const xKey = (await tw.getAttribute('data-key'))!;
      await tw.locator('.lt.r').click();
      await tw.waitFor({ state: 'detached' });
      await p2.waitForTimeout(7000);
      assert.equal(await p2.locator(`#ck-terms .tw-closed [data-key="reopen:${xKey}"]`).count(), 1, 'dans « Terminés »');
      // borné: 3 minutes après sa fermeture, il n'y est plus; le terminal rouvert, toujours affiché, reste
      await p2.clock.fastForward('04:00');
      await p2.waitForTimeout(7000);
      assert.equal(await p2.locator(`#ck-terms .tw-closed [data-key="reopen:${xKey}"]`).count(), 0, 'plus dans « Terminés » 3 minutes après');
      assert.equal(await ytw.count(), 1);
      assert.deepEqual(errs, []);
    } finally { await ctx.close(); }
  });

  it('« Garder »: le terminal, puis sa place dans « Terminés », restent quand 60 sessions plus récentes d\'un autre projet le sortent de l\'état du hub', async () => {
    const x = await launch('Garder malgré les autres projets', 'vite');
    const tw = page.locator(`#ck-terms .tw[data-run="${x.runId}"]`);
    await page.waitForSelector(`#ck-terms .tw[data-run="${x.runId}"] .tw-auto:not(.hidden)`, { timeout: 20_000 });
    await tw.locator('button.tw-keep').click();
    await blur();
    const key = (await tw.getAttribute('data-key'))!;
    // l'état du hub (/api/state) ne liste que les 60 sessions les plus récentes, tous projets confondus
    const fakes = Array.from({ length: 60 }, (_, i) => `r_autre${String(i).padStart(3, '0')}`); const now = Date.now();
    const inState = () => page.evaluate((id) => (window as unknown as { __hub: { state: { runs: { id: string }[] } } }).__hub.state.runs.some((r) => r.id === id), x.runId);
    try {
      for (const [i, id] of fakes.entries()) t.hub.db.run(`INSERT INTO runs(id, node_id, repo, role, state, task, created_at, finished_at) VALUES (?, 'dev-hub', 'other', 'build', 'done', '{}', ?, ?)`, id, now + i, now + i);
      await waitFor(async () => { await refresh(); return !(await inState()); }, 10_000, 'l\'agent sorti de l\'état du hub');
      await refresh(); await page.waitForTimeout(300);
      assert.equal(await tw.count(), 1, '« Garder »: toujours ouvert');
      assert.equal(await page.locator(`#side-team .tt-row[data-run="${x.runId}"]`).count(), 1, 'toujours dans l\'équipe (barre latérale)');
      // fermé: il rejoint « Terminés » et y reste (il n'est toujours pas dans l'état du hub)
      await tw.locator('.lt.r').click();
      await tw.waitFor({ state: 'detached' });
      await refresh(); await page.waitForTimeout(300);
      assert.equal(await inState(), false);
      assert.equal(await page.locator(`#ck-terms .tw-closed [data-key="reopen:${key}"]`).count(), 1, 'dans « Terminés »');
    } finally {
      for (const id of fakes) t.hub.db.run('DELETE FROM runs WHERE id=?', id);
      if (await tw.count()) await tw.locator('.lt.r').click().catch(() => {});
    }
    assert.deepEqual(errors, []);
  });

  it('« Garder » une reprise (l\'agent a posé une question, la réponse l\'a relancé): rechargé, puis sorti de l\'état du hub après sa racine, le terminal garde la bonne session, même redessiné avant d\'être relu', async () => {
    const x = await launch('Question puis fin', 'question');
    await waitFor(() => t.hub.db.get(`SELECT id FROM runs WHERE id=? AND state='waiting_human'`, x.runId), 20_000, 'la question');
    const child = (await call('POST', `/api/runs/${x.runId}/answer`, { text: 'PostgreSQL' })).id as string;
    await waitFor(() => t.hub.db.get(`SELECT id FROM runs WHERE id=? AND state='done'`, child), 20_000, 'la reprise finie');
    const tw = page.locator(`#ck-terms .tw[data-run="${child}"]`);
    await page.waitForSelector(`#ck-terms .tw[data-run="${child}"] .tw-auto:not(.hidden)`, { timeout: 20_000 });
    await tw.locator('button.tw-keep').click();
    await blur();
    const key = (await tw.getAttribute('data-key'))!;
    type Hub = { __hub: { state: { runs: { id: string }[] }; ck: { keep: Map<string, string> }; hooks: { render(): void } } };
    const look = () => page.evaluate(({ root, kept }) => {
      const S = (window as unknown as Hub).__hub; const runs = S.state.runs;
      return { root: runs.some((r) => r.id === root), kept: runs.some((r) => r.id === kept), keep: S.ck.keep.get(root) ?? null };
    }, { root: x.runId, kept: child });
    const at = (id: string) => t.hub.db.get<{ created_at: number }>('SELECT created_at FROM runs WHERE id=?', id)!.created_at;
    const tR = at(x.runId); const tC = at(child);
    // l'état du hub ne liste que les 60 sessions les plus récentes: 60 sessions d'un autre projet entre la question et la reprise
    // en sortent la racine (la question), pas la reprise; puis 60 plus récentes en sortent la reprise
    const mid = Array.from({ length: 60 }, (_, i) => `r_entre${String(i).padStart(3, '0')}`);
    const late = Array.from({ length: 60 }, (_, i) => `r_apres${String(i).padStart(3, '0')}`);
    const ins = (id: string, ts: number) => t.hub.db.run(`INSERT INTO runs(id, node_id, repo, role, state, task, created_at, finished_at) VALUES (?, 'dev-hub', 'other', 'build', 'done', '{}', ?, ?)`, id, ts, ts);
    try {
      for (const [i, id] of mid.entries()) ins(id, tR + 1 + Math.floor(((tC - tR - 2) * i) / 60));
      await waitFor(async () => { await refresh(); const s = await look(); return !s.root && s.kept; }, 10_000, 'la question sortie de l\'état du hub, pas la reprise');
      // rechargé: la chaîne gardée est relue par son id (pas d'état précédent d'où la reprendre)
      await page.reload(); await page.waitForSelector('#ck[data-p=demo] #ck-terms');
      await tw.waitFor({ timeout: 15_000 }); await refresh(); await page.waitForTimeout(300);
      assert.deepEqual(await look(), { root: false, kept: true, keep: child }, 'rechargé: toujours gardé');
      // la reprise sort à son tour de l'état; le cockpit est redessiné avant d'avoir relu quoi que ce soit (un événement en direct, un clic)
      const now = Date.now(); for (const [i, id] of late.entries()) ins(id, now + i);
      await page.evaluate(async () => {
        const path = '/core.js'; const { api } = await import(path); const S = (window as unknown as Hub).__hub;
        S.state = await api('/api/state'); S.hooks.render();
      });
      await page.waitForTimeout(300);
      assert.deepEqual(await look(), { root: false, kept: false, keep: child }, 'toujours gardé, sur la reprise (pas sur la question)');
      assert.equal(await tw.count(), 1, 'le terminal montre toujours la reprise');
      assert.equal(await page.locator(`#ck-terms .tw[data-key="${key}"]`).getAttribute('data-run'), child);
      await refresh(); await page.waitForTimeout(2000);                // plus long que la fermeture automatique (1,5 s)
      assert.equal(await tw.count(), 1, 'relu: toujours ouvert');
      // fermé: dans « Terminés », pour la reprise
      await tw.locator('.lt.r').click();
      await tw.waitFor({ state: 'detached' });
      await refresh(); await page.waitForTimeout(300);
      assert.equal(await page.locator(`#ck-terms .tw-closed [data-key="reopen:${key}"]`).count(), 1, 'dans « Terminés »');
    } finally {
      for (const id of [...mid, ...late]) t.hub.db.run('DELETE FROM runs WHERE id=?', id);
      if (await tw.count()) await tw.locator('.lt.r').click().catch(() => {});
    }
    assert.deepEqual(errors, []);
  });

  it('« Garder », puis une discussion avec l\'agent depuis une autre page, sortie de l\'état du hub avant ton retour: revenu au cockpit, sa chaîne est relue et la discussion y est', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p2 = await ctx.newPage(); const errs: string[] = [];
    p2.on('pageerror', e => errs.push(`pageerror: ${e.message}`));
    const late = Array.from({ length: 60 }, (_, i) => `r_loin${String(i).padStart(3, '0')}`);
    try {
      await p2.clock.install();
      await p2.goto(base); await p2.waitForSelector('#ck[data-p=demo] #ck-terms');
      const x = await launch('Discussion depuis une autre page', 'vite');
      const tw = p2.locator(`#ck-terms .tw[data-run="${x.runId}"]`);
      await p2.waitForSelector(`#ck-terms .tw[data-run="${x.runId}"] .tw-auto:not(.hidden)`, { timeout: 20_000 });
      await tw.locator('button.tw-keep').click();
      await p2.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      // sur la page Tâches: une discussion avec l'agent (une reprise de sa session), puis 60 sessions plus récentes d'un autre
      // projet la sortent de l'état du hub, elle et sa racine; un moment passe
      await openTab(p2, 'tasks');
      const chat = (await call('POST', `/api/runs/${x.runId}/message`, { text: 'Une dernière vérification ?' })).id as string;
      await waitFor(() => t.hub.db.get(`SELECT id FROM runs WHERE id=? AND state='done'`, chat), 20_000, 'la discussion finie');
      await refresh(p2);
      const now = Date.now(); for (const [i, id] of late.entries()) t.hub.db.run(`INSERT INTO runs(id, node_id, repo, role, state, task, created_at, finished_at) VALUES (?, 'dev-hub', 'other', 'build', 'done', '{}', ?, ?)`, id, now + i, now + i);
      await refresh(p2); await refresh(p2);
      await p2.clock.fastForward('00:30');
      // de retour au cockpit: la chaîne gardée est relue, la discussion en est la dernière session (elle a fait repartir
      // l'agent: « Garder » est levé, le terminal rejoint « Terminés »); rouvert, il la montre
      await openTab(p2, 'cockpit'); await p2.waitForSelector('#ck[data-p=demo] #ck-terms'); await refresh(p2);
      const lastOf = () => p2.evaluate(async (root) => {
        const path = '/team.js'; const m = await import(path);
        const a = m.teamModel('demo').agents.find((a: { chain: { root: { id: string } } | null }) => a.chain && a.chain.root.id === root);
        return a ? { run: a.run.id as string, key: a.key as string } : null;
      }, x.runId);
      await waitFor(async () => (await lastOf())?.run === chat, 10_000, 'la discussion, dernière session de sa chaîne').catch(() => {});
      const got = await lastOf();
      assert.equal(got?.run, chat, 'relue: la discussion est la dernière session de sa chaîne');
      // sa place (une place en plus, « Dev 17 ») a pu changer de numéro pendant que l'équipe ne la connaissait plus
      const re = p2.locator(`#ck-terms .tw-closed [data-key="reopen:${got!.key}"]`);
      await re.waitFor({ timeout: 15_000 });
      await re.click();
      await p2.locator(`#ck-terms .tw[data-run="${chat}"]`).waitFor({ timeout: 10_000 });
      assert.deepEqual(errs, []);
    } finally {
      for (const id of late) t.hub.db.run('DELETE FROM runs WHERE id=?', id);
      await ctx.close();
    }
  });

  it('agent en échec, jamais fermé: son terminal (« Relancer ») est toujours là après 4 minutes passées sur une autre page', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p2 = await ctx.newPage(); const errs: string[] = [];
    p2.on('pageerror', e => errs.push(`pageerror: ${e.message}`));
    let runId = '';
    try {
      await p2.clock.install();
      await p2.goto(base); await p2.waitForSelector('#ck[data-p=demo] #ck-terms');
      runId = (await launch('Échec à relancer', 'echec')).runId;
      const tw = p2.locator(`#ck-terms .tw.s-fail[data-run="${runId}"]`);
      await tw.waitFor({ timeout: 20_000 });
      // 4 minutes sur la page Tâches (le cockpit n'est pas redessiné), le hub rafraîchi entre-temps
      await openTab(p2, 'tasks');
      for (let i = 0; i < 8; i++) { await p2.clock.fastForward('00:30'); await refresh(p2); }
      await openTab(p2, 'cockpit');
      await p2.waitForSelector('#ck[data-p=demo] #ck-terms'); await refresh(p2); await p2.waitForTimeout(300);
      assert.equal(await tw.count(), 1, 'toujours affiché');
      assert.equal(await p2.locator(`#side-team .tt-row[data-run="${runId}"]`).count(), 1, 'toujours dans l\'équipe (barre latérale)');
      assert.deepEqual(errs, []);
    } finally {
      await ctx.close();
      // la page principale: l'échec ne se ferme pas tout seul
      const main = page.locator(`#ck-terms .tw[data-run="${runId}"] .lt.r`);
      if (runId && await main.count()) await main.click().catch(() => {});
    }
  });

  it('agent en échec, jamais fermé, sorti de l\'état du hub pendant 4 minutes sur une autre page: revenu au cockpit, son terminal est là (pas perdu au premier dessin)', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p2 = await ctx.newPage(); const errs: string[] = [];
    p2.on('pageerror', e => errs.push(`pageerror: ${e.message}`));
    const late = Array.from({ length: 60 }, (_, i) => `r_tard${String(i).padStart(3, '0')}`);
    let runId = '';
    try {
      await p2.clock.install();
      await p2.goto(base); await p2.waitForSelector('#ck[data-p=demo] #ck-terms');
      runId = (await launch('Échec sorti de l\'état', 'echec')).runId;
      const tw = p2.locator(`#ck-terms .tw.s-fail[data-run="${runId}"]`);
      await tw.waitFor({ timeout: 20_000 });
      // sur la page Tâches: 60 sessions plus récentes d'un autre projet le sortent de l'état du hub, 4 minutes passent
      await openTab(p2, 'tasks');
      const now = Date.now(); for (const [i, id] of late.entries()) t.hub.db.run(`INSERT INTO runs(id, node_id, repo, role, state, task, created_at, finished_at) VALUES (?, 'dev-hub', 'other', 'build', 'done', '{}', ?, ?)`, id, now + i, now + i);
      for (let i = 0; i < 8; i++) { await p2.clock.fastForward('00:30'); await refresh(p2); }
      assert.equal(await p2.evaluate((id) => (window as unknown as { __hub: { state: { runs: { id: string }[] } } }).__hub.state.runs.some((r) => r.id === id), runId), false, 'plus dans l\'état du hub');
      // de retour: le cockpit est dessiné une fois avant d'être relu; ce dessin ne doit pas oublier qu'il était ouvert
      await openTab(p2, 'cockpit');
      await p2.waitForSelector('#ck[data-p=demo] #ck-terms'); await refresh(p2);
      await tw.waitFor({ timeout: 10_000 }).catch(() => {});
      assert.equal(await tw.count(), 1, 'toujours affiché');
      const saved = await p2.evaluate(() => JSON.parse(localStorage.getItem('ck:demo') || '{}').open as [string, string][]);
      assert.ok(saved.some(([root]) => root === runId), 'toujours ouvert (enregistré)');
      assert.deepEqual(errs, []);
    } finally {
      for (const id of late) t.hub.db.run('DELETE FROM runs WHERE id=?', id);
      await ctx.close();
      await refresh(page);
      const main = page.locator(`#ck-terms .tw[data-run="${runId}"] .lt.r`);
      if (runId && await main.count()) await main.click().catch(() => {});
    }
  });

  it('deux onglets sur le même projet: ce que tu règles dans l\'un (panneaux, « Garder ») vaut aussitôt dans l\'autre, dont les écritures ne le défont pas; rechargé, tout est là', async () => {
    // deux onglets du même navigateur: le même stockage local (ck:demo), une horloge qu'on peut avancer (celle des deux)
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('ck:autoCloseMs', '6000'); } catch { /* stockage indisponible */ } });
    const A = await ctx.newPage(); const B = await ctx.newPage(); const errs: string[] = [];
    for (const p of [A, B]) p.on('pageerror', e => errs.push(`pageerror: ${e.message}`));
    const pane = (p: Page, id: string) => p.locator(`#ck .ck-panel[data-panel="${id}"]`);
    const forms = (p: Page, ids: string[]) => Promise.all(ids.map((id) => pane(p, id).getAttribute('data-form')));
    const stored = () => A.evaluate(() => JSON.parse(localStorage.getItem('ck:demo') ?? '{}') as { pan?: Record<string, string>; keep?: [string, string][]; max?: string | null });
    try {
      await ctx.clock.install();
      const w = await launch('Travail long, vu de deux onglets', 'bavard'); prs.push(w.prId);
      for (const p of [A, B]) { await p.goto(base); await p.waitForSelector(`#ck[data-p=demo] #ck-terms .tw[data-run="${w.runId}"]`, { timeout: 20_000 }); }
      // un agent finit: « Garder » dans A pendant son compte à rebours (B le voit compter aussi)
      const f = await launch('Fini, gardé dans un onglet', 'vite');
      for (const p of [A, B]) await p.waitForSelector(`#ck-terms .tw[data-run="${f.runId}"] .tw-auto:not(.hidden)`, { timeout: 20_000 });
      await A.locator(`#ck-terms .tw[data-run="${f.runId}"] button.tw-keep`).click();
      await A.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      // A masque Git et réduit Code
      await pane(A, 'git').locator('.lt.r').click();
      await pane(A, 'code').locator('.lt.y').click();
      // B le reprend aussitôt, sans rechargement: la disposition, et le terminal gardé (plus de compte à rebours)
      await waitFor(async () => JSON.stringify(await forms(B, ['git', 'code'])) === '["hide","rail"]', 5000, 'B reprend la disposition de A').catch(() => {});
      assert.deepEqual(await forms(B, ['git', 'code']), ['hide', 'rail'], 'B: la disposition réglée dans A');
      assert.equal(await B.locator(`#ck-terms .tw[data-run="${f.runId}"] .tw-auto`).evaluate((e) => e.classList.contains('hidden')), true, 'B: gardé aussi, plus de compte à rebours');
      // B laissé à lui-même plus de 30 s (il réécrit son état): rien n'est défait
      await ctx.clock.fastForward('00:35'); await refresh(B); await refresh(A); await B.waitForTimeout(300);
      let s = await stored();
      assert.deepEqual(s.pan, { git: 'hide', code: 'min' }, 'la disposition de A, toujours enregistrée');
      assert.ok((s.keep ?? []).some(([root]) => root === f.runId), `« Garder », toujours enregistré (${JSON.stringify(s.keep)})`);
      // B réduit le Workflow: A le reprend aussitôt, et rien de ce qu'a réglé A n'est défait
      await pane(B, 'flow').locator('.lt.y').click();
      await waitFor(async () => (await pane(A, 'flow').getAttribute('data-form')) === 'rail', 5000, 'A reprend ce que B a réduit').catch(() => {});
      assert.deepEqual(await forms(A, ['flow', 'git', 'code']), ['rail', 'hide', 'rail'], 'A: sa disposition et celle de B');
      s = await stored();
      assert.deepEqual(s.pan, { git: 'hide', code: 'min', flow: 'min' });
      // plus longtemps que le compte à rebours (6 s): le terminal gardé est toujours là, dans les deux onglets
      await ctx.clock.fastForward('00:08'); await refresh(A); await refresh(B); await A.waitForTimeout(300);
      for (const p of [A, B]) assert.equal(await p.locator(`#ck-terms .tw[data-run="${f.runId}"]`).count(), 1, 'gardé, dans les deux onglets');
      // B ferme le terminal de w (dans B seulement), puis A l'agrandit: B, qui ne l'affiche pas, ne le rétablit pas pour autant,
      // même en réécrivant son état; rien n'y est caché
      const wa = A.locator(`#ck-terms .tw[data-run="${w.runId}"]`); const key = (await wa.getAttribute('data-key'))!;
      await B.locator(`#ck-terms .tw[data-run="${w.runId}"] .lt.r`).click();
      await B.locator(`#ck-terms .tw[data-run="${w.runId}"]`).waitFor({ state: 'detached', timeout: 5000 });
      assert.equal(await wa.count(), 1, 'A: toujours affiché (fermé dans B seulement)');
      await wa.locator('.lt.g').click();
      await waitFor(async () => (await stored()).max === key, 5000, 'agrandi, enregistré').catch(() => {});
      await ctx.clock.fastForward('00:35'); await refresh(B); await refresh(A); await A.waitForTimeout(300);
      assert.equal((await stored()).max, key, 'toujours agrandi, enregistré');
      assert.equal(await wa.evaluate((e) => e.classList.contains('max')), true, 'A: toujours agrandi');
      assert.equal(await B.locator('#ck-terms.has-max').count(), 0, 'B: aucun terminal caché');
      assert.equal(await B.locator(`#ck-terms .tw[data-run="${f.runId}"]`).isVisible(), true, 'B: le terminal gardé se voit');
      await wa.locator('.lt.g').click();
      await waitFor(async () => (await stored()).max === null, 5000, 'A le rétablit').catch(() => {});
      assert.equal((await stored()).max, null, 'rétabli');
      // B le rouvre (« Fermés »): il y revient, à sa taille
      await B.locator(`#ck-terms [data-key="reopen:${key}"]`).click();
      await B.locator(`#ck-terms .tw[data-run="${w.runId}"]`).waitFor({ timeout: 5000 });
      assert.equal(await B.locator(`#ck-terms .tw[data-run="${w.runId}"]`).evaluate((e) => e.classList.contains('max')), false, 'B: rouvert à sa taille');
      // A rechargé: tout est là
      await A.reload(); await A.waitForSelector(`#ck-terms .tw[data-run="${w.runId}"]`, { timeout: 20_000 });
      assert.deepEqual(await forms(A, ['flow', 'git', 'code']), ['rail', 'hide', 'rail'], 'rechargé: la disposition');
      assert.equal(await A.locator(`#ck-terms .tw[data-run="${f.runId}"]`).count(), 1, 'rechargé: le terminal gardé');
      assert.deepEqual(errs, []);
    } finally { await ctx.close(); }
  });

  it('agent fini jamais gardé, quitté pendant son compte à rebours (ou le focus dans son invite): il quitte l\'équipe comme s\'il s\'était fermé à l\'heure dite, sa place se libère; gardé, il reste; avec un brouillon, tant que le brouillon vit', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('ck:autoCloseMs', '30000'); } catch { /* stockage indisponible */ } });
    const p2 = await ctx.newPage(); const errs: string[] = [];
    p2.on('pageerror', e => errs.push(`pageerror: ${e.message}`));
    const row = (run: string) => p2.locator(`#side-team .tt-row[data-run="${run}"]`);
    const tw = (run: string) => p2.locator(`#ck-terms .tw[data-run="${run}"]`);
    try {
      await p2.clock.install();
      await p2.goto(base); await p2.waitForSelector('#ck[data-p=demo] #ck-terms');
      // x: son compte à rebours tourne; k: gardé; u: le focus dans son invite (tu t'en sers en ce moment); d: un brouillon
      const x = await launch('Fini pendant son compte à rebours', 'vite'); const k = await launch('Fini puis gardé', 'vite');
      const u = await launch('Fini, le focus dans son invite', 'vite'); const d = await launch('Fini, un brouillon dans son invite', 'vite');
      for (const r of [x, k, u, d]) await p2.waitForSelector(`#ck-terms .tw[data-run="${r.runId}"] .tw-auto:not(.hidden)`, { timeout: 20_000 });
      await tw(k.runId).locator('button.tw-keep').click();
      await tw(d.runId).locator('.cmp-in').fill('une question pour plus tard');
      await tw(u.runId).locator('.cmp-in').focus();
      await refresh(p2); await p2.waitForTimeout(300);
      const kSlot = (await row(k.runId).getAttribute('data-agent'))!;
      assert.equal(await tw(x.runId).locator('.tw-auto:not(.hidden)').count(), 1, 'x: son compte à rebours tourne encore');
      // enregistré pour une page rechargée: le gardé seulement (le focus ne dure pas, le brouillon ne survit pas au rechargement)
      const open = await p2.evaluate(() => (JSON.parse(localStorage.getItem('ck:demo') || '{}').open || []) as [string, string][]);
      const mine = new Set([x, k, u, d].map((r) => r.runId));
      assert.deepEqual(open.map(([root]) => root).filter((r) => mine.has(r)), [k.runId], `ouverts enregistrés: ${JSON.stringify(open)}`);
      // la page Tâches pendant le compte à rebours de x; dix minutes passent, le hub rafraîchi entre-temps
      await openTab(p2, 'tasks');
      for (let i = 0; i < 20; i++) { await p2.clock.fastForward('00:30'); await refresh(p2); }
      assert.equal(await row(x.runId).count(), 0, 'x a quitté l\'équipe (barre latérale), comme fermé à l\'heure dite');
      assert.equal(await row(u.runId).count(), 0, 'u aussi: le focus est parti avec toi');
      assert.equal(await row(k.runId).count(), 1, 'gardé: toujours dans l\'équipe');
      assert.equal(await row(d.runId).count(), 1, 'son brouillon l\'attend: toujours dans l\'équipe');
      // sa place est libre: le prochain agent prend la première place libre (pas une de plus)
      const y = await launch('Nouvelle tâche ensuite', 'bavard'); prs.push(y.prId);
      await waitFor(async () => { await refresh(p2); return (await row(y.runId).count()) === 1; }, 20_000, 'le nouvel agent dans la barre latérale');
      assert.equal(await row(y.runId).getAttribute('data-agent'), kSlot === 'dev:1' ? 'dev:2' : 'dev:1', 'la première place libre');
      // rechargé sur la page Tâches (le cockpit pas encore ouvert): x et u n'y reviennent pas, ni d (son brouillon est perdu),
      // le gardé si
      await p2.reload(); await row(y.runId).waitFor({ timeout: 15_000 });
      for (const [r, who] of [[x, 'x'], [u, 'u'], [d, 'd']] as const) assert.equal(await row(r.runId).count(), 0, `rechargé: ${who} n'est pas revenu`);
      assert.equal(await row(k.runId).count(), 1, 'rechargé: le gardé est là');
      assert.deepEqual(errs, []);
    } finally { await ctx.close(); }
  });
});
