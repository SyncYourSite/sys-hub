import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { makeHub, settle, stubCalls, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { pipelineToYaml } from '../src/pipefile.ts';
import { toFeed, parseLine } from '../src/stream.ts';

const J = { 'content-type': 'application/json' };
const BUILD = { id: 'build', type: 'agent', role: 'build', node_cap: 'build', push: true, tools: ['Edit'] };
const TEST = { id: 'test', type: 'agent', role: 'qa', node_cap: 'qa', detach: true, verdict: '.hub/verdict.json', tools: ['Read'] };
const flow = (name: string, testLabel: string, test: object = {}) => pipelineToYaml({
  name, repo: 'demo',
  steps: [{ id: 'task', type: 'input' }, BUILD, { ...TEST, ...test }, { id: 'review', type: 'gate' }, { id: 'ship', type: 'command', command: 'ship' }],
  edges: [
    { id: 'e1', from: 'task', to: 'build', handoff: { task: true } },
    { id: 'e2', from: 'build', to: 'test', label: testLabel },
    { id: 'e3', from: 'test', to: 'review', when: 'pass' },
    { id: 'e4', from: 'test', to: 'build', when: 'fail', max: 1, then: 'stuck' },
    { id: 'e5', from: 'review', to: 'ship', when: 'ok' },
  ],
});

describe('workflow: reprises, étapes sautées, modèle choisi par l\'analyse', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>;
  before(async () => {
    t = makeHub({ github: true, nodes: [{ id: 'dev', caps: ['build', 'architect'], max_parallel: 3 }, { id: 'qa1', caps: ['qa'], max_parallel: 3 }] });
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); };
  });
  after(async () => { await close(); });
  const req = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: J, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
  const snap = (id: string) => t.hub.engine.snapshot(id)!;
  const step = (id: string, s: string) => snap(id).steps.find((x: any) => x.id === s) as any;
  const gateOpen = (id: string) => waitFor(() => step(id, 'review').state === 'waiting_gate', 30_000, 'relecture ouverte');

  it('le verdict écrit avant une demande d\'autorisation survit à la reprise: le workflow arrive à la relecture (plus de « verdict absent »)', async () => {
    const id = await t.hub.engine.start(flow('garde', 'STUB write .hub/verdict.json {"verdict":"pass","summary":"ok"}\nSTUB deny Bash(docker compose up)', { on_denied: 'pause' }), 'STUB commit build fait');
    await waitFor(() => step(id, 'test').state === 'waiting_human', 30_000, 'test attend une autorisation');
    t.hub.runs.approve(step(id, 'test').runId);
    await gateOpen(id);
    assert.equal(snap(id).stuckReason, null);
  });

  it('workflow bloqué sur une étape: une discussion ne le débloque pas (il ne passe jamais « terminé »); ton message à cet agent le relance jusqu\'à la relecture', async () => {
    const id = await t.hub.engine.start(flow('bloque', 'STUB say vérifié, mais j\'oublie le verdict'), 'STUB commit build fait');
    await waitFor(() => snap(id).state === 'stuck', 30_000, 'bloqué');
    assert.equal(snap(id).stuckStep, 'test'); assert.match(snap(id).stuckReason ?? '', /verdict absent/);
    // simple discussion (comme avant): elle reprend la session, sans rien débloquer
    const chat = await t.hub.runs.message(step(id, 'test').runId, 'juste une question');
    assert.equal(chat.mode, 'chat'); await settle(t.hub, chat.id); await t.hub.engine.idle();
    assert.equal(snap(id).state, 'stuck', 'toujours bloqué après une discussion');
    // l'invite de la console sur l'étape bloquée: l'étape reprend et la suite repart
    const r = await req('POST', `/api/runs/${step(id, 'test').runId}/message`, { text: 'écris ton verdict\nSTUB verdict reprise pass' });
    assert.equal(r.body.mode, 'resume', JSON.stringify(r.body));
    await gateOpen(id);
    assert.equal(snap(id).stuckReason, null);
  });

  it('étapes sautées: choisies au lancement (API), modifiables en cours de route; la relecture sautée vaut « validé »', async () => {
    const yaml = flow('saute', 'STUB verdict saute pass');
    await assert.rejects(() => t.hub.engine.start(yaml, 'x', { skip: ['inconnue'] }), /étape inconnue/);
    await assert.rejects(() => t.hub.engine.start(yaml, 'x', { skip: ['task'] }), /ne peut pas être sautée/);
    const id = await t.hub.engine.start(yaml, 'STUB commit build fait\nSTUB sleep 1', { skip: ['test'] });
    assert.deepEqual(snap(id).skip, ['test']);
    const put = await req('PUT', `/api/pipeline-runs/${id}/skip`, { skip: ['test', 'review'] });
    assert.deepEqual(put.body.skip, ['test', 'review']);
    assert.equal((await req('PUT', `/api/pipeline-runs/${id}/skip`, { skip: ['nope'] })).status, 400);
    await waitFor(() => step(id, 'ship').state === 'done', 30_000, 'livraison atteinte');
    assert.equal(step(id, 'test').state, 'skip'); assert.equal(step(id, 'review').state, 'skip');
    assert.equal(step(id, 'test').runs.length, 0, 'aucune session lancée pour test');
    await waitFor(() => snap(id).state === 'done', 10_000, 'terminé');
  });

  it('modèle « auto »: l\'agent d\'analyse écrit .hub/plan.json, chaque étape reçoit son modèle (--model), sinon sonnet', async () => {
    const yaml = pipelineToYaml({
      name: 'auto', repo: 'demo',
      steps: [{ id: 'task', type: 'input' }, { id: 'analyse', type: 'agent', role: 'architect', node_cap: 'build', model: 'haiku', plan: true, tools: ['Read', 'Write'] },
        { ...BUILD, model: 'auto' }, { ...TEST, model: 'auto' }, { id: 'review', type: 'gate' }],
      edges: [
        { id: 'e0', from: 'task', to: 'analyse', label: 'STUB write .hub/plan.json {"taille":"grande","modeles":{"build":"opus"},"modele":"haiku"}', handoff: { task: true } },
        { id: 'e1', from: 'analyse', to: 'build', label: 'marqueur-build {{from.analyse.file.plan.json}}\nSTUB commit fait' },
        { id: 'e2', from: 'build', to: 'test', label: 'marqueur-test\nSTUB verdict auto pass' },
        { id: 'e3', from: 'test', to: 'review', when: 'pass' },
      ],
    });
    const id = await t.hub.engine.start(yaml, 'une grande refonte');
    await gateOpen(id);
    const modelOf = (mark: string) => { const c = stubCalls(t.sb).find(x => x.args.join(' ').includes(mark))!; return c.args[c.args.indexOf('--model') + 1]; };
    assert.equal(modelOf('marqueur-build'), 'opus', 'modèle choisi pour build');
    assert.equal(modelOf('marqueur-test'), 'haiku', 'pas d\'entrée pour test: le modèle global du plan');
    assert.ok(stubCalls(t.sb).find(x => x.args.join(' ').includes('marqueur-build'))!.args.join(' ').includes('"taille":"grande"'), 'build reçoit le plan');
    assert.equal(step(id, 'build').modelUsed, 'opus');
    // le modèle exact que la session a eu, dit par claude, sur l'étape et sur le run
    assert.equal(step(id, 'build').modelReal, 'claude-opus-5-5'); assert.equal(step(id, 'test').modelReal, 'claude-haiku-5-5');
    assert.equal((await req('GET', `/api/runs/${step(id, 'build').runId}`)).body.model, 'claude-opus-5-5');
    // sans étape d'analyse, « auto » est refusé
    await assert.rejects(() => t.hub.engine.start(pipelineToYaml({ name: 'x', repo: 'demo', steps: [{ id: 'task', type: 'input' }, { ...BUILD, model: 'auto' }], edges: [{ id: 'e', from: 'task', to: 'build' }] }), 't'), /demande une étape d'analyse/);
  });

  it('flux Claude Code 2.1: les événements de limite d\'usage ne s\'affichent plus en JSON brut', () => {
    const ev = (o: unknown) => toFeed(parseLine(JSON.stringify(o)));
    assert.deepEqual(ev({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1796575200 } }), []);
    const rej = ev({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796575200 } });
    assert.equal(rej.length, 1); assert.match(rej[0]!.text, /Limite d'usage Claude atteinte \(réinitialisation à \d\d:\d\d\)/);
    assert.match(ev({ type: 'nouveau_type_inconnu', x: 1 })[0]!.text, /« nouveau_type_inconnu »/);
    assert.equal(toFeed(parseLine('texte brut'))[0]!.kind, 'raw');
  });
});
