import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect, type AddressInfo } from 'node:net';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, settle, waitFor, agentTask, sleep, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { Obsidian } from '../src/obsidian.ts';

async function boot(token?: string) {
  const t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }], token });
  const server = createServerFor(t.hub);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port; const base = `http://127.0.0.1:${port}`;
  return { t, base, port, close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); } };
}
const J = (extra: Record<string, string> = {}) => ({ 'content-type': 'application/json', ...extra });
const post = (base: string, path: string, body: unknown = {}, headers = J()) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });

describe('API HTTP', () => {
  let c: Awaited<ReturnType<typeof boot>>;
  before(async () => { c = await boot(); });
  after(async () => { await c.close(); });

  it('sert l\'interface avec les en-têtes de sécurité (CSP stricte, nosniff, pas de cache)', async () => {
    const r = await fetch(c.base + '/');
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type')!, /text\/html/);
    assert.match(r.headers.get('content-security-policy')!, /default-src 'self'/); assert.doesNotMatch(r.headers.get('content-security-policy')!, /unsafe-inline|unsafe-eval/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.equal(r.headers.get('cache-control'), 'no-store'); assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal((await fetch(c.base + '/app.js')).status, 200); assert.equal((await fetch(c.base + '/style.css')).status, 200);
    assert.equal((await fetch(c.base + '/../package.json')).status, 404); assert.equal((await fetch(c.base + '/src/hub.ts')).status, 404);
  });

  it('état global, nœuds et pipelines', async () => {
    const s = await (await fetch(c.base + '/api/state')).json() as any;
    assert.deepEqual(s.nodes.map((n: any) => n.id).sort(), ['dev', 'qa1']);
    assert.ok(s.nodes.every((n: any) => n.local === undefined && n.key === undefined), 'rien de sensible dans la liste des nœuds');
    assert.ok(s.pipelines.some((p: any) => p.id === 'demo/feature-standard.yml'));
    const p = await (await fetch(c.base + '/api/pipelines/demo/feature-standard.yml')).json() as any;
    assert.equal(p.errors.length, 0); assert.equal(p.pipeline.steps.length, 6); assert.match(p.yaml, /name: feature-standard/);
  });

  it('CSRF: POST refusé sans JSON, avec une autre origine; accepté avec la bonne', async () => {
    assert.equal((await fetch(c.base + '/api/reindex', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await fetch(c.base + '/api/reindex', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' })).status, 415);
    assert.equal((await post(c.base, '/api/reindex', {}, J({ origin: 'http://evil.example' }))).status, 403);
    assert.equal((await post(c.base, '/api/reindex', {}, J({ origin: c.base }))).status, 200);
    assert.equal((await post(c.base, '/api/reindex', {})).status, 200, 'sans Origin (CLI): accepté');
  });

  it('corps trop gros ou JSON invalide: refus propre', async () => {
    assert.equal((await fetch(c.base + '/api/reindex', { method: 'POST', headers: J(), body: '{pas json' })).status, 400);
    assert.equal((await fetch(c.base + '/api/reindex', { method: 'POST', headers: J(), body: JSON.stringify({ x: 'a'.repeat(1_100_000) }) })).status, 413);
    assert.equal((await fetch(c.base + '/api/nimporte/quoi')).status, 404);
  });

  it('en-tête Host ou adresse illisible: 400, sans jeton sur n\'importe quelle route, et le hub reste debout', async () => {
    // fetch refuse un tel en-tête: la requête part telle quelle sur une socket
    const raw = (target: string, host: string) => new Promise<string>((res, rej) => {
      const s = connect(c.port, '127.0.0.1', () => s.end(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      let out = ''; s.setEncoding('utf8'); s.on('data', d => { out += d; }); s.on('end', () => res(out)); s.on('error', rej);
    });
    for (const [target, host] of [['/healthz', 'a b'], ['/api/state', 'a b'], ['/', 'a b'], ['http://[/healthz', '127.0.0.1']]) {
      const r = await raw(target, host);
      assert.match(r, /^HTTP\/1\.1 400 /, `${target} (Host: ${host}) → ${r.split('\r\n')[0] || '(réponse vide : le hub est tombé)'}`);
      assert.match(r, /x-content-type-options: nosniff/i, 'mêmes en-têtes de sécurité que les autres réponses');
    }
    const h = await fetch(c.base + '/healthz');
    assert.equal(h.status, 200, 'toujours debout'); assert.deepEqual(await h.json(), { ok: true });
  });

  it('relais Obsidian (dans le processus du hub): une adresse illisible répond 400, sans jeton, et le relais reste debout', async () => {
    // le relais seul, sans conteneur: port libre, conteneur injoignable (port 1)
    const dir = join(c.t.sb.root, 'obs-relais'); mkdirSync(dir, { recursive: true });
    const o = new Obsidian({ brains: dir, data: dir, hubPort: 0, proxyPort: 0, innerPort: 1, log: () => {} });
    await (o as unknown as { serve: () => Promise<void> }).serve();
    const port = (o as unknown as { boundPort: number }).boundPort;
    const raw = (target: string) => new Promise<string>((res, rej) => {
      const s = connect(port, '127.0.0.1', () => s.end(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
      let out = ''; s.setEncoding('utf8'); s.on('data', d => { out += d; }); s.on('end', () => res(out)); s.on('error', rej);
    });
    try {
      for (const target of ['http://[/x', 'http://[/?tkn=abc']) {
        const r = await raw(target);
        assert.match(r, /^HTTP\/1\.1 400 /, `${target} → ${r.split('\r\n')[0] || '(réponse vide : le hub est tombé)'}`);
      }
      assert.match(await raw('/'), /^HTTP\/1\.1 403 /, 'toujours debout: sans le jeton ni le cookie, refusé comme avant');
    } finally { o.stopAll(); }
  });

  it('run ad hoc: création, fil, détail, annulation; entrées invalides refusées', async () => {
    assert.equal((await post(c.base, '/api/runs', { nodeId: 'dev' })).status, 400);
    assert.equal((await post(c.base, '/api/runs', { nodeId: 'fantome', repo: 'demo', role: 'build', prompt: 'x' })).status, 400);
    const r = await post(c.base, '/api/runs', { nodeId: 'dev', repo: 'demo', role: 'build', prompt: 'api\nSTUB say depuis api' });
    assert.equal(r.status, 201); const { id } = await r.json() as any;
    await settle(c.t.hub, id);
    const feed = await (await fetch(`${c.base}/api/runs/${id}/feed`)).json() as any[];
    assert.ok(feed.flatMap(e => e.items).some((i: any) => i.text === 'depuis api'));
    const after = feed[feed.length - 1].seq;
    assert.deepEqual(await (await fetch(`${c.base}/api/runs/${id}/feed?after=${after}`)).json(), []);
    const d = await (await fetch(`${c.base}/api/runs/${id}`)).json() as any; assert.equal(d.state, 'done');
    assert.equal((await fetch(`${c.base}/api/runs/r_inconnu`)).status, 404);
    assert.equal((await fetch(`${c.base}/api/runs/${id}/artifacts/..%2F..%2Fx`)).status, 400);
  });

  it('boîte de réception: question → réponse par l\'API → reprise; autorisation → approbation', async () => {
    const q = (await (await post(c.base, '/api/runs', { nodeId: 'dev', repo: 'demo', role: 'build', prompt: 'STUB ask Choix ?|a|b' })).json() as any).id;
    await settle(c.t.hub, q);
    const inbox = await (await fetch(c.base + '/api/inbox')).json() as any[];
    const item = inbox.find(i => i.runId === q); assert.equal(item.type, 'question'); assert.equal(item.question.question, 'Choix ?');
    assert.equal((await post(c.base, `/api/runs/${q}/answer`, { text: '' })).status, 400);
    const a = await post(c.base, `/api/runs/${q}/answer`, { text: 'a' }); assert.equal(a.status, 200);
    const nid = (await a.json() as any).id; await settle(c.t.hub, nid);
    assert.ok(!(await (await fetch(c.base + '/api/inbox')).json() as any[]).some(i => i.runId === q), 'plus dans la boîte une fois répondu');
    assert.equal((await post(c.base, `/api/runs/${q}/answer`, { text: 'b' })).status, 400, 'déjà répondu');

    const p = (await (await post(c.base, '/api/runs', { nodeId: 'dev', repo: 'demo', role: 'build', prompt: 'STUB deny Bash(make deploy)' })).json() as any).id;
    await settle(c.t.hub, p);
    const ap = (await (await fetch(c.base + '/api/inbox')).json() as any[]).find(i => i.runId === p)!;
    assert.equal(ap.type, 'approval'); assert.equal(ap.approvals[0].rule, 'Bash(make deploy)');
    const r = await post(c.base, `/api/runs/${p}/approve`, { rules: ['Bash(make deploy)'] }); assert.equal(r.status, 200);
    await settle(c.t.hub, (await r.json() as any).id);
  });

  it('pipeline: lancement par l\'API, porte, décision, SSE en direct', async () => {
    const events: string[] = [];
    const ctrl = new AbortController();
    const sse = await fetch(c.base + '/api/events', { signal: ctrl.signal });
    assert.match(sse.headers.get('content-type')!, /text\/event-stream/);
    (async () => { const rd = sse.body!.getReader(); const dec = new TextDecoder(); try { for (;;) { const { value, done } = await rd.read(); if (done) break; events.push(dec.decode(value)); } } catch { /* fermé */ } })();
    const yaml = `name: api-flow
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, role: build, node_cap: build, push: true, prompt: "STUB write a.txt 1\\nSTUB commit a" }
  - { id: review, type: gate }
edges:
  - { id: s, from: task, to: build, handoff: { task: true } }
  - { id: r, from: build, to: review }
`;
    const put = await fetch(c.base + '/api/pipelines/demo/api-flow.yml', { method: 'PUT', headers: J(), body: JSON.stringify({ yaml }) });
    assert.equal(put.status, 200, await put.clone().text());
    const bad = await fetch(c.base + '/api/pipelines/demo/bad.yml', { method: 'PUT', headers: J(), body: JSON.stringify({ yaml: 'name: x\nsteps: []' }) });
    assert.equal(bad.status, 422); assert.ok(((await bad.json()) as any).errors.length);
    assert.ok([400, 404].includes((await fetch(c.base + '/api/pipelines/demo/..%2F..%2Fevil.yml', { method: 'PUT', headers: J(), body: JSON.stringify({ yaml }) })).status));
    const start = await post(c.base, '/api/pipeline-runs', { pipeline: 'demo/api-flow.yml', task: 'Tâche par API' });
    assert.equal(start.status, 201); const { id } = await start.json() as any;
    const gate = await waitFor(async () => ((await (await fetch(c.base + '/api/inbox')).json()) as any[]).find(i => i.type === 'gate' && i.pipelineRunId === id), 20_000, 'porte dans la boîte');
    const snap = await (await fetch(`${c.base}/api/pipeline-runs/${id}`)).json() as any;
    assert.equal(snap.state, 'waiting'); assert.equal(snap.steps.find((s: any) => s.id === 'review').state, 'waiting_gate');
    assert.equal((await post(c.base, `/api/gates/${gate.gateId}`, { decision: 'nimporte' })).status, 400, 'décision invalide refusée');
    assert.equal((await post(c.base, `/api/gates/${gate.gateId}`, { decision: 'ok', comment: 'ok' })).status, 200);
    await waitFor(async () => ((await (await fetch(`${c.base}/api/pipeline-runs/${id}`)).json()) as any).state === 'done', 20_000, 'pipeline terminé');
    const edge = await (await fetch(`${c.base}/api/pipeline-runs/${id}/edges/s`)).json() as any;
    assert.match(edge.prompt, /Tâche par API/);
    ctrl.abort(); await sleep(50);
    const all = events.join('');
    assert.match(all, /event: run:state/); assert.match(all, /event: pipeline:state/); assert.match(all, /event: run:event/); assert.match(all, /event: inbox/);
    assert.doesNotMatch(all, /"local"|authorized_keys|BEGIN .*PRIVATE/, 'aucun détail sensible dans le flux');
  });

  it('édition d\'une flèche et des positions: validée, commentaires conservés, refus si le résultat est invalide', async () => {
    const path = '/api/pipelines/demo/feature-standard.yml';
    const before = readFileSync(join(c.t.sb.brains, 'projects', 'demo', 'pipelines', 'feature-standard.yml'), 'utf8');
    const ok = await fetch(`${c.base}${path}/edge`, { method: 'PATCH', headers: J(), body: JSON.stringify({ id: 'e_fix', label: 'Nouvelle mission', max: 4, when: 'fail' }) });
    assert.equal(ok.status, 200, await ok.clone().text());
    const after = readFileSync(join(c.t.sb.brains, 'projects', 'demo', 'pipelines', 'feature-standard.yml'), 'utf8');
    assert.match(after, /Nouvelle mission/); assert.match(after, /# Pipeline de démonstration/);
    const lay = await fetch(`${c.base}${path}/layout`, { method: 'PATCH', headers: J(), body: JSON.stringify({ positions: { build: { x: 11, y: 22 } } }) });
    assert.equal(lay.status, 200); assert.equal(((await lay.json()) as any).pipeline.steps.find((s: any) => s.id === 'build').ui.x, 11);
    const lv = await fetch(`${c.base}${path}/layout`, { method: 'PATCH', headers: J(), body: JSON.stringify({ positions: { build: { x: 500, y: 60 } }, field: 'ui_live' }) });
    const bs = ((await lv.json()) as any).pipeline.steps.find((s: any) => s.id === 'build');
    assert.equal(lv.status, 200); assert.equal(bs.ui_live.x, 500); assert.equal(bs.ui.x, 11, 'la disposition d\'édition reste intacte');
    const bad = await fetch(`${c.base}${path}/edge`, { method: 'PATCH', headers: J(), body: JSON.stringify({ id: 'e_fix', max: '' }) });
    assert.equal(bad.status, 422, 'retirer max crée une boucle non bornée: refusé');
    assert.match(JSON.stringify(await bad.json()), /boucle sans max/);
    assert.equal((await fetch(`${c.base}${path}/edge`, { method: 'PATCH', headers: J(), body: JSON.stringify({ id: 'fantome', label: 'x' }) })).status, 400);
    assert.ok(readFileSync(join(c.t.sb.brains, 'projects', 'demo', 'pipelines', 'feature-standard.yml'), 'utf8').includes('max: 4'), 'le fichier n\'a pas été abîmé par le refus');
    assert.notEqual(before, after);
  });

  it('nœuds: health, pause, sync; nœud inconnu 404', async () => {
    const h = await (await post(c.base, '/api/nodes/dev/health', {})).json() as any; assert.ok('disk_free_gb' in h);
    assert.equal((await post(c.base, '/api/nodes/dev/pause', { paused: true })).status, 200);
    assert.equal(((await (await fetch(c.base + '/api/nodes')).json()) as any[]).find(n => n.id === 'dev').paused, 1);
    await post(c.base, '/api/nodes/dev/pause', { paused: false });
    assert.equal((await post(c.base, '/api/nodes/fantome/health', {})).status, 404);
    assert.equal((await post(c.base, '/api/nodes/dev/sync', {})).status, 200);
  });

  it('recherche dans Brains (plein texte)', async () => {
    await post(c.base, '/api/reindex', {});
    const r = await (await fetch(c.base + '/api/search?q=worktree')).json() as any[];
    assert.ok(r.length >= 1 && r[0].path.endsWith('.md'));
    assert.deepEqual(await (await fetch(c.base + '/api/search?q=')).json(), []);
    assert.deepEqual(await (await fetch(c.base + '/api/search?q=%22%20OR%201%3D1')).json() instanceof Array, true, 'requête hostile sans erreur');
  });
});

describe('API avec jeton (HUB_TOKEN)', () => {
  it('toutes les routes /api exigent le jeton; comparaison à temps constant; l\'interface statique reste servie', async () => {
    const c = await boot('secret-token-123');
    try {
      assert.equal((await fetch(c.base + '/api/state')).status, 401);
      assert.equal((await fetch(c.base + '/api/state', { headers: { 'x-hub-token': 'faux' } })).status, 401);
      assert.equal((await fetch(c.base + '/api/state', { headers: { 'x-hub-token': 'secret-token-1234' } })).status, 401);
      assert.equal((await fetch(c.base + '/api/state', { headers: { 'x-hub-token': 'secret-token-123' } })).status, 200);
      assert.equal((await fetch(c.base + '/api/state', { headers: { authorization: 'Bearer secret-token-123' } })).status, 200);
      assert.equal((await post(c.base, '/api/reindex', {}, J())).status, 401);
      assert.equal((await fetch(c.base + '/')).status, 200);
    } finally { await c.close(); }
  });
});
