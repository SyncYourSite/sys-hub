// Pendant un lancement: « Passer cette étape » (une étape agent ou script en cours, ou celle où le workflow est arrêté),
// et le niveau d'effort de chaque agent (claude --effort).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createServerFor } from '../src/server.ts';
import { validatePipeline } from '../src/pipeline.ts';
import type { RunRow } from '../src/types.ts';
import { parse as parseYaml } from 'yaml';
import { makeHub, waitFor, stubCalls, type TestHub } from './helpers.ts';

const flow = (build: string, extra = '') => `name: pass
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build${extra}, prompt: "${build}" }
  - { id: after, type: agent, role: build, node_cap: build, prompt: "STUB say après" }
  - { id: review, type: gate, preview: false }
edges:
  - { id: s, from: task, to: build, handoff: { task: true } }
  - { id: p, from: build, to: after, when: pass }
  - { id: a, from: after, to: review }
`;

describe('« Passer cette étape » pendant un lancement', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void> = async () => {};
  const prState = (id: string) => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)?.state;
  const runOf = (id: string, step: string) => t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NULL ORDER BY created_at DESC LIMIT 1`, id, step);
  const stepState = (id: string, step: string) => t.hub.engine.snapshot(id)!.steps.find((s: any) => s.id === step)!.state;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  before(async () => {
    t = makeHub();
    const server = createServerFor(t.hub);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
  });
  after(async () => { await close(); await t.close(); });

  it('une étape agent en cours: son agent s\'arrête, elle est notée sautée et le workflow continue (« réussi »)', async () => {
    const id = await t.hub.engine.start(flow('STUB sleep 60'), 'Longue étape');
    await waitFor(() => runOf(id, 'build')?.state === 'running', 20_000, 'build en cours');
    const r = await post(`/api/pipeline-runs/${id}/skip-step`, { step: 'build' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.result, 'stopping');
    await waitFor(() => runOf(id, 'after')?.state === 'done', 30_000, 'l\'étape suivante a tourné');
    assert.equal(runOf(id, 'build')!.state, 'cancelled');
    assert.equal(stepState(id, 'build'), 'skip');
    await waitFor(() => prState(id) === 'waiting', 10_000, 'à la relecture, sans arrêt');
    assert.equal(t.hub.db.get<{ stuck_reason: string | null }>('SELECT stuck_reason FROM pipeline_runs WHERE id=?', id)!.stuck_reason, null);
    // une relecture ne se passe pas, une étape finie non plus
    assert.match((await post(`/api/pipeline-runs/${id}/skip-step`, { step: 'review' })).body.error, /une relecture ne se passe pas : « Valider »/);
    assert.match((await post(`/api/pipeline-runs/${id}/skip-step`, { step: 'after' })).body.error, /l'étape « after » n'est pas en cours/);
    assert.match((await post(`/api/pipeline-runs/${id}/skip-step`, { step: 'nope' })).body.error, /étape inconnue : nope/);
  });

  it('le workflow arrêté à une étape (verdict absent): elle est passée, le workflow repart', async () => {
    const id = await t.hub.engine.start(flow('STUB say pas de verdict', ', verdict: .hub/verdict.json'), 'Sans verdict');
    await waitFor(() => prState(id) === 'stuck', 30_000, 'arrêté');
    assert.equal(t.hub.db.get<{ stuck_step: string }>('SELECT stuck_step FROM pipeline_runs WHERE id=?', id)!.stuck_step, 'build');
    const r = await post(`/api/pipeline-runs/${id}/skip-step`, { step: 'build' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.result, 'skipped');
    await waitFor(() => runOf(id, 'after')?.state === 'done', 30_000, 'l\'étape suivante a tourné');
    assert.equal(stepState(id, 'build'), 'skip');
    await waitFor(() => prState(id) === 'waiting', 10_000, 'à la relecture');
    // lancement annulé: plus rien à passer
    await t.hub.engine.cancel(id);
    assert.match((await post(`/api/pipeline-runs/${id}/skip-step`, { step: 'after' })).body.error, /ce lancement est terminé/);
  });
});

describe('niveau d\'effort de chaque agent (claude --effort)', () => {
  let t: TestHub;
  before(() => { t = makeHub(); });
  after(async () => { await t.close(); });
  // les deux étapes partagent la copie du workflow: l'appel de chacune se reconnaît à sa consigne
  const argsOf = (mark: string) => { const c = stubCalls(t.sb).find(x => x.args.join(' ').includes(mark)); assert.ok(c, `appel pour ${mark}`); return c!.args; };

  it('validation: réservé aux agents et aux équipes, parmi low, medium, high, xhigh, max', () => {
    const v = (step: string) => validatePipeline(parseYaml(`name: e\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - ${step}\nedges:\n  - { from: task, to: x }\n`)).errors;
    assert.deepEqual(v('{ id: x, type: agent, role: build, node_cap: build, effort: xhigh }'), []);
    assert.ok(v('{ id: x, type: agent, role: build, node_cap: build, effort: extreme }').some(e => /x\.effort: réservé aux agents et aux équipes : low, medium, high, xhigh, max/.test(e)));
    assert.ok(v('{ id: x, type: script, script: scan, node_cap: build, effort: high }').some(e => /x\.effort: réservé aux agents et aux équipes/.test(e)));
  });

  it('une étape agent avec effort: high → claude --effort high; sans effort: pas d\'option', async () => {
    const id = await t.hub.engine.start(`name: e\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: hi, type: agent, role: build, node_cap: build, model: opus, effort: high, prompt: "STUB say etape-hi" }\n  - { id: plain, type: agent, role: build, node_cap: build, prompt: "STUB say etape-plain" }\nedges:\n  - { from: task, to: hi }\n  - { from: hi, to: plain }\n`, 'Effort');
    await waitFor(() => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)?.state === 'done', 30_000, 'fini');
    const hi = t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND step_id='hi'`, id)!;
    const a = argsOf('etape-hi');
    assert.equal(a[a.indexOf('--effort') + 1], 'high'); assert.equal(a[a.indexOf('--model') + 1], 'opus');
    assert.equal(JSON.parse(hi.task).effort, 'high');
    const plain = t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND step_id='plain'`, id)!;
    assert.equal(JSON.parse(plain.task).effort, undefined); assert.ok(!argsOf('etape-plain').includes('--effort'));
  });
});
