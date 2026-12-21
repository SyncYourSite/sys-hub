import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, request, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from './helpers.ts';
import { buildSandbox } from '../src/sandbox.ts';
import { createHub } from '../src/hub.ts';
import { createServerFor } from '../src/server.ts';
import { Db } from '../src/db.ts';
import { Relays, hostOf, parsePortRange } from '../src/relay.ts';
import { VsCodes } from '../src/vscode.ts';
import { Browsers } from '../src/browser.ts';
import type { Transport } from '../src/transport.ts';
import type { NodeConf } from '../src/types.ts';

// Hub en conteneur: VS Code, l'application d'une relecture et le navigateur de test sont relayés sur une plage de ports
// publiée (HUB_RELAY_PORTS), chacun à sa propre adresse, et leurs liens prennent l'adresse du hub vue par le navigateur.

/** n ports libres qui se suivent (sur 127.0.0.1). */
async function freeRange(n: number): Promise<[number, number]> {
  for (let k = 0; k < 50; k++) {
    const lo = 20000 + Math.floor(Math.random() * 40000);
    const ok = await Promise.all(Array.from({ length: n }, (_, i) => new Promise<boolean>((res) => {
      const s = createNetServer(); s.once('error', () => res(false)); s.listen(lo + i, '127.0.0.1', () => s.close(() => res(true)));
    })));
    if (ok.every(Boolean)) return [lo, lo + n - 1];
  }
  throw new Error('aucune plage libre');
}
/** GET avec un en-tête Host choisi (fetch ne le permet pas). */
function get(port: number, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((ok, ko) => {
    const r = request({ host: '127.0.0.1', port, path, headers, ...(body !== undefined ? { method: 'POST' } : {}) }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; }); res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    r.on('error', ko); r.end(body);
  });
}
/** Faux « vscode-pipe » / « docker-browser-pipe »: un processus qui relie son stdin/stdout au port local donné. */
const pipeTo = (port: number) => spawn(process.execPath, ['-e', `const s=require('net').connect(${port},'127.0.0.1');process.stdin.pipe(s);s.pipe(process.stdout);s.on('close',()=>process.exit(0));s.on('error',()=>process.exit(1))`], { stdio: ['pipe', 'pipe', 'pipe'] });
const listenLocal = (s: HttpServer) => new Promise<number>((ok) => s.listen(0, '127.0.0.1', () => ok((s.address() as AddressInfo).port)));

describe('relais: plage de ports et adresse des liens', () => {
  it('plage lue (une valeur, deux bornes), refusée si illisible, trop grande ou sous 1024; hôte du lien sûr', () => {
    assert.equal(parsePortRange(undefined), null); assert.equal(parsePortRange(''), null);
    assert.deepEqual(parsePortRange('8800-8819'), [8800, 8819]); assert.deepEqual(parsePortRange(' 8800 '), [8800, 8800]);
    for (const bad of ['80-90', '8800-8700', '8800-9800', 'abc', '8800,8801', '70000']) assert.throws(() => parsePortRange(bad), /relais/, bad);
    assert.equal(hostOf('10.0.0.5:8790'), '10.0.0.5'); assert.equal(hostOf('hub.example.com'), 'hub.example.com');
    assert.equal(hostOf('[::1]:8790'), '[::1]');
    for (const bad of ['evil.com/x', 'a b', '"><script>', '', undefined, 'a..b', 'x:y:z']) assert.equal(hostOf(bad), '127.0.0.1', String(bad));
  });

  it('VS Code prend sa place depuis le début (une par machine), les autres depuis la fin; port pris sauté; plage pleine: message clair', async () => {
    const [lo, hi] = await freeRange(3);
    const r = new Relays({ range: [lo, hi], host: '127.0.0.1' });
    const busy = createNetServer(); await new Promise<void>((ok) => busy.listen(hi, '127.0.0.1', () => ok()));   // un autre programme
    const a = createNetServer(); const b = createNetServer(); const c = createNetServer(); const d = createNetServer();
    try {
      assert.equal(await r.listen(a, { index: 1 }), lo + 1, 'VS Code de la 2e machine');
      assert.equal(await r.listen(b), lo, 'depuis la fin: hi est pris par un autre programme, lo + 1 par VS Code');
      await assert.rejects(() => r.listen(c), /plus de port libre dans la plage/);
      b.close(); await new Promise((ok) => setTimeout(ok, 20));
      assert.equal(await r.listen(d), lo, 'libéré à la fermeture');
      assert.equal(r.url(lo, '10.0.0.5:8790'), `http://10.0.0.5:${lo}`);
      assert.equal(r.frameSrc('10.0.0.5:8790'), 'http://10.0.0.5:*');
      const local = new Relays({ range: null, host: '0.0.0.0' });
      assert.equal(local.url(1234, '10.0.0.5:8790'), 'http://127.0.0.1:1234', 'sans plage: 127.0.0.1, quel que soit l\'hôte');
    } finally { for (const s of [busy, a, b, c, d]) s.close(); }
  });
});

describe('relais publiés: VS Code et le navigateur de test', () => {
  const node: NodeConf = { id: 'dev', host: 'dev', caps: ['build', 'docker'], max_parallel: 1 } as NodeConf;

  it('VS Code: lien à l\'adresse du hub, sur son port de la plage, avec son jeton; la connexion arrive au VS Code de la machine', async () => {
    const [lo, hi] = await freeRange(4);
    const fake = createHttpServer((q, s) => { s.writeHead(200, { 'content-type': 'text/plain' }); s.end(`faux VS Code ${q.url}`); });
    const fport = await listenLocal(fake);
    const transport: Transport = {
      exec: async (_n, cmd) => ({ code: 0, stderr: '', stdout: cmd === 'vscode-status' ? JSON.stringify({ installed: true, running: true, token: 'a'.repeat(32), repos: [] }) : '{}' }),
      spawn: (_n, cmd) => { assert.equal(cmd, 'vscode-pipe'); return pipeTo(fport); },
    };
    const vs = new VsCodes({ transport, relays: new Relays({ range: [lo, hi], host: '127.0.0.1' }), node: () => node, nodeIds: () => ['autre', 'dev'], log: () => {} });
    try {
      const st = await vs.status('dev', '10.0.0.5:8790');
      assert.equal(st.url, `http://10.0.0.5:${lo + 1}/?tkn=${'a'.repeat(32)}`, '2e machine: 2e port de la plage');
      const r = await get(lo + 1, `/?tkn=${'a'.repeat(32)}`, { host: `10.0.0.5:${lo + 1}` });
      assert.equal(r.status, 200); assert.match(r.body, /faux VS Code/);
    } finally { vs.stopAll(); fake.close(); }
  });

  it('navigateur de test: relais HTTP devant la visionneuse (hôte 127.0.0.1 présenté, page du hub autorisée à l\'afficher), jeton exigé, flux en direct', async () => {
    const [lo, hi] = await freeRange(4);
    const TOKEN = 'b'.repeat(32);
    // fausse visionneuse: mêmes règles que node/browser/viewer.mjs (hôte 127.0.0.1, jeton ?t=, frame-ancestors 127.0.0.1)
    const viewer = createHttpServer((q, s) => {
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(q.headers.host || '')) { s.writeHead(403).end('hôte refusé'); return; }
      const u = new URL(q.url || '/', 'http://x');
      if (u.searchParams.get('t') !== TOKEN) { s.writeHead(403).end('Accès refusé'); return; }
      if (u.pathname === '/events') { s.writeHead(200, { 'content-type': 'text/event-stream' }); s.write('event: page\ndata: {}\n\n'); return; }
      s.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'; frame-ancestors http://127.0.0.1:* http://localhost:*" }).end('visionneuse');
    });
    const vport = await listenLocal(viewer);
    const dir = mkdtempSync(join(tmpdir(), 'relay-')); const db = new Db(join(dir, 'hub.sqlite'));
    db.run('INSERT INTO browsers(key,host,owner,container,token,created_at) VALUES(?,?,?,?,?,?)', 'r_session1', 'dev', 'pr_1', 'syshub-browser-r_session1', TOKEN, Date.now());
    const transport: Transport = { exec: async () => ({ code: 0, stdout: '{}', stderr: '' }), spawn: (_n, cmd) => { assert.equal(cmd, 'docker-browser-pipe r_session1'); return pipeTo(vport); } };
    const br = new Browsers({ db, transport, relays: new Relays({ range: [lo, hi], host: '127.0.0.1' }), nodes: () => [node], vmOf: () => node, log: () => {} });
    try {
      const o = await br.open('r_session1', '10.0.0.5:8790');
      assert.equal(o.url, `http://10.0.0.5:${hi}/?t=${TOKEN}`, 'depuis la fin de la plage');
      const page = await get(hi, `/?t=${TOKEN}`, { host: `10.0.0.5:${hi}` });
      assert.equal(page.status, 200); assert.equal(page.body, 'visionneuse');
      assert.match(String(page.headers['content-security-policy']), /frame-ancestors http:\/\/10\.0\.0\.5:\* https:\/\/10\.0\.0\.5:\*/);
      assert.doesNotMatch(String(page.headers['content-security-policy']), /127\.0\.0\.1/);
      assert.equal((await get(hi, '/?t=faux', { host: `10.0.0.5:${hi}` })).status, 403, 'jeton toujours exigé');
      // flux en direct: les premiers événements arrivent sans attendre la fin de la réponse
      const ev = await new Promise<string>((ok, ko) => {
        const r = request({ host: '127.0.0.1', port: hi, path: `/events?t=${TOKEN}`, headers: { host: `10.0.0.5:${hi}` } }, (res) => {
          res.setEncoding('utf8'); res.once('data', (d: string) => { ok(d); r.destroy(); });
        });
        r.on('error', ko); r.end();
      });
      assert.match(ev, /event: page/);
    } finally { br.stopAll(); viewer.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('relais publiés: l\'application d\'une relecture', () => {
  // la VM Docker existe mais qa1 n'y a pas accès: l'application tourne sur qa1 (relayée par preview-http)
  const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 1 }, { id: 'vm', caps: ['docker'], max_parallel: 1 }];
  const flow = `
name: t-relay
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write index.html <h1>Page de la branche</h1>\\nSTUB write .hub/review.json {\\"summary\\":\\"x\\",\\"open\\":\\"/index.html\\"}\\nSTUB commit feat" }
  - { id: review, type: gate }
edges:
  - { id: e1, from: task, to: build, label: "Fais-le." }
  - { id: e2, from: build, to: review }
`;

  it('lien à l\'adresse du hub avec un secret → cookie → même page sans le secret; sans lui: refusé; la page du hub peut l\'afficher', async () => {
    const [lo, hi] = await freeRange(3);
    const sb = buildSandbox({ nodes: NODES });
    const hub = createHub({ ...sb.cfg, relayPorts: [lo, hi] }); hub.reload(); hub.start();
    const server = createServerFor(hub); const hport = await listenLocal(server);
    try {
      const pr = await hub.engine.start(flow, 'Relais publié');
      const g = await waitFor(() => hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'relecture');
      const info = await waitFor(() => { const i = hub.previews.info(g.id, '10.0.0.5:8790'); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      assert.equal(info.url, `http://10.0.0.5:${hi}`, 'adresse du hub, port de la plage');
      const m = /^\/index\.html\?__syshub_key=([a-f0-9]{36})$/.exec(info.open ?? ''); assert.ok(m, `secret dans le lien: ${info.open}`);
      const key = m[1]!;
      const H = { host: `10.0.0.5:${hi}` };
      assert.equal((await get(hi, '/index.html', H)).status, 403, 'sans le secret');
      assert.equal((await get(hi, `/index.html?__syshub_key=${'0'.repeat(36)}`, H)).status, 403, 'mauvais secret');
      const first = await get(hi, info.open!, H);
      assert.equal(first.status, 302); assert.equal(first.headers.location, '/index.html');
      const cookie = String(first.headers['set-cookie']?.[0] ?? '');
      assert.match(cookie, new RegExp(`^syshub_pv_${hi}=${key}; Path=/; HttpOnly; SameSite=Lax$`));
      const page = await get(hi, '/index.html', { ...H, cookie: `autre=1; syshub_pv_${hi}=${key}` });
      assert.equal(page.status, 200); assert.match(page.body, /Page de la branche/);
      // l'observateur de la page répond à l'adresse du hub (avant: refusé, l'hôte n'était pas 127.0.0.1)
      const rep = JSON.stringify({ text: 'le bouton ne répond pas', url: '/index.html' });
      const J = { ...H, 'content-type': 'application/json', origin: `http://10.0.0.5:${hi}`, 'sec-fetch-site': 'same-origin' };
      const sent = await get(hi, '/__syshub/report', { ...J, cookie: `syshub_pv_${hi}=${key}` }, rep);
      assert.equal(sent.status, 200, sent.body); assert.equal(JSON.parse(sent.body).ok, true);
      assert.equal((await get(hi, '/__syshub/report', { ...J, cookie: `syshub_pv_${hi}=${key}`, origin: 'http://evil.example' }, rep)).status, 403, 'autre site');
      assert.equal((await get(hi, '/__syshub/report', J, rep)).status, 403, 'sans le cookie du relais');
      // l'ancienne forme (sans hôte) reste 127.0.0.1, la page du hub autorise l'iframe à l'adresse du hub
      const csp = String((await get(hport, '/', { host: '10.0.0.5:8790' })).headers['content-security-policy']);
      assert.match(csp, /frame-src 'self' http:\/\/10\.0\.0\.5:\*/); assert.doesNotMatch(csp, /127\.0\.0\.1/);
      await hub.engine.decideGate(g.id, 'fix', 'à revoir');
      await waitFor(() => hub.previews.info(g.id)?.state === 'stopped', 30_000, 'aperçu arrêté');
    } finally { server.close(); await hub.stop(); rmSync(sb.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});
