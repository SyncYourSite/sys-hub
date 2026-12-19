import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, openTab, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { PKG_ROOT } from '../src/install.ts';
import { assertCommand } from '../src/transport.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = join(PKG_ROOT, 'test-output');
const J = { 'content-type': 'application/json' };
const TOKEN = 'github_pat_SECRETsecret0123456789abcdefABCDEF';

/** Tous les fichiers sous dir (pour vérifier qu'un secret n'est écrit nulle part). */
function files(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) { const p = join(dir, f); const s = statSync(p); if (s.isDirectory()) files(p, out); else if (s.size < 5_000_000) out.push(p); }
  return out;
}

// faux « gh » (test/stub/gh): connexion par code simulée; « autoriser sur github.com » = créer le fichier authorize
describe('compte GitHub des machines (connexion depuis le hub, jeton gardé sur la machine)', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>;
  const req = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: J, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) as any }; };
  const authorize = () => { mkdirSync(join(t.sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(t.sb.stubState, 'gh', 'authorize'), 'ok'); };

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 1 }] });
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    close = () => new Promise<void>(r => server.close(() => r()));
  });
  after(async () => { await close?.(); await t.close(); });

  it('par code: le code s\'affiche, la machine attend ton autorisation, puis le compte est connecté (git + propriétaire autorisé)', async () => {
    assert.equal((await req('GET', '/api/github/nope')).status, 404);
    let st = (await req('GET', '/api/github/dev')).body;
    assert.equal(st.installed, true); assert.equal(st.logged, false);
    const f = (await req('POST', '/api/github/dev/login', {})).body;
    assert.equal(f.phase, 'code'); assert.equal(f.code, 'ABCD-1234'); assert.equal(f.url, 'https://github.com/login/device');
    assert.equal((await req('GET', '/api/github/dev')).body.flow.phase, 'code', 'l\'interface suit la connexion en cours');
    authorize();
    st = await waitFor(async () => { const s = (await req('GET', '/api/github/dev')).body; return s.logged && s.flow?.phase === 'done' ? s : null; }, 15_000, 'connecté après autorisation');
    assert.equal(st.login, 'octo-stub'); assert.match(st.scopes, /repo/); assert.equal(st.flow.phase, 'done');
    assert.equal(st.flow.code, undefined, 'le code n\'est plus montré');
    const hub = join(t.sb.root, 'nodes', 'dev', 'hub');
    assert.match(readFileSync(join(hub, 'owners.allow'), 'utf8'), /^octo-stub$/m, 'compte autorisé pour « clone »');
    assert.match(readFileSync(join(t.sb.stubState, 'gh', 'calls'), 'utf8'), /setup-git/, 'git passe par ce compte (https)');
    const repos = (await req('GET', '/api/github/dev/repos')).body;
    assert.deepEqual(repos.map((r: any) => r.nameWithOwner), ['octo-stub/site-vitrine', 'octo-stub/api']); assert.equal(repos[1].isPrivate, true);
    assert.equal((await req('POST', '/api/github/dev/logout', {})).status, 200);
    assert.equal((await req('GET', '/api/github/dev')).body.logged, false);
    assert.equal((await req('GET', '/api/github/dev/repos')).status, 400, 'plus de dépôts une fois déconnecté');
  });

  it('annuler la connexion par code', async () => {
    assert.equal((await req('POST', '/api/github/dev/login', {})).body.phase, 'code');
    assert.equal((await req('DELETE', '/api/github/dev/login')).status, 200);
    assert.equal((await req('GET', '/api/github/dev')).body.flow.phase, 'cancelled');
    authorize(); await new Promise(r => setTimeout(r, 400));
    assert.equal((await req('GET', '/api/github/dev')).body.logged, false, 'gh arrêté: l\'autorisation tardive ne connecte rien');
    rmSync(join(t.sb.stubState, 'gh', 'authorize'), { force: true });
  });

  it('par jeton collé: format vérifié, jeton refusé signalé, jeton transmis par stdin et écrit nulle part côté hub', async () => {
    assert.equal((await req('POST', '/api/github/dev/token', { token: 'pas-un-jeton' })).status, 400);
    const refused = await req('POST', '/api/github/dev/token', { token: 'ghp_bad0123456789012345678901' });
    assert.equal(refused.status, 400); assert.match(refused.body.error, /refusé/);
    const ok = await req('POST', '/api/github/dev/token', { token: TOKEN });
    assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.login, 'octo-stub');
    assert.equal((await req('GET', '/api/github/dev')).body.logged, true);
    // ni le hub (journal, données) ni la machine (journal d'audit) n'ont écrit le jeton
    const leaks = files(t.sb.root).filter((p) => readFileSync(p).includes(TOKEN));
    assert.deepEqual(leaks, [], `jeton trouvé dans: ${leaks.join(', ')}`);
    // la clé du hub ne peut pas passer d'argument à ces commandes
    assertCommand('github-token'); assert.throws(() => assertCommand(`github-token ${TOKEN}`), /commande refusée/);
    await req('POST', '/api/github/dev/logout', {});
  });

  describe('interface', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
    let browser: Browser; let page: Page; const errors: string[] = [];
    before(async () => {
      mkdirSync(SHOTS, { recursive: true });
      browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
      page = await (await browser.newContext({ viewport: { width: 1500, height: 950 } })).newPage();
      page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
      page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} (${m.location().url})`); });
      await page.goto(base); await page.waitForSelector('#tabs .nav-i');
    });
    after(async () => { await browser?.close(); });

    it('page Connexions: « Se connecter avec GitHub » montre le code, puis le compte; « Ajouter un projet » propose ses dépôts', async () => {
      await openTab(page, 'mcp');
      await page.waitForSelector('#gh-box [data-gh-login=dev]');
      await page.click('#gh-box [data-gh-login=dev]');
      await page.waitForSelector('[data-gh-flow=dev] .gh-code', { timeout: 15_000 });
      assert.equal(await page.locator('[data-gh-flow=dev] .gh-code').textContent(), 'ABCD-1234');
      assert.equal(await page.locator('[data-gh-flow=dev] a').getAttribute('href'), 'https://github.com/login/device');
      await page.screenshot({ path: join(SHOTS, 'github-code.png') });
      authorize();
      await waitFor(async () => /connecté : octo-stub/.test((await page.locator('[data-gh-node=dev] .gh-st').textContent()) ?? ''), 15_000, 'compte affiché');
      await page.screenshot({ path: join(SHOTS, 'github-connecte.png') });
      // un clic sur un dépôt remplit le champ du formulaire « Ajouter un projet »
      await page.click('#tabs button[data-tab=canvas]'); await page.click('#proj-add');
      await page.waitForSelector('#repo-picks [data-repo="octo-stub/site-vitrine"]', { timeout: 10_000 });
      assert.match(await page.locator('.rp-head').innerText(), /octo-stub · via dev/, 'sans compte du hub: les dépôts du compte de la machine');
      await page.click('#repo-picks [data-repo="octo-stub/site-vitrine"]');
      assert.equal(await page.locator('#repo-slug').inputValue(), 'octo-stub/site-vitrine');
      assert.deepEqual(errors, [], errors.join('\n'));
    });
  });
});
