// Correctifs du moteur (revue 2): arrêts relançables avant le 1er run d'une étape (aucun agent, aucun serveur), plafond de
// devs respecté à la relance, une équipe n'est jamais « manager », workflows des projets à point ou majuscules, devs partis
// de la branche de la tâche; côté tableau: anciens lancements d'une carte relancée, suppression pendant le lancement,
// sous-tâches retirées à la relance, carte supprimée. Faux claude (directives STUB), machines locales, aucun appel réseau.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, waitFor, sleep, settle, gitOut, type TestHub } from './helpers.ts';
import { validateProjectConf, writeProjectConf, teamOfStep, PIPE_RE } from '../src/projectconf.ts';
import { listPipelines, readPipeline, writePipeline } from '../src/brains.ts';
import { createServerFor } from '../src/server.ts';
import type { RunRow } from '../src/types.ts';

// le bandeau « workflow bloqué » du navigateur (web/flow.js: aucun DOM au chargement)
type Explained = { step: string | null; retry: boolean; text: string };
const { explainStuck } = await import(new URL('../web/flow.js', import.meta.url).href) as { explainStuck: (r: string | null, s?: string | null) => Explained };

type Sub = { id: string; title: string; details: string };
const tasksLine = (tasks: Sub[]) => `STUB write .hub/tasks.json ${JSON.stringify({ tasks }).replace(/\\n/g, '\\u000a')}`;
/** manager (écrit la liste des tâches) → équipe de devs (rôle build, jusqu'à 3 d'après le workflow). */
const team = (name: string, tasks: Sub[], pre: string[] = []) => `
name: ${name}
repo: demo
steps:
  - { id: task, type: input }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    prompt: |
      ${[...pre, tasksLine(tasks)].join('\n      ')}
  - { id: devs, type: team, role: build, node_cap: build, agents: 3 }
edges:
  - { id: e_start, from: task, to: manager, handoff: { task: true } }
  - { id: e_devs, from: manager, to: devs, label: "Fais ta tâche." }
`;
const solo = (name: string) => `
name: ${name}
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, prompt: "STUB say fait" }
edges:
  - { id: e_start, from: task, to: build, handoff: { task: true } }
`;
const file = (k: string, pre = '') => ({ id: k, title: k.toUpperCase(), details: `${pre}STUB write ${k}.txt ${k}\nSTUB commit ${k}` });

type PR = { state: string; stuck_reason: string | null; stuck_step: string | null; stuck_entry: string | null };
const prOf = (t: TestHub, id: string) => t.hub.db.get<PR>('SELECT state, stuck_reason, stuck_step, stuck_entry FROM pipeline_runs WHERE id=?', id)!;
async function waitPipe(t: TestHub, id: string, st: string, ms = 40_000) {
  try { await waitFor(() => prOf(t, id).state === st, ms, `workflow → ${st}`); }
  catch (e) { throw new Error(`${(e as Error).message} (actuel: ${JSON.stringify(prOf(t, id))})`); }
}
const stepRuns = (t: TestHub, prId: string, step: string) => t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NOT \'sync\' ORDER BY created_at, id', prId, step);
const devRuns = (t: TestHub, prId: string) => stepRuns(t, prId, 'devs').filter(r => r.purpose !== 'merge');
const liveDevs = (t: TestHub, prId: string) => devRuns(t, prId).filter(r => ['pending', 'starting', 'running'].includes(r.state)).length;
const taskStates = (t: TestHub, prId: string) => Object.fromEntries(t.hub.db.all<{ key: string; state: string }>('SELECT key, state FROM team_tasks WHERE pipeline_run_id=? ORDER BY key', prId).map(x => [x.key, x.state]));
const idle = (t: TestHub, prId: string) => waitFor(() => !t.hub.db.get(`SELECT 1 AS x FROM runs WHERE pipeline_run_id=? AND state IN ('pending','starting','running')`, prId), 20_000, `plus de session active (${prId})`);
async function closeHub(t: TestHub) {
  for (const p of t.hub.engine.list()) if (['running', 'waiting', 'stuck'].includes(p.state)) await t.hub.engine.cancel(p.id).catch(() => {});
  await sleep(800); await t.close();
}
const ZERO = /^devs : les réglages du projet ne prévoient aucun agent pour cette équipe/;

describe('bandeau « workflow bloqué » (explainStuck): étape qui n\'a pas pu partir', () => {
  it('dev refusé avec une erreur git sur deux lignes: reconnue, « Relancer » proposé', () => {
    const x = explainStuck("tâche dev (« REME-41 — date ») : run failed (démarrage refusé: Preparing worktree (new branch 'x')\nfatal: a branch named 'x' already exists)", 'devs');
    assert.equal(x.retry, true); assert.equal(x.step, 'devs'); assert.match(x.text, /already exists/);
  });
  it('aucun agent, aucun serveur: « Relancer » sur l\'étape arrêtée (sans étape notée: celle du message)', () => {
    const zero = 'devs : les réglages du projet ne prévoient aucun agent pour cette équipe (0) : mets-en au moins un dans Réglages du projet';
    let x = explainStuck(zero, 'manager');
    assert.equal(x.step, 'manager'); assert.equal(x.retry, true); assert.match(x.text, /« devs » n'a aucun agent/);
    x = explainStuck(zero, null);
    assert.equal(x.step, 'devs'); assert.equal(x.retry, true);
    x = explainStuck('build : aucun serveur de l\'équipe (q1, q2) n\'a la capacité « build » : ajoute-en un dans Réglages du projet', 'build');
    assert.equal(x.step, 'build'); assert.equal(x.retry, true); assert.match(x.text, /\(q1, q2\)/);
    x = explainStuck('deploy : aucun serveur n\'a la capacité « gpu »', null);
    assert.equal(x.step, 'deploy'); assert.equal(x.retry, true); assert.match(x.text, /« gpu »/);
  });
});

describe('moteur: arrêts relançables, plafond de devs, équipe et branche (revue 2)', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: [{ id: 'b1', caps: ['build'], max_parallel: 4 }, { id: 'b2', caps: ['build'], max_parallel: 4 }, { id: 'q1', caps: ['qa'], max_parallel: 2 }] }); });
  after(() => closeHub(t));
  const ctx = (project = 'demo') => ({ nodes: t.hub.nodes(), roles: t.hub.ctx().roles ?? new Set<string>(), mcp: new Set<string>(), pipelines: t.hub.pipelinesOf(project) });
  const saveConf = (input: unknown) => {
    const v = validateProjectConf(input, 'demo', ctx());
    assert.deepEqual(v.errors, []); writeProjectConf(t.sb.brains, v.conf!); t.hub.forgetConf();
  };

  it('E0: arrêté avant le manager faute de devs dans les réglages: « Relancer » le fait partir une fois corrigé, avec la demande', async () => {
    saveConf({ dev: { workers: 0 } });
    const id = await t.hub.engine.start(team('e0-zero', [file('a')]), 'Ajoute le fichier A');
    await waitPipe(t, id, 'stuck');
    const p = prOf(t, id);
    assert.equal(p.stuck_step, 'manager'); assert.match(p.stuck_reason!, ZERO);
    assert.equal(stepRuns(t, id, 'manager').length, 0, 'rien n\'a tourné');
    const entry = JSON.parse(p.stuck_entry!);
    assert.equal(entry.step, 'manager'); assert.equal(entry.edge, 'e_start');
    const x = explainStuck(p.stuck_reason, p.stuck_step);
    assert.equal(x.step, 'manager'); assert.equal(x.retry, true);
    // réglages pas encore corrigés: refus clair, rien ne part, l'arrêt reste
    assert.throws(() => t.hub.engine.retryStep(id, 'manager'), /aucun agent pour cette équipe/);
    assert.equal(prOf(t, id).state, 'stuck');
    saveConf({ dev: { workers: 2 } });
    assert.equal(t.hub.engine.retryStep(id, 'manager'), 'entry:manager');
    t.hub.engine.retryStep(id, 'manager');                  // double clic: une seule relance
    await waitPipe(t, id, 'done');
    const runs = stepRuns(t, id, 'manager');
    assert.equal(runs.length, 1, 'un seul manager');
    assert.match(JSON.parse(runs[0]!.task).prompt, /Ajoute le fichier A/, 'la demande lui arrive (entrée gardée avec l\'arrêt)');
    assert.deepEqual(taskStates(t, id), { a: 'done' });
    assert.equal(prOf(t, id).stuck_entry, null);
  });

  it('E0: aucun serveur de l\'équipe n\'a la capacité: arrêt relançable, l\'étape part une fois le serveur ajouté', async () => {
    saveConf({ dev: { servers: ['q1'], workers: 2 } });
    const id = await t.hub.engine.start(solo('e0-node'), 'Fais-le');
    await waitPipe(t, id, 'stuck');
    const p = prOf(t, id);
    assert.equal(p.stuck_step, 'build'); assert.match(p.stuck_reason!, /^build : aucun serveur de l'équipe \(q1\) n'a la capacité « build »/);
    assert.equal(stepRuns(t, id, 'build').length, 0);
    const x = explainStuck(p.stuck_reason, p.stuck_step);
    assert.equal(x.step, 'build'); assert.equal(x.retry, true);
    saveConf({ dev: { servers: ['b1'], workers: 2 } });
    t.hub.engine.retryStep(id, 'build');
    await waitPipe(t, id, 'done');
    assert.equal(stepRuns(t, id, 'build')[0]!.node_id, 'b1');
  });

  it('E1: devs passés à 0 pendant la manche: arrêt noté sur l\'équipe; « Relancer » une fois corrigé, le workflow se termine', async () => {
    saveConf({ dev: { workers: 2 } });
    const id = await t.hub.engine.start(team('e1-mid', [file('a', 'STUB sleep 2\n'), file('b', 'STUB sleep 2\n'), file('c')]), 'Trois fichiers');
    await waitFor(() => taskStates(t, id).a === 'running', 30_000, 'devs au travail');
    saveConf({ dev: { workers: 0 } });
    await waitPipe(t, id, 'stuck');
    const p = prOf(t, id);
    assert.equal(p.stuck_step, 'devs'); assert.match(p.stuck_reason!, ZERO);
    assert.deepEqual(taskStates(t, id), { a: 'done', b: 'done', c: 'todo' });
    const x = explainStuck(p.stuck_reason, p.stuck_step);
    assert.equal(x.step, 'devs'); assert.equal(x.retry, true);
    assert.throws(() => t.hub.engine.retryStep(id, 'devs'), /aucun agent pour cette équipe/);
    saveConf({ dev: { workers: 2 } });
    t.hub.engine.retryStep(id, 'devs');
    await waitPipe(t, id, 'done');
    assert.deepEqual(taskStates(t, id), { a: 'done', b: 'done', c: 'done' });
  });

  it('E1: hub repris après la correction (recover): la manche repart, l\'arrêt « aucun agent » est levé, le workflow se termine', async () => {
    saveConf({ dev: { workers: 1 } });
    const id = await t.hub.engine.start(team('e1-recover', [file('a', 'STUB sleep 2\n'), file('c')]), 'Deux fichiers');
    await waitFor(() => taskStates(t, id).a === 'running', 30_000, 'dev au travail');
    saveConf({ dev: { workers: 0 } });
    await waitPipe(t, id, 'stuck');
    saveConf({ dev: { workers: 2 } });
    t.hub.engine.recover();                                 // comme au redémarrage du hub
    await waitPipe(t, id, 'done');
    assert.equal(prOf(t, id).stuck_reason, null);
  });

  it('E4: « Relancer » l\'équipe respecte le nombre de devs des réglages (0: refusé; 1: un à la fois, chacun dans son worktree)', async () => {
    saveConf({ dev: { workers: 1 } });
    const id = await t.hub.engine.start(team('e4-cap', ['a', 'b', 'c'].map(k => file(k, `STUB exitonce e4${k} 1\nSTUB sleep 1\n`))), 'Trois fichiers');
    await waitFor(() => Object.values(taskStates(t, id)).filter(s => s === 'failed').length === 3, 60_000, 'trois tâches en échec');
    await waitPipe(t, id, 'stuck');
    saveConf({ dev: { workers: 0 } });
    assert.throws(() => t.hub.engine.retryStep(id, 'devs'), /aucun agent pour cette équipe/);
    await sleep(300);
    assert.equal(liveDevs(t, id), 0, 'aucun dev relancé'); assert.equal(prOf(t, id).state, 'stuck');
    saveConf({ dev: { workers: 1 } });
    t.hub.engine.retryStep(id, 'devs');
    let most = 0;
    await waitFor(() => { most = Math.max(most, liveDevs(t, id)); return prOf(t, id).state === 'done'; }, 60_000, 'workflow terminé');
    assert.equal(most, 1, 'jamais plus d\'un dev à la fois');
    // chaque tâche a repris son propre worktree (même branche), pas un neuf
    const devs = devRuns(t, id); const again = devs.filter(r => r.parent_run_id);
    assert.equal(again.length, 3);
    for (const r of again) {
      const prev = devs.find(d => d.id === r.parent_run_id)!;
      assert.equal(r.branch, prev.branch); assert.equal(JSON.parse(r.task).wt_of, prev.id);
    }
  });

  const runOf = (prId: string, key: string) => t.hub.db.get<{ run_id: string }>('SELECT run_id FROM team_tasks WHERE pipeline_run_id=? AND key=?', prId, key)!.run_id;

  it('E4 suite: tâche relancée depuis sa console pendant qu\'elle attend sa place: elle tourne telle quelle (jamais une 2e session), un 2e « Relancer » est refusé', async () => {
    saveConf({ dev: { workers: 1 } });
    const id = await t.hub.engine.start(team('e4-console', ['a', 'b'].map(k => file(k, `STUB exitonce e4c${k} 1\nSTUB sleep 2\n`))), 'Deux fichiers');
    await waitFor(() => Object.values(taskStates(t, id)).filter(s => s === 'failed').length === 2, 60_000, 'deux tâches en échec');
    await waitPipe(t, id, 'stuck');
    t.hub.engine.retryStep(id, 'devs');
    await waitFor(() => Object.values(taskStates(t, id)).includes('todo'), 10_000, 'une tâche attend sa place');
    const waiting = Object.entries(taskStates(t, id)).find(([, s]) => s === 'todo')![0];
    const failed = runOf(id, waiting);
    const child = t.hub.runs.retry(failed);                                     // « Relancer » sur sa session, dans le cockpit
    assert.throws(() => t.hub.runs.retry(failed), /déjà été relancé/);         // double clic, page pas à jour
    await waitFor(() => taskStates(t, id)[waiting] === 'running', 10_000, 'la tâche relancée tourne');
    await waitPipe(t, id, 'done');
    assert.deepEqual(devRuns(t, id).filter(r => r.parent_run_id === failed).map(r => r.id), [child], 'une seule reprise: celle de la console');
    assert.equal(devRuns(t, id).filter(r => /démarrage refusé/.test(r.note ?? '')).length, 0, 'aucun lancement neuf sur la même branche');
  });

  it('équipe sans fusion (merge: false): deux tâches en échec relancées chacune depuis leur console: l\'arrêt est levé, le workflow se termine', async () => {
    saveConf({ dev: { workers: 2 } });
    const yml = team('e4-nomerge', ['a', 'b'].map(k => file(k, `STUB exitonce e4m${k} 1\nSTUB sleep 1\n`))).replace('agents: 3 }', 'agents: 3, merge: false }');
    const id = await t.hub.engine.start(yml, 'Deux fichiers');
    await waitFor(() => Object.values(taskStates(t, id)).filter(s => s === 'failed').length === 2, 60_000, 'deux tâches en échec');
    await waitPipe(t, id, 'stuck');
    for (const k of ['a', 'b']) t.hub.runs.retry(runOf(id, k));
    await waitPipe(t, id, 'done');
    assert.equal(prOf(t, id).stuck_reason, null);
    assert.deepEqual(taskStates(t, id), { a: 'done', b: 'done' });
  });

  it('arrêt d\'une équipe (aucun agent): écrire à un dev qui a fini est une discussion avec lui (son texte lui parvient), pas une relance', async () => {
    saveConf({ dev: { workers: 2 } });
    const id = await t.hub.engine.start(team('e1-chat', [file('a', 'STUB sleep 2\n'), file('b', 'STUB sleep 2\n'), file('c')]), 'Trois fichiers');
    await waitFor(() => taskStates(t, id).a === 'running', 30_000, 'devs au travail');
    saveConf({ dev: { workers: 0 } });
    await waitPipe(t, id, 'stuck');
    assert.deepEqual(taskStates(t, id), { a: 'done', b: 'done', c: 'todo' });
    const a = runOf(id, 'a');
    assert.equal(t.hub.engine.messageIfStuck(a, 'Qu\'as-tu changé ?'), null);
    const m = await t.hub.runs.message(a, 'Qu\'as-tu changé ?');
    assert.equal(m.mode, 'chat');
    await settle(t.hub, m.id); await sleep(300);
    assert.equal(JSON.parse(t.hub.runs.get(m.id)!.task).prompt, 'Qu\'as-tu changé ?');
    assert.equal(prOf(t, id).state, 'stuck'); assert.equal(taskStates(t, id).c, 'todo');
    saveConf({ dev: { workers: 2 } });
    t.hub.engine.retryStep(id, 'devs');
    await waitPipe(t, id, 'done');
  });

  it('E3: une équipe n\'est jamais « manager », même quand le manager a le rôle des devs: le nombre de devs des réglages compte', async () => {
    const conf = validateProjectConf({ dev: { role: 'build', managerRole: 'build' } }, 'demo', ctx()).conf!;
    assert.equal(teamOfStep({ id: 'devs', type: 'team', role: 'build' }, conf), 'dev');
    assert.equal(teamOfStep({ id: 'devs', type: 'team', role: 'manager' }, conf), 'dev');
    assert.equal(teamOfStep({ id: 'qa', type: 'team', role: 'qa' }, conf), 'test');
    assert.equal(teamOfStep({ id: 'm', type: 'agent', role: 'build' }, conf), 'manager', 'un agent seul garde la règle');
    assert.equal(teamOfStep({ id: 'm', type: 'agent', role: 'manager' }, conf), 'manager');
    // 0 dev: l'équipe ne part pas, le manager non plus (avant: classée « manager », ses 3 agents partaient quand même)
    saveConf({ dev: { role: 'build', managerRole: 'build', workers: 0 } });
    const id = await t.hub.engine.start(team('e3-role', [file('a')]), 'Un fichier');
    await waitPipe(t, id, 'stuck');
    assert.match(prOf(t, id).stuck_reason!, ZERO);
    assert.equal(stepRuns(t, id, 'manager').length, 0);
    await t.hub.engine.cancel(id);
  });

  it('E8: projets à point ou majuscules (acme.github.io, MyApp): workflows lus, choisis par défaut, créés depuis l\'éditeur; jamais hors du dossier', async () => {
    for (const ok of ['acme.github.io/feature.yml', 'MyApp/feature.yaml', 'demo/team-feature.yml']) assert.ok(PIPE_RE.test(ok), ok);
    for (const ko of ['../x.yml', '.hidden/x.yml', 'a/b/c.yml', 'a..b/x.yml', 'demo/../x.yml', '/x.yml', 'demo/.x.yml', 'a b/x.yml', 'demo/x.txt']) assert.ok(!PIPE_RE.test(ko), ko);
    assert.throws(() => readPipeline(t.sb.brains, '../demo/x.yml'), /identifiant de pipeline invalide/);
    for (const project of ['acme.github.io', 'MyApp']) {
      const id = `${project}/feature.yml`;
      writePipeline(t.sb.brains, id, solo(`e8-${project.toLowerCase().replace(/\./g, '-')}`));
      assert.ok(listPipelines(t.sb.brains).some(p => p.id === id), id);
      assert.match(readPipeline(t.sb.brains, id), /name: e8-/);
      assert.deepEqual(validateProjectConf({ workflow: id }, project, ctx(project)).errors, [], `${project}: workflow par défaut`);
    }
    // création depuis l'éditeur (POST /api/pipelines)
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const post = async (body: unknown) => (await fetch(`${base}/api/pipelines`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
      const draft = { name: 'e8-api', repo: 'MyApp', steps: [{ id: 'task', type: 'input' }, { id: 'build', type: 'agent', role: 'build', node_cap: 'build' }], edges: [{ id: 'e1', from: 'task', to: 'build', handoff: { task: true } }] };
      assert.equal(await post({ project: 'MyApp', file: 'api', pipeline: draft }), 201);
      assert.ok(existsSync(join(t.sb.brains, 'projects', 'MyApp', 'pipelines', 'api.yml')));
      for (const project of ['../x', '.hidden', 'a/b', 'a..b', '']) assert.equal(await post({ project, file: 'api2', pipeline: draft }), 400, project);
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  });

  it('E10: workflow sur la branche de la tâche: les devs partent de cette branche (et de ses commits), pas de main', async () => {
    saveConf({ dev: { workers: 2 } });
    const seed = join(t.sb.root, 'seed', 'demo');
    gitOut(seed, 'checkout', '-b', 'feat/e10-own');
    writeFileSync(join(seed, 'wip.txt'), 'travail en cours\n');
    gitOut(seed, 'add', '-A'); gitOut(seed, '-c', 'user.email=a@b', '-c', 'user.name=u', 'commit', '-m', 'wip'); gitOut(seed, 'push', '-u', 'origin', 'feat/e10-own');
    gitOut(seed, 'checkout', 'main');
    const id = await t.hub.engine.start(team('e10-own', [file('a')]), 'Sur ma branche', { branch: 'feat/e10-own' });
    await waitPipe(t, id, 'done');
    const dev = devRuns(t, id)[0]!;
    assert.equal(JSON.parse(dev.task).base, 'feat/e10-own');
    const tree = gitOut(t.sb.origin('demo'), 'ls-tree', '-r', '--name-only', dev.branch).split('\n');
    assert.ok(tree.includes('wip.txt') && tree.includes('a.txt'), `branche du dev ${dev.branch}: ${tree.join(', ')}`);
  });
});

describe('tableau: cartes relancées, supprimées, sous-tâches (revue 2)', () => {
  let t: TestHub;
  before(() => {
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 3 }, { id: 'dev2', caps: ['build'], max_parallel: 3 }] });
    writePipeline(t.sb.brains, 'demo/vite.yml', solo('t-vite'));
    writePipeline(t.sb.brains, 'demo/echec.yml', team('t-echec', [{ id: 'a', title: 'Fichier A', details: 'STUB write a.txt A\nSTUB commit a' }, { id: 'b', title: 'Fichier B', details: 'STUB exit 1' }]));
    writePipeline(t.sb.brains, 'demo/ok.yml', team('t-ok', [{ id: 'a', title: 'Fichier A2', details: 'STUB write a.txt A\nSTUB commit a' }, { id: 'b', title: 'Fichier B2', details: 'STUB write b.txt B\nSTUB commit b' }]));
    writePipeline(t.sb.brains, 'demo/manager-casse.yml', team('t-mgr', [{ id: 'a', title: 'Fichier A3', details: 'STUB write a.txt A\nSTUB commit a' }], ['STUB exitonce e11 1']));
  });
  after(() => closeHub(t));
  const cardsOf = (prId: string) => t.hub.db.all<{ id: string }>('SELECT id FROM tasks WHERE pipeline_run_id=? AND parent_id IS NULL AND deleted_at IS NULL', prId);

  it('E2: l\'ancien lancement d\'une carte relancée (discussion dans sa console) ne crée pas de carte et ne change pas son statut', async () => {
    const b = t.hub.tasks;
    const card = b.create('demo', { title: 'Vite' });
    const p1 = (await b.launch(card.id, 'demo/vite.yml')).pipelineRunId;
    await waitPipe(t, p1, 'done');
    const p2 = (await b.launch(card.id, 'demo/vite.yml')).pipelineRunId;
    await waitPipe(t, p2, 'done');
    await waitFor(() => b.get(card.id).status === 'done', 20_000, 'carte terminée');
    const old = stepRuns(t, p1, 'build')[0]!;
    const talk = async () => { const m = await t.hub.runs.message(old.id, 'Qu\'as-tu changé ?'); await settle(t.hub, m.id); await sleep(300); };
    const same = () => b.list('demo').filter(x => x.title === 'Vite' && !x.parentId);
    await talk();
    assert.deepEqual(cardsOf(p1), [], 'aucune carte « auto » pour l\'ancien lancement');
    assert.equal(same().length, 1);
    assert.equal(b.get(card.id).status, 'done'); assert.equal(b.get(card.id).pipelineRunId, p2);
    // lancé avant que le hub ne note les lancements de chaque carte: reconnu à sa demande « CLÉ — titre »
    t.hub.db.run('DELETE FROM task_runs WHERE pipeline_run_id=?', p1);
    await talk();
    assert.deepEqual(cardsOf(p1), []); assert.equal(same().length, 1);
  });

  it('E2 suite: un nouveau workflow lancé hors du tableau avec l\'en-tête « CLÉ — titre » d\'une carte jamais lancée a sa propre carte', async () => {
    const b = t.hub.tasks;
    const card = b.create('demo', { title: 'Refaire' });
    const id = await t.hub.engine.start(solo('t-entete'), `${b.get(card.id).key} — Refaire\n\nrefais-le`);
    await waitPipe(t, id, 'done');
    await waitFor(() => cardsOf(id).length === 1, 10_000, 'carte « auto » du workflow');
    assert.notEqual(cardsOf(id)[0]!.id, card.id);
    assert.equal(b.get(card.id).pipelineRunId ?? null, null, 'la carte jamais lancée n\'est pas reliée en douce');
  });

  it('E6: supprimer une carte pendant son lancement est refusé; une carte supprimée n\'est plus jamais écrite', async () => {
    const b = t.hub.tasks;
    const card = b.create('demo', { title: 'Lancée puis supprimée' });
    const launching = b.launch(card.id, 'demo/vite.yml');
    assert.throws(() => b.remove(card.id), /en train d'être lancée/);
    const { pipelineRunId } = await launching;
    assert.equal(cardsOf(pipelineRunId).length, 1, 'le workflow garde sa carte');
    await waitPipe(t, pipelineRunId, 'done');
    b.remove(card.id);
    const row = () => t.hub.db.get('SELECT * FROM tasks WHERE id=?', card.id);
    const was = row();
    (b as unknown as { touch(id: string, c: object): void }).touch(card.id, { status: 'doing', blocked: 'x' });
    assert.deepEqual(row(), was);
  });

  it('E7: relancée, une carte d\'équipe retire les sous-tâches pas finies du lancement précédent: le compteur atteint N/N', async () => {
    const b = t.hub.tasks;
    const parent = b.create('demo', { title: 'Deux fichiers' });
    const p1 = (await b.launch(parent.id, 'demo/echec.yml')).pipelineRunId;
    await waitPipe(t, p1, 'stuck');
    await t.hub.engine.cancel(p1); await idle(t, p1);
    const p2 = (await b.launch(parent.id, 'demo/ok.yml')).pipelineRunId;
    await waitPipe(t, p2, 'done', 60_000);
    const x = await waitFor(() => { const y = b.get(parent.id); return y.status === 'done' ? y : null; }, 20_000, 'carte terminée');
    const subs = b.list('demo').filter(s => s.parentId === parent.id);
    assert.ok(subs.some(s => s.title === 'Fichier B2'));
    assert.ok(!subs.some(s => s.title === 'Fichier B'), 'la sous-tâche bloquée du 1er lancement est retirée');
    assert.ok(subs.every(s => s.status === 'done' && !s.blocked), JSON.stringify(subs.map(s => [s.title, s.status, s.blocked])));
    assert.equal(x.children!.done, x.children!.total);
  });

  it('E11: carte supprimée pendant que son workflow est bloqué: relancer le manager ne lui rattache aucune sous-tâche', async () => {
    const b = t.hub.tasks;
    const card = b.create('demo', { title: 'Carte supprimée' });
    const p = (await b.launch(card.id, 'demo/manager-casse.yml')).pipelineRunId;
    await waitPipe(t, p, 'stuck');
    b.remove(card.id);
    t.hub.engine.retryStep(p, 'manager');
    await waitPipe(t, p, 'done', 60_000);
    assert.deepEqual(t.hub.db.all('SELECT id FROM tasks WHERE parent_id=?', card.id), [], 'aucune sous-tâche sous la carte supprimée');
    const branches = devRuns(t, p).map(r => r.branch);
    assert.ok(branches.length > 0);
    for (const br of branches) assert.equal(b.byBranch('demo').get(br), undefined, br);
  });
});
