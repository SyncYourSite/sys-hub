// Tableau des tâches (src/tasks.ts): clés, création, modification, suppression, suivi automatique des workflows et des
// équipes (sous-tâches), API /api/tasks. Faux claude (directives STUB), machines locales, aucun appel réseau.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, waitFor, sleep, events, settle, type TestHub } from './helpers.ts';
import { keyPrefix } from '../src/tasks.ts';
import { NO_FIX_WHY } from '../src/pipeline.ts';
import { writePipeline } from '../src/brains.ts';
import { createServerFor } from '../src/server.ts';
import { UPLOAD_KEEP_MS } from '../src/uploads.ts';
import type { RunRow, TaskSpec } from '../src/types.ts';

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 3 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }];
type Task = ReturnType<TestHub['hub']['tasks']['get']>;

/** build (pousse sa branche) → test (verdict) → relecture humaine. */
function flow(o: { name?: string; build?: string; test?: string } = {}) {
  return `
name: ${o.name ?? 't-task'}
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "${o.build ?? 'STUB sleep 1\\nSTUB write a.txt A\\nSTUB commit a'}" }
  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, prompt: "${o.test ?? 'STUB require a.txt\\nSTUB sleep 1\\nSTUB verdict tk pass'}" }
  - { id: review, type: gate }
edges:
  - { id: e_start, from: task, to: build, label: "Implémente.", handoff: { task: true } }
  - { id: e_test, from: build, to: test, label: "Teste." }
  - { id: e_review, from: test, to: review, when: pass }
`;
}

/** Un seul agent, sans relecture: le workflow se termine tout seul. */
const solo = (name: string, prompt = 'STUB sleep 1\\nSTUB say fait') => `
name: ${name}
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, prompt: "${prompt}" }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
`;

/** Le manager écrit la liste des tâches (JSON sur une ligne: retours à la ligne des « details » en \u000a). */
const tasksLine = (tasks: { id: string; title: string; details: string }[]) => `STUB write .hub/tasks.json ${JSON.stringify({ tasks }).replace(/\\n/g, '\\u000a')}`;
const team = (tasks: { id: string; title: string; details: string }[], name = 't-equipe') => `
name: ${name}
repo: demo
steps:
  - { id: task, type: input }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    prompt: |
      ${tasksLine(tasks)}
      STUB say Découpage prêt.
  - { id: devs, type: team, role: build, node_cap: build, agents: 2, tools: [Edit] }
  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, prompt: "STUB require a.txt\\nSTUB require b.txt\\nSTUB sleep 1\\nSTUB verdict eq pass" }
edges:
  - { id: e_start, from: task, to: manager, label: "Découpe la demande.", handoff: { task: true } }
  - { id: e_devs, from: manager, to: devs, label: "Fais ta tâche proprement." }
  - { id: e_test, from: devs, to: test, when: pass, label: "Teste." }
`;

const prRow = (t: TestHub, id: string) => t.hub.db.get<{ state: string; stuck_reason: string | null; branch: string; task: string; pipeline: string }>('SELECT state, stuck_reason, branch, task, pipeline FROM pipeline_runs WHERE id=?', id)!;
const waitPipe = (t: TestHub, id: string, st: string, ms = 40_000) => waitFor(() => prRow(t, id).state === st, ms, `workflow ${id} → ${st}`);
async function waitTask(t: TestHub, id: string, ok: (x: Task) => boolean, what: string, ms = 40_000): Promise<Task> {
  try { return await waitFor(() => { const x = t.hub.tasks.get(id); return ok(x) ? x : null; }, ms, `tâche ${what}`); }
  catch (e) {                                            // l'état au moment de l'échec, pour comprendre
    let cur = 'supprimée'; try { const x = t.hub.tasks.get(id); cur = `${x.status}${x.blocked ? `, bloquée: ${x.blocked}` : ''}`; } catch { /* supprimée */ }
    throw new Error(`${(e as Error).message} (actuel: ${cur})`);
  }
}
const openGate = (t: TestHub, prId: string) => waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId), 40_000, 'porte ouverte');
const stepRuns = (t: TestHub, prId: string, step: string) => t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NOT \'sync\' ORDER BY created_at, id', prId, step);
// cartes visibles (une carte supprimée reste en base, marquée deleted_at, pour ne jamais renaître ni réutiliser sa clé)
const cardsOf = (t: TestHub, prId: string) => t.hub.db.all<{ id: string }>('SELECT id FROM tasks WHERE pipeline_run_id=? AND parent_id IS NULL AND deleted_at IS NULL', prId);
const idle = (t: TestHub, prId: string) => waitFor(() => !t.hub.db.get(`SELECT 1 FROM runs WHERE pipeline_run_id=? AND state IN ('pending','starting','running')`, prId), 20_000, `plus de session active (${prId})`);
const is404 = (e: unknown) => (e as { code?: number }).code === 404;

/** Les statuts successifs de chaque carte (événements « change » du tableau). */
function trackStatuses(t: TestHub) {
  const seen = new Map<string, string[]>();
  const fn = (d: { id: string }) => {
    let s: string; try { s = t.hub.tasks.get(d.id).status; } catch { return; }    // carte supprimée
    const a = seen.get(d.id) ?? []; if (a.at(-1) !== s) a.push(s); seen.set(d.id, a);
  };
  t.hub.tasks.on('change', fn);
  return { of: (id: string) => seen.get(id) ?? [], stop: () => { t.hub.tasks.off('change', fn); } };
}
/** Avant de fermer: aucun workflow ne doit encore travailler dans le bac à sable. */
async function closeHub(t: TestHub) {
  for (const p of t.hub.engine.list()) if (['running', 'waiting', 'stuck'].includes(p.state)) await t.hub.engine.cancel(p.id).catch(() => {});
  await waitFor(() => !t.hub.db.get(`SELECT 1 FROM runs WHERE state IN ('starting','running')`), 20_000, 'sessions arrêtées').catch(() => {});
  await t.close();
}

describe('tâches: clés lisibles par projet', () => {
  it('préfixe: initiales d\'un nom composé, sinon 4 premières lettres, en majuscules', () => {
    assert.equal(keyPrefix('mon-site'), 'MS');
    assert.equal(keyPrefix('demo'), 'DEMO');
    assert.equal(keyPrefix('boutique'), 'BOUT');
    assert.equal(keyPrefix('ab'), 'AB');
    assert.equal(keyPrefix('sys_hub.app'), 'SHA');
    assert.equal(keyPrefix('Mon Site'), 'MS');
    assert.equal(keyPrefix('un-deux-trois-quatre-cinq-six'), 'UDTQC', '5 lettres au plus');
  });
});

describe('tableau des tâches: créer, modifier, supprimer', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: NODES, start: false }); });
  after(async () => { await t.close(); });

  it('création: clé par projet, titre nettoyé, valeurs par défaut', () => {
    const b = t.hub.tasks;
    const a = b.create('demo', { title: '  Ajoute   la page\n contact ' });
    assert.equal(a.key, 'DEMO-1'); assert.equal(a.title, 'Ajoute la page contact'); assert.equal(a.project, 'demo');
    assert.equal(a.status, 'todo'); assert.equal(a.priority, 'none'); assert.equal(a.description, '');
    for (const k of ['parentId', 'teamRef', 'pipeline', 'pipelineRunId', 'branch', 'assignee', 'blocked', 'ext', 'doneAt', 'children', 'live'] as const) assert.equal(a[k], null, k);
    assert.equal(b.create('demo', { title: 'Deuxième' }).key, 'DEMO-2');
    assert.equal(b.create('mon-site', { title: 'Autre projet' }).key, 'MS-1', 'numérotation propre à chaque projet');
    assert.equal(b.create('demo', { title: 'x'.repeat(300) }).title.length, 200);
    const v = b.create('demo', { title: 'Urgente', status: 'doing', priority: 'urgent', description: 'Détails\nsur deux lignes' });
    assert.equal(v.status, 'doing'); assert.equal(v.priority, 'urgent'); assert.equal(v.description, 'Détails\nsur deux lignes');
    assert.ok(b.create('demo', { title: 'Déjà faite', status: 'done' }).doneAt, 'créée terminée: date de fin posée');
  });

  it('création: titre et projet valides requis', () => {
    const b = t.hub.tasks; const n = b.list('demo').length;
    for (const title of [undefined, '', '   ', '\n\t']) assert.throws(() => b.create('demo', { title }), /titre requis/);
    for (const p of ['', '../x', 'a b', '-x', 'a/b']) assert.throws(() => b.create(p, { title: 'x' }), /projet invalide/, p);
    assert.equal(b.list('demo').length, n, 'rien de créé');
    assert.throws(() => b.list('../x'), /projet invalide/);
  });

  it('création: statut ou priorité inconnus refusés', () => {
    const b = t.hub.tasks;
    assert.throws(() => b.create('refus', { title: 'x', status: 'in-progress' }), /statut/);
    assert.throws(() => b.create('refus', { title: 'x', priority: 'P1' }), /priorit/);
    assert.deepEqual(b.list('refus'), []);
  });

  it('une nouvelle carte arrive en haut de sa colonne', () => {
    const b = t.hub.tasks;
    const col = (s: string) => b.list('ordre').filter(x => x.status === s).map(x => x.title);
    const a = b.create('ordre', { title: 'A' }); const c = b.create('ordre', { title: 'B' });
    b.create('ordre', { title: 'C', status: 'doing' });
    assert.deepEqual(col('todo'), ['B', 'A']); assert.deepEqual(col('doing'), ['C']);
    assert.ok(c.position < a.position);
    const d = b.create('ordre', { title: 'D' }); assert.deepEqual(col('todo'), ['D', 'B', 'A']);
    // glissée entre B et A, elle y reste; la suivante repasse en haut
    b.update(d.id, { position: (c.position + a.position) / 2 });
    assert.deepEqual(col('todo'), ['B', 'D', 'A']);
    b.create('ordre', { title: 'E' }); assert.deepEqual(col('todo'), ['E', 'B', 'D', 'A']);
  });

  it('modification: statut, priorité, position, titre, description; l\'invalide est refusé sans rien changer', () => {
    const b = t.hub.tasks;
    const x = b.create('maj', { title: 'Carte' });
    let y = b.update(x.id, { status: 'doing', priority: 'high', title: ' Nouveau  titre ', description: 'Texte' });
    assert.equal(y.status, 'doing'); assert.equal(y.priority, 'high'); assert.equal(y.title, 'Nouveau titre'); assert.equal(y.description, 'Texte');
    assert.ok(y.updatedAt >= x.updatedAt);
    y = b.update(x.id, { status: 'done' }); assert.ok(y.doneAt, 'terminée: date de fin');
    y = b.update(x.id, { status: 'review' }); assert.equal(y.doneAt, null, 'rouverte: plus de date de fin');
    assert.throws(() => b.update(x.id, { status: 'fini' }), /statut inconnu/);
    assert.throws(() => b.update(x.id, { priority: 'P0' }), /priorité inconnue/);
    assert.throws(() => b.update(x.id, { position: 'haut' }), /position invalide/);
    assert.throws(() => b.update(x.id, { position: Infinity }), /position invalide/);
    assert.throws(() => b.update(x.id, { title: '  ' }), /titre requis/);
    assert.throws(() => b.update(x.id, { status: 'done', priority: 'P0' }), /priorité inconnue/);
    const z = b.get(x.id);
    assert.equal(z.status, 'review'); assert.equal(z.priority, 'high'); assert.equal(z.title, 'Nouveau titre', 'une modification refusée ne change rien');
    assert.equal(b.update(x.id, { position: 7.5 }).position, 7.5);
    assert.throws(() => b.update('t_inconnue', { status: 'done' }), is404);
    assert.throws(() => b.get('t_inconnue'), is404);
  });

  it('modification de la branche: nom Git simple accepté, vide = aucune, le reste refusé', () => {
    const b = t.hub.tasks;
    const x = b.create('maj', { title: 'Branche' });
    assert.equal(b.update(x.id, { branch: 'feat/maj-2-branche' }).branch, 'feat/maj-2-branche');
    assert.equal(b.update(x.id, { branch: ' hub/abc_1.2 ' }).branch, 'hub/abc_1.2', 'espaces autour retirés');
    for (const bad of ['-x', '--upload-pack=x', '../x', '/x', 'a b', 'é', 'x;id', '$(id)', 'a\nb', 'a'.repeat(130)]) {
      assert.throws(() => b.update(x.id, { branch: bad }), /branche invalide/, JSON.stringify(bad));
    }
    assert.equal(b.get(x.id).branch, 'hub/abc_1.2');
    assert.equal(b.update(x.id, { branch: '' }).branch, null);
    assert.equal(b.update(x.id, { branch: 'x' }).branch, 'x');
    assert.equal(b.update(x.id, { branch: null }).branch, null);
  });

  it('modification de la branche: les noms que Git refuse sont refusés aussi', () => {
    const b = t.hub.tasks;
    const x = b.create('maj', { title: 'Git' });
    for (const bad of ['feat/', 'feat/../x', 'a..b', 'a//b', 'x.lock']) assert.throws(() => b.update(x.id, { branch: bad }), /branche invalide/, bad);
  });

  it('changer de statut à la main efface le blocage; garder le même statut le garde', () => {
    const b = t.hub.tasks;
    const x = b.create('maj', { title: 'Bloquée' });
    t.hub.db.run('UPDATE tasks SET blocked=? WHERE id=?', 'workflow annulé', x.id);
    assert.equal(b.update(x.id, { priority: 'low', status: 'todo' }).blocked, 'workflow annulé');
    assert.equal(b.update(x.id, { status: 'doing' }).blocked, null);
  });

  it('suppression: la carte et ses sous-tâches disparaissent; carte inconnue → 404', () => {
    const b = t.hub.tasks;
    const p = b.create('suppr', { title: 'Parent' });
    const k1 = b.create('suppr', { title: 'Enfant 1' }, { parentId: p.id }); const k2 = b.create('suppr', { title: 'Enfant 2' }, { parentId: p.id });
    const other = b.create('suppr', { title: 'Voisine' });
    assert.deepEqual(b.get(p.id).children, { total: 2, done: 0 });
    b.update(k1.id, { status: 'done' }); assert.deepEqual(b.get(p.id).children, { total: 2, done: 1 });
    b.remove(p.id);
    assert.deepEqual(b.list('suppr').map(x => x.id), [other.id]);
    for (const id of [p.id, k1.id, k2.id]) assert.throws(() => b.get(id), is404);
    assert.throws(() => b.remove(p.id), is404);
  });

  it('une sous-tâche d\'équipe suit son workflow: ni suppression ni lancement à part', async () => {
    const b = t.hub.tasks;
    const p = b.create('suppr', { title: 'Parent équipe' });
    const k = b.create('suppr', { title: 'Morceau' }, { parentId: p.id, teamRef: 'p_x:devs:1:a' });
    assert.throws(() => b.remove(k.id), /sous-tâche d'une équipe/);
    await assert.rejects(() => b.launch(k.id, 'demo/feature-standard.yml'), /lance la tâche parente/);
    assert.equal(b.get(k.id).teamRef, 'p_x:devs:1:a');
    b.remove(p.id); assert.throws(() => b.get(k.id), is404, 'partie avec sa tâche parente');
  });

  it('résumé pour les Brains et lien branche → tâche', () => {
    const b = t.hub.tasks;
    const o = b.create('resume', { title: 'Ouverte' }); b.create('resume', { title: 'Finie', status: 'done' });
    b.create('resume', { title: 'Sous-tâche' }, { parentId: o.id });
    b.update(o.id, { branch: 'feat/resu-1' });
    const s = b.summary('resume');
    assert.deepEqual(s.open.map(r => r.title), ['Ouverte'], 'sans les sous-tâches'); assert.deepEqual(s.done.map(r => r.title), ['Finie']);
    assert.equal(s.key(s.open[0]!), 'RESU-1');
    assert.deepEqual(b.byBranch('resume').get('feat/resu-1'), { id: o.id, key: 'RESU-1', title: 'Ouverte', status: 'todo' });
  });

  it('une clé n\'est jamais réutilisée après une suppression', () => {
    const b = t.hub.tasks;
    b.create('cles', { title: 'Un' }); const deux = b.create('cles', { title: 'Deux' });
    assert.equal(deux.key, 'CLES-2'); b.remove(deux.id);
    assert.equal(b.create('cles', { title: 'Trois' }).key, 'CLES-3');
  });
});

describe('tâche confiée à un workflow: elle suit ses agents', () => {
  let t: TestHub;
  before(() => {
    t = makeHub({ nodes: NODES });
    writePipeline(t.sb.brains, 'demo/t.yml', flow());
    writePipeline(t.sb.brains, 'demo/bloque.yml', flow({ name: 't-bloque', build: 'STUB exitonce bk 1\\nSTUB write a.txt A\\nSTUB commit a', test: 'STUB verdict bq pass' }));
    writePipeline(t.sb.brains, 'demo/long.yml', solo('t-long', 'STUB sleep 5\\nSTUB say fini'));
    writePipeline(t.sb.brains, 'demo/casse.yml', solo('t-casse', 'STUB exit 1'));
    writePipeline(t.sb.brains, 'demo/vite.yml', solo('t-vite', 'STUB say ok'));
    writePipeline(t.sb.brains, 'demo/question.yml', solo('t-question', 'STUB ask Couleur du bouton ?|bleu|vert'));
  });
  after(async () => { await closeHub(t); });

  it('lancée: en cours → en test → à relire à la porte → terminée après ton accord', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Ajoute la page contact', description: 'Un formulaire nom + e-mail.', priority: 'high' });
    const track = trackStatuses(t);
    try {
      const r = await b.launch(task.id, 'demo/t.yml');
      const pr = prRow(t, r.pipelineRunId);
      assert.equal(r.id, task.id); assert.equal(r.branch, pr.branch); assert.match(pr.branch, /^hub\//);
      let x = b.get(task.id);
      assert.equal(x.status, 'doing'); assert.equal(x.pipelineRunId, r.pipelineRunId); assert.equal(x.branch, pr.branch); assert.equal(x.blocked, null);
      assert.equal(x.priority, 'high', 'la priorité reste');
      assert.equal(pr.task, `${task.key} — Ajoute la page contact\n\nUn formulaire nom + e-mail.`, 'la demande = clé, titre et description');
      assert.equal(cardsOf(t, r.pipelineRunId).length, 1, 'pas de seconde carte pour ce workflow');
      await assert.rejects(() => b.launch(task.id, 'demo/t.yml'), /travaille déjà/);
      assert.throws(() => b.remove(task.id), /annule-le/, 'workflow en cours: suppression refusée');
      // l'agent build reçoit la demande et voit les tâches ouvertes du projet
      const prompt = JSON.parse(stepRuns(t, r.pipelineRunId, 'build')[0]!.task).prompt as string;
      assert.ok(prompt.includes(`${task.key} — Ajoute la page contact`)); assert.ok(prompt.includes('Un formulaire nom + e-mail.'));
      assert.match(prompt, /## Contexte du projet[\s\S]*DEMO-\d+ « Ajoute la page contact »/);
      // la porte s'ouvre: à relire, et la carte dit quelle relecture attend
      const gate = await openGate(t, r.pipelineRunId);
      x = await waitTask(t, task.id, y => y.status === 'review' && y.live?.pipelineState === 'waiting', 'à relire');
      assert.equal(x.live?.gateId, gate.id); assert.equal(x.live?.step, 'review');
      assert.throws(() => b.remove(task.id), /annule-le/, 'relecture en attente: suppression refusée');
      await t.hub.engine.decideGate(gate.id, 'ok', '');
      x = await waitTask(t, task.id, y => y.status === 'done', 'terminée');
      assert.equal(prRow(t, r.pipelineRunId).state, 'done'); assert.ok(x.doneAt); assert.equal(x.blocked, null);
      assert.deepEqual(track.of(task.id), ['doing', 'test', 'review', 'done']);
      assert.equal(b.isActive(task.id), false);
      b.remove(task.id); assert.throws(() => b.get(task.id), is404, 'workflow terminé: suppression permise');
    } finally { track.stop(); }
  });

  it('workflow bloqué: la carte le dit sans changer de colonne; relancé, elle repart; annulé, elle le dit', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Corrige le pied de page' });
    const { pipelineRunId: prId } = await b.launch(task.id, 'demo/bloque.yml');
    let x = await waitTask(t, task.id, y => !!y.blocked, 'bloquée');
    assert.match(x.blocked!, /run failed à l'étape build/); assert.equal(x.blocked, prRow(t, prId).stuck_reason);
    assert.equal(x.status, 'doing', 'bloquée, elle reste dans sa colonne');
    assert.equal(x.live?.stuck, prRow(t, prId).stuck_reason);
    await assert.rejects(() => b.launch(task.id, 'demo/t.yml'), /travaille déjà/, 'un workflow bloqué peut repartir: pas de second lancement');
    t.hub.engine.retryStep(prId, 'build');
    x = await waitTask(t, task.id, y => !y.blocked && y.status === 'review', 'débloquée puis à relire');
    await t.hub.engine.cancel(prId);
    x = await waitTask(t, task.id, y => y.blocked === 'workflow annulé', 'annulée');
    assert.equal(x.status, 'review', 'annulée, elle reste où elle était');
    b.remove(task.id); assert.throws(() => b.get(task.id), is404, 'workflow annulé: suppression permise');
  });

  it('un agent pose une question: la carte reste « en cours » et dit qu\'il attend ta réponse', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Choisis la couleur' });
    await b.launch(task.id, 'demo/question.yml');
    let x = await waitTask(t, task.id, y => y.live?.runState === 'waiting_human' && y.live?.pipelineState === 'waiting', 'agent en attente');
    assert.equal(x.status, 'doing', 'une question n\'est pas une relecture'); assert.equal(x.live?.waitingFor, 'question'); assert.equal(x.live?.step, 'build');
    assert.equal(x.live?.gateId, null);
    t.hub.runs.answer(x.live!.runId!, 'bleu');
    x = await waitTask(t, task.id, y => y.status === 'done', 'terminée après la réponse');
    assert.equal(x.blocked, null);
  });

  it('deux lancements simultanés de la même tâche: un seul workflow (double clic sur « Lancer »)', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Double clic' });
    const res = await Promise.allSettled([b.launch(task.id, 'demo/vite.yml'), b.launch(task.id, 'demo/vite.yml')]);
    const started = t.hub.engine.list().filter(p => p.task.startsWith(`${task.key} — `));
    for (const p of started) await waitPipe(t, p.id, 'done');
    await sleep(200);
    assert.equal(res.filter(r => r.status === 'fulfilled').length, 1, 'un seul lancement accepté');
    assert.equal(started.length, 1, 'un seul workflow démarré');
    assert.equal(t.hub.db.all('SELECT id FROM tasks WHERE project=? AND title=?', 'demo', 'Double clic').length, 1, 'pas de carte en double');
  });

  it('branche créée pour la tâche: le workflow travaille dedans; relancée, une branche neuve (l\'ancienne reste ouverte)', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Sur ma branche' });
    b.update(task.id, { branch: 'feat/ma-branche' });
    const first = await b.launch(task.id, 'demo/vite.yml');
    assert.equal(first.branch, 'feat/ma-branche', 'la branche de la tâche n\'est pas remplacée');
    assert.equal(prRow(t, first.pipelineRunId).branch, 'feat/ma-branche');
    await waitFor(() => !!stepRuns(t, first.pipelineRunId, 'build')[0], 20_000, 'agent lancé');
    assert.equal(JSON.parse(stepRuns(t, first.pipelineRunId, 'build')[0]!.task).branch, 'feat/ma-branche', 'l\'agent travaille dans cette branche');
    assert.equal(b.get(task.id).branch, 'feat/ma-branche');
    await waitFor(() => !['running', 'waiting', 'stuck'].includes(prRow(t, first.pipelineRunId).state), 30_000, 'workflow fini');
    await idle(t, first.pipelineRunId);
    // son dossier de travail garde la branche ouverte sur le serveur: git refuserait de l'ouvrir une 2e fois
    const again = await b.launch(task.id, 'demo/vite.yml');
    assert.match(again.branch ?? '', /^hub\//);
    await idle(t, again.pipelineRunId);
  });

  it('suppression refusée tant que le workflow travaille; annulé, la tâche se relance', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Longue tâche' });
    const first = await b.launch(task.id, 'demo/long.yml');
    await waitFor(() => stepRuns(t, first.pipelineRunId, 'build')[0]?.state === 'running', 20_000, 'agent au travail');
    assert.equal(b.isActive(task.id), true);
    assert.throws(() => b.remove(task.id), /annule-le/);
    await t.hub.engine.cancel(first.pipelineRunId);
    await waitTask(t, task.id, y => y.blocked === 'workflow annulé', 'annulée');
    await idle(t, first.pipelineRunId);
    assert.equal(b.isActive(task.id), false);
    const again = await b.launch(task.id, 'demo/long.yml');
    assert.notEqual(again.pipelineRunId, first.pipelineRunId);
    const x = b.get(task.id);
    assert.equal(x.pipelineRunId, again.pipelineRunId); assert.equal(x.blocked, null); assert.equal(x.status, 'doing');
    await t.hub.engine.cancel(again.pipelineRunId); await idle(t, again.pipelineRunId);
    b.remove(task.id);
    assert.deepEqual([...cardsOf(t, first.pipelineRunId), ...cardsOf(t, again.pipelineRunId)], [], 'aucune carte fantôme');
  });

  it('un workflow lancé ailleurs (graphe, CLI, VS Code) a aussi sa carte, titrée par la 1re ligne de la demande', async () => {
    const track = trackStatuses(t);
    try {
      const prId = await t.hub.engine.start(solo('t-auto'), '\n  Corrige le menu du site  \nLe logo doit être à gauche.', { repo: 'demo' });
      const card = await waitFor(() => cardsOf(t, prId)[0], 20_000, 'carte créée');
      let x = t.hub.tasks.get(card.id);
      assert.equal(x.title, 'Corrige le menu du site'); assert.equal(x.description, 'Corrige le menu du site  \nLe logo doit être à gauche.');
      assert.equal(x.pipelineRunId, prId); assert.equal(x.pipeline, 't-auto'); assert.equal(x.branch, prRow(t, prId).branch);
      assert.equal(x.parentId, null); assert.match(x.key, /^DEMO-\d+$/);
      assert.equal(track.of(card.id)[0], 'doing', 'la carte naît « en cours »');
      x = await waitTask(t, card.id, y => y.status === 'done', 'terminée avec son workflow');
      assert.equal(cardsOf(t, prId).length, 1, 'une seule carte par workflow');
      // une demande qui porte déjà une clé (« DEMO-7 — … ») ne garde que son titre
      const pr2 = await t.hub.engine.start(solo('t-auto'), 'DEMO-7 — Refais le pied de page', { repo: 'demo' });
      const c2 = await waitFor(() => cardsOf(t, pr2)[0], 20_000, 'carte créée');
      assert.equal(t.hub.tasks.get(c2.id).title, 'Refais le pied de page');
      await waitPipe(t, pr2, 'done');
    } finally { track.stop(); }
  });

  it('supprimée pendant que son workflow est bloqué, la carte ne renaît pas à l\'annulation', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Tâche abandonnée' });
    const { pipelineRunId: prId } = await b.launch(task.id, 'demo/casse.yml');
    await waitTask(t, task.id, y => !!y.blocked, 'bloquée');
    try { b.remove(task.id); }
    catch (e) { assert.match((e as Error).message, /workflow/); return; }     // autre correction possible: suppression refusée tant qu'il peut repartir
    await t.hub.engine.cancel(prId);
    await sleep(300);
    assert.deepEqual(cardsOf(t, prId), [], 'aucune carte ne renaît pour ce workflow');
  });

  it('lancée depuis le tableau, la carte garde l\'identifiant Brains du workflow', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Lien vers le workflow' });
    const r = await b.launch(task.id, 'demo/vite.yml');
    try {
      assert.equal(b.get(task.id).pipeline, 'demo/vite.yml');
    } finally { await waitPipe(t, r.pipelineRunId, 'done'); }
  });
});

describe('tâche confiée à une équipe: une sous-tâche par morceau du manager', () => {
  let t: TestHub; let parentId = ''; let prId = ''; let branch = '';
  const TEAM_NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'dev2', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }];
  before(() => {
    t = makeHub({ nodes: TEAM_NODES });
    writePipeline(t.sb.brains, 'demo/equipe.yml', team([
      { id: 'a', title: 'Fichier A', details: 'STUB sleep 2\nSTUB write a.txt A\nSTUB commit a' },
      { id: 'b', title: 'Fichier B', details: 'STUB sleep 1\nSTUB write b.txt B\nSTUB commit b' },
    ]));
    writePipeline(t.sb.brains, 'demo/equipe-echec.yml', team([
      { id: 'a', title: 'Fichier A', details: 'STUB write a.txt A\nSTUB commit a' },
      { id: 'b', title: 'Fichier B', details: 'STUB write b.txt B\nSTUB commit b\nSTUB exitonce eq-b 1' },
    ], 't-equipe-echec'));
  });
  after(async () => { await closeHub(t); });

  it('chaque morceau devient une sous-tâche avec son dev, sa branche et sa référence; toutes finissent terminées', async () => {
    const b = t.hub.tasks; const track = trackStatuses(t);
    try {
      const parent = b.create('demo', { title: 'Deux fichiers', description: 'Ajoute a.txt et b.txt.' });
      parentId = parent.id;
      ({ pipelineRunId: prId } = await b.launch(parent.id, 'demo/equipe.yml'));
      branch = prRow(t, prId).branch;
      const subsOf = () => b.list('demo').filter(x => x.parentId === parent.id);
      // pendant le travail: le dev 1 sur la sous-tâche « a »
      const a = await waitFor(() => subsOf().find(x => x.teamRef?.endsWith(':a') && x.status === 'doing'), 30_000, 'sous-tâche a en cours');
      assert.equal(a.assignee, 'Dev 1'); assert.equal(a.live?.agent, 'Dev 1'); assert.equal(a.live?.step, 'devs');
      assert.ok(['pending', 'starting', 'running'].includes(String(a.live?.runState)), String(a.live?.runState));
      assert.equal(b.get(parent.id).status, 'doing');
      await waitPipe(t, prId, 'done');
      const p = await waitTask(t, parent.id, y => y.status === 'done', 'tâche parente terminée');
      const subs = subsOf().sort((x, y) => x.title.localeCompare(y.title));
      assert.deepEqual(subs.map(s => [s.title, s.status, s.assignee, s.branch, s.teamRef]), [
        ['Fichier A', 'done', 'Dev 1', `${branch}-a`, `${prId}:devs:1:a`],
        ['Fichier B', 'done', 'Dev 2', `${branch}-b`, `${prId}:devs:1:b`],
      ]);
      for (const s of subs) {
        assert.equal(s.project, 'demo'); assert.equal(s.pipelineRunId, null); assert.equal(s.blocked, null); assert.ok(s.doneAt);
        assert.match(s.key, /^DEMO-\d+$/); assert.notEqual(s.key, p.key);
        assert.deepEqual(track.of(s.id), ['todo', 'doing', 'done'], s.title);
      }
      assert.match(subs[0]!.description, /STUB write a\.txt A/, 'le détail du manager devient la description');
      assert.deepEqual(p.children, { total: 2, done: 2 });
      assert.deepEqual(track.of(parent.id), ['todo', 'doing', 'test', 'done']);
      // le résumé pour les Brains ne compte que les tâches parentes
      assert.deepEqual(b.summary('demo').open.map(r => r.id), [], 'tout est fini');
    } finally { track.stop(); }
  });

  it('une sous-tâche finie n\'a plus d\'agent « en direct »', () => {
    const subs = t.hub.tasks.list('demo').filter(x => x.parentId === parentId);
    assert.equal(subs.length, 2);
    for (const s of subs) assert.ok(!s.live || !s.live.runId, `${s.title}: ${JSON.stringify(s.live)}`);
    const p = t.hub.tasks.get(parentId); assert.ok(!p.live?.runId, 'comme sa tâche parente');
  });

  it('les sous-tâches suivent leur workflow; supprimer la tâche parente les emporte', async () => {
    const b = t.hub.tasks;
    const subs = b.list('demo').filter(x => x.parentId === parentId);
    assert.equal(subs.length, 2);
    assert.throws(() => b.remove(subs[0]!.id), /sous-tâche d'une équipe/);
    await assert.rejects(() => b.launch(subs[0]!.id, 'demo/equipe.yml'), /lance la tâche parente/);
    b.remove(parentId);
    assert.deepEqual(b.list('demo').filter(x => x.id === parentId || x.parentId === parentId), []);
    assert.equal(t.hub.db.get<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE team_ref LIKE ? AND deleted_at IS NULL', `${prId}:%`)!.c, 0);
  });

  it('un dev échoue: sa sous-tâche est bloquée, les autres finissent; relancée, tout se termine', async () => {
    const b = t.hub.tasks;
    const parent = b.create('demo', { title: 'Avec un échec' });
    const { pipelineRunId: pr } = await b.launch(parent.id, 'demo/equipe-echec.yml');
    const subsOf = () => b.list('demo').filter(x => x.parentId === parent.id);
    const failed = await waitFor(() => subsOf().find(x => x.teamRef?.endsWith(':b') && x.blocked), 30_000, 'sous-tâche b bloquée');
    assert.equal(failed.status, 'todo', 'en échec, elle revient « à faire »'); assert.equal(failed.assignee, 'Dev 2');
    await waitFor(() => subsOf().find(x => x.teamRef?.endsWith(':a') && x.status === 'done'), 30_000, 'a terminée malgré tout');
    const p = await waitTask(t, parent.id, y => !!y.blocked, 'tâche parente bloquée');
    assert.match(p.blocked!, /tâche b \(« Fichier B »\) : run failed/); assert.equal(p.status, 'doing');
    // un dev d'une équipe se discute: le bouton d'envoi ne promet pas que le workflow reprend (« Relancer » le fait)
    assert.doesNotMatch(String(b.sendTarget(parent.id).label), /le workflow reprend/);
    t.hub.engine.retryStep(pr, 'devs');
    await waitTask(t, parent.id, y => y.status === 'done' && !y.blocked, 'terminée après la relance');
    assert.deepEqual(subsOf().map(x => [x.teamRef?.split(':').pop(), x.status, x.blocked]).sort(), [['a', 'done', null], ['b', 'done', null]]);
  });
});

describe('API /api/tasks', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ nodes: NODES });
    writePipeline(t.sb.brains, 'demo/t.yml', flow({ name: 't-api', test: 'STUB verdict api pass' }));
    server = createServerFor(t.hub);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await closeHub(t); });
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  it('POST crée (201), GET liste le projet, GET /:id détaille avec les sous-tâches; l\'invalide → 400, l\'inconnu → 404', async () => {
    const r = await call('POST', '/api/tasks', { project: 'demo', title: 'Page contact', description: 'Formulaire', priority: 'medium' });
    assert.equal(r.status, 201); assert.equal(r.body.key, 'DEMO-1'); assert.equal(r.body.status, 'todo'); assert.equal(r.body.priority, 'medium');
    const r2 = await call('POST', '/api/tasks', { project: 'demo', title: 'Menu', status: 'doing' });
    assert.equal(r2.status, 201); assert.equal(r2.body.status, 'doing');
    const kid = await call('POST', '/api/tasks', { project: 'mon-site', title: 'Ailleurs' }); assert.equal(kid.body.key, 'MS-1');
    const l = await call('GET', '/api/tasks?project=demo');
    assert.equal(l.status, 200); assert.equal(l.body.project, 'demo');
    assert.deepEqual(l.body.items.map((x: any) => x.title).sort(), ['Menu', 'Page contact']);
    const one = await call('GET', `/api/tasks/${r.body.id}`);
    assert.equal(one.status, 200); assert.equal(one.body.title, 'Page contact'); assert.equal(one.body.description, 'Formulaire'); assert.deepEqual(one.body.subtasks, []);
    assert.equal((await call('GET', '/api/tasks/t_inconnue')).status, 404);
    assert.equal((await call('GET', '/api/tasks')).status, 400, 'projet requis');
    assert.equal((await call('GET', '/api/tasks?project=..%2Fetc')).status, 400);
    const empty = await call('POST', '/api/tasks', { project: 'demo', title: '  ' });
    assert.equal(empty.status, 400); assert.match(empty.body.error, /titre requis/);
    assert.equal((await call('POST', '/api/tasks', { title: 'Sans projet' })).status, 400);
    const raw = await fetch(base + '/api/tasks', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ project: 'demo', title: 'x' }) });
    assert.equal(raw.status, 415);
    assert.equal((await call('GET', '/api/tasks?project=demo')).body.items.length, 2, 'rien de créé par les requêtes refusées');
  });

  it('PATCH modifie (200), refuse l\'invalide (400), carte inconnue → 404; DELETE supprime', async () => {
    const id = (await call('POST', '/api/tasks', { project: 'demo', title: 'À modifier' })).body.id;
    const p = await call('PATCH', `/api/tasks/${id}`, { status: 'review', priority: 'urgent', title: 'Modifiée', branch: 'feat/demo-3' });
    assert.equal(p.status, 200); assert.equal(p.body.status, 'review'); assert.equal(p.body.priority, 'urgent'); assert.equal(p.body.title, 'Modifiée'); assert.equal(p.body.branch, 'feat/demo-3');
    for (const bad of [{ status: 'fini' }, { priority: 'P0' }, { branch: '../x' }, { title: '' }, { position: 'haut' }]) {
      const r = await call('PATCH', `/api/tasks/${id}`, bad); assert.equal(r.status, 400, JSON.stringify(bad)); assert.ok(r.body.error);
    }
    assert.equal((await call('GET', `/api/tasks/${id}`)).body.status, 'review', 'les refus ne changent rien');
    assert.equal((await call('PATCH', '/api/tasks/t_inconnue', { status: 'done' })).status, 404);
    const d = await call('DELETE', `/api/tasks/${id}`); assert.equal(d.status, 200); assert.deepEqual(d.body, { ok: true, branches: [] });
    assert.equal((await call('GET', `/api/tasks/${id}`)).status, 404);
    assert.equal((await call('DELETE', `/api/tasks/${id}`)).status, 404);
  });

  it('POST /:id/launch: workflow inconnu ou absent → 400; le workflow par défaut du projet; la relecture décidée par l\'API la termine', async () => {
    const { id, key } = (await call('POST', '/api/tasks', { project: 'demo', title: 'Lancée par l\'API' })).body;
    const unknown = await call('POST', `/api/tasks/${id}/launch`, { pipeline: 'demo/nope.yml' });
    assert.equal(unknown.status, 400); assert.match(unknown.body.error, /introuvable/);
    assert.equal((await call('POST', `/api/tasks/${id}/launch`, { pipeline: '../../etc/x.yml' })).status, 400);
    const none = await call('POST', `/api/tasks/${id}/launch`, {});
    assert.equal(none.status, 400); assert.match(none.body.error, /choisis un workflow/);
    assert.equal((await call('POST', '/api/tasks/t_inconnue/launch', { pipeline: 'demo/t.yml' })).status, 404);
    let x = (await call('GET', `/api/tasks/${id}`)).body;
    assert.equal(x.status, 'todo'); assert.equal(x.pipelineRunId, null, 'un lancement refusé ne touche pas la carte');
    // workflow par défaut choisi dans les réglages du projet
    const set = await fetch(`${base}/api/projects/demo/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow: 'demo/t.yml' }) });
    assert.equal(set.status, 200, await set.clone().text());
    const ok = await call('POST', `/api/tasks/${id}/launch`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.id, id); assert.match(ok.body.pipelineRunId, /^p_/); assert.match(ok.body.branch, /^hub\//);
    assert.equal(prRow(t, ok.body.pipelineRunId).pipeline, 't-api');
    assert.equal(prRow(t, ok.body.pipelineRunId).task, `${key} — Lancée par l'API`, 'sans description: clé et titre seuls');
    x = (await call('GET', `/api/tasks/${id}`)).body;
    assert.equal(x.status, 'doing'); assert.equal(x.pipelineRunId, ok.body.pipelineRunId); assert.equal(x.branch, ok.body.branch);
    assert.equal((await call('POST', `/api/tasks/${id}/launch`, {})).status, 400, 'déjà en cours');
    assert.equal((await call('DELETE', `/api/tasks/${id}`)).status, 400, 'workflow en cours: suppression refusée');
    const gateId = await waitFor(async () => { const y = (await call('GET', `/api/tasks/${id}`)).body; return y.status === 'review' && y.live?.gateId as string; }, 40_000, 'à relire');
    assert.equal((await call('POST', `/api/gates/${gateId}`, { decision: 'ok', comment: 'Parfait' })).status, 200);
    x = await waitFor(async () => { const y = (await call('GET', `/api/tasks/${id}`)).body; return y.status === 'done' && y; }, 40_000, 'terminée');
    assert.equal(x.blocked, null); assert.ok(x.doneAt);
  });

  it('POST ignore ou refuse les champs internes: la carte créée reste supprimable', async () => {
    const r = await call('POST', '/api/tasks', { project: 'demo', title: 'Fausse sous-tâche', teamRef: 'p_x:devs:1:a', parentId: 't_fantome', branch: '--force' });
    if (r.status !== 201) { assert.equal(r.status, 400); return; }
    assert.equal(r.body.teamRef, null); assert.equal(r.body.parentId, null); assert.equal(r.body.branch, null);
    assert.equal((await call('DELETE', `/api/tasks/${r.body.id}`)).status, 200);
  });
});

// ───────────── discussion d'une tâche: commentaires, images, pièces jointes, historique, envoi à l'agent ─────────────
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const png = (n: number | string) => Buffer.concat([PNG, Buffer.from(`#${n}#${Math.random()}`)]);
const said = (t: TestHub, runId: string) => events(t.hub, runId).filter(e => e.kind === 'text').map(e => e.text).join('\n');
type Act = ReturnType<TestHub['hub']['tasks']['activity']>;

describe('discussion d\'une tâche: commentaires, images, pièces jointes, historique', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ nodes: NODES });
    writePipeline(t.sb.brains, 'demo/vite.yml', solo('t-vite', 'STUB say ok'));
    writePipeline(t.sb.brains, 'demo/q.yml', solo('t-q', 'STUB ask Couleur du bouton ?|bleu|vert'));
    writePipeline(t.sb.brains, 'demo/long.yml', solo('t-long', 'STUB sleep 4\\nSTUB say long fini'));
    writePipeline(t.sb.brains, 'demo/casse.yml', solo('t-casse', 'STUB say essai\\nSTUB exit 1'));
    // l'agent finit sans écrire son verdict: le workflow s'arrête après un passage terminé (sa session peut reprendre)
    writePipeline(t.sb.brains, 'demo/sans-verdict.yml', `
name: t-sans-verdict
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, verdict: .hub/verdict.json, prompt: "STUB say fait" }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
`);
    server = createServerFor(t.hub);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await closeHub(t); });
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const img = (n: number | string = Math.random()) => t.hub.uploads.save(png(n), `capture-${n}.png`);
  const comments = (a: Act) => a.items.filter(i => i.kind === 'comment') as any[];
  const evts = (a: Act) => a.items.filter(i => i.kind === 'event') as any[];

  it('commentaires: du texte, des images seules, jamais vides; supprimés; comptés; chaque changement part en direct', async () => {
    const task = t.hub.tasks.create('demo', { title: 'Discutée' });
    let changes = 0; const on = (d: { id: string }) => { if (d.id === task.id) changes++; }; t.hub.tasks.on('change', on);
    try {
      const a = await call('POST', `/api/tasks/${task.id}/comments`, { text: '  Premier avis  ' });
      assert.equal(a.status, 200, JSON.stringify(a.body));
      assert.equal(a.body.comment.kind, 'comment'); assert.match(a.body.comment.id, /^c_[0-9a-f]{12}$/); assert.equal(a.body.comment.text, 'Premier avis');
      assert.deepEqual(a.body.comment.images, []); assert.equal(a.body.comment.sent, null); assert.equal(a.body.sent, null); assert.equal(a.body.why, null);
      const u = img(1);
      const b = await call('POST', `/api/tasks/${task.id}/comments`, { text: '', images: [u.id] });
      assert.equal(b.status, 200); assert.equal(b.body.comment.text, '');
      assert.deepEqual(b.body.comment.images, [{ id: u.id, url: `/api/uploads/${u.id}`, name: 'capture-1.png' }]);
      for (const [body, re] of [[{ text: '   ' }, /commentaire vide/], [{}, /commentaire vide/], [{ text: 'x'.repeat(10_001) }, /10000 caractères au plus/],
        [{ text: 'x', images: ['u_000000000000'] }, /image inconnue/], [{ text: 'x', images: [1, 2, 3, 4, 5, 6, 7].map(n => `u_00000000000${n}`) }, /6 images au plus/]] as const) {
        const r = await call('POST', `/api/tasks/${task.id}/comments`, body);
        assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80)); assert.match(r.body.error, re);
      }
      assert.equal((await call('POST', '/api/tasks/t_inconnue/comments', { text: 'x' })).status, 404);
      let x = (await call('GET', `/api/tasks/${task.id}`)).body; assert.equal(x.commentCount, 2);
      assert.equal(t.hub.tasks.list('demo').find(y => y.id === task.id)!.commentCount, 2, 'aussi dans la liste du tableau');
      const act = (await call('GET', `/api/tasks/${task.id}/activity`)).body as Act;
      assert.deepEqual(comments(act).map(c => c.text), ['Premier avis', '']);
      assert.deepEqual(act.send, { mode: null, runId: null, label: null, why: 'aucun agent ne travaille sur cette tâche : lance-la avec un workflow, tes commentaires partiront avec' });
      assert.equal(act.review, null);
      // « envoyer » sans agent: gardé, pas envoyé, avec la raison
      const s = await call('POST', `/api/tasks/${task.id}/comments`, { text: 'Pour l\'agent', send: true });
      assert.equal(s.status, 200); assert.equal(s.body.sent, null); assert.match(s.body.why, /lance-la avec un workflow/);
      // suppression: l'image que seul ce commentaire citait part tout de suite
      assert.equal((await call('DELETE', `/api/tasks/${task.id}/comments/${b.body.comment.id}`)).status, 200);
      assert.equal((await call('DELETE', `/api/tasks/${task.id}/comments/${b.body.comment.id}`)).status, 404);
      assert.equal((await call('DELETE', `/api/tasks/${task.id}/comments/c_inconnu`)).status, 404);
      assert.equal(t.hub.uploads.get(u.id), undefined); assert.equal((await fetch(`${base}/api/uploads/${u.id}`)).status, 404);
      x = (await call('GET', `/api/tasks/${task.id}`)).body; assert.equal(x.commentCount, 2);
      assert.ok(changes >= 4, `événements « change » (${changes})`);
    } finally { t.hub.tasks.off('change', on); }
  });

  it('pièces jointes: ajoutées (20 au plus), la première en couverture, retirées; le ménage les garde', async () => {
    const task = t.hub.tasks.create('demo', { title: 'Avec captures' });
    const [a, b] = [img('a'), img('b')];
    const r = await call('POST', `/api/tasks/${task.id}/attachments`, { images: [a.id, b.id] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.attachments.map((x: any) => [x.id, x.url, x.name, x.type, x.size]), [[a.id, `/api/uploads/${a.id}`, 'capture-a.png', 'image/png', a.size], [b.id, `/api/uploads/${b.id}`, 'capture-b.png', 'image/png', b.size]]);
    assert.ok(r.body.attachments.every((x: any) => typeof x.addedAt === 'number'));
    assert.equal(r.body.cover, `/api/uploads/${a.id}`);
    const card = t.hub.tasks.list('demo').find(y => y.id === task.id)!;
    assert.equal(card.cover, `/api/uploads/${a.id}`); assert.equal(card.attachments.length, 2);
    assert.equal((await call('POST', `/api/tasks/${task.id}/attachments`, { images: [a.id] })).body.attachments.length, 2, 'déjà jointe: rien de plus');
    for (let k = 0; k < 3; k++) assert.equal((await call('POST', `/api/tasks/${task.id}/attachments`, { images: Array.from({ length: 6 }, (_, i) => img(`${k}-${i}`).id) })).status, 200);
    const full = await call('POST', `/api/tasks/${task.id}/attachments`, { images: [img('trop').id] });
    assert.equal(full.status, 400); assert.match(full.body.error, /20 pièces jointes au plus/);
    assert.equal((await call('POST', `/api/tasks/${task.id}/attachments`, { images: [] })).status, 400);
    assert.equal((await call('POST', `/api/tasks/${task.id}/attachments`, { images: ['u_000000000000'] })).status, 400);
    // au ménage (24 h plus tard), les pièces jointes restent
    t.hub.db.run('UPDATE uploads SET created_at=?', Date.now() - UPLOAD_KEEP_MS - 1000);
    t.hub.uploads.sweep();
    assert.equal((await call('GET', `/api/tasks/${task.id}`)).body.attachments.length, 20);
    const d = await call('DELETE', `/api/tasks/${task.id}/attachments/${a.id}`);
    assert.equal(d.status, 200); assert.equal(d.body.attachments.length, 19); assert.equal(d.body.cover, `/api/uploads/${b.id}`);
    assert.equal(t.hub.uploads.get(a.id), undefined, 'plus rien ne la cite: partie');
    assert.equal((await call('DELETE', `/api/tasks/${task.id}/attachments/${a.id}`)).status, 404);
  });

  it('historique des statuts (toi, hub, workflow) et du workflow: lancé, réponse de l\'agent, terminé', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Suivie' });
    assert.equal((await call('PATCH', `/api/tasks/${task.id}`, { status: 'doing' })).status, 200);
    b.update(task.id, { status: 'todo' });
    b.update(task.id, { priority: 'high' });
    const { pipelineRunId } = await b.launch(task.id, 'demo/vite.yml');
    await waitTask(t, task.id, y => y.status === 'done', 'terminée');
    const act = b.activity(task.id);
    const st = evts(act).filter(e => e.event === 'status').map(e => [e.text, e.by]);
    assert.deepEqual(st, [['Statut : À faire → En cours', 'toi'], ['Statut : En cours → À faire', 'toi'], ['Statut : À faire → En cours', 'hub'], ['Statut : En cours → Terminé', 'workflow']]);
    assert.ok(evts(act).some(e => e.event === 'launched' && e.text === 'Workflow « t-vite » lancé'));
    assert.ok(evts(act).some(e => e.event === 'done' && e.text === 'Workflow terminé'));
    const ag = act.items.filter(i => i.kind === 'agent') as any[];
    assert.equal(ag.length, 1); assert.equal(ag[0].role, 'build'); assert.equal(ag[0].stepId, 'build'); assert.equal(ag[0].teamKey, null);
    assert.equal(ag[0].runId, t.hub.db.get<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id=?`, pipelineRunId)!.id); assert.match(ag[0].text, /^terminé \(sess-/);
    assert.deepEqual(act.items.map(i => i.ts), [...act.items.map(i => i.ts)].sort((x, y) => x - y), 'du plus ancien au plus récent');
    assert.equal(act.send.mode, 'chat', 'workflow fini: on reprend la dernière session');
  });

  it('« Envoyer à l\'agent »: répondre à sa question (avec une image), puis reprendre sa session; un agent qui travaille est interrompu', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Bouton' });
    const { pipelineRunId: prId } = await b.launch(task.id, 'demo/q.yml');
    const q = await waitFor(() => t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND state='waiting_human'`, prId), 20_000, 'question');
    let act = b.activity(task.id);
    assert.deepEqual(act.send, { mode: 'answer', runId: q.id, label: 'Répondre au dev', why: null });
    const asked = (act.items.filter(i => i.kind === 'agent') as any[]).at(-1);
    assert.match(asked.text, /Question : Couleur du bouton \?\n- bleu\n- vert/);
    const u = img('q');
    const r = await b.comment(task.id, { text: 'bleu, comme la capture', images: [u.id], send: true });
    assert.equal(r.why, null); assert.equal(r.sent?.mode, 'answer'); assert.equal(r.sent?.label, 'Répondre au dev');
    const child = await settle(t.hub, r.sent!.runId); assert.equal(child.state, 'done');
    assert.equal(child.parent_run_id, q.id);
    assert.match(said(t, child.id), /reçu: Réponse de l'utilisateur à ta question « Couleur du bouton \? »: bleu, comme la capture/);
    assert.match(said(t, child.id), new RegExp(`images reçues : 1-${u.id.slice(2)}\\.png`));
    assert.deepEqual(comments(b.activity(task.id)).at(-1).sent, r.sent, 'le commentaire garde où il est allé');
    await waitTask(t, task.id, y => y.status === 'done', 'terminée');
    // plus personne ne travaille: la dernière session de l'agent reprend (discussion)
    act = b.activity(task.id);
    assert.deepEqual(act.send, { mode: 'chat', runId: child.id, label: 'Envoyer au dev', why: null });
    const c = await b.comment(task.id, { text: 'Et le pied de page ?', send: true });
    assert.equal(c.sent?.mode, 'chat');
    const chat = await settle(t.hub, c.sent!.runId); assert.equal(chat.purpose, 'chat'); assert.equal(chat.state, 'done');
    assert.match(said(t, chat.id), /reçu: Et le pied de page \?/);
    assert.ok((b.activity(task.id).items as any[]).some(i => i.kind === 'agent' && i.runId === chat.id && i.chat === true), 'sa réponse entre dans l\'activité');
    // un agent qui travaille: le message l'interrompt, il reprend avec
    const long = b.create('demo', { title: 'Longue' });
    const { pipelineRunId: p2 } = await b.launch(long.id, 'demo/long.yml');
    const run = await waitFor(() => t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND state='running'`, p2), 20_000, 'agent au travail');
    assert.deepEqual(b.sendTarget(long.id), { mode: 'message', runId: run.id, label: 'Envoyer au dev', why: null });
    const m = await b.comment(long.id, { text: 'Plus vite', send: true });
    assert.equal(m.sent?.mode, 'message', JSON.stringify(m));
    const kid = await settle(t.hub, m.sent!.runId);
    assert.match(String((JSON.parse(kid.task) as TaskSpec).prompt), /^Message de l'utilisateur \(tu avais été interrompu\):\nPlus vite/);
  });

  it('au lancement: les 10 derniers commentaires et 10 images (les plus récentes) partent avec la tâche', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Avec contexte', description: 'La page d\'accueil.' });
    const att: string[] = [];
    for (let i = 1; i <= 9; i++) { const u = img(`att${i}`); att.push(u.id); b.addAttachments(task.id, [u.id]); await sleep(3); }
    const ci: Record<number, string> = {};
    for (let i = 1; i <= 12; i++) {
      const u = i === 3 || i === 12 ? img(`c${i}`) : undefined; if (u) ci[i] = u.id;
      await b.comment(task.id, { text: `Commentaire ${i}`, ...(u ? { images: [u.id] } : {}) }); await sleep(3);
    }
    const { pipelineRunId } = await b.launch(task.id, 'demo/vite.yml');
    const pr = prRow(t, pipelineRunId);
    assert.ok(pr.task.startsWith(`${task.key} — Avec contexte\n\nLa page d'accueil.\n\n## Commentaires sur la tâche\n- Commentaire 3 (1 image jointe)\n- Commentaire 4\n`), pr.task);
    assert.ok(pr.task.endsWith('- Commentaire 11\n- Commentaire 12 (1 image jointe)'));
    assert.ok(!pr.task.includes('Commentaire 2\n') && !pr.task.includes('Commentaire 1\n'), 'les 10 derniers seulement');
    const first = await waitFor(() => t.hub.db.get<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=?', pipelineRunId, 'build'), 10_000, 'premier agent');
    const ids = (JSON.parse(first.task) as TaskSpec).attachments!.map(a => a.id);
    assert.deepEqual(ids, [ci[12]!, ci[3]!, ...att.slice(1).reverse()], 'les plus récentes d\'abord, 10 au plus');
    const done = await settle(t.hub, first.id); assert.equal(done.state, 'done');
    const names = (JSON.parse(first.task) as TaskSpec).attachments!.map(a => a.name);
    assert.match(said(t, first.id), new RegExp(`images reçues : ${[...names].sort().map(n => n.replace('.', '\\.')).join(', ')}`));
  });

  it('au lancement, une demande trop longue garde tes commentaires les plus récents: description coupée, les plus anciens laissés de côté (et dit)', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Longue', description: 'D'.repeat(12_000) });
    const com = (k: number) => `COMMENTAIRE-${k}-DEBUT ${'x'.repeat(2100)}`;
    const [u2, u9] = [img('long2'), img('long9')];
    for (let k = 1; k <= 10; k++) await b.comment(task.id, { text: com(k), ...(k === 2 ? { images: [u2.id] } : k === 9 ? { images: [u9.id] } : {}) });
    const { pipelineRunId } = await b.launch(task.id, 'demo/vite.yml');
    const sent = prRow(t, pipelineRunId).task;
    assert.ok(sent.length <= 20_000, `la demande tient dans ce que garde le moteur (${sent.length})`);
    assert.deepEqual(Array.from({ length: 10 }, (_, i) => i + 1).filter(k => sent.includes(`COMMENTAIRE-${k}-DEBUT`)), [5, 6, 7, 8, 9, 10], 'les plus récents, jamais coupés en fin de demande');
    assert.ok(sent.endsWith(`- ${com(10).slice(0, 2000)}`), 'le dernier commentaire entier (2000 caractères), à la fin');
    assert.ok(sent.startsWith(`${task.key} — Longue\n\n${'D'.repeat(6000)}`), 'la description garde son début');
    assert.match(sent, /D\n\[…\] \(description coupée : demande trop longue avec les commentaires\)\n\n## Commentaires sur la tâche\n\(4 commentaires plus anciens laissés de côté : demande trop longue\)\n- COMMENTAIRE-5-DEBUT /);
    const first = await waitFor(() => t.hub.db.get<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=?', pipelineRunId), 10_000, 'premier agent');
    const spec = JSON.parse(first.task) as TaskSpec;
    assert.ok(spec.prompt!.includes(com(10).slice(0, 2000)), 'le plus récent arrive à l\'agent');
    assert.deepEqual(spec.attachments!.map(a => a.id), [u9.id], 'les images des commentaires repris seulement');
    assert.equal((await settle(t.hub, first.id)).state, 'done');
  });

  it('workflow arrêté: « (le workflow reprend) » seulement quand ton message le fait vraiment repartir', async () => {
    const b = t.hub.tasks;
    // run en échec: ton message reprend sa session (discussion), le workflow reste arrêté (« Relancer » le fait repartir)
    const k = b.create('demo', { title: 'Cassée' });
    const { pipelineRunId: p1 } = await b.launch(k.id, 'demo/casse.yml');
    await waitTask(t, k.id, y => !!y.blocked, 'bloquée');
    assert.match(prRow(t, p1).stuck_reason!, /^run failed à l'étape build/);
    const failed = stepRuns(t, p1, 'build')[0]!;
    assert.deepEqual(b.sendTarget(k.id), { mode: 'chat', runId: failed.id, label: 'Envoyer au dev', why: null });
    const c = await b.comment(k.id, { text: 'Regarde le journal et réessaie', send: true });
    assert.deepEqual([c.sent?.mode, c.sent?.label], ['chat', 'Envoyer au dev']);
    const chat = await settle(t.hub, c.sent!.runId); assert.equal(chat.purpose, 'chat');
    await t.hub.engine.idle();
    assert.equal(prRow(t, p1).state, 'stuck', 'toujours arrêté, comme le bouton le disait');
    // passage terminé mais verdict absent: ton message reprend l'étape, puis le workflow repart (et se termine)
    const v = b.create('demo', { title: 'Sans verdict' });
    const { pipelineRunId: p2 } = await b.launch(v.id, 'demo/sans-verdict.yml');
    await waitTask(t, v.id, y => !!y.blocked, 'bloquée');
    assert.match(prRow(t, p2).stuck_reason!, /^verdict absent/);
    assert.equal(b.sendTarget(v.id).label, 'Envoyer au dev (le workflow reprend)');
    const m = await b.comment(v.id, { text: 'STUB verdict sv1 pass', send: true });
    assert.equal(m.why, null); assert.equal(m.sent?.label, 'Envoyer au dev (le workflow reprend)');
    assert.equal(t.hub.runs.get(m.sent!.runId)!.purpose, null, 'une reprise de l\'étape, pas une discussion');
    await waitPipe(t, p2, 'done');
  });

  it('workflow bloqué: noté une fois dans l\'historique, même si tu déplaces la carte entre-temps; de nouveau à un nouvel arrêt', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Bloquée deux fois' });
    const { pipelineRunId: prId } = await b.launch(task.id, 'demo/casse.yml');
    await waitTask(t, task.id, y => !!y.blocked, 'bloquée');
    const reason = prRow(t, prId).stuck_reason!;
    const stuck = () => evts(b.activity(task.id)).filter(e => e.event === 'stuck').map(e => [e.text, e.by]);
    assert.deepEqual(stuck(), [[`Workflow bloqué : ${reason}`, 'workflow']]);
    b.sync(prId); b.sync(prId);
    b.update(task.id, { status: 'todo' }, 'toi');                       // tu ranges la carte: « bloqué » s'efface…
    assert.equal(b.get(task.id).blocked, null);
    b.sync(prId);                                                       // …et revient au prochain événement du workflow
    assert.equal(b.get(task.id).blocked, reason);
    assert.equal(stuck().length, 1, 'le workflow ne s\'est jamais remis en route: pas de 2e « Workflow bloqué »');
    // relancé, il s'arrête de nouveau: c'est un nouvel arrêt, noté
    t.hub.engine.retryStep(prId, 'build');
    await waitFor(() => stepRuns(t, prId, 'build').length === 2 && prRow(t, prId).state === 'stuck' && stuck().length === 2, 30_000, 'second arrêt noté');
    assert.deepEqual(stuck().map(x => x[1]), ['workflow', 'workflow']);
  });

  it('tâche supprimée: un ancien lancement qui bouge (discussion depuis sa console) ne lui rattache plus rien', async () => {
    const b = t.hub.tasks;
    const k = b.create('demo', { title: 'Relancée puis supprimée' });
    const l1 = await b.launch(k.id, 'demo/vite.yml'); await waitPipe(t, l1.pipelineRunId, 'done');
    const l2 = await b.launch(k.id, 'demo/vite.yml'); await waitPipe(t, l2.pipelineRunId, 'done');
    b.remove(k.id);
    const links = () => t.hub.db.all<{ pipeline_run_id: string }>('SELECT pipeline_run_id FROM task_runs WHERE task_id=?', k.id).map(x => x.pipeline_run_id);
    assert.deepEqual(links(), []);
    const chat = await t.hub.runs.message(stepRuns(t, l1.pipelineRunId, 'build')[0]!.id, 'une question sur ton ancien travail');
    assert.equal((await settle(t.hub, chat.id)).state, 'done');
    b.sync(l1.pipelineRunId);
    assert.deepEqual(links(), [], 'aucun lien ne revient');
    assert.equal(cardsOf(t, l1.pipelineRunId).length, 0, 'ni carte « auto » pour l\'ancien lancement');
    assert.equal(t.hub.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks WHERE title=? AND deleted_at IS NULL', 'Relancée puis supprimée')!.n, 0);
  });

  it('tâche renommée entre deux lancements: son ancien lancement qui bouge ne crée jamais de carte « auto », supprimée ou non', async () => {
    const b = t.hub.tasks;
    const live = (title: string) => t.hub.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks WHERE title=? AND deleted_at IS NULL', title)!.n;
    for (const del of [true, false]) {
      const k = b.create('demo', { title: `Ancien titre ${del}` });
      const l1 = await b.launch(k.id, 'demo/vite.yml'); await waitPipe(t, l1.pipelineRunId, 'done');
      b.update(k.id, { title: `Nouveau titre ${del}` });                 // l'en-tête du 1er lancement garde l'ancien titre
      const l2 = await b.launch(k.id, 'demo/vite.yml'); await waitPipe(t, l2.pipelineRunId, 'done');
      if (del) b.remove(k.id);
      else t.hub.db.run('DELETE FROM task_runs WHERE pipeline_run_id=?', l1.pipelineRunId);   // lancé avant le suivi des lancements
      const chat = await t.hub.runs.message(stepRuns(t, l1.pipelineRunId, 'build')[0]!.id, 'une question sur ton ancien travail');
      assert.equal((await settle(t.hub, chat.id)).state, 'done');
      b.sync(l1.pipelineRunId);
      assert.equal(cardsOf(t, l1.pipelineRunId).length, 0, `ni carte « auto » pour l'ancien lancement (supprimée : ${del})`);
      assert.equal(live(`Ancien titre ${del}`), 0, `la carte ne revient pas sous son ancien titre (supprimée : ${del})`);
      const links = t.hub.db.all<{ task_id: string }>('SELECT task_id FROM task_runs WHERE pipeline_run_id=?', l1.pipelineRunId).map(x => x.task_id);
      assert.deepEqual(links, del ? [] : [k.id], del ? 'rien ne se rattache à une carte supprimée' : 'l\'ancien lancement retrouve sa carte renommée');
      if (!del) assert.equal(b.get(k.id).pipelineRunId, l2.pipelineRunId, 'la carte suit toujours son dernier lancement');
    }
  });

  it('pull request ouverte depuis la tâche ou depuis l\'onglet Git: « À relire », changé par le hub dans l\'historique', async () => {
    const b = t.hub.tasks; const real = t.hub.git.pr;
    t.hub.git.pr = (async () => ({ url: 'https://example.test/pull/1' })) as unknown as typeof real;   // pas de GitHub ici
    try {
      const a = b.create('demo', { title: 'PR depuis la tâche' }); b.update(a.id, { branch: 'feat/pr-tache' });
      assert.equal((await call('POST', `/api/tasks/${a.id}/pr`, {})).status, 200);
      const g = b.create('demo', { title: 'PR depuis Git' }); b.update(g.id, { branch: 'feat/pr-git' });
      assert.equal((await call('POST', '/api/git/demo/pr', { branch: 'feat/pr-git' })).status, 200);
      for (const x of [a, g]) assert.deepEqual(evts(b.activity(x.id)).filter(e => e.event === 'status').map(e => [e.text, e.by]), [['Statut : À faire → À relire', 'hub']], x.title);
    } finally { t.hub.git.pr = real; }
  });

  it('suppression d\'une tâche: commentaires, historique, pièces jointes, images que plus rien ne cite et liens de lancement partent', async () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'À effacer' });
    b.addFile(task.id, { name: 'capture', data: png('f') });                  // capture de l'observateur (task_files + pièce jointe)
    const fileUpload = t.hub.db.get<{ upload_id: string }>('SELECT upload_id FROM task_files WHERE task_id=?', task.id)!.upload_id;
    const { pipelineRunId } = await b.launch(task.id, 'demo/vite.yml');       // la capture part avec le premier agent
    await waitTask(t, task.id, y => y.status === 'done', 'terminée');
    // après le lancement: un commentaire avec image, deux pièces jointes dont une aussi citée par un run
    const [u1, u2, u3] = [img('d1'), img('d2'), img('d3')];
    await b.comment(task.id, { text: 'avec image', images: [u1.id] });
    b.addAttachments(task.id, [u2.id, u3.id]);
    t.hub.uploads.link([u2.id], 'run', 'r_ailleurs00');
    const p1 = t.hub.uploads.file(u1.id)!.path; const p3 = t.hub.uploads.file(u3.id)!.path;
    const count = (sql: string) => t.hub.db.get<{ n: number }>(sql, task.id)!.n;
    for (const tb of ['task_comments', 'task_events', 'task_attachments', 'task_files', 'task_runs']) assert.ok(count(`SELECT COUNT(*) AS n FROM ${tb} WHERE task_id=?`) > 0, tb);
    b.remove(task.id);
    for (const tb of ['task_comments', 'task_events', 'task_attachments', 'task_files', 'task_runs']) assert.equal(count(`SELECT COUNT(*) AS n FROM ${tb} WHERE task_id=?`), 0, tb);
    assert.equal(t.hub.uploads.get(u1.id), undefined); assert.equal(t.hub.uploads.get(u3.id), undefined, 'plus rien ne les cite: parties');
    assert.ok(!existsSync(p1) && !existsSync(p3), 'disque compris');
    assert.ok(t.hub.uploads.file(u2.id), 'citée par un run: gardée');
    const first = t.hub.db.get<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=?', pipelineRunId)!;
    assert.deepEqual((JSON.parse(first.task) as TaskSpec).attachments!.map(a => a.id), [fileUpload]);
    assert.ok(t.hub.uploads.file(fileUpload), 'donnée à un agent: sa console la montre encore');
    assert.ok(!existsSync(join(t.sb.data, 'task-files', task.id)), 'dossier des captures effacé');
    assert.equal(cardsOf(t, pipelineRunId).length, 0); assert.throws(() => b.get(task.id), is404);
  });

  it('tâche de l\'observateur: sa capture devient une pièce jointe (couverture); les captures d\'avant aussi, une seule fois', () => {
    const b = t.hub.tasks;
    const task = b.create('demo', { title: 'Erreur vue en relecture' });
    b.addFile(task.id, { name: 'capture-DEMO', data: PNG });
    const x = b.get(task.id);
    assert.equal(x.attachments.length, 1); assert.equal(x.cover, x.attachments[0]!.url); assert.equal(x.attachments[0]!.type, 'image/png');
    assert.equal(b.files(task.id).length, 1, 'la capture reste servie comme avant');
    assert.equal(b.files(task.id)[0]!.attached, true, 'reprise en pièce jointe: l\'interface ne la montre pas une deuxième fois');
    // la même capture (mêmes octets) pour une autre tâche: une seule image partagée, et pas de copie « à part » non plus
    const twin = b.create('demo', { title: 'Même écran' });
    b.addFile(twin.id, { name: 'capture-TWIN', data: PNG });
    assert.equal(b.get(twin.id).attachments.length, 1); assert.equal(b.files(twin.id)[0]!.attached, true);
    // retirée par toi: elle ne revient pas en « capture de l'observateur »
    b.removeAttachment(twin.id, b.get(twin.id).attachments[0]!.id);
    assert.equal(b.get(twin.id).attachments.length, 0); assert.equal(b.files(twin.id)[0]!.attached, true);
    // une capture jointe avant cette version (task_files sans pièce jointe): reprise au démarrage, une seule fois
    const old = b.create('demo', { title: 'Ancienne' });
    const dir = join(t.sb.data, 'task-files', old.id); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'f_0123456789ab.png'), png('old'));
    t.hub.db.run('INSERT INTO task_files(id, task_id, name, mime, path, created_at) VALUES(?,?,?,?,?,?)', 'f_0123456789ab', old.id, 'capture.png', 'image/png', join(dir, 'f_0123456789ab.png'), 1);
    b.importFiles(); b.importFiles();
    assert.equal(b.get(old.id).attachments.length, 1); assert.ok(b.get(old.id).cover);
  });
});

describe('correction demandée depuis la relecture: la tâche repart « En cours » tout de suite', () => {
  let t: TestHub;
  const TEAM_NODES = [{ id: 'dev', caps: ['build'], max_parallel: 3 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }];
  before(() => {
    t = makeHub({ nodes: TEAM_NODES });
    // équipe comme celle de la démo d'avant: AUCUNE flèche ne sort de la relecture
    writePipeline(t.sb.brains, 'demo/equipe-relue.yml', `
name: t-equipe-relue
repo: demo
steps:
  - { id: task, type: input }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    prompt: |
      ${tasksLine([{ id: 'a', title: 'Fichier A', details: 'STUB write a.txt A\nSTUB commit a' }])}
      STUB say Découpage prêt.
  - { id: devs, type: team, role: build, node_cap: build, agents: 1, tools: [Edit] }
  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, prompt: "STUB require a.txt\\nSTUB verdict rl pass" }
  - { id: review, type: gate, preview: false }
edges:
  - { id: e_start, from: task, to: manager, label: "Découpe la demande.", handoff: { task: true } }
  - { id: e_devs, from: manager, to: devs, label: "Fais ta tâche." }
  - { id: e_test, from: devs, to: test, when: pass, label: "Teste." }
  - { id: e_review, from: test, to: review, when: pass }
`);
  });
  after(async () => { await closeHub(t); });

  it('relecture finale sans flèche « fix »: le manager reprend avec le commentaire et l\'image, la carte est « En cours » sans attendre', async () => {
    const b = t.hub.tasks; const track = trackStatuses(t);
    try {
      const task = b.create('demo', { title: 'Espace client' });
      const { pipelineRunId: prId } = await b.launch(task.id, 'demo/equipe-relue.yml');
      const gate = await openGate(t, prId);
      await waitTask(t, task.id, y => y.status === 'review', 'à relire');
      let act = b.activity(task.id);
      assert.deepEqual(act.review, { gateId: gate.id, fixTarget: { stepId: 'manager', label: 'le manager' }, fixWhy: null, direct: { stepId: 'devs', label: 'un dev', skips: ['le testeur'] } });
      const u = t.hub.uploads.save(png('fix'), 'bug.png');
      await t.hub.engine.decideGate(gate.id, 'fix', 'Ajoute un pied de page', [u.id]);
      assert.equal(b.get(task.id).status, 'doing', 'tout de suite « En cours »');
      assert.equal(prRow(t, prId).state, 'running');
      const mgr = stepRuns(t, prId, 'manager');
      assert.equal(mgr.length, 2, 'le manager repart');
      const again = mgr[1]!; const spec = JSON.parse(again.task) as TaskSpec;
      assert.match(spec.prompt!, /^Correction demandée à la relecture : Ajoute un pied de page/);
      assert.deepEqual(spec.attachments!.map(a => a.id), [u.id]);
      assert.equal(spec.resume, mgr[0]!.session_id, 'même session que son premier passage');
      assert.equal((await settle(t.hub, again.id)).state, 'done');
      assert.match(said(t, again.id), new RegExp(`images reçues : 1-${u.id.slice(2)}\\.png`));
      act = b.activity(task.id);
      const fix = (act.items as any[]).find(i => i.event === 'fix');
      assert.equal(fix.text, 'Correction demandée : Ajoute un pied de page'); assert.deepEqual(fix.images.map((x: any) => x.id), [u.id]);
      assert.ok((act.items as any[]).some(i => i.event === 'review'), 'relecture demandée');
      // l'équipe refait sa manche, la relecture se rouvre, puis la tâche se termine
      const g2 = await waitFor(() => { const x = t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId); return x && x.id !== gate.id && x; }, 40_000, 'seconde relecture');
      await waitTask(t, task.id, y => y.status === 'review', 'de nouveau à relire');
      await t.hub.engine.decideGate(g2.id, 'ok', '');
      await waitTask(t, task.id, y => y.status === 'done', 'terminée');
      const seq = track.of(task.id); const i = seq.indexOf('review');
      assert.equal(seq[i + 1], 'doing', `après la correction: ${seq.join(' → ')}`);
      assert.ok(!seq.slice(0, seq.lastIndexOf('review')).includes('done'), 'jamais « Terminé » avant la fin');
    } finally { track.stop(); }
  });

  it('relecture que personne ne peut corriger (aucun agent avant elle): l\'activité dit pourquoi (fixWhy), la tâche reste à relire', async () => {
    const b = t.hub.tasks;
    writePipeline(t.sb.brains, 'demo/relire-seul.yml', 'name: t-relire-seul\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: review, type: gate, preview: false }\nedges:\n  - { id: e_r, from: task, to: review }\n');
    const task = b.create('demo', { title: 'Relire seulement' });
    const { pipelineRunId: prId } = await b.launch(task.id, 'demo/relire-seul.yml');
    const gate = await openGate(t, prId);
    await waitTask(t, task.id, y => y.status === 'review', 'à relire');
    assert.deepEqual(b.activity(task.id).review, { gateId: gate.id, fixTarget: null, fixWhy: NO_FIX_WHY, direct: null });
    await assert.rejects(() => t.hub.engine.decideGate(gate.id, 'fix', 'à revoir'), { message: NO_FIX_WHY });
    assert.equal(b.get(task.id).status, 'review', 'refusée: rien ne bouge');
    await t.hub.engine.decideGate(gate.id, 'ok', '');
    await waitTask(t, task.id, y => y.status === 'done', 'terminée');
  });
});
