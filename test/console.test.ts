import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseLine, toFeed } from '../src/stream.ts';
import { sanitizeGuide, parseRelay } from '../src/preview.ts';
import { validatePipeline } from '../src/pipeline.ts';
import { makeHub, waitFor, agentTask, settle, type TestHub } from './helpers.ts';
import type { RunRow } from '../src/types.ts';

const line = (o: unknown) => parseLine(JSON.stringify(o));
const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 3 }];

describe('console façon Claude Code: ce que le parseur garde pour redessiner la session', () => {
  it('outils liés à leur résultat par id, diff (structuredPatch), entrée utile', () => {
    const [t] = toFeed(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: '/w/.wt/r_1/a.ts', old_string: 'a', new_string: 'b' } }] } }));
    assert.equal(t!.kind, 'tool'); assert.equal(t!.meta!.id, 'tu1'); assert.deepEqual((t!.meta!.input as any).old_string, 'a');
    const [r] = toFeed(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] }, tool_use_result: { structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ['-a', '+b'] }] } }));
    assert.equal(r!.meta!.id, 'tu1'); assert.deepEqual((r!.meta!.patch as any)[0].lines, ['-a', '+b']);
  });
  it('sous-agents: appel Agent (ou Task), messages rattachés par parent_tool_use_id, début et fin de tâche', () => {
    const [a] = toFeed(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'ag1', name: 'Task', input: { description: 'Explorer', subagent_type: 'Explore', prompt: 'cherche' } }] } }));
    assert.equal(a!.meta!.agent, true); assert.equal((a!.meta!.input as any).subagent_type, 'Explore');
    const [child] = toFeed(line({ type: 'assistant', parent_tool_use_id: 'ag1', message: { content: [{ type: 'text', text: 'je lis' }] } }));
    assert.equal(child!.meta!.parent, 'ag1');
    const [st] = toFeed(line({ type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'ag1', description: 'Explorer', subagent_type: 'Explore' }));
    assert.equal(st!.kind, 'agent'); assert.equal(st!.meta!.id, 'ag1');
    const [end] = toFeed(line({ type: 'system', subtype: 'task_notification', task_id: 't1', tool_use_id: 'ag1', status: 'completed', summary: 'rien à signaler' }));
    assert.equal(end!.kind, 'agent_end'); assert.equal(end!.meta!.summary, 'rien à signaler');
    assert.deepEqual(toFeed(line({ type: 'system', subtype: 'task_progress', task_id: 't1' })), [], 'la progression ne pollue pas le fil');
  });
});

describe('relecture humaine: guide de l\'agent, relais HTTP, validation', () => {
  it('le guide est du texte borné; un chemin d\'ouverture absolu ou vers un autre site est ignoré', () => {
    const g = sanitizeGuide({ summary: 'x'.repeat(5000), open: 'https://evil.example/', checklist: ['a', { text: 'b' }, 3], accounts: [{ login: 'demo@x.ch', password: 'p' }, { password: 'sans login' }] })!;
    assert.equal(g.summary!.length, 3000); assert.equal(g.open, undefined); assert.deepEqual(g.checklist, ['a', 'b']); assert.equal(g.accounts.length, 1);
    assert.equal(sanitizeGuide({ open: '//evil.example' })!.open, undefined);
    assert.equal(sanitizeGuide({ open: '/contact.html?x=1' })!.open, '/contact.html?x=1');
  });
  it('relais: dernier bloc d\'en-têtes (après 100 Continue), corps binaire intact', () => {
    const body = Buffer.from([0, 1, 2, 250, 255]);
    const p = parseRelay(`HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Type: image/png\r\nSet-Cookie: a=1\r\n\r\n\n--SYSHUB-BODY--\n${body.toString('base64')}\n`)!;
    assert.equal(p.status, 201); assert.deepEqual(p.headers, [['content-type', 'image/png'], ['set-cookie', 'a=1']]); assert.deepEqual(p.body, body);
    assert.equal(parseRelay('pas de séparateur'), null);
  });
  it('validation: preview réservé aux portes, script de la liste blanche, chemin relatif', () => {
    const y = (pv: string, type = 'gate') => validatePipeline({ name: 'p', repo: 'demo', steps: [{ id: 'task', type: 'input' }, { id: 'r', type, ...(type === 'agent' ? { role: 'build', node_cap: 'build' } : {}), preview: JSON.parse(pv) }], edges: [{ from: 'task', to: 'r' }] }, { scripts: new Set(['scan', 'preview']) });
    assert.deepEqual(y('{"node_cap":"qa"}').errors, []);
    assert.match(y('{"node_cap":"qa"}', 'agent').errors.join(), /réservé aux portes/);
    assert.match(y('{"node_cap":"qa","script":"rm"}').errors.join(), /liste blanche/);
    assert.match(y('{"node_cap":"qa","open":"http://x"}').errors.join(), /commençant par \//);
    assert.match(y('{}').errors.join(), /node_cap: requis/);
  });
});

const REVIEW = '{"summary":"Nouvelle page","open":"/index.html","checklist":["Le titre s\'affiche"],"accounts":[{"login":"demo@exemple.ch","password":"demo1234"}]}';
const flow = `
name: t-review
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write index.html <h1>Démo relecture</h1>\\nSTUB write .hub/review.json ${REVIEW.replace(/"/g, '\\"')}\\nSTUB commit feat" }
  - { id: review, type: gate, preview: { node_cap: qa } }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e1, from: task, to: build, label: "Fais-le." }
  - { id: e2, from: build, to: review }
  - { id: e3, from: review, to: ship, when: ok }
`;
const prState = (t: TestHub, id: string) => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)!.state;

describe('relecture humaine en conditions réelles: l\'application de la branche tourne et s\'ouvre dans le navigateur', () => {
  it('porte avec preview: application démarrée sur la machine qa, relayée sur 127.0.0.1, guide de l\'agent, arrêt à la décision', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const pr = await t.hub.engine.start(flow, 'Ajoute une page');
      const g = await waitFor(() => t.hub.db.get<{ id: string; preview_run: string }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 30_000, 'porte');
      assert.ok(g.preview_run, 'un run « preview » est lancé à l\'ouverture de la porte');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i && i.state === 'ready' && i; }, 40_000, 'aperçu prêt');
      assert.match(info.url!, /^http:\/\/127\.0\.0\.1:\d+$/); assert.equal(info.open, '/index.html', 'la page indiquée par l\'agent');
      assert.equal(t.hub.runs.get(g.preview_run)!.node_id, 'qa1');
      assert.equal(prState(t, pr), 'waiting', 'l\'aperçu ne fait pas passer le workflow « en cours »');
      const page = await fetch(`${info.url}/index.html`); assert.equal(page.status, 200);
      assert.match(await page.text(), /Démo relecture/, 'le code de la branche, servi depuis la machine');
      assert.equal((await fetch(`${info.url}/.git/config`)).status, 404, 'jamais le dépôt Git');
      const guide = await t.hub.previews.guide(g.id);
      assert.equal(guide!.from, 'build'); assert.deepEqual(guide!.checklist, ['Le titre s\'affiche']); assert.equal(guide!.accounts[0]!.login, 'demo@exemple.ch');
      // relancer l'application (bouton du panneau): nouveau run, nouveau relais, l'ancien est arrêté
      const again = await t.hub.engine.restartPreview(g.id);
      assert.notEqual(again, g.preview_run);
      const info2 = await waitFor(() => { const i = t.hub.previews.info(g.id); return i && i.runId === again && i.state === 'ready' && i; }, 40_000, 'aperçu relancé prêt');
      assert.equal((await fetch(`${info2.url}/index.html`)).status, 200);
      await waitFor(() => ['cancelled', 'done'].includes(t.hub.runs.get(g.preview_run)!.state), 20_000, 'ancien aperçu arrêté');
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => t.hub.previews.info(g.id)?.state === 'stopped', 20_000, 'aperçu arrêté après la décision');
      await assert.rejects(() => fetch(`${info2.url}/index.html`), 'le relais est fermé');
      await waitFor(() => prState(t, pr) === 'done', 20_000, 'workflow terminé');
    } finally { await t.close(); }
  });
});

describe('workflow bloqué: relancer l\'étape', () => {
  it('verdict absent → bloqué; relancer l\'étape reprend la même session avec la raison, puis le workflow continue', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const y = 'name: t-stuck\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: test, type: agent, role: qa, node_cap: qa, verdict: .hub/verdict.json, prompt: "STUB say je teste" }\n  - { id: after, type: agent, role: build, node_cap: build, prompt: "STUB say suite" }\nedges:\n  - { id: e1, from: task, to: test }\n  - { id: e2, from: test, to: after, when: pass }\n';
      const pr = await t.hub.engine.start(y, 'x');
      await waitFor(() => prState(t, pr) === 'stuck', 30_000, 'bloqué');
      assert.throws(() => t.hub.engine.retryStep(pr, 'after'), /pas encore tourné/);
      const first = t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND step_id='test'`, pr)!;
      const id = t.hub.engine.retryStep(pr, 'test', 'STUB verdict k1 pass');
      const child = t.hub.runs.get(id)!;
      assert.equal(JSON.parse(child.task).resume, first.session_id, "même session Claude Code");
      assert.match(JSON.parse(child.task).prompt, /verdict absent/);
      await waitFor(() => prState(t, pr) === 'done', 30_000, 'workflow terminé après la relance');
      assert.equal(t.hub.db.get<{ c: number }>(`SELECT COUNT(*) c FROM runs WHERE pipeline_run_id=? AND step_id='after'`, pr)!.c, 1);
      assert.throws(() => t.hub.engine.retryStep(pr, 'test'), /pas bloqué/);
    } finally { await t.close(); }
  });
});

describe('invite de la console: écrire à un agent', () => {
  it('session finie: le message la reprend (même session Claude Code), la chaîne garde tous les tours', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say bonjour') });
      await settle(t.hub, id);
      const r = await t.hub.runs.message(id, 'Et maintenant ?');
      assert.equal(r.mode, 'chat');
      const child = await settle(t.hub, r.id);
      assert.equal(child.purpose, 'chat'); assert.equal(child.session_id, t.hub.runs.get(id)!.session_id);
      assert.deepEqual(t.hub.runs.chain(child.id), [id, r.id]);
      await assert.rejects(() => t.hub.runs.message(id, '  '), /vide/);
    } finally { await t.close(); }
  });
  it('dans un workflow terminé: discuter avec build ne relance pas la suite, et le workflow reste terminé', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const simple = 'name: t-chat\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: build, type: agent, role: build, node_cap: build, tools: [Edit], prompt: "STUB say ok" }\n  - { id: after, type: agent, role: qa, node_cap: qa, detach: false, prompt: "STUB say suite" }\nedges:\n  - { id: e1, from: task, to: build }\n  - { id: e2, from: build, to: after }\n';
      const pr = await t.hub.engine.start(simple, 'x');
      await waitFor(() => prState(t, pr) === 'done', 30_000, 'workflow terminé');
      const build = t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND step_id='build'`, pr)!;
      const m = await t.hub.runs.message(build.id, 'Explique ce que tu as fait');
      await settle(t.hub, m.id);
      await new Promise(res => setTimeout(res, 300));
      assert.equal(t.hub.db.get<{ c: number }>(`SELECT COUNT(*) c FROM runs WHERE pipeline_run_id=? AND step_id='after'`, pr)!.c, 1, 'la suite ne repart pas');
      assert.equal(prState(t, pr), 'done');
      const snap = t.hub.engine.snapshot(pr)!; const st = snap.steps.find((s: any) => s.id === 'build') as any;
      assert.deepEqual(st.chain.map((c: any) => c.id), [build.id, m.id], 'la console de l\'étape montre la discussion');
      assert.equal(st.chain[1].chat, true);
    } finally { await t.close(); }
  });
});
