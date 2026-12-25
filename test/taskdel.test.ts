// Supprimer une tâche: son workflow s'arrête, ses agents aussi, et ses branches partent (origin, machines, espaces de travail,
// dépôts liés) si rien d'autre ne s'en sert. Une branche encore utile reste, avec la raison.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSandbox, type Sandbox } from '../src/sandbox.ts';
import { loadNodes } from '../src/brains.ts';
import { assertCommand } from '../src/transport.ts';
import { createServerFor } from '../src/server.ts';
import { makeHub, waitFor, gitOut, branchExists, type TestHub } from './helpers.ts';

const G = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a],
  { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).toString().trim();
const localBranch = (dir: string, b: string) => spawnSync('git', ['-C', dir, 'rev-parse', '-q', '--verify', `refs/heads/${b}`]).status === 0;
type Pr = { head: string; base: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; url: string; headRefOid: string };
const ghOn = (sb: Sandbox) => { mkdirSync(join(sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(sb.stubState, 'gh', 'hosts'), 'token'); };
const setPrs = (sb: Sandbox, l: Pr[]) => { ghOn(sb); writeFileSync(join(sb.stubState, 'gh', 'prs.json'), JSON.stringify(l)); };

describe('suppression des branches d\'une tâche: scripts des machines (git.sh drop-check, drop)', () => {
  let sb: Sandbox; let env: NodeJS.ProcessEnv; let hubHome: string; let work: string; let app: string;
  before(() => {
    sb = buildSandbox({ repos: ['app'] }); const n = loadNodes(sb.brains)[0]!; hubHome = n.local!.hub_home; work = n.local!.work_home; app = join(work, 'app');
    env = { ...process.env, ...n.local!.env, HUB_HOME: hubHome, WORK_HOME: work, BRAINS_HOME: n.local!.brains_home, PATH: `${n.local!.path_prepend}:${process.env.PATH}` };
    setPrs(sb, []);
  });
  after(() => { rmSync(sb.root, { recursive: true, force: true }); });
  const ssh = (cmd: string, stdin = '') => {
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, input: stdin, encoding: 'utf8' });
    return { code: r.status, err: r.stderr.trim(), rows: r.status === 0 ? r.stdout.trim().split('\n').map(l => JSON.parse(l)) : [] };
  };
  /** Une branche avec un commit, poussée ou non, ouverte dans un espace de travail d'agent. */
  let k = 0;
  const make = (b: string, o: { push?: boolean; wt?: string } = {}) => {
    const wt = o.wt ?? join(work, '.wt', `r_drop${String(++k).padStart(6, '0')}`);
    G(app, 'worktree', 'add', '-q', '--no-track', '-b', b, wt, 'origin/main'); writeFileSync(join(wt, `${k}.txt`), b); G(wt, 'add', '-A'); G(wt, 'commit', '-qm', b);
    if (o.push !== false) G(wt, 'push', '-q', 'origin', b);
    return { wt, sha: G(wt, 'rev-parse', 'HEAD') };
  };

  it('dit ce qui partirait sans rien toucher, puis supprime: origin, espace de travail et copie locale', () => {
    const a = make('hub/a'); writeFileSync(join(a.wt, 'pas-commite.txt'), 'x'); const b = make('hub/b', { push: false });
    const c = ssh('git-drop-check app', 'hub/a\nhub/b\nhub/absente\n'); assert.equal(c.code, 0, c.err);
    assert.deepEqual(c.rows[0], { branch: 'hub/a', exists: true, local: true, remote: true, commits: 1, dirty: 1, pr: 'none', url: '', why: '' });
    assert.deepEqual([c.rows[1].remote, c.rows[1].commits, c.rows[1].dirty], [false, 1, 0]); assert.equal(c.rows[2].exists, false);
    assert.ok(existsSync(a.wt) && branchExists(sb.origin('app'), 'hub/a') && localBranch(app, 'hub/b'), 'la vérification ne touche à rien');
    const d = ssh('git-drop app', 'hub/a\nhub/b\nhub/absente\n'); assert.equal(d.code, 0, d.err);
    assert.deepEqual(d.rows[0], { branch: 'hub/a', exists: true, deleted: true, remote: true, sha: a.sha.slice(0, 12), why: '', left: '' });
    assert.deepEqual([d.rows[1].deleted, d.rows[1].remote, d.rows[2].exists, d.rows[2].deleted], [true, false, false, false]);
    assert.ok(!branchExists(sb.origin('app'), 'hub/a')); assert.ok(!localBranch(app, 'hub/a') && !localBranch(app, 'hub/b')); assert.ok(!existsSync(a.wt) && !existsSync(b.wt));
    assert.ok(branchExists(sb.origin('app'), 'main'));
  });

  it('jamais une branche de base (celle du dépôt, celle demandée, main)', () => {
    make('v3');
    for (const [cmd, b] of [['git-drop app', 'main'], ['git-drop app v3', 'v3'], ['git-drop app v3', 'main']] as const) {
      const r = ssh(cmd, `${b}\n`); assert.equal(r.rows[0].deleted, false, `${cmd} ${b}`); assert.match(r.rows[0].why, /branche de base/); assert.ok(branchExists(sb.origin('app'), b));
    }
  });

  it('pull request: ouverte ou visée par une autre, la branche reste; fusionnée en un seul commit, rien ne se perd', () => {
    const o = make('hub/ouverte'); make('hub/visee'); const m = make('hub/fusionnee'); const url = (n: number) => `https://github.com/acme/app/pull/${n}`;
    setPrs(sb, [{ head: 'hub/ouverte', base: 'main', state: 'OPEN', url: url(1), headRefOid: o.sha }, { head: 'autre', base: 'hub/visee', state: 'OPEN', url: url(2), headRefOid: 'x' },
      { head: 'hub/fusionnee', base: 'main', state: 'MERGED', url: url(3), headRefOid: m.sha }]);
    const names = 'hub/ouverte\nhub/visee\nhub/fusionnee\n';
    assert.deepEqual(ssh('git-drop-check app', names).rows.map(r => [r.pr, r.url, r.commits]), [['open', url(1), 1], ['target', url(2), 1], ['merged', url(3), 0]]);
    const d = ssh('git-drop app', names).rows; assert.deepEqual(d.map(r => r.deleted), [false, false, true]);
    assert.match(d[0].why, /pull request est ouverte : https/); assert.match(d[1].why, /la vise/);
    assert.ok(existsSync(o.wt) && localBranch(app, 'hub/ouverte') && branchExists(sb.origin('app'), 'hub/visee')); assert.ok(!branchExists(sb.origin('app'), 'hub/fusionnee'));
    // du travail ajouté après la fusion: il compte
    const p = make('hub/apres'); setPrs(sb, [{ head: 'hub/apres', base: 'main', state: 'MERGED', url: url(4), headRefOid: '0'.repeat(40) }]);
    assert.deepEqual(ssh('git-drop-check app', 'hub/apres\n').rows.map(r => [r.pr, r.commits]), [['none', 1]]); assert.ok(existsSync(p.wt));
  });

  it('dépôt GitHub sans compte connecté: on ne sait pas, la branche reste', () => {
    make('hub/aveugle'); const real = G(app, 'config', 'remote.origin.url');
    G(app, 'config', 'remote.origin.url', 'https://github.com/acme/app.git'); G(app, 'config', `url.${real}.insteadOf`, 'https://github.com/acme/app.git');
    rmSync(join(sb.stubState, 'gh', 'hosts'));
    try {
      assert.equal(ssh('git-drop-check app', 'hub/aveugle\n').rows[0].pr, 'unknown');
      const d = ssh('git-drop app', 'hub/aveugle\n').rows[0]; assert.equal(d.deleted, false); assert.match(d.why, /impossible de vérifier/); assert.ok(branchExists(sb.origin('app'), 'hub/aveugle'));
    } finally { G(app, 'config', 'remote.origin.url', real); G(app, 'config', '--unset', `url.${real}.insteadOf`); setPrs(sb, []); }
  });

  it('refusée par origin, ou ouverte ailleurs que chez un agent: rien ne part', () => {
    const r = make('hub/refusee'); G(sb.origin('app'), 'config', 'receive.denyDeletes', 'true');
    try { const d = ssh('git-drop app', 'hub/refusee\n').rows[0]; assert.equal(d.deleted, false); assert.match(d.why, /origin a refusé/); assert.ok(existsSync(r.wt) && localBranch(app, 'hub/refusee')); }
    finally { G(sb.origin('app'), 'config', '--unset', 'receive.denyDeletes'); }
    const mine = join(sb.root, 'mon-dossier'); make('hub/chez-moi', { wt: mine });
    assert.match(ssh('git-drop-check app', 'hub/chez-moi\n').rows[0].why, /autre dossier/); assert.equal(ssh('git-drop app', 'hub/chez-moi\n').rows[0].deleted, false); assert.ok(existsSync(mine));
    G(app, 'checkout', '-q', '-b', 'hub/ici'); try { assert.match(ssh('git-drop app', 'hub/ici\n').rows[0].why, /copie principale/); } finally { G(app, 'checkout', '-q', 'main'); }
    G(app, 'config', 'remote.origin.url', '/nulle/part'); 
    try { const f = ssh('git-drop app', 'hub/refusee\n'); assert.equal(f.code, 4); assert.match(f.err, /ne répond pas/); assert.ok(localBranch(app, 'hub/refusee')); } finally { G(app, 'config', 'remote.origin.url', sb.origin('app')); }
  });

  it('commandes et noms refusés, côté hub et côté machine', () => {
    for (const c of ['git-drop app', 'git-drop-check app v3']) assert.doesNotThrow(() => assertCommand(c));
    for (const c of ['git-drop', 'git-drop ../app', 'git-drop app a b', 'git-drop app origin/main', 'git-drop app;x']) { assert.throws(() => assertCommand(c), /refusée/, c); assert.equal(ssh(c, 'hub/a\n').code, 64, c); }
    for (const b of ['', '\n', '../x\n', 'origin/main\n', 'HEAD\n', '-D\n', 'hub/a\nrefs/heads/main\n', 'x\n'.repeat(61)]) assert.equal(ssh('git-drop app', b).code, 64, JSON.stringify(b.slice(0, 20)));
  });
});

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 3 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }];
const flow = (build: string) => `
name: t-del
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "${build}" }
  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, prompt: "STUB say je teste" }
  - { id: review, type: gate, preview: false }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
  - { id: e_test, from: build, to: test }
  - { id: e_review, from: test, to: review }
  - { id: e_ship, from: review, to: ship, when: ok }
`;

describe('supprimer une tâche depuis le hub', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ start: false, github: true, nodes: NODES, repos: ['demo', 'api'] });
    const dir = join(t.sb.brains, 'projects', 'demo'); mkdirSync(join(dir, 'pipelines'), { recursive: true });
    writeFileSync(join(dir, 'pipelines', 'del.yml'), flow('STUB write a.txt A\\nSTUB commit a'));
    writeFileSync(join(dir, 'pipelines', 'long.yml'), flow('STUB sleep 60'));
    writeFileSync(join(dir, 'pipelines', 'casse.yml'), flow('STUB exit 1'));
    writeFileSync(join(dir, 'team.yml'), 'links: [acme/api]\n');
    t.hub.start(); setPrs(t.sb, []);
    await Promise.all(NODES.map(n => t.hub.runs.health(n.id)));
    server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const req = async (method: string, path: string) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' }); return { status: r.status, body: await r.json() as any }; };
  const del = (id: string) => req('DELETE', `/api/tasks/${id}?stop=1&branches=1`);
  const pr = (id: string) => t.hub.db.get<{ state: string; branch: string }>('SELECT * FROM pipeline_runs WHERE id=?', id)!;
  /** Une tâche lancée, menée jusqu'à sa relecture. */
  const upTo = async (title: string, state: string, wf = 'del') => {
    const task = t.hub.tasks.create('demo', { title }); const { pipelineRunId } = await t.hub.tasks.launch(task.id, `demo/${wf}.yml`);
    await waitFor(() => pr(pipelineRunId).state === state, 40_000, `${title}: ${state}`); return { id: task.id, key: task.key, prId: pipelineRunId, branch: pr(pipelineRunId).branch };
  };
  const spaces = (prId: string) => t.hub.db.all<{ id: string; node_id: string }>('SELECT id, node_id FROM runs WHERE pipeline_run_id=? AND wt_owner IS NULL OR (pipeline_run_id=? AND wt_owner=id)', prId, prId)
    .map(r => join(t.sb.work(r.node_id, 'demo'), '..', '.wt', r.id)).filter(existsSync);

  it('en relecture: la fenêtre dit ce qui part, puis workflow arrêté, tâche, branches et espaces de travail partis', async () => {
    const x = await upTo('À jeter', 'waiting');
    assert.ok(branchExists(t.sb.origin('demo'), x.branch) && spaces(x.prId).length >= 2);
    const v = (await req('GET', `/api/tasks/${x.id}/removal`)).body;
    assert.equal(v.state, 'waiting'); assert.equal(v.error, null); assert.equal(v.branches.length, 1); assert.equal(v.branches[0].branch, x.branch); assert.equal(v.branches[0].why, null);
    const demo = v.branches[0].repos.find((r: any) => r.repo === 'demo'); assert.deepEqual([demo.commits, demo.remote, demo.pr], [1, true, 'none']);
    // sans option: comme avant, refusé tant que le workflow travaille
    const plain = await req('DELETE', `/api/tasks/${x.id}`); assert.equal(plain.status, 400); assert.match(plain.body.error, /annule-le/); assert.ok(branchExists(t.sb.origin('demo'), x.branch));
    const r = await del(x.id); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(r.body.branches, [{ branch: x.branch, deleted: true, why: null, left: [] }]);
    assert.equal(pr(x.prId).state, 'cancelled'); assert.equal((await req('GET', `/api/tasks/${x.id}`)).status, 404);
    assert.ok(!branchExists(t.sb.origin('demo'), x.branch)); for (const repo of ['demo', 'api']) assert.ok(!localBranch(t.sb.work('dev', repo), x.branch), `${repo}: copie locale`);
    assert.deepEqual(spaces(x.prId), [], 'espaces de travail du dev et du testeur'); assert.ok(branchExists(t.sb.origin('demo'), 'main'));
    assert.ok(t.hub.db.all<{ text: string }>(`SELECT text FROM logs WHERE kind='git'`).some(l => l.text.includes(`branche ${x.branch} supprimée (demo, dernier commit `)), 'le journal garde son dernier commit');
  });

  it('un agent travaille: il est arrêté avant de toucher à sa branche; workflow bloqué: annulé aussi', async () => {
    const x = await upTo('Longue', 'running', 'long'); const run = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id=? AND state='running'`, x.prId), 20_000, 'dev en cours');
    assert.equal((await req('GET', `/api/tasks/${x.id}/removal`)).body.working, 1);
    const r = await del(x.id); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(t.hub.runs.get(run.id)!.state, 'cancelled');
    assert.equal(r.body.branches[0]?.deleted, true, JSON.stringify(r.body)); assert.ok(!localBranch(t.sb.work('dev', 'demo'), x.branch));
    const b = await upTo('Cassée', 'stuck', 'casse'); assert.equal((await del(b.id)).status, 200); assert.equal(pr(b.prId).state, 'cancelled'); assert.ok(!localBranch(t.sb.work('dev', 'demo'), b.branch));
  });

  it('une dépendance: la tâche part, la branche reste, avec la raison', async () => {
    const x = await upTo('Partagée', 'waiting'); const other = t.hub.tasks.create('demo', { title: 'Continue sur elle' });
    const why = async () => (await req('GET', `/api/tasks/${x.id}/removal`)).body.branches[0].why as string;
    t.hub.tasks.update(other.id, { base: x.branch }); assert.match(await why(), new RegExp(`branche de base de ${other.key}`));
    t.hub.tasks.update(other.id, { base: '' }); t.hub.tasks.update(other.id, { branch: x.branch }); assert.match(await why(), new RegExp(`${other.key} s'en sert aussi`));
    t.hub.tasks.update(other.id, { branch: '' }); t.hub.db.run(`INSERT INTO debug_sessions(id,project,branch,state) VALUES('d_x','demo',?,'ready')`, x.branch); assert.match(await why(), /mode debug/);
    t.hub.db.run(`DELETE FROM debug_sessions`); assert.equal(await why(), null);
    setPrs(t.sb, [{ head: x.branch, base: 'main', state: 'OPEN', url: 'https://github.com/acme/demo/pull/7', headRefOid: 'x' }]);
    try {
      const v = (await req('GET', `/api/tasks/${x.id}/removal`)).body.branches[0]; assert.match(v.why, /pull request est ouverte/); assert.equal(v.repos.find((r: any) => r.repo === 'demo').url, 'https://github.com/acme/demo/pull/7');
      const r = await del(x.id); assert.equal(r.body.branches[0].deleted, false); assert.match(r.body.branches[0].why, /pull request est ouverte/);
      assert.equal((await req('GET', `/api/tasks/${x.id}`)).status, 404); assert.ok(branchExists(t.sb.origin('demo'), x.branch)); assert.ok(spaces(x.prId).length, 'son espace de travail reste avec elle');
    } finally { setPrs(t.sb, []); }
  });

  it('seulement les branches créées pour elle: « Créer la branche » oui, une branche choisie au lancement non', async () => {
    const a = t.hub.tasks.create('demo', { title: 'Ma branche' });
    const c = await fetch(`${base}/api/tasks/${a.id}/branch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'essai/perso' }) }); assert.equal(c.status, 200);
    assert.deepEqual(t.hub.tasks.owned(a.id).branches, ['essai/perso']); assert.deepEqual((await del(a.id)).body.branches, [{ branch: 'essai/perso', deleted: true, why: null, left: [] }]); assert.ok(!branchExists(t.sb.origin('demo'), 'essai/perso'));
    G(t.sb.origin('demo'), 'branch', 'release/1', 'main'); const b = t.hub.tasks.create('demo', { title: 'Sur la leur' }); t.hub.tasks.update(b.id, { branch: 'release/1' });
    const r = (await del(b.id)).body.branches; assert.equal(r[0].deleted, false); assert.match(r[0].why, /ne l'a pas créée/); assert.ok(branchExists(t.sb.origin('demo'), 'release/1'));
  });

  it('branches gardées si on ne les demande pas; machine aux anciens scripts: la branche reste et on dit quoi faire', async () => {
    const x = await upTo('Garde la branche', 'waiting'); const r = await req('DELETE', `/api/tasks/${x.id}?stop=1`); assert.deepEqual(r.body, { ok: true, branches: [] }); assert.ok(branchExists(t.sb.origin('demo'), x.branch));
    const y = await upTo('Vieux scripts', 'waiting'); const nodes = loadNodes(t.sb.brains); const old = new Map<string, string>();
    for (const n of nodes) { const f = join(n.local!.hub_home, 'bin', 'entry.sh'); const s = readFileSync(f, 'utf8'); old.set(f, s); writeFileSync(f, s.replace('|git-drop-check|git-drop)', ')')); }
    try { const d = (await del(y.id)).body.branches; assert.equal(d[0].deleted, false); assert.match(d[0].why, /Scripts du moteur sur la machine/); assert.ok(branchExists(t.sb.origin('demo'), y.branch)); }
    finally { for (const [f, s] of old) writeFileSync(f, s); }
  });
  // ---- panneau Git: des branches choisies une à une ----
  const post = async (path: string, body: unknown) => { const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
  const check = async (b: string, repo = 'demo') => (await post(`/api/git/${repo}/drop-check`, { branches: [b] })).body.branches[0];

  it('panneau Git: une branche au repos part avec ses commits et ses espaces de travail; sa tâche reste, sans elle', async () => {
    const x = await upTo('Branche à jeter', 'waiting');
    const held = await check(x.branch); assert.equal(held.why, `le workflow de ${x.key} n'est pas fini : arrête-le d'abord`); assert.equal(held.commits, 1);
    assert.deepEqual((await post('/api/git/demo/drop', { branches: [x.branch] })).body.branches, [{ branch: x.branch, deleted: false, why: held.why, left: [] }]); assert.ok(branchExists(t.sb.origin('demo'), x.branch));
    await t.hub.engine.cancel(x.prId); const v = await check(x.branch); assert.deepEqual([v.why, v.commits, v.pr, v.tasks], [null, 1, 'none', [x.key]]);
    // dans une liste: la base et une branche inconnue restent, avec la raison
    const r = await post('/api/git/demo/drop', { branches: [x.branch, 'main', 'pas/la'] }); assert.equal(r.status, 200, JSON.stringify(r.body)); const by = Object.fromEntries(r.body.branches.map((b: any) => [b.branch, b]));
    assert.deepEqual(by[x.branch], { branch: x.branch, deleted: true, why: null, left: [] }); assert.match(by.main.why, /branche de base/); assert.match(by['pas/la'].why, /déjà supprimée/);
    assert.ok(!branchExists(t.sb.origin('demo'), x.branch) && branchExists(t.sb.origin('demo'), 'main')); assert.ok(!localBranch(t.sb.work('dev', 'demo'), x.branch));
    const task = t.hub.tasks.get(x.id); assert.equal(task.branch, null); assert.ok((t.hub.tasks.activity(x.id).items as any[]).some(i => (i.text ?? '').startsWith(`Branche ${x.branch} supprimée, dernier commit `)));
    // relancée: elle repart d'une branche neuve
    const again = await t.hub.tasks.launch(x.id, 'demo/del.yml'); assert.ok(again.branch && again.branch !== x.branch); await waitFor(() => pr(again.pipelineRunId).state === 'waiting', 40_000, 'relancée'); await del(x.id);
  });

  it('panneau Git: ce qui retient une branche (tâche qui part d\'elle, dev d\'une équipe, mode debug, base d\'un projet, pull request)', async () => {
    const O = t.sb.origin('demo'); for (const b of ['a/base', 'a/equipe', 'a/debug', 'a/projet', 'a/pr', 'a/visee']) G(O, 'branch', b, 'main');
    const kid = t.hub.tasks.create('demo', { title: 'Part d\'elle' }); t.hub.tasks.update(kid.id, { base: 'a/base' }); assert.equal((await check('a/base')).why, `c'est la branche de base de ${kid.key}`);
    t.hub.tasks.update(kid.id, { status: 'done' }); assert.equal((await check('a/base')).why, null, 'une tâche terminée ne la retient plus');
    t.hub.db.run(`INSERT INTO pipeline_runs(id,pipeline,spec,task,repo,branch,state,created_at) VALUES('p_eq','equipe','{"name":"equipe","steps":[],"edges":[]}','t','demo','hub/eq','waiting',?)`, Date.now());
    t.hub.db.run(`INSERT INTO team_tasks(pipeline_run_id,step_id,round,key,title,state,branch) VALUES('p_eq','devs',1,'un','Un','done','a/equipe')`); assert.match((await check('a/equipe')).why, /le workflow de .+ n'est pas fini/);
    t.hub.db.run(`UPDATE pipeline_runs SET state='cancelled' WHERE id='p_eq'`); assert.equal((await check('a/equipe')).why, null);
    t.hub.db.run(`INSERT INTO debug_sessions(id,project,branch,state) VALUES('d_y','demo','a/debug','ready')`); assert.match((await check('a/debug')).why, /mode debug/); t.hub.db.run('DELETE FROM debug_sessions');
    // un projet sans aucune tâche, qui lie ce dépôt et part de cette branche
    const dir = join(t.sb.brains, 'projects', 'vide'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'team.yml'), 'links:\n  - { repo: acme/demo, base: a/projet }\n'); t.hub.forgetConf();
    assert.equal((await check('a/projet')).why, 'c\'est la branche de base du projet vide'); rmSync(dir, { recursive: true }); t.hub.forgetConf();
    setPrs(t.sb, [{ head: 'a/pr', base: 'main', state: 'OPEN', url: 'https://github.com/acme/demo/pull/8', headRefOid: 'x' }, { head: 'z', base: 'a/visee', state: 'OPEN', url: 'https://github.com/acme/demo/pull/9', headRefOid: 'x' }]);
    try { const p = await check('a/pr'); assert.deepEqual([p.why, p.url], ['sa pull request est ouverte', 'https://github.com/acme/demo/pull/8']); assert.equal((await check('a/visee')).why, 'une pull request ouverte la vise'); } finally { setPrs(t.sb, []); }
  });

  it('panneau Git: dans un dépôt lié, elle ne part que de lui et la tâche la garde; demandes refusées', async () => {
    for (const r of ['demo', 'api']) G(t.sb.origin(r), 'branch', 'duo/x', 'main'); const task = t.hub.tasks.create('demo', { title: 'Deux dépôts' }); t.hub.tasks.update(task.id, { branch: 'duo/x' });
    const r = await post('/api/git/api/drop', { branches: ['duo/x'] }); assert.equal(r.body.branches[0].deleted, true, JSON.stringify(r.body)); assert.ok(!branchExists(t.sb.origin('api'), 'duo/x') && branchExists(t.sb.origin('demo'), 'duo/x'));
    assert.equal(t.hub.tasks.get(task.id).branch, 'duo/x'); assert.ok((t.hub.tasks.activity(task.id).items as any[]).some(i => /Branche duo\/x supprimée \(api\)/.test(i.text ?? '')));
    for (const branches of [[], 'main', Array.from({ length: 61 }, (_, i) => `b/${i}`)]) assert.equal((await post('/api/git/demo/drop', { branches })).status, 400);
    assert.match((await check('--force')).why, /nom n'est pas pris en charge/); assert.match((await check('origin/main')).why, /nom n'est pas pris en charge/);
  });
});
