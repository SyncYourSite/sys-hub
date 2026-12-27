// Projet sur plusieurs dépôts (le front et le back…): « dépôts liés » des réglages du projet. Chaque agent reçoit le dépôt
// du projet et ses dépôts liés, sur la même branche; commit, push, fusion d'équipe, copie détachée des testeurs et nettoyage
// les suivent. Scripts de nœud testés en direct (vrais dépôts Git), puis réglages et API du hub.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSandbox, type Sandbox } from '../src/sandbox.ts';
import { loadNodes } from '../src/brains.ts';
import { readProjectConf, validateLinks, writeProjectLinks, validateProjectConf } from '../src/projectconf.ts';
import { createServerFor } from '../src/server.ts';
import { makeHub, waitFor, agentTask, gitOut, stubCalls, type TestHub } from './helpers.ts';

const GIT = 'git -c user.name=t -c user.email=t@example.test';

describe('dépôts liés: scripts de nœud (run.sh, merge.sh, repo.sh) avec de vrais dépôts', () => {
  let sb: Sandbox; let env: NodeJS.ProcessEnv; let hubHome: string; let work: string;
  before(() => {
    sb = buildSandbox({ repos: ['demo', 'demo-front'] }); const n = loadNodes(sb.brains)[0]!; hubHome = n.local!.hub_home; work = n.local!.work_home;
    env = { ...process.env, ...n.local!.env, HUB_HOME: hubHome, WORK_HOME: work, BRAINS_HOME: n.local!.brains_home, PATH: `${n.local!.path_prepend}:${process.env.PATH}` };
  });
  after(() => { rmSync(sb.root, { recursive: true, force: true }); });
  const ssh = (cmd: string, stdin = '') => {
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, input: stdin, encoding: 'utf8' });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const task = (o: Record<string, unknown>) => JSON.stringify({ kind: 'agent', repo: 'demo', branch: 'n/t', role: 'build', prompt: 'x', links: ['demo-front'], ...o });
  const ID = (s: string) => `r_${s.padEnd(10, '0')}`;
  const waitDone = (id: string) => { for (let i = 0; i < 150 && JSON.parse(ssh(`status ${id}`).out).state === 'running'; i++) spawnSync('sleep', ['0.1']); };
  const lw = (id: string) => join(work, '.wt', '.links', id, 'demo-front');
  const onOrigin = (repo: string, branch: string) => spawnSync('git', ['-C', sb.origin(repo), 'rev-parse', '-q', '--verify', `refs/heads/${branch}`]).status === 0;

  it('start: le dépôt lié à côté du worktree, sur la même branche; ouvert à l\'agent (--add-dir) et décrit dans sa consigne', () => {
    const id = ID('ln1');
    // l'agent change le back (son dossier) ET le front (le dépôt lié), et commite dans chacun
    const r = ssh(`start ${id}`, task({ branch: 'n/both', prompt: `STUB write api.txt back\nSTUB commit back\nSTUB bash echo front > ../.links/${id}/demo-front/ui.txt && ${GIT} -C ../.links/${id}/demo-front add -A && ${GIT} -C ../.links/${id}/demo-front commit -qm front` }));
    assert.equal(r.code, 0, r.err + r.out);
    waitDone(id);
    assert.equal(gitOut(lw(id), 'rev-parse', '--abbrev-ref', 'HEAD'), 'n/both');
    assert.equal(readFileSync(join(hubHome, 'runs', id, 'links'), 'utf8'), `demo-front\t${lw(id)}\n`);
    const role = readFileSync(join(hubHome, 'runs', id, 'role.md'), 'utf8');
    assert.match(role, /## Dépôts liés du projet \(à modifier aussi\)/); assert.ok(role.includes(`- demo-front : ${lw(id)}`)); assert.match(role, /même branche n\/both/);
    const call = stubCalls(sb).find(c => c.cwd.endsWith(id))!;
    assert.equal(call.args[call.args.indexOf('--add-dir') + 1], lw(id));
    assert.equal(readFileSync(join(lw(id), 'ui.txt'), 'utf8'), 'front\n');
  });

  it('machine sans accès à la VM Docker: un projet à conteneurs le dit à l\'agent (le hub lance l\'application, jamais de clé à demander)', () => {
    const role = (id: string) => readFileSync(join(hubHome, 'runs', id, 'role.md'), 'utf8');
    const go = (n: string, o: Record<string, unknown>) => { const id = ID(n); const r = ssh(`start ${id}`, task({ branch: 'n/ctr', links: [], ...o })); assert.equal(r.code, 0, r.err + r.out); waitDone(id); return id; };
    const a = go('dk1', { prompt: 'STUB write compose.yaml services: {}\nSTUB commit pile' });
    assert.doesNotMatch(role(a), /## Docker/, 'aucun conteneur dans ce projet: rien à dire');
    ssh(`cleanup ${a}`);
    const b = go('dk2', { prompt: 'x' });
    assert.match(role(b), /## Docker : pas sur cette machine[\s\S]*La prochaine relecture la relance[\s\S]*ne demande jamais un accès, une clé SSH/);
    ssh(`cleanup ${b}`);
    // l'accès donné par le hub: la consigne de la VM partagée, et plus celle-là
    mkdirSync(join(hubHome, 'docker'), { recursive: true }); writeFileSync(join(hubHome, 'docker', 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=vm.test\n');
    try {
      const c = go('dk3', { prompt: 'x' });
      assert.match(role(c), /## Docker \(VM partagée\)[\s\S]*c'est le hub qui la construit et la lance/); assert.doesNotMatch(role(c), /Docker : pas sur cette machine/);
    } finally { rmSync(join(hubHome, 'docker'), { recursive: true, force: true }); }
  });

  it('projet à conteneurs ET dépôt lié: le démarrage garde son dossier de run (la reprise d\'une session aussi)', () => {
    // la réponse trouvée au 1er dossier laissait « cut » (dépôts liés) écrire dans un tube fermé: son échec effaçait le run
    const id = ID('dk4'); const r = ssh(`start ${id}`, task({ branch: 'n/ctr2', prompt: 'STUB write Dockerfile FROM scratch\nSTUB commit image' }));
    assert.equal(r.code, 0, r.err + r.out); waitDone(id);
    for (const n of ['dk5', 'dk6', 'dk7']) {
      const b = ssh(`start ${ID(n)}`, task({ branch: 'n/ctr2', wt_of: id })); assert.equal(b.code, 0, b.err + b.out);
      assert.ok(existsSync(join(hubHome, 'runs', ID(n), 'task.json'))); waitDone(ID(n));
      const role = readFileSync(join(hubHome, 'runs', ID(n), 'role.md'), 'utf8');
      assert.match(role, /## Docker : pas sur cette machine/); assert.match(role, /## Dépôts liés du projet/);
    }
    // un start qui échoue pour de bon ne laisse toujours rien
    const ko = ID('dk8'); const f = ssh(`start ${ko}`, task({ repo: 'absent', links: [] })); assert.notEqual(f.code, 0);
    assert.ok(!existsSync(join(hubHome, 'runs', ko)));
  });

  it('push: la branche part dans le dépôt du projet ET dans le dépôt lié qui a des commits', () => {
    const id = ID('ln1');
    const r = ssh(`push ${id}`); assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out.split('\n').pop()!), { pushed: true, links: ['demo-front'] });
    assert.equal(gitOut(sb.origin('demo'), 'show', 'n/both:api.txt'), 'back');
    assert.equal(gitOut(sb.origin('demo-front'), 'show', 'n/both:ui.txt'), 'front');
  });

  it('push: un dépôt lié que la tâche n\'a pas touché ne reçoit pas de branche vide', () => {
    const id = ID('ln2');
    assert.equal(ssh(`start ${id}`, task({ branch: 'n/back-only', prompt: 'STUB write a.txt 1\nSTUB commit a' })).code, 0);
    waitDone(id);
    const r = ssh(`push ${id}`); assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out.split('\n').pop()!), { pushed: true });
    assert.ok(onOrigin('demo', 'n/back-only')); assert.ok(!onOrigin('demo-front', 'n/back-only'));
  });

  it('commit depuis le hub: chaque dépôt de l\'espace, le même message, ce que chacun a enregistré', () => {
    const id = ID('ln2');
    writeFileSync(join(work, '.wt', id, 'b.txt'), '2'); writeFileSync(join(lw(id), 'c.txt'), '3');
    const r = ssh(`commit ${id}`, 'deux dépôts'); assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.equal(j.committed, true); assert.deepEqual(j.repos.map((x: any) => [x.repo, x.committed]), [['demo', true], ['demo-front', true]]);
    assert.equal(j.sha, j.repos[0].sha);
    assert.equal(gitOut(lw(id), 'log', '-1', '--format=%s'), 'deux dépôts');
    // rien de neuf: « rien à enregistrer », pour chacun
    const again = JSON.parse(ssh(`commit ${id}`, 'encore').out);
    assert.deepEqual(again, { committed: false, sha: null, repos: [{ repo: 'demo', committed: false, sha: null }, { repo: 'demo-front', committed: false, sha: null }], reason: 'rien à enregistrer' });
    // conflit laissé dans le dépôt lié: rien n'est commité, nulle part
    writeFileSync(join(work, '.wt', id, 'd.txt'), '4');
    writeFileSync(join(gitOut(lw(id), 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'), gitOut(lw(id), 'rev-parse', 'HEAD') + '\n');
    const ko = ssh(`commit ${id}`, 'non'); assert.equal(ko.code, 3); assert.match(ko.err, /dépôt lié demo-front/);
    assert.match(gitOut(join(work, '.wt', id), 'status', '--porcelain'), /d\.txt/, 'le dépôt du projet n\'a rien commité non plus');
    rmSync(join(gitOut(lw(id), 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'));
  });

  it('testeur (copie détachée): la branche du dépôt lié si elle existe, sinon sa base telle quelle', () => {
    const a = ID('ln3');
    assert.equal(ssh(`start ${a}`, task({ branch: 'n/both', detach: true, prompt: `STUB require ../.links/${a}/demo-front/ui.txt` })).code, 0);
    waitDone(a);
    assert.match(ssh(`tail ${a} 0`).out, /fichier présent/);
    assert.equal(spawnSync('git', ['-C', lw(a), 'symbolic-ref', '-q', 'HEAD']).status, 1, 'détaché');
    const b = ID('ln4');
    assert.equal(ssh(`start ${b}`, task({ branch: 'n/back-only', detach: true, prompt: 'STUB say ok' })).code, 0, 'branche absente du dépôt lié: pas un refus');
    waitDone(b);
    assert.equal(gitOut(lw(b), 'rev-parse', 'HEAD'), gitOut(sb.origin('demo-front'), 'rev-parse', 'main'));
    // une copie détachée: rien à commiter ni à pousser d'ici
    assert.equal(ssh(`commit ${b}`, 'x').code, 3);
    assert.deepEqual(JSON.parse(ssh(`push ${b}`).out.split('\n').pop()!), { pushed: true });
  });

  it('reprise (wt_of): les mêmes dépôts liés que son worktree', () => {
    const id = ID('ln5');
    assert.equal(ssh(`start ${id}`, task({ wt_of: ID('ln1'), links: [], branch: 'n/both', prompt: 'STUB say suite' })).code, 0);
    waitDone(id);
    assert.equal(readFileSync(join(hubHome, 'runs', id, 'links'), 'utf8'), `demo-front\t${lw(ID('ln1'))}\n`);
  });

  it('cleanup: les worktrees des dépôts liés partent avec celui du run', () => {
    for (const id of [ID('ln3'), ID('ln4')]) {
      assert.match(ssh(`cleanup ${id}`).out, /cleaned/);
      assert.ok(!existsSync(lw(id))); assert.ok(!existsSync(join(work, '.wt', '.links', id)));
      assert.doesNotMatch(gitOut(sb.work('dev', 'demo-front'), 'worktree', 'list'), new RegExp(id));
    }
  });

  it('dépôt lié absent de la machine ou invalide: refus clair, rien ne reste', () => {
    for (const [links, re] of [[['inconnu'], /depot lie inconnu absent sur cette machine/], [['../x'], /depot lie invalide/], [['demo'], /depot lie invalide/], [['a', 'b', 'c', 'd', 'e', 'f'], /trop de depots lies/]] as const) {
      const id = ID(`lnko${String(links.length)}${links[0]!.length}`);
      const r = ssh(`start ${id}`, task({ links, branch: 'n/ko' }));
      assert.equal(r.code, 65, JSON.stringify(links)); assert.match(r.out, re);
      assert.ok(!existsSync(join(hubHome, 'runs', id)));
    }
  });

  it('fusion d\'équipe: les branches des devs fusionnées aussi dans le dépôt lié (absente = pas touchée, pas un conflit)', () => {
    // deux devs: t1 change le back et le front, t2 seulement le back
    const t1 = ID('lnt1'); const t2 = ID('lnt2');
    ssh(`start ${t1}`, task({ branch: 'n/team-t1', prompt: `STUB write t1.txt 1\nSTUB commit t1\nSTUB bash echo t1 > ../.links/${t1}/demo-front/t1.txt && ${GIT} -C ../.links/${t1}/demo-front add -A && ${GIT} -C ../.links/${t1}/demo-front commit -qm t1` }));
    ssh(`start ${t2}`, task({ branch: 'n/team-t2', prompt: 'STUB write t2.txt 2\nSTUB commit t2' }));
    waitDone(t1); waitDone(t2);
    assert.equal(ssh(`push ${t1}`).code, 0); assert.equal(ssh(`push ${t2}`).code, 0);
    // le worktree du workflow (n/team), puis la fusion dans ce worktree
    const w = ID('lnwf');
    assert.equal(ssh(`start ${w}`, task({ branch: 'n/team', prompt: 'STUB say prêt' })).code, 0); waitDone(w);
    const m = ID('lnmg');
    const r = ssh(`start ${m}`, JSON.stringify({ kind: 'script', script: 'merge', repo: 'demo', branch: 'n/team', base: 'main', wt_of: w, detach: false, prompt: '', args: ['n/team-t1', 'n/team-t2'] }));
    assert.equal(r.code, 0, r.err + r.out); waitDone(m);
    const v = JSON.parse(readFileSync(join(work, '.wt', w, '.hub', 'verdict.json'), 'utf8'));
    assert.equal(v.verdict, 'pass', JSON.stringify(v));
    assert.deepEqual(v.merged, ['n/team-t1', 'n/team-t2', 'demo-front: n/team-t1']);
    assert.ok(existsSync(join(lw(w), 't1.txt')), 'le front de t1 est dans le front du workflow');
    assert.equal(ssh(`push ${m}`).code, 0);
    assert.equal(gitOut(sb.origin('demo-front'), 'show', 'n/team:t1.txt'), 't1');
  });

  it('repo-remove d\'un dépôt lié: ses worktrees de sessions ($WORK/.wt/.links) partent avec lui', () => {
    const id = ID('ln1'); assert.ok(existsSync(lw(id)));
    const chk = JSON.parse(ssh('repo-check demo-front').out); assert.equal(chk.others, 0, 'ses worktrees sont reconnus comme ceux du hub');
    const r = JSON.parse(ssh('repo-remove demo-front').out);
    assert.equal(r.state, 'removed'); assert.equal(r.skipped, 0); assert.ok(r.worktrees >= 1);
    assert.ok(!existsSync(lw(id))); assert.ok(!existsSync(join(work, '.wt', '.links', id)), 'dossier de session vide retiré');
    assert.ok(existsSync(join(work, '.wt', id)), 'le worktree du dépôt du projet reste');
  });
});

describe('dépôts liés: réglages du projet (team.yml)', () => {
  let sb: Sandbox;
  before(() => { sb = buildSandbox(); });
  after(() => { rmSync(sb.root, { recursive: true, force: true }); });
  const nodes = () => loadNodes(sb.brains);
  const file = () => join(sb.brains, 'projects', 'demo', 'team.yml');

  it('un team.yml avec seulement des dépôts liés: l\'équipe reste celle par défaut (exists=false)', () => {
    mkdirSync(join(sb.brains, 'projects', 'demo'), { recursive: true });
    writeFileSync(file(), 'links:\n  - acme/demo-front\n  - { repo: acme/demo-admin }\n  - pas-un-slug\n  - acme/demo\n  - autre/demo-front\n  - acme/../x\n');
    const c = readProjectConf(sb.brains, 'demo', nodes());
    assert.equal(c.exists, false);
    assert.deepEqual(c.links, [{ name: 'demo-front', slug: 'acme/demo-front' }, { name: 'demo-admin', slug: 'acme/demo-admin' }], 'invalides, le projet lui-même et les doublons écartés');
  });

  it('validateLinks: format, le projet lui-même, même dossier, 5 au plus', () => {
    assert.deepEqual(validateLinks(['acme/front', { slug: 'acme/admin' }, ''], 'demo'), { links: [{ name: 'front', slug: 'acme/front' }, { name: 'admin', slug: 'acme/admin' }], errors: [] });
    const v = validateLinks(['front', 'acme/Demo', 'acme/x', 'b/X', 'acme/a..b'], 'demo');
    assert.equal(v.errors.length, 4, v.errors.join('\n'));
    assert.match(v.errors.join('\n'), /attendu propriétaire\/nom/); assert.match(v.errors.join('\n'), /dépôt du projet lui-même/); assert.match(v.errors.join('\n'), /même dossier/);
    assert.match(validateLinks(['a/1', 'a/2', 'a/3', 'a/4', 'a/5', 'a/6'], 'demo').errors[0]!, /5 dépôts liés au plus/);
    assert.match(validateLinks('acme/front', 'demo').errors[0]!, /une liste/);
  });

  it('writeProjectLinks garde le reste du fichier (commentaires compris); sans dépôt lié, la clé disparaît', () => {
    writeFileSync(file(), '# mes notes\nworkflow: demo/feature.yml   # par défaut\ndev: { workers: 1 }\n');
    writeProjectLinks(sb.brains, 'demo', [{ name: 'demo-front', slug: 'acme/demo-front' }]);
    const t = readFileSync(file(), 'utf8');
    assert.match(t, /^# mes notes$/m); assert.match(t, /# par défaut/); assert.match(t, /workers: 1/); assert.match(t, /links:\n {2}- acme\/demo-front/);
    const c = readProjectConf(sb.brains, 'demo', nodes()); assert.equal(c.exists, true); assert.equal(c.dev.workers, 1); assert.deepEqual(c.links.map(l => l.name), ['demo-front']);
    writeProjectLinks(sb.brains, 'demo', []);
    assert.doesNotMatch(readFileSync(file(), 'utf8'), /links/);
    rmSync(file()); writeProjectLinks(sb.brains, 'demo', [{ name: 'x', slug: 'a/x' }]);
    assert.equal(readProjectConf(sb.brains, 'demo', nodes()).exists, false, 'nouveau fichier: seulement les dépôts liés');
  });

  it('validateProjectConf: les dépôts liés passent avec le reste, leurs erreurs aussi', () => {
    const ctx = { nodes: nodes(), roles: new Set(['build', 'qa', 'security', 'manager', 'architect']), mcp: new Set<string>(), pipelines: [] };
    assert.deepEqual(validateProjectConf({ links: ['acme/demo-front'] }, 'demo', ctx).conf!.links, [{ name: 'demo-front', slug: 'acme/demo-front' }]);
    assert.match(validateProjectConf({ links: ['nope'] }, 'demo', ctx).errors.join(), /Dépôt lié « nope »/);
  });
});

describe('dépôts liés: API du hub et tâches envoyées aux machines', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ repos: ['demo', 'demo-front'] });
    server = createServerFor(t.hub);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, j: await r.json() as any }; };

  it('PUT /links: enregistrés dans team.yml sans régler l\'équipe; refus clair d\'un dépôt invalide', async () => {
    const bad = await call('PUT', '/api/projects/demo/links', { links: ['pas un slug'] });
    assert.equal(bad.status, 422); assert.match(bad.j.errors[0], /attendu propriétaire\/nom/);
    const r = await call('PUT', '/api/projects/demo/links', { links: ['acme/demo-front'] });
    assert.equal(r.status, 200, JSON.stringify(r.j)); assert.deepEqual(r.j.links, [{ name: 'demo-front', slug: 'acme/demo-front' }]);
    const s = await call('GET', '/api/projects/demo/settings');
    assert.equal(s.j.conf.exists, false); assert.deepEqual(s.j.conf.links, [{ name: 'demo-front', slug: 'acme/demo-front' }]);
  });

  it('GET /api/state et /api/projects: les dépôts liés de chaque projet', async () => {
    const st = await call('GET', '/api/state');
    assert.deepEqual(st.j.links, { demo: [{ name: 'demo-front', slug: 'acme/demo-front' }] });
    const list = (await call('GET', '/api/projects')).j as any[];
    assert.deepEqual(list.find(p => p.name === 'demo').links, [{ name: 'demo-front', slug: 'acme/demo-front' }]);
  });

  it('réglages enregistrés sans « links » (page qui ne les montre pas): les dépôts liés restent', async () => {
    const s = (await call('GET', '/api/projects/demo/settings')).j;
    const { links: _l, ...rest } = s.conf;
    const r = await call('PUT', '/api/projects/demo/settings', rest);
    assert.equal(r.status, 200, JSON.stringify(r.j)); assert.deepEqual(r.j.conf.links.map((l: any) => l.name), ['demo-front']);
    const r2 = await call('PUT', '/api/projects/demo/settings', { ...rest, links: [] });
    assert.deepEqual(r2.j.conf.links, [], 'une liste vide les retire');
    await call('PUT', '/api/projects/demo/links', { links: ['acme/demo-front'] });
  });

  it('un run du projet reçoit ses dépôts liés: la machine crée le worktree du front sur la même branche', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say ok', { branch: 'n/hub-links' }) });
    await waitFor(() => ['done', 'failed'].includes(t.hub.runs.get(id)?.state ?? '') && t.hub.runs.get(id), 20_000, 'run fini');
    assert.equal(t.hub.runs.get(id)!.state, 'done', t.hub.runs.get(id)!.note ?? '');
    const node = loadNodes(t.sb.brains)[0]!;
    const sent = JSON.parse(readFileSync(join(node.local!.hub_home, 'runs', id, 'task.json'), 'utf8'));
    assert.deepEqual(sent.links, ['demo-front']);
    assert.equal(gitOut(join(node.local!.work_home, '.wt', '.links', id, 'demo-front'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'n/hub-links');
  });

  it('un run d\'un autre dépôt (ou d\'un projet sans dépôt lié) n\'en reçoit pas', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say ok', { repo: 'demo-front', branch: 'n/front-seul' }) });
    await waitFor(() => ['done', 'failed'].includes(t.hub.runs.get(id)?.state ?? '') && t.hub.runs.get(id), 20_000, 'run fini');
    const node = loadNodes(t.sb.brains)[0]!;
    assert.equal(JSON.parse(readFileSync(join(node.local!.hub_home, 'runs', id, 'task.json'), 'utf8')).links, undefined);
  });

  it('push et pull request d\'une tâche: le dépôt du projet puis chaque dépôt lié (un dépôt sans la branche est passé)', async () => {
    // la tâche: une branche travaillée dans le back et le front
    const tk = t.hub.tasks.create('demo', { title: 'Login' });
    const br = 'n/task-both';
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB write login.txt back\nSTUB commit back', { branch: br }) });
    await waitFor(() => ['done', 'failed'].includes(t.hub.runs.get(id)?.state ?? '') && t.hub.runs.get(id), 20_000, 'run fini');
    const node = loadNodes(t.sb.brains)[0]!; const front = join(node.local!.work_home, '.wt', '.links', id, 'demo-front');
    writeFileSync(join(front, 'login.txt'), 'f\n'); spawnSync('bash', ['-c', `${GIT} -C '${front}' add -A && ${GIT} -C '${front}' commit -qm front`]);
    t.hub.tasks.update(tk.id, { branch: br });
    const p = await call('POST', `/api/tasks/${tk.id}/push`, {});
    assert.equal(p.status, 200, JSON.stringify(p.j));
    assert.deepEqual(p.j.repos.map((x: any) => [x.repo, !!x.pushed]), [['demo', true], ['demo-front', true]]);
    assert.equal(gitOut(t.sb.origin('demo-front'), 'show', `${br}:login.txt`), 'f');
    // une branche que le front n'a pas: passé, pas une erreur
    const tk2 = t.hub.tasks.create('demo', { title: 'Back seul' });
    const id2 = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB write b.txt 1\nSTUB commit b', { branch: 'n/task-back' }) });
    await waitFor(() => ['done', 'failed'].includes(t.hub.runs.get(id2)?.state ?? '') && t.hub.runs.get(id2), 20_000, 'run fini');
    t.hub.tasks.update(tk2.id, { branch: 'n/task-back' });
    const p2 = await call('POST', `/api/tasks/${tk2.id}/push`, {});
    assert.equal(p2.status, 200, JSON.stringify(p2.j));
    assert.deepEqual(p2.j.repos.map((x: any) => [x.repo, x.pushed ? 'pushed' : x.skipped ? 'skipped' : x.error]), [['demo', 'pushed'], ['demo-front', 'skipped']]);
    // pull request: le faux gh répond pour chaque dépôt qui a la branche
    mkdirSync(join(t.sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(t.sb.stubState, 'gh', 'hosts'), 'token');
    const pr = await call('POST', `/api/tasks/${tk.id}/pr`, { title: 'Login' });
    assert.equal(pr.status, 200, JSON.stringify(pr.j));
    assert.deepEqual(pr.j.repos.map((x: any) => [x.repo, x.url]), [['demo', 'https://github.com/octo-stub/demo/pull/1'], ['demo-front', 'https://github.com/octo-stub/demo/pull/1']]);
    assert.equal(readFileSync(join(t.sb.stubState, 'gh', 'pr-calls'), 'utf8').match(/^pr create --head n\/task-both /gm)?.length, 2, 'une pull request dans chaque dépôt');
    const act = t.hub.tasks.activity(tk.id).items.filter((x: any) => x.event === 'pr');
    assert.deepEqual(act.map((x: any) => [x.text, x.by]), [['Pull requests : demo https://github.com/octo-stub/demo/pull/1 · demo-front https://github.com/octo-stub/demo/pull/1', 'toi']]);
  });

  it('livraison (ship) après la relecture validée: une pull request dans le dépôt du projet ET dans le dépôt lié, leurs liens dans la tâche', async () => {
    mkdirSync(join(t.sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(t.sb.stubState, 'gh', 'hosts'), 'token');
    const calls = join(t.sb.stubState, 'gh', 'pr-calls'); const before = existsSync(calls) ? readFileSync(calls, 'utf8').length : 0;
    // le dev change le back et le front (le dépôt lié est à côté de son worktree, sur la même branche)
    const front = 'd=../.links/$(basename $PWD)/demo-front; echo f > $d/ship.txt; git -C $d add -A; git -C $d commit -qm front';
    const id = await t.hub.engine.start(`
name: t-ship-links
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write ship.txt b\\nSTUB commit back\\nSTUB bash ${front}" }
  - { id: review, type: gate, preview: false }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
  - { id: e_review, from: build, to: review }
  - { id: e_ship, from: review, to: ship, when: ok }
`, 'Connexion des deux côtés');
    const g = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, id), 30_000, 'relecture');
    const br = t.hub.db.get<{ branch: string }>('SELECT branch FROM pipeline_runs WHERE id=?', id)!.branch;
    assert.equal(gitOut(t.sb.origin('demo-front'), 'show', `${br}:ship.txt`), 'f', 'le front est poussé sur la même branche');
    assert.ok(!existsSync(calls) || readFileSync(calls, 'utf8').length === before, 'rien avant ta validation');
    // pendant ta relecture, un autre a fusionné dans la base du front: sa branche la prend avant la livraison
    const o = join(t.sb.root, 'autre-front'); execFileSync('git', ['clone', '-q', '-b', 'main', t.sb.origin('demo-front'), o], { stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'autre'], { cwd: o }); execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: o, stdio: 'pipe' });
    await t.hub.engine.decideGate(g.id, 'ok', '');
    await waitFor(() => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)?.state === 'done', 30_000, 'workflow terminé');
    gitOut(t.sb.origin('demo-front'), 'merge-base', '--is-ancestor', 'main', br);
    const card = t.hub.tasks.cardOf(id)!;
    const made = readFileSync(calls, 'utf8').slice(before);
    assert.equal(made.match(new RegExp(`^pr create --head ${br} --base main --title ${card.key} Connexion des deux côtés `, 'gm'))?.length, 2, 'une pull request dans le back et une dans le front');
    const act = t.hub.tasks.activity(card.id).items.filter((x: any) => x.event === 'pr');
    assert.deepEqual(act.map((x: any) => [x.text, x.by]), [['Pull requests : demo https://github.com/octo-stub/demo/pull/1 · demo-front https://github.com/octo-stub/demo/pull/1', 'workflow']]);
  });
});
