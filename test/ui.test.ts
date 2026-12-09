import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parse } from 'yaml';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { writePipeline } from '../src/brains.ts';
import { DEMO_PIPELINE } from '../src/demo-pipeline.ts';
import { PKG_ROOT } from '../src/install.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = join(PKG_ROOT, 'test-output');
const XSS = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
// Pipeline minimal valide, sur une ligne, pour les directives STUB write (même format que test/proposals.test.ts)
const GOOD = 'name: stubflow\\nrepo: demo\\nsteps:\\n  - { id: task, type: input }\\n  - { id: build, type: agent, role: build, node_cap: build, tools: [Edit] }\\n  - { id: review, type: gate }\\nedges:\\n  - { id: e1, from: task, to: build, label: "Fais la tâche." }\\n  - { id: e2, from: build, to: review }';

describe('interface web (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>; let oldPath: string | undefined;
  const errors: string[] = [];
  const pipeFile = () => join(t.sb.brains, 'projects', 'demo', 'pipelines', 'demo-live.yml');
  const tab = async (id: string) => { await page.click(`#tabs button[data-tab=${id}]`); };
  const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });

  before(async () => {
    oldPath = process.env.PATH; chmodSync(join(import.meta.dirname, 'stub', 'claude'), 0o755);
    process.env.PATH = `${join(import.meta.dirname, 'stub')}:${oldPath}`;   // la machine locale ajoutée plus bas doit « trouver » claude
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 2 }, { id: 'qa-hub', caps: ['qa'], max_parallel: 3 }] });
    writePipeline(t.sb.brains, 'demo/demo-live.yml', DEMO_PIPELINE);
    writeFileSync(join(t.sb.brains, 'infra', 'mcp.yml'), 'version: 1\nservers:\n  brains:\n    preset: brains\n    default: true\n');
    t.hub.mcp.reload();
    execFileSync('git', ['clone', '--bare', '-q', t.sb.origin('demo'), join(t.sb.root, 'origin', 'acme', 'demo.git')]);
    process.env.GIT_CLONE_PREFIX = `${join(t.sb.root, 'origin')}/`;
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    mkdirSync(SHOTS, { recursive: true });
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    // le 422 est volontaire: le test 2 envoie une boucle sans max et le serveur doit la refuser
    page.on('console', m => { if (m.type() === 'error' && !/status of 422/.test(m.text())) errors.push(`console: ${m.text()}`); });
  });
  after(async () => { process.env.PATH = oldPath; delete process.env.GIT_CLONE_PREFIX; await browser?.close(); await close?.(); await t.close(); });

  it('Workflows (édition): boîtes et flèches, ajustées à la largeur; déplacement enregistré dans le YAML (commentaires gardés)', async () => {
    await page.goto(base);
    await page.waitForSelector('#tabs button[data-tab=activity].active');       // on arrive sur l'activité en direct
    // étape par étape: ① le projet, ② le workflow, ③ on travaille dedans (fil d'Ariane pour remonter)
    await tab('canvas'); await page.waitForSelector('.pcard[data-project=demo]');
    assert.equal(await page.locator('.stepper li.on').textContent(), '1Choisis un projet');
    await page.click('.pcard[data-project=demo]'); await page.waitForSelector('.wcard[data-pipeline="demo/demo-live.yml"]');
    assert.ok(await page.locator('.wcard[data-pipeline="demo/demo-live.yml"] .wst').count() >= 5, 'les étapes du workflow sont résumées en icônes');
    await page.click('.wcard[data-pipeline="demo/demo-live.yml"]');
    await page.waitForSelector('#cv-bar .crumbs');
    assert.match((await page.locator('#cv-bar .crumbs').textContent()) ?? '', /Projets›demo›/);
    await page.waitForSelector('.win[data-step=build]');
    assert.equal(await page.locator('.win[data-step]').count(), 6);
    assert.equal(await page.locator('.elabel').count(), 8);
    assert.equal(await page.locator('svg.edges path[data-edge]').count(), 8);
    assert.equal(await page.locator('#live').isVisible(), false, 'en édition le graphe prend toute la largeur');
    const z = await page.evaluate(() => (window as any).__hub.zoom.edit as number);
    assert.ok(z < 1 && z >= 0.4, `le schéma est réduit pour tenir dans la fenêtre (zoom ${z})`);
    await shot('1-workflows.png');
    const before = await page.evaluate(() => parseFloat((document.querySelector('.win[data-step=build]') as HTMLElement).style.left));
    const box = (await page.locator('.win[data-step=build] .title').boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 10); await page.mouse.down(); await page.mouse.move(box.x + 120, box.y + 40, { steps: 6 }); await page.mouse.up();
    const ui = await waitFor(() => { const u = (parse(readFileSync(pipeFile(), 'utf8')).steps as any[]).find(s => s.id === 'build')?.ui; return u && Math.abs(u.x - before) > 20 ? u : null; }, 8000, 'position enregistrée');
    assert.ok(Math.abs(ui.x - (before + 100 / z)) < 20, `déplacement proportionnel au zoom: ${before} → ${ui.x} (zoom ${z})`);
    assert.match(readFileSync(pipeFile(), 'utf8'), /# Démo: faux agents/);
  });

  it('clic sur une flèche: panneau d\'édition, enregistrement validé; une boucle sans max est refusée', async () => {
    await page.click('.elabel[data-edge=e_fix]');
    await page.waitForSelector('#edge-label');
    await page.fill('#edge-label', 'Mission modifiée depuis l\'interface');
    await page.click('#edge-save');
    await waitFor(() => readFileSync(pipeFile(), 'utf8').includes('Mission modifiée depuis l\'interface'), 8000, 'label enregistré');
    await page.fill('#edge-max', ''); await page.click('#edge-save');
    await waitFor(async () => (await page.locator('#toast').textContent())?.includes('boucle sans max'), 8000, 'refus affiché');
    assert.ok(readFileSync(pipeFile(), 'utf8').includes('max: 3'), 'le fichier n\'a pas été abîmé');
    await page.keyboard.press('Escape');
  });

  it('live: lancement avec contenu hostile, fil conducteur, question, porte, fin — le tout en texte', async () => {
    await page.click('#launch-btn'); await page.waitForSelector('#launch-task');
    await page.fill('#launch-task', `Ajoute une page contact ${XSS}`);
    await page.click('#launch-go');
    await page.waitForSelector('.win.live[data-step=build]');
    // la question de l'agent apparaît dans sa fenêtre, la boîte « À traiter » compte 1
    await page.waitForSelector('.win[data-step=build] .act-q .q');
    assert.match((await page.locator('.win[data-step=build] .act-q .q').textContent()) ?? '', /Quelle couleur pour le bouton/);
    await waitFor(async () => (await page.locator('#inbox-count').textContent()) === '1', 8000, 'badge 1');
    assert.equal(await page.locator('.win[data-step=build].attn').count(), 1);
    // la colonne de gauche signale la machine qui attend ta réponse, et la colonne de droite montre le flux en direct
    await waitFor(async () => (await page.locator('#side-nodes .nrow[data-node=dev-hub] .s').textContent()) === 'à traiter', 8000, 'machine « à traiter »');
    assert.ok(await page.locator('#live').isVisible(), 'flux en direct visible à côté du graphe');
    await shot('2-live-question.png');
    // fenêtres façon macOS: trois points dans la barre de titre, colorés seulement pour une fenêtre active (elle travaille ou t'attend)
    assert.equal(await page.locator('.win[data-step=build] .title .lt').count(), 3);
    const dot = (sel: string) => page.evaluate((q) => getComputedStyle(document.querySelector(q) as HTMLElement).backgroundColor, sel);
    assert.equal(await dot('.win[data-step=build] .lt.r'), 'rgb(255, 95, 87)', 'fenêtre active: point rouge macOS');
    assert.notEqual(await dot('.win[data-step=test] .lt.r'), 'rgb(255, 95, 87)', 'fenêtre inactive: points gris');
    // vue « Consoles »: chaque fenêtre d'agent a sa barre d'envoi; pas de barre centrale
    assert.equal(await page.locator('#cv-composer').count(), 0, 'plus de barre centrale');
    assert.equal(await page.locator('.win[data-step=build] .wcmp').getAttribute('data-mode'), 'answer', 'la barre de build sert à répondre à sa question');
    assert.equal(await page.locator('.win[data-step=test] .wcmp').getAttribute('data-mode'), 'none', 'test n\'a pas démarré');
    await page.locator('.win[data-step=build]').screenshot({ path: join(SHOTS, '2b-fenetre.png') });
    const feedText = (await page.locator('.win[data-step=build] .feed').textContent()) ?? '';
    assert.ok(feedText.includes('<img src=x onerror="window.__xss=1">'), 'la balise s\'affiche comme texte');
    assert.equal(await page.locator('.win .feed img, .win .feed script').count(), 0);
    assert.equal(await page.evaluate(() => (window as any).__xss), undefined, 'aucun script injecté n\'a tourné');
    await page.click('.win[data-step=build] .act-q button:has-text("vert")');
    await page.waitForSelector('.win[data-step=review] .act-g', { timeout: 30_000 });
    assert.equal(await page.locator('.win[data-step=test] .state').textContent(), 'terminé');
    assert.ok(((await page.locator('.win[data-step=test] .feed').textContent()) ?? '').includes('fichier présent: contact.html'), 'le code est arrivé au testeur par Git');
    await page.click('#view-graph'); await page.waitForSelector('svg.edges path[data-edge]');   // le graphe: boîtes et flèches
    await waitFor(async () => (await page.locator('svg.edges path.done').count()) >= 4, 8000, 'flèches parcourues en vert');
    await shot('3-live-porte.png');
    await page.click('.elabel[data-edge=e_build]');
    await page.waitForSelector('pre.prompt');
    assert.match((await page.locator('pre.prompt').textContent()) ?? '', /Teste le parcours modifié/);
    await page.keyboard.press('Escape');
    await page.click('.win[data-step=review] .act-g button:has-text("Valider")');
    await page.waitForSelector('#cv-banner.ok', { timeout: 15_000 });
    assert.equal(await page.locator('#cv-banner').textContent(), 'Pipeline terminé.');
    assert.equal(await page.locator('#inbox-count').textContent(), '0');
    await shot('4-live-termine.png');
  });

  it('Activité: machines + sessions Claude Code en direct, filtres, recherche — contenu hostile affiché comme du texte', async () => {
    await tab('activity'); await page.waitForSelector('#act-feed .st');
    // présentation lisible par défaut: des phrases, avec machine · projet · branche
    assert.match((await page.locator('#act-feed').textContent()) ?? '', /build a démarré/);
    assert.ok(await page.locator('#act-feed .st .st-repo').count() > 0, 'le projet est indiqué');
    assert.ok(((await page.locator('#act-feed').textContent()) ?? '').includes('<img src=x onerror="window.__xss=1">'), 'texte hostile affiché tel quel (lisible)');
    await page.click('#act-mode-tech'); await page.waitForSelector('#act-feed .ll');
    assert.ok(await page.locator('#act-feed .ll[data-src=session]').count() > 5, 'les lignes des sessions sont là');
    // un événement machine arrive en direct, sans recharger: la colonne de droite ET la page se remplissent
    const nMachine = await page.locator('#act-feed .ll[data-src=machine]').count();
    await page.request.post(`${base}/api/nodes/qa-hub/health`, { data: {} });
    await waitFor(async () => (await page.locator('#act-feed .ll[data-src=machine]').count()) > nMachine, 8000, 'ligne machine en direct');
    assert.equal(await page.locator('#live').isVisible(), false, 'sur la page Activité le flux occupe toute la page: pas de doublon à droite');
    assert.ok(await page.locator('#live-feed .st').count() > 0, 'la colonne de droite reste alimentée pour les autres pages');
    assert.match((await page.locator('#live-feed').textContent()) ?? '', /qa-hub/);
    // texte hostile: affiché tel quel, jamais interprété
    assert.ok(((await page.locator('#act-feed').textContent()) ?? '').includes('<img src=x onerror="window.__xss=1">'));
    assert.equal(await page.locator('#act-feed img, #act-feed script, #live-feed img, #live-feed script').count(), 0);
    assert.equal(await page.evaluate(() => (window as any).__xss), undefined);
    await shot('5-activite.png');
    // filtres
    await page.click('#act-source-session');
    assert.equal(await page.locator('#act-feed .ll[data-src=machine]').count(), 0);
    assert.ok(await page.locator('#act-feed .ll[data-src=session]').count() > 0);
    await page.click('#act-source-machine');
    assert.equal(await page.locator('#act-feed .ll[data-src=session]').count(), 0);
    assert.ok(await page.locator('#act-feed .ll[data-src=machine]').count() > 0);
    await page.click('#act-source-all');
    await page.selectOption('#act-node', 'qa-hub');
    for (const src of await page.locator('#act-feed .ll .nd').allTextContents()) assert.equal(src, 'qa-hub');
    await page.selectOption('#act-node', '');
    await page.fill('#act-q', 'contact.html');
    const rows = await page.locator('#act-feed .ll').allTextContents();
    assert.ok(rows.length > 0 && rows.every(r => r.includes('contact.html')), 'la recherche ne garde que les lignes qui correspondent');
    await page.fill('#act-q', '');
    // figer le flux: les nouvelles lignes n'apparaissent plus dans la page (la colonne de droite continue)
    await page.click('#act-pause');
    const frozen = await page.locator('#act-feed .ll').count();
    await page.request.post(`${base}/api/nodes/qa-hub/health`, { data: {} });
    await waitFor(async () => (await page.locator('#live-feed .st').count()) > 0, 4000, 'flux de droite');
    await page.waitForTimeout(600);
    assert.equal(await page.locator('#act-feed .ll').count(), frozen);
    await page.click('#act-pause');
    await page.click('#act-mode-story'); await page.waitForSelector('#act-feed .st');
  });

  it('Sessions: liste des sessions, suivi dans le panneau', async () => {
    await tab('sessions'); await page.waitForSelector('tr[data-run]');
    assert.ok(await page.locator('tr[data-run]').count() >= 4);
    await page.locator('tr[data-run]').first().click(); await page.waitForSelector('#run-feed');
    await shot('6-session.png');
    await page.keyboard.press('Escape');
    // le formulaire garde ce qu'on tape pendant que la page se rafraîchit
    await page.fill('#nr-prompt', 'brouillon à ne pas perdre'); await page.waitForTimeout(500);
    await page.evaluate(() => (window as any).__hub.hooks.refresh()); await page.waitForTimeout(400);
    assert.equal(await page.inputValue('#nr-prompt'), 'brouillon à ne pas perdre');
  });

  it('Machines: état, vérification, et rappel que le hub ne stocke aucun compte', async () => {
    await tab('nodes'); await page.waitForSelector('.card[data-node=dev-hub]');
    await page.click('.card[data-node=dev-hub] button:has-text("Vérifier")');
    await waitFor(async () => (await page.locator('.card[data-node=dev-hub] h3 .state').first().textContent()) === 'ok', 10_000, 'machine ok');
    assert.equal(await page.locator('.card[data-node]').count(), 2);
    assert.match((await page.locator('.hint').first().textContent()) ?? '', /ne stocke aucun compte/);
    await page.click('.card[data-node=dev-hub] [data-act=audit]'); await page.waitForSelector('#drawer #audit-lines, #drawer .empty, #drawer .hint');
    await page.keyboard.press('Escape');
    await shot('7-machines.png');
  });

  it('Machines: ajouter une machine, tout s\'installe depuis l\'interface (MCP du hub appliqué automatiquement), puis elle est active', async () => {
    await page.click('#add-node'); await page.waitForSelector('#nn-id');
    await page.fill('#nn-id', 'neuf'); await page.fill('#nn-caps', 'build, qa');
    await page.click('#nn-go');
    await page.waitForSelector('#setup-steps .step[data-step-id=hostkey]');
    assert.ok(await page.locator('#setup-steps .step').count() >= 10);
    await page.fill('#su-owners', 'acme'); await page.fill('#su-repos', 'acme/demo');
    await shot('8-installation-avant.png');
    await page.click('#setup-run');
    await page.waitForSelector('#setup-done', { timeout: 60_000 });
    assert.equal(await page.locator('#setup-steps .step.failed, #setup-steps .step.manual').count(), 0);
    assert.match((await page.locator('.step[data-step-id=mcp] .d').textContent()) ?? '', /1 serveur\(s\) appliqué\(s\)/, 'la config MCP faite sur le hub arrive toute seule');
    assert.match((await page.locator('.step[data-step-id=repos] .d').textContent()) ?? '', /acme\/demo \(cloné\)/);
    await shot('9-installation-fin.png');
    await page.keyboard.press('Escape');
    await waitFor(async () => (await page.locator('#side-nodes .nrow[data-node=neuf]').count()) === 1, 8000, 'machine dans la colonne');
    assert.ok(!t.hub.runs.nodeRows().find(r => r.id === 'neuf')!.paused, 'activée à la fin');
  });

  it('Workflows: nouveau workflow « modèle standard » → relu → approuvé (confirmation) → écrit dans Brains', async () => {
    await tab('canvas'); await page.waitForSelector('#crumb-project'); await page.click('#crumb-project');   // ② la liste des workflows du projet
    await page.waitForSelector('#new-wf'); await page.click('#new-wf');
    await page.click('#wf-m-template');
    await page.fill('#wf-project', 'demo'); await page.fill('#wf-goal', 'Site vitrine avec formulaire de contact.');
    await page.click('#wf-go'); await page.waitForSelector('#prop-yaml');
    assert.match(await page.inputValue('#prop-yaml'), /steps:/);
    await page.waitForSelector('#prop-approve:not([disabled])');
    await page.fill('#prop-file', 'vitrine');
    await page.click('#prop-approve');
    await page.waitForSelector('#confirm-ok');                                    // rien n'est écrit sans confirmation
    assert.ok(!existsSync(join(t.sb.brains, 'projects', 'demo', 'pipelines', 'vitrine.yml')));
    await shot('10-confirmation.png');
    await page.click('#confirm-ok');
    await page.waitForSelector('#drawer .note:has-text("Écrit dans Brains")');
    assert.ok(existsSync(join(t.sb.brains, 'projects', 'demo', 'pipelines', 'vitrine.yml')));
    assert.ok(readdirSync(join(t.sb.brains, 'projects', 'demo', 'proposals')).some(f => f.endsWith('.md')), 'la justification est écrite à côté');
    await page.click('#drawer button:has-text("Ouvrir ce workflow")');
    await waitFor(async () => (await page.evaluate(() => (window as any).__hub.pipelineId)) === 'demo/vitrine.yml', 8000, 'le nouveau workflow est ouvert');
    await page.waitForSelector('.win[data-step=build]');
    await page.keyboard.press('Escape');
  });

  it('Workflows: proposition par une session Claude Code — elle pose une question, tu réponds, tu relis puis tu rejettes (rien n\'est écrit)', async () => {
    await page.click('#crumb-project'); await page.waitForSelector('#new-wf');
    await page.click('#new-wf'); await page.click('#wf-m-claude');
    await page.fill('#wf-project', 'demo'); await page.uncheck('#wf-research');
    await page.fill('#wf-goal', ['Un site vitrine.', `STUB write .hub/proposal-pipeline.yml ${GOOD}`, 'STUB ask Quel est le public visé ?|particuliers|entreprises', 'STUB commit x'].join('\n'));
    await page.click('#wf-go');
    await page.waitForSelector('#drawer :text("Claude conçoit le workflow")');
    await waitFor(async () => (await page.locator('#inbox-count').textContent()) === '1', 20_000, 'question de l\'architecte dans « À traiter »');
    await page.click('#inbox-btn'); await page.click('#drawer button:has-text("particuliers")');
    await page.click('#drawer-x');
    await page.click('#props-btn'); await page.waitForSelector('[data-proposal]');
    await waitFor(async () => (await page.locator('[data-proposal] .state').first().textContent()) === 'à relire', 20_000, 'proposition prête');
    await page.locator('[data-proposal]').first().locator('button').click();
    await page.waitForSelector('#prop-yaml');
    assert.match(await page.inputValue('#prop-yaml'), /name: stubflow/);
    await shot('11-proposition-claude.png');
    await page.click('#prop-reject'); await page.click('#confirm-ok');
    await page.waitForSelector('#drawer .note:has-text("rien n\'a été écrit")');
    assert.ok(!readdirSync(join(t.sb.brains, 'projects', 'demo', 'pipelines')).some(f => f.includes('stubflow')), 'rien dans Brains');
    await page.keyboard.press('Escape');
  });

  it('Connexions: une seule config MCP sur le hub; invalide refusée, valide enregistrée puis appliquée à toutes les machines', async () => {
    await tab('mcp'); await page.waitForSelector('#mcp-yaml');
    assert.equal(await page.locator('[data-mcp-node]').count(), 3, 'les trois machines sont listées (dont la nouvelle)');
    await page.fill('#mcp-yaml', 'version: 1\nservers:\n  x:\n    preset: nope\n');
    await page.click('#mcp-validate');
    await page.waitForSelector('#mcp-msgs .banner:not(.ok)');
    assert.match((await page.locator('#mcp-msgs').textContent()) ?? '', /preset inconnu/);
    const good = 'version: 1\n# modifié depuis l\'interface\nservers:\n  brains:\n    preset: brains\n    default: true\n';
    await page.fill('#mcp-yaml', good);
    await page.click('#mcp-validate'); await page.waitForSelector('#mcp-msgs .banner.ok');
    await page.click('#mcp-save'); await page.click('#confirm-ok');
    await waitFor(() => readFileSync(join(t.sb.brains, 'infra', 'mcp.yml'), 'utf8') === good, 8000, 'mcp.yml écrit dans Brains');
    await waitFor(async () => (await page.locator('[data-mcp-node] .state.synced').count()) === 3, 15_000, 'les trois machines à jour');
    await shot('12-connexions.png');
  });

  it('Brains: recherche', async () => {
    await tab('search'); await page.fill('#q', 'worktree'); await page.press('#q', 'Enter');
    await page.waitForSelector('.item .mono');
  });

  it('vrai Claude pas connecté: bandeau, connexion depuis l\'interface (lien, code incomplet redemandé, bon code), puis le bandeau disparaît', async () => {
    writeFileSync(join(t.sb.stubState, 'auth-out'), '');                         // les machines du bac à sable « se déconnectent »
    for (const n of ['dev-hub', 'qa-hub']) await t.hub.runs.health(n);
    await tab('canvas'); await page.click('#crumb-projects'); await page.waitForSelector('#claude-banner');
    assert.match((await page.locator('#claude-banner').textContent()) ?? '', /pas encore connecté sur dev-hub et qa-hub/);
    await page.click('#claude-login-dev-hub'); await page.click('#claude-start');
    await page.waitForSelector('#claude-url');
    assert.match((await page.getAttribute('#claude-url', 'href')) ?? '', /^https:\/\/claude\.ai\/oauth\/authorize\?/);
    assert.equal(await page.getAttribute('#claude-url', 'rel'), 'noopener noreferrer');
    await page.fill('#claude-code', 'incomplet'); await page.click('#claude-send');
    await page.waitForSelector('#claude-err'); assert.match((await page.locator('#claude-err').textContent()) ?? '', /# au milieu/);
    await page.fill('#claude-code', 'bon-123#456'); await page.click('#claude-send');
    await page.waitForSelector('#claude-done', { timeout: 15_000 });
    await shot('15-connexion-claude.png');
    await page.click('#drawer-x');
    await t.hub.runs.health('qa-hub');                                              // même faux claude: qa-hub est connecté aussi
    await page.evaluate(() => (window as any).__hub.hooks.refresh());
    await waitFor(async () => (await page.locator('#claude-banner').count()) === 0, 8000, 'bandeau retiré');
    await page.click('.pcard[data-project=demo]'); await page.waitForSelector('.wcard');
  });

  it('onglet Workflows: modifier une étape (modèle) et enregistrer dans Brains; créer depuis le modèle simple, ajouter une étape, supprimer', async () => {
    await tab('workflows'); await page.waitForSelector('#wfe .wf-item[data-pipeline="demo/demo-live.yml"]');
    await page.click('#wfe .wf-item[data-pipeline="demo/demo-live.yml"]'); await page.waitForSelector('#wfe-steps .wf-row[data-step=build]');
    assert.equal(await page.locator('#live').isVisible(), false, 'l\'éditeur prend toute la largeur');
    await page.click('#wfe-steps .wf-row[data-step=build] .wf-pick'); await page.waitForSelector('#wfi-model');
    await page.selectOption('#wfi-model', 'haiku');
    await waitFor(() => page.isEnabled('#wfe-save'), 8000, 'bouton Enregistrer actif');
    await page.click('#wfe-save');
    await waitFor(() => /model: haiku/.test(readFileSync(pipeFile(), 'utf8')), 8000, 'modèle enregistré dans le YAML');
    assert.match(readFileSync(pipeFile(), 'utf8'), /^# Démo: faux agents/, 'la description reste en tête du fichier');
    await shot('16-workflows.png');
    // nouveau workflow (modèle simple), une étape script ajoutée après build, enregistré puis supprimé
    await page.click('#wfe-new'); await page.fill('#nw-file', 'Ma Page'); await page.click('#confirm-ok');
    const mine = join(t.sb.brains, 'projects', 'demo', 'pipelines', 'ma-page.yml');
    await page.waitForSelector('#wfe .wf-item[data-pipeline="demo/ma-page.yml"].on');
    assert.match(readFileSync(mine, 'utf8'), /name: ma-page/);
    await page.click('#wfe-steps .wf-row[data-step=build] .wf-pick'); await page.click('#wfe-add-script');
    await waitFor(async () => (await page.locator('#wfe-steps .wf-row').count()) === 5, 8000, 'étape ajoutée');
    await waitFor(async () => (await page.locator('#wfe-status').textContent()) === 'valide', 8000, 'validé en direct');
    await page.click('#wfe-save'); await waitFor(() => /script: scan/.test(readFileSync(mine, 'utf8')), 8000, 'étape enregistrée');
    await page.click('#wfe-del'); await page.click('#confirm-ok');
    await waitFor(() => !existsSync(mine), 8000, 'fichier supprimé');
  });

  it('thème clair en option, lisible; aucune erreur de page ni violation de CSP', async () => {
    await tab('canvas'); await page.waitForSelector('.wcard');
    await page.click('#theme-btn');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
    await shot('13-clair.png');
    await tab('activity'); await page.waitForSelector('#act-feed .st'); await shot('14-activite-clair.png');
    await page.click('#theme-btn');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
    assert.deepEqual(errors, []);
  });
});
