// Supprimer un projet: ce qui serait perdu (delete-check), les refus (confirmation, sessions en cours), la suppression
// (Brains commités, rôles, tâches, copies et worktrees de chaque serveur, origine intacte), un serveur hors ligne (en
// attente, puis supprimée à son retour), le projet ajouté de nouveau, et les pages qui marchent encore avec l'historique.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServerFor } from '../src/server.ts';
import { readPipeline } from '../src/brains.ts';
import { projectDeleter, type ProjectDeleter } from '../src/projectdel.ts';
import { LocalTransport, REPO_CHECK_MS, REPO_REMOVE_MS, timeoutFor } from '../src/transport.ts';
import { STEPS } from '../src/setup.ts';
import { makeHub, waitFor, agentTask, settle, type TestHub } from './helpers.ts';
import type { NodeConf } from '../src/types.ts';

// git du test (et des publications du hub) isolé de la configuration de la machine qui le fait tourner
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'hub-test', GIT_AUTHOR_EMAIL: 'hub@example.test',
  GIT_COMMITTER_NAME: 'hub-test', GIT_COMMITTER_EMAIL: 'hub@example.test', GIT_TERMINAL_PROMPT: '0' });
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();

describe('suppression d\'un projet', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>; let brainsOrigin = '';
  let originRefs = ''; let cancelled = ''; let offline = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const ok = async (method: string, path: string, body?: unknown) => { const r = await call(method, path, body); assert.ok(r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const projects = async () => ((await ok('GET', '/api/projects')) as { name: string }[]).map(p => p.name);
  const work = (n: string, p: string) => t.sb.work(n, p);
  const wt = (n: string, id: string) => join(t.sb.root, 'nodes', n, 'work', '.wt', id);
  const roleRepos = () => JSON.parse(readFileSync(join(t.sb.brains, 'global', 'claude', 'roles', 'build.json'), 'utf8')).repos;

  before(async () => {
    t = makeHub({ nodes: [{ id: 'n1', caps: ['build', 'qa', 'architect'], max_parallel: 2 }, { id: 'n2', caps: ['build'], max_parallel: 2 }], repos: ['demo', 'other'] });
    const b = t.sb.brains;
    // Brains: un vrai dépôt Git avec son origine (les machines le reçoivent par push), un projet « other » à côté
    mkdirSync(join(b, 'projects', 'demo', 'journal'), { recursive: true }); mkdirSync(join(b, 'projects', 'other'), { recursive: true });
    writeFileSync(join(b, 'projects', 'demo', 'notes.md'), '# Notes du projet demo\n\nà garder dans l\'historique\n');
    writeFileSync(join(b, 'projects', 'demo', 'context.md'), '# Contexte du projet demo\n');
    writeFileSync(join(b, 'projects', 'demo', 'journal', '2026-01-01-r_old.md'), '# Run r_old\n');
    writeFileSync(join(b, 'projects', 'other', 'notes.md'), '# Notes du projet other\n');
    writeFileSync(join(b, 'global', 'claude', 'roles', 'build.json'), JSON.stringify({ skills: [], repos: ['demo', 'other'] }, null, 2) + '\n');
    brainsOrigin = join(t.sb.root, 'brains-origin.git');
    git(t.sb.root, 'init', '-q', '--bare', '-b', 'main', brainsOrigin);
    git(b, 'init', '-q', '-b', 'main'); git(b, 'add', '-A'); git(b, 'commit', '-q', '-m', 'brains'); git(b, 'remote', 'add', 'origin', brainsOrigin); git(b, 'push', '-q', 'origin', 'main');
    t.hub.reload();
    // n1: une branche locale jamais poussée, et l'espace de travail d'un agent avec un commit et un fichier pas commité
    git(work('n1', 'demo'), 'checkout', '-q', '-b', 'hub/local-x'); writeFileSync(join(work('n1', 'demo'), 'x.txt'), 'x\n');
    git(work('n1', 'demo'), 'add', '-A'); git(work('n1', 'demo'), 'commit', '-q', '-m', 'x'); git(work('n1', 'demo'), 'checkout', '-q', 'main');
    git(work('n1', 'demo'), 'worktree', 'add', '-q', '-b', 'hub/wt-y', wt('n1', 'r_testwt0001'), 'origin/main');
    writeFileSync(join(wt('n1', 'r_testwt0001'), 'y.txt'), 'y\n'); git(wt('n1', 'r_testwt0001'), 'add', '-A'); git(wt('n1', 'r_testwt0001'), 'commit', '-q', '-m', 'y');
    writeFileSync(join(wt('n1', 'r_testwt0001'), 'brouillon.txt'), 'pas commité\n');
    originRefs = git(t.sb.origin('demo'), 'for-each-ref', '--format=%(refname) %(objectname)');
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    // serveur « hors ligne » à la demande: la connexion échoue comme un ssh qui ne répond pas
    const tr = t.hub.transport; const exec = tr.exec.bind(tr);
    tr.exec = async (n: NodeConf, cmd: string, stdin?: string) => { if (n.id === offline) throw new Error(`ssh: connect to host ${n.id}: Connection refused`); return exec(n, cmd, stdin); };
    for (const n of ['n1', 'n2']) await t.hub.runs.health(n);
    for (const title of ['Page contact', 'Formulaire']) await ok('POST', '/api/tasks', { project: 'demo', title });
  });
  after(async () => { await close?.(); await t?.close(); });

  it('delete-check: tâches, workflows, Brains, rôles, copies, branches pas poussées et fichiers pas commités', async () => {
    const c = await ok('GET', '/api/projects/demo/delete-check');
    assert.equal(c.tasks, 2);
    assert.deepEqual([...c.workflows].sort(), ['demo/feature-standard.yml', 'demo/team-feature.yml']);
    assert.ok(c.brainsFiles >= 5, `fichiers des Brains: ${c.brainsFiles}`);
    assert.equal(c.brains.notes, true); assert.equal(c.brains.context, true); assert.equal(c.brains.journal, 1);
    assert.match(String(c.brains.head), /^[0-9a-f]{7,}$/, 'commit actuel des Brains (l\'historique le garde)');
    assert.deepEqual(c.roles, ['build']);
    assert.deepEqual(c.active, []);
    const n1 = c.nodes.find((n: any) => n.node === 'n1'); const n2 = c.nodes.find((n: any) => n.node === 'n2');
    assert.ok(n1 && n2, JSON.stringify(c.nodes));
    assert.equal(n1.online, true); assert.equal(n1.hasRepo, true); assert.equal(n1.worktrees, 1);
    assert.deepEqual(n1.unpushed.map((u: any) => `${u.branch}+${u.ahead}`).sort(), ['hub/local-x+1', 'hub/wt-y+1']);
    assert.deepEqual(n1.dirty, [{ name: 'r_testwt0001', branch: 'hub/wt-y', files: 1 }]);
    assert.deepEqual([n2.hasRepo, n2.unpushed, n2.dirty, n2.worktrees], [true, [], [], 0]);
    assert.equal(c.removed, null);
  });

  it('400 si la confirmation ne correspond pas exactement: rien n\'est supprimé', async () => {
    for (const body of [{ confirm: 'Demo' }, { confirm: ' demo' }, {}]) {
      const r = await call('DELETE', '/api/projects/demo', body);
      assert.equal(r.status, 400, JSON.stringify(r.body)); assert.match(r.body.error, /confirmation/);
    }
    const r = await fetch(`${base}/api/projects/demo`, { method: 'DELETE' });       // sans JSON: refusé avant tout
    assert.equal(r.status, 415);
    assert.ok(existsSync(join(t.sb.brains, 'projects', 'demo', 'notes.md')));
    assert.ok((await projects()).includes('demo'));
  });

  it('409 tant qu\'une session du projet travaille, avec la liste; libre une fois arrêtée', async () => {
    const id = t.hub.runs.launch({ nodeId: 'n1', task: agentTask('STUB sleep 30', { repo: 'demo' }) }); cancelled = id;
    await waitFor(() => t.hub.runs.get(id)?.state === 'running', 15_000, 'session en cours');
    const c = await ok('GET', '/api/projects/demo/delete-check');
    assert.deepEqual(c.active.map((a: any) => [a.id, a.kind]), [[id, 'run']]);
    assert.match(c.active[0].label, /Session build · n1 · en cours/);
    // ?only=active: seulement ce qui bloque (sans interroger les serveurs), pour suivre « Tout arrêter »
    const light = await ok('GET', '/api/projects/demo/delete-check?only=active');
    assert.deepEqual(Object.keys(light), ['active']); assert.deepEqual(light.active.map((a: any) => a.id), [id]);
    const r = await call('DELETE', '/api/projects/demo', { confirm: 'demo' });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /^Arrête d'abord : Session build/);
    assert.deepEqual(r.body.active.map((a: any) => a.id), [id]);
    assert.ok(existsSync(work('n1', 'demo')), 'rien n\'a bougé');
    await ok('POST', `/api/runs/${id}/cancel`, {});
    await waitFor(() => t.hub.runs.get(id)?.state === 'cancelled', 15_000, 'session annulée');
    assert.deepEqual((await ok('GET', '/api/projects/demo/delete-check')).active, []);
  });

  it('supprime tout: Brains commité et poussé, rôles, tâches, copies et worktrees des serveurs; GitHub (origine) intact', async () => {
    const runWt = wt('n1', cancelled);
    const r = await ok('DELETE', '/api/projects/demo', { confirm: 'demo' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.tasks, 2);
    assert.equal(r.workflows.length, 2);
    assert.match(String(r.brains.commit), /^[0-9a-f]{7,}$/); assert.equal(r.brains.pushed, true, JSON.stringify(r.brains));
    assert.deepEqual(r.nodes.map((n: any) => [n.node, n.state]).sort(), [['n1', 'removed'], ['n2', 'removed']]);
    assert.ok(r.steps.every((s: any) => s.state === 'done'), JSON.stringify(r.steps));
    // la liste des projets, les Brains (un commit, poussé), le rôle
    assert.deepEqual(await projects(), ['other']);
    assert.ok(!existsSync(join(t.sb.brains, 'projects', 'demo')));
    assert.equal(git(t.sb.brains, 'log', '-1', '--format=%s'), 'projet demo supprimé');
    assert.equal(git(t.sb.brains, 'status', '--porcelain', '--', 'projects', 'global'), '', 'rien qui reste à publier');
    assert.equal(git(brainsOrigin, 'log', '-1', '--format=%s', 'main'), 'projet demo supprimé');
    assert.match(git(t.sb.brains, 'show', 'HEAD~1:projects/demo/notes.md'), /à garder dans l'historique/, 'l\'historique garde tout');
    assert.deepEqual(roleRepos(), ['other']);
    assert.ok(existsSync(join(t.sb.brains, 'projects', 'other', 'notes.md')), 'l\'autre projet ne bouge pas');
    // tâches
    assert.deepEqual((await ok('GET', '/api/tasks?project=demo')).items, []);
    // copies et espaces de travail de chaque serveur; l'autre projet et l'origine (GitHub) intacts
    for (const n of ['n1', 'n2']) assert.ok(!existsSync(work(n, 'demo')), `copie de ${n}`);
    assert.ok(!existsSync(wt('n1', 'r_testwt0001')) && !existsSync(runWt), 'worktrees supprimés');
    assert.ok(existsSync(join(work('n1', 'other'), '.git')) && existsSync(join(work('n2', 'other'), '.git')));
    assert.equal(git(t.sb.origin('demo'), 'for-each-ref', '--format=%(refname) %(objectname)'), originRefs, 'aucun push, aucune suppression distante');
    // relevés de santé (rafraîchis): plus de copie; un nouveau relevé ne le fait pas revenir
    await t.hub.runs.health('n1');
    const st = await ok('GET', '/api/state');
    for (const n of st.nodes) assert.ok(!Object.keys(JSON.parse(n.last_health ?? '{}').repos ?? {}).includes('demo'), `relevé de ${n.id}`);
    assert.ok(!st.pipelines.some((p: any) => p.project === 'demo'));
    assert.deepEqual(await projects(), ['other']);
  });

  it('les pages marchent encore: l\'historique des sessions du projet supprimé reste', async () => {
    const st = await ok('GET', '/api/state');
    assert.ok(st.runs.some((r: any) => r.id === cancelled && r.repo === 'demo'), 'run gardé dans l\'état');
    assert.ok((await ok('GET', '/api/runs')).some((r: any) => r.id === cancelled), 'liste des runs');
    assert.equal((await ok('GET', `/api/runs/${cancelled}`)).repo, 'demo');
    assert.ok(Array.isArray(await ok('GET', '/api/inbox')));
    await ok('GET', '/api/projects/demo/settings');
    // le changement de projet enregistre le contexte du projet quitté: sans effet, le dossier ne revient pas
    assert.equal((await ok('POST', '/api/projects/demo/memory', { why: 'changement de projet' })).removed, true);
    assert.equal((await call('PUT', '/api/projects/demo/notes', { text: 'x' })).status, 409);
    assert.ok(!existsSync(join(t.sb.brains, 'projects', 'demo')));
    const c = await ok('GET', '/api/projects/demo/delete-check');
    assert.deepEqual(c.removed.pending, []); assert.equal(c.exists, false);
    assert.deepEqual((await ok('GET', '/api/projects/demo/delete-progress')).steps.map((s: any) => s.state), ['done', 'done', 'done', 'done', 'done', 'done']);
  });

  it('serveur hors ligne: sa copie reste « en attente », puis est supprimée à son retour', async () => {
    offline = 'n2'; await t.hub.runs.health('n2').catch(() => {});
    assert.equal(t.hub.db.get<{ state: string }>('SELECT state FROM nodes WHERE id=?', 'n2')?.state, 'down');
    const c = await ok('GET', '/api/projects/other/delete-check');
    const n2 = c.nodes.find((n: any) => n.node === 'n2');
    assert.deepEqual([n2.online, n2.hasRepo], [false, true]); assert.match(n2.error, /hors ligne/);
    const r = await ok('DELETE', '/api/projects/other', { confirm: 'other' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.nodes.map((n: any) => [n.node, n.state]).sort(), [['n1', 'removed'], ['n2', 'pending']]);
    assert.ok(!existsSync(work('n1', 'other')) && existsSync(work('n2', 'other')));
    assert.deepEqual((await ok('GET', '/api/projects/other/delete-check')).removed.pending, ['n2']);
    assert.deepEqual(await projects(), [], 'caché même si une copie reste');
    const st = await ok('GET', '/api/state');
    assert.ok(!Object.keys(JSON.parse(st.nodes.find((n: any) => n.id === 'n2').last_health ?? '{}').repos ?? {}).includes('other'), 'relevé de n2 sans le projet');
    // le serveur revient: le relevé de santé déclenche la suppression de sa copie
    offline = ''; await t.hub.runs.health('n2');
    await waitFor(() => !existsSync(work('n2', 'other')), 20_000, 'copie de n2 supprimée à son retour');
    await waitFor(async () => (await ok('GET', '/api/projects/other/delete-check')).removed.pending.length === 0, 10_000, 'plus rien en attente');
    assert.deepEqual(await projects(), []);
  });

  it('ajouter de nouveau le projet (« Ajouter un projet ») efface la pierre tombale', async () => {
    writeFileSync(join(t.sb.root, 'nodes', 'n1', 'hub', 'owners.allow'), 'acme\n');
    mkdirSync(join(t.sb.root, 'origin', 'acme'), { recursive: true });
    git(t.sb.root, 'clone', '-q', '--bare', t.sb.origin('demo'), join(t.sb.root, 'origin', 'acme', 'demo.git'));
    assert.equal((await ok('POST', '/api/nodes/n1/clone', { name: 'demo', slug: 'acme/demo' })).state, 'cloned');
    assert.equal(t.hub.db.get('SELECT 1 AS x FROM removed_projects WHERE name=?', 'demo'), undefined);
    await ok('POST', '/api/nodes/n1/health', {});
    assert.deepEqual(await projects(), ['demo']);
    assert.ok(existsSync(join(work('n1', 'demo'), 'README.md')));
  });

  it('repo.sh: noms refusés, jamais un lien symbolique, rien hors de $WORK/<projet>', () => {
    const home = join(t.sb.root, 'nodes', 'n2', 'hub'); const w = join(t.sb.root, 'nodes', 'n2', 'work');
    const node = (cmd: string) => spawnSync('bash', [join(home, 'bin', 'entry.sh')], { env: { ...process.env, HUB_HOME: home, WORK_HOME: w, SSH_ORIGINAL_COMMAND: cmd }, encoding: 'utf8' });
    for (const cmd of ['repo-remove ..', 'repo-remove ../x', 'repo-check a/b', 'repo-remove -rf', 'repo-check .hidden', 'repo-remove a b', 'repo-remove']) {
      const r = node(cmd); assert.equal(r.status, 64, `${cmd}: ${r.stdout}${r.stderr}`);
    }
    const victim = join(t.sb.root, 'victim'); mkdirSync(victim, { recursive: true }); writeFileSync(join(victim, 'garde.txt'), 'à garder');
    symlinkSync(victim, join(w, 'lien'));
    // un lien n'est jamais suivi ni supprimé: laissé en place, et la réponse dit pourquoi (le hub ne réessaie pas)
    const r = node('repo-remove lien');
    assert.equal(r.status, 0); assert.equal(JSON.parse(r.stdout).state, 'absent'); assert.match(JSON.parse(r.stdout).kept, /lien symbolique/);
    assert.match(JSON.parse(node('repo-check lien').stdout).kept, /lien symbolique/);
    assert.ok(existsSync(join(victim, 'garde.txt')) && existsSync(join(w, 'lien')));
    mkdirSync(join(w, 'pasgit')); writeFileSync(join(w, 'pasgit', 'f'), 'f');
    assert.equal(JSON.parse(node('repo-check pasgit').stdout).exists, false);
    assert.equal(JSON.parse(node('repo-remove pasgit').stdout).state, 'absent');
    assert.ok(existsSync(join(w, 'pasgit', 'f')), 'un dossier qui n\'est pas un dépôt reste');
    assert.deepEqual(JSON.parse(node('repo-remove absent').stdout), { state: 'absent', worktrees: 0 });
  });
});

// Cas relevés par la relecture: un worktree d'un autre projet pris pour un projet, un serveur lent pris pour un serveur hors
// ligne, deux suppressions en même temps dans les Brains, des modifications pas relues d'un rôle, et ce qui recréait le
// projet après sa suppression.
describe('suppression d\'un projet: cas limites', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>; let brainsOrigin = ''; let deleter: ProjectDeleter; let slow = 0; let offline = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const ok = async (method: string, path: string, body?: unknown) => { const r = await call(method, path, body); assert.ok(r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const projects = async () => ((await ok('GET', '/api/projects')) as { name: string }[]).map(p => p.name);
  const W = () => join(t.sb.root, 'nodes', 'n1', 'work');
  const role = (f: string) => join(t.sb.brains, 'global', 'claude', 'roles', f);
  const logged = (q: string) => t.hub.logs.query({ q, limit: 50 }).map(l => l.text);

  before(async () => {
    t = makeHub({ nodes: [{ id: 'n1', caps: ['build', 'qa'], max_parallel: 3 }], repos: ['demo', 'alpha', 'beta', 'slow', 'other', 'gamma', 'delta'] });
    const b = t.sb.brains;
    for (const p of ['alpha', 'beta']) { mkdirSync(join(b, 'projects', p), { recursive: true }); writeFileSync(join(b, 'projects', p, 'notes.md'), `# Notes du projet ${p}\n`); }
    writeFileSync(role('build.json'), JSON.stringify({ skills: [], repos: ['alpha', 'beta', 'other'] }, null, 2) + '\n');
    writeFileSync(role('qa.json'), JSON.stringify({ skills: [], repos: ['alpha'] }, null, 2) + '\n');
    brainsOrigin = join(t.sb.root, 'brains-origin.git');
    git(t.sb.root, 'init', '-q', '--bare', '-b', 'main', brainsOrigin);
    git(b, 'init', '-q', '-b', 'main'); git(b, 'add', '-A'); git(b, 'commit', '-q', '-m', 'brains'); git(b, 'remote', 'add', 'origin', brainsOrigin); git(b, 'push', '-q', 'origin', 'main');
    t.hub.reload();
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    deleter = projectDeleter(t.hub, null as never);                    // celui du serveur (un seul par hub)
    // serveur lent à la demande (gros dépôt, disque chargé): repo-check répond après « slow » ms, le serveur reste en ligne;
    // ou hors ligne (« offline »)
    const tr = t.hub.transport; const exec = tr.exec.bind(tr);
    tr.exec = async (n: NodeConf, cmd: string, stdin?: string) => {
      if (n.id === offline) throw new Error(`ssh: connect to host ${n.id}: Connection refused`);
      if (slow && cmd.startsWith('repo-check')) await new Promise(r => setTimeout(r, slow));
      return exec(n, cmd, stdin);
    };
    await t.hub.runs.health('n1');
  });
  after(async () => { await close?.(); await t?.close(); });

  it('repo.sh: worktree d\'un autre dépôt laissé en place (et ses espaces de travail), index jamais réécrit, worktree périmé pas compté', () => {
    const home = join(t.sb.root, 'nodes', 'n1', 'hub'); const w = join(t.sb.root, 'w-script'); mkdirSync(join(w, '.wt'), { recursive: true });
    const node = (cmd: string) => {
      const r = spawnSync('bash', [join(home, 'bin', 'entry.sh')], { env: { ...process.env, HUB_HOME: home, WORK_HOME: w, SSH_ORIGINAL_COMMAND: cmd }, encoding: 'utf8' });
      assert.equal(r.status, 0, `${cmd}: ${r.stdout}${r.stderr}`); return JSON.parse(r.stdout.trim().split('\n').pop()!);
    };
    git(t.sb.root, 'clone', '-q', t.sb.origin('other'), join(w, 'other'));
    git(join(w, 'other'), 'worktree', 'add', '-q', '-b', 'hub/agent', join(w, '.wt', 'r_otheragent1'), 'origin/main');
    writeFileSync(join(w, '.wt', 'r_otheragent1', 'wip.txt'), 'travail pas commité\n');
    // « git worktree add ../lnk » fait à la main: health.sh le voit comme un projet (son .git est un fichier)
    git(join(w, 'other'), 'worktree', 'add', '-q', '-b', 'feature', join(w, 'lnk'), 'origin/main');
    const c = node('repo-check lnk');
    assert.equal(c.exists, false); assert.match(c.kept, /worktree/); assert.deepEqual([c.dirty, c.worktrees], [[], 0]);
    const r = node('repo-remove lnk');
    assert.equal(r.state, 'absent'); assert.match(r.kept, /worktree/);
    assert.ok(existsSync(join(w, '.wt', 'r_otheragent1', 'wip.txt')), 'l\'espace de travail de l\'agent de other est intact');
    assert.ok(existsSync(join(w, 'lnk', 'README.md')) && existsSync(join(w, 'other', '.git')));
    // lecture seule: « git status » ne réécrit pas l'index (un agent peut y commiter au même moment)
    const idx = join(w, 'other', '.git', 'index'); const f = join(w, 'other', 'README.md'); const later = new Date(Date.now() + 60_000);
    utimesSync(f, later, later);                                       // stat changé: git status voudrait rafraîchir l'index
    const snap = () => [statSync(idx).mtimeMs, readFileSync(idx).toString('base64')];
    const before = snap(); const all = node('repo-check other');
    assert.deepEqual(snap(), before, 'index pas réécrit');
    assert.deepEqual([all.worktrees, all.others], [2, 1], JSON.stringify(all));              // .wt/r_otheragent1, et lnk hors de .wt
    // worktree périmé (dossier effacé, pas encore « prune »): rien n'y serait perdu, rien ne reste en place
    git(join(w, 'other'), 'worktree', 'add', '-q', '-b', 'hub/stale', join(w, '.wt', 'r_stale00001'), 'origin/main');
    rmSync(join(w, '.wt', 'r_stale00001'), { recursive: true, force: true });
    const s = node('repo-check other');
    assert.deepEqual([s.worktrees, s.others], [2, 1], JSON.stringify(s));
  });

  it('un dossier « other-feature » qui est un worktree de other: pas un projet (health.sh l\'ignore), jamais supprimé, les espaces de travail de other intacts', async () => {
    const w = W();
    git(join(w, 'other'), 'worktree', 'add', '-q', '-b', 'hub/agent', join(w, '.wt', 'r_otheragent2'), 'origin/main');
    writeFileSync(join(w, '.wt', 'r_otheragent2', 'wip.txt'), 'travail pas commité\n');
    git(join(w, 'other'), 'worktree', 'add', '-q', '-b', 'feature', join(w, 'other-feature'), 'origin/main');
    await t.hub.runs.health('n1');
    const health = () => JSON.parse(t.hub.db.get<{ last_health: string }>('SELECT last_health FROM nodes WHERE id=?', 'n1')!.last_health);
    assert.deepEqual([health().repos['other-feature'], health().repos.other], [undefined, 'ok'], 'son .git est un fichier: pas une copie d\'un projet');
    assert.ok(!(await projects()).includes('other-feature'), 'absent de la liste des projets');
    // un serveur aux scripts plus anciens le donne encore comme un projet: sa suppression le laisse en place quand même
    const j = health(); j.repos['other-feature'] = 'ok'; t.hub.db.run('UPDATE nodes SET last_health=? WHERE id=?', JSON.stringify(j), 'n1');
    assert.ok((await projects()).includes('other-feature'));
    const c = await ok('GET', '/api/projects/other-feature/delete-check');
    assert.deepEqual(c.nodes.map((n: any) => [n.node, n.hasRepo, n.dirty.length, n.worktrees]), [['n1', false, 0, 0]], JSON.stringify(c.nodes));
    assert.match(c.nodes[0].kept, /worktree/);
    const r = await ok('DELETE', '/api/projects/other-feature', { confirm: 'other-feature' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.nodes.map((n: any) => [n.node, n.state]), [['n1', 'removed']]); assert.match(r.nodes[0].kept, /worktree/);
    assert.ok(existsSync(join(w, '.wt', 'r_otheragent2', 'wip.txt')), 'l\'espace de travail de l\'agent de other est intact');
    assert.ok(existsSync(join(w, 'other-feature', 'README.md')) && existsSync(join(w, 'other', '.git')));
    const names = await projects(); assert.ok(!names.includes('other-feature') && names.includes('other'), names.join(','));
    assert.deepEqual((await ok('GET', '/api/projects/other-feature/delete-check')).removed.pending, []);
  });

  it('serveur lent: « vérification incomplète » (pas hors ligne); la copie n\'est pas supprimée sans montrer ce qu\'elle ferait perdre', async () => {
    const w = t.sb.work('n1', 'slow');
    git(w, 'checkout', '-q', '-b', 'hub/precious'); writeFileSync(join(w, 'p.txt'), 'x\n'); git(w, 'add', '-A'); git(w, 'commit', '-q', '-m', 'jamais poussé'); git(w, 'checkout', '-q', 'main');
    deleter.timeouts.check = 300; deleter.timeouts.verify = 300; slow = 1200;
    try {
      const c = await ok('GET', '/api/projects/slow/delete-check');
      assert.equal(t.hub.db.get<{ state: string }>('SELECT state FROM nodes WHERE id=?', 'n1')?.state, 'ok');
      const n1 = c.nodes.find((n: any) => n.node === 'n1');
      assert.deepEqual([n1.online, n1.incomplete, n1.hasRepo], [true, true, true], JSON.stringify(n1)); assert.match(n1.error, /délai dépassé/);
      // confirmée quand même: la copie n'est pas supprimée tant que ce qu'elle contient n'est pas connu
      const r = await ok('DELETE', '/api/projects/slow', { confirm: 'slow' });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(r.nodes.map((n: any) => [n.node, n.state]), [['n1', 'pending']]); assert.match(r.nodes[0].error, /vérification incomplète/);
      assert.ok(existsSync(join(w, '.git')) && git(w, 'rev-parse', '--verify', 'refs/heads/hub/precious'), 'la copie et sa branche pas poussée restent');
      assert.ok(!(await projects()).includes('slow'));
      // le serveur répond vite de nouveau, mais la branche n'est toujours pas poussée: copie gardée, Activité le dit
      slow = 0; deleter.timeouts.verify = 60_000; deleter.timeouts.retry = 0;
      await t.hub.runs.health('n1');
      await waitFor(() => logged('copie toujours sur n1').some(x => /slow.*hub\/precious/.test(x)), 20_000, 'copie gardée (travail pas poussé)');
      assert.ok(existsSync(join(w, '.git')));
      assert.deepEqual((await ok('GET', '/api/projects/slow/delete-check')).removed.pending, ['n1']);
      // le travail n'est plus là (poussé, ou retiré à la main): la copie part au prochain relevé
      git(w, 'branch', '-q', '-D', 'hub/precious');
      await t.hub.runs.health('n1');
      await waitFor(() => !existsSync(w), 20_000, 'copie supprimée une fois vérifiée');
      await waitFor(async () => (await ok('GET', '/api/projects/slow/delete-check')).removed.pending.length === 0, 10_000, 'plus rien en attente');
    } finally { slow = 0; Object.assign(deleter.timeouts, { check: 20_000, verify: 60_000, retry: 30_000 }); }
  });

  it('une copie n\'est supprimée que si tout ce qu\'elle ferait perdre a été montré: travail apparu depuis la fenêtre gardé; perte montrée et confirmée supprimée au retour du serveur', async () => {
    // gamma: la fenêtre montre une copie sans rien à perdre, puis une session y laisse un commit pas poussé avant la confirmation
    const w = t.sb.work('n1', 'gamma');
    const c = await ok('GET', '/api/projects/gamma/delete-check');
    assert.deepEqual(c.nodes.map((n: any) => [n.node, n.unpushed.length, n.dirty.length]), [['n1', 0, 0]]);
    git(w, 'checkout', '-q', '-b', 'hub/apres'); writeFileSync(join(w, 'a.txt'), 'x\n'); git(w, 'add', '-A'); git(w, 'commit', '-q', '-m', 'après la fenêtre'); git(w, 'checkout', '-q', 'main');
    const r = await ok('DELETE', '/api/projects/gamma', { confirm: 'gamma' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.nodes.map((n: any) => [n.node, n.state]), [['n1', 'pending']]);
    assert.match(r.nodes[0].error, /sans t'avoir été montré \(1 branche pas poussée \(hub\/apres ↑1\)\)/);
    assert.ok(existsSync(join(w, '.git')) && git(w, 'rev-parse', '--verify', 'refs/heads/hub/apres'), 'copie et branche gardées');
    // delta: la branche pas poussée est montrée puis confirmée, mais le serveur est hors ligne au moment de supprimer
    const d = t.sb.work('n1', 'delta');
    git(d, 'checkout', '-q', '-b', 'hub/vue'); writeFileSync(join(d, 'v.txt'), 'x\n'); git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'montré'); git(d, 'checkout', '-q', 'main');
    const cd = await ok('GET', '/api/projects/delta/delete-check');
    assert.deepEqual(cd.nodes.map((n: any) => n.unpushed), [[{ branch: 'hub/vue', ahead: 1 }]]);
    offline = 'n1';
    try {
      await t.hub.runs.health('n1').catch(() => {});
      assert.equal(t.hub.db.get<{ state: string }>('SELECT state FROM nodes WHERE id=?', 'n1')?.state, 'down');
      const rd = await ok('DELETE', '/api/projects/delta', { confirm: 'delta' });
      assert.deepEqual(rd.nodes.map((n: any) => [n.node, n.state]), [['n1', 'pending']]);
    } finally { offline = ''; }
    // le serveur revient: la perte de delta avait été montrée et confirmée (supprimée); celle de gamma non (gardée)
    deleter.timeouts.retry = 0;
    try {
      await t.hub.runs.health('n1');
      await waitFor(() => !existsSync(d), 20_000, 'copie de delta supprimée au retour du serveur');
      await waitFor(() => logged('copie toujours sur n1').some(x => /gamma.*hub\/apres/.test(x)), 20_000, 'gamma gardée, Activité le dit');
    } finally { deleter.timeouts.retry = 30_000; }
    assert.ok(existsSync(join(w, '.git')), 'gamma toujours là');
    assert.deepEqual((await ok('GET', '/api/projects/gamma/delete-check')).removed.pending, ['n1']);
    assert.deepEqual((await ok('GET', '/api/projects/delta/delete-check')).removed.pending, []);
  });

  it('deux suppressions en même temps (même rôle): chacune commitée et poussée; rien de pas relu n\'est publié', async () => {
    const b = t.sb.brains;
    appendFileSync(role('build.md'), '\nCONSIGNE PAS RELUE : ne pas publier\n');                     // consignes changées à la main
    writeFileSync(role('qa.json'), JSON.stringify({ skills: [], repos: ['alpha'], model: 'brouillon' }, null, 2) + '\n');   // rôle qa modifié, pas publié
    const ca = await ok('GET', '/api/projects/alpha/delete-check'); await ok('GET', '/api/projects/beta/delete-check');
    assert.deepEqual([ca.roles, ca.rolesHeld], [['build', 'qa'], ['qa']]);
    const [ra, rb] = await Promise.all([ok('DELETE', '/api/projects/alpha', { confirm: 'alpha' }), ok('DELETE', '/api/projects/beta', { confirm: 'beta' })]);
    for (const r of [ra, rb]) {
      assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.brains.error, undefined, JSON.stringify(r.brains));
      assert.match(String(r.brains.commit), /^[0-9a-f]{7,}$/); assert.equal(r.brains.pushed, true);
    }
    assert.deepEqual(ra.brains.held, ['qa']); assert.equal(ra.steps.find((x: any) => x.id === 'brains').state, 'warn');
    // les deux suppressions dans l'historique et sur l'origine; plus rien d'elles à publier
    assert.deepEqual(git(brainsOrigin, 'log', '--format=%s', '-2', 'main').split('\n').sort(), ['projet alpha supprimé', 'projet beta supprimé']);
    assert.equal(git(b, 'status', '--porcelain', '--', 'projects', 'global/claude/roles/build.json'), '');
    assert.deepEqual(JSON.parse(git(brainsOrigin, 'show', 'main:global/claude/roles/build.json')).repos, ['other']);
    // jamais publié sans relecture: les consignes de build, ni le rôle qa (son retrait d'alpha attend avec ses modifications)
    assert.ok(!git(brainsOrigin, 'show', 'main:global/claude/roles/build.md').includes('CONSIGNE PAS RELUE'));
    assert.match(git(b, 'status', '--porcelain', '--', 'global/claude/roles/build.md'), /M/);
    assert.deepEqual(JSON.parse(git(brainsOrigin, 'show', 'main:global/claude/roles/qa.json')).repos, ['alpha']);
    assert.deepEqual(JSON.parse(readFileSync(role('qa.json'), 'utf8')), { skills: [], repos: [], model: 'brouillon' });
    assert.ok(!(await projects()).some(p => p === 'alpha' || p === 'beta'));
  });

  it('après la suppression, rien ne recrée le projet: contexte, workflows, tâches, sessions, « À traiter »', async () => {
    const b = t.sb.brains;
    // un vieux workflow du projet (annulé), et une session seule en échec (« À traiter » propose de la relancer)
    const pr = await t.hub.engine.start(readPipeline(b, 'demo/feature-standard.yml'), 'STUB say ok', {});
    await t.hub.engine.cancel(pr);
    const failed = t.hub.runs.launch({ nodeId: 'n1', task: agentTask('STUB exit 1', { repo: 'demo' }) });
    await waitFor(() => ['failed', 'lost'].includes(t.hub.runs.get(failed)?.state ?? ''), 20_000, 'session en échec');
    await waitFor(async () => (await ok('GET', '/api/projects/demo/delete-check?only=active')).active.length === 0, 20_000, 'plus rien d\'actif');
    assert.ok((await ok('GET', '/api/inbox')).some((x: any) => x.runId === failed));
    await ok('GET', '/api/projects/demo/delete-check');
    const r = await ok('DELETE', '/api/projects/demo', { confirm: 'demo' });
    assert.equal(r.ok, true, JSON.stringify(r));
    const gone = () => !existsSync(join(b, 'projects', 'demo'));
    assert.ok(gone());
    // « Annuler » sur le vieux lancement (le canevas le propose encore): le contexte n'est ni réenregistré ni publié
    await ok('POST', `/api/pipeline-runs/${pr}/cancel`, {});
    await new Promise(res => setTimeout(res, 800));
    assert.ok(gone(), 'projects/demo pas recréé'); assert.equal(git(b, 'log', '-1', '--format=%s'), 'projet demo supprimé');
    // tout ce qui lui redonnerait du travail est refusé, avec la raison
    const yaml = git(b, 'show', 'HEAD^:projects/demo/pipelines/feature-standard.yml');
    const refused: [string, string, unknown][] = [
      ['PUT', '/api/pipelines/demo/feature-standard.yml', { yaml }],
      ['POST', '/api/pipelines', { project: 'demo', file: 'nouveau.yml', pipeline: { name: 'nouveau', steps: [] } }],
      ['POST', '/api/tasks', { project: 'demo', title: 'après suppression' }],
      ['POST', '/api/runs', { nodeId: 'n1', repo: 'demo', role: 'build', prompt: 'STUB say hi' }],
      ['POST', `/api/runs/${failed}/retry`, {}],
      ['POST', '/api/pipeline-runs', { pipeline: 'demo/feature-standard.yml', task: 'x' }],
      ['POST', '/api/proposals', { project: 'demo', goal: 'x', mode: 'template' }],
    ];
    for (const [m, path, body] of refused) {
      const x = await call(m, path, body);
      assert.equal(x.status, 409, `${m} ${path} → ${x.status} ${JSON.stringify(x.body)}`); assert.match(x.body.error, /supprimé/);
    }
    assert.ok(gone(), 'rien de recréé dans les Brains');
    const st = await ok('GET', '/api/state');
    assert.ok(!st.pipelines.some((p: any) => p.project === 'demo'));
    assert.ok(!st.inbox.some((x: any) => x.runId === failed), 'plus de « Relancer » pour une session du projet supprimé');
    assert.ok(st.runs.some((x: any) => x.id === failed), 'son historique reste');
    assert.ok(!(await projects()).includes('demo'));
    assert.deepEqual((await ok('GET', '/api/tasks?project=demo')).items, []);
  });

  it('repo-remove a le délai du hub (3 min), pas celui du transport (1 min); trop long: « suppression incomplète » (pas « injoignable »), reprise au relevé suivant', async () => {
    assert.deepEqual([timeoutFor('repo-remove demo', 60_000), timeoutFor('repo-check demo', 5_000), timeoutFor('health', 60_000), timeoutFor('repo-remove demo', 300_000)],
      [REPO_REMOVE_MS, REPO_CHECK_MS, 60_000, 300_000]);
    assert.deepEqual([deleter.timeouts.verify, deleter.timeouts.remove], [REPO_CHECK_MS, REPO_REMOVE_MS], 'le hub et le transport ont les mêmes délais');
    // un vrai transport au délai court (1,5 s), sur une copie des scripts du serveur qui prennent 3 s: la suppression va au
    // bout (elle était coupée: « délai dépassé »), une autre commande est toujours coupée à son délai
    const home = join(t.sb.root, 'slow-hub'); const work = join(t.sb.root, 'slow-work');
    cpSync(join(t.sb.root, 'nodes', 'n1', 'hub', 'bin'), join(home, 'bin'), { recursive: true });
    for (const f of ['repo.sh', 'health.sh']) { const p = join(home, 'bin', f); writeFileSync(p, readFileSync(p, 'utf8').replace('\n', '\nsleep 3\n')); }
    mkdirSync(work, { recursive: true }); git(t.sb.root, 'clone', '-q', t.sb.origin('demo'), join(work, 'lent'));
    const n1 = t.hub.nodes().find(n => n.id === 'n1')!;
    const slowNode: NodeConf = { ...n1, local: { ...n1.local!, hub_home: home, work_home: work } };
    const tr = new LocalTransport(1500);
    const r = await tr.exec(slowNode, 'repo-remove lent');
    assert.equal(r.code, 0, r.stderr); assert.equal(JSON.parse(r.stdout.trim().split('\n').pop()!).state, 'removed');
    assert.ok(!existsSync(join(work, 'lent')));
    await assert.rejects(tr.exec(slowNode, 'health'), /délai dépassé/);
    // côté hub: la suppression d'une copie dure plus que son délai. Le serveur répond (il est en ligne): « incomplète »,
    // pas « injoignable »; elle reprend au relevé suivant
    const w = W(); git(t.sb.root, 'clone', '-q', t.sb.origin('demo'), join(w, 'lourd'));
    const repoSh = join(t.sb.root, 'nodes', 'n1', 'hub', 'bin', 'repo.sh'); const orig = readFileSync(repoSh, 'utf8');
    writeFileSync(repoSh, orig.replace('\n', '\n[[ "${1:-} ${2:-}" == "remove lourd" ]] && sleep 2\n'));
    try {
      await t.hub.runs.health('n1');
      assert.ok((await projects()).includes('lourd'));
      await ok('GET', '/api/projects/lourd/delete-check');
      deleter.timeouts.remove = 500;
      const res = await ok('DELETE', '/api/projects/lourd', { confirm: 'lourd' });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual(res.nodes.map((n: any) => [n.node, n.state]), [['n1', 'pending']]);
      assert.match(res.nodes[0].error, /^suppression incomplète \(délai dépassé, 1 s\) : nouvel essai au prochain relevé du serveur$/);
      assert.equal(t.hub.db.get<{ state: string }>('SELECT state FROM nodes WHERE id=?', 'n1')?.state, 'ok', 'le serveur est toujours en ligne');
      assert.ok(!(await projects()).includes('lourd'));
      deleter.timeouts.remove = REPO_REMOVE_MS; deleter.timeouts.retry = 0;
      await waitFor(() => !existsSync(join(w, 'lourd')), 20_000, 'la suppression commencée va au bout sur le serveur');
      await t.hub.runs.health('n1');
      await waitFor(async () => (await ok('GET', '/api/projects/lourd/delete-check')).removed.pending.length === 0, 20_000, 'plus rien en attente après le relevé suivant');
    } finally { writeFileSync(repoSh, orig); Object.assign(deleter.timeouts, { remove: REPO_REMOVE_MS, retry: 30_000 }); }
  });
});

// Le disque des Brains ignore la casse (macOS par défaut): projects/Demo y est projects/demo.
const FOLDS = (() => { const d = mkdtempSync(join(tmpdir(), 'syshub-case-')); try { mkdirSync(join(d, 'x')); return existsSync(join(d, 'X')); } finally { rmSync(d, { recursive: true, force: true }); } })();

// Deux projets au même nom à une majuscule près: « Demo » cloné sur un serveur, « demo » dans les Brains. Supprimer Demo ne
// touche jamais au dossier de demo; un dossier que Git a enregistré avec une autre casse que celle du disque est supprimé ET
// publié (rien ne reste à publier en douce).
describe('suppression d\'un projet: noms qui ne diffèrent que par une majuscule', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>;
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const ok = async (method: string, path: string, body?: unknown) => { const r = await call(method, path, body); assert.ok(r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const projects = async () => ((await ok('GET', '/api/projects')) as { name: string }[]).map(p => p.name);

  before(async () => {
    t = makeHub({ nodes: [{ id: 'n1', caps: ['build'] }], repos: ['Demo', 'gamma'] });
    const b = t.sb.brains;
    writeFileSync(join(b, 'projects', 'demo', 'notes.md'), '# Notes du projet demo\n');
    writeFileSync(join(b, 'projects', 'demo', 'context.md'), '# Contexte du projet demo\n');
    writeFileSync(join(b, 'projects', 'demo', 'team.yml'), 'dev:\n  workers: 3\n');
    // disque qui distingue la casse (Linux): Demo a son propre dossier, à côté de celui de demo
    if (!FOLDS) { mkdirSync(join(b, 'projects', 'Demo'), { recursive: true }); writeFileSync(join(b, 'projects', 'Demo', 'notes.md'), '# Notes du projet Demo\n'); }
    // gamma: enregistré dans Git sous « Gamma », puis renommé « gamma » sur le disque (macOS: même dossier, Git ne voit rien)
    mkdirSync(join(b, 'projects', 'Gamma'), { recursive: true }); writeFileSync(join(b, 'projects', 'Gamma', 'notes.md'), '# Notes du projet gamma\n');
    const origin = join(t.sb.root, 'brains-origin.git');
    git(t.sb.root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(b, 'init', '-q', '-b', 'main'); git(b, 'add', '-A'); git(b, 'commit', '-q', '-m', 'brains'); git(b, 'remote', 'add', 'origin', origin); git(b, 'push', '-q', 'origin', 'main');
    if (FOLDS) { renameSync(join(b, 'projects', 'Gamma'), join(b, 'projects', 'gamma-tmp')); renameSync(join(b, 'projects', 'gamma-tmp'), join(b, 'projects', 'gamma')); }
    t.hub.reload();
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    await t.hub.runs.health('n1');
  });
  after(async () => { await close?.(); await t?.close(); });

  // macOS: projects/Demo EST projects/demo. Rien de Demo n'y est lu (notes, contexte, réglages, workflows) ni écrit (ni
  // écrasé, ni laissé à publier en douce): ses écritures sont refusées avec la raison, son journal n'y va pas
  it('macOS: « Demo » ne lit ni n\'écrit jamais le dossier de « demo » (notes, contexte, réglages, workflows, journal)', { skip: FOLDS ? false : 'disque qui distingue la casse' }, async () => {
    const b = t.sb.brains; const head = git(b, 'rev-parse', 'HEAD'); const why = /les Brains ne distinguent pas Demo de demo/;
    const demoFiles = () => ['notes.md', 'context.md', 'team.yml', 'pipelines/feature-standard.yml'].map(f => readFileSync(join(b, 'projects', 'demo', f), 'utf8'));
    const before = demoFiles();
    assert.deepEqual(await ok('GET', '/api/projects/Demo/memory'), { notes: '', context: '', knowledge: '' }, 'les notes de demo ne sont pas les siennes');
    const notes = await call('PUT', '/api/projects/Demo/notes', { text: 'écrit par Demo' });
    assert.equal(notes.status, 400); assert.match(notes.body.error, why);
    // le contexte s'enregistre tout seul (changement de projet): rien d'écrit, la raison dans la réponse
    const mem = await ok('POST', '/api/projects/Demo/memory', { why: 'changement de projet' });
    assert.equal(mem.changed, false); assert.match(mem.error, why);
    const s = await ok('GET', '/api/projects/Demo/settings');
    assert.equal(s.conf.exists, false, 'le team.yml de demo n\'est pas le sien');
    assert.equal((await ok('GET', '/api/projects/demo/settings')).conf.dev.workers, 3, 'demo garde le sien');
    const put = await call('PUT', '/api/projects/Demo/settings', s.conf);
    assert.equal(put.status, 400); assert.match(put.body.error, why);
    // workflows: ceux de demo ne sont ni lus ni écrasés pour Demo, aucun n'est créé dans son dossier
    assert.equal((await call('GET', '/api/pipelines/Demo/feature-standard.yml')).status, 400);
    const yaml = readFileSync(join(b, 'projects', 'demo', 'pipelines', 'feature-standard.yml'), 'utf8');
    const over = await call('PUT', '/api/pipelines/Demo/feature-standard.yml', { yaml: yaml.replace(/^name: .*$/m, 'name: ecrase') });
    assert.equal(over.status, 400); assert.match(over.body.error, why);
    const draft = (await ok('GET', '/api/pipelines/demo/feature-standard.yml')).pipeline;
    const created = await call('POST', '/api/pipelines', { project: 'Demo', file: 'copie.yml', pipeline: { ...draft, name: 'copie' } });
    assert.equal(created.status, 400); assert.match(created.body.error, why);
    assert.ok(!existsSync(join(b, 'projects', 'demo', 'pipelines', 'copie.yml')));
    // une session de Demo: son journal ne va pas dans le dossier de demo
    const run = t.hub.runs.launch({ nodeId: 'n1', task: agentTask('STUB say ok', { repo: 'Demo' }) });
    assert.equal((await settle(t.hub, run)).state, 'done');
    await new Promise(r => setTimeout(r, 200));
    assert.ok(!readdirSync(join(b, 'projects', 'demo')).includes('journal') || !readdirSync(join(b, 'projects', 'demo', 'journal')).some(f => f.includes(run)));
    // demo intact, rien de nouveau dans l'historique, rien qui attend d'être publié
    assert.deepEqual(demoFiles(), before);
    assert.deepEqual([git(b, 'rev-parse', 'HEAD'), git(b, 'status', '--porcelain')], [head, '']);
  });

  it('supprimer « Demo » (cloné sur un serveur) ne touche jamais au dossier de « demo » dans les Brains', async () => {
    const b = t.sb.brains;
    assert.deepEqual((await projects()).filter(p => /^demo$/i.test(p)).sort(), ['Demo', 'demo']);
    const c = await ok('GET', '/api/projects/Demo/delete-check');
    // macOS: projects/Demo ouvrirait le dossier de demo, ni compté ni montré (signalé comme laissé en place)
    assert.deepEqual([c.brainsFiles, c.brains.notes, c.brains.alias], FOLDS ? [0, false, 'projects/demo'] : [1, true, undefined], JSON.stringify(c.brains));
    assert.deepEqual(c.workflows, []);
    const r = await ok('DELETE', '/api/projects/Demo', { confirm: 'Demo' });
    assert.equal(r.ok, true, JSON.stringify(r));
    const st = r.steps.find((s: any) => s.id === 'brains');
    if (FOLDS) { assert.equal(st.state, 'warn'); assert.match(st.detail, /projects\/demo laissé en place : c'est le dossier du projet demo \(même nom, à une majuscule près\)/); }
    else assert.ok(!existsSync(join(b, 'projects', 'Demo')), 'son propre dossier est supprimé');
    assert.deepEqual(r.nodes.map((n: any) => [n.node, n.state]), [['n1', 'removed']]);
    assert.ok(!existsSync(t.sb.work('n1', 'Demo')), 'la copie de Demo est supprimée');
    // le dossier de demo (notes, workflows) intact; rien qui reste à publier; demo toujours là, avec ses workflows
    assert.equal(readFileSync(join(b, 'projects', 'demo', 'notes.md'), 'utf8'), '# Notes du projet demo\n');
    assert.ok(existsSync(join(b, 'projects', 'demo', 'pipelines', 'feature-standard.yml')));
    assert.equal(git(b, 'status', '--porcelain'), '', 'rien de supprimé sans être publié');
    assert.equal(git(b, 'show', 'HEAD:projects/demo/notes.md'), '# Notes du projet demo');
    const names = await projects(); assert.ok(names.includes('demo') && !names.includes('Demo'), names.join(','));
    assert.ok((await ok('GET', '/api/state')).pipelines.some((p: any) => p.project === 'demo'));
  });

  it('macOS: le dossier au nom exact sur le disque, que Git connaît sous une autre casse, est supprimé ET publié', { skip: FOLDS ? false : 'disque qui distingue la casse' }, async () => {
    const b = t.sb.brains;
    assert.deepEqual(readdirSync(join(b, 'projects')).filter(n => /^gamma$/i.test(n)), ['gamma']);
    assert.equal(git(b, 'ls-files', '--', 'projects/Gamma'), 'projects/Gamma/notes.md', 'Git le connaît sous « Gamma »');
    assert.equal(git(b, 'status', '--porcelain'), '');
    const c = await ok('GET', '/api/projects/gamma/delete-check');
    assert.deepEqual([c.brainsFiles, c.brains.notes, c.brains.alias], [1, true, undefined]);
    const r = await ok('DELETE', '/api/projects/gamma', { confirm: 'gamma' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(String(r.brains.commit), /^[0-9a-f]{7,}$/); assert.equal(r.brains.pushed, true, JSON.stringify(r.brains));
    assert.equal(r.steps.find((s: any) => s.id === 'brains').state, 'done');
    assert.ok(!existsSync(join(b, 'projects', 'gamma')));
    assert.equal(git(b, 'status', '--porcelain'), '', 'la suppression est publiée: rien ne reste');
    assert.equal(git(b, 'ls-files', '--', 'projects/Gamma'), '');
    assert.equal(git(b, 'log', '-1', '--format=%s'), 'projet gamma supprimé');
    assert.ok(!(await projects()).some(p => /^gamma$/i.test(p)));
  });
});

// La suppression s'arrête au commit des Brains (un autre git les tient…) après avoir effacé le dossier du disque: la refaire,
// comme le message le demande, publie la suppression restée en attente (macOS comme Linux). Pareil pour un dossier retiré à
// la main (Finder, Obsidian) et jamais publié: l'origine et les autres machines ne gardent pas le projet.
describe('suppression d\'un projet refaite après un commit raté des Brains', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>; let origin = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const ok = async (method: string, path: string, body?: unknown) => { const r = await call(method, path, body); assert.ok(r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const projects = async () => ((await ok('GET', '/api/projects')) as { name: string }[]).map(p => p.name);

  before(async () => {
    t = makeHub({ nodes: [{ id: 'n1', caps: ['build'] }], repos: ['demo', 'site'] });
    const b = t.sb.brains;
    writeFileSync(join(b, 'projects', 'demo', 'notes.md'), '# Notes du projet demo\n');
    mkdirSync(join(b, 'projects', 'site'), { recursive: true }); writeFileSync(join(b, 'projects', 'site', 'notes.md'), '# Notes du projet site\n');
    origin = join(t.sb.root, 'brains-origin.git');
    git(t.sb.root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(b, 'init', '-q', '-b', 'main'); git(b, 'add', '-A'); git(b, 'commit', '-q', '-m', 'brains'); git(b, 'remote', 'add', 'origin', origin); git(b, 'push', '-q', 'origin', 'main');
    t.hub.reload();
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    await t.hub.runs.health('n1');
  });
  after(async () => { await close?.(); await t?.close(); });

  it('« refais la suppression »: le dossier déjà effacé du disque est publié (commit, push), plus rien en attente', async () => {
    const b = t.sb.brains; const lock = join(b, '.git', 'index.lock');
    await ok('GET', '/api/projects/demo/delete-check');
    writeFileSync(lock, '');                                         // un autre git travaille sur les Brains: le commit échoue
    let r1: any; try { r1 = await ok('DELETE', '/api/projects/demo', { confirm: 'demo' }); } finally { rmSync(lock, { force: true }); }
    assert.equal(r1.ok, false, JSON.stringify(r1));
    const st1 = r1.steps.find((s: any) => s.id === 'brains');
    assert.equal(st1.state, 'error'); assert.match(st1.detail, /^suppression pas publiée dans les Brains \(.*\) : refais la suppression/);
    assert.ok(!existsSync(join(b, 'projects', 'demo')), 'dossier déjà effacé du disque');
    assert.equal(git(b, 'status', '--porcelain', '--', 'projects').split('\n').length, 3, 'trois suppressions pas publiées');
    assert.ok((await projects()).includes('demo'), 'toujours listé (sa copie est là): la suppression peut être refaite');
    // la fenêtre: une suppression commencée, publiée cette fois (pas « jamais publiés… seront perdus »)
    const c = await ok('GET', '/api/projects/demo/delete-check');
    assert.deepEqual([c.brainsFiles, c.brains.unpublished, c.brains.pendingDeletions], [0, 0, 3], JSON.stringify(c.brains));
    const r2 = await ok('DELETE', '/api/projects/demo', { confirm: 'demo' });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.match(String(r2.brains.commit), /^[0-9a-f]{7,}$/); assert.equal(r2.brains.pushed, true, JSON.stringify(r2.brains));
    const st2 = r2.steps.find((s: any) => s.id === 'brains');
    assert.equal(st2.state, 'done'); assert.match(st2.detail, /^3 fichiers.* · commit [0-9a-f]{7,}$/);
    assert.equal(git(b, 'status', '--porcelain'), '', 'plus rien à publier');
    assert.equal(git(origin, 'ls-tree', '-r', '--name-only', 'main', '--', 'projects/demo'), '', 'l\'origine ne l\'a plus');
    assert.equal(git(origin, 'log', '-1', '--format=%s', 'main'), 'projet demo supprimé');
    assert.ok(!(await projects()).includes('demo'));
  });

  it('dossier retiré à la main (Finder, Obsidian) et jamais publié: la suppression du projet le publie', async () => {
    const b = t.sb.brains;
    rmSync(join(b, 'projects', 'site'), { recursive: true, force: true });
    const c = await ok('GET', '/api/projects/site/delete-check');
    assert.deepEqual([c.brains.unpublished, c.brains.pendingDeletions], [0, 1], JSON.stringify(c.brains));
    const r = await ok('DELETE', '/api/projects/site', { confirm: 'site' });
    assert.equal(r.ok, true, JSON.stringify(r)); assert.match(String(r.brains.commit), /^[0-9a-f]{7,}$/);
    assert.equal(git(b, 'status', '--porcelain'), '');
    assert.deepEqual([git(origin, 'log', '-1', '--format=%s', 'main'), git(origin, 'ls-tree', '-r', '--name-only', 'main', '--', 'projects/site')], ['projet site supprimé', '']);
  });
});

// « Ajouter un projet » passe aussi par l'installation d'un serveur (étape « Dépôts du projet »): un projet supprimé puis
// ajouté de nouveau ainsi n'est plus caché, et la copie d'un serveur hors ligne à la suppression, trouvée « déjà là » par
// l'installation, n'est plus supprimée à son retour.
describe('projet supprimé puis ajouté de nouveau par l\'installation d\'un serveur', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>; let offline = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const ok = async (method: string, path: string, body?: unknown) => { const r = await call(method, path, body); assert.ok(r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const projects = async () => ((await ok('GET', '/api/projects')) as { name: string }[]).map(p => p.name);
  const tomb = () => t.hub.db.get<{ pending: string }>('SELECT pending FROM removed_projects WHERE name=?', 'demo');
  const copy = (n: string) => existsSync(join(t.sb.work(n, 'demo'), '.git'));
  /** L'installation du serveur, relancée: seule l'étape « Dépôts du projet » est à refaire. */
  const wizard = async (n: string) => {
    t.hub.db.run('UPDATE setup_steps SET state=\'pending\' WHERE node_id=? AND step_id=\'repos\'', n);
    const s = await ok('POST', `/api/setup/${n}/run`, { wait: true, repos: ['acme/demo'] });
    assert.ok(s.steps.every((x: any) => x.state === 'ok'), JSON.stringify(s.steps.filter((x: any) => x.state !== 'ok')));
    return s.steps.find((x: any) => x.id === 'repos').detail as string;
  };

  before(async () => {
    t = makeHub({ nodes: [{ id: 'n1', caps: ['build'] }, { id: 'n2', caps: ['build'] }], repos: ['demo'] });
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    const tr = t.hub.transport; const exec = tr.exec.bind(tr);
    tr.exec = async (n: NodeConf, cmd: string, stdin?: string) => { if (n.id === offline) throw new Error(`ssh: connect to host ${n.id}: Connection refused`); return exec(n, cmd, stdin); };
    // le dépôt « acme/demo » (GitHub), et deux serveurs déjà installés, sauf l'étape « Dépôts du projet »
    mkdirSync(join(t.sb.root, 'origin', 'acme'), { recursive: true });
    git(t.sb.root, 'clone', '-q', '--bare', t.sb.origin('demo'), join(t.sb.root, 'origin', 'acme', 'demo.git'));
    for (const n of ['n1', 'n2']) {
      writeFileSync(join(t.sb.root, 'nodes', n, 'hub', 'owners.allow'), 'acme\n');
      for (const s of STEPS) if (s.id !== 'repos') t.hub.db.run('INSERT OR REPLACE INTO setup_steps(node_id,step_id,state,detail,output,data,updated_at) VALUES(?,?,\'ok\',\'\',\'\',\'{}\',?)', n, s.id, Date.now());
      await t.hub.runs.health(n);
    }
  });
  after(async () => { await close?.(); await t?.close(); });

  it('cloné de nouveau sur un serveur par l\'installation: le projet n\'est plus caché', async () => {
    await ok('GET', '/api/projects/demo/delete-check');
    const d = await ok('DELETE', '/api/projects/demo', { confirm: 'demo' });
    assert.deepEqual(d.nodes.map((n: any) => [n.node, n.state]).sort(), [['n1', 'removed'], ['n2', 'removed']]);
    assert.deepEqual(await projects(), []); assert.ok(tomb());
    assert.match(await wizard('n1'), /^acme\/demo \(cloné\)$/);
    assert.equal(tomb(), undefined, 'plus de pierre tombale');
    await t.hub.runs.health('n1');
    assert.deepEqual(await projects(), ['demo']); assert.ok(copy('n1'));
    assert.match(await wizard('n2'), /^acme\/demo \(cloné\)$/);
    await t.hub.runs.health('n2'); assert.ok(copy('n2'));
  });

  it('serveur hors ligne à la suppression, sa copie trouvée « déjà là » par l\'installation: gardée à son retour', async () => {
    offline = 'n2'; await t.hub.runs.health('n2').catch(() => {});
    await ok('GET', '/api/projects/demo/delete-check');
    const d = await ok('DELETE', '/api/projects/demo', { confirm: 'demo' });
    assert.deepEqual(d.nodes.map((n: any) => [n.node, n.state]).sort(), [['n1', 'removed'], ['n2', 'pending']]);
    assert.deepEqual(JSON.parse(tomb()!.pending), ['n2']);
    offline = '';
    assert.match(await wizard('n2'), /^acme\/demo \(déjà là\)$/);
    assert.equal(tomb(), undefined, 'plus de pierre tombale: rien en attente sur n2');
    // le relevé de santé de n2 ne supprime plus la copie que l'installation vient de garder
    await t.hub.runs.health('n2'); await new Promise(r => setTimeout(r, 1500));
    assert.ok(copy('n2'), 'la copie de n2 est toujours là');
    assert.deepEqual(await projects(), ['demo']);
    assert.ok(Object.keys(JSON.parse((await ok('GET', '/api/state')).nodes.find((n: any) => n.id === 'n2').last_health).repos).includes('demo'));
  });
});
