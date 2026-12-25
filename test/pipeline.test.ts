import { describe, it } from 'node:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { makeHub, waitFor, events, branchExists, gitOut, sleep, type TestHub } from './helpers.ts';
import type { RunRow } from '../src/types.ts';
import { NO_FIX_WHY } from '../src/pipeline.ts';

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 3 }];

interface FlowOpts { buildPrompt?: string; onDenied?: string; testVerdicts?: string; fixMax?: number; testPrompt?: string; withScan?: boolean }
function flow(o: FlowOpts = {}) {
  return `
name: t-flow
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit]${o.onDenied ? `, on_denied: ${o.onDenied}` : ''}, prompt: "${(o.buildPrompt ?? 'STUB write feature.txt v1\\nSTUB commit feat').replace(/"/g, '\\"')}" }
  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, prompt: "${o.testPrompt ?? `STUB require feature.txt\\nSTUB verdict test ${o.testVerdicts ?? 'pass'}`}" }
  - { id: scan, type: script, script: scan, node_cap: qa, detach: true }
  - { id: review, type: gate }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e_start, from: task, to: build, label: "Implémente.", handoff: { task: true } }
  - { id: e_build, from: build, to: test, label: "Teste le parcours.", handoff: { summary: true } }
  - { id: e_fix, from: test, to: build, when: fail, label: "Échec: {{from.test.file.verdict.json}}", max: ${o.fixMax ?? 3}, then: stuck }
  - { id: e_scan, from: test, to: scan, when: pass, label: "Scan." }
  - { id: e_review, from: scan, to: review, when: pass }
  - { id: e_ship, from: review, to: ship, when: ok }
  - { id: e_rework, from: review, to: build, when: fix, label: "Correction demandée: {{human.comment}}", max: 2, then: stuck }
`;
}

const prState = (t: TestHub, id: string) => t.hub.db.get<{ state: string; stuck_reason: string | null }>('SELECT state, stuck_reason FROM pipeline_runs WHERE id=?', id)!;
const stepRuns = (t: TestHub, pr: string, step: string) => t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NOT \'sync\' ORDER BY created_at, id', pr, step);
const waitPipe = (t: TestHub, id: string, st: string, ms = 30_000) => waitFor(() => prState(t, id).state === st && prState(t, id), ms, `pipeline ${id} → ${st} (actuel: ${JSON.stringify(prState(t, id))})`);
const openGate = (t: TestHub, pr: string) => waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 30_000, 'porte ouverte');

describe('pipeline: graphe de bout en bout (faux claude, deux nœuds, dépôt Git d\'origine)', () => {
  it('chemin heureux avec boucle: build → test (échec) → build repris → test → scan → porte → ship', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ testVerdicts: 'fail,pass' }), 'Ajoute la fonction X');
      const gate = await openGate(t, id);
      await waitPipe(t, id, 'waiting');
      const builds = stepRuns(t, id, 'build'); const tests = stepRuns(t, id, 'test');
      assert.equal(builds.length, 2, 'build rejoué après l\'échec'); assert.equal(tests.length, 2);
      assert.equal(builds[1]!.session_id, builds[0]!.session_id, 'l\'agent build reprend sa session');
      assert.equal(builds[1]!.wt_owner, builds[0]!.wt_owner, 'même worktree');
      assert.equal(builds[0]!.node_id, builds[1]!.node_id, 'même nœud (collant)');
      assert.equal(tests[0]!.node_id, 'qa1');
      assert.match(JSON.parse(builds[0]!.task).prompt, /Ajoute la fonction X/);
      assert.match(JSON.parse(builds[1]!.task).prompt, /Échec: .*verdict fail \(appel 1\)/s, 'le verdict échoué est transmis dans la mission de la flèche');
      for (const tr of tests) assert.ok(events(t.hub, tr.id).some(e => e.text === 'fichier présent: feature.txt'), 'le code du build est arrivé sur le nœud de test par Git (branche poussée)');
      const pr = t.hub.db.get<{ branch: string }>('SELECT branch FROM pipeline_runs WHERE id=?', id)!;
      assert.ok(branchExists(t.sb.origin('demo'), pr.branch), 'branche poussée sur origin');
      assert.equal(gitOut(t.sb.origin('demo'), 'show', `${pr.branch}:feature.txt`), 'v1');
      assert.equal(stepRuns(t, id, 'scan')[0]!.state, 'done'); assert.equal(stepRuns(t, id, 'scan')[0]!.node_id, 'qa1');
      assert.deepEqual(JSON.parse(t.hub.db.get<{ iterations: string }>('SELECT iterations FROM pipeline_runs WHERE id=?', id)!.iterations), { e_fix: 1 });
      const ev = t.hub.db.all<{ edge_id: string }>('SELECT edge_id FROM edge_events WHERE pipeline_run_id=? ORDER BY ts', id).map(e => e.edge_id);
      assert.deepEqual(ev, ['e_start', 'e_build', 'e_fix', 'e_build', 'e_scan', 'e_review']);
      await t.hub.engine.decideGate(gate.id, 'ok', '');
      await waitPipe(t, id, 'done');
      const snap = t.hub.engine.snapshot(id)!;
      assert.equal(snap.steps.find(s => s.id === 'ship')!.state, 'done');
      assert.equal(snap.steps.find(s => s.id === 'review')!.state, 'done');
      // la livraison ouvre la pull request de la branche vers la base, avec le titre de la carte (jamais sa description)
      const calls = readFileSync(join(t.sb.stubState, 'gh', 'pr-calls'), 'utf8');
      assert.match(calls, new RegExp(`^pr create --head ${pr.branch} --base main --title DEMO-\\d+ Ajoute la fonction X --body Tâche DEMO-\\d+ : Ajoute la fonction X\n\nOuverte par SyS Hub après la relecture validée \\(workflow « t-flow »\\)\\.$`, 'm'));
      const card = t.hub.tasks.cardOf(id)!;
      assert.match(String(t.hub.tasks.activity(card.id).items.find((x: any) => x.event === 'pr')?.text), /^Pull request : demo https:\/\/github\.com\/octo-stub\/demo\/pull\/1$/, 'son adresse dans l\'activité de la tâche');
    } finally { await t.close(); }
  });

  it('livraison: GitHub refuse la pull request (serveur pas connecté) → arrêt sur ship avec la raison; « Relancer » la refait', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow(), 'Page profil');
      const gate = await openGate(t, id); await waitPipe(t, id, 'waiting');
      await t.hub.engine.decideGate(gate.id, 'ok', '');
      const st = await waitPipe(t, id, 'stuck');
      assert.match(st.stuck_reason ?? '', /^ship : pull request impossible dans demo \(.*gh auth login/);
      assert.equal(t.hub.db.get<{ stuck_step: string }>('SELECT stuck_step FROM pipeline_runs WHERE id=?', id)!.stuck_step, 'ship');
      const calls = join(t.sb.stubState, 'gh', 'pr-calls'); assert.ok(!existsSync(calls), 'rien d\'ouvert');
      // GitHub connecté sur le serveur, puis « Relancer »: la livraison repart de son entrée et va au bout
      mkdirSync(join(t.sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(t.sb.stubState, 'gh', 'hosts'), 'token');
      t.hub.engine.retryStep(id, 'ship');
      await waitPipe(t, id, 'done');
      assert.equal(readFileSync(calls, 'utf8').match(/^pr create /gm)?.length, 1);
      assert.equal(t.hub.engine.snapshot(id)!.steps.find(s => s.id === 'ship')!.state, 'done');
    } finally { await t.close(); }
  });

  it('porte « corriger »: le commentaire humain part dans la mission, build reprend, puis nouvelle relecture', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow(), 'Tâche');
      const g1 = await openGate(t, id);
      await t.hub.engine.decideGate(g1.id, 'fix', 'Renomme la variable foo en bar');
      const g2 = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, id), 30_000, 'seconde porte');
      assert.notEqual(g2.id, g1.id);
      const builds = stepRuns(t, id, 'build');
      assert.equal(builds.length, 2);
      assert.match(JSON.parse(builds[1]!.task).prompt, /Correction demandée: Renomme la variable foo en bar/);
      assert.equal(builds[1]!.session_id, builds[0]!.session_id);
      await t.hub.engine.decideGate(g2.id, 'ok', '');
      await waitPipe(t, id, 'done');
      await assert.rejects(() => t.hub.engine.decideGate(g2.id, 'ok', ''), /déjà décidée/);
    } finally { await t.close(); }
  });

  it('boucle épuisée (max): le pipeline passe en stuck avec la raison, sans nouveau run', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ testVerdicts: 'fail', fixMax: 2 }), 'Tâche');
      const p = await waitPipe(t, id, 'stuck');
      assert.match(p.stuck_reason ?? '', /e_fix.*bloquée.*2 tentative/);
      assert.equal(stepRuns(t, id, 'build').length, 3, '1 build initial + 2 corrections');
      assert.equal(stepRuns(t, id, 'test').length, 3);
      await sleep(500); assert.equal(stepRuns(t, id, 'build').length, 3, 'rien de plus ne démarre');
    } finally { await t.close(); }
  });

  it('verdict absent: stuck explicite (jamais « pass » par défaut)', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ testPrompt: 'STUB say pas de verdict ici' }), 'Tâche');
      const p = await waitPipe(t, id, 'stuck');
      assert.match(p.stuck_reason ?? '', /verdict absent/);
    } finally { await t.close(); }
  });

  it('question en plein pipeline: waiting, répondre depuis l\'interface relance la même étape puis la suite', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ buildPrompt: 'STUB write feature.txt v1\\nSTUB commit feat\\nSTUB ask Quelle base de données ?|sqlite|postgres' }), 'Tâche');
      const q = await waitFor(() => t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND state='waiting_human'`, id), 30_000, 'question');
      assert.equal((await waitPipe(t, id, 'waiting')).state, 'waiting');
      assert.equal(stepRuns(t, id, 'test').length, 0, 'la suite n\'a pas démarré');
      t.hub.runs.answer(q.id, 'postgres');
      const g = await openGate(t, id);
      const builds = stepRuns(t, id, 'build');
      assert.equal(builds.length, 2); assert.equal(builds[1]!.session_id, builds[0]!.session_id);
      assert.equal(stepRuns(t, id, 'test').length, 1, 'le test part une seule fois, après la réponse');
      await t.hub.engine.decideGate(g.id, 'ok', ''); await waitPipe(t, id, 'done');
    } finally { await t.close(); }
  });

  it('autorisation demandée en plein pipeline: approuver reprend et le pipeline continue', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ onDenied: 'pause', buildPrompt: 'STUB write feature.txt v1\\nSTUB commit feat\\nSTUB deny Bash(npm install)' }), 'Tâche');
      const r = await waitFor(() => t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND state='waiting_human'`, id), 30_000, 'autorisation');
      assert.equal(r.waiting_for, 'approval');
      assert.equal(stepRuns(t, id, 'test').length, 0);
      t.hub.runs.approve(r.id);
      const g = await openGate(t, id);
      assert.match(JSON.parse(stepRuns(t, id, 'build')[1]!.task).allowedTools.join(','), /Bash\(npm install\)/);
      await t.hub.engine.decideGate(g.id, 'ok', ''); await waitPipe(t, id, 'done');
    } finally { await t.close(); }
  });

  it('run en échec: stuck, relancer reprend le pipeline là où il s\'est arrêté', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ testPrompt: 'STUB require feature.txt\\nSTUB verdict test pass\\nSTUB exit 0' }), 'Tâche');
      const g = await openGate(t, id);
      await t.hub.engine.decideGate(g.id, 'fix', 'encore');
      await openGate(t, id);                                   // 2e passage OK
      const id2 = await t.hub.engine.start(flow({ buildPrompt: 'STUB exit 2' }), 'Tâche qui échoue');
      const p = await waitPipe(t, id2, 'stuck');
      assert.match(p.stuck_reason ?? '', /failed à l'étape build/);
      const failed = stepRuns(t, id2, 'build')[0]!;
      const retry = t.hub.runs.retry(failed.id);
      assert.equal(t.hub.runs.get(retry)!.step_id, 'build', 'même étape');
      await waitFor(() => prState(t, id2).stuck_reason === null, 10_000, 'stuck levé par la relance');
      await sleep(300);
      assert.equal(t.hub.runs.get(failed.id)!.resolved_by, retry);
    } finally { await t.close(); }
  });

  it('parallèle + join: deux contrôles détachés puis une seule porte', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const yaml = `
name: fan
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, prompt: "STUB write f.txt v\\nSTUB commit c" }
  - { id: qa_a, type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, prompt: "STUB require f.txt\\nSTUB sleep 0.6\\nSTUB verdict a pass" }
  - { id: qa_b, type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, prompt: "STUB require f.txt\\nSTUB verdict b pass" }
  - { id: gate, type: gate, join: all }
edges:
  - { id: s, from: task, to: build, handoff: { task: true } }
  - { id: a, from: build, to: qa_a }
  - { id: b, from: build, to: qa_b }
  - { id: ga, from: qa_a, to: gate, when: pass }
  - { id: gb, from: qa_b, to: gate, when: pass }
`;
      const id = await t.hub.engine.start(yaml, 'Tâche');
      const g = await openGate(t, id);
      const gates = t.hub.db.all(`SELECT * FROM gates WHERE pipeline_run_id=?`, id);
      assert.equal(gates.length, 1, 'une seule porte malgré deux flèches entrantes');
      assert.equal(stepRuns(t, id, 'qa_a')[0]!.state, 'done'); assert.equal(stepRuns(t, id, 'qa_b')[0]!.state, 'done');
      assert.ok(g.id);
    } finally { await t.close(); }
  });

  it('étapes agent parallèles (même worktree): jamais « wt_of invalide », même quand la file les relit dans le désordre', async () => {
    const yaml = `
name: par4
repo: demo
steps:
  - { id: task, type: input }
  - { id: a, type: agent, role: build, node_cap: build, prompt: "STUB write a.txt a" }
  - { id: b, type: agent, role: build, node_cap: build, prompt: "STUB write b.txt b" }
  - { id: c, type: agent, role: build, node_cap: build, prompt: "STUB write c.txt c" }
  - { id: d, type: agent, role: build, node_cap: build, prompt: "STUB write d.txt d" }
  - { id: g, type: gate, join: all }
edges:
  - { id: ea, from: task, to: a }
  - { id: eb, from: task, to: b }
  - { id: ec, from: task, to: c }
  - { id: ed, from: task, to: d }
  - { id: ga, from: a, to: g }
  - { id: gb, from: b, to: g }
  - { id: gc, from: c, to: g }
  - { id: gd, from: d, to: g }
`;
    for (let k = 0; k < 3; k++) {
      const t = makeHub({ github: true, nodes: [{ id: 'dev', caps: ['build'], max_parallel: 4 }] });
      try {
        // machine occupée au lancement (pause): les 4 attendent; à la reprise, la file les relit, ici la suite d'abord
        t.hub.runs.setPaused('dev', true);
        const id = await t.hub.engine.start(yaml, `Quatre étapes ${k}`);
        const runs = await waitFor(() => { const r = t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? ORDER BY rowid', id); return r.length === 4 && r; }, 10_000, '4 runs');
        const owner = runs.find(r => !JSON.parse(r.task).wt_of)!;
        assert.ok(owner, 'une étape crée le worktree, les autres le continuent');
        for (const r of runs) if (r.id !== owner.id) t.hub.db.run('UPDATE runs SET created_at=? WHERE id=?', owner.created_at - 1 - k, r.id);
        t.hub.runs.setPaused('dev', false);
        await openGate(t, id);
        const after = t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=?', id);
        assert.deepEqual(after.map(r => r.state), ['done', 'done', 'done', 'done'], after.map(r => r.note).join(' | '));
        assert.ok(!after.some(r => /wt_of/.test(r.note ?? '')));
      } finally { await t.close(); }
    }
  });

  it('annulation du pipeline: runs actifs annulés, porte fermée', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ buildPrompt: 'STUB sleep 30' }), 'Tâche');
      const r = await waitFor(() => stepRuns(t, id, 'build').find(x => x.state === 'running'), 20_000, 'build en cours');
      await sleep(300);
      await t.hub.engine.cancel(id);
      await waitFor(() => t.hub.runs.get(r.id)!.state === 'cancelled', 20_000, 'run annulé');
      assert.equal(prState(t, id).state, 'cancelled');
      await sleep(400); assert.equal(stepRuns(t, id, 'test').length, 0, 'aucune étape ne démarre après l\'annulation');
    } finally { await t.close(); }
  });
});

describe('pipeline: redémarrage du hub', () => {
  it('au milieu d\'une étape: le pipeline reprend et va au bout', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    let hub2: ReturnType<typeof makeHub>['hub'] | undefined;
    try {
      const id = await t.hub.engine.start(flow({ buildPrompt: 'STUB write feature.txt v1\\nSTUB commit feat\\nSTUB sleep 1.5' }), 'Tâche');
      await waitFor(() => stepRuns(t, id, 'build').find(x => x.state === 'running'), 20_000, 'build en cours');
      await t.hub.stop();
      const { createHub } = await import('../src/hub.ts');
      hub2 = createHub({ ...t.sb.cfg }); hub2.reload(); hub2.start();
      const g = await waitFor(() => hub2!.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, id), 30_000, 'porte après redémarrage');
      assert.equal(hub2.db.all('SELECT 1 FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NULL', id, 'test').length, 1);
      await hub2.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => hub2!.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)!.state === 'done', 20_000, 'pipeline terminé');
    } finally { if (hub2) await hub2.stop(); await (async () => { try { await t.close(); } catch { /* déjà fermé */ } })(); }
  });

  it('agent interrompu par ton message, qui te pose ensuite une question: un redémarrage ne prend pas l\'étape pour finie', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ buildPrompt: 'STUB sleep 30' }), 'Tâche');
      const a = await waitFor(() => stepRuns(t, id, 'build').find(x => x.state === 'running' && x.session_id), 20_000, 'build en cours');
      const b = await t.hub.runs.interruptAndSend(a.id, 'STUB write .hub/question.json {"question":"On continue ?"}');
      await waitFor(() => t.hub.runs.get(b)!.state === 'waiting_human', 20_000, 'la reprise pose une question'); await t.hub.engine.idle();
      const state = () => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)!.state;
      assert.equal(state(), 'waiting', 'le workflow t\'attend');
      for (const handled of [1, 0]) {                               // 0: base d'une version d'avant, où l'interrompu restait « non traité »
        t.hub.db.run('UPDATE runs SET state=?, handled=? WHERE id=?', 'done', handled, a.id);
        t.hub.engine.recover(); await t.hub.engine.idle();
        assert.equal(stepRuns(t, id, 'test').length, 0, 'le test ne part pas pendant que l\'agent attend ta réponse'); assert.equal(state(), 'waiting');
      }
    } finally { await t.close(); }
  });

  it('reprise sans doublon: un run terminé « non traité » est rejoué mais ses flèches déjà tirées sont ignorées', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow(), 'Tâche');
      await openGate(t, id);
      const before = t.hub.db.all('SELECT id FROM runs WHERE pipeline_run_id=?', id).length;
      t.hub.db.run(`UPDATE runs SET handled=0 WHERE pipeline_run_id=?`, id);   // comme si le hub était tombé avant de marquer « traité »
      t.hub.engine.recover(); await t.hub.engine.idle();
      assert.equal(t.hub.db.all('SELECT id FROM runs WHERE pipeline_run_id=?', id).length, before, 'aucun run en double');
      assert.equal(t.hub.db.all(`SELECT id FROM gates WHERE pipeline_run_id=?`, id).length, 1);
      assert.equal(t.hub.db.get<{ n: number }>(`SELECT COUNT(*) n FROM runs WHERE pipeline_run_id=? AND handled=0`, id)!.n, 0, 'tout est à nouveau marqué traité');
    } finally { await t.close(); }
  });
});

describe('relecture: une correction repart toujours vers un agent', () => {
  /** build → relecture → ship (seulement « ok »): aucune flèche « fix » depuis la relecture. */
  const terminal = `
name: t-fin
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, prompt: "STUB say je construis" }
  - { id: review, type: gate, preview: false }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
  - { id: e_review, from: build, to: review }
  - { id: e_ship, from: review, to: ship, when: ok }
`;
  const pending = (t: TestHub, id: string) => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, id);

  it('sans flèche « fix »: route implicite vers le premier agent (même session), sans limite de corrections', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(terminal, 'Page contact');
      let g = await openGate(t, id);
      const snap = t.hub.engine.snapshot(id)!;
      assert.deepEqual(snap.steps.find(s => s.id === 'review')!.gate.fixTarget, { stepId: 'build', label: 'le dev' });
      assert.equal(snap.steps.find(s => s.id === 'review')!.gate.fixWhy, null, 'une cible: rien à expliquer');
      assert.ok(!snap.spec.edges.some((e: { id: string }) => e.id.startsWith('__fix:')), 'la route implicite n\'est pas dans la carte');
      for (let k = 1; k <= 3; k++) {
        await t.hub.engine.decideGate(g.id, 'fix', `Correction ${k}`);
        assert.equal(prState(t, id).state, 'running', 'le workflow repart tout de suite');
        const builds = await waitFor(() => stepRuns(t, id, 'build').length === k + 1 && stepRuns(t, id, 'build'), 10_000, `build n°${k + 1}`);
        const last = builds.at(-1)!;
        assert.match(JSON.parse(last.task).prompt, new RegExp(`^Correction demandée à la relecture : Correction ${k}`));
        g = await waitFor(() => { const x = pending(t, id); return x && x.id !== g.id && x; }, 20_000, `relecture n°${k + 1}`);
        assert.equal(t.hub.runs.get(last.id)!.session_id, builds[0]!.session_id, 'même session (reprise)');
      }
      assert.equal(t.hub.db.all(`SELECT 1 FROM edge_events WHERE pipeline_run_id=? AND edge_id='__fix:review'`, id).length, 3);
      assert.equal(t.hub.engine.snapshot(id)!.steps.find(s => s.id === 'ship')!.state, 'idle', 'une correction ne livre jamais');
      // pas de limite: c'est toi qui décides à chaque fois, la 4e correction part comme les autres
      await t.hub.engine.decideGate(g.id, 'fix', 'Correction 4');
      const b5 = await waitFor(() => stepRuns(t, id, 'build')[4], 10_000, 'build n°5');
      assert.match(JSON.parse(b5.task).prompt, /^Correction demandée à la relecture : Correction 4/);
      assert.notEqual(prState(t, id).state, 'stuck', 'jamais arrêté par une limite');
    } finally { await t.close(); }
  });

  it('une flèche « fix » explicite garde la main (sa cible, son texte), jamais la route implicite; son « max » ne te limite pas', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(`
name: t-explicite
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, prompt: "STUB say build" }
  - { id: fixer, type: agent, role: fix, node_cap: build, prompt: "STUB say je corrige" }
  - { id: review, type: gate, preview: false }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
  - { id: e_review, from: build, to: review }
  - { id: e_fixit, from: review, to: fixer, when: fix, label: "Corrige vite : {{human.comment}}", max: 1, then: stuck }
  - { id: e_back, from: fixer, to: review }
`, 'Tâche');
      const g = await openGate(t, id);
      assert.deepEqual(t.hub.engine.fixTarget(g.id), { stepId: 'fixer', label: 'le dev' });
      await t.hub.engine.decideGate(g.id, 'fix', 'le titre');
      const f = await waitFor(() => stepRuns(t, id, 'fixer')[0], 10_000, 'fixer lancé');
      assert.match(JSON.parse(f.task).prompt, /^Corrige vite : le titre/);
      assert.equal(stepRuns(t, id, 'build').length, 1, 'build ne repart pas');
      const g2 = await waitFor(() => { const x = pending(t, id); return x && x.id !== g.id && x; }, 20_000, 'seconde relecture');
      assert.equal(t.hub.db.all(`SELECT 1 FROM edge_events WHERE pipeline_run_id=? AND edge_id LIKE '__fix:%'`, id).length, 0);
      // « max: 1 » ne borne que les boucles entre agents: ta 2e correction part quand même
      await t.hub.engine.decideGate(g2.id, 'fix', 'encore');
      const f2 = await waitFor(() => stepRuns(t, id, 'fixer')[1], 10_000, 'fixer relancé');
      assert.match(JSON.parse(f2.task).prompt, /^Corrige vite : encore/);
      assert.notEqual(prState(t, id).state, 'stuck', 'jamais arrêté par une limite');
    } finally { await t.close(); }
  });

  it('personne pour recevoir la correction (aucun agent avant, seulement un script): refusée, la relecture reste ouverte', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      for (const [name, steps, edges] of [
        ['t-seule', '', '  - { id: e_r, from: task, to: review }'],
        ['t-script', '  - { id: scan, type: script, script: scan, node_cap: qa }',
          '  - { id: e_s, from: task, to: scan }\n  - { id: e_r, from: scan, to: review, when: pass }'],
      ] as const) {
        const id = await t.hub.engine.start(`
name: ${name}
repo: demo
steps:
  - { id: task, type: input }
${steps}
  - { id: review, type: gate, preview: false }
edges:
${edges}
`, 'Tâche');
        const g = await openGate(t, id);
        const gate = t.hub.engine.snapshot(id)!.steps.find(s => s.id === 'review')!.gate;
        assert.equal(gate.fixTarget, null, name);
        // pourquoi, en mots simples: l'infobulle du bouton « Demander une correction » (fixWhy), et le refus
        assert.equal(gate.fixWhy, NO_FIX_WHY, name); assert.deepEqual(t.hub.engine.fixInfo(g.id), { fixTarget: null, fixWhy: NO_FIX_WHY, direct: null });
        assert.doesNotMatch(NO_FIX_WHY, /« fix »|review|gate/, 'sans jargon');
        await assert.rejects(() => t.hub.engine.decideGate(g.id, 'fix', 'à revoir'), { message: NO_FIX_WHY });
        assert.equal(pending(t, id)?.id, g.id, 'toujours ouverte');
        await t.hub.engine.decideGate(g.id, 'ok', '');
        await waitPipe(t, id, 'done');
      }
    } finally { await t.close(); }
  });

  /** build → relecture, dont la seule flèche est le retour « correction » (comme la démo d'équipe): rien après la validation. */
  const loopOnly = `
name: t-retour
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, prompt: "STUB say je construis" }
  - { id: review, type: gate, preview: false }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
  - { id: e_review, from: build, to: review }
  - { id: e_rework, from: review, to: build, when: fix, label: "Correction demandée : {{human.comment}}", max: 3, then: stuck }
`;
  const ended = (t: TestHub, id: string) => waitFor(() => ['done', 'stuck'].includes(prState(t, id).state) && prState(t, id), 10_000, `fin du workflow ${id}`);

  it('relecture finale dont la seule flèche est la correction: corriger suit la flèche, valider termine le workflow (jamais bloqué)', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(loopOnly, 'Page contact');
      const g = await openGate(t, id);
      assert.deepEqual(t.hub.engine.fixTarget(g.id), { stepId: 'build', label: 'le dev' });
      await t.hub.engine.decideGate(g.id, 'fix', 'le titre');
      const builds = await waitFor(() => stepRuns(t, id, 'build').length === 2 && stepRuns(t, id, 'build'), 10_000, 'build repris');
      assert.match(JSON.parse(builds[1]!.task).prompt, /^Correction demandée : le titre/);
      const g2 = await waitFor(() => { const x = pending(t, id); return x && x.id !== g.id && x; }, 20_000, 'seconde relecture');
      await t.hub.engine.decideGate(g2.id, 'ok', '');
      const end = await ended(t, id);
      assert.equal(end.state, 'done', `valider termine le workflow (raison : ${end.stuck_reason})`);
      assert.equal(end.stuck_reason, null);
      assert.equal(t.hub.engine.snapshot(id)!.steps.find(s => s.id === 'review')!.state, 'done');
      await sleep(300); assert.equal(stepRuns(t, id, 'build').length, 2, 'valider ne relance personne');
      // relecture sautée au lancement: elle vaut une validation, le workflow se termine aussi
      const skipped = await t.hub.engine.start(loopOnly, 'Sans relecture', { skip: ['review'] });
      const s = await ended(t, skipped);
      assert.equal(s.state, 'done', `relecture sautée (raison : ${s.stuck_reason})`);
    } finally { await t.close(); }
  });

  it('bloqué par l\'ancien moteur après « Valider » (relecture dont la seule flèche est la correction): le redémarrage du hub le termine', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const OLD = 'aucune flèche pour le résultat "ok" depuis review';
      const [a, b] = [await t.hub.engine.start(loopOnly, 'Validée avant le correctif'), await t.hub.engine.start(loopOnly, 'Autre arrêt')];
      for (const id of [a, b]) {
        const g = await openGate(t, id);
        // l'état laissé par l'ancien moteur: ta validation notée, le workflow arrêté dessus (b: un autre arrêt, un vrai)
        t.hub.db.run(`UPDATE gates SET state='decided', decision='ok', decided_at=? WHERE id=?`, Date.now(), g.id);
        t.hub.db.run(`UPDATE pipeline_runs SET state='stuck', stuck_reason=?, stuck_step='review' WHERE id=?`, id === a ? OLD : 'run failed à l\'étape build', id);
      }
      t.hub.engine.recover(); await t.hub.engine.idle();
      assert.deepEqual({ ...prState(t, a) }, { state: 'done', stuck_reason: null }, 'ta validation termine le workflow');
      assert.deepEqual({ ...prState(t, b) }, { state: 'stuck', stuck_reason: 'run failed à l\'étape build' }, 'un autre arrêt ne bouge pas');
    } finally { await t.close(); }
  });

  it('relecture sautée (au lancement, ou en cours de route après une correction) arrêtée par l\'ancien moteur: le redémarrage la termine aussi', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const OLD = 'aucune flèche pour le résultat "ok" depuis review';
      const visits = (id: string) => (JSON.parse(t.hub.db.get<{ step_runs: string }>('SELECT step_runs FROM pipeline_runs WHERE id=?', id)!.step_runs) as Record<string, string[]>).review ?? [];
      const lastGate = (id: string) => t.hub.db.get<{ decision: string }>('SELECT decision FROM gates WHERE pipeline_run_id=? ORDER BY created_at DESC LIMIT 1', id)?.decision ?? null;
      // sautée au lancement: aucune porte en base
      const atLaunch = await t.hub.engine.start(loopOnly, 'Relecture sautée au lancement', { skip: ['review'] });
      assert.equal((await ended(t, atLaunch)).state, 'done');
      // sautée en cours de route (case « sauter » pendant le travail du dev), après une correction: la dernière porte dit « fix »
      const midway = await t.hub.engine.start(loopOnly, 'Relecture sautée après une correction');
      await t.hub.engine.decideGate((await openGate(t, midway)).id, 'fix', 'encore');
      t.hub.engine.setSkip(midway, ['review']);
      assert.equal((await ended(t, midway)).state, 'done');
      assert.deepEqual([visits(atLaunch).at(-1), lastGate(atLaunch)], ['skip', null], 'sautée au lancement: aucune porte');
      assert.deepEqual([visits(midway).at(-1), lastGate(midway)], ['skip', 'fix'], 'sautée après une correction');
      // l'état laissé par l'ancien moteur: le saut valait « ok », et « ok » ne trouvait aucune flèche
      for (const id of [atLaunch, midway]) t.hub.db.run(`UPDATE pipeline_runs SET state='stuck', finished_at=NULL, stuck_reason=?, stuck_step='review' WHERE id=?`, OLD, id);
      t.hub.engine.recover(); await t.hub.engine.idle();
      for (const id of [atLaunch, midway]) {
        assert.deepEqual({ ...prState(t, id) }, { state: 'done', stuck_reason: null }, `relecture sautée: le workflow se termine (${id})`);
        assert.equal(t.hub.engine.snapshot(id)!.steps.find(s => s.id === 'review')!.state, 'skip');
      }
      await sleep(300); assert.equal(stepRuns(t, midway, 'build').length, 2, 'rien n\'est relancé');
    } finally { await t.close(); }
  });
});
