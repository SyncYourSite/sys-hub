// Petites tâches: « Rapide » (un seul dev, puis ta relecture), une commande refusée n'arrête plus un travail rendu, et une
// réponse à l'agent peut autoriser ce qui lui a été refusé. Chaque agent sait d'avance ce qu'il a le droit de lancer.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServerFor } from '../src/server.ts';
import { pipelineToYaml } from '../src/pipefile.ts';
import { fastSkips, parsePipelineText, type Edge, type Step } from '../src/pipeline.ts';
import { toolsSection } from '../src/toolsbrief.ts';
import { agentTask, gitOut, makeHub, settle, stubCalls, waitFor, type TestHub } from './helpers.ts';
import type { RunRow, TaskSpec } from '../src/types.ts';

const A = (id: string, o: Record<string, unknown> = {}): Step => ({ id, type: 'agent', role: 'build', node_cap: 'build', ...o }) as Step;
const E = (from: string, to: string, when?: string): Edge => ({ id: `e_${from}_${to}`, from, to, ...(when ? { when } : {}) }) as Edge;
const VERDICT = { verdict: '.hub/verdict.json', detach: true };
/** Le YAML d'un workflow écrit avec les étapes et flèches ci-dessus. */
const yaml = (name: string, steps: Step[], edges: Edge[]) => pipelineToYaml({ name, repo: 'demo', steps: steps.map(s => ({ ...s })), edges: edges.map(e => ({ ...e })) });
const TASK = { id: 'task', type: 'input' } as Step; const GATE = { id: 'review', type: 'gate' } as Step;
const TEAM = { id: 'devs', type: 'team', role: 'build', node_cap: 'build', agents: 3, tools: ['Edit'] } as Step;

// manager → équipe → test → sécurité → relecture, comme « equipe-complete »
const EQUIPE = yaml('equipe',
  [TASK, A('manager', { role: 'manager', prompt: 'STUB write .hub/tasks.json {"tasks":[{"id":"un","title":"Un"}]}' }), TEAM,
    A('test', { role: 'qa', node_cap: 'qa', ...VERDICT, prompt: 'STUB verdict t pass' }), A('security', { role: 'qa', node_cap: 'qa', ...VERDICT, prompt: 'STUB verdict s pass' }), GATE],
  [{ ...E('task', 'manager'), handoff: { task: true } }, E('manager', 'devs'), E('devs', 'test', 'pass'), E('test', 'security', 'pass'), E('security', 'review', 'pass')]);
/** build (pousse) → test (verdict) → relecture; steps: réglages de plus par étape. */
const simple = (name: string, build: string, test: string, more: { build?: object; test?: object } = {}) => yaml(name,
  [TASK, A('build', { push: true, tools: ['Edit'], prompt: build, ...more.build }), A('test', { role: 'qa', node_cap: 'qa', ...VERDICT, prompt: test, ...more.test }), GATE],
  [E('task', 'build'), E('build', 'test'), E('test', 'review', 'pass')]);

describe('petites tâches: étapes sautées et commandes permises (sans agent)', () => {
  it('« Rapide »: restent le changement et ta relecture; sans relecture après elles, les vérifications restent', () => {
    assert.deepEqual(fastSkips(parsePipelineText(EQUIPE).pipeline!), ['manager', 'test', 'security']);
    const plan = [TASK, A('analyse', { plan: true }), A('build', { push: true }), A('test', VERDICT), A('notes', { knowledge: true }), GATE];
    const chain = [E('task', 'analyse'), E('analyse', 'build'), E('build', 'test'), E('test', 'notes', 'pass'), E('notes', 'review')];
    assert.deepEqual(fastSkips({ steps: plan, edges: chain }), ['analyse', 'test', 'notes']);
    // aucune relecture humaine après le test: il reste
    assert.deepEqual(fastSkips({ steps: [TASK, A('build', { push: true }), A('test', VERDICT)], edges: [E('task', 'build'), E('build', 'test')] }), []);
    // un agent dont rien ne dit ce qu'il rend reste (il fait peut-être le travail)
    assert.deepEqual(fastSkips({ steps: [TASK, A('seul'), GATE], edges: [E('task', 'seul'), E('seul', 'review')] }), []);
  });

  it('les commandes permises, écrites en clair d\'après les outils de l\'agent (rien n\'est ajouté)', () => {
    const s = toolsSection(['Read', 'Write', 'Bash(npm test*)', 'Bash(pnpm -C * test*)', 'Bash(npm test*)', 'mcp__x__*']);
    assert.match(s, /^\n\n## Commandes permises\n/);
    assert.match(s, /- Lancer : `npm test …`, `pnpm -C … test …`\.\n/);
    assert.match(s, /Write seulement \(pas Edit\)/); assert.match(s, /Pas d'accès au web/); assert.ok(!s.includes('mcp__'));
    assert.match(toolsSection(['Read']), /Aucune modification de fichier/); assert.ok(!toolsSection(['Read']).includes('- Lancer'));
    assert.match(toolsSection(['Edit', 'Write', 'WebSearch']), /Edit ou Write\.\nUne commande simple/);
    assert.equal(toolsSection(['Bash', 'Edit']), '', 'toutes les commandes permises: rien à dire');
    assert.equal(toolsSection(['Bash(*)']), '');
  });
});

describe('petites tâches (faux claude)', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ start: false, nodes: [{ id: 'dev', caps: ['build'], max_parallel: 8 }, { id: 'qa1', caps: ['qa'], max_parallel: 8 }] });
    mkdirSync(join(t.sb.brains, 'projects', 'demo', 'pipelines'), { recursive: true });
    writeFileSync(join(t.sb.brains, 'projects', 'demo', 'pipelines', 'equipe.yml'), EQUIPE);
    t.hub.start();
    server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const req = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  const snap = (pr: string) => t.hub.engine.snapshot(pr)!;
  const step = (pr: string, id: string) => snap(pr).steps.find((x: any) => x.id === id) as any;
  const runsOf = (pr: string, id: string) => t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NOT \'sync\' ORDER BY created_at, rowid', pr, id);
  const taskOf = (r: RunRow) => JSON.parse(r.task) as TaskSpec;
  const atGate = (pr: string) => waitFor(() => step(pr, 'review').state === 'waiting_gate', 30_000, `relecture ouverte (${JSON.stringify(snap(pr).stuckReason)})`);
  const sentTo = (r: RunRow) => { const c = stubCalls(t.sb).find(x => x.cwd.includes(r.wt_owner!)); return c ? c.args[c.args.indexOf('-p') + 1]! : ''; };

  it('« Rapide »: sans manager, un seul dev prend toute la demande (consigne courte, effort moyen), puis ta relecture', async () => {
    const tk = t.hub.tasks.create('demo', { title: 'Bouton bleu', description: 'STUB write bouton.txt bleu\nSTUB commit bouton' });
    const l = await req('POST', `/api/tasks/${tk.id}/launch`, { pipeline: 'demo/equipe.yml', fast: true });
    assert.equal(l.status, 200, JSON.stringify(l.body)); const pr = l.body.pipelineRunId as string;
    assert.deepEqual(snap(pr).skip, ['manager', 'test', 'security']); assert.equal(snap(pr).fast, true);
    await atGate(pr);
    assert.equal(runsOf(pr, 'manager').length + runsOf(pr, 'test').length + runsOf(pr, 'security').length, 0, 'aucune session sautée');
    const [dev] = runsOf(pr, 'devs').filter(r => r.role === 'build');
    assert.equal(step(pr, 'devs').team.tasks.length, 1); assert.match(step(pr, 'devs').team.tasks[0].title, /Bouton bleu/);
    assert.equal(taskOf(dev!).effort, 'medium');
    const sent = sentTo(dev!);
    assert.match(sent, /Petite tâche : va droit au but/); assert.equal(sent.split('STUB write bouton.txt bleu').length, 2, 'la demande, une seule fois');
    assert.match(sent, /## Commandes permises/); assert.ok(!taskOf(dev!).prompt!.includes('## Commandes permises'), 'ajouté à l\'envoi seulement');
    // la branche du workflow a bien son travail, et la tâche garde ses propres étapes à sauter (aucune)
    assert.equal(gitOut(t.sb.origin('demo'), 'show', `${snap(pr).branch}:bouton.txt`), 'bleu');
    assert.deepEqual(t.hub.tasks.get(tk.id).skip, []);
    // lancée normalement, une autre tâche passe par toute l'équipe
    const tk2 = t.hub.tasks.create('demo', { title: 'Normale' });
    const l2 = await req('POST', `/api/tasks/${tk2.id}/launch`, { pipeline: 'demo/equipe.yml' });
    assert.deepEqual(snap(l2.body.pipelineRunId).skip, []); assert.equal(snap(l2.body.pipelineRunId).fast, false);
    await t.hub.engine.cancel(l2.body.pipelineRunId);
  });

  it('une commande refusée n\'arrête plus une étape dont le travail est rendu; elle s\'arrête s\'il manque, ou si elle le demande', async () => {
    const DENY = 'STUB deny Bash(curl x)'; const OK = 'STUB verdict v pass';
    const [ok, dirty, none, asked, noVerdict] = await Promise.all([
      t.hub.engine.start(simple('rendu', `${DENY}\nSTUB write a.txt a\nSTUB commit a`, `${DENY}\nSTUB verdict v pass`), 'Tâche'),
      t.hub.engine.start(simple('oublie', `${DENY}\nSTUB write a.txt a\nSTUB commit a\nSTUB write b.txt b`, OK), 'Tâche'),
      t.hub.engine.start(simple('rien', DENY, OK), 'Tâche'),
      t.hub.engine.start(simple('demande', `${DENY}\nSTUB write a.txt a\nSTUB commit a`, OK, { build: { on_denied: 'pause' } }), 'Tâche'),
      t.hub.engine.start(simple('sans-verdict', 'STUB write a.txt a\nSTUB commit a', DENY), 'Tâche'),
    ]);
    // dev: commité, rien laissé de côté; testeur: verdict écrit → tout continue, et ça se voit
    await atGate(ok);
    for (const id of ['build', 'test']) {
      const r = runsOf(ok, id)[0]!; assert.equal(r.state, 'done'); assert.match(r.note ?? '', /une action refusée en route, travail rendu quand même/);
      assert.equal(t.hub.runs.pendingApprovals(r.id).length, 0); assert.equal(t.hub.runs.denials(r).length, 1);
      assert.ok(!taskOf(r).allowedTools!.includes('Bash(curl x)'), 'rien n\'est accordé');
    }
    // un fichier pas enregistré, aucun commit, une étape réglée sur « pause », un verdict absent: on te demande
    for (const [pr, id] of [[dirty, 'build'], [none, 'build'], [asked, 'build'], [noVerdict, 'test']] as const) {
      const r = await waitFor(() => { const x = runsOf(pr, id)[0]; return x?.state === 'waiting_human' && x; }, 30_000, `${id} attend (${snap(pr).pipeline})`);
      assert.equal(r.waiting_for, 'approval');
    }
    t.hub.runs.approve(runsOf(asked, 'build')[0]!.id); await atGate(asked);
    for (const pr of [dirty, none, noVerdict]) await t.hub.engine.cancel(pr);
  });

  it('répondre en autorisant: il reprend avec la permission; sans autoriser, il sait que c\'est refusé pour de bon', async () => {
    // « git merge x » et « git merge y » commencent pareil: ce sont bien deux demandes
    const ask = 'STUB deny Bash(git merge x)\nSTUB deny Bash(git merge y)\nSTUB deny Bash(curl x)\nSTUB ask Je fusionne ?|oui|non';
    const [a, b] = [0, 1].map(() => t.hub.runs.launch({ nodeId: 'dev', task: agentTask(ask, { tools: ['Edit'] }) })) as [string, string];
    await settle(t.hub, a); await settle(t.hub, b);
    // noté par une version d'avant: « Bash » en entier, jamais proposé ni accordé
    t.hub.db.run('INSERT INTO approvals(id,run_id,rule,tool,state) VALUES(?,?,?,?,?)', `${a}:vieux`, a, 'Bash', 'Bash', 'pending');
    assert.throws(() => t.hub.runs.answer(a, 'oui', undefined, ['Bash']), /aucune autorisation en attente/);
    const inbox = (await req('GET', '/api/state')).body.inbox.find((i: any) => i.runId === a);
    assert.equal(inbox.type, 'question'); assert.deepEqual(inbox.approvals.map((x: any) => x.rule).sort(), ['Bash(curl x)', 'Bash(git merge x)', 'Bash(git merge y)']);
    // seulement ce qui lui a été refusé pendant cette session: jamais une règle de plus
    const bad = await req('POST', `/api/runs/${a}/answer`, { text: 'oui', allow: ['Bash(git merge x)', 'Bash(rm -rf /)'] });
    assert.equal(bad.status, 400, JSON.stringify(bad.body)); assert.equal(t.hub.runs.get(a)!.state, 'waiting_human');
    const yes = await req('POST', `/api/runs/${a}/answer`, { text: 'oui', allow: ['Bash(git merge x)'] });
    const task = taskOf(t.hub.runs.get(yes.body.id)!);
    assert.deepEqual(task.allowedTools, ['Edit', 'Bash(git merge x)']);
    assert.match(task.prompt!, /t'autorise maintenant[^\n]*\n- Bash\(git merge x\)/); assert.match(task.prompt!, /restent refusées:\n- Bash\(git merge y\)\n- Bash\(curl x\)\nNe les retente pas/);
    assert.equal(t.hub.runs.pendingApprovals(a).length, 0);
    // une simple réponse n'accorde rien
    const no = taskOf(t.hub.runs.get(t.hub.runs.answer(b, 'non'))!);
    assert.deepEqual(no.allowedTools, ['Edit']); assert.match(no.prompt!, /restent refusées:\n- Bash\(git merge x\)\n- Bash\(git merge y\)\n- Bash\(curl x\)/);
  });

  it('plus de limite de questions: une étape peut en poser autant qu\'il faut', async () => {
    const pr = await t.hub.engine.start(simple('questions', 'STUB ask Question 0 ?', 'STUB verdict v pass'), 'Tâche');
    for (let k = 1; k <= 7; k++) {
      const r = await waitFor(() => { const x = runsOf(pr, 'build').at(-1); return x?.state === 'waiting_human' && runsOf(pr, 'build').length === k && x; }, 20_000, `question ${k}`);
      assert.equal(r.waiting_for, 'question');
      t.hub.runs.answer(r.id, k < 7 ? `STUB ask Question ${k} ?` : 'STUB write a.txt a\nSTUB commit a');
    }
    await atGate(pr); assert.equal(snap(pr).stuckReason, null);
  });
});
