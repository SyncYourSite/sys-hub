// Tâches, côté interface (Playwright + Chrome): cartes du tableau (couverture, repères), panneau d'une tâche (deux volets,
// phrase d'état, menus, pièces jointes), activité (commentaires avec images, envoi à l'agent, correction de relecture),
// et glisser les cartes à la souris et au doigt, avec les règles du workflow.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Locator, type Page, type Route } from 'playwright-core';
import { makeHub, openTab, waitFor, sleep, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { writePipeline, listRoles } from '../src/brains.ts';
import { parsePipelineText } from '../src/pipeline.ts';
import { validateProjectConf, writeProjectConf } from '../src/projectconf.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];

// un dev, puis ta relecture; une correction le relance (3 s de travail à chaque passage)
const RELIRE = [
  'name: relire', 'repo: demo', 'steps:',
  '  - { id: task, type: input }',
  '  - id: build', '    type: agent', '    role: build', '    node_cap: build', '    tools: [Edit]', '    prompt: |',
  '      STUB sleep 3', '      STUB say La page est prête : le formulaire envoie bien.',
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: build, label: "Fais la tâche.", handoff: { task: true } }',
  '  - { id: e2, from: build, to: review }',
  '  - { id: e3, from: review, to: build, when: fix, label: "Correction demandée : {{human.comment}}", max: 3, then: stuck }', '',
].join('\n');
// le dev pose une question et attend ta réponse
const QUESTION = RELIRE.replace('name: relire', 'name: question').replace('      STUB sleep 3\n      STUB say La page est prête : le formulaire envoie bien.', '      STUB ask Quelle couleur pour le bouton ?|bleu|vert');
// le dev travaille longtemps (le workflow tourne pendant le test)
const LENT = RELIRE.replace('name: relire', 'name: lent').replace('      STUB sleep 3\n      STUB say La page est prête : le formulaire envoie bien.', '      STUB say Je travaille.\n      STUB sleep 120');
// une validation au milieu: le plan du manager, que tu valides, PUIS le dev travaille, puis ta relecture finale
const MIDGATE = [
  'name: midgate', 'repo: demo', 'steps:',
  '  - { id: task, type: input }',
  '  - id: plan', '    type: agent', '    role: manager', '    node_cap: build', '    tools: [Edit]', '    prompt: |', '      STUB say Plan prêt.',
  '  - { id: approve, type: gate }',
  '  - id: build', '    type: agent', '    role: build', '    node_cap: build', '    tools: [Edit]', '    prompt: |', '      STUB say Fait.',
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: plan, label: "Planifie.", handoff: { task: true } }',
  '  - { id: e2, from: plan, to: approve }',
  '  - { id: e3, from: approve, to: build, label: "Fais-le." }',
  '  - { id: e4, from: build, to: review }', '',
].join('\n');
// une petite équipe: le faux manager découpe en deux parties, deux devs y travaillent en même temps; la partie a est vite
// faite, la b dure (le panneau montre l'une finie, l'autre au travail). Le découpage tient sur une ligne de directive: ses
// retours à la ligne y sont écrits \u000a (le faux claude change « \n »)
const part = (id: string, secs: number) => ({ id, title: `Partie ${id}`, details: `STUB sleep ${secs}\nSTUB write part-${id}.txt ${id}\nSTUB commit Partie ${id}\nSTUB say Partie ${id} faite.` });
const EQUIPE = [
  'name: equipe', 'repo: demo', 'steps:',
  '  - { id: task, type: input }',
  '  - id: manager', '    type: agent', '    role: manager', '    node_cap: build', '    tools: [Read, Write]', '    prompt: |',
  `      STUB write .hub/tasks.json ${JSON.stringify({ tasks: [part('a', 1), part('b', 60)] }).replace(/\\n/g, '\\u000a')}`,
  '  - { id: devs, type: team, role: build, node_cap: build, agents: 2, tools: [Edit, Write, "Bash(git *)"] }',
  '  - { id: review, type: gate }',
  'edges:',
  '  - { id: e1, from: task, to: manager, label: "Découpe la demande.", handoff: { task: true } }',
  '  - { id: e2, from: manager, to: devs, label: "Fais ta partie." }',
  '  - { id: e3, from: devs, to: review, when: pass }', '',
].join('\n');

// ---- une vraie image PNG (couleurs unies et bandes), sans dépendance ----
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (b: Buffer) => { let c = -1; for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ -1) >>> 0; };
function png(w: number, hgt: number, px: (x: number, y: number) => [number, number, number]): Buffer {
  const row = w * 3 + 1; const raw = Buffer.alloc(row * hgt);
  for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) { const [r, g, b] = px(x, y); raw.set([r, g, b], y * row + 1 + x * 3); }
  const chunk = (type: string, data: Buffer) => {
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(hgt, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const shotPng = (hue: [number, number, number]) => png(320, 200, (x, y) => (y < 28 ? [30, 30, 36] : (x > 20 && x < 140 && y > 50 && y < 170) ? hue : [236, 238, 242]));

describe('tâches: tableau, panneau, activité, glisser (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const upload = async (name: string, buf: Buffer): Promise<string> => {
    const r = await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent(name) }, body: new Uint8Array(buf) });
    const j = await r.json(); assert.ok(r.ok, JSON.stringify(j)); return j.id;
  };
  const task = (id: string) => call('GET', `/api/tasks/${id}`);
  const create = (title: string, o: Record<string, unknown> = {}) => call('POST', '/api/tasks', { project: 'demo', title, ...o });
  const activity = (id: string) => call('GET', `/api/tasks/${id}/activity`);
  const until = (id: string, ok: (x: any) => boolean, what: string, ms = 10_000) => waitFor(async () => { const x = await task(id); return ok(x) ? x : null; }, ms, what);
  const openTask = async (id: string) => {
    await page.evaluate((x) => (window as any).__hub.hooks.openDrawer({ type: 'task', id: x }), id);
    await page.waitForSelector(`#drawer:not(.hidden) .td[data-tp="${id}"] .tp-title`);
  };
  const closeDrawer = async () => { await page.click('#drawer-x'); await page.waitForSelector('#drawer.hidden', { state: 'attached' }); };
  /** Un test précédent a pu laisser le tiroir ou une fenêtre ouverts: ils couvriraient le tableau. */
  const clear = async () => {
    if (await page.locator('#modal:not(.hidden)').count()) await page.keyboard.press('Escape');
    if (await page.locator('#drawer:not(.hidden)').count()) await closeDrawer();
  };
  // le tableau se redessine souvent (rafraîchissement, événements): un élément mesuré au mauvais moment est déjà remplacé
  const box = (l: Locator) => waitFor(() => l.boundingBox().catch(() => null), 5000, 'élément visible');
  /** Glisser à la souris: appui sur la carte, quelques pixels (le geste commence), puis jusqu'au point visé, relâcher. */
  async function drag(src: Locator, tx: number, ty: number, o: { hold?: () => Promise<void> } = {}) {
    const a = await box(src); const sx = a.x + a.width / 2; const sy = a.y + Math.min(a.height / 2, 24);
    await page.mouse.move(sx, sy); await page.mouse.down();
    await page.mouse.move(sx + 6, sy + 6, { steps: 2 });
    await page.mouse.move(tx, ty, { steps: 12 });
    if (o.hold) await o.hold();
    await page.mouse.up();
  }
  /** Le bas d'une liste (sous ses cartes): y déposer met la carte au bout de la colonne. */
  const bottomOf = async (sel: string): Promise<[number, number]> => { const b = await box(page.locator(sel).first()); return [b.x + b.width / 2, b.y + b.height - 10]; };
  const centerOf = async (sel: string): Promise<[number, number]> => { const b = await box(page.locator(sel).first()); return [b.x + b.width / 2, b.y + b.height / 2]; };
  // l'ombre de la carte glissée est bien à l'écran, sous le pointeur (pas seulement présente dans la page)
  const ghostUnder = async (x: number, y: number) => {
    const g = await page.locator('.tk-ghost').boundingBox();
    return !!g && x >= g.x && x <= g.x + g.width && y >= g.y && y <= g.y + g.height;
  };
  const toast = () => page.locator('#toast').textContent();

  let A = ''; let aKey = '';            // la tâche suivie dans les premiers tests

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 4 }, { id: 'qa-hub', caps: ['qa'], max_parallel: 2 }] });
    for (const [f, y] of [['relire', RELIRE], ['question', QUESTION], ['lent', LENT], ['midgate', MIDGATE], ['equipe', EQUIPE]] as const) {
      assert.deepEqual(parsePipelineText(y).errors, [], f);
      writePipeline(t.sb.brains, `demo/${f}.yml`, y);
    }
    // le workflow proposé pour lancer les tâches du projet: « relire » (court)
    const v = validateProjectConf({ workflow: 'demo/relire.yml' }, 'demo', { nodes: t.hub.nodes(), roles: listRoles(t.sb.brains), mcp: new Set(), pipelines: t.hub.pipelinesOf('demo') });
    assert.deepEqual(v.errors, []); writeProjectConf(t.sb.brains, v.conf!); t.hub.forgetConf('demo');
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('carte du tableau: couverture (première image jointe), titre sur 2 lignes au plus, repères (description, pièces jointes, commentaires, priorité)', async () => {
    const x = await create('Maquette de la page d\'accueil avec un très long titre qui ne tient pas sur deux lignes dans une carte du tableau des tâches',
      { description: 'Refaire la page d\'accueil :\n- un bandeau\n- trois cartes\n\nVoir `index.html` et https://example.com/maquette', priority: 'high' });
    A = x.id; aKey = x.key;
    const up = await upload('accueil.png', shotPng([59, 130, 246]));
    const withAtt = await call('POST', `/api/tasks/${A}/attachments`, { images: [up] });
    assert.equal(withAtt.attachments.length, 1); assert.match(withAtt.cover, /\/api\/uploads\//);
    await call('POST', `/api/tasks/${A}/comments`, { text: 'Vu, je regarde.', images: [], send: false });
    await page.goto(base);
    await openTab(page, 'tasks');
    const card = page.locator(`.kb-col[data-status=todo] .tk[data-task="${A}"]`);
    await card.waitFor();
    assert.ok((await card.getAttribute('class'))!.split(' ').includes('has-cover'));
    const img = card.locator('.tk-cover img');
    assert.equal(await img.getAttribute('loading'), 'lazy');
    await waitFor(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0), 8000, 'couverture chargée');
    const cov = await box(card.locator('.tk-cover')); const c = await box(card);
    assert.ok(cov.height >= 110 && cov.height <= 150, `hauteur de couverture ${cov.height}`);
    assert.ok(Math.abs(cov.y - c.y) <= 2, 'la couverture touche le haut de la carte');
    assert.equal(await img.evaluate((i) => getComputedStyle(i).objectFit), 'cover');
    // titre: deux lignes au plus
    const lines = await card.locator('.tk-title').evaluate((e) => e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight));
    assert.ok(lines <= 2.1, `titre sur ${lines.toFixed(2)} lignes`);
    // repères: description, 1 pièce jointe, 1 commentaire, priorité haute
    const meta = card.locator('.tk-meta');
    assert.equal(await meta.locator('[title="Cette tâche a une description"]').count(), 1);
    assert.match((await meta.locator('[title="1 pièce jointe"]').textContent()) ?? '', /^1/);
    assert.match((await meta.locator('[title="1 commentaire"]').textContent()) ?? '', /^1/);
    assert.equal((await meta.locator('.tk-flag.p-high').textContent())?.trim(), 'Haute');
    // le petit tableau du cockpit reste compact: pas de couverture
    await openTab(page, 'cockpit');
    await page.locator(`#ck-board .tk[data-task="${A}"]`).waitFor();
    assert.equal(await page.locator(`#ck-board .tk[data-task="${A}"] .tk-cover`).count(), 0);
    assert.equal(await page.locator(`#ck-board .tk[data-task="${A}"] .tk-flag.p-high`).count(), 1, 'le drapeau de priorité reste');
  });

  it('panneau: deux volets quand il est large (activité à droite, champ en bas), l\'un sous l\'autre quand il est étroit', async () => {
    await openTask(A);
    const main = page.locator('#drawer .td-main'); const side = page.locator('#drawer .td-side');
    let m = await box(main); let s = await box(side); const d = await box(page.locator('#drawer'));
    assert.ok(s.x >= m.x + m.width - 2, 'l\'activité est à droite du détail');
    assert.ok(Math.abs(s.y - m.y) <= 2, 'les deux volets commencent en haut');
    assert.ok(Math.abs((s.y + s.height) - (d.y + d.height)) <= 3, 'l\'activité va jusqu\'en bas du tiroir');
    const cmp = await box(page.locator('#drawer .ta-cmp'));
    assert.ok(Math.abs((cmp.y + cmp.height) - (s.y + s.height)) <= 2, 'le champ du commentaire est en bas de l\'activité');
    // en-tête: clé, titre modifiable, statut et priorité, phrase d'état
    assert.equal((await page.locator('#drawer .td-key').textContent())?.trim(), aKey);
    assert.match((await page.locator('#drawer [data-key="tp-status"]').textContent()) ?? '', /À faire/);
    assert.match((await page.locator('#drawer [data-key="tp-prio"]').textContent()) ?? '', /Haute/);
    assert.match((await page.locator('#drawer .td-state').textContent()) ?? '', /Pas encore confiée aux agents.*workflow relire.*Claude/s);
    assert.equal(await page.locator('#drawer .td-state [data-key="tp-launch"]').count(), 1, 'le bouton « Lancer »');
    // la description est mise en forme (liste, code, lien), jamais du HTML brut
    const view = page.locator('#drawer .td-desc-view');
    assert.equal(await view.locator('li').count(), 2);
    assert.equal(await view.locator('code').textContent(), 'index.html');
    assert.equal(await view.locator('a').getAttribute('href'), 'https://example.com/maquette');
    // étroit: le détail puis l'activité dessous
    await page.setViewportSize({ width: 900, height: 900 });
    await waitFor(async () => { const a = await main.boundingBox(); const b = await side.boundingBox(); return a && b && b.y >= a.y + a.height - 2; }, 5000, 'volets empilés');
    m = await box(main); s = await box(side);
    assert.ok(Math.abs(s.x - m.x) <= 2 && Math.abs(s.width - m.width) <= 2, 'même largeur, l\'un sous l\'autre');
    await page.setViewportSize({ width: 1500, height: 900 });
    await waitFor(async () => { const a = await main.boundingBox(); const b = await side.boundingBox(); return a && b && b.x >= a.x + a.width - 2; }, 5000, 'volets côte à côte');
  });

  it('description: un clic pour l\'écrire, enregistrée en quittant; titre modifiable sur place', async () => {
    await page.click('#drawer [data-key="tp-desc-edit"]');
    const ta = page.locator('#drawer .tp-desc');
    await ta.waitFor();
    assert.ok(await ta.evaluate((e) => e === document.activeElement), 'le champ a le focus');
    await ta.fill('Refaire la page d\'accueil :\n1. un bandeau\n2. trois cartes');
    await page.keyboard.press('Control+Enter');
    await until(A, (x) => /1\. un bandeau/.test(x.description), 'description enregistrée');
    await page.locator('#drawer .td-desc-view ol li').nth(1).waitFor();
    const title = page.locator('#drawer .tp-title');
    await title.fill('Maquette de la page d\'accueil');
    await title.press('Enter');
    await until(A, (x) => x.title === 'Maquette de la page d\'accueil', 'titre enregistré');
    await waitFor(async () => (await page.locator('#drawer h2 .wt').textContent()) === `${aKey} · Maquette de la page d'accueil`, 5000, 'titre du tiroir');
  });

  it('menu du statut: un bouton et une liste (souris et clavier), Échap ferme le menu et pas le tiroir; l\'activité montre le changement', async () => {
    const pill = page.locator('#drawer [data-key="tp-status"]');
    await pill.click();
    const menu = page.locator('.tm[role=menu]');
    await menu.waitFor();
    assert.equal(await menu.locator('[role=menuitemradio]').count(), 5);
    assert.equal(await menu.locator('[role=menuitemradio][aria-checked=true]').textContent(), 'À faire');
    assert.equal(await pill.getAttribute('aria-expanded'), 'true');
    await menu.locator('[role=menuitemradio]', { hasText: 'En test' }).click();
    await until(A, (x) => x.status === 'test', 'statut « En test »');
    await waitFor(async () => /En test/.test((await page.locator('#drawer [data-key="tp-status"]').textContent()) ?? ''), 5000, 'pastille « En test »');
    // clavier: flèche bas ouvre sur le statut actuel, flèche haut, Entrée
    await page.locator('#drawer [data-key="tp-status"]').focus();
    await page.keyboard.press('ArrowDown');
    await menu.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'En test');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await until(A, (x) => x.status === 'doing', 'statut « En cours » au clavier');
    assert.equal(await page.locator('.tk-choice').count(), 0, 'pas de lancement proposé depuis le menu');
    // Échap: le menu se ferme, le tiroir reste, le focus revient sur la pastille
    await page.locator('#drawer [data-key="tp-status"]').click();
    await menu.waitFor();
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.ok(await page.locator('#drawer:not(.hidden)').count(), 'le tiroir reste ouvert');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-key')), 'tp-status');
    // l'historique: « Statut : À faire → En test · toi »
    const ev = page.locator('#drawer .ta-e', { hasText: 'Statut : À faire → En test' });
    await ev.waitFor({ timeout: 15_000 });
    assert.match((await ev.textContent()) ?? '', /· toi/);
    // une pull request ouverte (livraison du workflow): son adresse, en lien, dans l'activité
    t.hub.tasks.notePrs(A, [{ repo: 'demo', url: 'https://github.com/octo-stub/demo/pull/7' }, { repo: 'demo-front', skipped: true }], 'workflow');
    const prEv = page.locator('#drawer .ta-e', { hasText: 'Pull request : demo' });
    await prEv.waitFor({ timeout: 15_000 });
    assert.equal(await prEv.locator('a[href="https://github.com/octo-stub/demo/pull/7"]').count(), 1, 'un lien vers la pull request');
    assert.match((await prEv.textContent()) ?? '', /demo-front : rien de changé · workflow/);
    // la priorité: le même genre de menu
    await page.locator('#drawer [data-key="tp-prio"]').click();
    await menu.locator('[role=menuitemradio]', { hasText: 'Urgente' }).click();
    await until(A, (x) => x.priority === 'urgent', 'priorité urgente');
  });

  it('pièces jointes: parcourir, coller une capture, vignettes (nom, taille), visionneuse, retrait avec confirmation', async () => {
    const sec = page.locator('#drawer [data-sec="att"]');
    assert.match((await sec.locator('.td-drop').textContent()) ?? '', /Dépose des images ici ou parcourir/);
    await sec.locator('input[type=file]').setInputFiles({ name: 'formulaire.png', mimeType: 'image/png', buffer: shotPng([16, 185, 129]) });
    await sec.locator('.td-att:not(.up)', { hasText: 'formulaire.png' }).waitFor({ timeout: 10_000 });
    assert.match((await sec.locator('.td-att', { hasText: 'formulaire.png' }).locator('.td-att-s').textContent()) ?? '', /Ko$/);
    assert.equal((await task(A)).attachments.length, 2);
    // coller une capture pendant que le panneau a le focus (comme Cmd+V: l'événement part de ce qui a le focus)
    const paste = async (sel: string, name: string, hue: [number, number, number]) => {
      await page.locator(sel).focus();
      await page.evaluate(([b64, n]) => {
        const bin = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
        const dt = new DataTransfer(); dt.items.add(new File([bin], n, { type: 'image/png' }));
        (document.activeElement || document.body).dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, [shotPng(hue).toString('base64'), name] as const);
    };
    await paste('#drawer .td-main', 'collee.png', [244, 114, 182]);
    await sec.locator('.td-att:not(.up)', { hasText: 'collee.png' }).waitFor({ timeout: 10_000 });
    assert.equal((await task(A)).attachments.length, 3);
    // le tiroir s'ouvre le focus sur son titre: coller tout de suite marche aussi
    await paste('#drawer-title', 'titre.png', [250, 204, 21]);
    await sec.locator('.td-att:not(.up)', { hasText: 'titre.png' }).waitFor({ timeout: 10_000 });
    assert.equal((await task(A)).attachments.length, 4);
    // la visionneuse: Échap la ferme, pas le tiroir
    await sec.locator('.td-att-view').first().click();
    await page.locator('.lightbox').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.lightbox').waitFor({ state: 'detached' });
    assert.ok(await page.locator('#drawer:not(.hidden)').count(), 'le tiroir reste ouvert');
    // retirer: confirmation, puis la vignette disparaît
    const tile = sec.locator('.td-att', { hasText: 'formulaire.png' });
    await tile.hover();
    await tile.locator('.td-att-x').click();
    await page.click('#confirm-ok');
    await tile.waitFor({ state: 'detached' });
    const after = await task(A);
    assert.deepEqual(after.attachments.map((a: any) => a.name), ['accueil.png', 'collee.png', 'titre.png']);
    assert.match(after.cover, new RegExp(after.attachments[0].id));
  });

  it('activité: un commentaire avec une image (texte, vignette, auteur « toi »), Ctrl+Entrée, suppression par son menu', async () => {
    const cmp = page.locator('#drawer .ta-cmp');
    await cmp.locator('.ta-in').fill('Voici la capture du bug sur mobile.');
    await cmp.locator('input[type=file]').setInputFiles({ name: 'bug.png', mimeType: 'image/png', buffer: shotPng([239, 68, 68]) });
    await cmp.locator('.ip-th.ok').waitFor({ timeout: 10_000 });
    await cmp.locator('button', { hasText: 'Commenter' }).click();
    const c = page.locator('#drawer article.ta-c', { hasText: 'Voici la capture du bug sur mobile.' });
    await c.waitFor({ timeout: 10_000 });
    assert.equal(await c.locator('.thumbs img').count(), 1, 'la vignette de l\'image');
    assert.match((await c.locator('.ta-meta').textContent()) ?? '', /toi/);
    assert.equal(await cmp.locator('.ta-in').inputValue(), '', 'le champ est vidé');
    assert.equal(await cmp.locator('.ip-th').count(), 0, 'les images en attente aussi');
    const act = await activity(A);
    const mine = act.items.find((x: any) => x.kind === 'comment' && /capture du bug/.test(x.text));
    assert.equal(mine.images.length, 1); assert.equal(mine.sent, null);
    // Ctrl+Entrée publie aussi
    await cmp.locator('.ta-in').fill('Deuxième remarque.');
    await cmp.locator('.ta-in').press('Control+Enter');
    const c2 = page.locator('#drawer article.ta-c', { hasText: 'Deuxième remarque.' });
    await c2.waitFor({ timeout: 10_000 });
    // supprimer: le menu « ⋯ » du commentaire, puis confirmer
    await c2.hover();
    await c2.locator('.ta-more').click();
    await page.locator('.tm [role=menuitem]', { hasText: 'Supprimer le commentaire' }).click();
    await page.click('#confirm-ok');
    await c2.waitFor({ state: 'detached' });
    assert.equal((await activity(A)).items.filter((x: any) => x.kind === 'comment').length, 2);
    // la carte compte les commentaires
    await waitFor(async () => (await task(A)).commentCount === 2, 5000, 'deux commentaires');
  });

  it('« Envoyer à l\'agent »: grisé avec sa raison quand personne ne travaille; répond à la question de l\'agent sinon', async () => {
    const send = page.locator(`#drawer [data-key="td:c:${A}:send"]`);
    assert.equal(await send.getAttribute('aria-disabled'), 'true');
    assert.match((await send.getAttribute('title')) ?? '', /lance-la avec un workflow/);
    await send.click({ force: true });                                   // aria-disabled: il reste cliquable et dit pourquoi
    await waitFor(async () => /lance-la avec un workflow/.test((await toast()) ?? ''), 3000, 'la raison au clic');
    await closeDrawer();
    // une tâche dont l'agent pose une question
    const q = await create('Couleur du bouton d\'envoi');
    await call('POST', `/api/tasks/${q.id}/launch`, { pipeline: 'demo/question.yml' });
    const qt = await until(q.id, (x) => !!x.pipelineRunId, 'workflow lancé');
    await waitFor(() => t.hub.db.get(`SELECT id FROM runs WHERE pipeline_run_id=? AND state='waiting_human' AND waiting_for='question'`, qt.pipelineRunId), 20_000, 'question de l\'agent');
    await openTask(q.id);
    await waitFor(async () => /te pose une question/.test((await page.locator('#drawer .td-state').textContent()) ?? ''), 10_000, 'phrase « te pose une question »');
    const qs = page.locator(`#drawer [data-key="td:c:${q.id}:send"]`);
    await waitFor(async () => (await qs.getAttribute('aria-disabled')) === null, 10_000, '« Envoyer » actif');
    assert.match((await qs.textContent()) ?? '', /^Répondre au dev/);
    await page.locator('#drawer .ta-in').fill('vert');
    await qs.click();
    const sent = page.locator('#drawer article.ta-c', { hasText: 'vert' }).locator('.ta-sent');
    await sent.waitFor({ timeout: 10_000 });
    assert.match((await sent.textContent()) ?? '', /réponse au dev/);
    const c = (await activity(q.id)).items.find((x: any) => x.kind === 'comment');
    assert.equal(c.sent.mode, 'answer');
    // l'agent reprend avec la réponse, puis le workflow arrive à la relecture
    await until(q.id, (x) => x.status === 'review', 'relecture après la réponse', 20_000);
    await closeDrawer();
  });

  it('à relire: la phrase « À toi de relire » et « Relire »; « Demander une correction » remet la tâche En cours', async () => {
    const r = await create('Formulaire de contact');
    await call('POST', `/api/tasks/${r.id}/launch`, { pipeline: 'demo/relire.yml' });
    await until(r.id, (x) => x.status === 'review', 'tâche à relire', 20_000);
    await openTask(r.id);
    await waitFor(async () => /À toi de relire : l'équipe a fini/.test((await page.locator('#drawer .td-state').textContent()) ?? ''), 10_000, 'phrase « À toi de relire »');
    assert.match((await page.locator('#drawer .td-state [data-key="tp-gate"]').textContent()) ?? '', /Relire/);
    // les propriétés le disent aussi: c'est toi qui as la main; le workflow, et dessous son étape
    // (le dev a fini: il n'y est plus, même si la liste des sessions du navigateur a un rafraîchissement de retard)
    await waitFor(async () => /^AssignéToi\s*· à relire$/.test((await page.locator('#drawer .td-prop', { hasText: 'Assigné' }).textContent()) ?? ''), 5000, 'assignée à toi');
    await waitFor(async () => /^relireRelecture : attend ta décision$/.test((await page.locator('#drawer .td-prop', { hasText: 'Workflow' }).locator('.td-wf2').textContent()) ?? ''), 5000, 'workflow et son étape');
    // la réponse de l'agent est dans l'activité (le faux claude finit par « terminé (session) »), avec sa console
    const reply = page.locator('#drawer article.ta-a', { hasText: 'terminé' });
    await reply.waitFor({ timeout: 10_000 });
    assert.match((await reply.locator('.ta-meta').textContent()) ?? '', /Dev.*dev-hub/);
    assert.equal(await reply.locator('button', { hasText: 'voir la console' }).count(), 1);
    const fix = page.locator(`#drawer [data-key="td:c:${r.id}:fix"]`);
    await waitFor(() => fix.isVisible(), 10_000, '« Demander une correction » visible');
    assert.match((await fix.getAttribute('title')) ?? '', /part au dev comme correction/);
    await fix.click();
    await waitFor(async () => /Écris ce qu'il faut corriger/.test((await toast()) ?? ''), 3000, 'un texte est demandé');
    await page.locator('#drawer .ta-in').fill('Le bouton doit être vert.');
    await fix.click();
    await until(r.id, (x) => x.status === 'doing', 'tâche de nouveau « En cours »', 3000);
    await waitFor(async () => /En cours/.test((await page.locator('#drawer [data-key="tp-status"]').textContent()) ?? ''), 8000, 'pastille « En cours »');
    await page.locator('#drawer .ta-e', { hasText: 'Correction demandée : Le bouton doit être vert.' }).waitFor({ timeout: 10_000 });
    await waitFor(async () => !(await fix.isVisible()), 8000, 'plus de relecture en attente');
    await closeDrawer();
  });

  it('glisser (petit tableau du cockpit): vers « À vérifier », puis sur « Terminé » replié', async () => {
    const m = await create('Bandeau des cookies');
    await clear(); await openTab(page, 'cockpit');
    const card = page.locator(`#ck-board .mb-col[data-status=todo] .tk[data-task="${m.id}"]`);
    await card.waitFor();
    const [tx, ty] = await bottomOf('#ck-board .mb-col[data-status=test] .mb-list');
    await drag(card, tx, ty, { hold: async () => {
      assert.ok(await ghostUnder(tx, ty), 'l\'ombre de la carte est sous le pointeur');
      assert.equal(await page.locator('.tk-ghost.mini').count(), 1, 'et reste compacte');
    } });
    await until(m.id, (x) => x.status === 'test', 'statut « En test »');
    await page.locator(`#ck-board .mb-col[data-status=test] .tk[data-task="${m.id}"]`).waitFor();
    assert.equal(await page.locator('.tk-ghost').count(), 0, 'plus d\'ombre après le dépôt');
    await drag(page.locator(`#ck-board .tk[data-task="${m.id}"]`), ...(await centerOf('#ck-board button.mb-col.done')));
    await until(m.id, (x) => x.status === 'done', 'statut « Terminé »');
    assert.equal(await page.locator('#drawer:not(.hidden)').count(), 0, 'le dépôt n\'ouvre rien');
  });

  it('glisser sur « En cours » sans workflow: « Juste déplacer », « Annuler », ou « Lancer avec le workflow » (le faux claude démarre)', async () => {
    const choose = async (id: string, button: string) => {
      await page.locator(`#ck-board .mb-col[data-status=todo] .tk[data-task="${id}"]`).waitFor();
      await drag(page.locator(`#ck-board .tk[data-task="${id}"]`), ...(await bottomOf('#ck-board .mb-col[data-status=doing] .mb-list')));
      const dlg = page.locator('#modal .tk-choice');
      await dlg.waitFor();
      assert.match((await dlg.textContent()) ?? '', /Lancer avec le workflow relire/);
      assert.match((await dlg.textContent()) ?? '', /Claude/);
      // les vraies étapes de ce workflow (un dev, puis ta relecture), lues dans sa définition
      await dlg.locator('.tk-choice-steps li').first().waitFor();
      assert.deepEqual(await dlg.locator('.tk-choice-steps li').allTextContents(), ['Dev', 'Relecture']);
      await dlg.locator('button', { hasText: button }).click();
    };
    await clear(); await openTab(page, 'cockpit');
    const move = await create('Pied de page');
    await choose(move.id, 'Juste déplacer');
    const moved = await until(move.id, (x) => x.status === 'doing', 'déplacée en cours');
    assert.equal(moved.pipelineRunId, null, 'aucun workflow lancé');
    const keep = await create('Page mentions légales');
    await choose(keep.id, 'Annuler');
    await page.locator(`#ck-board .mb-col[data-status=todo] .tk[data-task="${keep.id}"]`).waitFor();
    assert.equal((await task(keep.id)).status, 'todo');
    const go = await create('Page tarifs');
    await choose(go.id, 'Lancer avec le workflow relire');
    const run = await until(go.id, (x) => !!x.pipelineRunId && x.status === 'doing', 'lancée avec son workflow');
    assert.equal(run.pipeline, 'demo/relire.yml');
    await waitFor(() => t.hub.db.get(`SELECT id FROM runs WHERE pipeline_run_id=? AND state IN ('starting','running','done')`, run.pipelineRunId), 15_000, 'le faux claude démarre');
  });

  it('glisser une tâche dont le workflow tourne: refusé vers « À vérifier » (la carte revient), arrêt confirmé vers « Terminé »', async () => {
    await clear(); await openTab(page, 'cockpit');
    const l = await create('Refonte du panier');
    await call('POST', `/api/tasks/${l.id}/launch`, { pipeline: 'demo/lent.yml' });
    const lt = await until(l.id, (x) => x.status === 'doing' && x.live?.pipelineState === 'running', 'workflow au travail', 15_000);
    const card = page.locator(`#ck-board .mb-col[data-status=doing] .tk[data-task="${l.id}"]`);
    await card.waitFor({ timeout: 10_000 });
    await drag(card, ...(await bottomOf('#ck-board .mb-col[data-status=test] .mb-list')));
    await waitFor(async () => /Le statut suit le workflow en cours/.test((await toast()) ?? ''), 3000, 'refus expliqué');
    await page.locator(`#ck-board .mb-col[data-status=doing] .tk[data-task="${l.id}"]`).waitFor();
    assert.equal((await task(l.id)).status, 'doing');
    // vers « Terminé »: on demande d'arrêter le workflow d'abord
    await drag(page.locator(`#ck-board .tk[data-task="${l.id}"]`), ...(await centerOf('#ck-board button.mb-col.done')));
    await page.locator('#modal', { hasText: 'Arrêter le workflow et terminer' }).waitFor();
    await page.click('#confirm-ok');
    await until(l.id, (x) => x.status === 'done', 'terminée');
    await waitFor(() => t.hub.engine.snapshot(lt.pipelineRunId)?.state === 'cancelled', 10_000, 'workflow arrêté');
  });

  it('glisser dans une colonne: la carte change de place; aucun redessin pendant le geste; « Terminé » replié reçoit une carte', async () => {
    const o1 = await create('Ordre 1'); const o2 = await create('Ordre 2'); const o3 = await create('Ordre 3');
    await clear(); await openTab(page, 'tasks');
    const col = '.kb-col[data-status=todo] .kb-list';
    const order = () => page.locator(`${col} .tk`).evaluateAll((cs) => cs.map((c) => c.getAttribute('data-task')));
    await waitFor(async () => { const o = await order(); return o.indexOf(o3.id) === 0 && o.indexOf(o1.id) === 2; }, 8000, 'les trois cartes, la plus récente en haut');
    // « Ordre 1 » au-dessus de « Ordre 3 »; pendant le geste, une tâche créée n'apparaît qu'après le dépôt
    const top = await box(page.locator(`${col} .tk[data-task="${o3.id}"]`));
    let late = '';
    await drag(page.locator(`${col} .tk[data-task="${o1.id}"]`), top.x + top.width / 2, top.y + 6, {
      hold: async () => {
        assert.equal(await page.locator('.tk-ghost').count(), 1, 'une ombre de la carte');
        assert.ok(await ghostUnder(top.x + top.width / 2, top.y + 6), 'l\'ombre suit le pointeur (visible, sous lui)');
        assert.equal(await page.locator(`${col} .tk-drop`).count(), 1, 'la ligne de dépôt');
        late = (await create('Arrivée pendant le geste')).id;
        await sleep(1500);
        assert.equal(await page.locator(`.tk[data-task="${late}"]`).count(), 0, 'pas de redessin pendant le geste');
      },
    });
    await waitFor(async () => { const o = await order(); return o.indexOf(o1.id) < o.indexOf(o3.id); }, 5000, 'nouvel ordre affiché');
    const [t1, t3] = await Promise.all([task(o1.id), task(o3.id)]);
    assert.ok(t1.position < t3.position, `positions ${t1.position} < ${t3.position}`);
    await page.locator(`.tk[data-task="${late}"]`).waitFor({ timeout: 5000 });
    // la colonne « Terminé » repliée reçoit aussi une carte
    // (une alerte « t'attend » flotte en bas à droite, par-dessus la colonne: le dépôt la traverse)
    await drag(page.locator(`${col} .tk[data-task="${o2.id}"]`), ...(await centerOf('.kb-fold')));
    await until(o2.id, (x) => x.status === 'done', 'terminée');
    // le clavier aussi: Alt+flèche bas descend la carte d'une place
    const first = page.locator(`${col} .tk[data-task="${late}"]`); await first.focus();
    const before = await order();
    await page.keyboard.press('Alt+ArrowDown');
    await waitFor(async () => { const o = await order(); return o.indexOf(late) === before.indexOf(late) + 1; }, 5000, 'descendue d\'une place');
  });

  it('au doigt: un appui long prend la carte, la déposer change la colonne; bouger tout de suite fait défiler (pas de glisser)', async () => {
    const m = await create('Menu sur mobile');
    await clear(); await openTab(page, 'cockpit');
    const card = page.locator(`#ck-board .mb-col[data-status=todo] .tk[data-task="${m.id}"]`);
    await card.waitFor();
    const a = await box(card); const [tx, ty] = await bottomOf('#ck-board .mb-col[data-status=test] .mb-list');
    const touch = (type: string, x: number, y: number) => page.evaluate(([type, x, y, id]) => {
      const tgt = type === 'pointerdown' ? document.querySelector(`#ck-board .tk[data-task="${id}"]`)! : (document.elementFromPoint(x as number, y as number) || document.body);
      tgt.dispatchEvent(new PointerEvent(type as string, { bubbles: true, cancelable: true, composed: true, pointerId: 7, pointerType: 'touch', isPrimary: true,
        clientX: x as number, clientY: y as number, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
    }, [type, x, y, m.id]);
    const sx = a.x + a.width / 2; const sy = a.y + a.height / 2;
    // bouger tout de suite: c'est faire défiler, la carte ne part pas
    await touch('pointerdown', sx, sy); await touch('pointermove', sx, sy + 30);
    await sleep(350);
    assert.equal(await page.locator('.tk-ghost').count(), 0, 'pas de glisser');
    await touch('pointerup', sx, sy + 30);
    // appui long, puis glisser jusqu'à « À vérifier »
    await touch('pointerdown', sx, sy);
    await sleep(350);
    assert.equal(await page.locator('.tk-ghost').count(), 1, 'la carte est prise');
    for (let i = 1; i <= 6; i++) await touch('pointermove', sx + ((tx - sx) * i) / 6, sy + ((ty - sy) * i) / 6);
    await touch('pointerup', tx, ty);
    await until(m.id, (x) => x.status === 'test', 'déposée au doigt');
    assert.equal(await page.locator('.tk-ghost').count(), 0);
  });

  // ---- après relecture: chacun de ces tests échoue sans sa correction ----
  it('un vrai clic sur un autre bouton du détail arrive, juste après avoir écrit la description ou le titre (rien ne se redessine pendant l\'appui)', async () => {
    const x = await create('Clics après écriture', { description: 'Première version.' });
    await clear(); await openTask(x.id);
    const menu = page.locator('.tm[role=menu]');
    const editDesc = async (text: string) => { await page.click('#drawer [data-key="tp-desc-edit"]'); await page.locator('#drawer .tp-desc').fill(text); };
    // le bouton reste enfoncé 120 ms: la description se ferme (et s'enregistre) APRÈS le clic, qui ouvre bien le menu du statut
    await editDesc('Deuxième version.');
    await page.click('#drawer [data-key="tp-status"]', { delay: 120 });
    await menu.waitFor({ timeout: 3000 });
    await page.keyboard.press('Escape'); await menu.waitFor({ state: 'detached' });
    await until(x.id, (y) => y.description === 'Deuxième version.', 'description enregistrée en cliquant ailleurs');
    // un bouton PLUS BAS que la description (qui rétrécit en se refermant): « Créer la branche » ouvre bien sa fenêtre
    await editDesc('Troisième version.\n\n- un\n- deux\n- trois\n- quatre\n- cinq');
    await page.click('#drawer [data-key="tp-branch"]', { delay: 120 });
    await page.locator('#modal:not(.hidden)', { hasText: 'Nouvelle branche' }).waitFor({ timeout: 3000 });
    await page.keyboard.press('Escape'); await page.waitForSelector('#modal.hidden', { state: 'attached' });
    await until(x.id, (y) => /^Troisième version\./.test(y.description), 'description enregistrée');
    // le titre, écrit sans Entrée, puis un clic sur la priorité
    const title = page.locator('#drawer .tp-title');
    await title.click(); await title.fill('Clics après écriture (titre changé)');
    await page.click('#drawer [data-key="tp-prio"]', { delay: 120 });
    await menu.waitFor({ timeout: 3000 });
    await page.keyboard.press('Escape'); await menu.waitFor({ state: 'detached' });
    await until(x.id, (y) => y.title === 'Clics après écriture (titre changé)', 'titre enregistré en cliquant ailleurs');
    await closeDrawer();
  });

  it('validation au milieu du workflow: « À toi de valider » (pas « l\'équipe a fini »), « Toi · à valider », étapes Manager → Validation → Dev → Relecture; le trait passe sous les ronds', async () => {
    const m = await create('Plan à valider');
    await call('POST', `/api/tasks/${m.id}/launch`, { pipeline: 'demo/midgate.yml' });
    const mt = await until(m.id, (x) => !!x.live?.gateId, 'porte du plan', 20_000);
    await clear(); await openTask(m.id);
    const state = page.locator('#drawer .td-state');
    await waitFor(async () => /^À toi de valider : l'étape « Manager » est finie, « Dev » attend ton accord pour commencer\.\s*Relire$/.test(((await state.textContent()) ?? '').trim()), 10_000, 'phrase « À toi de valider »');
    assert.match((await page.locator('#drawer .td-prop', { hasText: 'Assigné' }).textContent()) ?? '', /Toi\s*· à valider$/);
    assert.deepEqual(await page.locator('#drawer .td-step .td-step-l').allTextContents(), ['Manager', 'Validation', 'Dev', 'Relecture']);
    assert.equal((await page.locator('#drawer .td-prop .td-wf').textContent())?.trim(), 'midgateValidation : attend ta décision');
    // le trait qui relie « Validation » à « Manager » passe sous le rond de « Manager », pas à travers
    await page.locator('#drawer .td-steps').scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => {
      const dot = document.querySelector('#drawer .td-step .td-step-d')!; const r = dot.getBoundingClientRect();
      // ce qui est peint au bord droit du rond (sans ce qui flotte un moment par-dessus: message, alertes)
      const top = document.elementsFromPoint(r.left + r.width * 0.88, r.top + r.height / 2).find((e) => !e.closest('#toast, #notifs'));
      return !top ? 'rien' : top.closest('.td-step-d') === dot ? 'le rond' : `${top.tagName.toLowerCase()}.${[...top.classList].join('.')}`;
    }), 'le rond', 'le rond de la première étape est au-dessus du trait suivant');
    await call('POST', `/api/pipeline-runs/${mt.pipelineRunId}/cancel`, {});
    await closeDrawer();
  });

  it('arrêter le workflow et remettre à faire: « Workflow arrêté » et « Relancer » (pas « Pas encore confiée »); la phrase de travail n\'a pas de point en trop', async () => {
    const s = await create('Arrêt puis à faire');
    await call('POST', `/api/tasks/${s.id}/launch`, { pipeline: 'demo/lent.yml' });
    const st0 = await until(s.id, (x) => x.live?.runState === 'running', 'dev au travail', 15_000);
    await clear(); await openTask(s.id);
    const state = page.locator('#drawer .td-state');
    // ce que fait l'agent finit déjà par « … » (« lit sa mission… », « réfléchit… »): pas de point de plus
    const working = await waitFor(async () => { const x = ((await state.textContent()) ?? '').trim(); return /travaille sur dev-hub : .*…/.test(x) ? x : null; }, 10_000, 'phrase « travaille … »');
    assert.doesNotMatch(working, /[.…!?]\.$/, `un seul signe à la fin : ${working}`);
    // le menu du statut: « À faire » arrête le workflow (confirmation)
    await page.click('#drawer [data-key="tp-status"]');
    await page.locator('.tm[role=menu] [role=menuitemradio]', { hasText: 'À faire' }).click();
    await page.locator('#modal', { hasText: 'Arrêter le workflow et remettre' }).waitFor();
    await page.click('#confirm-ok');
    await until(s.id, (x) => x.status === 'todo' && x.live?.pipelineState === 'cancelled', 'remise à faire, workflow arrêté');
    const stopped = async (what: string) => {
      await waitFor(async () => /^Workflow arrêté\. Personne n'y travaille\. Relance-la avec le workflow relire : l'équipe la reprend \(utilise Claude\)\.\s*Relancer\s*Rapide$/.test(((await state.textContent()) ?? '').trim()), 8000, what);
      assert.equal((await page.locator('#drawer .td-state [data-key="tp-launch"]').textContent())?.trim(), 'Relancer');
      assert.match((await page.locator('#drawer .td-prop .td-wf').textContent()) ?? '', /dernier lancement : annulé$/);
    };
    await stopped('phrase « Workflow arrêté »');
    // selon l'ordre des événements, le hub a remis « workflow annulé » sur la carte ou l'a effacé (changement de statut): ce
    // second cas, le plus courant, disait « Pas encore confiée aux agents ». On l'obtient à coup sûr: sessions arrêtées, puis
    // un changement de statut (qui efface le blocage)
    await waitFor(() => !t.hub.db.get(`SELECT 1 AS x FROM runs WHERE pipeline_run_id=? AND state IN ('pending','starting','running','waiting_human')`, st0.pipelineRunId), 10_000, 'sessions arrêtées');
    if ((await task(s.id)).blocked) { await call('PATCH', `/api/tasks/${s.id}`, { status: 'test' }); await call('PATCH', `/api/tasks/${s.id}`, { status: 'todo' }); }
    await until(s.id, (x) => x.status === 'todo' && !x.blocked && x.live?.pipelineState === 'cancelled', 'à faire, workflow annulé, sans blocage');
    await page.evaluate(() => (window as any).__hub.hooks.refresh());
    await stopped('phrase « Workflow arrêté » (sans blocage)');
    await closeDrawer();
  });

  it('petit tableau, « À vérifier » (En test et À relire mêlés): Alt+↑ monte la carte d\'UNE place parmi celles qu\'on y voit', async () => {
    const a = await create('Vérif A', { status: 'review' }); const b = await create('Vérif B', { status: 'test' }); const c = await create('Vérif C', { status: 'review' });
    await call('PATCH', `/api/tasks/${a.id}`, { position: -1000 }); await call('PATCH', `/api/tasks/${b.id}`, { position: -999 }); await call('PATCH', `/api/tasks/${c.id}`, { position: -998 });
    await clear(); await openTab(page, 'cockpit');
    const col = '#ck-board .mb-col[data-status=test] .mb-list';
    const top3 = async () => (await page.locator(`${col} .tk`).evaluateAll((cs) => cs.map((x) => x.getAttribute('data-task')))).slice(0, 3).join();
    await waitFor(async () => (await top3()) === [a.id, b.id, c.id].join(), 8000, 'A, B, C en haut de « À vérifier »');
    await page.locator(`${col} .tk[data-task="${c.id}"]`).focus();
    await page.keyboard.press('Alt+ArrowUp');
    await waitFor(async () => (await top3()) === [a.id, c.id, b.id].join(), 5000, 'C passe juste devant B, pas devant A');
    const [ta, tb, tc] = await Promise.all([task(a.id), task(b.id), task(c.id)]);
    assert.equal(tc.status, 'review', 'le statut ne change pas');
    assert.ok(ta.position < tc.position && tc.position < tb.position, `positions ${ta.position} < ${tc.position} < ${tb.position}`);
    assert.match((await toast()) ?? '', /À relire, monte d'une place/);
  });

  it('activité: les heures relatives (« à l\'instant », « il y a 10 min ») avancent pendant que le panneau est ouvert', async () => {
    const x = await create('Heures qui avancent');
    await call('POST', `/api/tasks/${x.id}/comments`, { text: 'Un commentaire.', images: [], send: false });
    await clear(); await openTask(x.id);
    const time = page.locator('#drawer article.ta-c time');
    await time.waitFor();
    assert.equal((await time.textContent())?.trim(), 'à l\'instant');
    // dix minutes plus tard (l'horloge de la page avance), au rafraîchissement suivant
    await page.evaluate(() => { const w = window as any; w.__realNow = Date.now; const real = Date.now.bind(Date); Date.now = () => real() + 10 * 60_000; });
    try {
      await page.evaluate(() => (window as any).__hub.hooks.refresh());
      await waitFor(async () => (await time.textContent())?.trim() === 'il y a 10 min', 5000, 'l\'heure du commentaire avance');
    } finally { await page.evaluate(() => { Date.now = (window as any).__realNow; }); }
    await closeDrawer();
  });

  it('pièces jointes: à une place des 20, en déposer deux en joint une et le dit (« seule la première part »)', async () => {
    const x = await create('Presque pleine');
    const ids: string[] = []; for (let i = 0; i < 19; i++) ids.push(await upload(`p${i}.png`, shotPng([i * 12, 90, 140])));
    for (let i = 0; i < 19; i += 6) await call('POST', `/api/tasks/${x.id}/attachments`, { images: ids.slice(i, i + 6) });
    assert.equal((await task(x.id)).attachments.length, 19);
    await clear(); await openTask(x.id);
    // chaque message affiché (le suivant remplace vite celui-ci)
    await page.evaluate(() => {
      const w = window as any; const el = document.querySelector('#toast')!; w.__toasts = [];
      new MutationObserver(() => w.__toasts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
    });
    await page.locator('#drawer [data-sec="att"] input[type=file]').setInputFiles([
      { name: 'x1.png', mimeType: 'image/png', buffer: shotPng([200, 40, 40]) }, { name: 'x2.png', mimeType: 'image/png', buffer: shotPng([40, 200, 40]) }]);
    await until(x.id, (y) => y.attachments.length === 20, '20 pièces jointes');
    const said: string[] = await page.evaluate(() => (window as any).__toasts);
    assert.ok(said.includes('20 pièces jointes au plus par tâche : seule la première part.'), said.join(' | '));
    await closeDrawer();
  });

  it('valider la relecture finale (sa seule flèche est le retour « correction »): le workflow se termine, la tâche passe « Terminé »', async (tc) => {
    const v = await create('Relecture validée');
    await call('POST', `/api/tasks/${v.id}/launch`, { pipeline: 'demo/relire.yml' });
    const vt = await until(v.id, (x) => x.status === 'review' && !!x.live?.gateId, 'à relire', 20_000);
    await call('POST', `/api/gates/${vt.live.gateId}`, { decision: 'ok', comment: '' });
    const end = await until(v.id, (x) => x.status === 'done' || x.live?.pipelineState === 'stuck', 'terminée (ou bloquée)', 15_000);
    // « Valider » sur une relecture dont la seule flèche est « fix » termine le workflow (src/pipeline.ts, fire)
    assert.equal(end.status, 'done', `statut ${end.status}, workflow ${end.live?.pipelineState} : ${end.live?.stuck ?? ''}`);
    await clear(); await openTask(v.id);
    await waitFor(async () => /^Terminé le /.test(((await page.locator('#drawer .td-state').textContent()) ?? '').trim()), 8000, 'phrase « Terminé le … »');
    await closeDrawer();
  });

  it('équipe: un agent a UN nom dans le panneau, sa place dans l\'équipe (pas le numéro du hub): bouton « Envoyer à … », lignes, sous-tâche faite et sa réponse', async () => {
    await clear();
    const restoreNow = () => page.evaluate(() => { const w = window as any; if (w.__realNow) { Date.now = w.__realNow; delete w.__realNow; } });
    // Dev 1 et Dev 2 pris par les devs de deux autres tâches: ceux de l'équipe ont les places suivantes, alors que le hub les
    // numérote 1 et 2 dans leur équipe. Pendant que ces deux devs prennent leur place, la page oublie les sessions finies des
    // tests d'avant (son horloge avance de 4 min: une place se libère 3 min après la fin de sa session)
    const busy: any[] = []; const pipes: string[] = [];
    await page.evaluate(() => { const w = window as any; w.__realNow = Date.now; const real = Date.now.bind(Date); Date.now = () => real() + 4 * 60_000; });
    try {
      for (const n of [1, 2]) {
        const b = await create(`Occupe un dev (${n})`);
        await call('POST', `/api/tasks/${b.id}/launch`, { pipeline: 'demo/lent.yml' });
        const bt = await until(b.id, (y) => y.live?.runState === 'running', `dev ${n} au travail`, 20_000);
        busy.push(bt); pipes.push(bt.pipelineRunId);
      }
      await waitFor(() => page.evaluate(async (ids) => {
        const S = (window as any).__hub; await S.hooks.refresh(); const held = (S.slotHeld && S.slotHeld.demo) || {};
        return !!held['dev:1'] && !!held['dev:2'] && ids.every((r) => Object.values(held).includes(r));
      }, busy.map((b) => b.live.runId)), 10_000, 'Dev 1 et Dev 2 occupés');
    } finally { await restoreNow(); }
    const x = await create('Travail d\'équipe');
    await call('POST', `/api/tasks/${x.id}/launch`, { pipeline: 'demo/equipe.yml' });
    try {
      // la partie a faite, la partie b encore au travail
      const v = await waitFor(async () => {
        const y = await task(x.id); const a = y.subtasks.find((s: any) => s.title === 'Partie a'); const b = y.subtasks.find((s: any) => s.title === 'Partie b');
        return a && b && a.status === 'done' && b.live?.runState === 'running' ? { y, a, b } : null;
      }, 40_000, 'partie a faite, partie b au travail');
      pipes.push(v.y.pipelineRunId);
      const aRun = (await activity(v.a.id)).send?.runId;
      assert.ok(aRun, 'la session du dev de la partie a');
      await openTask(x.id);
      // le bouton nomme l'agent que vise le hub (le dev de la partie b) comme sa ligne dans le panneau et la barre latérale
      const act = await waitFor(async () => { const a = await activity(x.id); return a.send?.runId === v.b.live.runId ? a : null; }, 10_000, 'le hub vise le dev de la partie b');
      const row = page.locator(`#drawer .tp-agent[data-run="${act.send.runId}"] b`);
      await row.waitFor({ timeout: 10_000 });
      const name = ((await row.textContent()) ?? '').replace(/ · .*$/, '');
      assert.match(name, /^Dev \d+$/);
      assert.equal(((await page.locator(`#side-team .tt-row[data-run="${act.send.runId}"] .nm`).textContent()) ?? '').trim(), name, 'le même nom dans la barre latérale');
      const send = page.locator(`#drawer [data-key="td:c:${x.id}:send"]`);
      await waitFor(async () => ((await send.textContent()) ?? '').trim() === `Envoyer à ${name}`, 8000, `bouton « Envoyer à ${name} »`);
      assert.notEqual(act.send.label, `Envoyer à ${name}`, 'le hub numérote ce dev autrement (sinon ce test ne prouverait rien)');
      // la partie faite: « fait par » le nom de sa réponse dans l'activité, pas le numéro du hub (assignee)
      const reply = page.locator(`#drawer article.ta-a:has([data-key^="con:${aRun}:"]) .ta-meta b`).first();
      await reply.waitFor({ timeout: 10_000 });
      const by = ((await reply.textContent()) ?? '').trim();
      assert.match(by, /^Dev \d+$/);
      assert.notEqual(by, v.a.assignee, 'le hub numérote ce dev autrement (sinon ce test ne prouverait rien)');
      await waitFor(async () => ((await page.locator('#drawer .td-sub', { hasText: 'Partie a' }).textContent()) ?? '').includes(`fait par ${by}`), 8000, `« fait par ${by} »`);
      // le panneau de la partie a: le même nom
      await openTask(v.a.id);
      await waitFor(async () => ((await page.locator('#drawer .td-state').textContent()) ?? '').includes(`Fait par ${by}.`), 8000, `« Fait par ${by}. »`);
      assert.match((await page.locator('#drawer .td-prop', { hasText: 'Assigné' }).textContent()) ?? '', new RegExp(`${by}\\s*· a fini$`));
    } finally {
      for (const p of pipes) await call('POST', `/api/pipeline-runs/${p}/cancel`, {}).catch(() => {});
      const pr = (await task(x.id)).pipelineRunId; if (pr && !pipes.includes(pr)) await call('POST', `/api/pipeline-runs/${pr}/cancel`, {}).catch(() => {});
    }
    await closeDrawer();
  });

  it('fusion des branches de l\'équipe (le hub, pas un agent): « L\'équipe a fini : le hub fusionne… », Assigné « Le hub »; jamais « merge » comme un agent', async () => {
    const x = await create('Fusion des branches');
    await call('POST', `/api/tasks/${x.id}/launch`, { pipeline: 'demo/relire.yml' });
    const xt = await until(x.id, (y) => y.status === 'review' && !!y.live?.gateId, 'dev fini', 20_000);
    // ce que dit le hub pendant la fusion: le workflow tourne, sa seule session est celle de la fusion (un script, rôle « merge »)
    const fusion = { pipelineState: 'running', stuck: null, step: 'build', role: 'merge', runId: 'r_fusion00001', nodeId: 'dev-hub', runState: 'running', waitingFor: null, gateId: null, active: 1, agent: null };
    const fake = (y: any) => (y && y.id === x.id ? { ...y, status: 'doing', live: fusion } : y);
    const one = (u: URL) => u.pathname === `/api/tasks/${x.id}`;
    const all = (u: URL) => u.pathname === '/api/tasks' && u.searchParams.get('project') === 'demo';
    const onOne = async (r: Route) => { const res = await r.fetch(); await r.fulfill({ response: res, json: fake(await res.json()) }); };
    const onAll = async (r: Route) => { const res = await r.fetch(); const j = await res.json(); await r.fulfill({ response: res, json: { ...j, items: j.items.map(fake) } }); };
    await page.route(one, onOne); await page.route(all, onAll);
    try {
      await clear(); await page.evaluate(() => (window as any).__hub.hooks.refresh()); await openTask(x.id);
      const state = page.locator('#drawer .td-state');
      await waitFor(async () => ((await state.textContent()) ?? '').trim() === 'L\'équipe a fini : le hub fusionne les branches des devs.', 8000, 'phrase de la fusion');
      assert.match((await page.locator('#drawer .td-prop', { hasText: 'Assigné' }).textContent()) ?? '', /Le hub\s*· fusionne les branches$/);
      assert.equal(await page.locator('#drawer .tp-agent').count(), 0, 'pas de ligne d\'agent');
      assert.doesNotMatch((await page.locator('#drawer .td-main').textContent()) ?? '', /\bmerge\b/i, 'jamais « merge »');
      assert.equal(await page.locator(`.tk[data-task="${x.id}"] .tk-av`).count(), 0, 'pas d\'agent sur la carte');
    } finally { await page.unroute(one, onOne); await page.unroute(all, onAll); }
    await call('POST', `/api/pipeline-runs/${xt.pipelineRunId}/cancel`, {});
    await closeDrawer();
  });

  it('un menu ouvert reste ouvert, avec le focus, quand le panneau ou le tableau se rafraîchit en direct; Échap ne ferme que lui', async () => {
    const x = await create('Menus et direct');
    for (let i = 1; i <= 14; i++) await call('POST', `/api/tasks/${x.id}/comments`, { text: `Commentaire ${i}\nsuite ${i}\nencore`, images: [], send: false });
    await clear(); await openTask(x.id);
    const list = page.locator('#drawer .ta-list');
    await list.locator('article.ta-c', { hasText: 'Commentaire 14' }).waitFor({ timeout: 10_000 });
    assert.ok(await list.evaluate((l) => l.scrollHeight > l.clientHeight + 40), 'l\'activité défile (sinon ce test ne prouverait rien)');
    const menu = page.locator('.tm[role=menu]');
    const focusIn = () => page.evaluate(() => !!document.activeElement?.closest('.tm[role=menu]'));
    // 1) le menu du statut, ouvert au clavier; un message arrive: l'activité descend jusqu'à lui, le menu reste
    await page.locator('#drawer [data-key="tp-status"]').focus();
    await page.keyboard.press('ArrowDown');
    await menu.waitFor();
    await call('POST', `/api/tasks/${x.id}/comments`, { text: 'Un message arrive pendant que tu choisis', images: [], send: false });
    await list.locator('article.ta-c', { hasText: 'Un message arrive' }).waitFor({ timeout: 15_000 });
    await sleep(400);
    assert.equal(await menu.count(), 1, 'le menu du statut reste ouvert');
    assert.ok(await focusIn(), 'le focus reste dans le menu');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.ok(await page.locator('#drawer:not(.hidden)').count(), 'Échap ferme le menu, pas le tiroir');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-key')), 'tp-status');
    // 2) le menu « ⋯ » d'un commentaire; un message arrive: la liste se redessine, le menu reste sur le même commentaire
    const more = list.locator('article.ta-c', { hasText: 'Commentaire 14' }).locator('.ta-more');
    const moreKey = await more.getAttribute('data-key');
    await more.focus(); await page.keyboard.press('Enter');
    await menu.waitFor();
    await call('POST', `/api/tasks/${x.id}/comments`, { text: 'Encore un message', images: [], send: false });
    await list.locator('article.ta-c', { hasText: 'Encore un message' }).waitFor({ timeout: 15_000 });
    await sleep(400);
    assert.equal(await menu.count(), 1, 'le menu du commentaire reste ouvert');
    assert.ok(await focusIn(), 'le focus reste dans le menu');
    assert.equal(await page.locator(`#drawer [data-key="${moreKey}"]`).getAttribute('aria-expanded'), 'true', 'le bouton redessiné du même commentaire');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-key')), moreKey, 'le focus revient sur « ⋯ » du même commentaire');
    assert.ok(await page.locator('#drawer:not(.hidden)').count());
    // 3) le tableau derrière le tiroir se redessine (une autre tâche change) et remet sa colonne défilée à sa place: le menu reste
    await closeDrawer(); await openTab(page, 'tasks');
    for (let i = 1; i <= 12; i++) await create(`Remplit la colonne ${i}`);
    const other = await create('Une autre tâche');
    const col = page.locator('.kb-col[data-status=todo] .kb-list');
    await waitFor(async () => (await col.locator('.tk', { hasText: 'Une autre tâche' }).count()) === 1 && await col.evaluate((l) => l.scrollHeight > l.clientHeight + 320), 10_000, 'une colonne qui défile');
    await col.evaluate((l) => { l.scrollTop = 300; });
    await openTask(x.id);
    await page.locator('#drawer [data-key="tp-prio"]').click();
    await menu.waitFor();
    await call('PATCH', `/api/tasks/${other.id}`, { title: 'Une autre tâche, renommée' });
    await col.locator('.tk', { hasText: 'Une autre tâche, renommée' }).waitFor({ state: 'attached', timeout: 15_000 });
    await sleep(400);
    assert.equal(await menu.count(), 1, 'le menu de la priorité reste ouvert');
    assert.ok(await focusIn(), 'le focus reste dans le menu');
    assert.ok(Math.abs(await col.evaluate((l) => l.scrollTop) - 300) < 2, 'la colonne reste où elle était');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    // 4) le panneau part sous un menu ouvert (un autre s'ouvre à sa place, puis l'application ferme le tiroir): le menu part
    // avec son bouton, il ne reste pas seul à flotter (aucun défilement ne viendra le fermer)
    const alone = () => page.evaluate(() => { const m = document.querySelector('.tm[role=menu]'); return m ? [...document.querySelectorAll('[aria-controls]')].some((b) => b.getAttribute('aria-controls') === m.id) : null; });
    await page.locator('#drawer [data-key="tp-prio"]').click();
    await menu.waitFor();
    await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'task', id }), other.id);
    await page.waitForSelector(`#drawer:not(.hidden) .td[data-tp="${other.id}"] .tp-title`);
    await menu.waitFor({ state: 'detached', timeout: 3000 }).catch(async () => assert.fail(`un menu reste à l'écran, son bouton ${await alone() ? 'là' : 'parti'}`));
    await page.locator('#drawer [data-key="tp-status"]').click();
    await menu.waitFor();
    await page.evaluate(() => (window as any).__hub.hooks.closeDrawer());
    await page.waitForSelector('#drawer.hidden', { state: 'attached' });
    await menu.waitFor({ state: 'detached', timeout: 3000 }).catch(async () => assert.fail(`un menu reste à l'écran après la fermeture du tiroir, son bouton ${await alone() ? 'là' : 'parti'}`));
    assert.ok(await page.evaluate(() => !document.activeElement || (document.activeElement.isConnected && !document.activeElement.closest('.tm'))), 'le focus n\'est pas resté dans un menu disparu');
  });

  it('le détail ne se redessine pas sous tes yeux: ce que fait l\'agent et les heures changent sur place, une sélection dans la description reste', async () => {
    const x = await create('Adresse à copier', { description: 'Copie ce texte : https://exemple.fr/page et la commande npm run build.' });
    await call('POST', `/api/tasks/${x.id}/launch`, { pipeline: 'demo/lent.yml' });
    const xt = await until(x.id, (y) => y.live?.runState === 'running', 'dev au travail', 20_000);
    const runId = xt.live.runId;
    try {
      await clear(); await openTask(x.id);
      const row = page.locator(`#drawer .tp-agent[data-run="${runId}"]`);
      // le panneau posé: l'agent a son nom (sa place: « Dev 1 », une fois la session connue de la page) et ce qu'il fait
      await waitFor(async () => /^Dev \d+ · dev-hub/.test(((await row.locator('b').textContent().catch(() => '')) ?? '').trim()), 10_000, 'le dev nommé par sa place');
      await sleep(400);
      // la description sélectionnée, comme pour la copier
      await page.evaluate(() => {
        const p = document.querySelector('#drawer .td-desc-view p') || document.querySelector('#drawer .td-desc-view')!;
        const r = document.createRange(); r.selectNodeContents(p); const s = getSelection()!; s.removeAllRanges(); s.addRange(r); (window as any).__sel = p;
      });
      const kept = async () => { const k = await page.evaluate(() => ({ text: getSelection()!.toString(), same: !!(window as any).__sel?.isConnected })); return k.same && /exemple\.fr/.test(k.text); };
      assert.ok(await kept(), 'description sélectionnée');
      // 1) l'agent lit un fichier (son flux en direct): sa ligne et la phrase le disent, mises à jour sur place
      await page.evaluate((r) => { const S = (window as any).__hub; (S.feeds[r] ||= { items: [], seq: 0 }).items.push({ kind: 'tool', meta: { tool: 'Read', input: { file_path: '/w/src/app.ts' } } }); S.hooks.refresh(); }, runId);
      await waitFor(async () => /lit app\.ts/.test((await row.textContent()) ?? ''), 5000, 'ce que fait l\'agent, sur sa ligne');
      assert.match((await page.locator('#drawer .td-state').textContent()) ?? '', /travaille sur dev-hub : lit app\.ts\./);
      assert.ok(await kept(), 'la sélection reste quand l\'agent change d\'activité');
      // 2) deux minutes plus tard (l'horloge de la page avance): « Créée » avance, sur place
      const created = page.locator('#drawer .td-prop', { hasText: 'Créée' }).locator('time').first();
      const before = ((await created.textContent()) ?? '').trim();
      await page.evaluate(() => { const w = window as any; w.__realNow = Date.now; const real = Date.now.bind(Date); Date.now = () => real() + 2 * 60_000; });
      await page.evaluate(() => (window as any).__hub.hooks.refresh());
      await waitFor(async () => ((await created.textContent()) ?? '').trim() !== before, 5000, 'l\'heure de création avance');
      await sleep(300);
      assert.ok(await kept(), 'la sélection reste quand les minutes passent');
    } finally {
      await page.evaluate(() => { const w = window as any; if (w.__realNow) { Date.now = w.__realNow; delete w.__realNow; } });
      await call('POST', `/api/pipeline-runs/${xt.pipelineRunId}/cancel`, {});
    }
    await closeDrawer();
  });

  it('Push d\'une branche déjà sur origin (l\'état de la branche pas encore lu): « Rien à pousser … déjà à jour sur origin », pas « poussée »', async () => {
    const x = await create('Branche déjà sur origin');
    const made = await call('POST', `/api/tasks/${x.id}/branch`, {});
    const name = (await task(x.id)).branch;
    assert.ok(name, 'la tâche a sa branche');
    // l'arbre Git pas encore lu (serveurs lents): « Push » reste proposé
    const graph = (u: URL) => /^\/api\/git\/demo\/?$/.test(u.pathname);
    const unread = (r: Route) => (r.request().method() === 'GET' ? r.fulfill({ json: { unavailable: 'serveurs pas encore lus' } }) : r.fallback());
    await page.route(graph, unread);
    try {
      await clear(); await openTask(x.id);
      await page.click('#drawer [data-key="tp-git-more"]');
      await page.locator('.tm [role=menuitem]', { hasText: 'Push' }).click();
      const said = await waitFor(async () => { const s = ((await toast()) ?? '').trim(); return /pousser|poussée/.test(s) ? s : null; }, 15_000, 'le message du push');
      assert.equal(said, `Rien à pousser : ${name} est déjà à jour sur origin (${made.node}).`);
    } finally { await page.unroute(graph, unread); }
    await closeDrawer();
  });

  it('l\'activité reste sur le dernier message quand le panneau rapetisse après coup (l\'alerte d\'une relecture, la fenêtre); remontée à la main, elle ne bouge pas', async () => {
    const x = await create('Longue discussion à relire');
    for (let i = 1; i <= 14; i++) await call('POST', `/api/tasks/${x.id}/comments`, { text: `Remarque ${i}\nsuite ${i}`, images: [], send: false });
    await call('POST', `/api/tasks/${x.id}/launch`, { pipeline: 'demo/relire.yml' });
    const xt = await until(x.id, (y) => y.status === 'review' && !!y.live?.gateId, 'à relire', 20_000);
    const list = page.locator('#drawer .ta-list');
    const pos = () => list.evaluate((l) => {
      const last = l.lastElementChild!.getBoundingClientRect(); const r = l.getBoundingClientRect();
      return { overflow: l.scrollHeight > l.clientHeight + 40, gap: Math.round(l.scrollHeight - l.scrollTop - l.clientHeight), cut: Math.round(last.bottom - r.bottom), top: Math.round(l.scrollTop), h: l.clientHeight };
    });
    try {
      // à l'ouverture, la relecture qui attend fait remonter le bas du tiroir (son alerte s'affiche dessous) après que
      // l'activité s'est mise en bas
      await clear(); await openTask(x.id);
      await page.locator(`#drawer [data-key="td:c:${x.id}:fix"]`).waitFor({ state: 'visible', timeout: 10_000 });
      await list.locator('.ta-e', { hasText: 'Relecture humaine demandée' }).waitFor({ timeout: 10_000 });
      await sleep(600);
      let m = await pos();
      assert.ok(m.overflow, 'l\'activité défile (sinon ce test ne prouverait rien)');
      assert.ok(m.gap <= 1 && m.cut <= 0, `à l'ouverture, l'activité s'arrête ${m.gap} px avant le bas, le dernier message coupé de ${m.cut} px`);
      // la fenêtre rapetisse: toujours le dernier message
      await page.setViewportSize({ width: 1500, height: 760 });
      await waitFor(async () => (await pos()).h < m.h, 3000, 'la liste a rapetissé');
      await sleep(100);
      m = await pos();
      assert.ok(m.gap <= 1 && m.cut <= 0, `fenêtre plus basse: l'activité s'arrête ${m.gap} px avant le bas, le dernier message coupé de ${m.cut} px`);
      // remontée à la main: la fenêtre qui change ne la ramène pas en bas
      await list.evaluate((l) => { l.scrollTop -= 200; });
      await sleep(150);
      const y = (await pos()).top;
      await page.setViewportSize({ width: 1500, height: 900 });
      await waitFor(async () => (await pos()).h > m.h, 3000, 'la liste a grandi');
      await page.setViewportSize({ width: 1500, height: 820 });
      await sleep(300);
      assert.equal((await pos()).top, y, 'remontée à la main, la liste reste où elle est');
    } finally {
      await page.setViewportSize({ width: 1500, height: 900 });
      await call('POST', `/api/pipeline-runs/${xt.pipelineRunId}/cancel`, {}).catch(() => {});
    }
    await closeDrawer();
  });

  it('étapes à sauter: la ligne « Étapes » montre celles du workflow; décochée, une étape est gardée sur la tâche, sautée au lancement, et figée une fois commencée', async () => {
    const s = await create('Je teste moi-même');
    await clear(); await openTask(s.id);
    const chips = page.locator('#drawer .td-prop', { hasText: 'Étapes' }).locator('.vs-chip');
    await waitFor(async () => (await chips.count()) === 2, 10_000, 'les étapes du workflow proposé');
    assert.deepEqual((await chips.allTextContents()).map((x) => x.trim()), ['Dev', 'Relecture']);
    await chips.filter({ hasText: 'Relecture' }).locator('input').uncheck();
    await until(s.id, (x) => (x.skip || []).join() === 'review', 'relecture sautée, gardée sur la tâche');
    await waitFor(async () => /\boff\b/.test((await chips.filter({ hasText: 'Relecture' }).getAttribute('class')) ?? ''), 5000, 'puce barrée');
    assert.match((await toast()) ?? '', /Relecture sera sautée/);
    const l = await call('POST', `/api/tasks/${s.id}/launch`, { pipeline: 'demo/relire.yml' });
    // l'étape Dev a commencé: sa case est figée
    await waitFor(async () => /\bdone\b/.test((await chips.filter({ hasText: 'Dev' }).getAttribute('class')) ?? ''), 15_000, 'Dev commencée, case figée');
    assert.equal(await chips.filter({ hasText: 'Dev' }).locator('input').isDisabled(), true);
    const pr = await waitFor(async () => { const x = await call('GET', `/api/pipeline-runs/${l.pipelineRunId}`); return x.state === 'done' ? x : null; }, 30_000, 'workflow fini sans relecture');
    assert.equal(pr.steps.find((x: any) => x.id === 'review').state, 'skip');
    await closeDrawer();
  });

  it('modèle et effort: choisis à la création, changés dans la fiche, gardés sur la tâche et donnés à ses agents', async () => {
    await page.goto(base); await openTab(page, 'cockpit'); await page.locator('button', { hasText: /^Tâche$/ }).first().click(); const win = page.locator('#modal .modal-card'); await win.waitFor();
    await win.locator('input').first().fill('Réglée à la main'); await page.selectOption('#nt-model', 'opus'); await page.selectOption('#nt-effort', 'high');
    await win.locator('button', { hasText: 'Ajouter à « À faire »' }).click(); await page.waitForSelector('#modal.hidden', { state: 'attached' });
    const s = (await call('GET', '/api/tasks?project=demo')).items.find((x: any) => x.title === 'Réglée à la main'); assert.equal(s.model, 'opus'); assert.equal(s.effort, 'high');
    await openTask(s.id); const val = (k: string) => page.locator(`#drawer [data-key="tp-${k}"]`);
    assert.equal((await val('model').textContent())?.trim(), 'Opus'); assert.equal((await val('effort').textContent())?.trim(), 'Élevé');
    await val('model').click(); await page.locator('.tm [role=menuitemradio]', { hasText: 'Haiku · rapide' }).click(); await until(s.id, (x) => x.model === 'haiku', 'modèle changé'); await waitFor(async () => /Modèle : Haiku\./.test((await toast()) ?? ''), 5000, 'message du modèle');
    await val('effort').click(); await page.locator('.tm [role=menuitemradio]', { hasText: 'Comme le workflow' }).click(); await until(s.id, (x) => x.effort === null, 'effort du workflow');
    await waitFor(async () => (await val('effort').textContent())?.trim() === 'Comme le workflow', 5000, 'affiché');
    const l = await call('POST', `/api/tasks/${s.id}/launch`, { pipeline: 'demo/relire.yml' });
    const dev = await waitFor(async () => (await call('GET', `/api/pipeline-runs/${l.pipelineRunId}`)).steps.find((x: any) => x.modelUsed), 15_000, 'dev parti'); assert.equal(dev.modelUsed, 'haiku');
    // la fiche dit le modèle exact que ses agents ont eu
    await waitFor(async () => /A tourné avec Haiku 5\.5/.test((await page.locator('#drawer .td-real').textContent().catch(() => '')) ?? ''), 15_000, 'modèle exact affiché');
    await call('POST', `/api/pipeline-runs/${l.pipelineRunId}/cancel`, {}); await closeDrawer();
  });

  it('le menu dit quelle version donne chaque nom court sur les serveurs, propose les versions précises et prévient si un serveur est trop ancien', async () => {
    const was = t.hub.db.all<{ id: string; claude_version: string | null }>('SELECT id, claude_version FROM nodes');
    try {
      t.hub.db.run(`UPDATE nodes SET claude_version='2.1.353 (Claude Code)'`);
      const s = await create('Quel modèle exactement'); await page.goto(base); await openTab(page, 'cockpit'); await openTask(s.id);
      const btn = page.locator('#drawer [data-key="tp-model"]'); const item = (x: string | RegExp) => page.locator('.tm [role=menuitemradio]', { hasText: x });
      await btn.click(); assert.deepEqual(await page.locator('.tm .tm-h').allTextContents(), ['La plus récente que connaît le serveur', 'Une version précise']);
      assert.match((await item('Opus · très capable').textContent()) ?? '', /Opus 5\.5$/); assert.match((await item('Fable · le plus puissant').textContent()) ?? '', /Fable 5\.2$/);
      assert.match((await item(/^Opus 5\.5/).textContent()) ?? '', /claude-opus-5-5/);
      assert.match((await item(/^Opus 5\.6/).textContent()) ?? '', /Claude Code 2\.1\.354 requis/);
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/menu-modele.png` });
      // choisie quand même: gardée sous son nom exact, avec l'avertissement qui nomme les serveurs
      await item(/^Opus 5\.6/).click(); await until(s.id, (x) => x.model === 'claude-opus-5-6', 'version précise gardée');
      await waitFor(async () => /Modèle : Opus 5\.6\. Attention : Opus 5\.6 demande Claude Code 2\.1\.354 ou plus récent\. À mettre à jour : .*2\.1\.353/.test((await toast()) ?? ''), 5000, 'avertissement');
      await waitFor(async () => (await btn.textContent())?.trim() === 'Opus 5.6', 5000, 'nom lisible');
      // nom court: ce qu'il donne en ce moment, à côté
      await btn.click(); await item('Opus · très capable').click(); await waitFor(async () => /Opus 5\.5 en ce moment/.test((await page.locator('#drawer .td-real').textContent().catch(() => '')) ?? ''), 5000, 'ce que donne « opus »');
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/fiche-modele.png` });
      // un serveur mis à jour: les deux versions tant qu'ils diffèrent, puis la nouvelle seule
      const [first] = was; t.hub.db.run(`UPDATE nodes SET claude_version='2.1.354 (Claude Code)' WHERE id=?`, first!.id);
      const names = await page.evaluate(async () => { const c = await import('/core.js' as string); const m = await import('/models.js' as string); const o = c.S.state; const at = (...v: string[]) => { c.S.state = { ...o, nodes: v.map((x, i) => ({ id: `n${i}`, claude_version: x })) }; return m.nowText('opus'); };
        try { return [at('2.1.353 (Claude Code)', '2.1.354 (Claude Code)'), at('2.1.360 (Claude Code)'), at('absent'), m.modelName('claude-opus-5-5[1m]'), m.modelName('claude-haiku-4-5-20251001'), m.modelName('autre-chose')]; } finally { c.S.state = o; } });
      assert.deepEqual(names, ['Opus 5.5 ou Opus 5.6', 'Opus 5.6', '', 'Opus 5.5', 'Haiku 4.5', 'autre-chose']);
      await closeDrawer();
    } finally { for (const n of was) t.hub.db.run('UPDATE nodes SET claude_version=? WHERE id=?', n.claude_version, n.id); }
  });

  it('supprimer un ticket: corbeille de la carte (survol, Suppr) et bouton de la fiche; la fenêtre dit ce que devient sa branche', async () => {
    const { branchExists, gitOut } = await import('./helpers.ts'); const origin = t.sb.origin('demo');
    const made = async (title: string, name: string) => { const x = await create(title); assert.ok((await call('POST', `/api/tasks/${x.id}/branch`, { name })).branch, name); return x; };
    const a = await made('Ticket à jeter', 'essai/jeter'); const b = await made('Ticket gardien', 'essai/garde'); const c = await create('Ticket sans branche');
    const other = await create('Se base dessus'); await call('PATCH', `/api/tasks/${other.id}`, { base: 'essai/garde' });
    // un commit pas fusionné sur la première: la fenêtre le dit
    const sha = gitOut(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit-tree', 'essai/jeter^{tree}', '-p', 'essai/jeter', '-m', 'travail'); gitOut(origin, 'update-ref', 'refs/heads/essai/jeter', sha);
    await page.goto(base); await openTab(page, 'tasks'); const cardOf = (id: string) => page.locator(`.kanban .tk[data-task="${id}"]`); await cardOf(a.id).waitFor();
    // la corbeille n'ouvre pas la fiche et ne prend pas la carte
    await cardOf(a.id).hover(); await cardOf(a.id).locator('.tk-del').click();
    const win = page.locator('#modal .tdel'); await win.waitFor(); assert.ok(await page.locator('#drawer.hidden').count(), 'la fiche ne s\'ouvre pas');
    await win.locator('.tdel-check').waitFor(); assert.match((await win.textContent()) ?? '', /Supprimer aussi sa branche\s*essai\/jeter\s*Tu perds 1 commit pas encore fusionné\./);
    assert.ok(await page.locator('#tdel-branches').isChecked()); assert.equal((await page.locator('#confirm-ok').textContent())?.trim(), 'Supprimer');
    await page.keyboard.press('Escape'); assert.equal((await task(a.id)).title, 'Ticket à jeter', 'Échap ne supprime rien');
    // au clavier: Suppr sur la carte
    await cardOf(a.id).focus(); await page.keyboard.press('Delete'); await win.locator('.tdel-check').waitFor(); await page.click('#confirm-ok');
    await waitFor(async () => !(await cardOf(a.id).count()), 15_000, 'carte partie');
    await waitFor(async () => /supprimée, sa branche aussi\./.test((await toast()) ?? ''), 15_000, 'message : branche supprimée aussi'); assert.ok(!branchExists(origin, 'essai/jeter'));
    // fiche: branche dont une autre tâche dépend, gardée avec la raison
    await openTask(b.id); await page.click('#drawer [data-key="tp-del"]'); await win.locator('.pdel-sec.keep').waitFor();
    assert.match((await win.textContent()) ?? '', new RegExp(`Branche gardée\\s*essai/garde\\s*C'est la branche de base de ${other.key}`)); assert.equal(await page.locator('#tdel-branches').count(), 0);
    await page.click('#confirm-ok'); await waitFor(async () => /Branche gardée : c'est la branche de base/.test((await toast()) ?? ''), 15_000, 'message : branche gardée'); assert.ok(await page.locator('#drawer.hidden').count(), 'fiche fermée'); assert.ok(branchExists(origin, 'essai/garde'));
    // sans branche: rien à dire sur elle; workflow au travail: arrêté et supprimé en une fois
    await call('POST', `/api/tasks/${c.id}/launch`, { pipeline: 'demo/lent.yml' }); const live = await until(c.id, (x) => x.live?.runState === 'running', 'dev au travail', 15_000);
    await openTask(c.id); await page.click('#drawer [data-key="tp-more"]'); await page.locator('.tm [role=menuitem]', { hasText: 'Supprimer la tâche' }).click();
    await waitFor(async () => (await page.locator('#confirm-ok').isEnabled()) && /Arrêter et supprimer/.test((await page.locator('#confirm-ok').textContent()) ?? ''), 15_000, 'bouton prêt');
    assert.match((await win.textContent()) ?? '', /Son workflow s'arrête, et ses agents aussi\./); await page.click('#confirm-ok'); await page.waitForSelector('#modal.hidden', { state: 'attached', timeout: 30_000 });
    assert.equal((await call('GET', `/api/pipeline-runs/${live.pipelineRunId}`)).state, 'cancelled');
  });

  it('aucune erreur dans la page', () => {
    assert.deepEqual(errors, []);
  });
});

// Avec un jeton (le déploiement Compose en exige un), une <img src> ne peut pas l'envoyer: les couvertures passent par fetch.
// Elles ne doivent pas toutes partir à l'ouverture du tableau, seulement celles qui approchent de l'écran.
describe('couvertures du tableau quand le hub a un jeton (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  const TOKEN = 'jeton-des-couvertures';
  let t: TestHub; let browser: Browser; let base = ''; let close: () => Promise<void>;
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${base}${path}`, { method, headers: { 'x-hub-token': TOKEN, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev-hub', caps: ['build'], max_parallel: 2 }], token: TOKEN });
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('chargées quand elles approchent de l\'écran (pas toutes d\'un coup), puis en faisant défiler la colonne', async () => {
    const N = 14;
    for (let i = 0; i < N; i++) {
      const x = await call('POST', '/api/tasks', { project: 'demo', title: `Carte ${i}` });
      const r = await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'x-hub-token': TOKEN, 'content-type': 'image/png', 'x-file-name': `c${i}.png` }, body: new Uint8Array(shotPng([i * 15, 80, 160])) });
      const up = await r.json(); assert.ok(r.ok, JSON.stringify(up));
      await call('POST', `/api/tasks/${x.id}/attachments`, { images: [up.id] });
    }
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 700 } });
    await ctx.addInitScript((tk) => sessionStorage.setItem('hubToken', tk), TOKEN);      // le jeton dès le premier chargement
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    const asked = new Set<string>();
    page.on('request', (r) => { if (/\/api\/uploads\/u_/.test(r.url())) asked.add(r.url()); });
    await page.goto(base);
    await openTab(page, 'tasks');
    const list = page.locator('.kb-col[data-status=todo] .kb-list');
    await list.locator('.tk.has-cover').nth(N - 1).waitFor({ state: 'attached' });
    // les couvertures visibles arrivent (avec le jeton: une image « blob: »)…
    await waitFor(() => list.locator('.tk-cover img[src^="blob:"]').count(), 8000, 'couvertures visibles chargées');
    await sleep(1200);
    const first = asked.size;
    // …mais pas les autres
    assert.ok(first >= 1 && first <= N / 2, `${first} couvertures demandées à l'ouverture, sur ${N}`);
    // en faisant défiler la colonne, celles du bas arrivent à leur tour
    await list.evaluate((l) => { l.scrollTop = l.scrollHeight; });
    const last = list.locator('.tk.has-cover').nth(N - 1).locator('.tk-cover img');
    await waitFor(() => last.evaluate((i: HTMLImageElement) => i.src.startsWith('blob:') && i.complete && i.naturalWidth > 0), 8000, 'la dernière couverture chargée après défilement');
    assert.ok(asked.size > first, `${asked.size} couvertures demandées après défilement`);
    assert.deepEqual(errors, []);
  });
});
