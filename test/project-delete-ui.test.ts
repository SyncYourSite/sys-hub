// Supprimer un projet depuis l'interface (Playwright + Chrome): le menu du projet (barre latérale), le menu « ⋯ » des cartes
// de la page Projets (clavier compris), la zone dangereuse des réglages, la fenêtre (ce qui sera supprimé, ce qui ne bouge
// pas, ce qui serait perdu), le bouton grisé tant que le nom n'est pas tapé, le blocage par une session en cours et « Tout
// arrêter », puis la suppression: étapes, résultat, un autre projet actif, et un autre onglet qui suit tout seul.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, openTab, waitFor, agentTask, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { projectDeleter } from '../src/projectdel.ts';
import type { NodeConf } from '../src/types.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
// git du test (et des publications du hub) isolé de la configuration de la machine qui le fait tourner
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'hub-test', GIT_AUTHOR_EMAIL: 'hub@example.test',
  GIT_COMMITTER_NAME: 'hub-test', GIT_COMMITTER_EMAIL: 'hub@example.test', GIT_TERMINAL_PROMPT: '0' });
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();

describe('supprimer un projet depuis l\'interface (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const watch = (p: Page, name: string) => {
    p.on('pageerror', e => errors.push(`${name} pageerror: ${e.message}`));
    p.on('console', m => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
  };
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const focused = (p: Page = page) => p.evaluate(() => { const a = document.activeElement as HTMLElement | null; return { id: a?.id || '', key: a?.getAttribute('data-key') || '', expanded: a?.getAttribute('aria-expanded') || '' }; });
  const text = async (sel: string, p: Page = page) => ((await p.locator(sel).innerText()) || '').replace(/\s+/g, ' ').trim();

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 2 }], repos: ['demo', 'other'] });
    const b = t.sb.brains;
    // Brains en Git, avec son origine: la suppression y fait un commit, l'historique garde le projet
    mkdirSync(join(b, 'projects', 'demo'), { recursive: true });
    writeFileSync(join(b, 'projects', 'demo', 'notes.md'), '# Notes du projet demo\n');
    const origin = join(t.sb.root, 'brains-origin.git');
    git(t.sb.root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(b, 'init', '-q', '-b', 'main'); git(b, 'add', '-A'); git(b, 'commit', '-q', '-m', 'brains'); git(b, 'remote', 'add', 'origin', origin); git(b, 'push', '-q', 'origin', 'main');
    t.hub.reload();
    // une branche jamais poussée sur dev-hub: elle serait perdue avec la copie
    const w = t.sb.work('dev-hub', 'demo');
    git(w, 'checkout', '-q', '-b', 'hub/local-x'); writeFileSync(join(w, 'x.txt'), 'x\n'); git(w, 'add', '-A'); git(w, 'commit', '-q', '-m', 'x'); git(w, 'checkout', '-q', 'main');
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    await t.hub.runs.health('dev-hub');
    await call('POST', '/api/tasks', { project: 'demo', title: 'Page contact' });
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
    watch(page, 'onglet 1');
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('menu du projet (barre latérale): « Réglages du projet » et « Supprimer le projet… » pour le projet actif', async () => {
    await page.goto(base);
    await page.waitForSelector('#proj-btn');
    await waitFor(async () => (await page.locator('#proj-btn b').textContent()) === 'demo', 10_000, 'demo actif');
    await page.click('#proj-btn'); await page.waitForSelector('#proj-menu [data-key=proj-delete]');
    assert.equal(await text('#proj-menu [data-key=proj-settings]'), 'Réglages du projet');
    assert.equal(await text('#proj-menu [data-key=proj-delete]'), 'Supprimer le projet…');
    await page.click('#proj-menu [data-key=proj-settings]');
    await page.waitForSelector('#tabs button[data-tab=settings].active');
    // et la zone dangereuse, en bas des réglages du projet
    await page.waitForSelector('.page.settings[data-p=demo] .pdel-zone [data-key=pdel-open]');
    assert.match(await text('.pdel-zone'), /Zone dangereuse.*Supprimer le projet.*Le dépôt GitHub n'est pas touché/);
  });

  it('la fenêtre: ce qui sera supprimé, ce qui ne bouge pas, ce qui serait perdu; « Supprimer définitivement » grisé tant que le nom n\'est pas tapé', async () => {
    await page.click('#proj-btn'); await page.click('#proj-menu [data-key=proj-delete]');
    await page.waitForSelector('#modal .pdel #pdel-confirm');
    assert.equal(await text('#modal h3'), 'Supprimer le projet demo ?');
    assert.equal(await page.getAttribute('#modal', 'aria-labelledby'), await page.locator('#modal h3').getAttribute('id'), 'fenêtre nommée par son titre');
    const gone = await text('#modal .pdel-sec.gone');
    for (const re of [/Ce qui sera supprimé/i, /1 tâche avec leurs discussions et leurs images/, /2 workflows/, /Mémoire du projet notes/, /Copie sur le serveur dev-hub/]) assert.match(gone, re);
    const keep = await text('#modal .pdel-sec.keep');
    for (const re of [/Le dépôt GitHub n'est pas touché/, /Les Brains gardent l'historique \(commit [0-9a-f]{7,}\)/, /L'historique des sessions et leurs coûts restent dans Activité/]) assert.match(keep, re);
    assert.match(await text('#modal .pdel-warn'), /dev-hub : 1 branche pas poussée sur GitHub \(hub\/local-x ↑1\) sera perdue/);
    assert.equal(await page.getAttribute('#pdel-confirm', 'aria-describedby'), 'pdel-warns', 'le champ lit aussi ce qui serait perdu');
    assert.equal((await focused()).id, 'pdel-confirm', 'le focus est dans le champ de confirmation');
    assert.match(await text('#modal .pdel-field label'), /Tape demo pour confirmer/);
    assert.ok(await page.locator('#pdel-go').isDisabled(), 'grisé sans le nom');
    for (const v of ['dem', 'Demo', 'demo ']) { await page.fill('#pdel-confirm', v); assert.ok(await page.locator('#pdel-go').isDisabled(), `grisé avec « ${v} »`); }
    await page.fill('#pdel-confirm', 'demo');
    assert.ok(await page.locator('#pdel-go').isEnabled(), 'actif avec le nom exact');
    // Échap ferme sans rien supprimer, et le focus revient au bouton du projet
    await page.keyboard.press('Escape');
    await page.waitForSelector('#modal.hidden', { state: 'attached' });
    assert.equal((await focused()).id, 'proj-btn');
    assert.ok(existsSync(t.sb.work('dev-hub', 'demo')), 'rien n\'a bougé');
  });

  it('menu « ⋯ » d\'une carte de la page Projets: Ouvrir, Réglages, Supprimer…, au clavier', async () => {
    await openTab(page, 'canvas'); await page.waitForSelector('.pcard-w[data-project=other] .pc-more');
    assert.equal(await page.getAttribute('.pcard-w[data-project=other] .pc-more', 'aria-label'), 'Actions du projet other');
    await page.focus('.pcard-w[data-project=other] .pc-more'); await page.keyboard.press('Enter');
    await page.waitForSelector('#pcard-menu');
    assert.deepEqual((await page.locator('#pcard-menu button').allInnerTexts()).map(s => s.trim()), ['Ouvrir', 'Réglages', 'Supprimer…']);
    assert.equal(await page.getAttribute('.pcard-w[data-project=other] .pc-more', 'aria-expanded'), 'true');
    assert.equal((await focused()).key, 'pm-open');
    await page.keyboard.press('ArrowDown'); assert.equal((await focused()).key, 'pm-settings');
    await page.keyboard.press('ArrowDown'); assert.equal((await focused()).key, 'pm-delete');
    await page.keyboard.press('ArrowDown'); assert.equal((await focused()).key, 'pm-open', 'la liste boucle');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#pcard-menu').count(), 0, 'menu fermé');
    assert.deepEqual(await focused(), { id: '', key: 'pmore:other', expanded: 'false' }, 'focus rendu au bouton « ⋯ »');
    // un clic à côté ferme aussi
    await page.click('.pcard-w[data-project=other] .pc-more'); await page.waitForSelector('#pcard-menu');
    await page.click('#main h2'); assert.equal(await page.locator('#pcard-menu').count(), 0);
    // Supprimer… ouvre la fenêtre de ce projet-là; fermée, le focus revient au bouton « ⋯ »
    await page.focus('.pcard-w[data-project=other] .pc-more'); await page.keyboard.press('Enter'); await page.waitForSelector('#pcard-menu');
    await page.keyboard.press('ArrowUp'); assert.equal((await focused()).key, 'pm-delete');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#modal .pdel #pdel-confirm');
    assert.equal(await text('#modal h3'), 'Supprimer le projet other ?');
    await page.click('#modal [data-key=pdel-cancel]');
    await page.waitForSelector('#modal.hidden', { state: 'attached' });
    assert.equal((await focused()).key, 'pmore:other');
    // la carte elle-même ouvre toujours le projet
    await page.click('.pcard[data-project=other]'); await page.waitForSelector('#wf-page');
    await openTab(page, 'canvas'); await page.waitForSelector('#proj-page');
  });

  it('bloquée tant qu\'une session du projet travaille: la liste, « Tout arrêter », puis la confirmation', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev-hub', task: agentTask('STUB sleep 60', { repo: 'demo' }) });
    await waitFor(() => t.hub.runs.get(id)?.state === 'running', 15_000, 'session en cours');
    await openTab(page, 'settings'); await page.click('.pdel-zone [data-key=pdel-open]');
    await page.waitForSelector('#modal .pdel-block');
    assert.match(await text('#modal .pdel-block'), /Arrête d'abord ce qui travaille sur ce projet : Session build · dev-hub · en cours/);
    assert.equal(await page.locator('#pdel-confirm').count(), 0, 'pas de confirmation tant que c\'est bloqué');
    assert.ok(await page.locator('#pdel-go').isDisabled());
    assert.equal((await focused()).key, 'pdel-stop', 'le focus est sur « Tout arrêter »');
    await page.click('#modal [data-key=pdel-stop]');
    await page.waitForSelector('#modal #pdel-confirm', { timeout: 30_000 });
    assert.equal(t.hub.runs.get(id)?.state, 'cancelled', 'la session est arrêtée');
    assert.equal(await page.locator('#modal .pdel-block').count(), 0, 'plus rien ne bloque');
    assert.ok(await page.locator('#pdel-go').isDisabled(), 'toujours grisé: le nom n\'est pas tapé');
  });

  it('supprime: étapes, résultat, message, un autre projet devient actif; les autres onglets suivent tout seuls', async () => {
    const ctx2 = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page2 = await ctx2.newPage(); watch(page2, 'onglet 2');
    await page2.goto(`${base}/#canvas`);
    await page2.waitForSelector('.pcard[data-project=demo]');
    await waitFor(async () => (await page2.locator('#proj-btn b').textContent()) === 'demo', 10_000, 'demo actif dans l\'autre onglet');
    // deux autres onglets DANS le projet: ses workflows (étape ②), et l'un d'eux avec « Lancer ce workflow » (étape ③)
    const page3 = await ctx2.newPage(); watch(page3, 'onglet 3'); const page4 = await ctx2.newPage(); watch(page4, 'onglet 4');
    for (const p of [page3, page4]) { await p.goto(`${base}/#canvas`); await p.click('.pcard[data-project=demo]'); await p.waitForSelector('#wf-page #new-wf'); }
    await page4.click('.wcard[data-pipeline]'); await page4.waitForSelector('#cv-bar #launch-btn');
    assert.match(await text('#main .crumbs', page4), /^Projets › demo › /);
    await page.fill('#pdel-confirm', 'demo'); await page.keyboard.press('Enter');
    await page.waitForSelector('#modal .pdel-ok', { timeout: 60_000 });
    assert.match(await text('#modal .pdel-ok'), /^Projet demo supprimé\. Brains : commit [0-9a-f]{7,}, publié\.$/);
    const steps = await page.locator('#modal .pdel-steps li').evaluateAll(li => li.map(x => x.className));
    assert.equal(steps.length, 6, steps.join(' ')); assert.ok(steps.every(c => /s-(done|warn)/.test(c)), steps.join(' '));
    // chaque étape dit aussi son état en toutes lettres (pour un lecteur d'écran), puis son détail
    assert.match(await text('#modal .pdel-steps'), /Tâches : fait 1 tâche supprimée .*Copies sur les serveurs : fait 1 copie supprimée/);
    assert.equal(await text('#toast'), 'Projet demo supprimé');
    assert.equal((await focused()).key, 'pdel-done');
    await waitFor(async () => (await page.locator('#proj-btn b').textContent()) === 'other', 10_000, 'other devient le projet actif');
    await page.click('#modal [data-key=pdel-done]');
    await page.waitForSelector('#modal.hidden', { state: 'attached' });
    await page.waitForSelector('.page.settings[data-p=other]');
    // l'autre onglet: le projet disparaît de la liste et du sélecteur, l'autre devient actif
    await page2.waitForSelector('.pcard[data-project=demo]', { state: 'detached', timeout: 10_000 });
    await waitFor(async () => (await page2.locator('#proj-btn b').textContent()) === 'other', 10_000, 'other actif dans l\'autre onglet');
    await page2.click('#proj-btn'); await page2.waitForSelector('#proj-menu');
    assert.deepEqual(await page2.locator('#proj-menu [data-project]').evaluateAll(b => b.map(x => x.getAttribute('data-project'))), ['other']);
    // les onglets qui étaient dans le projet: de retour sur la liste des projets, sans ses boutons (plus rien de mort à cliquer)
    for (const [p, name] of [[page3, 'onglet 3 (étape ②)'], [page4, 'onglet 4 (étape ③)']] as const) {
      await p.waitForSelector('#proj-page', { timeout: 10_000 });
      assert.equal(await p.locator('#wf-page, #cv-bar, #launch-btn, #new-wf, #edit-wfs, #crumb-project, #crumb-workflow').count(), 0, name);
      assert.equal(await p.locator('.pcard[data-project=demo]').count(), 0, name);
      assert.ok(await p.locator('.pcard[data-project=other]').count() > 0, name);
      assert.equal(await p.evaluate(() => document.getElementById('app')!.dataset.tab), 'canvas-list', name);
    }
    await ctx2.close();
    // côté hub: plus de projet demo, plus de copie; une page Projets sans lui
    assert.deepEqual((await call('GET', '/api/projects')).map((p: { name: string }) => p.name), ['other']);
    assert.ok(!existsSync(t.sb.work('dev-hub', 'demo')), 'copie supprimée sur dev-hub');
    await openTab(page, 'canvas'); await page.waitForSelector('.pcard[data-project=other]');
    assert.equal(await page.locator('.pcard[data-project=demo]').count(), 0);
    assert.deepEqual(errors, []);
  });

  it('la fenêtre: un serveur lent est « vérification incomplète » (pas hors ligne); un rôle aux modifications pas relues est signalé', async () => {
    const d = projectDeleter(t.hub, null as never); const tr = t.hub.transport; const exec = tr.exec.bind(tr);
    // gros dépôt, disque chargé: repo-check répond après le délai de la fenêtre, le serveur reste en ligne
    tr.exec = async (n: NodeConf, cmd: string, stdin?: string) => { if (cmd.startsWith('repo-check')) await new Promise(r => setTimeout(r, 1000)); return exec(n, cmd, stdin); };
    d.timeouts.check = 300;
    const roleFile = join(t.sb.brains, 'global', 'claude', 'roles', 'build.json');
    writeFileSync(roleFile, JSON.stringify({ skills: [], repos: ['other'] }, null, 2) + '\n');       // rôle modifié à la main, pas publié
    try {
      await page.click('.pcard-w[data-project=other] .pc-more'); await page.click('#pcard-menu [data-key=pm-delete]');
      await page.waitForSelector('#modal .pdel #pdel-confirm');
      const warn = await text('#modal .pdel-warn');
      assert.match(warn, /dev-hub : vérification incomplète \(délai dépassé/);
      assert.match(warn, /La copie ne sera supprimée que si rien n'y serait perdu/);
      assert.doesNotMatch(warn, /hors ligne/);
      assert.match(warn, /Rôle build : il a des modifications pas encore publiées/);
      await page.keyboard.press('Escape'); await page.waitForSelector('#modal.hidden', { state: 'attached' });
    } finally { tr.exec = exec; d.timeouts.check = 20_000; rmSync(roleFile, { force: true }); }
    assert.ok(existsSync(t.sb.work('dev-hub', 'other')), 'rien n\'a bougé');
    assert.deepEqual(errors, []);
  });
});
