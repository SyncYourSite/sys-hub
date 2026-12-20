// Branche de base d'un projet: jamais « main » en dur. Par défaut la branche par défaut du dépôt (origin/HEAD sur les
// machines), sinon celle choisie dans les réglages du projet (une par dépôt: le sien et chaque dépôt lié), ou pour une
// tâche seule. Les branches de travail en partent, la pull request la vise, {{base}} la donne aux agents.
// Dépôts de test: « app » (branche par défaut dev, plus v3 et v2, pas de main) et « api » lié (develop, plus v3).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSandbox, type Sandbox } from '../src/sandbox.ts';
import { loadNodes } from '../src/brains.ts';
import { readProjectConf, validateProjectConf, validateLinks, writeProjectConf, baseOfRepo } from '../src/projectconf.ts';
import { parsePipelineText } from '../src/pipeline.ts';
import { createServerFor } from '../src/server.ts';
import { makeHub, settle, waitFor, gitOut, type TestHub } from './helpers.ts';

const G = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a],
  { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).toString().trim();
/** Le dépôt devient: branche par défaut `def` (pas de main), plus `others` (un commit à elles); clones des machines refaits. */
function reshape(sb: Sandbox, repo: string, def: string, others: string[], nodes: string[]) {
  const seed = join(sb.root, 'seed', repo);
  G(seed, 'checkout', '-q', '-B', def, 'main'); G(seed, 'push', '-q', 'origin', def);
  for (const b of others) { G(seed, 'checkout', '-q', '-B', b, def); writeFileSync(join(seed, `${b}.txt`), b); G(seed, 'add', '-A'); G(seed, 'commit', '-qm', b); G(seed, 'push', '-q', 'origin', b); }
  G(sb.origin(repo), 'symbolic-ref', 'HEAD', `refs/heads/${def}`); G(sb.origin(repo), 'branch', '-D', 'main');
  for (const n of nodes) { rmSync(sb.work(n, repo), { recursive: true, force: true }); G(sb.root, 'clone', '-q', sb.origin(repo), sb.work(n, repo)); }
}
const tip = (sb: Sandbox, repo: string, b: string) => gitOut(sb.origin(repo), 'rev-parse', `refs/heads/${b}`);

describe('branche de base: scripts des machines (run.sh, git.sh, health.sh) sur des dépôts sans main', () => {
  let sb: Sandbox; let env: NodeJS.ProcessEnv; let hubHome: string; let work: string;
  before(() => {
    sb = buildSandbox({ repos: ['app', 'api'] }); const n = loadNodes(sb.brains)[0]!; hubHome = n.local!.hub_home; work = n.local!.work_home;
    env = { ...process.env, ...n.local!.env, HUB_HOME: hubHome, WORK_HOME: work, BRAINS_HOME: n.local!.brains_home, PATH: `${n.local!.path_prepend}:${process.env.PATH}` };
    reshape(sb, 'app', 'dev', ['v3', 'v2'], [n.id]); reshape(sb, 'api', 'develop', ['v3'], [n.id]);
  });
  after(() => { rmSync(sb.root, { recursive: true, force: true }); });
  const ssh = (cmd: string, stdin = '') => {
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, input: stdin, encoding: 'utf8' });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const task = (o: Record<string, unknown>) => JSON.stringify({ kind: 'agent', repo: 'app', branch: 'n/t', role: 'build', prompt: 'STUB say ok', ...o });
  let k = 0; const ID = () => `r_base${String(++k).padStart(6, '0')}`;
  const waitDone = (id: string) => { for (let i = 0; i < 150 && JSON.parse(ssh(`status ${id}`).out).state === 'running'; i++) spawnSync('sleep', ['0.1']); };
  const head = (dir: string) => gitOut(dir, 'rev-parse', 'HEAD');
  const lw = (id: string) => join(work, '.wt', '.links', id, 'api');

  it('sans réglage: la branche de travail part de la branche par défaut du dépôt (dev), pas de main', () => {
    const id = ID(); const r = ssh(`start ${id}`, task({ branch: 'n/defaut' }));
    assert.equal(r.code, 0, r.err + r.out); waitDone(id);
    assert.equal(head(join(work, '.wt', id)), tip(sb, 'app', 'dev'));
  });

  it('branche de base réglée (bases): la branche part d\'elle; absente d\'origin: démarrage refusé, rien de créé', () => {
    const id = ID(); assert.equal(ssh(`start ${id}`, task({ branch: 'n/v3', bases: { app: 'v3' } })).code, 0); waitDone(id);
    assert.equal(head(join(work, '.wt', id)), tip(sb, 'app', 'v3'));
    const bad = ID(); const r = ssh(`start ${bad}`, task({ branch: 'n/absente', bases: { app: 'v9' } }));
    assert.equal(r.code, 65); assert.match(r.out, /branche de base v9 absente de app sur origin/);
    assert.ok(!existsSync(join(work, '.wt', bad))); assert.equal(spawnSync('git', ['-C', join(work, 'app'), 'rev-parse', '-q', '--verify', 'refs/heads/n/absente']).status, 1);
    for (const b of [{ app: '../x' }, { app: 'origin/v3' }, { '../app': 'v3' }]) assert.match(ssh(`start ${ID()}`, task({ bases: b })).out, /invalide/);
  });

  it('dépôt lié: sa propre branche de base; la base d\'une tâche vaut pour lui seulement s\'il a cette branche', () => {
    const a = ID(); assert.equal(ssh(`start ${a}`, task({ branch: 'n/l1', links: ['api'], bases: { app: 'v3' } })).code, 0); waitDone(a);
    assert.equal(head(join(work, '.wt', a)), tip(sb, 'app', 'v3')); assert.equal(head(lw(a)), tip(sb, 'api', 'develop'), 'api: sa branche par défaut');
    const b = ID(); assert.equal(ssh(`start ${b}`, task({ branch: 'n/l2', links: ['api'], base: 'v3', bases: { app: 'v3' } })).code, 0); waitDone(b);
    assert.equal(head(lw(b)), tip(sb, 'api', 'v3'), 'base de la tâche: api a v3');
    const c = ID(); assert.equal(ssh(`start ${c}`, task({ branch: 'n/l3', links: ['api'], base: 'v2', bases: { app: 'v2' } })).code, 0); waitDone(c);
    assert.equal(head(join(work, '.wt', c)), tip(sb, 'app', 'v2')); assert.equal(head(lw(c)), tip(sb, 'api', 'develop'), 'api n\'a pas v2: la sienne');
    const d = ID(); assert.equal(ssh(`start ${d}`, task({ branch: 'n/l4', links: ['api'], bases: { app: 'dev', api: 'v3' } })).code, 0); waitDone(d);
    assert.equal(head(lw(d)), tip(sb, 'api', 'v3'), 'réglée pour le dépôt lié');
  });

  it('base d\'un dépôt lié absente: refusé AVANT tout worktree (ni dossier ni branche dans le dépôt du projet)', () => {
    const id = ID(); const r = ssh(`start ${id}`, task({ branch: 'n/l5', links: ['api'], bases: { app: 'v3', api: 'v2' } }));
    assert.equal(r.code, 65); assert.match(r.out, /branche de base v2 absente de api/);
    assert.ok(!existsSync(join(work, '.wt', id))); assert.ok(!existsSync(lw(id)));
    assert.equal(spawnSync('git', ['-C', join(work, 'app'), 'rev-parse', '-q', '--verify', 'refs/heads/n/l5']).status, 1);
  });

  it('git.sh: branches d\'origin et branche par défaut; arbre sur la base réglée (ou la défaut, avec un avertissement)', () => {
    const br = ssh('git-branches app'); assert.equal(br.code, 0, br.err);
    const lines = br.out.split('\n');
    assert.equal(lines[0], '#default dev'); for (const b of ['dev', 'v3', 'v2']) assert.ok(lines.includes(b), b);
    assert.ok(!lines.includes('main') && !lines.includes('HEAD'));
    assert.match(ssh('git-graph app').out, /^#base origin\/dev$[\s\S]*^#default origin\/dev$/m);
    assert.match(ssh('git-graph app v3').out, /^#base origin\/v3$/m);
    const miss = ssh('git-graph app v9').out; assert.match(miss, /^#warn branche de base v9 absente d'origin/m); assert.match(miss, /^#base origin\/dev$/m);
  });

  it('git.sh: nouvelle branche depuis la base; jamais de push direct sur elle; pull request vers elle', () => {
    assert.equal(ssh('git-branch app feat/a').code, 0); assert.equal(tip(sb, 'app', 'feat/a'), tip(sb, 'app', 'dev'));
    assert.equal(ssh('git-branch app feat/b v3').code, 0); assert.equal(tip(sb, 'app', 'feat/b'), tip(sb, 'app', 'v3'));
    const r = ssh('git-branch app feat/c v9'); assert.equal(r.code, 3); assert.match(r.err, /branche de base v9 absente d'origin pour app/);
    assert.match(ssh('git-branch app v3 v3').err, /branche de base|existe déjà/);
    assert.equal(ssh('git-push app dev').code, 64, 'la branche par défaut'); assert.equal(ssh('git-push app v3 v3').code, 64, 'la base réglée');
    mkdirSync(join(sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(sb.stubState, 'gh', 'hosts'), 'token');
    assert.equal(ssh('git-pr app feat/a', '{"title":"t"}').code, 0); assert.equal(ssh('git-pr app feat/b v3', '{"title":"t"}').code, 0);
    const calls = readFileSync(join(sb.stubState, 'gh', 'pr-calls'), 'utf8').trim().split('\n');
    assert.match(calls[0]!, /--head feat\/a --base dev /); assert.match(calls[1]!, /--head feat\/b --base v3 /);
    assert.match(ssh('git-pr app feat/b v9', '{"title":"t"}').err, /absente d'origin/);
  });

  it('health.sh: la branche par défaut de chaque dépôt (lue sur origin)', () => {
    const j = JSON.parse(ssh('health').out);
    assert.deepEqual(j.bases, { api: 'develop', app: 'dev' }); assert.deepEqual(j.repos, { api: 'ok', app: 'ok' });
  });
});

describe('branche de base: réglages du projet', () => {
  const NODES = [{ id: 'dev', caps: ['build'] }];
  it('base et base des dépôts liés: lues, validées, écrites ({ repo, base } pour un dépôt lié)', () => {
    const t = makeHub({ start: false, repos: ['app'] });
    try {
      const ctx = { nodes: t.hub.nodes(), roles: t.hub.ctx().roles!, mcp: new Set<string>(), pipelines: [] };
      const v = validateProjectConf({ base: 'v3', links: [{ slug: 'acme/api', base: 'release/2.0' }, 'acme/web'] }, 'app', ctx);
      assert.deepEqual(v.errors, []); assert.equal(v.conf!.base, 'v3');
      assert.deepEqual(v.conf!.links, [{ name: 'api', slug: 'acme/api', base: 'release/2.0' }, { name: 'web', slug: 'acme/web' }]);
      writeProjectConf(t.sb.brains, v.conf!);
      const yml = readFileSync(join(t.sb.brains, 'projects', 'app', 'team.yml'), 'utf8');
      assert.match(yml, /^base: v3$/m); assert.match(yml, /repo: acme\/api\n\s+base: release\/2\.0/); assert.match(yml, /- acme\/web$/m);
      const c = readProjectConf(t.sb.brains, 'app', NODES as any);
      assert.equal(c.base, 'v3'); assert.equal(baseOfRepo(c, 'app'), 'v3'); assert.equal(baseOfRepo(c, 'api'), 'release/2.0'); assert.equal(baseOfRepo(c, 'web'), '');
      for (const b of ['origin/v3', '../x', 'a..b', 'HEAD', 'x/HEAD', '-x']) assert.match(validateProjectConf({ base: b }, 'app', ctx).errors.join(), /Branche de base : nom invalide/, b);
      assert.match(validateLinks([{ slug: 'acme/api', base: 'refs/x' }], 'app').errors[0]!, /branche de base invalide/);
      // seulement les dépôts liés et la base (projet ajouté): l'équipe garde ses valeurs par défaut
      writeFileSync(join(t.sb.brains, 'projects', 'app', 'team.yml'), 'base: v3\nlinks: [{ repo: acme/api, base: v3 }]\n');
      const d = readProjectConf(t.sb.brains, 'app', NODES as any); assert.equal(d.exists, false); assert.equal(d.base, 'v3'); assert.equal(d.links[0]!.base, 'v3');
    } finally { void t.close(); }
  });
  it('{{base}} est une variable des flèches; {{base.x}} n\'existe pas', () => {
    const y = (label: string) => `name: b\nrepo: app\nsteps:\n  - { id: task, type: input }\n  - { id: build, type: agent, role: build, node_cap: build }\nedges:\n  - { from: task, to: build, label: "${label}" }\n`;
    assert.deepEqual(parsePipelineText(y('git diff origin/{{base}}...HEAD')).errors, []);
    assert.match(parsePipelineText(y('{{base.api}}')).errors.join(), /variable \{\{base\.api\}\} inconnue/);
  });
});

describe('branche de base: le hub (lancements, tâches, {{base}}, liste des branches)', () => {
  let t: TestHub; let server: Server; let base = '';
  const FLOW = `name: relire\nsteps:\n  - { id: task, type: input }\n  - { id: build, type: agent, role: build, node_cap: build }\nedges:\n  - { id: e1, from: task, to: build, label: "Relis git diff origin/{{base}}...HEAD" }\n`;
  before(async () => {
    t = makeHub({ start: false, repos: ['app', 'api'] });
    reshape(t.sb, 'app', 'dev', ['v3', 'v2'], ['dev']); reshape(t.sb, 'api', 'develop', ['v3'], ['dev']);
    mkdirSync(join(t.sb.brains, 'projects', 'app', 'pipelines'), { recursive: true });
    writeFileSync(join(t.sb.brains, 'projects', 'app', 'pipelines', 'relire.yml'), FLOW);
    writeFileSync(join(t.sb.brains, 'projects', 'app', 'team.yml'), 'links: [acme/api]\n');
    t.hub.start();
    server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const req = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
  const launch = async (o: Record<string, unknown> = {}) => (await req('POST', '/api/pipeline-runs', { pipeline: 'app/relire.yml', task: 'relis', repo: 'app', ...o })).body.id as string;
  /** le run de l'étape build d'un lancement: sa consigne et ce que le hub a envoyé à la machine */
  const buildRun = async (prId: string) => {
    const r = await waitFor(() => t.hub.runs.list(100).find(x => x.pipeline_run_id === prId && x.step_id === 'build'), 20_000, 'build lancé');
    const done = await settle(t.hub, r.id);
    const prompt = t.hub.db.get<{ prompt: string }>('SELECT prompt FROM edge_events WHERE to_run=?', r.id)!.prompt;
    return { run: done, task: JSON.parse(done.task), prompt, wt: join(t.sb.work('dev', 'app'), '..', '.wt', r.id) };
  };
  const setTeam = (yml: string) => { writeFileSync(join(t.sb.brains, 'projects', 'app', 'team.yml'), yml); t.hub.forgetConf('app'); };

  it('sans réglage: la branche par défaut vue par la machine (health) va à {{base}} et à chaque dépôt', async () => {
    await t.hub.runs.health('dev');
    const b = await buildRun(await launch());
    assert.equal(b.run.state, 'done', b.run.note ?? ''); assert.match(b.prompt, /origin\/dev\.\.\.HEAD/);
    assert.deepEqual(b.task.bases, { app: 'dev', api: 'develop' }); assert.equal(b.task.base, undefined);
    assert.equal(gitOut(b.wt, 'rev-parse', 'HEAD'), tip(t.sb, 'app', 'dev'));
  });

  it('réglée dans le projet (v3, et v3 pour le dépôt lié): branches, {{base}} et dépôt lié la suivent', async () => {
    setTeam('base: v3\nlinks: [{ repo: acme/api, base: v3 }]\n');
    const b = await buildRun(await launch());
    assert.equal(b.run.state, 'done', b.run.note ?? ''); assert.match(b.prompt, /origin\/v3\.\.\.HEAD/);
    assert.deepEqual(b.task.bases, { app: 'v3', api: 'v3' });
    assert.equal(gitOut(b.wt, 'rev-parse', 'HEAD'), tip(t.sb, 'app', 'v3'));
  });

  it('une tâche choisit la sienne (v2): son lancement, {{base}}, ses branches; validée', async () => {
    const tk = t.hub.tasks.create('app', { title: 'Sur la v2' });
    assert.throws(() => t.hub.tasks.update(tk.id, { base: 'origin/v2' }), /branche de base invalide/);
    assert.equal(t.hub.tasks.update(tk.id, { base: 'v2' }).base, 'v2');
    const l = await req('POST', `/api/tasks/${tk.id}/launch`, { pipeline: 'app/relire.yml' }); assert.equal(l.status, 200, JSON.stringify(l.body));
    assert.equal(t.hub.db.get<{ base: string }>('SELECT base FROM pipeline_runs WHERE id=?', l.body.pipelineRunId)!.base, 'v2');
    const b = await buildRun(l.body.pipelineRunId);
    assert.equal(b.run.state, 'done', b.run.note ?? ''); assert.match(b.prompt, /origin\/v2\.\.\.HEAD/);
    assert.equal(b.task.base, 'v2'); assert.deepEqual(b.task.bases, { app: 'v2', api: 'v3' });
    assert.equal(gitOut(b.wt, 'rev-parse', 'HEAD'), tip(t.sb, 'app', 'v2'));
    assert.equal(t.hub.tasks.update(tk.id, { base: '' }).base, null, 'vide: celle du projet');
    assert.equal((await req('POST', '/api/pipeline-runs', { pipeline: 'app/relire.yml', task: 'x', repo: 'app', base: '../x' })).status, 400);
  });

  it('liste des branches de chaque dépôt du projet (réglages, choix de la tâche); les réglages gardent la base sans elle', async () => {
    const r = await req('GET', '/api/projects/app/branches'); assert.equal(r.status, 200);
    const [app, api] = r.body;
    assert.equal(app.repo, 'app'); assert.equal(app.default, 'dev'); assert.equal(app.base, 'v3'); assert.ok(app.branches.includes('v3') && !app.branches.includes('main'));
    assert.equal(api.repo, 'api'); assert.equal(api.default, 'develop'); assert.equal(api.base, 'v3');
    const s = (await req('GET', '/api/projects/app/settings')).body.conf;
    const { base: _b, links: _l, ...rest } = s;
    const put = await req('PUT', '/api/projects/app/settings', rest); assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.conf.base, 'v3'); assert.deepEqual(put.body.conf.links, [{ name: 'api', slug: 'acme/api', base: 'v3' }]);
    const clear = await req('PUT', '/api/projects/app/settings', { ...rest, base: '', links: [{ slug: 'acme/api' }] });
    assert.equal(clear.body.conf.base, ''); assert.equal(clear.body.conf.links[0].base, undefined);
  });
});
