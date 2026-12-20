// Étapes à sauter d'une tâche (ligne « Étapes » du panneau): par exemple Test et Sécurité, pour relire soi-même l'application.
// Gardées sur la tâche, données au lancement (sans celles que le workflow n'a pas), et au lancement en cours quand on les change.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServerFor } from '../src/server.ts';
import { pipelineToYaml } from '../src/pipefile.ts';
import { makeHub, waitFor, type TestHub } from './helpers.ts';

const FLOW = pipelineToYaml({
  name: 'saute-tache', repo: 'demo',
  steps: [
    { id: 'task', type: 'input' },
    { id: 'build', type: 'agent', role: 'build', node_cap: 'build', push: true, tools: ['Edit'] },
    { id: 'test', type: 'agent', role: 'qa', node_cap: 'qa', detach: true, verdict: '.hub/verdict.json', tools: ['Read'] },
    { id: 'review', type: 'gate' },
    { id: 'ship', type: 'command', command: 'ship' },
  ],
  edges: [
    { id: 'e1', from: 'task', to: 'build', handoff: { task: true } },
    { id: 'e2', from: 'build', to: 'test', label: 'STUB verdict saute pass' },
    { id: 'e3', from: 'test', to: 'review', when: 'pass' },
    { id: 'e4', from: 'review', to: 'ship', when: 'ok' },
  ],
});

describe('tâche: étapes du workflow à sauter', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ start: false, nodes: [{ id: 'dev', caps: ['build', 'architect'], max_parallel: 3 }, { id: 'qa1', caps: ['qa'], max_parallel: 3 }] });
    mkdirSync(join(t.sb.brains, 'projects', 'demo', 'pipelines'), { recursive: true });
    writeFileSync(join(t.sb.brains, 'projects', 'demo', 'pipelines', 'saute-tache.yml'), FLOW);
    t.hub.start();
    server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const req = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  const step = (prId: string, id: string) => t.hub.engine.snapshot(prId)!.steps.find((x: any) => x.id === id) as any;

  it('validées et gardées; au lancement, seulement celles du workflow; changées en cours de route, le lancement les suit', async () => {
    const tk = t.hub.tasks.create('demo', { title: 'Sans test', description: 'STUB commit build fait\nSTUB sleep 2' });
    assert.deepEqual(tk.skip, []);
    assert.throws(() => t.hub.tasks.update(tk.id, { skip: ['Pas une étape !'] }), /étape invalide/);
    assert.throws(() => t.hub.tasks.update(tk.id, { skip: 'test' }), /liste d'étapes attendue/);
    // « security » n'est pas dans ce workflow: gardée sur la tâche, mais elle ne bloque pas son lancement
    const p = await req('PATCH', `/api/tasks/${tk.id}`, { skip: ['test', 'security', 'test'] });
    assert.equal(p.status, 200, JSON.stringify(p.body)); assert.deepEqual(p.body.skip, ['test', 'security']);

    const l = await req('POST', `/api/tasks/${tk.id}/launch`, { pipeline: 'demo/saute-tache.yml' });
    assert.equal(l.status, 200, JSON.stringify(l.body));
    const prId = l.body.pipelineRunId as string;
    assert.deepEqual(t.hub.engine.snapshot(prId)!.skip, ['test']);

    // pendant le lancement: la relecture aussi (elle n'a pas commencé), et le lancement la suit
    assert.deepEqual(t.hub.tasks.update(tk.id, { skip: ['test', 'review'] }).skip, ['test', 'review']);
    assert.deepEqual(t.hub.engine.snapshot(prId)!.skip, ['test', 'review']);

    await waitFor(() => step(prId, 'ship').state === 'done', 30_000, 'livraison atteinte');
    assert.equal(step(prId, 'test').state, 'skip'); assert.equal(step(prId, 'review').state, 'skip');
    assert.equal(step(prId, 'test').runs.length, 0, 'aucune session de test');

    // toutes cochées: rien n'est sauté au prochain lancement
    assert.deepEqual(t.hub.tasks.update(tk.id, { skip: [] }).skip, []);
    assert.equal(t.hub.db.get<{ skip: string | null }>('SELECT skip FROM tasks WHERE id=?', tk.id)!.skip, null);
  });
});
