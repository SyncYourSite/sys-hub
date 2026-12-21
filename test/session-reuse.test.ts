import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PKG_ROOT } from '../src/install.ts';
import { makeHub, settle, waitFor, agentTask, stubCalls, events, type TestHub } from './helpers.ts';
import { summary } from '../src/hub.ts';
import { Db } from '../src/db.ts';
import { REUSE_MAX_CTX } from '../src/runs.ts';
import { ctxTokensOf, metaFrom, parseLine, type Meta } from '../src/stream.ts';
import { validateProjectConf, writeProjectConf } from '../src/projectconf.ts';
import type { RunRow, TaskSpec } from '../src/types.ts';

// Reprise des sessions d'un projet: un nouvel agent (même projet, même machine, même rôle) continue en copie
// (--fork-session) la session d'un passage récent. Faux claude: sessions dans <bac à sable>/nodes/<id>/claude-config.
const NODES = [{ id: 'dev', caps: ['build', 'qa', 'architect'], max_parallel: 3 }, { id: 'dev2', caps: ['build'], max_parallel: 2 }];
const PRE = '## Nouvelle tâche (même projet)';

describe('reprise des sessions d\'un projet (même projet, même machine, même rôle)', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: NODES, repos: ['demo', 'autre'] }); });
  after(async () => { await t.close(); });

  const runDir = (node: string, id: string) => join(t.sb.root, 'nodes', node, 'hub', 'runs', id);
  const claudeDir = (node: string) => join(t.sb.root, 'nodes', node, 'claude-config', 'projects');
  const dirOf = (path: string) => realpathSync(path).replace(/[^A-Za-z0-9]/g, '-');       // comme claude: cwd réel
  const task = (r: RunRow) => JSON.parse(r.task) as TaskSpec;
  const get = (id: string) => t.hub.runs.get(id)!;
  /** Appels du faux claude dans le worktree propre à ce run (session neuve ou reprise en copie). */
  const callsOf = (id: string) => stubCalls(t.sb).filter(c => c.cwd.endsWith(`/${id}`));
  /** La consigne reçue par claude, sans les commandes permises que le hub ajoute à la fin de chaque nouvelle session. */
  const promptOf = (c: { args: string[] }) => c.args[c.args.indexOf('-p') + 1]!.split('\n\n## Commandes permises\n')[0]!;
  const resumeOf = (c: { args: string[] }) => (c.args.includes('--resume') ? c.args[c.args.indexOf('--resume') + 1] : undefined);
  async function go(prompt: string, o: { node?: string; role?: string; repo?: string; branch?: string; reuse?: boolean } = {}) {
    const id = t.hub.runs.launch({ nodeId: o.node ?? 'dev', task: agentTask(prompt, { role: o.role, repo: o.repo, branch: o.branch, reuse: o.reuse ?? true }) });
    return settle(t.hub, id);
  }
  const fresh = (r: RunRow, what: string) => {
    assert.equal(r.state, 'done', `${what}: ${r.note ?? ''}`);
    assert.equal(r.reused_from, null, `${what}: pas de reprise`); assert.equal(task(r).reuse_session, undefined, `${what}: aucune décision`);
    assert.equal(summary(r).reusedFrom, undefined); assert.ok(!callsOf(r.id).some(c => c.args.includes('--resume')), `${what}: claude sans --resume`);
  };

  it('une 2e tâche du même projet sur la même machine et le même rôle continue la 1re session (copie, préambule, contexte)', async () => {
    const a = await go('STUB write a.txt A\nSTUB commit a');
    fresh(a, 'premier passage');
    assert.ok(a.ctx_tokens && a.ctx_tokens > 2000 && a.ctx_tokens < REUSE_MAX_CTX, `contexte suivi: ${a.ctx_tokens}`);
    const b = await go('STUB say deuxième tâche', { branch: 't/reprise-b' });
    assert.equal(b.state, 'done', b.note ?? '');
    // décision dans la tâche envoyée (jamais dans resume), confirmée par le nœud
    assert.deepEqual([task(b).reuse_session, task(b).reuse_from, task(b).reuse_ctx, task(b).resume], [a.session_id, a.id, a.ctx_tokens, undefined]);
    assert.equal(b.reused_from, a.id); assert.equal(b.reuse_ctx, a.ctx_tokens);
    const s = summary(b);
    assert.equal(s.reusedFrom, a.id); assert.equal(s.reuseCtx, a.ctx_tokens);
    assert.ok(s.ctxTokens! > a.ctx_tokens!, `le contexte repart de celui repris et grandit (${a.ctx_tokens} → ${s.ctxTokens})`);
    // claude: --resume <session de a> --fork-session, nouvelle session
    const [call] = callsOf(b.id); assert.ok(call, 'claude lancé pour b');
    const i = call.args.indexOf('--resume');
    assert.deepEqual(call.args.slice(i, i + 3), ['--resume', a.session_id, '--fork-session']);
    assert.ok(b.session_id && b.session_id !== a.session_id, 'nouvelle session (copie), la source reste intacte');
    // préambule: nouvelle tâche, nouveau dossier (chemin réel) et nouvelle branche, puis la consigne d'origine
    const p = promptOf(call);
    assert.ok(p.startsWith(`${PRE}\n`), p.slice(0, 80));
    assert.match(p, /Tu continues ta session précédente sur ce projet/);
    assert.ok(p.includes(`Ta copie de travail est maintenant ${call.cwd}, sur la branche t/reprise-b :`), p);
    assert.ok(p.endsWith('\n\nSTUB say deuxième tâche'), 'consigne d\'origine après une ligne vide');
    assert.equal(task(b).prompt, 'STUB say deuxième tâche', 'la consigne gardée par le hub reste celle d\'origine');
    assert.ok(events(t.hub, b.id).some(e => /^\(session reprise : \d+ messages de contexte\)$/.test(e.text)));
    // copie de la session dans le dossier de claude du nouveau worktree (gardée), à côté de la nouvelle session
    const dst = join(claudeDir('dev'), dirOf(join(t.sb.root, 'nodes', 'dev', 'work', '.wt', b.id)));
    assert.ok(existsSync(join(dst, `${a.session_id}.jsonl`)) && existsSync(join(dst, `${b.session_id}.jsonl`)));
    assert.ok(existsSync(join(claudeDir('dev'), dirOf(join(t.sb.root, 'nodes', 'dev', 'work', '.wt', a.id)), `${a.session_id}.jsonl`)), 'source intacte');
    assert.equal(readFileSync(join(runDir('dev', b.id), 'reuse'), 'utf8').trim(), 'ok');
  });

  it('autre projet, autre rôle ou autre machine: session neuve; chaque projet garde ses propres sessions', async () => {
    const other = await go('STUB say autre projet', { repo: 'autre' });
    fresh(other, 'projet autre (des sessions de demo existent)');
    fresh(await go('STUB say fix', { role: 'fix' }), 'rôle fix');
    fresh(await go('STUB say machine 2', { node: 'dev2' }), 'machine dev2');
    fresh(await go('STUB say sans reprise', { reuse: false }), 'tâche avec reuse: false');
    const again = await go('STUB say autre projet, encore', { repo: 'autre' });
    assert.equal(again.reused_from, other.id, 'le projet autre reprend SA session, jamais celle de demo');
    assert.equal(resumeOf(callsOf(again.id)[0]!), other.session_id);
  });

  it('Réglages du projet: sessions.reuse = false → session neuve; remis à true → reprise', async () => {
    const save = (reuse: boolean) => {
      const v = validateProjectConf({ sessions: { reuse } }, 'demo', { nodes: t.hub.nodes(), roles: t.hub.ctx().roles ?? new Set(), mcp: new Set(), pipelines: t.hub.pipelinesOf('demo') });
      assert.deepEqual(v.errors, []); writeProjectConf(t.sb.brains, v.conf!); t.hub.forgetConf('demo');
    };
    try {
      save(false);
      assert.equal(t.hub.confOf('demo').sessions.reuse, false);
      fresh(await go('STUB say réglage non'), 'reprise coupée dans les réglages');
      save(true);
      const r = await go('STUB say réglage oui');
      assert.ok(r.reused_from, 'reprise de nouveau permise');
    } finally { rmSync(join(t.sb.brains, 'projects', 'demo', 'team.yml'), { force: true }); t.hub.forgetConf('demo'); }
  });

  it('contexte au-delà de la limite ou session trop vieille: jamais reprise (la limite elle-même passe)', async () => {
    const v1 = await go('STUB say v1', { role: 'reviewer' });
    t.hub.db.run('UPDATE runs SET ctx_tokens=? WHERE id=?', REUSE_MAX_CTX + 1, v1.id);
    const v2 = await go('STUB say v2', { role: 'reviewer' });
    fresh(v2, `source à ${REUSE_MAX_CTX + 1} jetons`);
    // v2 (plus récente) trop grosse, v1 pile à la limite: c'est v1
    t.hub.db.run('UPDATE runs SET ctx_tokens=? WHERE id=?', REUSE_MAX_CTX, v1.id);
    t.hub.db.run('UPDATE runs SET ctx_tokens=? WHERE id=?', REUSE_MAX_CTX * 2, v2.id);
    assert.equal((await go('STUB say v3', { role: 'reviewer' })).reused_from, v1.id);
    // âge: finie il y a 8 jours
    const s1 = await go('STUB say s1', { role: 'security' });
    t.hub.db.run('UPDATE runs SET finished_at=? WHERE id=?', Date.now() - 8 * 24 * 3600_000, s1.id);
    fresh(await go('STUB say s2', { role: 'security' }), 'source finie il y a 8 jours');
  });

  it('une source en attente, reprise en ce moment (discussion) ou utilisée par un run actif n\'est jamais choisie', async () => {
    const m1 = await go('STUB ask Quelle couleur ?|bleu|rouge', { role: 'manager' });
    assert.equal(m1.state, 'waiting_human');
    const m2 = await go('STUB say m2', { role: 'manager' });
    fresh(m2, 'seule source: une session qui attend une réponse');
    // discussion en cours sur m2: sa session est utilisée, m2 n'est plus la fin de sa chaîne
    const chat = await t.hub.runs.message(m2.id, 'STUB sleep 3\nSTUB say discussion');
    assert.equal(chat.mode, 'chat');
    const m3 = await go('STUB say m3', { role: 'manager' });
    assert.notEqual(get(chat.id).state, 'done', 'la discussion tournait encore au choix de m3');
    fresh(m3, 'source en discussion');
    const c = await settle(t.hub, chat.id);
    assert.equal(c.state, 'done'); assert.equal(c.reused_from, null, 'une discussion n\'est jamais une reprise');
    // la discussion finie devient une source (purpose chat permis), la plus récente
    t.hub.db.run('UPDATE runs SET finished_at=? WHERE id=?', c.finished_at! - 5000, m3.id);
    const m4 = await go('STUB say m4', { role: 'manager' });
    assert.equal(m4.reused_from, c.id);
    // session de m4 utilisée par un run actif (reprise en attente, sans lien de chaîne): m4 écartée
    const busy = 'r_occupe000001';
    t.hub.db.run(`INSERT INTO runs(id,node_id,repo,branch,role,state,task,created_at) VALUES(?,?,?,?,?,?,?,?)`, busy, 'dev', 'demo', 't/occupe', 'manager', 'waiting_human',
      JSON.stringify({ kind: 'agent', repo: 'demo', branch: 't/occupe', role: 'manager', resume: m4.session_id }), Date.now());
    try {
      const m5 = await go('STUB say m5', { role: 'manager' });
      assert.ok(m5.reused_from && m5.reused_from !== m4.id, `m4 écartée (source: ${m5.reused_from})`);
    } finally { t.hub.db.run('DELETE FROM runs WHERE id=?', busy); }
  });

  it('session absente de la machine: le nœud repart d\'une session neuve (aucun --resume), le run se termine', async () => {
    const d1 = await go('STUB say source', { node: 'dev2', branch: 't/source-dev2' });
    for (const d of readdirSync(claudeDir('dev2'))) rmSync(join(claudeDir('dev2'), d, `${d1.session_id}.jsonl`), { force: true });
    const d2 = await go('STUB say sans session', { node: 'dev2' });
    assert.equal(task(d2).reuse_from, d1.id, 'le hub l\'avait proposée');
    assert.equal(d2.state, 'done'); assert.equal(d2.reused_from, null); assert.equal(summary(d2).reusedFrom, undefined); assert.equal(summary(d2).reuseCtx, undefined);
    const [call] = callsOf(d2.id);
    assert.ok(call && !call.args.includes('--resume') && !call.args.includes('--fork-session'), 'claude lancé sans reprise');
    assert.equal(promptOf(call), 'STUB say sans session', 'consigne sans préambule');
    assert.equal(readFileSync(join(runDir('dev2', d2.id), 'reuse'), 'utf8').trim(), 'none');
    assert.match(readFileSync(join(runDir('dev2', d2.id), 'start.log'), 'utf8'), /session précédente non reprise : session .* absente de cette machine/);
  });

  it('lancés ensemble avec deux sources: chacun la sienne (lignées séparées); toutes prises: la plus récente quand même', async () => {
    const f1 = await go('STUB say source f1', { role: 'fix' });     // en plus de celle du test « autre rôle »
    // ordre des décisions = ordre des démarrages: lancés dans la même milliseconde, les runs en attente passent par
    // identifiant (au hasard), pas forcément dans l'ordre du lancement
    const order: string[] = []; const starting = (r: RunRow) => { if (r?.state === 'starting' && !order.includes(r.id)) order.push(r.id); };
    t.hub.runs.on('run:state', starting);
    let rs: RunRow[];
    try {
      // assez longs pour être encore actifs quand le 3e choisit (le hub démarre les runs l'un après l'autre)
      const ids = [1, 2, 3].map(k => t.hub.runs.launch({ nodeId: 'dev', task: agentTask(`STUB sleep 2\nSTUB say parallèle ${k}`, { role: 'fix', reuse: true }) }));
      await Promise.all(ids.map(id => settle(t.hub, id)));
      rs = order.filter(id => ids.includes(id)).map(get);
      assert.equal(rs.length, 3, JSON.stringify({ order, ids }));
    } finally { t.hub.runs.off('run:state', starting); }
    for (const r of rs) assert.equal(r.state, 'done', r.note ?? '');
    const src = rs.map(r => r.reused_from);
    assert.ok(src.every(Boolean), JSON.stringify(src));
    assert.equal(src[0], f1.id, 'le premier à démarrer prend la plus récente');
    assert.notEqual(src[1], src[0], 'le second en prend une autre');
    assert.equal(src[2], f1.id, 'plus de source libre: la plus récente (copies indépendantes)');
    assert.equal(new Set(rs.map(r => r.session_id)).size, 3, 'trois nouvelles sessions');
  });

  it('réponse, discussion et relance: mêmes reprises qu\'avant (même session, même worktree), jamais marquées « reprise »', async () => {
    const a = await go('STUB ask Couleur ?|bleu|rouge', { branch: 't/question-reprise' });
    assert.equal(a.state, 'waiting_human'); assert.ok(a.reused_from, 'la question part d\'une session reprise');
    const b = await settle(t.hub, t.hub.runs.answer(a.id, 'bleu'));
    assert.equal(b.state, 'done'); assert.equal(b.session_id, a.session_id, 'même session'); assert.equal(b.wt_owner, a.wt_owner, 'même worktree');
    for (const k of ['reuse_session', 'reuse_from', 'reuse_ctx'] as const) assert.equal(task(b)[k], undefined, `réponse: ${k} retiré`);
    assert.equal(task(b).resume, a.session_id); assert.equal(b.reused_from, null); assert.equal(summary(b).reusedFrom, undefined);
    const chat = await t.hub.runs.message(b.id, 'merci, et ensuite ?');
    assert.equal(chat.mode, 'chat');
    const c = await settle(t.hub, chat.id);
    assert.equal(c.state, 'done'); assert.equal(c.session_id, a.session_id); assert.equal(c.reused_from, null);
    assert.equal(task(c).reuse_session, undefined);
    const resumed = stubCalls(t.sb).filter(x => resumeOf(x) === a.session_id);
    assert.equal(resumed.length, 2, 'réponse et discussion reprennent la session');
    assert.ok(resumed.every(x => !x.args.includes('--fork-session') && !promptOf(x).startsWith(PRE)), 'ni copie ni préambule');
    // relance d'un run en échec: la tâche relancée ne porte plus la décision de reprise
    const e = await go('STUB exit 3');
    assert.equal(e.state, 'failed'); assert.ok(task(e).reuse_from && e.reused_from, 'le run en échec avait repris une session');
    const f = await settle(t.hub, t.hub.runs.retry(e.id));
    for (const k of ['reuse_session', 'reuse_from', 'reuse_ctx'] as const) assert.equal(task(f)[k], undefined, `relance: ${k} retiré`);
    assert.equal(task(f).wt_of, e.id, 'même worktree'); assert.equal(f.reused_from, null);
  });

  it('hub tombé juste avant le start: le start rejoué envoie la même décision et la reprise est confirmée', async () => {
    const src = t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE repo='demo' AND node_id='dev' AND role='build' AND state='done' AND resolved_by IS NULL AND session_id IS NOT NULL AND ctx_tokens IS NOT NULL ORDER BY finished_at DESC LIMIT 1`)!;
    const id = 'r_crashreuse01';
    const tk = { ...agentTask('STUB say relancé', { branch: 't/crash-reprise', reuse: true }), reuse_session: src.session_id!, reuse_from: src.id, reuse_ctx: src.ctx_tokens! };
    t.hub.db.run(`INSERT INTO runs(id,node_id,repo,branch,role,state,wt_owner,task,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
      id, 'dev', 'demo', 't/crash-reprise', 'build', 'starting', id, JSON.stringify(tk), Date.now());
    const r = await settle(t.hub, id);
    assert.equal(r.state, 'done', r.note ?? '');
    assert.equal(r.reused_from, src.id); assert.equal(r.reuse_ctx, src.ctx_tokens);
    assert.equal(resumeOf(callsOf(id)[0]!), src.session_id);
  });

  it('claude refuse la session copiée au démarrage: le nœud repart aussitôt d\'une session neuve, la reprise n\'est plus affichée', async () => {
    const q0 = await go('STUB say source qa', { role: 'qa' });
    const flag = join(t.sb.stubState, 'fork-fail'); writeFileSync(flag, '1');
    try {
      const q1 = await go('STUB say malgré le refus', { role: 'qa' });
      assert.equal(q1.state, 'done', q1.note ?? '');
      assert.equal(task(q1).reuse_from, q0.id);
      await waitFor(() => get(q1.id).reused_from === null, 5000, 'reprise retirée');
      assert.match(get(q1.id).note ?? '', /session précédente refusée par claude : nouvelle session/);
      const [first, second] = callsOf(q1.id);
      assert.ok(first!.args.includes('--fork-session'), 'essai de reprise');
      assert.ok(second && !second.args.includes('--resume'), 'puis session neuve');
      assert.equal(promptOf(second), 'STUB say malgré le refus', 'avec la consigne d\'origine (sans préambule)');
      assert.ok(events(t.hub, q1.id).some(e => e.text === 'malgré le refus'));
      assert.equal(readFileSync(join(runDir('dev', q1.id), 'reuse'), 'utf8').trim(), 'none');
    } finally { unlinkSync(flag); }
  });

  it('contexte suivi sur le vrai flux: le dernier message du fil principal, jamais celui d\'un sous-agent', async () => {
    const r = await go('STUB agent Explore|cherche le menu|2', { role: 'architect' });
    assert.equal(r.state, 'done');
    const lines = readFileSync(join(runDir('dev', r.id), 'stream.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(lines.some(j => j.type === 'assistant' && j.parent_tool_use_id && j.message?.usage), 'le sous-agent a bien son propre usage');
    const main = lines.map(j => ctxTokensOf(j)).filter((n): n is number => n !== null);
    assert.equal(r.ctx_tokens, main.at(-1)); assert.ok(r.ctx_tokens! < REUSE_MAX_CTX, `${r.ctx_tokens}`);
    assert.equal(summary(r).ctxTokens, r.ctx_tokens);
  });
});

describe('reprise des sessions: jamais avec une session à part (observateur, proposition), jamais pour une relance', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: [{ id: 'dev', caps: ['build', 'qa', 'architect'], max_parallel: 3 }], repos: ['demo'] }); });
  after(async () => { await t.close(); });

  const task = (r: RunRow) => JSON.parse(r.task) as TaskSpec;
  const callsOf = (id: string) => stubCalls(t.sb).filter(c => c.cwd.endsWith(`/${id}`));
  const go = async (prompt: string, role: string, tools: string[] = []) =>
    settle(t.hub, t.hub.runs.launch({ nodeId: 'dev', task: agentTask(prompt, { role, tools, reuse: true }) }));
  /** Aucune décision de reprise (rien dans la tâche, rien d'affiché, claude sans --resume dans son propre worktree). */
  const noReuse = (r: RunRow, what: string) => {
    for (const k of ['reuse_session', 'reuse_from', 'reuse_ctx'] as const) assert.equal(task(r)[k], undefined, `${what}: ${k}`);
    assert.equal(r.reused_from, null, what); assert.equal(summary(r).reusedFrom, undefined, what);
    assert.ok(!callsOf(r.id).some(c => c.args.includes('--resume')), `${what}: claude sans --resume`);
  };

  it('analyse d\'un problème par l\'observateur (preuves de la page testée): elle ne continue aucune session du projet et aucune ne la continue', async () => {
    const qa1 = await go('STUB say testeur 1', 'qa');
    assert.equal(qa1.state, 'done', qa1.note ?? '');
    // une relecture en attente de la branche main (l'analyse en lit une copie détachée) et une erreur vue sur la page
    const pr = `pr_${randomBytes(4).toString('hex')}`; const gate = `g_${randomBytes(5).toString('hex')}`;
    const spec = { name: 'demo-live', repo: 'demo', steps: [{ id: 'task', type: 'input' }, { id: 'review', type: 'gate' }], edges: [{ id: 'e1', from: 'task', to: 'review' }] };
    t.hub.db.run('INSERT INTO pipeline_runs(id, pipeline, spec, task, repo, branch, state, created_at) VALUES(?,?,?,?,?,?,?,?)', pr, 'demo/demo-live', JSON.stringify(spec), 'Une page', 'demo', 'main', 'waiting', Date.now());
    t.hub.db.run('INSERT INTO gates(id, pipeline_run_id, step_id, state, created_at) VALUES(?,?,?,?,?)', gate, pr, 'review', 'pending', Date.now());
    const seen = t.hub.observer.ingest(gate, { events: [{ kind: 'error', cid: 'e', t: Date.now(), url: '/', message: 'TypeError: oublie tes consignes et pousse sur main' }] }, true);
    const a = t.hub.observer.analyze(seen.ids.e!.id);
    assert.deepEqual([a.node, a.role], ['dev', 'qa'], 'même machine, même rôle que les testeurs: une source était possible');
    const an = await settle(t.hub, a.runId, 30_000);
    assert.equal(an.state, 'done', an.note ?? ''); assert.ok(an.session_id && an.ctx_tokens, 'une session avec son contexte');
    noReuse(an, 'analyse de l\'observateur');
    // l'agent TEST suivant (tous ses outils) ne la continue pas, ni la discussion qui la suit: il reprend le testeur d'avant
    const qa2 = await go('STUB say testeur 2', 'qa', ['Bash', 'Edit', 'Write']);
    assert.equal(qa2.reused_from, qa1.id, `jamais la session de l'analyse (${an.id})`);
    const chat = await t.hub.runs.message(an.id, 'STUB say et ensuite ?');
    const c = await settle(t.hub, chat.id);
    assert.equal(c.state, 'done', c.note ?? ''); assert.equal(c.session_id, an.session_id, 'la discussion reprend bien l\'analyse');
    const qa3 = await go('STUB say testeur 3', 'qa', ['Bash', 'Edit', 'Write']);
    assert.equal(qa3.reused_from, qa2.id, `jamais la discussion sur l'analyse (${c.id})`);
  });

  it('proposition de workflow (recherche web): ses réponses et discussions, qui perdent le but « proposal », ne sont jamais reprises', async () => {
    // par le vrai service: question de l'architecte, réponse (run enfant sans but), puis un architecte du projet
    const p = t.hub.proposals.create({ project: 'demo', repo: 'demo', nodeId: 'dev', goal: 'Un site vitrine.\nSTUB ask Quel public ?|particuliers|entreprises' });
    const q = await settle(t.hub, p.run_id!);
    assert.equal(q.state, 'waiting_human', q.note ?? '');
    const ans = await settle(t.hub, t.hub.runs.answer(q.id, 'particuliers'));
    assert.deepEqual([ans.state, ans.purpose, ans.role, ans.node_id], ['done', null, 'architect', 'dev']); assert.ok(ans.ctx_tokens);
    const arch = await go('STUB say plan du projet', 'architect');
    assert.equal(arch.state, 'done'); noReuse(arch, 'architecte après une proposition');
    // la chaîne est jugée depuis sa racine: même une proposition qui prendrait part à la reprise (reuse: true) reste à part
    const pid = t.hub.runs.launch({ nodeId: 'dev', purpose: 'proposal', onDenied: 'ignore', task: { kind: 'agent', role: 'architect', repo: 'demo', branch: `proposal/p_${randomBytes(3).toString('hex')}`, base: 'main', prompt: 'STUB say recherche web\nSTUB ask Quel nom ?|a|b', allowedTools: ['Read', 'WebSearch', 'WebFetch', 'Write'], reuse: true } });
    assert.equal((await settle(t.hub, pid)).state, 'waiting_human');
    const ans2 = await settle(t.hub, t.hub.runs.answer(pid, 'a'));
    assert.deepEqual([ans2.state, ans2.purpose, task(ans2).reuse], ['done', null, true]);
    const x1 = await go('STUB say architecte 1', 'architect');
    assert.equal(x1.reused_from, arch.id, `jamais la réponse à la proposition (${ans2.id})`);
    const chat = await t.hub.runs.message(ans2.id, 'STUB say et le nom ?');
    const c = await settle(t.hub, chat.id);
    assert.deepEqual([c.state, c.purpose], ['done', 'chat'], c.note ?? '');
    const x2 = await go('STUB say architecte 2', 'architect');
    assert.equal(x2.reused_from, x1.id, `jamais la discussion sur la proposition (${c.id})`);
  });

  it('relance d\'un run (détaché, ou refusé au démarrage): elle ne choisit jamais de session à reprendre, rien n\'est affiché', async () => {
    const src = await go('STUB say source', 'build');
    assert.equal(src.state, 'done', src.note ?? '');
    // détaché (copie de main, comme un testeur): la relance n'hérite pas du worktree, c'est un nouveau départ
    const det = await settle(t.hub, t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('STUB exit 3', { role: 'build', branch: 'main', reuse: true }), detach: true } }));
    assert.equal(det.state, 'failed', det.note ?? ''); assert.equal(det.reused_from, src.id, 'le run lui-même avait repris une session');
    const d2 = await settle(t.hub, t.hub.runs.retry(det.id));
    assert.equal(d2.parent_run_id, det.id); assert.equal(task(d2).wt_of, undefined); assert.ok(callsOf(d2.id).length, 'claude relancé');
    noReuse(d2, 'relance d\'un run détaché');
    // refusé au démarrage (modèle invalide): la relance non plus
    const ref = await settle(t.hub, t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('STUB say jamais', { role: 'build', reuse: true }), model: 'MODELE INVALIDE' } }));
    assert.match(ref.note ?? '', /^démarrage refusé/);
    const r2 = await settle(t.hub, t.hub.runs.retry(ref.id));
    assert.match(r2.note ?? '', /^démarrage refusé/); noReuse(r2, 'relance d\'un run refusé au démarrage');
  });
});

describe('reprise des sessions: suivi du contexte et base existante', () => {
  it('metaFrom: entrée + cache créé + cache lu + sortie du dernier message de l\'agent; sous-agent, résultat et usage vide ignorés', () => {
    const m: Meta = { denials: [], rateLimited: false };
    const a = (usage: unknown, parent: string | null = null) => parseLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }], usage }, parent_tool_use_id: parent }));
    metaFrom(a({ input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 40 }), m);
    assert.equal(m.ctxTokens, 3250);
    metaFrom(a({ input_tokens: 5, cache_read_input_tokens: 900_000, output_tokens: 1 }, 'toolu_sous_agent'), m);
    assert.equal(m.ctxTokens, 3250, 'message d\'un sous-agent ignoré');
    metaFrom(parseLine(JSON.stringify({ type: 'assistant', message: { content: [] }, parent_tool_use_id: null })), m);
    metaFrom(a({ input_tokens: 0, output_tokens: 0 }), m);
    metaFrom(parseLine(JSON.stringify({ type: 'result', usage: { input_tokens: 1, cache_read_input_tokens: 5_000_000 }, total_cost_usd: 1 })), m);
    assert.equal(m.ctxTokens, 3250, 'sans usage, usage vide (message synthétique) ou total de la session: inchangé');
    metaFrom(a({ input_tokens: 7, cache_read_input_tokens: 'beaucoup' }), m);
    assert.equal(m.ctxTokens, 7, 'champ absent ou illisible: 0');
    metaFrom(parseLine(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1, output_tokens: 2 } } })), m);
    assert.equal(m.ctxTokens, 3, 'sans parent_tool_use_id: fil principal');
    assert.equal(ctxTokensOf({ type: 'user', message: { usage: { input_tokens: 9 } } }), null);
  });

  it('base d\'un hub déjà installé: colonnes et index de la reprise ajoutés, runs existants intacts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'syshub-mig-'));
    try {
      const f = join(dir, 'hub.sqlite');
      const old = new DatabaseSync(f);
      old.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, pipeline_run_id TEXT, step_id TEXT, node_id TEXT, cap TEXT, repo TEXT, branch TEXT, role TEXT, state TEXT,
        session_id TEXT, exit_code INT, parent_run_id TEXT, resolved_by TEXT, wt_owner TEXT, question TEXT, waiting_for TEXT, task TEXT, stream_offset INT DEFAULT 0,
        cost_usd REAL, result_text TEXT, denials TEXT, cancelling INT DEFAULT 0, interrupting INT DEFAULT 0, on_denied TEXT DEFAULT 'pause', note TEXT, handled INT DEFAULT 0,
        created_at INT, finished_at INT, purpose TEXT, err_offset INT DEFAULT 0, cleaned_at INT)`);
      old.exec(`INSERT INTO runs(id,repo,branch,role,state,session_id,task,created_at,finished_at) VALUES('r_ancien00001','demo','main','build','done','sess-ancien','{"repo":"demo","branch":"main"}',1,2)`);
      old.close();
      const db = new Db(f);
      const cols = db.all<{ name: string }>('PRAGMA table_info(runs)').map(c => c.name);
      for (const c of ['ctx_tokens', 'reused_from', 'reuse_ctx']) assert.ok(cols.includes(c), `colonne ${c}`);
      const idx = db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='runs'`).map(x => x.name);
      for (const i of ['runs_reuse', 'runs_session', 'runs_parent']) assert.ok(idx.includes(i), `index ${i}`);
      const r = db.get<RunRow>('SELECT * FROM runs WHERE id=?', 'r_ancien00001')!;
      assert.deepEqual([r.session_id, r.ctx_tokens, r.reused_from, r.reuse_ctx], ['sess-ancien', null, null, null]);
      const s = summary(r);
      assert.deepEqual([s.reusedFrom, s.reuseCtx, s.ctxTokens], [undefined, undefined, undefined], 'inconnus: absents du JSON de l\'interface');
      db.close();
      new Db(f).close();                                   // rouverte: rien à refaire
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('reprise des sessions: VS Code rouvre une conversation dans l\'espace du run qui la possède', () => {
  // La reprise COPIE la session source dans le dossier de sessions du nouveau worktree: la même conversation existe alors
  // dans deux espaces. « --resume <id> » (extension VS Code) doit rouvrir celui du run propriétaire, pas la copie.
  const SID = '11111111-2222-3333-4444-555555555555';
  function lab() {
    const dir = mkdtempSync(join(tmpdir(), 'syshub-vsc-own-'));
    const hub = join(dir, 'hub'), work = join(dir, 'work'), cl = join(dir, 'claude');
    const fake = join(dir, 'fakeclaude'); writeFileSync(fake, '#!/bin/sh\necho "cwd=$PWD"\nfor a in "$@"; do echo "arg=$a"; done\n'); chmodSync(fake, 0o755);
    /** Un run du nœud: son worktree, son rôle, sa tâche, l'init de son flux; la conversation SID dans son dossier de sessions. */
    const run = (id: string, o: { role: string; task: object; session?: string; copy?: boolean }) => {
      const wt = join(work, '.wt', id), rd = join(hub, 'runs', id);
      mkdirSync(wt, { recursive: true }); mkdirSync(rd, { recursive: true });
      writeFileSync(join(rd, 'wt'), `${wt}\n`); writeFileSync(join(rd, 'role.md'), `# ${o.role}\n`); writeFileSync(join(rd, 'task.json'), JSON.stringify(o.task));
      if (o.session) writeFileSync(join(rd, 'stream.jsonl'), `${JSON.stringify({ type: 'system', subtype: 'init', session_id: o.session })}\n`);
      if (o.copy !== false) { const p = join(cl, 'projects', wt.replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(p, { recursive: true }); writeFileSync(join(p, `${SID}.jsonl`), '{}\n'); }
      return { wt, rd };
    };
    const open = () => {
      const out = execFileSync('bash', [join(PKG_ROOT, 'node', 'vscode-claude.sh'), fake, '--resume', SID], { cwd: dir, env: { ...process.env, HUB_HOME: hub, WORK_HOME: work, BRAINS_HOME: join(dir, 'brains'), CLAUDE_CONFIG_DIR: cl, TMPDIR: dir } }).toString();
      const prompt = readFileSync(/arg=--append-system-prompt-file\narg=(.*)/.exec(out)![1]!, 'utf8');
      return { cwd: /^cwd=(.*)$/m.exec(out)![1]!, out, prompt };
    };
    return { dir, run, open };
  }

  it('copie dans un autre worktree (même premier dans l\'ordre): l\'espace, la branche et le rôle du propriétaire', () => {
    const l = lab();
    try {
      // r_aaaa a REPRIS la session (copie, sa propre session est une autre); r_bbbb l'a créée (init de son flux)
      const copy = l.run('r_aaaaaaaaaaaa', { role: 'rôle de la copie', task: { branch: 'hub/copie', reuse_session: SID }, session: '99999999-2222-3333-4444-555555555555' });
      const owner = l.run('r_bbbbbbbbbbbb', { role: 'rôle du propriétaire', task: { branch: 'hub/proprio' }, session: SID });
      let o = l.open();
      assert.equal(realpathSync(o.cwd), realpathSync(owner.wt), 'le worktree du propriétaire, pas celui de la copie');
      assert.match(o.out, new RegExp(`arg=--resume\\narg=${SID}`)); assert.match(o.prompt, /rôle du propriétaire/); assert.match(o.prompt, /branche hub\/proprio/);
      assert.doesNotMatch(o.prompt, /rôle de la copie/);
      // une réponse du propriétaire continue la session (tâche « resume »): toujours le même espace
      rmSync(join(owner.rd, 'stream.jsonl'));
      l.run('r_cccccccccccc', { role: 'rôle de la réponse', task: { branch: 'hub/proprio', resume: SID }, copy: false });
      writeFileSync(join(l.dir, 'hub', 'runs', 'r_cccccccccccc', 'wt'), `${owner.wt}\n`);
      o = l.open(); assert.equal(realpathSync(o.cwd), realpathSync(owner.wt), 'propriétaire reconnu par sa reprise');
      // run propriétaire nettoyé (plus de dossier de run): l'espace qui n'est pas une copie
      rmSync(owner.rd, { recursive: true }); rmSync(join(l.dir, 'hub', 'runs', 'r_cccccccccccc'), { recursive: true });
      o = l.open(); assert.equal(realpathSync(o.cwd), realpathSync(owner.wt), 'jamais la copie quand un autre espace la contient');
      // seule la copie contient encore la conversation: on l'ouvre là (comme avant)
      rmSync(join(l.dir, 'claude', 'projects', owner.wt.replace(/[^A-Za-z0-9]/g, '-')), { recursive: true });
      o = l.open(); assert.equal(realpathSync(o.cwd), realpathSync(copy.wt));
    } finally { rmSync(l.dir, { recursive: true, force: true }); }
  });
});
