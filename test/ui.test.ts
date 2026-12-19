import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parse } from 'yaml';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, openTab, sleep, waitFor, type TestHub } from './helpers.ts';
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
  const tab = (id: string) => openTab(page, id);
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
    await page.waitForSelector('#tabs button[data-tab=cockpit].active');        // on arrive sur le cockpit du projet
    await page.waitForSelector('#ck-terms');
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

// ───────────── images jointes (captures collées) et « À traiter » ─────────────
// Coller une capture (Cmd+V) dans une relecture ou l'invite d'une console, la retirer, la voir en grand. Si le hub ne reçoit pas
// encore d'images (POST /api/uploads absent: moteur pas à jour), l'envoi des octets est simulé dans la page: ce qui ne dépend
// que de l'interface est vérifié quand même; ce qui dépend du moteur (l'agent reçoit les images) est sauté, en le disant.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// un dev qui travaille 2 s (le temps de voir la carte « En cours » après une correction), puis ta relecture
const IMGFLOW = [
  'name: imgflow', 'repo: demo', 'steps:',
  '  - { id: task, type: input }',
  '  - id: build', '    role: build', '    node_cap: build', '    tools: [Edit, "Bash(git *)"]', '    prompt: |',
  '      STUB say Je fais la page.', '      STUB sleep 2', '      STUB write page.html <h1>Page</h1>', '      STUB commit Ajoute la page',
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: build, label: "Fais la tâche.", handoff: { task: true } }',
  '  - { id: e2, from: build, to: review }',
  '  - { id: e3, from: review, to: build, when: fix, label: "Correction demandée: {{human.comment}}", max: 3, then: stuck }', '',
].join('\n');

describe('images jointes et « À traiter » (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>; let oldPath: string | undefined;
  let engine = false;                                     // le hub reçoit les images (POST /api/uploads)
  let taskA: any; let taskB: any; let prA = ''; let fixRun = '';
  const errors: string[] = [];
  const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  // colle des PNG dans un champ comme le ferait Cmd+V (ClipboardEvent + DataTransfer, de vrais objets File)
  const paste = (sel: string, names: string[]) => page.evaluate(({ sel, names, b64 }) => {
    const dt = new DataTransfer();
    for (const n of names) dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], n, { type: 'image/png' }));
    const el = document.querySelector(sel) as HTMLElement; el.focus();
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { sel, names, b64: PNG_B64 });

  before(async () => {
    oldPath = process.env.PATH; chmodSync(join(import.meta.dirname, 'stub', 'claude'), 0o755);
    process.env.PATH = `${join(import.meta.dirname, 'stub')}:${oldPath}`;
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 3 }, { id: 'qa-hub', caps: ['qa'], max_parallel: 3 }] });
    writePipeline(t.sb.brains, 'demo/demo-live.yml', DEMO_PIPELINE);
    writePipeline(t.sb.brains, 'demo/imgflow.yml', IMGFLOW);
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    mkdirSync(SHOTS, { recursive: true });
    engine = (await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'content-type': 'image/png', 'x-file-name': 'sonde.png' }, body: Buffer.from(PNG_B64, 'base64') })).ok;
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    if (!engine) {
      // hub d'avant les images: la route est simulée dans la page (les octets reviennent tels quels)
      const kept = new Map<string, Buffer>(); let n = 0;
      await page.route('**/api/uploads**', async (route) => {
        const req = route.request();
        if (req.method() === 'POST') {
          const id = `u_${(++n).toString(16).padStart(12, '0')}`; kept.set(id, req.postDataBuffer() ?? Buffer.alloc(0));
          return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id, url: `/api/uploads/${id}`, type: 'image/png', size: kept.get(id)!.length, name: decodeURIComponent(req.headers()['x-file-name'] || 'image.png') }) });
        }
        const buf = kept.get(req.url().split('/').pop()!);
        return buf ? route.fulfill({ status: 200, contentType: 'image/png', body: buf }) : route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
      });
    }
  });
  after(async () => { process.env.PATH = oldPath; await browser?.close(); await close?.(); await t?.close(); });

  it('« À traiter »: une carte par chose à faire (pastille de la tâche, depuis quand, une phrase, l\'action), filtres, regroupement par tâche', async () => {
    taskA = await call('POST', '/api/tasks', { project: 'demo', title: 'Page contact responsive' });
    await call('POST', `/api/tasks/${taskA.id}/launch`, { pipeline: 'demo/imgflow.yml' });
    taskB = await call('POST', '/api/tasks', { project: 'demo', title: 'Bouton d\'envoi' });
    await call('POST', `/api/tasks/${taskB.id}/launch`, { pipeline: 'demo/demo-live.yml' });
    const inbox = await waitFor(async () => { const i = await call('GET', '/api/inbox'); return i.some((x: any) => x.type === 'gate') && i.some((x: any) => x.type === 'question') ? i : null; }, 40_000, 'une relecture et une question');
    prA = inbox.find((x: any) => x.type === 'gate').pipelineRunId;
    await page.goto(base); await page.waitForSelector('#tabs button[data-tab=cockpit].active');
    await page.click('#inbox-btn');
    const gate = page.locator('#drawer .ibx-card[data-kind=gate]'); const q = page.locator('#drawer .ibx-card[data-kind=question]');
    await gate.waitFor(); await q.waitFor();
    assert.match((await page.locator('#drawer .ibx-count').textContent()) ?? '', /^2 choses t'attendent$/);
    assert.equal(await gate.locator('.tg-chip').textContent(), taskA.key, 'la pastille de la tâche (sa couleur, sa clé)');
    assert.equal(await q.locator('.tg-chip').textContent(), taskB.key);
    assert.equal(await gate.locator('.ibx-k').textContent(), 'Relecture'); assert.equal(await q.locator('.ibx-k').textContent(), 'Question');
    assert.equal(await gate.locator('.ibx-say').textContent(), `L'équipe a fini ${taskA.key} : vérifie l'application, puis valide ou demande une correction.`);
    assert.match((await q.locator('.ibx-say').textContent()) ?? '', new RegExp(`^Le dev te pose une question sur ${taskB.key} : `));
    await waitFor(async () => { const m = await gate.locator('.ibx-meta > span').allTextContents(); return m[0] === 'demo' && /^depuis \d+ (s|min)$/.test(m[1] ?? ''); }, 8000, 'le projet et depuis quand ça attend');
    assert.doesNotMatch((await page.locator('#drawer').innerText()), /\b(review|build):/, 'jamais d\'identifiant d\'étape en guise d\'explication');
    // la relecture: « Relire » (principal), « Valider »; la boîte de correction tient sur une ligne tant qu'on ne la choisit pas
    assert.ok(await gate.locator('button.primary:text-is("Relire")').isVisible());
    assert.ok(await gate.locator('button:text-is("Valider")').isVisible());
    assert.equal(await gate.locator('.g-btns').isVisible(), false, 'pas de boutons de correction avant de la choisir');
    assert.equal(await gate.locator('.ip-add').isVisible(), false, 'ni de « Joindre une image »');
    // la question: ses options et la réponse, sur la carte
    assert.ok(await q.locator('button:text-is("bleu")').isVisible());
    assert.equal(await q.locator('.act-q .row input').getAttribute('aria-label'), 'Ta réponse à : Quelle couleur pour le bouton d\'envoi ?');
    await shot('20-a-traiter.png');
    // filtres: Questions, Bloqués (vide), Tout
    await page.click('#drawer [data-key="ibx-f:ask"]');
    await waitFor(async () => (await page.locator('#drawer .ibx-card').count()) === 1, 4000, 'filtre « Questions »');
    assert.equal(await page.locator('#drawer .ibx-card').getAttribute('data-kind'), 'question');
    assert.equal(await page.locator('#drawer [data-key="ibx-f:ask"]').getAttribute('aria-pressed'), 'true');
    await page.click('#drawer [data-key="ibx-f:stuck"]'); await page.waitForSelector('#drawer .dw-empty');
    await page.click('#drawer [data-key="ibx-f:all"]');
    await waitFor(async () => (await page.locator('#drawer .ibx-card').count()) === 2, 4000, 'filtre « Tout »');
    // deux choses pour la même tâche: un groupe, la pastille une seule fois en tête (vérifié dans le même tour: le
    // rafraîchissement périodique remet « À traiter » tel que le hub le voit)
    const grp = await page.evaluate((pr) => {
      const S = (window as any).__hub; S.state.inbox = [...S.state.inbox, { type: 'stuck', pipelineRunId: pr, pipeline: 'imgflow', reason: 'pour le test' }]; S.hooks.render();
      const g = document.querySelector('#drawer .ibx-grp');
      return g ? { chip: g.querySelector('.ibx-gh .tg-chip')?.textContent, cards: g.querySelectorAll('.ibx-card').length, chips: g.querySelectorAll('.ibx-card .tg-chip').length,
        kinds: [...g.querySelectorAll('.ibx-card')].map((c) => c.getAttribute('data-kind')), say: g.querySelector('.ibx-card[data-kind=stuck] .ibx-say')?.textContent } : null;
    }, prA);
    assert.deepEqual(grp, { chip: taskA.key, cards: 2, chips: 0, kinds: ['gate', 'stuck'], say: 'Le workflow s\'est arrêté : pour le test' });
    await page.evaluate(() => (window as any).__hub.hooks.refresh());
    await page.waitForSelector('#drawer .ibx-grp', { state: 'detached', timeout: 10_000 });
  });

  it('relecture: des captures collées dans le commentaire (une retirée avant l\'envoi) partent avec la correction; le toast dit où; la carte repasse « En cours »', async () => {
    const gate = page.locator('#drawer .ibx-card[data-kind=gate]'); const ta = gate.locator('textarea');
    const gateId = (await call('GET', '/api/inbox')).find((x: any) => x.type === 'gate').gateId;
    await ta.click();
    await waitFor(() => gate.locator('.g-btns').isVisible(), 4000, 'la boîte de correction s\'ouvre quand on la choisit');
    assert.match((await ta.getAttribute('placeholder')) ?? '', /\((Cmd|Ctrl)\+V pour coller une capture\)$/);
    await page.keyboard.type('Le bouton déborde sur mobile.');
    await paste('#drawer .ibx-card[data-kind=gate] textarea', ['mobile.png', 'bureau.png']);
    await waitFor(async () => (await gate.locator('.ip-th.ok').count()) === 2, 8000, 'deux vignettes prêtes');
    assert.equal(await ta.inputValue(), 'Le bouton déborde sur mobile.', 'une image collée ne touche pas au texte');
    assert.equal(await gate.locator('.ip-th img').first().evaluate((i) => getComputedStyle(i).objectFit), 'cover');
    const size = await gate.locator('.ip-th').first().boundingBox();
    assert.ok(size && Math.abs(size.width - 64) <= 1 && Math.abs(size.height - 64) <= 1, `vignettes de 64 px (${size?.width}×${size?.height})`);
    // « La correction repart vers : … » si le hub dit où (fixTarget); sinon rien d'inventé
    const fx = (await call('GET', `/api/gates/${gateId}`)).fixTarget;
    if (fx) assert.equal((await gate.locator('.g-to').textContent()) ?? '', `La correction repart vers : ${fx.label || fx.stepId}`);
    else assert.equal(await gate.locator('.g-to').isVisible(), false);
    // retirer une image au clavier avant l'envoi: le focus passe à ce qui reste
    await gate.locator('.ip-x[aria-label="Retirer l\'image bureau.png"]').focus(); await page.keyboard.press('Enter');
    await waitFor(async () => (await gate.locator('.ip-th').count()) === 1, 4000, 'image retirée');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Retirer l\'image mobile.png', 'le focus reste dans les vignettes');
    await shot('21-correction-images.png');
    const [req] = await Promise.all([
      page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/api/gates/${gateId}`)),
      gate.locator('button:text-is("Envoyer la correction")').click(),
    ]);
    const body = JSON.parse(req.postData() ?? '{}');
    assert.equal(body.decision, 'fix'); assert.equal(body.comment, 'Le bouton déborde sur mobile.');
    assert.equal(body.images.length, 1, 'l\'image retirée ne part pas'); assert.match(body.images[0], /^u_[0-9a-f]{12}$/);
    await waitFor(async () => new RegExp(`^Correction envoyée .+ avec l'image : la tâche ${taskA.key} repasse En cours\\.$`).test((await page.locator('#toast').textContent()) ?? ''), 8000, 'le toast dit où part le travail');
    await waitFor(async () => (await call('GET', `/api/tasks/${taskA.id}`)).status === 'doing', 10_000, 'la carte repasse « En cours »');
    // envoyée: le brouillon et les images sont partis (une nouvelle relecture repartira de zéro)
    assert.equal(await page.evaluate((k) => (window as any).__hub.drafts[k], `${gateId}:gate`), undefined);
    assert.equal(await page.evaluate((k) => ((window as any).__hub.pics[k] || { list: [] }).list.length, `${gateId}:gate`), 0);
    // la session de correction: le deuxième passage du dev sur cette tâche
    const builds = await waitFor(async () => { const b = (await call('GET', '/api/state')).runs.filter((r: any) => r.pipelineRunId === prA && r.stepId === 'build'); return b.length >= 2 ? b : null; }, 10_000, 'la session de correction');
    fixRun = builds.sort((x: any, y: any) => y.createdAt - x.createdAt)[0].id;
  });

  it('l\'agent reçoit les images: elles sont jointes à sa session (moteur)', async (tc) => {
    if (!engine) { tc.skip('le hub ne reçoit pas encore d\'images (POST /api/uploads absent) : moteur pas encore à jour'); return; }
    const chain = await waitFor(async () => { const c = await call('GET', `/api/runs/${fixRun}/chain`); return c.some((e: any) => (e.attachments || []).length) ? c : null; }, 15_000, 'images jointes à la session');
    const att = chain.find((e: any) => (e.attachments || []).length).attachments;
    assert.equal(att.length, 1); assert.match(att[0].url, /^\/api\/uploads\/u_[0-9a-f]{12}$/);
    await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'run', id }), fixRun);
    await page.waitForSelector('#run-feed .cc-turn.me .thumbs .thumb img');
    await waitFor(async () => /images reçues/.test((await page.locator('#run-feed').textContent()) ?? ''), 15_000, 'le faux claude dit avoir reçu les images');
    assert.doesNotMatch((await page.locator('#run-feed .cc-turn.me').first().textContent()) ?? '', /## Images jointes/, 'la liste ajoutée par le hub n\'est pas montrée comme ton message');
    await page.keyboard.press('Escape');
  });

  it('console: une capture collée dans l\'invite part avec le message; la visionneuse s\'ouvre en grand, Échap la ferme (le tiroir reste) et rend le focus', async () => {
    await waitFor(async () => (await call('GET', '/api/inbox')).some((x: any) => x.type === 'gate' && x.pipelineRunId === prA), 30_000, 'relecture rouverte après la correction');
    const run = (await call('GET', '/api/state')).runs.find((r: any) => r.pipelineRunId === prA && r.stepId === 'build' && r.state === 'done');
    await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'run', id }), run.id);
    await page.waitForSelector('#run-feed');
    const cmp = page.locator('#drawer .composer');
    await waitFor(async () => ['chat', 'resume'].includes((await cmp.getAttribute('data-mode')) ?? ''), 8000, 'invite prête');
    assert.match((await cmp.locator('.cmp-in').getAttribute('placeholder')) ?? '', /\((Cmd|Ctrl)\+V pour coller une capture\)$/);
    assert.equal(await cmp.locator('button.ip-add').getAttribute('aria-label'), 'Joindre une image');
    await cmp.locator('.cmp-in').fill('Regarde la capture.');
    await paste('#drawer .composer .cmp-in', ['ecran.png']);
    await waitFor(async () => (await cmp.locator('.ip-th.ok').count()) === 1, 8000, 'vignette prête');
    // la visionneuse: au-dessus de tout, Échap la ferme sans fermer le tiroir, le focus revient sur la vignette
    await cmp.locator('.ip-view').focus(); await page.keyboard.press('Enter');
    await page.waitForSelector('.lightbox[role=dialog] .lb-img');
    assert.equal(await page.locator('.lightbox .lb-cap span').first().textContent(), 'ecran.png');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Fermer (Échap)');
    await shot('22-visionneuse.png');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lightbox', { state: 'detached' });
    assert.equal(await page.locator('#drawer.hidden').count(), 0, 'le tiroir reste ouvert');
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('ip-view')), true, 'le focus revient à la vignette');
    // clic à côté de l'image: fermée aussi
    await cmp.locator('.ip-view').click(); await page.waitForSelector('.lightbox');
    await page.mouse.click(20, 450); await page.waitForSelector('.lightbox', { state: 'detached' });
    const [req] = await Promise.all([page.waitForRequest((r) => r.method() === 'POST' && /\/api\/runs\/[^/]+\/message$/.test(r.url())), cmp.locator('.cmp-go').click()]);
    const body = JSON.parse(req.postData() ?? '{}');
    assert.equal(body.text, 'Regarde la capture.'); assert.equal(body.images.length, 1);
    await waitFor(async () => (await cmp.locator('.ip-th').count()) === 0 && (await cmp.locator('.cmp-in').inputValue()) === '', 8000, 'envoyé : texte et image partent');
    await page.keyboard.press('Escape'); await page.waitForSelector('#drawer.hidden', { state: 'attached' });
  });

  it('aucune erreur de page ni violation de CSP', () => { assert.deepEqual(errors, []); });
});

// ───────────── un envoi part une seule fois; aucune image n'est gardée en cachette ─────────────
// L'envoi des images est ralenti (1,5 s) pour avoir le temps d'appuyer deux fois: Entrée deux fois, ou l'autre bouton de la
// relecture, ne renvoient pas le même message (une session qui travaille serait interrompue pour le relire). L'invite d'un
// lancement refuse les images et le dit: elles ne partent qu'avec un message à un agent. Dans la vue « Consoles », le
// brouillon d'une relecture reste à elle. Les notifications ne couvrent pas l'invite de la console.
describe('envois avec images: une seule fois, rien de caché (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>; let oldPath: string | undefined;
  let A: any; let B: any; let buildB = ''; let uploadDelay = 0;
  const errors: string[] = []; const posts: { u: string; body: any }[] = [];
  const LAUNCH_NO = 'Les images partent avec un message à un agent, pas avec un lancement.';
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const sent = (re: RegExp) => posts.filter((p) => re.test(p.u));
  // un PNG collé (Cmd+V); text: ce que le presse-papiers donne aussi en texte (le Finder y met le nom du fichier)
  const paste = (sel: string, names: string[], text = '') => page.evaluate(({ sel, names, b64, text }) => {
    const dt = new DataTransfer();
    for (const n of names) dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], n, { type: 'image/png' }));
    if (text) dt.setData('text/plain', text);
    const el = document.querySelector(sel) as HTMLElement; el.focus();
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { sel, names, b64: PNG_B64, text });
  const drop = (sel: string, names: string[]) => page.evaluate(({ sel, names, b64 }) => {
    const dt = new DataTransfer();
    for (const n of names) dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], n, { type: 'image/png' }));
    const el = document.querySelector(sel) as HTMLElement;
    for (const type of ['dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, { sel, names, b64: PNG_B64 });
  const toasts = () => page.evaluate(() => (window as any).__toasts.splice(0) as string[]);
  const pics = (k: string) => page.evaluate((k) => ((window as any).__hub.pics?.[k] || { list: [] }).list.length as number, k);

  before(async () => {
    oldPath = process.env.PATH; chmodSync(join(import.meta.dirname, 'stub', 'claude'), 0o755);
    process.env.PATH = `${join(import.meta.dirname, 'stub')}:${oldPath}`;
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 4 }, { id: 'qa-hub', caps: ['qa'], max_parallel: 3 }] });
    writePipeline(t.sb.brains, 'demo/demo-live.yml', DEMO_PIPELINE);
    writePipeline(t.sb.brains, 'demo/imgflow.yml', IMGFLOW);
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('request', (r) => {
      const u = r.url().replace(base, ''); if (!u.startsWith('/api/') || r.method() === 'GET') return;
      let body: any = null; if (u !== '/api/uploads') try { body = JSON.parse(r.postData() || 'null'); } catch { /* pas du JSON */ }
      posts.push({ u, body });
    });
    // une image met le temps qu'on lui donne à partir (uploadDelay): de quoi appuyer deux fois pendant ce temps
    // (abandonnée entre-temps: image retirée ou envoi annulé, la requête n'existe plus)
    await page.route('**/api/uploads', async (route) => { if (route.request().method() === 'POST' && uploadDelay) await sleep(uploadDelay); return route.continue().catch(() => {}); });
  });
  after(async () => { process.env.PATH = oldPath; await browser?.close(); await close?.(); await t?.close(); });

  // chaque test part d'un écran sans tiroir ouvert (même si le précédent a échoué en route)
  const noDrawer = async () => { uploadDelay = 0; await page.evaluate(() => (window as any).__hub.hooks.closeDrawer()); };

  it('relecture: « Demander une correction » puis « Valider » pendant que la capture part → une seule décision', async () => {
    A = await call('POST', '/api/pipeline-runs', { pipeline: 'demo/imgflow.yml', task: 'Lancement A : la page contact', repo: 'demo' });
    B = await call('POST', '/api/pipeline-runs', { pipeline: 'demo/imgflow.yml', task: 'Lancement B : le pied de page', repo: 'demo' });
    await call('POST', '/api/pipeline-runs', { pipeline: 'demo/demo-live.yml', task: 'Lancement C : le bouton d\'envoi', repo: 'demo' });
    const inbox = await waitFor(async () => { const i = await call('GET', '/api/inbox'); return i.filter((x: any) => x.type === 'gate').length >= 2 && i.some((x: any) => x.type === 'question') ? i : null; }, 40_000, 'deux relectures et une question');
    const gA = inbox.find((x: any) => x.type === 'gate' && x.pipelineRunId === A.id).gateId;
    buildB = (await call('GET', '/api/state')).runs.find((r: any) => r.pipelineRunId === B.id && r.stepId === 'build' && r.state === 'done').id;
    await page.goto(base); await page.waitForSelector('#tabs button[data-tab=cockpit].active');
    await page.evaluate(() => { const w = window as any; w.__toasts = []; const el = document.querySelector('#toast')!; new MutationObserver(() => w.__toasts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true }); });
    await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'gate', id }), gA);
    const dec = page.locator('#drawer .dw-decide'); await dec.locator('textarea').waitFor();
    await dec.locator('textarea').fill('Le formulaire est cassé.');
    uploadDelay = 1500; posts.length = 0;
    await paste('#drawer .dw-decide textarea', ['lente.png']);
    await dec.locator('button.g-fix').click();
    await waitFor(async () => (await dec.locator('button.g-fix').textContent()) === 'Envoi des images…', 2000, 'le bouton dit qu\'il attend la capture');
    assert.equal(await dec.locator('button.g-ok').isDisabled(), true, '« Valider » attend aussi la fin de l\'envoi');
    await dec.locator('button.g-ok').click({ force: true, timeout: 2000 }).catch(() => {});
    const decided = () => sent(new RegExp(`^/api/gates/${gA}$`));
    await waitFor(() => decided().length > 0, 8000, 'la décision part');
    await sleep(600);
    assert.deepEqual(decided().map((p) => [p.body.decision, (p.body.images || []).length]), [['fix', 1]], 'une seule décision, avec sa capture');
    await noDrawer();
  });

  it('console: Entrée, puis Entrée pendant que la capture part → un seul message; le bouton redevient « Envoyer »', async () => {
    await noDrawer();
    await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'run', id }), buildB);
    const cmp = page.locator('#drawer .composer');
    await waitFor(async () => (await cmp.getAttribute('data-mode')) === 'chat', 8000, 'invite prête (discussion)');
    await cmp.locator('.cmp-in').fill('Regarde la capture.');
    uploadDelay = 1500; posts.length = 0;
    await paste('#drawer .composer .cmp-in', ['ecran.png']);
    await cmp.locator('.cmp-in').press('Enter');
    await waitFor(async () => (await cmp.locator('.cmp-go').textContent()) === 'Envoi des images…', 2000, 'le bouton dit qu\'il attend la capture');
    await cmp.locator('.cmp-in').press('Enter');
    await waitFor(async () => (await cmp.locator('.cmp-in').inputValue()) === '' && (await cmp.locator('.ip-th').count()) === 0, 10_000, 'envoyé : le texte et la capture partent');
    await sleep(600);
    assert.equal(sent(/^\/api\/runs\/[^/]+\/message$/).length, 1, 'un seul message (l\'agent n\'est pas interrompu pour relire le même)');
    await waitFor(async () => (await cmp.locator('.cmp-go').textContent()) === 'Envoyer', 4000, 'le bouton redevient « Envoyer »');
    await noDrawer();
  });

  it('question dans « À traiter »: Entrée deux fois pendant que la capture part → une seule réponse', async () => {
    await noDrawer();
    await page.click('#inbox-btn');
    const q = page.locator('#drawer .ibx-card[data-kind=question]'); await q.waitFor();
    const inp = q.locator('.act-q .row input'); const go = q.locator('[data-key$=":q:send"]');
    await inp.fill('bleu');
    uploadDelay = 1500; posts.length = 0; await toasts();
    await paste('#drawer .ibx-card[data-kind=question] .act-q .row input', ['couleur.png']);
    await inp.press('Enter');
    await waitFor(async () => (await go.textContent()) === 'Envoi des images…', 2000, '« Envoyer » attend la capture');
    await inp.press('Enter');
    await waitFor(() => sent(/^\/api\/runs\/[^/]+\/answer$/).length > 0, 8000, 'la réponse part');
    await sleep(800);
    assert.equal(sent(/^\/api\/runs\/[^/]+\/answer$/).length, 1, 'une seule réponse');
    const said = await toasts();
    assert.ok(!said.some((x) => /^Erreur/.test(x)), `aucune erreur (${said.join(' | ')})`);
    await noDrawer();
  });

  it('vue « Consoles »: le commentaire et la capture d\'une relecture restent à elle (un autre lancement du même workflow ne les voit pas)', async () => {
    // A est de nouveau en relecture (après la correction), B l'est toujours: deux relectures du même workflow
    const g = await waitFor(async () => {
      const i = (await call('GET', '/api/inbox')).filter((x: any) => x.type === 'gate');
      const a = i.find((x: any) => x.pipelineRunId === A.id); const b = i.find((x: any) => x.pipelineRunId === B.id);
      return a && b ? { a: a.gateId as string, b: b.gateId as string } : null;
    }, 40_000, 'A et B en relecture');
    await noDrawer();
    await openTab(page, 'canvas'); await page.waitForSelector('.pcard[data-project=demo]');
    await page.click('.pcard[data-project=demo]'); await page.click('.wcard[data-pipeline="demo/imgflow.yml"]');
    await page.waitForSelector('#run-sel'); await page.selectOption('#run-sel', A.id);
    const ta = page.locator('.win[data-step=review] .act-g textarea');
    const keyOf = () => ta.getAttribute('data-key', { timeout: 500 }).catch(() => null);
    await waitFor(async () => (await keyOf()) === `${g.a}:gate`, 20_000, 'la relecture de A, rangée sous sa porte');
    await ta.fill('Pour A seulement : le formulaire est cassé.');
    await paste('.win[data-step=review] .act-g textarea', ['capture-A.png']);
    await waitFor(async () => (await page.locator('.win[data-step=review] .ip-th.ok').count()) === 1, 8000, 'la capture de A');
    await page.selectOption('#run-sel', B.id);
    await waitFor(async () => (await keyOf()) === `${g.b}:gate`, 20_000, 'la relecture de B');
    assert.equal(await ta.inputValue(), '', 'B ne reçoit pas le commentaire de A');
    assert.equal(await page.locator('.win[data-step=review] .ip-th').count(), 0, 'ni sa capture');
    // la relecture de A ouverte ailleurs (« À traiter ») retrouve son brouillon et sa capture
    await page.click('#inbox-btn');
    const cardA = page.locator(`#drawer .ibx-card:has([data-key="${g.a}:gate"])`); await cardA.waitFor();
    assert.equal(await cardA.locator('textarea').inputValue(), 'Pour A seulement : le formulaire est cassé.');
    assert.equal(await cardA.locator('.ip-th.ok').count(), 1);
    await noDrawer();
  });

  it('invite d\'un lancement: une image déposée ou collée est refusée et le dit, rien ne part; celles d\'un message restent visibles', async () => {
    await noDrawer();
    await page.selectOption('#run-sel', '');                    // « aucun : modifier le workflow »: l'invite lance le workflow
    await page.waitForSelector('#cv-composer[data-mode=launch]');
    const cmp = page.locator('#cv-composer'); const key = 'cv:demo/imgflow.yml';
    assert.equal(await cmp.locator('.ip-add').isVisible(), false, 'pas de « Joindre une image » pour un lancement');
    await toasts(); posts.length = 0;
    await drop('#cv-composer .cmp-in', ['glissee.png']); await sleep(300);
    assert.deepEqual(await toasts(), [LAUNCH_NO], 'une image déposée : refusée, et le dit');
    await paste('#cv-composer .cmp-in', ['finder.png'], 'finder.png'); await sleep(300);
    assert.deepEqual(await toasts(), [LAUNCH_NO], 'copiée dans le Finder (son nom vient avec) : refusée aussi');
    await paste('#cv-composer .cmp-in', ['capture.png']); await sleep(300);
    assert.deepEqual(await toasts(), [LAUNCH_NO]);
    assert.equal(sent(/^\/api\/uploads$/).length, 0, 'aucune image envoyée au hub');
    assert.equal(await pics(key), 0, 'aucune image gardée en attente');
    assert.equal(await cmp.locator('.cmp-in').inputValue(), '', 'le nom du fichier n\'est pas collé comme texte');
    // une capture jointe à un message (graphe d'un lancement, invite vers « build »), puis l'invite repasse sur « nouveau
    // lancement »: la capture reste visible, avec ce qui lui arrivera (elle ne part pas avec un lancement)
    await page.selectOption('#run-sel', B.id); await page.click('#view-graph');
    await page.waitForSelector('#cv-composer #cmp-target option[value=build]', { state: 'attached' });
    await page.selectOption('#cmp-target', 'build'); await page.waitForSelector('#cv-composer[data-mode=chat]');
    await paste('#cv-composer .cmp-in', ['pour-le-dev.png']);
    await waitFor(async () => (await cmp.locator('.ip-th.ok').count()) === 1, 8000, 'la capture est prête');
    await page.selectOption('#cmp-target', ''); await page.waitForSelector('#cv-composer[data-mode=launch]');
    assert.equal(await cmp.locator('.ip-th').isVisible(), true, 'toujours visible : rien n\'est gardé en cachette');
    assert.match((await cmp.locator('.cmp-how').textContent()) ?? '', /ne partent pas avec un lancement/);
    await cmp.locator('.ip-x').click();
    await waitFor(async () => (await pics(key)) === 0, 4000, 'retirée');
    await page.click('#view-board');
  });

  it('notifications: elles ne couvrent pas l\'invite de la console (tiroir pleine largeur)', async () => {
    await noDrawer();
    await openTab(page, 'cockpit'); await page.waitForSelector('#tabs button[data-tab=cockpit].active');   // la page où on la consulte le plus
    await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'run', id }), buildB);
    await page.waitForSelector('#drawer.xwide .composer .cmp-row');
    // une carte « à traiter » (comme « review attend ta relecture »): elle reste tant que la relecture attend
    await page.evaluate(() => {
      let box = document.getElementById('notifs');
      if (!box) { box = document.createElement('div'); box.id = 'notifs'; box.className = 'notifs'; document.body.append(box); }
      const c = document.createElement('div'); c.className = 'notif attn'; c.dataset.key = 'test-notif';
      const b = document.createElement('b'); b.textContent = 'review attend ta relecture';
      const p = document.createElement('div'); p.className = 'nb'; p.textContent = 'Teste le résultat puis valide ou demande une correction.';
      c.append(b, p); box.append(c);
    });
    // toutes les cartes visibles de la pile (les vraies aussi: « build a terminé »…), à plusieurs tailles d'écran: ni sur l'invite,
    // ni sur le titre « Sous-agents » de la colonne où elles se rangent
    const apart = (a: number[], b: number[]) => a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1];
    for (const [width, height] of [[1440, 900], [1280, 800], [900, 800]]) {
      await page.setViewportSize({ width, height }); await sleep(150);
      const r = await page.evaluate(() => {
        const box = (x: Element) => { const b = x.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom].map(Math.round); };
        return { cards: [...document.querySelectorAll('#notifs .notif')].map(box).filter(([l, t, rr, b]) => rr > l && b > t),
          c: box(document.querySelector('#drawer .composer')!), side: box(document.querySelector('#drawer .cc-side h3')!) };
      });
      assert.ok(r.cards.length >= 1);
      for (const n of r.cards) {
        assert.ok(apart(n, r.c), `${width}×${height} : une carte (${n}) couvre l'invite (${r.c})`);
        assert.ok(apart(n, r.side), `${width}×${height} : une carte (${n}) couvre le titre « Sous-agents » (${r.side})`);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.querySelector('#notifs [data-key=test-notif]')?.remove());
    await noDrawer();
  });

  it('aucune erreur de page ni violation de CSP', () => { assert.deepEqual(errors, []); });
});

// ───────────── ce que disent les messages est vrai ─────────────
// Une 4e correction (limite 3, flèche du workflow ou route implicite) ne part pas: la relecture le dit avant (ligne et bouton
// grisé avec sa raison); envoyée quand même (le hub ne la refuse pas encore), le toast dit qu'elle n'est pas partie, jamais
// « Correction envoyée ». Un arrêt est dit en mots simples (« le dev », « la relecture »), comme les titres des notifications:
// jamais l'identifiant d'une étape ni la machine. Une notification ne couvre jamais un bouton du tiroir ouvert. Une question
// dit depuis quand elle attend. Une image retirée pendant qu'elle part n'est plus attendue ni annoncée; une image refusée pour
// de bon ne propose pas de réessayer.
const flow3 = (name: string, build: string[], fix = true) => [
  `name: ${name}`, 'repo: demo', 'steps:',
  '  - { id: task, type: input }',
  '  - id: build', '    role: build', '    node_cap: build', '    tools: [Edit, "Bash(git *)"]', '    prompt: |',
  ...build.map((l) => `      ${l}`),
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: build, label: "Fais la tâche.", handoff: { task: true } }',
  '  - { id: e2, from: build, to: review }',
  ...(fix ? ['  - { id: e3, from: review, to: build, when: fix, label: "Correction demandée: {{human.comment}}", max: 3, then: stuck }'] : []), '',
].join('\n');
const QUICK = ['STUB say Je fais la page.', 'STUB write page.html <h1>Page</h1>', 'STUB commit Ajoute la page'];

describe('messages justes: limite de corrections, arrêts en clair, notifications à leur place, images (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>; let oldPath: string | undefined;
  let uploadDelay = 0; let uploadFail = false; let hideIterations = false; let snapDelay = 0;
  const errors: string[] = []; const posts: { u: string; body: any; at: number }[] = [];
  // un identifiant d'étape ou de machine montré comme un mot de la phrase
  const IDS = /\b(build|review|dev-hub|qa-hub)\b/;
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const sent = (re: RegExp) => posts.filter((p) => re.test(p.u));
  const launch = async (pipeline: string, title: string) => {
    const task = await call('POST', '/api/tasks', { project: 'demo', title }); await call('POST', `/api/tasks/${task.id}/launch`, { pipeline });
    const pr: string = await waitFor(async () => (await call('GET', `/api/tasks/${task.id}`)).pipelineRunId ?? null, 10_000, 'lancement de la tâche');
    return { id: task.id as string, key: task.key as string, pr };
  };
  const gateOf = (pr: string, not?: string) => waitFor(async () => (await call('GET', '/api/inbox')).find((x: any) => x.type === 'gate' && x.pipelineRunId === pr && x.gateId !== not) ?? null, 40_000, 'relecture');
  const watch = () => page.evaluate(() => {
    const w = window as any; w.__toasts = []; w.__notifs = {};
    const el = document.querySelector('#toast')!; new MutationObserver(() => w.__toasts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
    // chaque notification affichée: son titre et son texte (le dernier: un arrêt est redit quand les étapes du lancement arrivent)
    new MutationObserver(() => { for (const n of document.querySelectorAll('#notifs .notif')) w.__notifs[(n as HTMLElement).dataset.key!] = [n.querySelector('b')?.textContent ?? '', n.querySelector('.nb')?.textContent ?? '']; })
      .observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  const toasts = () => page.evaluate(() => (window as any).__toasts.splice(0) as string[]);
  const notifs = () => page.evaluate(() => Object.values((window as any).__notifs) as [string, string][]);
  const noDrawer = async () => { uploadDelay = 0; uploadFail = false; await page.evaluate(() => (window as any).__hub.hooks.closeDrawer()); };
  const home = async () => { await page.goto(base); await page.waitForSelector('#tabs button[data-tab=cockpit].active'); await watch(); };

  before(async () => {
    oldPath = process.env.PATH; chmodSync(join(import.meta.dirname, 'stub', 'claude'), 0o755);
    process.env.PATH = `${join(import.meta.dirname, 'stub')}:${oldPath}`;
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 6 }, { id: 'qa-hub', caps: ['qa'], max_parallel: 3 }] });
    writePipeline(t.sb.brains, 'demo/limitflow.yml', flow3('limitflow', QUICK));
    writePipeline(t.sb.brains, 'demo/nofixflow.yml', flow3('nofixflow', QUICK, false));
    writePipeline(t.sb.brains, 'demo/asklate.yml', flow3('asklate', ['STUB say Long travail avant la question.', 'STUB sleep 6', 'STUB ask Quel fond pour la page ?|clair|sombre']));
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => {
      // les refus voulus (image refusée, hub injoignable simulé) laissent leur ligne réseau dans la console: pas une erreur de page
      if (m.type() === 'error' && !/Failed to load resource: (the server responded with a status of 415|net::ERR_CONNECTION_REFUSED)/.test(m.text())) errors.push(`console: ${m.text()}`);
    });
    page.on('request', (r) => {
      const u = r.url().replace(base, ''); if (!u.startsWith('/api/') || r.method() === 'GET') return;
      let body: any = null; if (u !== '/api/uploads') try { body = JSON.parse(r.postData() || 'null'); } catch { /* pas du JSON */ }
      posts.push({ u, body, at: Date.now() });
    });
    await page.route('**/api/uploads', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      if (uploadDelay) await sleep(uploadDelay);
      if (uploadFail) return route.abort('connectionrefused').catch(() => {});
      return route.continue().catch(() => {});                // abandonnée entre-temps (image retirée): la requête n'existe plus
    });
    // un hub qui ne compte pas encore les corrections (ou un autre onglet): l'instantané du lancement sans ses passages;
    // snapDelay: un hub lent à le donner
    await page.route('**/api/pipeline-runs/*', async (route) => {
      if (route.request().method() !== 'GET' || (!hideIterations && !snapDelay)) return route.continue();
      if (snapDelay) await sleep(snapDelay);
      try {
        if (!hideIterations) return await route.continue();
        const r = await route.fetch(); const j = await r.json(); delete j.iterations;
        return await route.fulfill({ response: r, json: j });
      } catch { /* page rechargée entre-temps: la requête n'existe plus */ }
    });
  });
  after(async () => { process.env.PATH = oldPath; await browser?.close(); await close?.(); await t?.close(); });

  it('4e correction (limite 3): la ligne et le bouton le disent avant; envoyée quand même, le toast dit qu\'elle n\'est pas partie; l\'arrêt est dit en clair', async () => {
    // deux tâches: la flèche « correction » du workflow (max: 3), la route implicite (3 aussi); trois corrections chacune
    const fourth = async (x: { id: string; pr: string; key: string }) => {
      let g = await gateOf(x.pr);
      for (let n = 1; n <= 3; n++) { await call('POST', `/api/gates/${g.gateId}`, { decision: 'fix', comment: `correction ${n}` }); g = await gateOf(x.pr, g.gateId); }
      return { ...x, gate: g.gateId as string };
    };
    const [E, I] = await Promise.all([launch('demo/limitflow.yml', 'Limite de la flèche').then(fourth), launch('demo/nofixflow.yml', 'Limite implicite').then(fourth)]);
    await home(); await page.click('#inbox-btn');
    for (const x of [E, I]) {
      const card = page.locator(`#drawer .ibx-card:has([data-key="${x.gate}:gate"])`); await card.waitFor();
      await waitFor(async () => (await card.locator('.g-to').textContent()) === 'Plus de correction possible : 3 déjà demandées, c\'est la limite.', 8000, 'la ligne dit que la limite est atteinte');
      const fix = card.locator(`[data-key="${x.gate}:gate:fix"]`);
      assert.equal(await fix.getAttribute('aria-disabled'), 'true', '« Envoyer la correction » grisé');
      const why = (await fix.getAttribute('title')) ?? '';
      assert.match(why, /^Tu as déjà renvoyé le travail 3 fois au dev : c'est la limite de ce workflow, une correction de plus l'arrêterait\. Valide, ou annule le workflow/);
      // la même raison pour un autre panneau qui propose une correction (celui d'une tâche)
      assert.equal(await page.evaluate(async (id) => { const path = '/blocks.js'; const m = await import(path); return m.fixLimitWhy(id); }, x.gate), why, 'fixLimitWhy');
      await card.locator('textarea').fill('Encore cassé.'); posts.length = 0; await toasts();
      await fix.click({ force: true }); await sleep(300);
      assert.deepEqual(await toasts(), [why], 'un clic dit pourquoi');
      assert.equal(sent(new RegExp(`^/api/gates/${x.gate}$`)).length, 0, 'rien ne part');
    }
    // un clic avant que la limite soit connue (hub lent à donner l'instantané du lancement): la correction attend de la
    // connaître, ne part pas, le dit; ton texte reste
    snapDelay = 1500;
    try {
      await home(); await page.click('#inbox-btn');
      const card = page.locator(`#drawer .ibx-card:has([data-key="${E.gate}:gate"])`); await card.waitFor();
      assert.equal(await card.locator('.g-to').textContent(), 'La correction repart vers : le dev', 'la limite n\'est pas encore connue');
      await card.locator('textarea').fill('Toujours cassé.'); posts.length = 0; await toasts();
      await card.locator(`[data-key="${E.gate}:gate:fix"]`).click();
      const all: string[] = [];
      const said = await waitFor(async () => { all.push(...await toasts()); return all.find((m) => /^Tu as déjà renvoyé le travail 3 fois au dev/.test(m)) ?? null; }, 6000, 'le clic attend la limite, puis dit pourquoi');
      assert.match(said, /une correction de plus l'arrêterait\./);
      assert.equal(sent(new RegExp(`^/api/gates/${E.gate}$`)).length, 0, 'rien ne part');
      assert.equal(await card.locator('textarea').inputValue(), 'Toujours cassé.', 'ton texte reste');
      assert.equal(await card.locator(`[data-key="${E.gate}:gate:fix"]`).getAttribute('aria-disabled'), 'true', 'puis le bouton est grisé');
    } finally { snapDelay = 0; }
    // envoyée quand même (l'interface ne sait pas, le hub ne la refuse pas): le hub arrête le workflow, le toast le dit
    hideIterations = true;
    try {
      await home(); await page.click('#inbox-btn');
      for (const [x, said] of [[E, /^La correction n'est pas partie\. Tu as déjà renvoyé le travail 3 fois au dev : c'est la limite de ce workflow, il s'arrête ici\. Annule-le puis relance/],
        [I, /^La correction n'est pas partie\. Tu as déjà demandé 3 corrections à cette relecture : c'est la limite, le workflow s'arrête ici\. Annule-le puis relance/]] as const) {
        const card = page.locator(`#drawer .ibx-card:has([data-key="${x.gate}:gate"])`); await card.waitFor();
        await waitFor(async () => (await card.locator('.g-to').textContent()) === 'La correction repart vers : le dev', 8000, 'sans les passages, la ligne ne peut pas savoir');
        await card.locator('textarea').fill('Encore cassé.'); await toasts();
        await card.locator(`[data-key="${x.gate}:gate:fix"]`).click();
        const all: string[] = [];
        const said2 = await waitFor(async () => { all.push(...await toasts()); return all.find((m) => /^(La correction|Correction envoyée)/.test(m)) ?? null; }, 10_000, 'le toast de la décision');
        assert.match(said2, said, 'le toast dit ce qui s\'est passé');
        assert.doesNotMatch(said2, IDS);
        assert.equal((await call('GET', `/api/tasks/${x.id}`)).status, 'review', 'la tâche reste à vérifier (personne ne corrige)');
      }
    } finally { hideIterations = false; }
    // « À traiter »: les deux arrêts, en clair
    await page.evaluate(() => (window as any).__hub.hooks.refresh());
    for (const [x, say] of [[E, /^Tu as déjà renvoyé le travail 3 fois au dev : c'est la limite de ce workflow, il s'arrête ici\./], [I, /^Tu as déjà demandé 3 corrections à cette relecture : c'est la limite/]] as const) {
      const stuck = page.locator(`#drawer .ibx-card[data-kind=stuck]:has([data-key="open:${x.pr}"]) .ibx-say`);
      await waitFor(async () => say.test((await stuck.first().textContent({ timeout: 500 }).catch(() => '')) ?? ''), 10_000, 'la carte « Bloqué » dit pourquoi');
      assert.doesNotMatch((await stuck.first().textContent()) ?? '', IDS);
    }
    // la notification de l'arrêt: le workflow, la tâche, et pourquoi en clair
    const n = await waitFor(async () => (await notifs()).find(([b, nb]) => b === `Workflow limitflow bloqué · ${E.key}` && /^Tu as déjà renvoyé le travail 3 fois au dev/.test(nb)) ?? null, 10_000, 'notification de l\'arrêt');
    assert.doesNotMatch(n[1], IDS);
  });

  it('arrêts: chaque raison du moteur dite avec qui (« le dev », « la relecture »), jamais l\'identifiant d\'une étape', async () => {
    const x = await launch('demo/limitflow.yml', 'Raisons en clair');
    const g = await gateOf(x.pr);
    // une relecture loin de sa limite: rien n'empêche une correction
    assert.equal(await page.evaluate(async (id) => { const path = '/blocks.js'; const m = await import(path); return m.fixLimitWhy(id); }, g.gateId), null, 'fixLimitWhy');
    const said = await page.evaluate(async (pr) => {
      const path = '/blocks.js'; const m = await import(path); await m.specOf(pr);
      return ['verdict absent (.hub/verdict.json) à l\'étape build', 'verdict illisible à l\'étape build: JSON invalide', 'run failed à l\'étape build: exit 1', 'run lost à l\'étape build',
        'run annulé (build)', 'flèche e2 (build → review) bloquée: 2 tentative(s) épuisée(s)', 'aucune flèche pour le résultat "fail" depuis build',
        'aucune flèche pour le résultat "ok" depuis review', 'push impossible à l\'étape build: refusé', 'build : aucun serveur n\'a la capacité « gpu »',
        'relecture review : aucune étape ne peut recevoir la correction (aucun agent avant elle)', 'pour le test'].map((r) => m.stuckText(r, pr).text);
    }, x.pr);
    assert.deepEqual(said, [
      'Le dev devait finir en écrivant son verdict (réussi ou échec) dans .hub/verdict.json, et ne l\'a pas fait : le workflow ne sait pas s\'il doit continuer ou faire corriger, alors il s\'arrête.',
      'Le dev a écrit un verdict illisible (JSON invalide). Il faut « pass » ou « fail ».',
      'La session du dev s\'est terminée en erreur : exit 1',
      'La session du dev ne répond plus (machine redémarrée ou processus arrêté).',
      'La session du dev a été annulée.',
      'Le dev a renvoyé le travail 2 fois à la relecture sans succès : la limite est atteinte. Lis les consoles pour comprendre, puis relance avec une tâche plus précise.',
      'Le dev a fini avec le résultat « échec », mais le workflow ne prévoit rien pour ce cas.',
      'Tu as validé la relecture, mais le workflow ne prévoit aucune suite après elle : il s\'arrête là.',
      'Impossible de pousser la branche du dev sur GitHub : refusé',
      'Aucun serveur n\'a la capacité « gpu » demandée par le dev. Ajoute-la à un serveur, puis relance.',
      'Personne ne peut recevoir ta correction : ce workflow n\'a pas d\'agent avant cette relecture. Ajoute dans l\'éditeur du workflow une flèche « si tu demandes une correction » qui part de la relecture.',
      'Le workflow s\'est arrêté : pour le test',
    ]);
    for (const s of said.slice(0, -1)) assert.doesNotMatch(s, IDS);
  });

  it('notifications: titres sans identifiant d\'étape ni machine; jamais sur un bouton du tiroir ouvert (relecture à 1024 px, « À traiter » à 900 px)', async () => {
    await noDrawer();
    const x = await launch('demo/limitflow.yml', 'Page à relire');
    const g = await gateOf(x.pr);
    // les notifications de ce lancement, vues pendant que la page est ouverte: qui, et pour quelle tâche
    await waitFor(async () => { const n = await notifs(); return n.some(([b]) => b === `Le dev a terminé · ${x.key}`) && n.some(([b]) => b === `${x.key} attend ta relecture`); }, 20_000, 'notifications de fin et de relecture');
    for (const [b] of await notifs()) assert.doesNotMatch(b, IDS, `titre « ${b} »`);
    // une carte qui reste tant qu'on n'a pas répondu (question d'un agent)
    await page.evaluate(async () => { const path = '/notify.js'; const m = await import(path); m.notify({ key: 'test:q', level: 'attn', title: 'Le dev te pose une question · TEST-1', text: 'Quel fond pour la page ?', action: { label: 'Répondre', go: () => {} } }); });
    const check = (sels: string[]) => page.evaluate((sels) => {
      const dw = document.querySelector('#drawer')!.getBoundingClientRect(); const out: string[] = [];
      const cards = [...document.querySelectorAll('#notifs .notif')].map((n) => n.getBoundingClientRect()).filter((r) => r.width && r.height);
      if (!cards.length) out.push('aucune notification visible');
      for (const r of cards) if (r.left < dw.right && r.right > dw.left && r.top < dw.bottom && r.bottom > dw.top) out.push(`une carte (${[r.left, r.top, r.right, r.bottom].map(Math.round)}) sur le tiroir (${[dw.left, dw.top, dw.right, dw.bottom].map(Math.round)})`);
      for (const s of sels) {
        const b = document.querySelector(s) as HTMLElement | null; if (!b) { out.push(`${s} absent`); continue; }
        b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
        for (const [px, py] of [[r.left + 4, cy], [r.right - 4, cy], [cx, r.top + 3], [cx, r.bottom - 3], [cx, cy]]) {
          const e = document.elementFromPoint(px, py);
          if (!e || !(e === b || b.contains(e))) { out.push(`${s} couvert en ${Math.round(px)},${Math.round(py)} par ${e ? (e.closest('.notif') ? 'une notification' : e.tagName) : 'rien'}`); break; }
        }
      }
      return out;
    }, sels);
    const k = `#drawer [data-key="${g.gateId}:gate`;
    try {
      // « À traiter », boîte de correction ouverte
      await page.click('#inbox-btn');
      const card = page.locator(`#drawer .ibx-card:has([data-key="${g.gateId}:gate"])`); await card.waitFor();
      await card.locator('textarea').fill('Le bouton déborde.');
      for (const [w, h] of [[900, 800], [1024, 768], [1240, 800], [1440, 900], [700, 800]]) {
        await page.setViewportSize({ width: w, height: h }); await sleep(250);
        assert.deepEqual(await check([`${k}:fix"]`, `${k}:cancel"]`, `${k}:ok"]`, `${k}:img"]`]), [], `« À traiter » à ${w}×${h}`);
      }
      // la relecture (tiroir large)
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'gate', id }), g.gateId); await page.waitForSelector('#drawer .dw-decide');
      for (const [w, h] of [[1440, 900], [1240, 800], [1100, 800], [900, 800], [1024, 768]]) {
        await page.setViewportSize({ width: w, height: h }); await sleep(250);
        assert.deepEqual(await check([`${k}:ok"]`, `${k}:fix"]`, `${k}:img"]`]), [], `relecture à ${w}×${h}`);
      }
      // un vrai clic de souris sur « Valider » (1024 × 768): la relecture est décidée
      const ok = (await page.locator(`${k}:ok"]`).boundingBox())!;
      await page.mouse.click(ok.x + ok.width / 2, ok.y + ok.height / 2);
      await waitFor(async () => !(await call('GET', '/api/inbox')).some((i: any) => i.gateId === g.gateId), 8000, 'la relecture est validée');
      // tiroir fermé: le tiroir retrouve sa taille, la pile sa place
      await noDrawer(); await sleep(200);
      assert.deepEqual(await page.evaluate(() => [document.body.classList.contains('notifs-under'), document.documentElement.style.getPropertyValue('--notifs-h'), document.documentElement.style.getPropertyValue('--notifs-w')]), [false, '', '']);
    } finally {
      // l'écran des tests suivants, même si celui-ci a échoué en route
      await page.evaluate(() => document.querySelector('#notifs [data-key="test:q"]')?.remove());
      await page.setViewportSize({ width: 1440, height: 900 }); await noDrawer();
    }
  });

  it('notifications: une carte « à traiter » reste quand d\'autres arrivent (au-delà de 5, les passagères partent d\'abord)', async () => {
    if (!page.url().startsWith(base)) await home();                  // lancé seul (--test-name-pattern)
    const r = await page.evaluate(async () => {
      const path = '/notify.js'; const m = await import(path); m.clearNotifs();
      const keys = () => [...document.querySelectorAll('#notifs .notif')].map((n) => (n as HTMLElement).dataset.key);
      // une question, puis six fins de session (cartes qui s'effacent seules)
      m.notify({ key: 't:q', level: 'attn', title: 'Le dev te pose une question · TEST-1', text: 'Quel fond pour la page ?' });
      for (let i = 1; i <= 6; i++) m.notify({ key: `t:d${i}`, level: 'ok', title: `Le testeur a terminé · TEST-${i}` });
      const mixed = keys(); m.clearNotifs();
      // que des cartes « à traiter »: la plus ancienne part (5 au plus)
      for (let i = 1; i <= 6; i++) m.notify({ key: `t:g${i}`, level: 'attn', title: `TEST-${i} attend ta relecture` });
      const attn = keys(); m.clearNotifs();
      return { mixed, attn };
    });
    assert.deepEqual(r.mixed, ['t:q', 't:d3', 't:d4', 't:d5', 't:d6'], 'la question reste; les fins les plus anciennes partent');
    assert.deepEqual(r.attn, ['t:g2', 't:g3', 't:g4', 't:g5', 't:g6'], 'cinq au plus');
  });

  it('« À traiter »: une question dit depuis quand elle attend, pas depuis quand l\'agent travaille', async () => {
    await noDrawer();
    const x = await launch('demo/asklate.yml', 'Question tardive');
    const q = await waitFor(async () => (await call('GET', '/api/inbox')).find((i: any) => i.type === 'question' && i.pipelineRunId === x.pr) ?? null, 30_000, 'la question');
    await page.evaluate(() => (window as any).__hub.hooks.refresh());
    await page.click('#inbox-btn');
    const ago = page.locator(`#drawer .ibx-card[data-kind=question]:has([data-key="${q.runId}:q"]) .ibx-ago`);
    const shown = await waitFor(async () => { const s = (await ago.textContent({ timeout: 500 }).catch(() => '')) ?? ''; return /^depuis \d+ s$/.test(s) ? s : null; }, 8000, 'depuis quand elle attend');
    const run = (await call('GET', '/api/state')).runs.find((r: any) => r.id === q.runId);
    const age = (Date.now() - Number(run.createdAt)) / 1000;
    // l'agent a travaillé 6 s avant de demander: la question attend depuis 6 s de moins que l'âge de sa session
    assert.ok(Number(/\d+/.exec(shown)![0]) <= age - 4, `« ${shown} » alors que la session tourne depuis ${Math.round(age)} s`);
  });

  it('image retirée pendant qu\'elle part: l\'envoi part aussitôt sans elle; elle n\'est ni annoncée ni signalée', async () => {
    // la réponse à la question: Entrée attend la capture (« Envoi des images… »), la capture est retirée
    const card = page.locator('#drawer .ibx-card[data-kind=question]'); await card.waitFor();
    const inp = card.locator('.act-q .row input'); const go = card.locator('[data-key$=":q:send"]');
    await inp.fill('clair'); uploadDelay = 5000; posts.length = 0; await toasts();
    await page.evaluate(({ b64 }) => {
      const dt = new DataTransfer(); dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'retiree.png', { type: 'image/png' }));
      const el = document.querySelector('#drawer .ibx-card[data-kind=question] .act-q .row input') as HTMLElement; el.focus();
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, { b64: PNG_B64 });
    await inp.press('Enter');
    await waitFor(async () => (await go.textContent()) === 'Envoi des images…', 3000, '« Envoyer » attend la capture');
    const t0 = Date.now(); await card.locator('.ip-x').click();
    await waitFor(() => sent(/^\/api\/runs\/[^/]+\/answer$/).length > 0, 4000, 'la réponse part sans attendre l\'image retirée');
    const ans = sent(/^\/api\/runs\/[^/]+\/answer$/);
    assert.ok(ans[0]!.at - t0 < 2500, `partie ${ans[0]!.at - t0} ms après le retrait (l'image mettait 5 s)`);
    assert.equal(ans[0]!.body.text, 'clair'); assert.equal((ans[0]!.body.images ?? []).length, 0, 'sans l\'image retirée');
    // un sélecteur d'images seul (le même composant), qui reste affiché: rien n'est annoncé après le retrait
    const r = await page.evaluate(async ({ b64 }) => {
      const path = '/core.js'; const core = await import(path); const pk = core.imagePicker({ key: 'test:retiree' }); document.body.append(pk.el);
      pk.add([new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'partie.png', { type: 'image/png' })]);
      const t0 = performance.now(); const waited = pk.settled().then(() => performance.now() - t0);
      await new Promise((res) => setTimeout(res, 300));
      (pk.el.querySelector('.ip-x') as HTMLElement).click();
      const ms = await waited;
      await new Promise((res) => setTimeout(res, 5500));      // l'envoi retardé de l'image serait fini
      const say = pk.el.querySelector('.sr-only')!.textContent; const left = pk.items().length + (pk.busy() ? 1 : 0);
      pk.el.remove(); delete (window as any).__hub.pics['test:retiree'];
      return { ms: Math.round(ms), say, left };
    }, { b64: PNG_B64 });
    assert.ok(r.ms < 1000, `l'attente s'arrête au retrait (${r.ms} ms)`);
    assert.deepEqual([r.say, r.left], ['Image retirée : partie.png', 0], 'jamais « Image prête » pour une image retirée');
    assert.deepEqual((await toasts()).filter((m) => /n'est pas partie|refusée|Erreur/.test(m)), [], 'aucune erreur pour une image retirée');
    uploadDelay = 0;
  });

  it('images refusées: « 5,1 Mo » au-delà de 5 Mo; refusée par le hub, elle ne propose pas de réessayer; hub injoignable, si', async () => {
    await noDrawer(); await toasts(); posts.length = 0;
    const r = await page.evaluate(async () => {
      const paths = ['/core.js', '/blocks.js']; const core = await import(paths[0]!); const blocks = await import(paths[1]!);
      const pk = core.imagePicker({ key: 'test:refus' }); document.body.append(pk.el);
      // juste au-dessus de la limite: refusée avant d'être envoyée, avec sa taille arrondie au-dessus
      pk.add([new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'lourde.png', { type: 'image/png' })]);
      // un faux PNG: le hub le refuse (415), pour de bon
      pk.add([new File(['pas une image'], 'faux.png', { type: 'image/png' })]);
      await pk.settled();
      const th = pk.el.querySelector('.ip-th.err .ip-view') as HTMLElement;
      const title = th.title; th.click(); await new Promise((res) => setTimeout(res, 300));
      const btn = document.createElement('button'); const ready = await blocks.imagesReady(pk, btn);
      const out = { title, ready, refused: pk.refused(), busy: pk.busy() };
      pk.clear(); pk.el.remove(); delete (window as any).__hub.pics['test:refus'];
      return out;
    });
    const said = await toasts();
    assert.ok(said.includes('« lourde.png » pèse 5,1 Mo : 5 Mo au plus par image.'), `la taille arrondie au-dessus (${said.join(' | ')})`);
    assert.equal(r.title, '« faux.png » est refusée : seules les images PNG, JPEG, GIF et WEBP passent. Retire-la (×).');
    assert.doesNotMatch(r.title, /réessayer/);
    assert.equal(said.filter((m) => m === r.title).length, 1, 'un clic sur la vignette redit le refus');
    assert.ok(said.includes('Une image est refusée : retire-la (×) avant d\'envoyer.'), 'l\'envoi dit de la retirer');
    assert.deepEqual([r.ready, r.refused, r.busy], [false, 1, false]);
    assert.equal(sent(/^\/api\/uploads$/).length, 1, 'un seul envoi (le faux PNG), jamais réessayé, et rien pour l\'image trop lourde');
    // hub injoignable: réessayer peut marcher, la vignette le propose
    uploadFail = true;
    const t2 = await page.evaluate(async ({ b64 }) => {
      const path = '/core.js'; const core = await import(path); const pk = core.imagePicker({ key: 'test:panne' }); document.body.append(pk.el);
      pk.add([new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'panne.png', { type: 'image/png' })]); await pk.settled();
      const title = (pk.el.querySelector('.ip-th.err .ip-view') as HTMLElement).title; const refused = pk.refused();
      pk.clear(); pk.el.remove(); delete (window as any).__hub.pics['test:panne'];
      return { title, refused };
    }, { b64: PNG_B64 });
    uploadFail = false;
    assert.deepEqual(t2, { title: '« panne.png » n\'est pas partie : le hub ne répond pas. Clique pour réessayer.', refused: 0 });
  });

  it('aucune erreur de page ni violation de CSP', () => { assert.deepEqual(errors, []); });
});
