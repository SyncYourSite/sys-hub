// Compte GitHub du HUB: un jeton à lecture seule pour lister tes dépôts dans « Ajouter un projet ». Testé contre un
// faux GitHub local (jamais api.github.com): le jeton est vérifié avant d'être gardé, gardé en 600, jamais renvoyé à
// la page ni écrit dans les journaux, et les dépôts sont proposés dans une liste où l'on cherche et choisit.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, openTab, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const GOOD = `github_pat_${'A1b2'.repeat(10)}`; const CLASSIC = `ghp_${'Z9'.repeat(18)}`; const BAD = `github_pat_${'x'.repeat(40)}`;
const REPOS = Array.from({ length: 130 }, (_, i) => ({ full_name: i === 0 ? 'acme/site-client' : `acme/projet-${String(i).padStart(3, '0')}`,
  description: i === 0 ? 'Le site du client' : null, private: i % 3 === 0, pushed_at: new Date(Date.now() - i * 3600_000).toISOString(), archived: i === 7 }));

describe('Compte GitHub du hub', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>; let gh: Server; const seen: { path: string; auth: string }[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() as any, text: '' };
  };
  before(async () => {
    gh = createServer((req, res) => {
      const auth = String(req.headers.authorization ?? ''); seen.push({ path: req.url ?? '', auth });
      const tok = auth.replace(/^Bearer /, '');
      if (tok !== GOOD && tok !== CLASSIC) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"message":"Bad credentials"}'); return; }
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname === '/user') {
        res.writeHead(200, { 'content-type': 'application/json', ...(tok === CLASSIC ? { 'x-oauth-scopes': 'repo, read:org' } : { 'github-authentication-token-expiration': '2027-03-01 00:00:00 UTC' }) });
        res.end(JSON.stringify({ login: 'alice', name: 'Alice' })); return;
      }
      if (u.pathname === '/user/repos') {
        const page = Number(u.searchParams.get('page')); const per = Number(u.searchParams.get('per_page'));
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(REPOS.slice((page - 1) * per, page * per))); return;
      }
      res.writeHead(404); res.end('{}');
    });
    await new Promise<void>(r => gh.listen(0, '127.0.0.1', r));
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 1 }] });
    (t.hub.ghHub as any).api = `http://127.0.0.1:${(gh.address() as AddressInfo).port}`;
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
  });
  after(async () => { await close?.(); await t?.close(); gh?.closeAllConnections(); await new Promise(r => gh?.close(r)); });

  it('jeton refusé ou mal formé: rien n\'est gardé', async () => {
    assert.deepEqual((await call('GET', '/api/github-hub')).json, { connected: false });
    const r1 = await call('POST', '/api/github-hub', { token: 'pas-un-jeton' }); assert.equal(r1.status, 400); assert.match(r1.json.error, /jeton invalide/);
    const r2 = await call('POST', '/api/github-hub', { token: BAD }); assert.equal(r2.status, 400); assert.match(r2.json.error, /GitHub refuse ce jeton/);
    assert.ok(!existsSync(join(t.sb.cfg.data, 'github', 'hub.json')));
    assert.match((await call('GET', '/api/github-hub/repos')).json.error, /aucun compte GitHub connecté/);
  });

  it('connecté: compte visible, jeton gardé en 600 et jamais renvoyé ni journalisé; dépôts paginés, récents d\'abord', async () => {
    const r = await call('POST', '/api/github-hub', { token: `  ${GOOD}\n` });
    assert.equal(r.status, 200); assert.equal(r.json.login, 'alice'); assert.equal(r.json.kind, 'fine-grained'); assert.equal(r.json.expires, '2027-03-01 00:00:00 UTC'); assert.equal(r.json.warning, undefined);
    const f = join(t.sb.cfg.data, 'github', 'hub.json'); assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(f, 'utf8')).token, GOOD);
    const st = await call('GET', '/api/github-hub'); assert.equal(st.json.connected, true); assert.ok(!JSON.stringify(st.json).includes(GOOD));
    const repos = await call('GET', '/api/github-hub/repos'); assert.equal(repos.status, 200); assert.equal(repos.json.length, 130);
    assert.deepEqual(repos.json[0], { nameWithOwner: 'acme/site-client', description: 'Le site du client', isPrivate: true, updatedAt: REPOS[0].pushed_at });
    assert.equal(repos.json[7].archived, true);
    assert.deepEqual(seen.filter(s => s.path.startsWith('/user/repos')).map(s => new URL(s.path, 'http://x').searchParams.get('page')), ['1', '2']);
    const n = seen.length; await call('GET', '/api/github-hub/repos'); assert.equal(seen.length, n, 'gardé une minute');
    await call('GET', '/api/github-hub/repos?refresh=1'); assert.equal(seen.length, n + 2, 'Actualiser redemande');
    const logs = JSON.stringify((await call('GET', '/api/logs?limit=200')).json); assert.match(logs, /compte alice connecté au hub/); assert.ok(!logs.includes(GOOD));
    for (const p of ['/api/state', '/api/setup', '/api/github-hub']) assert.ok(!JSON.stringify((await call('GET', p)).json).includes(GOOD), p);
  });

  it('jeton classique qui peut écrire: accepté mais signalé; déconnexion: effacé', async () => {
    const r = await call('POST', '/api/github-hub', { token: CLASSIC }); assert.equal(r.json.kind, 'classic'); assert.match(r.json.warning, /peut écrire \(repo\)/);
    assert.equal((await call('DELETE', '/api/github-hub')).status, 200);
    assert.ok(!existsSync(join(t.sb.cfg.data, 'github', 'hub.json'))); assert.equal((await call('GET', '/api/github-hub')).json.connected, false);
    assert.match(JSON.stringify((await call('GET', '/api/logs?limit=200')).json), /déconnecté du hub/);
  });

  it('une machine nommée comme la route ne la masque pas, et les routes des machines restent à part', async () => {
    assert.equal((await call('GET', '/api/github/hub')).status, 404, 'aucune machine « hub »');
    assert.equal((await call('GET', '/api/github-hub/nope')).status, 404);
  });

  describe('interface', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
    let browser: Browser; let page: Page;
    before(async () => {
      browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
      page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
      page.on('pageerror', (e) => { throw e; });
    });
    after(async () => { await browser?.close(); });

    it('« Ajouter un projet » sans compte: connecter le hub sur place, puis chercher et choisir un dépôt', async () => {
      await page.goto(base); await openTab(page, 'canvas');
      await page.click('#proj-add');
      await page.waitForSelector('#repo-connect');
      await page.screenshot({ path: join(process.cwd(), 'test-output', 'add-repo-connect.png') }).catch(() => {});
      await page.fill('#repo-gh-token', GOOD); await page.click('#repo-gh-connect');
      await page.waitForSelector('#repo-picks .rpi[data-repo="acme/site-client"]', { timeout: 15_000 });
      assert.equal(await page.locator('#repo-gh-token').count(), 0, 'le champ du jeton a quitté la page');
      assert.ok(!(await page.content()).includes(GOOD), 'le jeton n\'est nulle part dans la page');
      assert.equal(await page.locator('#repo-picks .rpi').count(), 60);
      assert.match(await page.locator('.rp-more').innerText(), /70 autres/);
      await page.fill('#repo-q', 'projet-12');
      await waitFor(async () => (await page.locator('#repo-picks .rpi').count()) === 10, 5000, 'recherche');
      await page.fill('#repo-q', 'client');
      await waitFor(async () => (await page.locator('#repo-picks .rpi').count()) === 1, 5000, 'recherche par description');
      await page.click('#repo-picks .rpi[data-repo="acme/site-client"]');
      assert.equal(await page.inputValue('#repo-slug'), 'acme/site-client');
      assert.equal(await page.getAttribute('#repo-picks .rpi[data-repo="acme/site-client"]', 'aria-selected'), 'true');
      await page.fill('#repo-q', '');
      await page.screenshot({ path: join(process.cwd(), 'test-output', 'add-repo-picker.png') }).catch(() => {});
    });

    it('Connexions: le compte du hub est affiché, ses dépôts, puis Déconnecter', async () => {
      await page.goto(base); await openTab(page, 'mcp');
      await waitFor(async () => /connecté : alice/.test(await page.locator('#gh-hub').innerText().catch(() => '')), 10_000, 'compte du hub affiché');
      await page.click('#gh-hub-repos'); await page.waitForSelector('#gh-hub .gh-repos .chip');
      await page.screenshot({ path: join(process.cwd(), 'test-output', 'gh-hub.png') }).catch(() => {});
      await page.click('#gh-hub-off'); await page.click('#confirm-ok');
      await waitFor(async () => (await page.locator('#gh-hub-token').count()) === 1, 10_000, 'déconnecté');
      assert.equal((await call('GET', '/api/github-hub')).json.connected, false);
    });
  });
});
