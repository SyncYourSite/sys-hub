import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { connect } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { PKG_ROOT } from '../src/install.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = join(PKG_ROOT, 'test-output');
const J = { 'content-type': 'application/json' };

// faux « docker »: version, image (téléchargée ou non), pull, run/start/stop/rm, inspect. Le conteneur est un petit serveur
// web qui exige le mot de passe (comme linuxserver/obsidian) et renvoie les en-têtes reçus; websocket = écho.
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path'); const { spawn } = require('child_process');
const D = process.env.FAKE_DOCKER_STATE; fs.mkdirSync(D, { recursive: true });
const st = () => { try { return JSON.parse(fs.readFileSync(path.join(D, 'state.json'), 'utf8')); } catch { return { image: false, c: null }; } };
const save = (s) => fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(s));
const a = process.argv.slice(2); fs.appendFileSync(path.join(D, 'calls.log'), JSON.stringify(a) + '\\n');
const s = st(); const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const up = (c) => { const p = spawn(process.execPath, [path.join(D, 'web.cjs'), String(c.port), c.password], { detached: true, stdio: 'ignore' }); p.unref(); c.pid = p.pid; };
if (a[0] === 'version') { console.log('29.0.0'); process.exit(0); }
if (a[0] === 'image' && a[1] === 'inspect') process.exit(s.image ? 0 : 1);
if (a[0] === 'pull') { console.log('Pulling fs layer'); setTimeout(() => { console.log('Download complete'); s.image = true; save(s); process.exit(0); }, 600); return; }
if (a[0] === 'inspect') { if (!s.c) { console.error('No such object'); process.exit(1); } const r = s.c.pid && alive(s.c.pid) ? 'true' : 'false'; console.log(a[2].includes('Labels') ? s.c.label + '|' + r : r); process.exit(0); }
if (a[0] === 'run') {
  const port = Number(a[a.indexOf('-p') + 1].split(':')[1]); const pw = a.find((x) => x.startsWith('PASSWORD=')).slice(9);
  const label = a[a.indexOf('--label') + 1].replace(/^syshub\\.obsidian=/, '');
  s.c = { port, password: pw, label }; up(s.c); save(s); console.log('c0ffee'); process.exit(0);
}
if (a[0] === 'start') { if (!s.c) process.exit(1); up(s.c); save(s); process.exit(0); }
if (a[0] === 'stop') { if (s.c && s.c.pid) { try { process.kill(s.c.pid); } catch {} s.c.pid = 0; save(s); } process.exit(0); }
if (a[0] === 'rm') { if (s.c && s.c.pid) { try { process.kill(s.c.pid); } catch {} } s.c = null; save(s); process.exit(0); }
console.error('faux docker: ' + a.join(' ')); process.exit(2);
`;
const FAKE_WEB = `const http = require('http'); const [port, pw] = process.argv.slice(2).map(String);
const ok = (h) => h.authorization === 'Basic ' + Buffer.from('hub:' + pw).toString('base64');
const srv = http.createServer((q, r) => {
  if (!ok(q.headers)) { r.writeHead(401, { 'www-authenticate': 'Basic' }); r.end('auth'); return; }
  r.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' });
  r.end('<!doctype html><title>faux Obsidian</title><body style="background:#202020;color:#ddd"><h1 id="obs">faux Obsidian</h1><pre id="cookie">' + (q.headers.cookie || '') + '</pre>');
});
srv.on('upgrade', (q, sock) => {
  if (!ok(q.headers)) { sock.end('HTTP/1.1 401 Unauthorized\\r\\n\\r\\n'); return; }
  sock.write('HTTP/1.1 101 Switching Protocols\\r\\nupgrade: websocket\\r\\nconnection: Upgrade\\r\\n\\r\\n'); sock.on('data', (d) => sock.write(d));
});
srv.listen(Number(port), '127.0.0.1');
`;

describe('Obsidian pour les Brains (conteneur à part, relais avec jeton) et publication relue', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>; let state = ''; let origin = '';
  const req = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: J, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) as any }; };
  const git = (...a: string[]) => execFileSync('git', ['-C', t.sb.brains, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]).toString();

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 1 }] });
    state = join(t.sb.root, 'fake-docker'); mkdirSync(state, { recursive: true });
    const bin = join(t.sb.root, 'fake-docker.cjs'); writeFileSync(bin, FAKE_DOCKER); chmodSync(bin, 0o755); writeFileSync(join(state, 'web.cjs'), FAKE_WEB);
    process.env.FAKE_DOCKER_STATE = state;
    // les Brains du bac à sable deviennent un dépôt Git avec un dépôt distant (comme brains.git du faux GitHub)
    origin = join(t.sb.root, 'origin', 'brains.git'); mkdirSync(join(t.sb.root, 'origin'), { recursive: true });
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'init'); git('remote', 'add', 'origin', origin); git('push', '-q', '-u', 'origin', 'main');
    const { Obsidian } = await import('../src/obsidian.ts');
    t.hub.obsidian.stopAll();
    (t.hub as any).obsidian = new Obsidian({ brains: t.sb.brains, data: t.sb.data, hubPort: 0, proxyPort: 0, innerPort: 20000 + Math.floor(Math.random() * 20000), docker: bin, log: () => {} });
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    close = () => new Promise<void>(r => server.close(() => r()));
  });
  after(async () => { await req('POST', '/api/obsidian/stop', {}).catch(() => {}); await close?.(); await t.close(); delete process.env.FAKE_DOCKER_STATE; });

  it('démarrage: image téléchargée une fois, conteneur à part (127.0.0.1, coffre = Brains), relais fermé sans le jeton', async () => {
    let st = (await req('GET', '/api/obsidian')).body;
    assert.equal(st.docker, true); assert.equal(st.image, false); assert.equal(st.running, false);
    st = (await req('POST', '/api/obsidian/start', {})).body; assert.equal(st.pulling, true, 'téléchargement en fond');
    st = await waitFor(async () => { const s = (await req('GET', '/api/obsidian')).body; return s.ready ? s : null; }, 15_000, 'Obsidian prêt');
    assert.match(st.url, /^http:\/\/127\.0\.0\.1:\d+\/\?tkn=[a-f0-9]{48}$/);
    const run = readFileSync(join(state, 'calls.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((a: string[]) => a[0] === 'run') as string[];
    assert.ok(run.some((x) => /^127\.0\.0\.1:\d+:3000$/.test(x)), 'publié sur 127.0.0.1 seulement');
    assert.ok(run.includes(`${t.sb.brains}:/brains`), 'coffre = Brains du hub');
    assert.match(readFileSync(join(t.sb.data, 'obsidian', 'config', '.config', 'obsidian', 'obsidian.json'), 'utf8'), /"path":"\/brains"/, 'le coffre s\'ouvre directement');
    assert.match(readFileSync(join(t.sb.brains, '.git', 'info', 'exclude'), 'utf8'), /^\.obsidian\/$/m, 'réglages d\'Obsidian jamais publiés');
    // sans jeton ni cookie: refusé; avec le jeton: cookie puis la page (avec le mot de passe ajouté par le relais)
    const root = st.url.replace(/\?tkn=.*/, '');
    assert.equal((await fetch(root)).status, 403);
    assert.equal((await fetch(root.replace(/\/$/, '/?tkn=' + 'a'.repeat(48)), { redirect: 'manual' })).status, 403, 'mauvais jeton');
    const r1 = await fetch(st.url, { redirect: 'manual' }); assert.equal(r1.status, 302);
    const cookie = (r1.headers.get('set-cookie') ?? '').split(';')[0]!; assert.match(r1.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Strict/);
    const r2 = await fetch(root, { headers: { cookie: `${cookie}; autre=1` } }); assert.equal(r2.status, 200);
    const html = await r2.text(); assert.match(html, /faux Obsidian/);
    assert.match(html, /<pre id="cookie">autre=1<\/pre>/, 'le cookie du hub n\'est pas transmis au conteneur');
    assert.equal(r2.headers.get('x-frame-options'), null, 'affichable dans le hub');
    // websocket (l'affichage d'Obsidian): ouvert seulement avec le cookie
    const ws = (withCookie: boolean) => new Promise<string>((ok) => {
      const u = new URL(root); const s = connect(Number(u.port), '127.0.0.1', () => s.write(`GET /websocket HTTP/1.1\r\nhost: ${u.host}\r\nupgrade: websocket\r\nconnection: Upgrade\r\n${withCookie ? `cookie: ${cookie}\r\n` : ''}\r\n`));
      let buf = ''; s.on('data', (d) => { buf += d.toString(); if (buf.includes('101') && !buf.includes('ping')) s.write('ping'); if (buf.includes('ping') || buf.includes('403')) { s.destroy(); ok(buf); } }); s.on('close', () => ok(buf));
    });
    assert.match(await ws(false), /403/); const echo = await ws(true); assert.match(echo, /101/); assert.match(echo, /ping/);
  });

  it('modifications des Brains: listées (sans .obsidian), différences, annuler, publier = commit + push', async () => {
    const role = join(t.sb.brains, 'global', 'claude', 'roles', 'build.md');
    writeFileSync(role, `${readFileSync(role, 'utf8')}\nNouvelle consigne écrite dans Obsidian.\n`);
    mkdirSync(join(t.sb.brains, 'notes'), { recursive: true }); writeFileSync(join(t.sb.brains, 'notes', 'idee.md'), '# Idée\n');
    mkdirSync(join(t.sb.brains, '.obsidian'), { recursive: true }); writeFileSync(join(t.sb.brains, '.obsidian', 'app.json'), '{}');
    const ch = (await req('GET', '/api/brains/changes')).body;
    assert.deepEqual(ch.map((c: any) => `${c.path}:${c.state}`), ['global/claude/roles/build.md:modifié', 'notes/idee.md:nouveau']);
    const d = (await req('GET', `/api/brains/diff?path=${encodeURIComponent('global/claude/roles/build.md')}`)).body;
    assert.match(d.diff, /^\+Nouvelle consigne écrite dans Obsidian\.$/m);
    assert.equal((await req('GET', `/api/brains/diff?path=${encodeURIComponent('../secret')}`)).status, 400);
    assert.equal((await req('POST', '/api/brains/publish', { paths: ['.git/config'] })).status, 400, 'seulement des fichiers modifiés');
    assert.equal((await req('POST', '/api/brains/revert', { path: 'notes/idee.md' })).status, 200);
    assert.equal(existsSync(join(t.sb.brains, 'notes', 'idee.md')), false, 'nouveau fichier annulé = supprimé');
    const p = (await req('POST', '/api/brains/publish', { paths: ['global/claude/roles/build.md'], message: 'Rôle build : consigne Obsidian' })).body;
    assert.equal(p.pushed, true, JSON.stringify(p)); assert.match(p.commit, /^[0-9a-f]{7,}$/);
    assert.match(execFileSync('git', ['-C', origin, 'log', '-1', '--format=%s', 'main']).toString(), /Rôle build : consigne Obsidian/, 'poussé vers le dépôt des Brains');
    assert.deepEqual((await req('GET', '/api/brains/changes')).body, []);
    // le journal des sessions (écrit par le hub) est signalé à part: proposé non coché dans l'interface
    mkdirSync(join(t.sb.brains, 'projects', 'demo', 'journal'), { recursive: true }); writeFileSync(join(t.sb.brains, 'projects', 'demo', 'journal', '2026-12-06-r_x.md'), '# passage\n');
    assert.deepEqual((await req('GET', '/api/brains/changes')).body, [{ path: 'projects/demo/journal/2026-12-06-r_x.md', state: 'nouveau', byHub: true }]);
    await req('POST', '/api/brains/revert', { path: 'projects/demo/journal/2026-12-06-r_x.md' });
  });

  describe('interface', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
    let browser: Browser; let page: Page; const errors: string[] = [];
    before(async () => {
      mkdirSync(SHOTS, { recursive: true });
      browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
      page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
      page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
      page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} (${m.location().url})`); });
      await page.goto(base); await page.waitForSelector('#tabs button[data-tab=search]');
    });
    after(async () => { await browser?.close(); });

    it('onglet Brains: Obsidian affiché dans le hub, une note modifiée se relit puis se publie', async () => {
      writeFileSync(join(t.sb.brains, 'global', 'note-ui.md'), '# Note écrite dans Obsidian\n');
      await page.click('#tabs button[data-tab=search]');
      await page.frameLocator('#br-iframe').locator('#obs').waitFor({ timeout: 15_000 });
      await page.waitForSelector('#br-ch .br-row[data-path="global/note-ui.md"]', { timeout: 10_000 });
      await page.click('#br-ch .br-row[data-path="global/note-ui.md"] .br-name');
      await page.waitForSelector('#br-ch .br-diff .add');
      await page.screenshot({ path: join(SHOTS, 'brains-obsidian.png') });
      await page.fill('#br-msg', 'Note depuis le test');
      await page.click('#br-publish'); await page.click('#confirm-ok');
      await waitFor(async () => (await page.locator('#br-ch .br-row').count()) === 0, 10_000, 'plus rien à publier');
      assert.match(execFileSync('git', ['-C', origin, 'log', '-1', '--format=%s', 'main']).toString(), /Note depuis le test/);
      // la recherche reste là
      await page.fill('#q', 'worktree'); await page.press('#q', 'Enter');
      assert.deepEqual(errors, [], errors.join('\n'));
    });
  });
});
