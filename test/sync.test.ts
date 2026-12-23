import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeHub, waitFor, gitOut, branchExists, type TestHub } from './helpers.ts';
import { directFix, parsePipelineText } from '../src/pipeline.ts';
import type { RunRow } from '../src/types.ts';

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 3 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }];
const flow = (o: { build: string; fix: string }) => `
name: t-sync
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "${o.build}" }
  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, prompt: "STUB say je teste" }
  - { id: review, type: gate, preview: false }
  - { id: fix, type: agent, role: fix, node_cap: build, push: true, tools: [Edit], prompt: "${o.fix}" }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
  - { id: e_test, from: build, to: test }
  - { id: e_review, from: test, to: review }
  - { id: e_fix, from: review, to: fix, when: fix, label: "Corrige : {{human.comment}}", max: 2, then: stuck }
  - { id: e_retest, from: fix, to: test }
  - { id: e_ship, from: review, to: ship, when: ok }
`;
const pr = (t: TestHub, id: string) => t.hub.db.get<{ state: string; stuck_reason: string | null; branch: string; delivered: string | null }>('SELECT * FROM pipeline_runs WHERE id=?', id)!;
const runsOf = (t: TestHub, id: string, step: string) => t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NULL ORDER BY created_at, rowid', id, step);
const gate = (t: TestHub, id: string, not = '') => waitFor(() => { assert.notEqual(pr(t, id).state, 'stuck', pr(t, id).stuck_reason ?? ''); return t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending' AND id<>?`, id, not); }, 40_000, 'relecture');
const state = (t: TestHub, id: string, st: string) => waitFor(() => pr(t, id).state === st, 40_000, `${st} (${JSON.stringify(pr(t, id))})`);
/** Un autre a fusionné son travail dans la base. */
let n = 0;
function pushMain(t: TestHub, file: string, text: string, repo = 'demo') {
  const d = join(t.sb.root, `other-${n++}`); const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', ...a], { cwd: d, stdio: 'pipe' });
  execFileSync('git', ['clone', '-q', '-b', 'main', t.sb.origin(repo), d], { stdio: 'pipe' });
  writeFileSync(join(d, file), text); g('add', '-A'); g('commit', '-qm', `autre: ${file}`); g('push', '-q', 'origin', 'main'); rmSync(d, { recursive: true, force: true });
}
const show = (t: TestHub, ref: string) => gitOut(t.sb.origin('demo'), 'show', ref);
const github = (t: TestHub) => { mkdirSync(join(t.sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(t.sb.stubState, 'gh', 'hosts'), 'token'); };
const prIs = (t: TestHub, s: string) => writeFileSync(join(t.sb.stubState, 'gh', 'pr-state'), s);
const RESOLVE = 'STUB bash git fetch -q origin; git merge origin/main >/dev/null 2>&1; echo LES-DEUX > page.txt; git add -A; git commit -qm resolu';

describe('branches synchronisées par le hub', () => {
  it('la base a avancé: fusionnée avant le test, puis avant la livraison; la pull request ouverte la suit, plus après sa fusion', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      github(t); prIs(t, 'OPEN');
      const id = await t.hub.engine.start(flow({ build: 'STUB sleep 2\\nSTUB write a.txt A\\nSTUB commit a', fix: 'STUB say x' }), 'Page');
      await waitFor(() => runsOf(t, id, 'build')[0]?.state === 'running', 15_000, 'dev en cours');
      pushMain(t, 'b.txt', 'B');
      const g = await gate(t, id); const br = pr(t, id).branch;
      assert.equal(show(t, `${br}:b.txt`), 'B', 'le test porte sur la branche à jour'); assert.equal(show(t, `${br}:a.txt`), 'A');
      pushMain(t, 'c.txt', 'C');
      await t.hub.engine.decideGate(g.id, 'ok'); await state(t, id, 'done');
      assert.equal(show(t, `${br}:c.txt`), 'C', 'livrée à jour');
      pushMain(t, 'd.txt', 'D');
      await t.hub.engine.syncDelivered();
      await waitFor(() => { try { return show(t, `${br}:d.txt`) === 'D'; } catch { return false; } }, 20_000, 'pull request à jour');
      assert.equal(pr(t, id).state, 'done', 'le workflow reste terminé'); assert.equal(runsOf(t, id, 'fix').length, 0, 'aucun agent');
      const card = t.hub.tasks.cardOf(id)!;
      await waitFor(() => t.hub.tasks.activity(card.id).items.some((x: any) => x.event === 'sync' && /Pull request gardée à jour/.test(x.text)), 10_000, 'notée dans la tâche');
      // déjà fusionnée sur GitHub: sa branche ne bouge plus
      prIs(t, 'MERGED'); const sha = gitOut(t.sb.origin('demo'), 'rev-parse', br); pushMain(t, 'e.txt', 'E');
      await t.hub.engine.syncDelivered(); await waitFor(() => pr(t, id).delivered === null, 20_000, 'plus suivie');
      assert.equal(gitOut(t.sb.origin('demo'), 'rev-parse', br), sha);
    } finally { await t.close(); }
  });

  it('conflit avec la base: un agent le règle, le test repasse, la relecture s\'ouvre sur une branche fusionnable', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ build: 'STUB sleep 2\\nSTUB write page.txt bleu\\nSTUB commit bleu', fix: RESOLVE }), 'Page');
      await waitFor(() => runsOf(t, id, 'build')[0]?.state === 'running', 15_000, 'dev en cours');
      pushMain(t, 'page.txt', 'vert');
      await gate(t, id); const br = pr(t, id).branch;
      const p = JSON.parse(runsOf(t, id, 'fix')[0]!.task).prompt as string;
      assert.match(p, /git merge origin\/main` \(conflit sur page\.txt\)/); assert.match(p, /Garde les deux travaux/);
      assert.equal(show(t, `${br}:page.txt`), 'LES-DEUX'); assert.equal(runsOf(t, id, 'test').length, 1, 'testé une fois, après le conflit');
      gitOut(t.sb.origin('demo'), 'merge-base', '--is-ancestor', 'main', br);
    } finally { await t.close(); }
  });

  it('conflit jamais réglé: arrêté après 3 essais avec la raison, relançable', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ build: 'STUB sleep 2\\nSTUB write page.txt bleu\\nSTUB commit bleu', fix: 'STUB say rien fait' }), 'Page');
      await waitFor(() => runsOf(t, id, 'build')[0]?.state === 'running', 15_000, 'dev en cours');
      pushMain(t, 'page.txt', 'vert'); await state(t, id, 'stuck');
      assert.match(pr(t, id).stuck_reason!, /pas réglé après 3 essais : demo avec main \(page\.txt\)/); assert.equal(runsOf(t, id, 'fix').length, 3);
      assert.equal(t.hub.engine.retryStep(id, 'test'), 'entry:test');
    } finally { await t.close(); }
  });

  it('conflit après la livraison: la carte repart, l\'agent règle, et tu relis à nouveau', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      github(t); prIs(t, 'OPEN');
      const id = await t.hub.engine.start(flow({ build: 'STUB write page.txt bleu\\nSTUB commit bleu', fix: RESOLVE }), 'Page');
      const g = await gate(t, id); await t.hub.engine.decideGate(g.id, 'ok'); await state(t, id, 'done');
      pushMain(t, 'page.txt', 'vert'); await t.hub.engine.syncDelivered();
      await gate(t, id, g.id); assert.equal(show(t, `${pr(t, id).branch}:page.txt`), 'LES-DEUX');
    } finally { await t.close(); }
  });

  it('machine aux scripts anciens (pas de sync.sh): le workflow continue sans synchroniser', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      for (const f of execFileSync('find', [t.sb.root, '-name', 'sync.sh', '-path', '*/scripts/*'], { encoding: 'utf8' }).trim().split('\n')) rmSync(f);
      const id = await t.hub.engine.start(flow({ build: 'STUB write a.txt A\\nSTUB commit a', fix: 'STUB say x' }), 'Page');
      await gate(t, id); assert.equal(runsOf(t, id, 'test').length, 1);
    } finally { await t.close(); }
  });
});

const TEAM = `
name: t-team-sync
repo: demo
steps:
  - { id: task, type: input }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    prompt: |
      STUB write .hub/tasks.json {"tasks":[{"id":"a","title":"Bleu","details":"STUB write page.txt bleu\\u000aSTUB commit bleu"},{"id":"b","title":"Vert","details":"STUB write page.txt vert\\u000aSTUB commit vert"}]}
  - { id: devs, type: team, role: build, node_cap: build, agents: 2, tools: [Edit] }
  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, prompt: "STUB say je teste" }
  - { id: review, type: gate, preview: false }
edges:
  - { id: e1, from: task, to: manager, handoff: { task: true } }
  - { id: e2, from: manager, to: devs }
  - { id: e3, from: devs, to: test, when: pass }
  - { id: e4, from: test, to: review }
FIX
`;
describe('correction rapide', () => {
  it('le dev seul, puis retour à ta relecture sans repasser par le test; une correction normale repasse par lui', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow({ build: 'STUB write a.txt A\\nSTUB commit a', fix: 'STUB say corrigé' }), 'Page');
      const g = await gate(t, id);
      assert.deepEqual(t.hub.engine.fixInfo(g.id).direct, { stepId: 'fix', label: 'le dev', skips: ['le testeur'] });
      await t.hub.engine.decideGate(g.id, 'fix', 'Plus grand', undefined, { direct: true });
      const g2 = await gate(t, id, g.id);
      assert.match(JSON.parse(runsOf(t, id, 'fix')[0]!.task).prompt, /^Corrige : Plus grand/); assert.equal(runsOf(t, id, 'test').length, 1, 'pas de second test');
      const card = t.hub.tasks.cardOf(id)!; assert.ok(t.hub.tasks.activity(card.id).items.some((x: any) => x.text === 'Correction rapide demandée : Plus grand'));
      await t.hub.engine.decideGate(g2.id, 'fix', 'Encore'); await gate(t, id, g2.id);
      assert.equal(runsOf(t, id, 'test').length, 2, 'tout le workflow repasse');
    } finally { await t.close(); }
  });

  it('équipe: conflit entre devs sans flèche « échec » réglé par un seul dev; correction rapide: un seul dev, sans manager, sur le travail déjà fait', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = await t.hub.engine.start(TEAM.replace('FIX', ''), 'Titre');
      const st = await waitFor(() => t.hub.db.get<{ title: string; details: string; branch: string }>(`SELECT * FROM team_tasks WHERE pipeline_run_id=? AND round=2`, id), 40_000, 'dev du conflit');
      assert.equal(st.title, 'Conflits de branches à régler'); assert.match(st.details, /- origin\/hub\/.*-a\n- origin\/hub\/.*-b/);
      const g = await gate(t, id);
      assert.deepEqual(t.hub.engine.fixInfo(g.id).direct?.stepId, 'devs');
      await t.hub.engine.decideGate(g.id, 'fix', 'STUB write z.txt Z\nSTUB commit z', undefined, { direct: true });
      await gate(t, id, g.id); const br = pr(t, id).branch;
      assert.equal(show(t, `${br}:z.txt`), 'Z'); assert.equal(runsOf(t, id, 'manager').length, 1, 'le manager ne repart pas'); assert.equal(runsOf(t, id, 'test').length, 1);
      assert.equal(t.hub.db.all(`SELECT 1 FROM team_tasks WHERE pipeline_run_id=? AND round=3`, id).length, 1);
      assert.ok(branchExists(t.sb.origin('demo'), br));
    } finally { await t.close(); }
  });

  it('équipe: un conflit après la livraison rouvre le workflow terminé pour un dev', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      github(t); prIs(t, 'OPEN');
      const y = TEAM.replace(/,\{"id":"b".*?\}\]/, ']').replace('type: gate, preview: false }', 'type: gate, preview: false }\n  - { id: ship, type: command, command: ship }').replace('FIX', '  - { id: e5, from: review, to: ship, when: ok }');
      const id = await t.hub.engine.start(y, 'Titre'); const g = await gate(t, id);
      await t.hub.engine.decideGate(g.id, 'ok'); await state(t, id, 'done');
      pushMain(t, 'page.txt', 'rouge'); await t.hub.engine.syncDelivered();
      const d = await waitFor(() => t.hub.db.get<{ title: string; state: string }>(`SELECT * FROM team_tasks WHERE pipeline_run_id=? AND round=2 AND state<>'todo'`, id), 30_000, 'dev relancé');
      assert.equal(d.title, 'Conflits de branches à régler');
    } finally { await t.close(); }
  });

  it('rien à sauter (le dev mène tout droit à la relecture): pas de choix proposé', () => {
    const p = parsePipelineText(`
name: d
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build }
  - { id: review, type: gate }
edges:
  - { from: task, to: build }
  - { from: build, to: review }
`).pipeline!;
    assert.equal(directFix(p, 'review'), null);
  });
});
