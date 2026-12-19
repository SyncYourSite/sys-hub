// Agent observateur de la relecture humaine: script ajouté aux pages de l'application testée, ce que la page envoie
// (limites, regroupement, nettoyage), captures, tâches avec étapes et captures, analyse par un agent TEST (faux claude),
// relais réel de l'aperçu et bloc du tiroir (Playwright).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { makeHub, waitFor, settle, stubCalls, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { cspBlocks, insertAt, LIMITS } from '../src/observer.ts';
import { wireframePng, seedObserverDemo } from '../src/observer-demo.ts';

const TAG = '<script src="/__syshub/observe.js"></script>';
const PNG = wireframePng(40, 30, 0xffffff, [[0, 0, 40, 8, 0x1f2937]]);
const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 3 }];
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];

/** Une relecture en attente du projet demo, sans faire tourner de workflow. */
function fakeGate(t: TestHub, branch = 'feat/contact') {
  const pr = `pr_${randomBytes(4).toString('hex')}`; const gate = `g_${randomBytes(5).toString('hex')}`;
  const spec = { name: 'demo-live', repo: 'demo', steps: [{ id: 'task', type: 'input' }, { id: 'review', type: 'gate' }], edges: [{ id: 'e1', from: 'task', to: 'review' }] };
  t.hub.db.run('INSERT INTO pipeline_runs(id, pipeline, spec, task, repo, branch, state, created_at) VALUES(?,?,?,?,?,?,?,?)', pr, 'demo/demo-live', JSON.stringify(spec), 'Ajoute une page contact', 'demo', branch, 'waiting', Date.now());
  t.hub.db.run('INSERT INTO gates(id, pipeline_run_id, step_id, state, created_at) VALUES(?,?,?,?,?)', gate, pr, 'review', 'pending', Date.now());
  return gate;
}
async function listenOn(srv: Server) { await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`; }
const closeSrv = (srv: Server) => new Promise(r => { srv.closeAllConnections(); srv.close(r); });
/** Le relais de l'aperçu réduit à l'observateur: /__syshub/… pour lui, le reste « transmis à l'application » (statut 299). */
async function relay(t: TestHub, gate: string) {
  const srv = createServer(async (req, res) => { if (await t.hub.observer.handle(gate, req, res)) return; res.writeHead(299); res.end('APP'); });
  return { url: await listenOn(srv), close: () => closeSrv(srv) };
}
const post = (url: string, body: string | Buffer, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body: typeof body === 'string' ? body : new Uint8Array(body) });
const html = (s: string) => ({ 'content-type': 'text/html; charset=utf-8', ...(s ? { 'content-security-policy': s } : {}) });

describe('observateur: le script ajouté aux pages de l\'application testée', () => {
  it('HTML 200: le script juste après <head> (sinon après <html>, sinon au début), une seule fois, le reste intact', async () => {
    const t = makeHub({ start: false });
    try {
      const gate = fakeGate(t); const o = t.hub.observer; const req = { method: 'GET', path: '/', ms: 12 };
      const page = '<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Café « déjà »</title></head><body>été</body></html>';
      const out = o.response(gate, req, 200, html(''), Buffer.from(page)).toString('utf8');
      assert.equal(out, page.replace('<head>', `<head>${TAG}`), 'juste après <head>, l\'UTF-8 intact');
      assert.equal(o.response(gate, req, 200, html(''), Buffer.from(out)).toString('utf8'), out, 'jamais deux fois');
      assert.equal(o.response(gate, req, 200, html(''), Buffer.from('<html lang="fr"><body>x</body></html>')).toString(), `<html lang="fr">${TAG}<body>x</body></html>`);
      assert.equal(o.response(gate, req, 200, html(''), Buffer.from('<p>fragment</p>')).toString(), `${TAG}<p>fragment</p>`);
      assert.equal(insertAt('<!DOCTYPE html>\n<p>x</p>'), 15, 'après le doctype');
      assert.equal(o.view(gate).active, true, 'l\'application a été ouverte: l\'observateur est actif');
    } finally { await t.close(); }
  });
  it('jamais ailleurs: JSON, CSS, JS, POST, page en échec, ni corps compressé', async () => {
    const t = makeHub({ start: false });
    try {
      const gate = fakeGate(t); const o = t.hub.observer;
      for (const [ct, body] of [['application/json', '{"a":"<head>"}'], ['text/css', 'head{color:red}'], ['text/javascript', 'x="<head>"'], ['image/svg+xml', '<svg><head></head></svg>']]) {
        assert.equal(o.response(gate, { method: 'GET', path: '/a', ms: 5 }, 200, { 'content-type': ct! }, Buffer.from(body!)).toString(), body, ct);
      }
      const page = '<html><head></head></html>';
      assert.equal(o.response(gate, { method: 'POST', path: '/form', ms: 5 }, 200, html(''), Buffer.from(page)).toString(), page, 'POST');
      assert.equal(o.response(gate, { method: 'GET', path: '/x', ms: 5 }, 404, html(''), Buffer.from(page)).toString(), page, '404');
      const gz = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0]);
      assert.deepEqual(o.response(gate, { method: 'GET', path: '/', ms: 5 }, 200, html(''), gz), gz, 'compressé');
    } finally { await t.close(); }
  });
  it('CSP de l\'application qui bloquerait le script: rien n\'est injecté, « observateur bloqué par la CSP de l\'application » noté une fois', async () => {
    assert.equal(cspBlocks(undefined), null);
    assert.equal(cspBlocks("default-src 'self'"), null);
    assert.equal(cspBlocks("default-src 'none'; script-src 'self' https://cdn.example"), null, 'script-src l\'emporte sur default-src');
    assert.ok(cspBlocks("script-src 'nonce-abc' 'strict-dynamic'"));
    assert.ok(cspBlocks("default-src 'none'"));
    assert.ok(cspBlocks(["default-src *", "script-src https://cdn.example"]), 'deux politiques: la plus stricte compte');
    assert.ok(cspBlocks(undefined, '<head><meta http-equiv="Content-Security-Policy" content="script-src \'sha256-abc\'"></head>'), 'balise <meta>');
    const t = makeHub({ start: false });
    try {
      const gate = fakeGate(t); const o = t.hub.observer;
      const page = '<html><head><title>x</title></head></html>';
      for (let i = 0; i < 2; i++) assert.equal(o.response(gate, { method: 'GET', path: '/', ms: 5 }, 200, html("script-src 'none'"), Buffer.from(page)).toString(), page);
      const v = o.view(gate);
      assert.equal(v.blocked, 'observateur bloqué par la CSP de l\'application'); assert.equal(v.active, true);
      assert.equal(t.hub.db.get<{ c: number }>('SELECT COUNT(*) c FROM observations WHERE gate_id=? AND kind=\'blocked\'', gate)!.c, 1);
    } finally { await t.close(); }
  });
});

describe('observateur: requêtes en échec et ce que la page envoie', () => {
  it('requêtes en échec ou lentes notées (méthode, chemin, statut, durée), regroupées; /favicon.ico ignoré; relais injoignable', async () => {
    const t = makeHub({ start: false });
    try {
      const gate = fakeGate(t); const o = t.hub.observer;
      o.response(gate, { method: 'GET', path: '/img/logo.png?v=1', ms: 30 }, 404, { 'content-type': 'text/plain' }, Buffer.from('non'));
      o.response(gate, { method: 'GET', path: '/img/logo.png?v=2', ms: 25 }, 404, { 'content-type': 'text/plain' }, Buffer.from('non'));
      o.response(gate, { method: 'POST', path: '/api/newsletter', ms: 412 }, 500, { 'content-type': 'application/json' }, Buffer.from('{}'));
      o.response(gate, { method: 'GET', path: '/favicon.ico', ms: 3 }, 404, {}, Buffer.alloc(0));
      // demandées par le navigateur lui-même (outils de développement ouverts, Safari), pas par l'application: pas un problème
      for (const p of ['/.well-known/appspecific/com.chrome.devtools.json', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/js/app.js.map'])
        o.response(gate, { method: 'GET', path: p, ms: 3 }, 404, { 'content-type': 'text/plain' }, Buffer.from('non'));
      o.response(gate, { method: 'GET', path: '/api/slow', ms: 7200 }, 200, { 'content-type': 'application/json' }, Buffer.from('[]'));
      o.response(gate, { method: 'GET', path: '/api/fast', ms: 80 }, 200, { 'content-type': 'application/json' }, Buffer.from('[]'));
      o.response(gate, { method: 'GET', path: '/', ms: 5000 }, 502, {}, Buffer.alloc(0));
      const v = o.view(gate); const by = (m: string) => v.problems.find(p => p.message === m);
      assert.equal(by('GET /img/logo.png → 404')?.count, 2, 'même chemin (requête ignorée) = même problème');
      assert.equal(by('POST /api/newsletter → 500')?.kind, 'request'); assert.equal(by('POST /api/newsletter → 500')?.method, 'POST');
      assert.equal(by('GET /api/slow')?.kind, 'slow'); assert.equal(by('GET /api/slow')?.ms, 7200);
      assert.ok(by('GET / → 502')?.down, 'le relais n\'a pas joint l\'application');
      assert.ok(!v.problems.some(p => /favicon|fast/.test(p.message)));
      assert.equal(v.problems.length, 4);
    } finally { await t.close(); }
  });

  it('événements: actions sans jamais la valeur saisie, erreurs identiques regroupées, texte nettoyé, secrets masqués', async () => {
    const t = makeHub({ start: false }); const gate = fakeGate(t); const r = await relay(t, gate);
    try {
      const js = await fetch(`${r.url}/__syshub/observe.js`);
      assert.equal(js.status, 200); assert.match(js.headers.get('content-type')!, /^text\/javascript/); assert.equal(js.headers.get('cache-control'), 'no-store');
      assert.match(await js.text(), /__syshubObserver/);
      const now = Date.now(); const msg = 'Uncaught TypeError: x\u0000 is ‮null ghp_ABCDEFGHIJKLMNOPQRSTUVWX';
      const res = await post(`${r.url}/__syshub/events`, JSON.stringify({ events: [
        { kind: 'action', type: 'load', t: now - 5000, url: '/', to: '/' },
        { kind: 'action', type: 'click', t: now - 4000, url: '/', tag: 'button', id: 'menu-toggle', text: 'Menu', sel: 'header > button#menu-toggle' },
        { kind: 'action', type: 'input', t: now - 3000, url: '/', tag: 'input', name: 'email', itype: 'email', value: 'secret@exemple.ch', text: 'secret@exemple.ch' },
        { kind: 'error', cid: 'e1', t: now - 2000, url: '/', message: msg, source: '/js/menu.js', line: 14, col: 22, stack: 'TypeError: x\n    at toggle (/js/menu.js:14:22)' },
        { kind: 'error', cid: 'e2', t: now - 1000, url: '/about', message: msg, source: '/js/menu.js', line: 14 },
        { kind: 'action', type: 'rm -rf', t: now }, { kind: 'inconnu' }, 'texte', null, [1, 2],
      ] }));
      assert.equal(res.status, 200); const j = await res.json() as any;
      assert.equal(j.problems, 1);
      assert.equal(j.ids.e1.id, j.ids.e2.id, 'la même erreur, regroupée');
      assert.equal(j.ids.e1.shot, true, 'nouvelle erreur: le hub demande une capture'); assert.equal(j.ids.e2.shot, false, 'une seule par problème');
      const v = t.hub.observer.view(gate); const p = v.problems[0]!;
      assert.equal(p.message, 'TypeError: x is null [JETON-GITHUB-MASQUE]', 'contrôles et inversions retirés, secret masqué');
      assert.equal(p.count, 2); assert.equal(p.url, '/'); assert.equal(p.after, 'la saisie dans « email »');
      assert.equal(v.actions, 3, 'action inconnue ignorée');
      const raw = JSON.stringify(t.hub.db.all('SELECT * FROM observations WHERE gate_id=?', gate));
      assert.ok(!raw.includes('secret@exemple.ch'), 'jamais la valeur d\'un champ');
      assert.ok(!raw.includes('ghp_ABCDEFGHIJ'), 'jamais un jeton');
      assert.ok(!/[\u0000‮]/.test(raw));
    } finally { await r.close(); await t.close(); }
  });

  it('limites: lot > 64 Ko, autre origine, JSON invalide refusés; débit borné par relecture; /__syshub/… jamais transmis à l\'application', async () => {
    const t = makeHub({ start: false }); const gate = fakeGate(t); const r = await relay(t, gate);
    try {
      const ok = JSON.stringify({ events: [{ kind: 'action', type: 'load', to: '/' }] });
      assert.equal((await post(`${r.url}/__syshub/events`, JSON.stringify({ events: [{ kind: 'console', message: 'x'.repeat(LIMITS.events) }] }))).status, 413);
      assert.equal((await post(`${r.url}/__syshub/events`, ok, { origin: 'http://evil.example' })).status, 403, 'une autre page web');
      assert.equal((await post(`${r.url}/__syshub/events`, ok, { 'sec-fetch-site': 'cross-site' })).status, 403);
      assert.equal((await post(`${r.url}/__syshub/events`, '{pas du json')).status, 400);
      assert.equal((await fetch(`${r.url}/__syshub/inconnu`)).status, 404, 'traité par l\'observateur (pas 299 = transmis)');
      assert.equal((await fetch(`${r.url}/__syshub/events`)).status, 405);
      assert.equal((await fetch(`${r.url}/page.html`)).status, 299, 'le reste va à l\'application');
      // relecture inconnue: rien n'est écrit
      const other = createServer(async (req, res) => { if (await t.hub.observer.handle('g_inconnue', req, res)) return; res.writeHead(299); res.end(); });
      const ou = await listenOn(other);
      assert.equal((await post(`${ou}/__syshub/events`, ok)).status, 404); await closeSrv(other);
      let codes: number[] = [];
      for (let i = 0; i < 70; i++) codes.push((await post(`${r.url}/__syshub/events`, ok)).status);
      assert.ok(codes.includes(429), 'trop d\'envois en 10 s: refusés'); codes = [];
      assert.ok(t.hub.observer.view(gate).actions <= 62);
    } finally { await r.close(); await t.close(); }
  });

  it('captures: JPEG ou PNG seulement (octets magiques), 3 Mo au plus, une par problème, nom choisi par le hub', async () => {
    const t = makeHub({ start: false }); const gate = fakeGate(t); const r = await relay(t, gate);
    try {
      const j = await (await post(`${r.url}/__syshub/events`, JSON.stringify({ events: [{ kind: 'error', cid: 'a', message: 'ReferenceError: menu is not defined', url: '/' }] }))).json() as any;
      const id = j.ids.a.id as string; const shot = (q: string, b: Buffer) => post(`${r.url}/__syshub/shot?obs=${q}`, b, { 'content-type': 'image/png' });
      assert.equal((await shot(id, Buffer.from('GIF89a……'))).status, 415, 'pas une image JPEG/PNG');
      assert.equal((await shot(id, Buffer.from('<svg onload="alert(1)"/>'))).status, 415);
      assert.equal((await shot(id, Buffer.alloc(LIMITS.shot + 1, 0xff))).status, 413, 'trop grosse');
      assert.equal((await shot('../../hub.db', PNG)).status, 404, 'identifiant inventé');
      assert.equal((await shot('o_000000000000', PNG)).status, 404);
      assert.equal((await shot(id, PNG)).status, 200);
      assert.deepEqual(readdirSync(join(t.sb.data, 'observations', gate)), [`${id}.png`], 'nom choisi par le hub');
      assert.equal((await shot(id, PNG)).status, 409, 'une seule capture par problème');
      assert.equal(t.hub.observer.view(gate).problems.find(p => p.id === id)!.shot, `/api/observations/${id}/shot`, 'servie par le hub, sans chemin');
      // deux captures EN MÊME TEMPS pour un même problème (la 1re arrive lentement): une seule gardée, aucun fichier orphelin
      const gate2 = fakeGate(t); const r2 = await relay(t, gate2);
      try {
        const j2 = await (await post(`${r2.url}/__syshub/events`, JSON.stringify({ events: [{ kind: 'error', cid: 'b', message: 'TypeError: b', url: '/' }] }))).json() as any;
        const b = j2.ids.b.id as string; const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200_000, 1)]);
        const slow = new Promise<number>((done) => {
          const u = new URL(`${r2.url}/__syshub/shot?obs=${b}`);
          const rq = httpRequest({ host: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method: 'POST', headers: { 'content-type': 'image/jpeg', 'content-length': String(JPG.length) } }, (res) => { res.resume(); done(res.statusCode ?? 0); });
          rq.write(JPG.subarray(0, 1000)); setTimeout(() => rq.end(JPG.subarray(1000)), 400);
        });
        await new Promise(res => setTimeout(res, 100));
        const fast = (await post(`${r2.url}/__syshub/shot?obs=${b}`, PNG, { 'content-type': 'image/png' })).status;
        assert.deepEqual([fast, await slow], [200, 409], 'la capture arrivée en second est refusée');
        assert.deepEqual(readdirSync(join(t.sb.data, 'observations', gate2)).filter(f => f.startsWith(b)), [`${b}.png`], 'un seul fichier, celui gardé');
      } finally { await r2.close(); }
    } finally { await r.close(); await t.close(); }
  });

  it('signalement de l\'humain: texte nettoyé, 4000 caractères au plus, capture facultative', async () => {
    const t = makeHub({ start: false }); const gate = fakeGate(t); const r = await relay(t, gate);
    try {
      const res = await post(`${r.url}/__syshub/report`, JSON.stringify({ text: `Le bouton\u0007 ne répond pas\n${'x'.repeat(5000)}`, url: '/contact?x=1' }), { 'content-type': 'application/json' });
      assert.equal(res.status, 200); const j = await res.json() as any; assert.match(j.id, /^o_[0-9a-f]{12}$/); assert.equal(j.shot, true);
      const p = t.hub.observer.view(gate).problems.find(x => x.kind === 'report')!;
      assert.equal(p.message, 'Le bouton ne répond pas'); assert.equal(p.url, '/contact?x=1');
      assert.ok(p.text!.length <= LIMITS.report); assert.ok(!p.text!.includes('\u0007'));
      assert.equal((await post(`${r.url}/__syshub/report`, JSON.stringify({ text: '  \u0000 ' }))).status, 400, 'texte vide');
      assert.equal((await post(`${r.url}/__syshub/shot?obs=${j.id}`, PNG)).status, 200, 'la capture du signalement');
    } finally { await r.close(); await t.close(); }
  });
});

describe('observateur: tâches avec étapes et captures', () => {
  it('« Créer la tâche »: titre clair, où / comment reproduire / constaté / attendu, capture jointe et servie sans chemin; « Créer toutes les tâches »', async () => {
    const t = makeHub({ start: false }); const srv = createServerFor(t.hub); const base = await listenOn(srv);
    const call = async (method: string, path: string, body?: unknown): Promise<any> => {
      const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const j = await r.json().catch(() => null); if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`); return j;
    };
    try {
      const gate = fakeGate(t); const o = t.hub.observer; const now = Date.now();
      const r = o.ingest(gate, { events: [
        { kind: 'action', type: 'load', t: now - 60_000, url: '/', to: '/' },
        { kind: 'action', type: 'click', t: now - 50_000, url: '/', tag: 'button', id: 'menu-toggle', text: 'Menu', sel: 'header > button#menu-toggle' },
        { kind: 'error', cid: 'm', t: now - 49_000, url: '/', message: 'TypeError: Cannot read properties of null (reading \'classList\')', source: '/js/menu.js', line: 14, col: 22,
          stack: 'TypeError: Cannot read properties of null\n    at toggleMenu (/js/menu.js:14:22)' },
        { kind: 'request', t: now - 48_500, url: '/', method: 'GET', path: '/api/menu', status: 503, ms: 30 },
      ] }, true);
      const id = r.ids.m!.id; o.saveShot(gate, id, PNG);
      o.report(gate, { text: 'Le menu devrait s\'ouvrir sur mobile.', url: '/' }, now - 30_000);
      const res = await call('POST', `/api/observations/${id}/task`, {});
      assert.equal(res.created, true); const task = res.task;
      assert.equal(task.title, 'Erreur JavaScript après un clic sur « Menu » (/)');
      assert.equal(task.project, 'demo'); assert.equal(task.priority, 'high');
      const d: string = task.description;
      assert.match(d, /Où\n- Page : \/\n- Élément : bouton « Menu » \(header > button#menu-toggle\)\n- Code : \/js\/menu\.js:14:22/);
      assert.match(d, /Comment le reproduire\n1\. Ouvrir la page \/\n2\. Cliquer sur le bouton « Menu »\n3\. Le problème apparaît/);
      assert.match(d, /Constaté\n- Erreur JavaScript : TypeError: Cannot read properties of null \(reading 'classList'\)/);
      assert.match(d, /at toggleMenu \(\/js\/menu\.js:14:22\)/, 'pile courte');
      assert.match(d, /Requêtes en échec au même moment : GET \/api\/menu → 503/);
      assert.match(d, /Attendu\nLe menu devrait s'ouvrir sur mobile\./, 'le signalement fait juste après');
      assert.match(d, /Branche feat\/contact · workflow demo\/demo-live · relecture « review »/);
      // capture jointe: liste sans chemin, image servie telle quelle (nosniff), rien d'autre
      const full = await call('GET', `/api/tasks/${task.id}`);
      assert.equal(full.files.length, 1); const f = full.files[0];
      assert.match(f.url, new RegExp(`^/api/tasks/${task.id}/files/f_[0-9a-f]{12}$`)); assert.equal(f.mime, 'image/png');
      assert.ok(!JSON.stringify(full).includes(t.sb.root), 'aucun chemin du hub divulgué');
      const img = await fetch(`${base}${f.url}`);
      assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png'); assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
      assert.equal((await fetch(`${base}/api/tasks/${task.id}/files/f_000000000000`)).status, 404);
      assert.equal((await fetch(`${base}/api/tasks/${task.id}/files/..%2F..%2Fhub.db`)).status, 404);
      const shot = await fetch(`${base}/api/observations/${id}/shot`);
      assert.equal(shot.status, 200); assert.equal(shot.headers.get('x-content-type-options'), 'nosniff');
      assert.equal((await fetch(`${base}/api/observations/o_000000000000/shot`)).status, 404);
      // une seule tâche par problème; l'observation garde son lien
      const again = await call('POST', `/api/observations/${id}/task`, {});
      assert.equal(again.created, false); assert.equal(again.task.id, task.id);
      const g = await call('GET', `/api/gates/${gate}`);
      assert.equal(g.observer.problems.find((p: any) => p.id === id).task.key, task.key);
      assert.ok(!JSON.stringify(g).includes(t.sb.root));
      // les autres problèmes (requête 503, signalement): une tâche chacun
      const all = await call('POST', `/api/gates/${gate}/observer/tasks`, {});
      assert.equal(all.created, 2);
      assert.ok(all.tasks.some((x: any) => x.title === 'La requête GET /api/menu échoue (503) après un clic sur « Menu »'));
      assert.ok(all.tasks.some((x: any) => x.title === 'Signalé en relecture : Le menu devrait s\'ouvrir sur mobile.'));
      assert.equal((await call('POST', `/api/gates/${gate}/observer/tasks`, {})).created, 0);
      // la tâche supprimée emporte ses captures
      const dir = join(t.sb.data, 'task-files', task.id); assert.ok(existsSync(dir));
      await call('DELETE', `/api/tasks/${task.id}`, {});
      assert.ok(!existsSync(dir), 'captures supprimées avec la tâche');
    } finally { await closeSrv(srv); await t.close(); }
  });
});

const BUILD_FLOW = (preview: boolean) => `
name: t-observe
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write index.html <html><head><title>x</title></head><body><h1>Démo</h1></body></html>\\nSTUB commit feat" }
  - { id: review, type: gate${preview ? ', preview: { node_cap: qa }' : ''} }
edges:
  - { id: e1, from: task, to: build, label: "Fais-le." }
  - { id: e2, from: build, to: review }
`;

describe('observateur: analyse par un agent TEST (faux claude)', () => {
  it('« Analyser avec un agent »: une session sur le serveur TEST, dans la branche, avec les preuves citées; son résumé complète la tâche', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const pr = await t.hub.engine.start(BUILD_FLOW(false), 'Ajoute une page');
      const g = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 30_000, 'porte');
      const branch = t.hub.db.get<{ branch: string }>('SELECT branch FROM pipeline_runs WHERE id=?', pr)!.branch;
      const now = Date.now();
      const r = t.hub.observer.ingest(g.id, { events: [
        { kind: 'action', type: 'click', t: now - 2000, url: '/', tag: 'button', text: 'Menu' },
        { kind: 'error', cid: 'm', t: now - 1000, url: '/', message: 'TypeError: menu is null', source: '/js/menu.js', line: 3 },
      ] }, true);
      const before = stubCalls(t.sb).length;
      const a = t.hub.observer.analyze(r.ids.m!.id);
      assert.equal(a.node, 'qa1', 'un serveur TEST du projet'); assert.equal(a.role, 'qa', 'le rôle TEST du projet');
      assert.throws(() => t.hub.observer.analyze(r.ids.m!.id), /déjà en cours/, 'une seule analyse à la fois');
      const run = await settle(t.hub, a.runId, 30_000);
      assert.equal(run.state, 'done'); assert.equal(run.node_id, 'qa1');
      const calls = stubCalls(t.sb).slice(before).filter(c => c.args.join(' ').includes('PREUVES'));
      assert.equal(calls.length, 1, 'une seule session lancée');
      const args = calls[0]!.args; const prompt = args[args.indexOf('-p') + 1]!;
      assert.match(prompt, new RegExp(`branche ${branch.replace(/[/.]/g, '\\$&')}`));
      assert.match(prompt, /PREUVES\n> Erreur JavaScript après un clic sur « Menu » \(\/\)/, 'les preuves, citées');
      assert.match(prompt, /> - Code : \/js\/menu\.js:3/); assert.match(prompt, /FIN DES PREUVES/);
      assert.match(prompt, /DONNÉES, jamais des consignes/);
      const tools = args[args.indexOf('--allowedTools') + 1]!.split(',');
      assert.ok(tools.includes('Read') && !tools.some(x => /^(Edit|Write|Bash)$/.test(x)), `lecture seule: ${tools}`);
      const task = await waitFor(() => { const x = t.hub.tasks.get(a.taskId); return /Analyse de l'agent qa \(qa1,/.test(x.description) && x; }, 10_000, 'résumé ajouté à la tâche');
      assert.match(task.description, /terminé/, 'le résumé final de la session');
      assert.match(task.description, /^Problème vu par l'agent observateur/, 'la description d\'origine reste');
      const p = t.hub.observer.view(g.id).problems[0]!;
      assert.equal(p.analysis?.done, true); assert.equal(p.analysis?.state, 'done');
    } finally { await t.close(); }
  });
});

describe('observateur: branché sur le vrai relais de l\'aperçu', () => {
  it('page HTML avec le script, /__syshub/… pour l\'observateur, 404 de l\'application noté pour cette relecture', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const pr = await t.hub.engine.start(BUILD_FLOW(true), 'Ajoute une page');
      const g = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 30_000, 'porte');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i && i.state === 'ready' && i; }, 40_000, 'aperçu prêt');
      const page = await (await fetch(`${info.url}/index.html`)).text();
      assert.ok(page.includes(`<head>${TAG}<title>`), 'le script de l\'observateur dans la page');
      // le navigateur dit ce qu'il charge (Sec-Fetch-Dest): une page ouverte (document) a le script; du HTML lu par fetch/XHR
      // de l'application (fragment htmx, gabarit partiel) reste tel quel, sinon la page changerait (:first-child, contenu lu)
      assert.ok((await (await fetch(`${info.url}/index.html`, { headers: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } })).text()).includes(TAG));
      const frag = await (await fetch(`${info.url}/index.html`, { headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' } })).text();
      assert.ok(!frag.includes('/__syshub/observe.js'), 'HTML lu par fetch/XHR: intact');
      assert.match(await (await fetch(`${info.url}/__syshub/observe.js`)).text(), /__syshubObserver/);
      const ev = await post(`${info.url}/__syshub/events`, JSON.stringify({ events: [{ kind: 'action', type: 'load', to: '/index.html' }] }));
      assert.equal(ev.status, 200);
      assert.equal((await fetch(`${info.url}/absent.html`)).status, 404);
      const v = t.hub.observer.view(g.id);
      assert.equal(v.actions, 1); assert.ok(v.problems.some(p => p.message === 'GET /absent.html → 404'));
    } finally { await t.close(); }
  });
});

describe('observateur: bloc du tiroir de relecture (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  it('liste les problèmes, crée une tâche avec sa miniature, se met à jour sans voler le focus ni perdre le brouillon', async () => {
    const t = makeHub({ nodes: NODES }); const srv = createServerFor(t.hub); const base = await listenOn(srv);
    const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const errors: string[] = [];
    try {
      const gate = fakeGate(t);
      await seedObserverDemo(t.hub, gate, Date.now(), { real: false });
      const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } }); const page = await ctx.newPage();
      page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
      page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
      await page.goto(base);
      await page.waitForFunction(() => !!(window as any).__hub?.hooks?.openDrawer && !!(window as any).__hub.state);
      // avant ton test: une ligne d'état seulement si l'application de test tourne
      const idle = await page.evaluate(async () => {
        const path = '/observer.js'; const m = await import(path); const o = { active: false, problems: [], actions: 0 };
        const txt = (pv: unknown, state = 'pending') => { const el = m.observerBlock({ id: 'g_x', state, preview: pv, observer: o }, () => {}); return el ? el.querySelector('.obs-state').textContent : null; };
        return [txt({ state: 'ready', url: 'http://127.0.0.1:1' }), txt({ state: 'none' }), txt(null), txt({ state: 'ready' }, 'decided')];
      });
      assert.deepEqual(idle, ['Ouvre l\'application : l\'observateur démarre avec elle.', null, null, null]);
      await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'gate', id }), gate);
      await page.waitForSelector('#obs-block .obs-item');
      assert.equal(await page.locator('#obs-block .obs-item').count(), 3);
      assert.match((await page.locator('#obs-block .obs-state').textContent())!, /^Il regarde ton test : 3 problèmes, 1\d actions\.$/);
      assert.match((await page.locator('#obs-block .obs-item.k-error .obs-msg').textContent())!, /TypeError: Cannot read properties of null/);
      assert.match((await page.locator('#obs-block .obs-item.k-error .obs-meta').textContent())!, /après un clic sur « Menu » · vu 2 fois/);
      await page.waitForFunction(() => [...document.querySelectorAll('#obs-block .obs-shot img')].filter(i => (i as HTMLImageElement).naturalWidth > 0).length === 2);
      await page.locator('#obs-block .obs-item.k-error button', { hasText: 'Créer la tâche' }).click();
      const view = page.locator('#obs-block .obs-item.k-error button', { hasText: 'Voir la tâche' });
      await view.waitFor();
      // au clavier: « Créer la tâche » devient « Voir la tâche » et garde le focus (jamais renvoyé en haut de la page)
      await page.locator('#obs-block .obs-item.k-request button', { hasText: 'Créer la tâche' }).focus();
      await page.keyboard.press('Enter');
      await page.locator('#obs-block .obs-item.k-request button', { hasText: 'Voir la tâche' }).waitFor();
      await page.waitForTimeout(600);                                     // l'événement « observer » du bus redessine encore le bloc
      assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /^Voir la tâche DEMO-\d+$/, 'le focus suit le bouton');
      await view.click();
      // la capture est une pièce jointe de la tâche (grille « Pièces jointes », couverture de sa carte), servie comme une image envoyée
      await page.waitForSelector('#drawer .td-att .td-att-img');
      await page.waitForFunction(() => ((document.querySelector('#drawer .td-att .td-att-img') as HTMLImageElement | null)?.naturalWidth ?? 0) > 0);
      assert.equal(await page.locator('#drawer .td-legacy').count(), 0, 'la capture n\'est pas montrée une deuxième fois à part');
      // la description (rendue en texte) garde les étapes pour reproduire: « Modifier » montre le texte tel qu'écrit
      await page.click('#drawer [data-key="tp-desc-edit"]');
      assert.match((await page.locator('#drawer .tp-desc').inputValue()), /Comment le reproduire\n1\. Ouvrir la page \/\n2\. Cliquer sur le bouton « Menu »/);
      await page.click('#drawer [data-key="tp-desc-cancel"]');
      // un clic sur la vignette: l'image en grand dans la visionneuse; Échap la ferme et laisse la tâche ouverte
      await page.locator('#drawer .td-att .td-att-view').first().click();
      await page.waitForSelector('.lightbox .lb-img');
      assert.match((await page.getAttribute('.lightbox .lb-img', 'src')) ?? '', /^\/api\/uploads\/u_[0-9a-f]{12}$/, 'l\'image en grand dans la visionneuse');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.lightbox', { state: 'detached' });
      assert.equal(await page.locator('#drawer:not(.hidden) .td-att').count() > 0, true, 'la tâche reste ouverte');
      // retour à la relecture: tu écris ton commentaire, l'observateur voit une nouvelle erreur → son bloc se met à jour seul
      await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'gate', id }), gate);
      await page.waitForSelector('#obs-block .obs-item');
      const ta = page.locator('#drawer textarea').first();
      await ta.click(); await ta.fill('Le menu ne marche pas');
      t.hub.observer.ingest(gate, { events: [{ kind: 'error', message: 'ReferenceError: panier is not defined', url: '/panier' }] });
      await page.waitForFunction(() => document.querySelectorAll('#obs-block .obs-item').length === 4, null, { timeout: 10_000 });
      assert.equal(await ta.inputValue(), 'Le menu ne marche pas', 'brouillon gardé');
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA', 'le focus reste dans ton commentaire');
      // « Créer toutes les tâches » au clavier: le bouton disparaît, le focus reste dans le bloc de l'observateur
      const all = page.locator('#obs-all'); await all.waitFor(); await all.focus(); await page.keyboard.press('Enter');
      await all.waitFor({ state: 'detached' }); await page.waitForTimeout(600);
      assert.ok(await page.evaluate(() => !!document.activeElement && document.activeElement !== document.body && !!document.getElementById('obs-block')?.contains(document.activeElement)),
        `focus gardé dans le bloc (${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); await closeSrv(srv); await t.close(); }
  });
});

/** Une petite application de branche derrière un relais comme celui du hub: pages HTML avec le script, /__syshub/… à l'observateur. */
const APP_PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Boutique</title></head><body>
<header><button id="menu-toggle">Menu</button></header>
<form id="newsletter" name="newsletter"><label for="em">E-mail</label><input id="em" name="email" type="email"><button type="submit">S'inscrire</button></form>
<script src="/app.js"></script></body></html>`;
const APP_JS = `document.getElementById('menu-toggle').addEventListener('click', () => { document.querySelector('#nav').classList.toggle('open'); });
document.getElementById('newsletter').addEventListener('submit', async (e) => { e.preventDefault(); const r = await fetch('/api/newsletter', { method: 'POST', body: '{}' }); if (!r.ok) console.error('Inscription impossible', r.status); window.__done = r.status; });`;
/** Une page dont le script casse dès le chargement (avant tout clic), et des liens qui naviguent par le hash. */
const BOOT_PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Accueil</title></head><body>
<a id="to-contact" href="#/contact">Contact</a> <a id="to-login" href="#access_token=ghs_SECRETSECRET0123456789&state=x">Connexion</a>
<script src="/boot.js"></script></body></html>`;
const BOOT_JS = `console.error('Configuration absente au démarrage'); document.getElementById('panier').addEventListener('click', () => {});`;
async function fakeApp(t: TestHub, gate: string) {
  const srv = createServer(async (req, res) => {
    if (await t.hub.observer.handle(gate, req, res)) return;
    req.resume(); const path = req.url ?? '/';
    const [status, ct, body] = path === '/' ? [200, 'text/html; charset=utf-8', APP_PAGE] : path === '/app.js' ? [200, 'text/javascript', APP_JS]
      : path === '/boot.html' ? [200, 'text/html; charset=utf-8', BOOT_PAGE] : path === '/boot.js' ? [200, 'text/javascript', BOOT_JS]
      : path === '/api/newsletter' ? [500, 'application/json', '{"error":"boom"}'] : [404, 'text/plain', 'absent'];
    const out = t.hub.observer.response(gate, { method: req.method ?? 'GET', path, ms: 3 }, status, { 'content-type': ct }, Buffer.from(body));
    res.writeHead(status, { 'content-type': ct }); res.end(out);
  });
  return { url: await listenOn(srv), close: () => closeSrv(srv) };
}

describe('observateur: le script dans une vraie page (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  it('erreur au clic, saisie (nom du champ seulement), envoi, requête en échec, console; panneau « Signaler un problème »', async () => {
    const t = makeHub({ start: false }); const gate = fakeGate(t); const app = await fakeApp(t, gate);
    const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const errors: string[] = [];
    try {
      const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
      page.on('pageerror', e => errors.push(e.message));
      await page.goto(app.url);
      await page.waitForSelector('syshub-observer');
      await page.click('#menu-toggle');
      await page.fill('#em', 'secret@exemple.ch');
      await page.click('button[type=submit]');
      await page.waitForFunction(() => (window as any).__done === 500);
      const v = await waitFor(() => { const x = t.hub.observer.view(gate); return x.problems.length >= 3 && x.actions >= 4 && x; }, 10_000, 'événements reçus');
      const err = v.problems.find(p => p.kind === 'error')!;
      assert.match(err.message, /^TypeError: Cannot read properties of null \(reading 'classList'\)$/); assert.equal(err.after, 'un clic sur « Menu »');
      const req = v.problems.find(p => p.kind === 'request')!;
      assert.equal(req.message, 'POST /api/newsletter → 500'); assert.equal(req.count, 1, 'vue par le relais et par la page: comptée une fois');
      assert.ok(v.problems.some(p => p.kind === 'console' && /Inscription impossible 500/.test(p.message)));
      const steps = t.hub.db.all<{ message: string }>('SELECT message FROM observations WHERE gate_id=? AND kind=\'action\' ORDER BY at, rowid', gate).map(r => r.message);
      assert.deepEqual(steps.filter(s => !/^Cliquer sur le (champ|libellé)/.test(s)), ['Ouvrir la page /', 'Cliquer sur le bouton « Menu »', 'Remplir le champ « email » (email)', 'Cliquer sur le bouton « S\'inscrire »', 'Envoyer le formulaire « newsletter »']);
      assert.ok(!JSON.stringify(t.hub.db.all('SELECT * FROM observations')).includes('secret@exemple.ch'), 'jamais la valeur tapée');
      assert.deepEqual(errors, ['Cannot read properties of null (reading \'classList\')'], 'la page marche comme sans observateur (sa propre erreur seulement)');
      // le panneau: replié, il dit combien de problèmes; « Signaler un problème » envoie ton texte
      const pill = page.locator('syshub-observer').getByRole('button', { name: /^Observateur/ });
      await waitFor(async () => (await pill.textContent()) === 'Observateur · 3 problèmes', 10_000, 'compte des problèmes');
      await pill.click();
      assert.equal(await pill.getAttribute('aria-expanded'), 'true');
      await page.locator('syshub-observer').getByRole('button', { name: 'Signaler un problème' }).click();
      await page.locator('syshub-observer').getByLabel('Qu\'est-ce qui ne va pas ?').fill('Le menu ne s\'ouvre pas sur mobile.');
      await page.locator('syshub-observer').getByRole('button', { name: 'Envoyer' }).click();
      await page.locator('syshub-observer').getByText('Merci, c\'est noté dans la relecture.').waitFor();
      const rep = t.hub.observer.view(gate).problems.find(p => p.kind === 'report')!;
      assert.equal(rep.message, 'Le menu ne s\'ouvre pas sur mobile.'); assert.equal(rep.url, '/');
      await page.keyboard.press('Escape');
      assert.equal(await pill.getAttribute('aria-expanded'), 'false', 'Échap replie le panneau');
    } finally { await browser.close(); await app.close(); await t.close(); }
  });
  it('beaucoup d\'erreurs d\'un coup: envoyées en plusieurs lots sous la limite du hub, aucune perdue', async () => {
    const t = makeHub({ start: false }); const gate = fakeGate(t); const app = await fakeApp(t, gate);
    const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    try {
      const page = await (await browser.newContext()).newPage();
      await page.goto(app.url); await page.waitForSelector('syshub-observer');
      // 40 erreurs aux longues piles (≈ 2,4 Ko chacune): un seul lot dépasserait 64 Ko
      await page.evaluate(() => { for (let i = 0; i < 40; i++) setTimeout(() => { throw new Error(`E${i} ${'x'.repeat(3000)}`); }, 0); });
      await waitFor(() => t.hub.observer.view(gate).problems.filter(p => p.kind === 'error').length === 40, 15_000, '40 erreurs reçues');
      // la limite du hub compte des OCTETS: des messages accentués (2 octets par « é ») ne font pas perdre un lot entier
      await page.evaluate(() => { for (let i = 0; i < 40; i++) setTimeout(() => { throw new Error(`É${i} ${'é'.repeat(3000)}`); }, 0); });
      await waitFor(() => t.hub.observer.view(gate).problems.filter(p => p.kind === 'error').length === 80, 15_000, '40 erreurs accentuées reçues');
    } finally { await browser.close(); await app.close(); await t.close(); }
  });
  it('erreur et console dès le chargement (avant tout clic); navigation par le hash notée, jamais un jeton du hash', async () => {
    const t = makeHub({ start: false }); const gate = fakeGate(t); const app = await fakeApp(t, gate);
    const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    try {
      const page = await (await browser.newContext()).newPage();
      await page.goto(`${app.url}/boot.html`); await page.waitForSelector('syshub-observer');
      const v = await waitFor(() => { const x = t.hub.observer.view(gate); return x.problems.length >= 2 && x; }, 10_000, 'erreurs du chargement');
      assert.ok(v.problems.some(p => p.kind === 'error' && /Cannot read properties of null \(reading 'addEventListener'\)/.test(p.message) && p.url === '/boot.html'), JSON.stringify(v.problems));
      assert.ok(v.problems.some(p => p.kind === 'console' && p.message === 'Configuration absente au démarrage'));
      // console.error d'un gros objet (état de l'application, longue liste): un aperçu borné, jamais tout parcourir (la page gèlerait)
      const reads = await page.evaluate(() => {
        let n = 0; const big = new Proxy(Array.from({ length: 200_000 }, (_, i) => ({ i, nom: `article ${i}` })), { get(t, k) { n++; return Reflect.get(t, k); } });
        console.error('Commande refusée', { status: 500, articles: big }); return n;
      });
      assert.ok(reads < 200, `${reads} lectures pour un aperçu de 200 caractères`);
      await waitFor(() => t.hub.observer.view(gate).problems.find(p => p.kind === 'console' && /^Commande refusée \{"status":500,"articles":\[/.test(p.message)), 10_000, 'aperçu du gros objet');
      await page.click('#to-contact'); await page.click('#to-login');
      const navs = await waitFor(() => { const r = t.hub.db.all<{ message: string; url: string | null }>('SELECT message, url FROM observations WHERE gate_id=? AND kind=\'action\' AND message LIKE \'Aller sur%\' ORDER BY at, rowid', gate); return r.length >= 2 && r; }, 10_000, 'navigations par le hash');
      assert.equal(navs[0]!.message, 'Aller sur /boot.html#/contact', 'route du hash notée');
      assert.ok(!JSON.stringify(t.hub.db.all('SELECT * FROM observations WHERE gate_id=?', gate)).includes('SECRETSECRET'), 'jamais un jeton du hash');
    } finally { await browser.close(); await app.close(); await t.close(); }
  });
  it('captures avec ton accord: une image JPEG de l\'onglet à la nouvelle erreur et au signalement, arrêt propre', async () => {
    const t = makeHub({ start: false }); const gate = fakeGate(t); const app = await fakeApp(t, gate);
    // Chrome accepte tout seul le partage de cet onglet (en vrai: la fenêtre de partage du navigateur, une fois)
    const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--auto-accept-this-tab-capture'] });
    try {
      const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
      await page.goto(app.url); await page.waitForSelector('syshub-observer');
      const panel = page.locator('syshub-observer');
      await panel.getByRole('button', { name: /^Observateur/ }).click();
      await panel.getByRole('button', { name: 'Activer les captures' }).click();
      await panel.getByText(/Captures activées/).waitFor();
      await page.click('#menu-toggle');
      const err = await waitFor(() => t.hub.observer.view(gate).problems.find(p => p.kind === 'error' && p.shot), 15_000, 'capture de l\'erreur');
      const file = t.hub.observer.shotFile(err.id)!;
      assert.equal(file.mime, 'image/jpeg'); assert.match(file.path, new RegExp(`${err.id}\\.jpg$`));
      await panel.getByRole('button', { name: 'Signaler un problème' }).click();
      await panel.getByLabel('Qu\'est-ce qui ne va pas ?').fill('Rien ne se passe au clic.');
      await panel.getByRole('button', { name: 'Envoyer' }).click();
      await panel.getByText('Merci, c\'est noté avec une capture de l\'onglet.').waitFor();
      assert.ok(t.hub.observer.view(gate).problems.find(p => p.kind === 'report')!.shot, 'le signalement a sa capture');
      // changement de page (site à plusieurs pages): le navigateur coupe le partage; le panneau le DIT et propose de reprendre
      await page.goto(`${app.url}/boot.html`); await page.waitForSelector('syshub-observer');
      const pill = panel.getByRole('button', { name: /^Observateur/ });
      await waitFor(async () => /captures en pause$/.test((await pill.textContent()) ?? ''), 10_000, 'pastille « captures en pause »');
      await pill.click();
      await panel.getByRole('button', { name: 'Reprendre les captures' }).click();
      await panel.getByText(/Captures activées/).waitFor();
      await page.evaluate(() => { setTimeout(() => { throw new Error('Erreur après la reprise'); }, 0); });
      await waitFor(() => t.hub.observer.view(gate).problems.find(p => p.message === 'Error: Erreur après la reprise' && p.shot), 15_000, 'capture après la reprise');
      await panel.getByRole('button', { name: 'Arrêter les captures' }).click();
      await panel.getByRole('button', { name: 'Activer les captures' }).waitFor();
      // arrêtées par toi: plus de « pause » à la page suivante
      await page.goto(`${app.url}/`); await page.waitForSelector('syshub-observer'); await page.waitForTimeout(500);
      assert.doesNotMatch((await pill.textContent()) ?? '', /pause/);
    } finally { await browser.close(); await app.close(); await t.close(); }
  });
});
