// Obsidian en production (hub dans un conteneur, docker compose): le service « obsidian » de compose.yaml, servi par le
// hub sous /obsidian/ sur sa propre adresse. Un petit serveur joue le service (page, écho des en-têtes, websocket écho).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { Obsidian } from '../src/obsidian.ts';

/** Faux service Obsidian: / (page), /echo (ce qu'il a reçu), /moved (redirection absolue), websocket = écho. */
function fakeService(): Promise<{ srv: Server; port: number; seen: { path: string; headers: Record<string, unknown> }[] }> {
  const seen: { path: string; headers: Record<string, unknown> }[] = [];
  const srv = createServer((req, res) => {
    seen.push({ path: req.url ?? '', headers: { ...req.headers } });
    if (req.url === '/moved') { res.writeHead(302, { location: '/elsewhere', 'x-frame-options': 'DENY' }); res.end(); return; }
    if (req.url?.startsWith('/echo')) { res.writeHead(200, { 'content-type': 'application/json', 'x-frame-options': 'SAMEORIGIN' }); res.end(JSON.stringify({ path: req.url, headers: req.headers })); return; }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<script src="./assets/main.js"></script>');
  });
  srv.on('upgrade', (req, sock) => {
    seen.push({ path: req.url ?? '', headers: { ...req.headers } });
    sock.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n');
    sock.on('data', (d) => sock.write(d)); sock.on('end', () => sock.end()); sock.on('error', () => sock.destroy());
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok({ srv, port: (srv.address() as { port: number }).port, seen })));
}
/** Websocket brut vers le hub: la première réponse (101, 403, 404…), puis l'écho de « ping ». */
function upgrade(port: number, path: string, cookie?: string): Promise<{ status: string; echo: string }> {
  return new Promise((ok, ko) => {
    const s = connect(port, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nupgrade: websocket\r\nconnection: upgrade\r\n${cookie ? `cookie: ${cookie}\r\n` : ''}\r\n`));
    let buf = ''; let status = '';
    s.on('data', (d) => {
      buf += d.toString();
      if (!status && buf.includes('\r\n\r\n')) { status = buf.split('\r\n')[0]!; buf = ''; if (/ 101 /.test(status)) s.write('ping'); else { s.destroy(); ok({ status, echo: '' }); } }
      else if (status && buf.includes('ping')) { s.destroy(); ok({ status, echo: 'ping' }); }
    });
    s.on('error', ko); setTimeout(() => { s.destroy(); ok({ status, echo: buf }); }, 3000).unref();
  });
}

describe('Obsidian en production : service de docker compose servi par le hub sous /obsidian/', () => {
  let t: TestHub; let base = ''; let port = 0; let close: () => Promise<void>; let svc: Awaited<ReturnType<typeof fakeService>>; let cfg = '';
  const swap = (o: ConstructorParameters<typeof Obsidian>[0]) => { t.hub.obsidian.stopAll(); (t.hub as any).obsidian = new Obsidian(o); };
  const remote = (extra: Partial<ConstructorParameters<typeof Obsidian>[0]> = {}) => swap({ brains: t.sb.brains, data: t.sb.data, hubPort: 0, log: () => {}, remote: `http://127.0.0.1:${svc.port}`, remoteConfig: cfg, ...extra });

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 1 }] });
    svc = await fakeService(); cfg = join(t.sb.root, 'obsidian-config'); mkdirSync(cfg, { recursive: true });
    remote();
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port; base = `http://127.0.0.1:${port}`;
    close = () => { server.closeAllConnections(); return new Promise<void>(r => server.close(() => r())); };
  });
  after(async () => { await close(); svc.srv.closeAllConnections(); await new Promise(r => svc.srv.close(r)); await t.close(); });

  it('état: géré par compose (ni démarrer ni arrêter), prêt, adresse relative avec jeton; coffre Brains préparé', async () => {
    const st = await (await fetch(`${base}/api/obsidian`)).json() as any;
    assert.equal(st.managed, 'compose'); assert.equal(st.ready, true); assert.match(st.url, /^\/obsidian\/\?tkn=[a-f0-9]{48}$/);
    assert.equal((await fetch(`${base}/api/obsidian/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
    const stop = await fetch(`${base}/api/obsidian/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(stop.status, 400); assert.match(((await stop.json()) as any).error, /docker compose stop obsidian/);
    const vj = JSON.parse(readFileSync(join(cfg, '.config', 'obsidian', 'obsidian.json'), 'utf8'));
    assert.equal(Object.values(vj.vaults as Record<string, { path: string }>)[0]!.path, '/brains', 'Obsidian ouvre directement le coffre Brains');
  });

  it('jeton → cookie (HttpOnly, SameSite=Strict, chemin /obsidian/, Secure derrière HTTPS); sans cookie: refusé', async () => {
    const st = await (await fetch(`${base}/api/obsidian`)).json() as any; const tkn = new URL(st.url, base).searchParams.get('tkn')!;
    assert.equal((await fetch(`${base}/obsidian/`, { redirect: 'manual' })).status, 403);
    assert.equal((await fetch(`${base}/obsidian/?tkn=${'0'.repeat(48)}`, { redirect: 'manual' })).status, 403);
    const r = await fetch(`${base}/obsidian/?tkn=${tkn}&a=1`, { redirect: 'manual' });
    assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/obsidian/?a=1');
    const c = r.headers.get('set-cookie')!; assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Strict/); assert.match(c, /Path=\/obsidian\//); assert.ok(!/Secure/.test(c));
    const s = await fetch(`${base}/obsidian/?tkn=${tkn}`, { redirect: 'manual', headers: { 'x-forwarded-proto': 'https' } });
    assert.match(s.headers.get('set-cookie')!, /; Secure/);
    const slash = await fetch(`${base}/obsidian?x=1`, { redirect: 'manual' }); assert.equal(slash.status, 302); assert.equal(slash.headers.get('location'), '/obsidian/?x=1');
  });

  it('relais: préfixe retiré, notre cookie jamais transmis (les autres oui), aucun mot de passe sans OBSIDIAN_PASSWORD, cadre autorisé', async () => {
    const st = await (await fetch(`${base}/api/obsidian`)).json() as any; const cookie = `syshub-obs=${new URL(st.url, base).searchParams.get('tkn')}`;
    const page = await fetch(`${base}/obsidian/`, { headers: { cookie } }); assert.equal(page.status, 200); assert.match(await page.text(), /\.\/assets\/main\.js/);
    const e = await fetch(`${base}/obsidian/echo?x=1`, { headers: { cookie: `${cookie}; other=1`, authorization: 'Basic bm9wZTpub3Bl' } });
    assert.equal(e.headers.get('x-frame-options'), null, 'la page Brains peut l\'afficher');
    const j = await e.json() as any;
    assert.equal(j.path, '/echo?x=1'); assert.equal(j.headers.cookie, 'other=1'); assert.equal(j.headers.authorization, undefined);
    const mv = await fetch(`${base}/obsidian/moved`, { headers: { cookie }, redirect: 'manual' }); assert.equal(mv.headers.get('location'), '/obsidian/elsewhere');
    remote({ remotePassword: 'pw-123' });
    const st2 = await (await fetch(`${base}/api/obsidian`)).json() as any; const cookie2 = `syshub-obs=${new URL(st2.url, base).searchParams.get('tkn')}`;
    const j2 = await (await fetch(`${base}/obsidian/echo`, { headers: { cookie: cookie2 } })).json() as any;
    assert.equal(j2.headers.authorization, `Basic ${Buffer.from('hub:pw-123').toString('base64')}`);
    remote();
  });

  it('websocket: seulement sous /obsidian/ et avec le cookie; préfixe retiré', async () => {
    const st = await (await fetch(`${base}/api/obsidian`)).json() as any; const cookie = `syshub-obs=${new URL(st.url, base).searchParams.get('tkn')}`;
    const ok = await upgrade(port, '/obsidian/api/websockets?x=1', cookie); assert.match(ok.status, / 101 /); assert.equal(ok.echo, 'ping');
    assert.equal(svc.seen.at(-1)!.path, '/api/websockets?x=1'); assert.ok(!String(svc.seen.at(-1)!.headers.cookie ?? '').includes('syshub-obs'));
    assert.match((await upgrade(port, '/obsidian/api/websockets')).status, / 403 /);
    assert.match((await upgrade(port, '/api/events', cookie)).status, / 404 /);
  });

  it('service arrêté: le dire (commande à lancer); adresse invalide: le dire; sans service: /obsidian/ n\'existe pas', async () => {
    remote({ remote: 'http://127.0.0.1:1' });
    const st = await (await fetch(`${base}/api/obsidian`)).json() as any;
    assert.equal(st.running, false); assert.equal(st.url, undefined); assert.match(st.error, /docker compose up -d obsidian/);
    remote({ remote: 'http://obsidian:3000/x; rm -rf' });
    assert.match(((await (await fetch(`${base}/api/obsidian`)).json()) as any).error, /HUB_OBSIDIAN_URL invalide/);
    swap({ brains: t.sb.brains, data: t.sb.data, hubPort: 0, proxyPort: 0, log: () => {}, docker: '/nonexistent/docker' });
    assert.equal((await fetch(`${base}/obsidian/`)).status, 404);
    assert.ok(existsSync(cfg));
    remote();
  });
});
