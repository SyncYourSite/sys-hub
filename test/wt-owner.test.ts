// Worktree d'un workflow dont la première étape a été refusée au démarrage puis relancée (REME-1): le run refusé n'a rien
// créé sur la machine, sa relance a créé le worktree. Les étapes suivantes (agent, fusion d'équipe) doivent travailler dans
// celui de la relance, jamais désigner le run refusé (la machine répondait « démarrage refusé: wt_of invalide »).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { makeHub, settle, waitFor, gitOut, type TestHub } from './helpers.ts';

const G = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).toString().trim();
const FLOW = `name: deux
repo: demo
steps:
  - { id: task, type: input }
  - { id: a, type: agent, role: build, node_cap: build }
  - { id: b, type: agent, role: build, node_cap: build }
edges:
  - { id: e1, from: task, to: a, label: "STUB write a.txt 1\\nSTUB commit a" }
  - { id: e2, from: a, to: b, label: "STUB write b.txt 2\\nSTUB commit b" }
`;

describe('worktree du workflow après un démarrage refusé puis relancé', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }] }); });
  after(async () => { await t.close(); });
  const runOf = (prId: string, step: string) => t.hub.db.all<any>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? ORDER BY created_at', prId, step);
  const wts = (prId: string) => JSON.parse(t.hub.db.get<{ worktrees: string }>('SELECT worktrees FROM pipeline_runs WHERE id=?', prId)!.worktrees);
  /** la branche v3 n'existe pas encore sur origin: le premier démarrage est refusé (base absente), rien n'est créé */
  const addV3 = () => { const seed = join(t.sb.root, 'seed', 'demo'); G(seed, 'checkout', '-q', '-B', 'v3', 'main'); G(seed, 'push', '-q', 'origin', 'v3'); };

  it('l\'étape suivante travaille dans le worktree de la relance; la carte des worktrees est réparée', async () => {
    const prId = await t.hub.engine.start(FLOW, 'deux étapes', { base: 'v3' });
    const a1 = await waitFor(() => runOf(prId, 'a')[0], 10_000, 'run a');
    const f1 = await settle(t.hub, a1.id);
    assert.equal(f1.state, 'failed'); assert.match(f1.note ?? '', /^démarrage refusé: branche de base v3 absente/);
    assert.equal(wts(prId)['demo@dev'], a1.id, 'le run refusé est noté propriétaire du worktree (ce qui cassait la suite)');
    addV3();
    const a2id = t.hub.engine.retryStep(prId, 'a');                // « Relancer » sur le workflow arrêté
    const a2 = await settle(t.hub, a2id); assert.equal(a2.state, 'done', a2.note ?? '');
    assert.equal(a2.wt_owner, a2id, 'la relance a créé son worktree');
    const b = await waitFor(() => runOf(prId, 'b')[0], 15_000, 'étape b lancée');
    const bf = await settle(t.hub, b.id);
    assert.equal(bf.state, 'done', bf.note ?? '');
    assert.equal(JSON.parse(bf.task).wt_of, a2id, 'b part dans le worktree de la relance');
    assert.equal(bf.wt_owner, a2id);
    assert.equal(wts(prId)['demo@dev'], a2id, 'carte réparée');
    const wt = join(t.sb.work('dev', 'demo'), '..', '.wt', a2id);
    assert.deepEqual(gitOut(wt, 'log', '--format=%s', '-2').split('\n'), ['b', 'a'], 'les deux étapes dans le même worktree, sur v3');
    await waitFor(() => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', prId)!.state === 'done', 10_000, 'workflow terminé');
  });

  it('un lancement qui désigne un run refusé: le worktree de sa relance; sans relance, un worktree neuf', async () => {
    const runs = t.hub.runs;
    const bad = runs.launch({ task: { kind: 'agent', repo: 'demo', branch: 'n/refuse', role: 'build', prompt: 'x', base: 'v9', bases: { demo: 'v9' } }, nodeId: 'dev' });
    const fb = await settle(t.hub, bad); assert.match(fb.note ?? '', /^démarrage refusé/);
    assert.equal(runs.worktreeOf(bad), null, 'rien de créé, pas de relance');
    // désigné tel quel (une ancienne fusion gardée avec ce wt_of): le lancement part dans un worktree neuf au lieu d'échouer
    const c = runs.launch({ task: { kind: 'agent', repo: 'demo', branch: 'n/refuse', role: 'build', prompt: 'STUB say ok', wt_of: bad }, nodeId: 'dev' });
    const fc = await settle(t.hub, c); assert.equal(fc.state, 'done', fc.note ?? '');
    assert.equal(JSON.parse(fc.task).wt_of, undefined); assert.equal(fc.wt_owner, c);
    assert.equal(runs.worktreeOf('r_inconnu0000'), 'r_inconnu0000', 'un run inconnu du hub: la machine jugera');
  });
});
