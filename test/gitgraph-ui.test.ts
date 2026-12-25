import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, waitFor, branchExists, gitOut, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { PKG_ROOT } from '../src/install.ts';

// L'arbre Git du cockpit, comme le graphe de VS Code, avec deux serveurs DEV: ce qui est sur origin ou pas encore
// (anneaux pointillés, « ↑ », branches à pousser et leur serveur), « Pousser », fusions en anneaux, filtre, couloirs.

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = process.env.SHOTS_DIR || join(PKG_ROOT, 'test-output');          // captures (dossier ignoré par git)
const H = 3600;

describe('arbre Git du cockpit (Playwright + Chrome, deux serveurs DEV)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const now = Math.floor(Date.now() / 1000); let tick = 0;
  // git avec un auteur et une date (dans le passé: l'arbre a une histoire de plusieurs jours)
  const gitAt = (cwd: string, who: string, ago: number, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: 'x@example.test', GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: 'x@example.test',
    GIT_AUTHOR_DATE: `${now - ago + ++tick} +0000`, GIT_COMMITTER_DATE: `${now - ago + tick} +0000` } }).toString().trim();
  const g = (cwd: string, ...a: string[]) => gitAt(cwd, 'hub-test', 0, ...a);
  const ci = (cwd: string, who: string, ago: number, file: string, msg: string) => { writeFileSync(join(cwd, file), `${msg}\n`); g(cwd, 'add', '-A'); gitAt(cwd, who, ago, 'commit', '-qm', msg); };
  const merge = (cwd: string, ago: number, br: string) => gitAt(cwd, 'Alice', ago, 'merge', '--no-ff', '-q', '-m', `Fusion de ${br}`, br);
  // les rangées de l'arbre (message, classes) et le point de chacune (même ordre)
  const rows = () => page.evaluate(() => {
    const dots = [...document.querySelectorAll('#ck-git-body svg.gv-svg circle.gv-dot')];
    return [...document.querySelectorAll('#ck-git-body .gv-row')].map((r, i) => {
      const d = dots[i] as SVGCircleElement; const cs = getComputedStyle(d);
      return { msg: r.querySelector('.gv-msg')?.textContent ?? '', unp: r.classList.contains('unp'), up: !!r.querySelector('.gv-up'),
        label: r.querySelector('.gv-c')?.getAttribute('aria-label') ?? '', cx: Number(d.getAttribute('cx')), dot: d.getAttribute('class') ?? '', fill: cs.fill, stroke: cs.stroke,
        refs: [...r.querySelectorAll('button.gv-ref')].map(b => `${b.classList.contains('sync') ? 'sync' : b.classList.contains('org') ? 'org' : 'loc'}:${b.getAttribute('data-branch')}:${b.querySelectorAll('svg.ico').length}`) };
    });
  });
  const row = async (msg: string) => { const r = (await rows()).find(x => x.msg === msg); assert.ok(r, `rangée « ${msg} »`); return r!; };
  // le nombre de couloirs que le graphe dit (leur écart suit la largeur du panneau); absent: NaN, jamais « 0 couloir »
  const lanes = () => page.evaluate(() => Number(document.querySelector('#ck-git-body svg.gv-svg')!.getAttribute('data-lanes') ?? NaN));
  const LONG = 'feature/tres-longue-branche-de-recherche-avancee-avec-filtres-et-tri-v2';
  /** Un arbre fabriqué (projet « synth »): main, n branches ouvertes en même temps depuis son premier commit (deux
   *  commits chacune, jamais poussées: chacune son couloir jusqu'à main), feat/x1 et feat/x2 au commit de hub/b0 (trois
   *  étiquettes sur une rangée), un nom très long. */
  const synth = (n: number) => {
    const s = (k: string) => k.padEnd(40, '0'); const at = Date.now(); const commits: object[] = []; const branches: object[] = [];
    const msg = (i: number, k: number) => `Étape ${k} de la branche ${i} : recherche, filtres et tri`;
    branches.push({ name: 'main', base: true, local: true, remote: true, sha: s('m1'), remoteSha: s('m1'), at, subject: 'main 1', ahead: 0, behind: 0, node: 'dev1' });
    commits.push({ sha: s('m1'), parents: [s('m0')], author: 'Alice', at: at - 1000, subject: 'Version publiée', pushed: true });
    for (let i = 0; i < n; i++) {
      branches.push({ name: i === 1 ? LONG : `hub/b${i}`, base: false, local: true, remote: false, sha: s(`b${i}t`), at: at - i, subject: msg(i, 1), ahead: 2, behind: 0, node: 'dev1' });
      commits.push({ sha: s(`b${i}t`), parents: [s(`b${i}a`)], author: 'Dev 1', at: at - i * 10, subject: msg(i, 1), pushed: false, nodes: ['dev1'] },
        { sha: s(`b${i}a`), parents: [s('m0')], author: 'Dev 1', at: at - i * 10 - 5, subject: msg(i, 0), pushed: false, nodes: ['dev1'] });
    }
    for (const x of ['feat/x1', 'feat/x2']) branches.push({ name: x, base: false, local: true, remote: false, sha: s('b0t'), at: at - 50, subject: msg(0, 1), ahead: 2, behind: 0, node: 'dev1' });
    commits.push({ sha: s('m0'), parents: [], author: 'Alice', at: at - 99_000, subject: 'init', pushed: true });
    return { node: 'dev1', nodes: ['dev1'], base: 'origin/main', warn: null, branches, commits, at };
  };
  /** Le panneau Git de l'arbre fabriqué (n branches), dessiné dans un cadre de w px de large posé sur la page: ce qu'il
   *  montre. squeezed: les messages qui montrent moins de 48 px (7 caractères environ) sans être plus courts. */
  const synthPanel = (w: number, n = 20) => page.evaluate(async ({ d, w, mods }) => {
    // les modules de la page (chemins passés en argument: tsc ne cherche pas à les résoudre côté Node)
    const [core, gv] = await Promise.all(mods.map(m => import(m)));
    core.S.git.synth = { data: d, at: Date.now(), error: null };
    document.querySelector('#synth-host')?.remove();
    const host = document.createElement('div'); host.id = 'synth-host';
    // sans barre de défilement (sa largeur dépend du système): la place mesurée est exactement w − 24 px
    for (const [k, v] of Object.entries({ position: 'fixed', left: '0', top: '0', width: `${w}px`, height: '640px', overflow: 'hidden', padding: '10px 12px', 'box-sizing': 'border-box', background: 'var(--panel)', 'z-index': '30' })) host.style.setProperty(k, v);
    document.body.append(host); gv.renderGitPanel(host, 'synth', { compact: true });
    const svg = host.querySelector('svg.gv-svg')!; const rows = [...host.querySelectorAll('.gv-row')];
    const three = rows.find(r => r.querySelector('.gv-msg')!.textContent === 'Étape 1 de la branche 0 : recherche, filtres et tri')!;
    const msgs = rows.map(r => r.querySelector('.gv-msg') as HTMLElement);
    return { lanes: Number(svg.getAttribute('data-lanes')), lw: Number(svg.getAttribute('data-lw')), svgW: Number(svg.getAttribute('width')), r: Number(svg.querySelector('circle.gv-dot')!.getAttribute('r')),
      pills: three.querySelectorAll('button.gv-ref').length, more: three.querySelector('.gv-more')?.textContent ?? null, unp: host.querySelectorAll('.gv-unp-i').length,
      unpMore: host.querySelector('.gv-unp-more')?.textContent ?? null, squeezed: msgs.filter(m => m.clientWidth < Math.min(m.scrollWidth, 48)).map(m => `${m.textContent} (${m.clientWidth} px)`) };
  }, { d: synth(n), w, mods: ['/core.js', '/gitview.js'] });
  /** Retire le cadre de l'arbre fabriqué, même quand une vérification a échoué (il couvrirait le cockpit des tests suivants). */
  const dropSynth = () => page.evaluate(() => document.querySelector('#synth-host')?.remove());

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev1', caps: ['build'], max_parallel: 2 }, { id: 'dev2', caps: ['build'], max_parallel: 2 }] });
    // dernière santé connue: les deux serveurs ont le dépôt (l'arbre les lit tous les deux)
    for (const id of ['dev1', 'dev2']) t.hub.db.run('INSERT INTO nodes(id, last_health) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET last_health=excluded.last_health', id, JSON.stringify({ repos: { demo: 'ok' } }));
    // origin: main avec deux branches fusionnées (fusions --no-ff), une branche ouverte, un correctif seulement sur origin
    const seed = join(t.sb.root, 'seed', 'demo');
    ci(seed, 'Alice', 80 * H, 'index.html', 'Page d\'accueil');
    g(seed, 'checkout', '-qb', 'feat/contact'); ci(seed, 'Dev 1', 70 * H, 'contact.html', 'Formulaire de contact'); ci(seed, 'Dev 1', 69 * H, 'contact.js', 'Validation du formulaire');
    g(seed, 'checkout', '-q', 'main'); ci(seed, 'Alice', 66 * H, 'style.css', 'Couleurs du thème'); merge(seed, 60 * H, 'feat/contact');
    g(seed, 'checkout', '-qb', 'feat/galerie'); ci(seed, 'Dev 2', 50 * H, 'galerie.html', 'Galerie d\'images');
    g(seed, 'checkout', '-q', 'main'); merge(seed, 40 * H, 'feat/galerie');
    g(seed, 'checkout', '-qb', 'feat/menu'); ci(seed, 'Dev 1', 30 * H, 'menu.html', 'Menu mobile'); ci(seed, 'Dev 1', 28 * H, 'menu.css', 'Menu : animation');
    g(seed, 'checkout', '-q', 'main'); ci(seed, 'Alice', 20 * H, 'footer.html', 'Pied de page');
    g(seed, 'checkout', '-qb', 'fix/typo'); ci(seed, 'Testeur 1', 6 * H, 'footer.html', 'Faute de frappe');
    g(seed, 'checkout', '-q', 'main');
    g(seed, 'push', '-q', 'origin', 'main', 'feat/contact', 'feat/galerie', 'feat/menu', 'fix/typo');
    // dev1: une branche poussée puis un commit de plus (↑1); dev2: la branche d'un agent, deux commits, jamais poussée
    const w1 = t.sb.work('dev1', 'demo'); const w2 = t.sb.work('dev2', 'demo');
    g(w1, 'fetch', '-q', 'origin'); g(w1, 'checkout', '-qb', 'feat/recherche', 'origin/main');
    ci(w1, 'Dev 1', 4 * H, 'search.html', 'Recherche'); g(w1, 'push', '-q', '-u', 'origin', 'feat/recherche');
    ci(w1, 'Dev 1', 3000, 'search.js', 'Recherche : filtre'); g(w1, 'checkout', '-q', '--detach', 'origin/main');
    g(w2, 'fetch', '-q', 'origin'); g(w2, 'checkout', '-qb', 'hub/r_7f3a2b1c', 'origin/main');
    ci(w2, 'Dev 2', 1500, 'about.html', 'Page « À propos »'); ci(w2, 'Dev 2', 500, 'about.css', 'À propos : mise en page'); g(w2, 'checkout', '-q', '--detach', 'origin/main');

    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    mkdirSync(SHOTS, { recursive: true });
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('les deux serveurs lus: les branches pas encore poussées, chacune avec son serveur et « Pousser »', async () => {
    await page.goto(base);
    await page.waitForSelector('#ck-git-body .gv-row', { timeout: 30_000 });
    assert.match((await page.locator('#ck-git-body .gv-src').textContent()) ?? '', /lu sur dev1, dev2/);
    const sum = page.locator('#ck-git-body .gv-unp');
    assert.match((await sum.locator('.gv-unp-h').textContent()) ?? '', /^↑2 branches pas encore poussées :/);
    const items = await sum.locator('.gv-unp-i').evaluateAll(els => els.map(e => [...e.children].map(c => (c.textContent ?? '').trim()).join(' ')));
    assert.deepEqual(items, ['hub/r_7f3a2b1c ↑2 (dev2) Pousser', 'feat/recherche ↑1 (dev1) Pousser']);
    assert.equal(await sum.locator('button.gv-push[data-key="git-push-hub/r_7f3a2b1c"]').getAttribute('aria-label'), 'Pousser hub/r_7f3a2b1c sur origin depuis dev2');
    // la légende dit ce que veulent dire les points et le nuage
    assert.match((await page.locator('#ck-git-body .gv-legend').textContent()) ?? '', /sur origin\s*pas encore poussé\s*origin/);
    await page.locator('section.ck-git').screenshot({ path: join(SHOTS, 'gitgraph-1-dark.png') });
  });

  it('chaque commit pas encore poussé: anneau pointillé, « ↑ » devant le message, et où il est; les autres sur origin', async () => {
    const r = await rows();
    const unpushed = r.filter(x => x.unp).map(x => x.msg);
    assert.deepEqual(unpushed.sort(), ['Page « À propos »', 'Recherche : filtre', 'À propos : mise en page'].sort());
    for (const x of r) {
      assert.equal(x.up, x.unp, `« ↑ » sur ${x.msg}`); assert.equal(/\bunpushed\b/.test(x.dot), x.unp, `anneau pointillé sur ${x.msg}`);
      assert.match(x.label, x.unp ? /pas encore poussé sur origin \(seulement sur dev[12]\)/ : /, sur origin/, x.msg);
    }
    assert.match((await row('À propos : mise en page')).label, /seulement sur dev2/);
    assert.match((await row('Recherche : filtre')).label, /seulement sur dev1/);
    // la bulle au survol: message, sha, auteur, état
    await page.locator('#ck-git-body .gv-row', { hasText: 'À propos : mise en page' }).locator('.gv-msg').hover();
    await page.waitForSelector('.gv-tip.on');
    const tip = (await page.locator('.gv-tip').textContent()) ?? '';
    assert.match(tip, /À propos : mise en page/); assert.match(tip, /Dev 2/); assert.match(tip, /[0-9a-f]{7}/);
    assert.match(tip, /Pas encore poussé sur origin \(seulement sur dev2\)/);
    await page.mouse.move(2, 2); await waitFor(async () => !(await page.locator('.gv-tip.on').count()), 3000, 'bulle fermée');
  });

  it('étiquettes: ⑂ locale (avance ↑), ☁ origin, une seule avec les deux quand elles sont au même commit', async () => {
    assert.deepEqual((await row('À propos : mise en page')).refs, ['loc:hub/r_7f3a2b1c:1']);
    assert.deepEqual((await row('Recherche : filtre')).refs, ['loc:feat/recherche:1']);
    assert.deepEqual((await row('Recherche')).refs, ['org:feat/recherche:1'], 'origin, en retard d\'un commit sur la copie de dev1');
    assert.deepEqual((await row('Menu : animation')).refs, ['org:feat/menu:1'], 'seulement sur origin');
    assert.deepEqual((await row('Pied de page')).refs, ['org:main:1'], 'main: le clone des serveurs ne fait que retarder, pas montré');
    const pill = page.locator('#ck-git-body button.gv-ref.loc[data-branch="hub/r_7f3a2b1c"]');
    assert.match((await pill.textContent()) ?? '', /↑2/);
    assert.match((await pill.getAttribute('aria-label')) ?? '', /Seulement sur dev2 : pas encore poussée sur origin \(2 commits\)/);
  });

  it('fusions en anneaux (creux); main tout droit dans le premier couloir; peu de couloirs malgré les branches fusionnées', async () => {
    const r = await rows();
    const merges = r.filter(x => x.msg.startsWith('Fusion de'));
    assert.equal(merges.length, 2);
    for (const m of merges) {
      assert.match(m.dot, /\bmerge\b/);
      assert.notEqual(m.fill, m.stroke, `${m.msg}: anneau creux (fond du panneau, contour de la couleur de sa ligne)`);
    }
    const plain = await row('Couleurs du thème'); assert.equal(plain.fill, plain.stroke, 'un commit ordinaire: point plein');
    for (const m of ['Pied de page', 'Fusion de feat/galerie', 'Fusion de feat/contact', 'Couleurs du thème', 'Page d\'accueil', 'init'])
      assert.equal((await row(m)).cx, 8, `${m}: main dans le couloir 0`);
    // une branche fusionnée reprend le couloir libre le plus à gauche: le 1
    for (const m of ['Galerie d\'images', 'Validation du formulaire', 'Formulaire de contact']) assert.equal((await row(m)).cx, 20, `${m}: couloir 1`);
    assert.ok(await lanes() <= 5, `couloirs: ${await lanes()}`);
  });

  it('filtre: une branche et sa base; « Toutes les branches » remet tout', async () => {
    const all = (await rows()).length;
    await page.selectOption('#ck-git-body select.gv-filter', 'feat/menu');
    try {
      await waitFor(async () => (await rows()).length < all, 5000, 'arbre filtré');
      const msgs = (await rows()).map(x => x.msg);
      // ses ancêtres (dont ce que main avait fusionné avant elle) et la ligne de main; pas les autres branches
      for (const m of ['Menu : animation', 'Menu mobile', 'Pied de page', 'Fusion de feat/galerie', 'Galerie d\'images', 'init']) assert.ok(msgs.includes(m), `${m} montré`);
      for (const m of ['À propos : mise en page', 'Page « À propos »', 'Recherche : filtre', 'Recherche', 'Faute de frappe']) assert.ok(!msgs.includes(m), `${m} caché`);
      assert.ok(await lanes() <= 2, 'deux couloirs: la base et la branche');
    } finally {
      // tout l'arbre de nouveau, même si une vérification échoue: les tests suivants le lisent en entier
      await page.selectOption('#ck-git-body select.gv-filter', '');
    }
    await waitFor(async () => (await rows()).length === all, 5000, 'tout l\'arbre');
  });

  it('la largeur réelle du panneau, pas « compact »: étroit, couloirs resserrés et une étiquette par rangée; large, 12 px et tout', async () => {
    // 21 lignes ouvertes en même temps. Le cockpit passe toujours « compact », agrandi compris: le graphe restait à 6 px
    // (plus étroit qu'un point), 2 étiquettes et 2 branches à pousser quelle que soit la place, les messages à 24 px
    try {
      const narrow = await synthPanel(335);
      assert.deepEqual([narrow.lanes, narrow.lw, narrow.r], [21, 4, 2], 'resserré, points plus petits que leur couloir');
      assert.ok(narrow.svgW <= 311 / 3 + 1, `le graphe garde le tiers de la largeur (${narrow.svgW} px)`);
      assert.deepEqual([narrow.pills, narrow.more, narrow.unp, narrow.unpMore], [1, '+2', 2, '+ 20 autres']);
      assert.deepEqual(narrow.squeezed, [], 'chaque message lisible (au moins 48 px)');
      const wide = await synthPanel(1150);
      assert.deepEqual([wide.lanes, wide.lw, wide.r, wide.svgW], [21, 12, 3.5, 16 + 20 * 12], '12 px, points entiers');
      assert.deepEqual([wide.pills, wide.more, wide.unp, wide.unpMore], [3, null, 6, '+ 16 autres']);
      assert.deepEqual(wide.squeezed, []);
      const mid = await synthPanel(644);
      assert.deepEqual([mid.lw, mid.pills, mid.unp], [9, 2, 4], 'entre les deux (le panneau de la fenêtre de 900 px)');
    } finally { await dropSynth(); }
  });

  it('un nom de branche très long: coupé au début dans l\'étiquette, entier dans sa bulle (survol)', async () => {
    try {
      await synthPanel(335);
      const pill = page.locator(`#synth-host button.gv-ref[data-branch="${LONG}"]`);
      const cut = await pill.locator('.n').evaluate(n => [n.scrollWidth, n.clientWidth]);
      assert.ok(cut[0]! > cut[1]!, 'l\'étiquette de la rangée le coupe');
      await pill.hover(); await page.waitForSelector('.gv-tip.on');
      const card = await page.locator('.gv-tip.on .gv-ref .n').evaluate(n => ({ text: n.textContent, full: n.scrollWidth, shown: n.clientWidth }));
      assert.equal(card.text, LONG);
      assert.ok(card.full <= card.shown + 1, `la bulle le montre en entier (${card.shown} px sur ${card.full})`);
      await page.locator('.gv-tip.on').screenshot({ path: join(SHOTS, 'gitgraph-8-nom-long-dark.png') });
    } finally {
      await page.mouse.move(2, 700); await waitFor(async () => !(await page.locator('.gv-tip.on').count()), 3000, 'bulle fermée');
      await dropSynth();
    }
  });

  it('au clavier: une tabulation pour l\'arbre, flèches pour les commits et leurs étiquettes, Entrée: les changements de la branche', async () => {
    await page.locator('#ck-git-body .gv-c[tabindex="0"]').focus();
    assert.equal(await page.locator('#ck-git-body .gv-c[tabindex="0"]').count(), 1, 'un seul commit dans l\'ordre de tabulation');
    const first = await page.evaluate(() => document.activeElement?.closest('.gv-row')?.querySelector('.gv-msg')?.textContent);
    await page.keyboard.press('ArrowDown');
    const second = await page.evaluate(() => document.activeElement?.closest('.gv-row')?.querySelector('.gv-msg')?.textContent);
    assert.notEqual(second, first);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('tabindex')), '0', 'le commit suivi prend la tabulation');
    await page.waitForSelector('.gv-tip.on');                                 // la bulle suit le clavier aussi
    await page.keyboard.press('Home');
    assert.equal(await page.evaluate(() => document.activeElement?.closest('.gv-row')?.querySelector('.gv-msg')?.textContent), 'À propos : mise en page');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-branch')), 'hub/r_7f3a2b1c', 'flèche droite: son étiquette');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.modal-card.dv');
    assert.match((await page.locator('.modal-card.dv .dv-h').textContent()) ?? '', /hub\/r_7f3a2b1c.*↑2 pas encore poussés · dev2/);
    await waitFor(async () => /about\.css/.test((await page.locator('.modal-card.dv .dv-files').textContent().catch(() => '')) ?? ''), 15_000, 'diff lu sur dev2');
    await page.keyboard.press('Escape');
    await waitFor(async () => !(await page.locator('.modal-card.dv').count()), 5000, 'fenêtre fermée');
  });

  it('un clic sur une étiquette montre toujours ses changements, même quand sa branche est déjà choisie (par un de ses commits, par un premier clic)', async () => {
    // avant: un commit choisissait sa branche, et le clic suivant sur son étiquette ne faisait que la relâcher (rien ne s'ouvrait)
    const modal = page.locator('.modal-card.dv');
    const opened = async (what: string) => {
      await modal.waitFor({ timeout: 5000 }).catch(() => assert.fail(`${what} : la fenêtre des changements ne s'ouvre pas`));
      try { assert.match((await modal.locator('.dv-h').textContent()) ?? '', /feat\/recherche/, what); }
      finally { await page.keyboard.press('Escape'); await waitFor(async () => !(await modal.count()), 5000, 'fenêtre fermée'); }
    };
    await page.locator('#ck-git-body .gv-row', { hasText: 'Recherche : filtre' }).locator('.gv-msg').click(); await opened('clic sur un commit de feat/recherche');
    assert.ok((await page.locator('#ck-git-body .gv-row.sel').count()) > 0, 'le commit a choisi sa branche (ses rangées en surbrillance)');
    const pill = page.locator('#ck-git-body button.gv-ref[data-branch="feat/recherche"]').first();
    await pill.click(); await opened('clic sur l\'étiquette de la branche déjà choisie');
    await pill.click(); await opened('second clic sur la même étiquette');
    assert.equal(await pill.getAttribute('aria-current'), 'true', 'toujours choisie');
    assert.equal(await page.locator('#ck-git-body button.gv-ref[aria-pressed]').count(), 0, 'pas un interrupteur');
    assert.ok((await page.locator('#ck-git-body .gv-row.sel').count()) > 0, 'ses rangées toujours en surbrillance');
    // au clavier: Entrée sur l'étiquette, Échap (le focus revient sur elle), Entrée encore
    await pill.focus(); await page.keyboard.press('Enter'); await opened('Entrée sur l\'étiquette');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-key')), 'gvr-loc-feat/recherche', 'le focus revient sur l\'étiquette');
    await page.keyboard.press('Enter'); await opened('Entrée encore sur la même étiquette');
  });

  it('« Pousser »: confirmé, poussé depuis dev2 (le serveur qui a la branche); l\'étiquette devient ⑂☁ à jour', async () => {
    await page.locator('#ck-git-body button.gv-push[data-key="git-push-hub/r_7f3a2b1c"]').click();
    await page.waitForSelector('#confirm-ok');
    assert.match((await page.locator('.box').textContent()) ?? '', /2 commits partent de dev2 vers origin/);
    await page.click('#confirm-ok');
    await waitFor(async () => /depuis dev2/.test((await page.locator('#toast').textContent()) ?? ''), 20_000, 'toast « poussée depuis dev2 »');
    await waitFor(async () => (await row('À propos : mise en page')).refs.join() === 'sync:hub/r_7f3a2b1c:2', 20_000, 'étiquette ⑂☁');
    assert.ok(branchExists(t.sb.origin('demo'), 'hub/r_7f3a2b1c'), 'sur origin');
    assert.equal(gitOut(t.sb.origin('demo'), 'log', '-1', '--format=%s', 'hub/r_7f3a2b1c'), 'À propos : mise en page');
    for (const m of ['À propos : mise en page', 'Page « À propos »']) { const x = await row(m); assert.equal(x.unp, false, m); assert.match(x.dot, /^gv-dot gv-c\d$/, m); }
    assert.match((await page.locator('#ck-git-body .gv-unp-h').textContent()) ?? '', /^↑1 branche pas encore poussée :/);
    assert.equal(await page.locator('#ck-git-body button.gv-push').count(), 1);
    await page.locator('section.ck-git').screenshot({ path: join(SHOTS, 'gitgraph-2-pousse-dark.png') });
  });

  it('un serveur qui ne répond plus: l\'arbre de l\'autre, avec un avertissement en français', async () => {
    const entry = join(t.sb.root, 'nodes', 'dev2', 'hub', 'bin', 'entry.sh'); const keep = readFileSync(entry, 'utf8');
    writeFileSync(entry, '#!/usr/bin/env bash\necho "connexion refusée" >&2\nexit 255\n');
    try {
      await page.locator('#ck-git-body button[data-key="git-refresh"]').click();
      await page.waitForSelector('#ck-git-body .gv-warn', { timeout: 20_000 });
      assert.match((await page.locator('#ck-git-body .gv-warn').textContent()) ?? '', /dev2 ne répond pas \(connexion refusée\) : ses branches locales ne sont pas montrées/);
      assert.match((await page.locator('#ck-git-body .gv-src').textContent()) ?? '', /lu sur dev1(?!,)/);
      assert.ok((await rows()).some(x => x.msg === 'Recherche : filtre'), 'les branches de dev1 restent');
    } finally { writeFileSync(entry, keep); }
    await page.locator('#ck-git-body button[data-key="git-refresh"]').click();
    await waitFor(async () => !(await page.locator('#ck-git-body .gv-warn').count()), 20_000, 'avertissement parti');
  });

  it('thème clair: lisible, mêmes marques; aucune erreur dans la page (CSP comprise)', async () => {
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    const r = await row('Recherche : filtre');
    assert.notEqual(r.fill, r.stroke, 'pas encore poussé: anneau creux en clair aussi');
    await page.locator('section.ck-git').screenshot({ path: join(SHOTS, 'gitgraph-3-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    assert.deepEqual(errors, []);
  });

  it('panneau agrandi puis rétabli: redessiné à sa largeur (toutes les étiquettes d\'un commit, puis une et « +2 »)', async () => {
    // deux branches créées depuis le hub: elles partent du dernier commit de main, qui porte alors trois étiquettes
    for (const name of ['feat/a1', 'feat/a2']) {
      const r = await fetch(`${base}/api/git/demo/branch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
      assert.equal(r.status, 200, await r.text());
    }
    await page.locator('#ck-git-body button[data-key="git-refresh"]').click();
    const tips = () => page.locator('#ck-git-body .gv-row', { hasText: 'Pied de page' }).evaluate(r => ({ pills: [...r.querySelectorAll('button.gv-ref')].map(b => b.getAttribute('data-branch')), more: r.querySelector('.gv-more')?.textContent ?? null }));
    await waitFor(async () => (await tips()).more === '+2', 20_000, 'une étiquette et « +2 » dans le panneau étroit');
    assert.deepEqual((await tips()).pills, ['main']);
    await page.locator('section.ck-git .lights .lt.g').click();
    await waitFor(async () => (await tips()).pills.length === 3, 10_000, 'les trois étiquettes, panneau agrandi');
    const big = await tips();
    assert.deepEqual([big.pills[0], [...big.pills].sort(), big.more], ['main', ['feat/a1', 'feat/a2', 'main'], null], 'la base d\'abord, puis les deux branches');
    await page.locator('section.ck-git').screenshot({ path: join(SHOTS, 'gitgraph-9-agrandi-dark.png') });
    await page.keyboard.press('Escape');
    await waitFor(async () => (await tips()).more === '+2', 10_000, 'rétabli: de nouveau une étiquette et « +2 »');
    assert.deepEqual(errors, []);
  });

  it('supprimer des branches: cochées dans le panneau (ce qu\'on perd, puis confirmer), ou depuis la fenêtre d\'une branche', async () => {
    const origin = t.sb.origin('demo'); await page.goto(base); await page.waitForSelector('#ck-git-body .gv-row', { timeout: 30_000 }); const win = page.locator('#modal .bdrop'); const box = (b: string) => win.locator(`input[data-branch="${b}"]`);
    const said = (re: RegExp, what: string) => waitFor(async () => re.test((await page.locator('#toast').textContent()) ?? ''), 15_000, what);
    await page.click('#ck-git-body [data-key="git-drop"]'); await win.waitFor(); assert.equal(await box('main').count(), 0, 'la base n\'est pas proposée'); assert.equal(await page.locator('#bdrop-next').isDisabled(), true);
    await box('feat/contact').check(); await box('feat/menu').check(); assert.equal(await page.locator('#bdrop-next').textContent(), 'Continuer (2)'); await page.locator('.bdrop').screenshot({ path: join(SHOTS, 'gitdrop-1-choix.png') });
    await page.click('#bdrop-next'); await win.locator('.pdel-sec.gone').waitFor({ timeout: 20_000 }); const txt = (await win.textContent()) ?? '';
    assert.match(txt, /feat\/contact\s*Aucun travail à elle : rien ne se perd\./); assert.match(txt, /feat\/menu\s*Tu perds 2 commits pas encore fusionnés\./); await page.locator('.bdrop').screenshot({ path: join(SHOTS, 'gitdrop-2-perte.png') });
    // « Retour » garde le choix; Échap ne supprime rien
    await page.click('#bdrop-back'); assert.equal(await box('feat/menu').isChecked(), true); await page.keyboard.press('Escape'); assert.ok(branchExists(origin, 'feat/menu') && branchExists(origin, 'feat/contact'));
    await page.click('#ck-git-body [data-key="git-drop"]'); await box('feat/contact').check(); await box('feat/menu').check(); await page.click('#bdrop-next'); await page.click('#confirm-ok', { timeout: 20_000 });
    await said(/^2 branches supprimées\.$/, 'message'); assert.ok(!branchExists(origin, 'feat/menu') && !branchExists(origin, 'feat/contact') && branchExists(origin, 'main'));
    await waitFor(async () => !(await rows()).some(r => r.refs.some(x => x.includes('feat/menu'))), 15_000, 'parties de l\'arbre');
    // une seule, depuis sa fenêtre
    await page.click('#ck-git-body button.gv-ref[data-branch="fix/typo"]'); await page.click('#modal [data-key="dv-drop"]'); await win.locator('.pdel-sec.gone').waitFor({ timeout: 20_000 }); assert.match((await win.textContent()) ?? '', /Supprimer cette branche \?.*Tu perds 1 commit pas encore fusionné\./s);
    await page.click('#confirm-ok'); await said(/^Branche fix\/typo supprimée\.$/, 'message, une seule'); assert.ok(!branchExists(origin, 'fix/typo')); assert.deepEqual(errors, []);
  });
  it('supprimer des branches, sur téléphone: un nom long prend sa hauteur, jamais par-dessus la ligne voisine', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
    try {
      const p = await ctx.newPage(); await p.goto(base); await p.waitForFunction(() => !!(window as unknown as { __hub?: unknown }).__hub);
      await p.evaluate(async ({ d, mods }) => { const [core, gv] = await Promise.all(mods.map(m => import(m))); core.S.git.synth = { data: d, at: Date.now(), error: null }; gv.dropDialog('synth'); }, { d: synth(20), mods: ['/core.js', '/gitview.js'] });
      await p.locator(`.bdrop input[data-branch="${LONG}"]`).waitFor();
      const r = await p.evaluate(() => [...document.querySelectorAll('.bdrop-row')].map(x => ({ h: x.clientHeight, need: x.scrollHeight, text: x.querySelector('.pdel-li')!.getBoundingClientRect().height })));
      assert.ok(r.length > 20, `${r.length} lignes`); assert.deepEqual(r.filter(x => x.need > x.h + 1 || x.text > x.h), []); assert.ok(r.every(x => x.h >= 44), 'assez haut pour le doigt');
    } finally { await ctx.close(); }
  });
});

// La même branche sur deux serveurs à deux commits différents (chaque copie montrée, poussée de son serveur), et les
// branches qui ne se poussent pas d'ici: copie divergée d'origin, nom refusé par le hub, branche fusionnée puis supprimée.
describe('arbre Git: copies d\'une branche sur deux serveurs, ce qui ne se pousse pas d\'ici (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const errors: string[] = [];
  const now = Math.floor(Date.now() / 1000); let tick = 0;
  const gitAt = (cwd: string, who: string, ago: number, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: 'x@example.test', GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: 'x@example.test',
    GIT_AUTHOR_DATE: `${now - ago + ++tick} +0000`, GIT_COMMITTER_DATE: `${now - ago + tick} +0000` } }).toString().trim();
  const g = (cwd: string, ...a: string[]) => gitAt(cwd, 'hub-test', 0, ...a);
  const ci = (cwd: string, who: string, ago: number, file: string, msg: string) => { writeFileSync(join(cwd, file), `${msg}\n`); g(cwd, 'add', '-A'); gitAt(cwd, who, ago, 'commit', '-qm', msg); };
  const B = '#ck-git-body';
  /** les étiquettes d'une rangée: sorte, branche, clé, nom lu */
  const pills = (msg: string) => page.locator(`${B} .gv-row`, { hasText: msg }).locator('button.gv-ref').evaluateAll(els => els.map(b => ({
    kind: b.classList.contains('sync') ? 'sync' : b.classList.contains('org') ? 'org' : 'loc', branch: b.getAttribute('data-branch'), key: b.getAttribute('data-key'), label: b.getAttribute('aria-label') ?? '' })));
  /** les lignes de « pas encore poussées » (dépliées), texte de chaque élément */
  const summary = async () => {
    const more = page.locator(`${B} [data-key="git-unp-more"][aria-expanded="false"]`); if (await more.count()) await more.click();
    return page.locator(`${B} .gv-unp-i`).evaluateAll(els => els.map(e => [...e.children].map(c => (c.textContent ?? '').trim()).join(' ')));
  };
  const diffOf = async (msg: string) => {
    await page.locator(`${B} .gv-row`, { hasText: msg }).locator('.gv-msg').click();
    await page.waitForSelector('.modal-card.dv');
    await waitFor(async () => !/Lecture des changements/.test((await page.locator('.modal-card.dv .dv-body').textContent()) ?? ''), 15_000, 'diff lu');
    return { head: (await page.locator('.modal-card.dv .dv-h').textContent()) ?? '', files: await page.locator('.modal-card.dv .dv-f .mono').allTextContents() };
  };
  const shut = async () => { await page.keyboard.press('Escape'); await waitFor(async () => !(await page.locator('.modal-card.dv').count()), 5000, 'fenêtre fermée'); };

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev1', caps: ['build'], max_parallel: 2 }, { id: 'dev2', caps: ['build'], max_parallel: 2 }] });
    for (const id of ['dev1', 'dev2']) t.hub.db.run('INSERT INTO nodes(id, last_health) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET last_health=excluded.last_health', id, JSON.stringify({ repos: { demo: 'ok' } }));
    const seed = join(t.sb.root, 'seed', 'demo'); const w1 = t.sb.work('dev1', 'demo'); const w2 = t.sb.work('dev2', 'demo');
    ci(seed, 'Alice', 50 * H, 'a.txt', 'Accueil');
    g(seed, 'checkout', '-qb', 'feat/x'); ci(seed, 'Alice', 40 * H, 'x.txt', 'x base'); g(seed, 'checkout', '-q', 'main');
    g(seed, 'push', '-q', 'origin', 'main', 'feat/x');
    for (const w of [w1, w2]) g(w, 'fetch', '-q', 'origin');
    // feat/old: dev1 a la version d'avant, origin une suite poussée d'ailleurs: ↓1, rien à pousser depuis dev1
    g(seed, 'checkout', '-qb', 'feat/old', 'main'); ci(seed, 'Alice', 45 * H, 'old.txt', 'old v1'); g(seed, 'push', '-q', 'origin', 'feat/old');
    g(w1, 'fetch', '-q', 'origin'); g(w1, 'branch', '-q', 'feat/old', 'origin/feat/old');
    ci(seed, 'Alice', 44 * H, 'old2.txt', 'old v2'); g(seed, 'push', '-q', 'origin', 'feat/old'); g(seed, 'checkout', '-q', 'main');
    // feat/x travaillée sur les deux serveurs, un commit chacun, aucun poussé
    g(w1, 'checkout', '-qb', 'feat/x', 'origin/feat/x'); ci(w1, 'Dev 1', 3 * H, 'x1-from-dev1.txt', 'x travail dev1'); g(w1, 'checkout', '-q', '--detach');
    g(w2, 'checkout', '-qb', 'feat/x', 'origin/feat/x'); ci(w2, 'Dev 2', 2 * H, 'x2-from-dev2.txt', 'x travail dev2'); g(w2, 'checkout', '-q', '--detach');
    // feat/amend poussée puis amendée sur dev1: ↑1 ↓1, origin refuserait son push
    g(w1, 'checkout', '-qb', 'feat/amend', 'origin/main'); ci(w1, 'Dev 1', 30 * H, 'am.txt', 'amend v1'); g(w1, 'push', '-q', 'origin', 'feat/amend');
    gitAt(w1, 'Dev 1', 29 * H, 'commit', '-q', '--amend', '-m', 'amend v2'); g(w1, 'checkout', '-q', '--detach');
    // feat/m fusionnée dans main sur origin puis supprimée d'origin (pull request fusionnée): dev1 garde sa copie
    g(w1, 'checkout', '-qb', 'feat/m', 'origin/main'); ci(w1, 'Dev 1', 20 * H, 'm.txt', 'travail de feat/m'); g(w1, 'push', '-q', 'origin', 'feat/m'); g(w1, 'checkout', '-q', '--detach');
    g(seed, 'fetch', '-q', 'origin'); gitAt(seed, 'Alice', 10 * H, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #1 from feat/m', 'origin/feat/m');
    g(seed, 'push', '-q', 'origin', 'main'); g(seed, 'push', '-q', 'origin', '--delete', 'feat/m');
    // un nom que le hub ne pousse pas (accents): il se pousse depuis son serveur
    g(w2, 'checkout', '-qb', 'hub/été', 'origin/main'); ci(w2, 'Dev 2', 1 * H, 'ete.txt', 'travail de l\'été'); g(w2, 'checkout', '-q', '--detach');

    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    mkdirSync(SHOTS, { recursive: true });
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    await page.goto(base);
    await page.waitForSelector(`${B} .gv-row`, { timeout: 30_000 });
  });
  after(async () => { await browser?.close(); await close?.(); await t?.close(); });

  it('feat/x à deux commits sur dev1 et dev2: une étiquette par copie, une ligne « Pousser » par serveur', async () => {
    const one = await pills('x travail dev1'); const two = await pills('x travail dev2');
    assert.deepEqual(one.map(p => [p.kind, p.branch, p.key]), [['loc', 'feat/x', 'gvr-loc-feat/x@dev1']]);
    assert.deepEqual(two.map(p => [p.kind, p.branch, p.key]), [['loc', 'feat/x', 'gvr-loc-feat/x@dev2']]);
    assert.match(one[0]!.label, /Sur dev1 : ↑1 pas encore poussé par rapport à origin\. Autre copie sur dev2 : ↑1\./);
    assert.match(two[0]!.label, /Sur dev2 : ↑1 pas encore poussé par rapport à origin\. Autre copie sur dev1 : ↑1\./);
    assert.deepEqual((await pills('x base')).map(p => [p.kind, p.label.replace(/^.*Sur origin\. /, '')]), [['org', 'La copie de dev1 est ailleurs : ↑1 ; La copie de dev2 est ailleurs : ↑1.']]);
    assert.match((await page.locator(`${B} .gv-unp-h`).textContent()) ?? '', /^↑3 branches pas encore poussées :/, 'trois noms (feat/x compté une fois)');
    const items = await summary();
    for (const s of ['feat/x ↑1 (dev1) Pousser', 'feat/x ↑1 (dev2) Pousser']) assert.ok(items.includes(s), `« ${s} » dans ${JSON.stringify(items)}`);
    for (const n of ['dev1', 'dev2']) assert.equal(await page.locator(`${B} button.gv-push[data-key="git-push-feat/x@${n}"]`).getAttribute('aria-label'), `Pousser feat/x sur origin depuis ${n}`);
    await page.locator('section.ck-git').screenshot({ path: join(SHOTS, 'gitgraph-4-copies-dark.png') });
  });

  it('clic sur le commit qui n\'est que sur dev1: les changements de la copie de dev1 (pas ceux de dev2)', async () => {
    const d1 = await diffOf('x travail dev1');
    assert.match(d1.head, /feat\/x.*↑1 pas encore poussé · dev1/);
    assert.ok(d1.files.includes('x1-from-dev1.txt') && !d1.files.includes('x2-from-dev2.txt'), JSON.stringify(d1.files));
    await page.locator('.modal-card.dv').screenshot({ path: join(SHOTS, 'gitgraph-5-diff-dev1-dark.png') });
    await shut();
    const d2 = await diffOf('x travail dev2');
    assert.match(d2.head, /feat\/x.*↑1 pas encore poussé · dev2/);
    assert.ok(d2.files.includes('x2-from-dev2.txt') && !d2.files.includes('x1-from-dev1.txt'), JSON.stringify(d2.files));
    await shut();
  });

  it('copie divergée d\'origin (amendée) ou nom refusé par le hub: la raison à la place de « Pousser »; Push grisé dans la fenêtre', async () => {
    const items = await summary();
    assert.ok(items.includes('feat/amend ↑1 ↓1 (dev1) divergée d\'origin'), JSON.stringify(items));
    assert.ok(items.includes('hub/été ↑1 (dev2) nom refusé par le hub'), JSON.stringify(items));
    assert.equal(await page.locator(`${B} button.gv-push[data-key^="git-push-feat/amend"], ${B} button.gv-push[data-key^="git-push-hub/été"]`).count(), 0);
    assert.match((await page.locator(`${B} .gv-unp-i`, { hasText: 'feat/amend' }).locator('.gv-np').getAttribute('title')) ?? '', /Origin a 1 commit de feat\/amend que la copie de dev1 n'a pas/);
    const d = await diffOf('amend v2');
    assert.match(d.head, /feat\/amend.*↑1 ↓1 divergée d'origin · dev1/);
    const push = page.locator('.modal-card.dv [data-key="dv-push"]');
    assert.equal(await push.isDisabled(), true); assert.equal(await push.getAttribute('aria-label'), 'Push impossible : divergée d\'origin');
    await shut();
    // poussée quand même (interface pas à jour, autre client): origin refuse, la raison en français, pas un conseil de git
    const r = await fetch(`${base}/api/git/demo/push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ branch: 'feat/amend', node: 'dev1' }) });
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as { error: string }).error, /^push refusé : origin a sur feat\/amend des commits que la copie de ce serveur n'a pas \(en retard ou divergée\)/);
    const h = await fetch(`${base}/api/git/demo/push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ branch: 'hub/été', node: 'dev2' }) });
    assert.match(((await h.json()) as { error: string }).error, /^nom de branche refusé par le hub/, 'pas « pas de push direct sur main »');
  });

  it('branche fusionnée puis supprimée d\'origin: « rien à pousser », jamais « pas encore poussée »', async () => {
    const m = await pills('travail de feat/m');
    assert.deepEqual(m.map(p => [p.kind, p.branch]), [['loc', 'feat/m']]);
    assert.doesNotMatch(m[0]!.label, /pas encore poussée/);
    assert.match(m[0]!.label, /Seulement sur dev1 \(pas sur origin\), sans commit à pousser : tous ses commits sont déjà sur origin\./);
    assert.ok(!(await summary()).some(s => s.startsWith('feat/m ')), 'pas dans « pas encore poussées »');
    const r = await page.locator(`${B} .gv-row`, { hasText: 'travail de feat/m' }).getAttribute('class');
    assert.doesNotMatch(r ?? '', /\bunp\b/, 'son commit est sur origin');
    // sa bulle: même phrase, sans la couleur « à pousser »
    await page.locator(`${B} .gv-row`, { hasText: 'travail de feat/m' }).locator('button.gv-ref').hover();
    await page.waitForSelector('.gv-tip.on');
    assert.match((await page.locator('.gv-tip').textContent()) ?? '', /sans commit à pousser : tous ses commits sont déjà sur origin/);
    assert.equal(await page.locator('.gv-tip .gv-st.unp').count(), 0);
    await page.mouse.move(2, 2); await waitFor(async () => !(await page.locator('.gv-tip.on').count()), 3000, 'bulle fermée');
  });

  it('copie en retard sur origin (↓1): rien à pousser d\'ici, Push grisé avec la raison', async () => {
    assert.deepEqual((await pills('old v1')).map(p => [p.kind, p.branch, /Sur dev1 : ↓1 pas encore récupéré par rapport à origin\./.test(p.label)]), [['loc', 'feat/old', true]]);
    assert.deepEqual((await pills('old v2')).map(p => [p.kind, p.branch]), [['org', 'feat/old']]);
    assert.ok(!(await summary()).some(s => s.startsWith('feat/old ')), 'pas dans « pas encore poussées »');
    const d = await diffOf('old v1');
    assert.match(d.head, /feat\/old.*↓1 en retard sur origin · dev1/);
    const push = page.locator('.modal-card.dv [data-key="dv-push"]');
    assert.equal(await push.isDisabled(), true); assert.equal(await push.getAttribute('aria-label'), 'Push impossible : en retard sur origin');
    assert.match((await push.getAttribute('title')) ?? '', /La copie de dev1 n'a rien à pousser : origin a 1 commit de plus sur feat\/old/);
    await shut();
  });

  it('« Pousser » la copie de dev1: c\'est elle qui part; celle de dev2 devient divergée (plus de bouton qui échouerait)', async () => {
    await page.locator(`${B} button.gv-push[data-key="git-push-feat/x@dev1"]`).click();
    await page.waitForSelector('#confirm-ok');
    assert.match((await page.locator('.box').textContent()) ?? '', /1 commit part de dev1 vers origin\. Rien d'autre ne change\./);
    await page.click('#confirm-ok');
    await waitFor(async () => /feat\/x poussée sur origin depuis dev1/.test((await page.locator('#toast').textContent()) ?? ''), 20_000, 'toast « depuis dev1 »');
    assert.equal(gitOut(t.sb.origin('demo'), 'log', '-1', '--format=%s', 'feat/x'), 'x travail dev1');
    await waitFor(async () => (await summary()).includes('feat/x ↑1 ↓1 (dev2) divergée d\'origin'), 20_000, 'la copie de dev2 divergée');
    assert.equal(await page.locator(`${B} button.gv-push[data-key^="git-push-feat/x"]`).count(), 0);
    assert.deepEqual((await pills('x travail dev1')).map(p => [p.kind, p.key]), [['sync', 'gvr-sync-feat/x@dev1']]);
    await page.locator('section.ck-git').screenshot({ path: join(SHOTS, 'gitgraph-6-apres-push-dark.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.locator('section.ck-git').screenshot({ path: join(SHOTS, 'gitgraph-7-apres-push-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    assert.deepEqual(errors, []);
  });
});
