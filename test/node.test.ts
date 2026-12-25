import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { buildSandbox, type Sandbox } from '../src/sandbox.ts';
import { loadNodes } from '../src/brains.ts';
import { gitOut } from './helpers.ts';

// Teste les scripts de nœud en direct, comme sshd le ferait: SSH_ORIGINAL_COMMAND + entry.sh.
describe('scripts de nœud (entry.sh / run.sh / sync.sh / health.sh / clone.sh)', () => {
  let sb: Sandbox; let env: NodeJS.ProcessEnv; let hubHome: string;
  before(() => {
    sb = buildSandbox(); const n = loadNodes(sb.brains)[0]!; hubHome = n.local!.hub_home;
    env = { ...process.env, ...n.local!.env, HUB_HOME: hubHome, WORK_HOME: n.local!.work_home, BRAINS_HOME: n.local!.brains_home, PATH: `${n.local!.path_prepend}:${process.env.PATH}` };
  });
  after(() => { rmSync(sb.root, { recursive: true, force: true }); });
  const ssh = (cmd: string, stdin = '') => {
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, input: stdin, encoding: 'utf8' });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const task = (o: Record<string, unknown>) => JSON.stringify({ kind: 'agent', repo: 'demo', branch: 'n/t', role: 'build', prompt: 'x', ...o });
  const ID = (s: string) => `r_${s.padEnd(10, '0')}`;
  const waitDone = (id: string) => { for (let i = 0; i < 150 && JSON.parse(ssh(`status ${id}`).out).state === 'running'; i++) spawnSync('sleep', ['0.1']); };

  it('refuse toute commande hors liste blanche (code 64) et les arguments mal formés', () => {
    for (const c of ['', 'bash', 'rm -rf /', 'cat /etc/passwd', 'start', 'start ../../x', 'start r_ab', 'start r_abcdef123456; id', 'start $(id)aaaaaaaa',
      'tail r_abcdef123456 abc', 'artifact r_abcdef123456 ../../x', 'artifact r_abcdef123456 .hidden', 'artifact r_abcdef123456 A.json', 'clone a b', 'health bad']) {
      const r = ssh(c);
      assert.equal(r.code, 64, `"${c}" → ${r.code} ${r.err}`);
    }
  });
  it('un id suivi d\'arguments en trop ne permet pas d\'injecter une commande', () => {
    const r = ssh('status r_abcdef123456 ; touch /tmp/pwned-syshub');
    assert.ok(!existsSync('/tmp/pwned-syshub')); assert.equal(JSON.parse(r.out).state, 'unknown');
  });
  it('status d\'un run inconnu', () => assert.deepEqual(JSON.parse(ssh('status r_inconnu0001').out), { state: 'unknown' }));

  it('start refuse proprement: paramètres, branche, rôle, script, wt_of, kind — et ne laisse aucun dossier', () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ repo: '../x' }, /parametres invalides/], [{ repo: '-rf' }, /parametres invalides/], [{ role: 'Bad Role' }, /parametres invalides/],
      [{ branch: 'a/../b' }, /branche invalide/], [{ branch: '-x' }, /branche invalide/], [{ branch: 'a b' }, /branche invalide/],
      [{ role: 'inexistant' }, /rôle inconnu/], [{ kind: 'script', script: 'rm' }, /script inconnu/], [{ kind: 'bash' }, /kind invalide/],
      [{ wt_of: 'r_pasuntruc00' }, /wt_of invalide/], [{ detach: true, branch: 'jamais-pousse' }, /branche absente \(detach\)/],
    ];
    cases.forEach(([o, re], i) => {
      const id = ID(`ko${i}`);
      const r = ssh(`start ${id}`, task(o));
      assert.equal(r.code, 65, JSON.stringify(o)); assert.match(r.out, re, JSON.stringify(o));
      assert.ok(!existsSync(join(hubHome, 'runs', id)), `rien ne reste pour ${JSON.stringify(o)}`);
    });
  });

  it('start est idempotent; un dossier de run incomplet (start interrompu) est nettoyé puis relancé', () => {
    const id = ID('idem');
    const a = ssh(`start ${id}`, task({ branch: 'n/idem', prompt: 'STUB sleep 1' })); assert.equal(a.code, 0, a.err);
    const b = ssh(`start ${id}`, task({ branch: 'n/idem', prompt: 'STUB sleep 1' })); assert.equal(b.code, 0);
    assert.equal(JSON.parse(b.out).state, 'running');
    spawnSync('sleep', ['0.6']);
    const calls = readFileSync(sb.stubLog, 'utf8').trim().split('\n').filter(l => l.includes('STUB sleep 1')).length;
    assert.equal(calls, 1, 'claude lancé une seule fois');
    const id2 = ID('partial'); mkdirSync(join(hubHome, 'runs', id2), { recursive: true }); writeFileSync(join(hubHome, 'runs', id2, 'task.json'), '{}');
    const c = ssh(`start ${id2}`, task({ branch: 'n/partial' })); assert.equal(c.code, 0, c.err); assert.ok(existsSync(join(hubHome, 'runs', id2, 'pid')));
    for (const x of [id, id2]) ssh(`cancel ${x}`);
  });

  it('tail par offset d\'octets (accents compris), artifact limité et sans traversée', () => {
    const id = ID('tail'); ssh(`start ${id}`, task({ branch: 'n/tail', prompt: 'é\nSTUB write .hub/out.txt contenu' }));
    waitDone(id);
    const full = ssh(`tail ${id} 0`).out; const first = full.split('\n')[0]!;
    const off = Buffer.byteLength(first) + 1;
    assert.equal(ssh(`tail ${id} ${off}`).out, full.split('\n').slice(1).join('\n'));
    assert.equal(ssh(`artifact ${id} out.txt`).out, 'contenu');
    assert.equal(ssh(`artifact ${id} absent.txt`).code, 3);
  });

  it('cancel: SIGINT puis exit_code 130, processus fils compris', () => {
    const id = ID('cancel'); ssh(`start ${id}`, task({ branch: 'n/cancel', prompt: 'STUB sleep 30' })); spawnSync('sleep', ['0.5']);
    const pid = Number(readFileSync(join(hubHome, 'runs', id, 'pid'), 'utf8'));
    ssh(`cancel ${id}`);
    assert.equal(readFileSync(join(hubHome, 'runs', id, 'exit_code'), 'utf8').trim(), '130');
    assert.throws(() => process.kill(pid, 0), 'le processus est bien arrêté');
    assert.equal(JSON.parse(ssh(`status ${id}`).out).state, 'failed');
  });

  it('push, détachement et cleanup: la branche part sur origin, un run détaché la retrouve, le worktree disparaît', () => {
    const a = ID('pusha'); ssh(`start ${a}`, task({ branch: 'n/push', prompt: 'STUB write f.txt 1\nSTUB commit un' }));
    waitDone(a);
    assert.equal(ssh(`push ${a}`).code, 0);
    assert.equal(gitOut(sb.origin('demo'), 'show', 'n/push:f.txt'), '1');
    const b = ID('detach'); const r = ssh(`start ${b}`, task({ branch: 'n/push', detach: true, prompt: 'STUB require f.txt' }));
    assert.equal(r.code, 0, r.err);
    waitDone(b);
    assert.match(ssh(`tail ${b} 0`).out, /fichier présent: f\.txt/);
    assert.equal(ssh(`cleanup ${b}`).code, 0);
    assert.ok(!existsSync(join(sb.root, 'nodes', 'dev', 'work', '.wt', b)));
    assert.match(ssh(`cleanup ${a}`).out, /cleaned/);
  });

  it('status d\'une session finie: ce qu\'elle laisse (commits pas poussés, fichiers pas enregistrés); rien pour un script ou un testeur', () => {
    const work = (id: string) => { waitDone(id); return JSON.parse(ssh(`status ${id}`).out).work; };
    const go = (s: string, o: Record<string, unknown>) => { const id = ID(s); const r = ssh(`start ${id}`, task(o)); assert.equal(r.code, 0, r.err); return id; };
    const a = go('worka', { branch: 'n/work', prompt: 'STUB write a.txt 1\nSTUB commit un\nSTUB write b.txt 2\nSTUB commit deux' });
    assert.deepEqual(work(a), { commits: 2, dirty: 0 });
    // une fois poussés, ses commits ne sont plus « à lui »: une reprise sans rien de neuf n'a rien fait
    assert.equal(ssh(`push ${a}`).code, 0); assert.deepEqual(JSON.parse(ssh(`status ${a}`).out).work, { commits: 0, dirty: 0 });
    // un autre contenu que le premier: les deux mêmes commits, dans la même seconde, auraient le même identifiant (donc déjà sur origin)
    assert.deepEqual(work(go('workb', { branch: 'n/work2', prompt: 'STUB write autre.txt 3\nSTUB commit autre\nSTUB write oublie.txt x' })), { commits: 1, dirty: 1 });
    assert.deepEqual(work(go('workc', { branch: 'n/work3', prompt: 'rien' })), { commits: 0, dirty: 0 });
    assert.equal(work(go('workd', { branch: 'n/work', detach: true, prompt: 'STUB write c.txt 3' })), undefined, 'copie détachée (testeur)');
  });

  it('health: JSON complet, charge numérique, dépôts joignables', () => {
    const j = JSON.parse(ssh('health').out);
    assert.equal(j.claude_login, 'unknown'); assert.equal(j.repos.demo, 'ok');
    assert.equal(typeof j.load, 'number'); assert.ok(j.disk_free_gb > 0); assert.match(j.git, /^\d/);
  });
  it('health deep appelle claude -p (faux ici) et conclut ok', () => assert.equal(JSON.parse(ssh('health deep').out).claude_login, 'ok'));
  it('un vrai claude dans ~/.local/bin ne passe jamais devant le PATH fourni (tests et démo sans vraie session)', () => {
    const home = join(sb.root, 'leurre-home'); mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    const decoy = join(home, '.local', 'bin', 'claude');
    writeFileSync(decoy, `#!/bin/sh\ntouch "${join(sb.root, 'VRAI-CLAUDE-LANCE')}"\necho "VRAI-CLAUDE 9.9.9"\n`, { mode: 0o755 });
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, HOME: home, SSH_ORIGINAL_COMMAND: 'health' }, encoding: 'utf8' });
    assert.doesNotMatch(JSON.parse(r.stdout).claude_version, /VRAI-CLAUDE/);
    assert.ok(!existsSync(join(sb.root, 'VRAI-CLAUDE-LANCE')), 'le claude de ~/.local/bin a été lancé à la place du faux');
    const bare = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, HOME: home, PATH: '/usr/bin:/bin', SSH_ORIGINAL_COMMAND: 'health' }, encoding: 'utf8' });
    assert.match(JSON.parse(bare.stdout).claude_version, /VRAI-CLAUDE/, 'sous sshd (PATH minimal), ~/.local/bin/claude reste trouvé');
  });

  it('sync: ajoute les fichiers de Brains sans effacer ceux de la machine, retire seulement ce qu\'il avait installé', () => {
    const claudeDir = join(sb.root, 'nodes', 'dev', 'claude-home');
    mkdirSync(join(claudeDir, 'skills', 'perso'), { recursive: true }); writeFileSync(join(claudeDir, 'skills', 'perso', 'SKILL.md'), 'à moi');
    const skill = join(sb.brains, 'global', 'claude', 'skills', 'revue'); mkdirSync(skill, { recursive: true }); writeFileSync(join(skill, 'SKILL.md'), 'revue v1');
    const r = ssh('sync'); assert.equal(r.code, 0, r.err); assert.equal(JSON.parse(r.out).brains_commit, 'none');
    assert.equal(readFileSync(join(claudeDir, 'skills', 'revue', 'SKILL.md'), 'utf8'), 'revue v1');
    assert.ok(existsSync(join(claudeDir, 'roles', 'build.md')));
    assert.equal(readFileSync(join(claudeDir, 'skills', 'perso', 'SKILL.md'), 'utf8'), 'à moi', 'le skill local n\'est pas touché');
    rmSync(skill, { recursive: true });
    assert.equal(ssh('sync').code, 0);
    assert.ok(!existsSync(join(claudeDir, 'skills', 'revue', 'SKILL.md')), 'fichier installé puis retiré de Brains: supprimé');
    assert.ok(existsSync(join(claudeDir, 'skills', 'perso', 'SKILL.md')), 'le skill local reste');
  });

  it('sync: ne dépend pas de l\'ordre de tri de la machine (Ubuntu 26.04: « comm: file 2 is not in sorted order »)', () => {
    const claudeDir = join(sb.root, 'nodes', 'dev', 'claude-home'); const dir = join(sb.root, 'tri'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'comm'), '#!/bin/sh\necho "comm: file 2 is not in sorted order" >&2\nexit 1\n', { mode: 0o755 });
    const base = join(sb.brains, 'global', 'claude', 'skills');
    for (const f of ['Zeta/SKILL.md', 'alpha/.source.json', 'alpha/SKILL.md', 'a-b/SKILL.md']) { mkdirSync(join(base, f, '..'), { recursive: true }); writeFileSync(join(base, f), f); }
    const run = () => spawnSync('bash', [join(hubHome, 'bin', 'sync.sh')], { env: { ...env, PATH: `${dir}:${env.PATH}` }, encoding: 'utf8' });
    const a = run(); assert.equal(a.status, 0, a.stderr); assert.equal(JSON.parse(a.stdout).fetch, 'ok');
    rmSync(join(base, 'alpha'), { recursive: true });
    const b = run(); assert.equal(b.status, 0, b.stderr);
    assert.ok(!existsSync(join(claudeDir, 'skills', 'alpha', 'SKILL.md')) && existsSync(join(claudeDir, 'skills', 'Zeta', 'SKILL.md')), 'seul le skill retiré disparaît');
    for (const d of ['Zeta', 'a-b']) rmSync(join(base, d), { recursive: true });
    assert.equal(run().status, 0);
  });

  it('clone: propriétaire sur liste blanche seulement, existant détecté', () => {
    assert.match(ssh('clone zz me/zz').out, /proprietaire non autorise/);
    writeFileSync(join(hubHome, 'owners.allow'), 'me\n');
    spawnSync('git', ['init', '--bare', '-q', join(sb.root, 'origin', 'me', 'zz.git')], { env });
    assert.equal(JSON.parse(ssh('clone zz me/zz').out).state, 'cloned');
    assert.equal(JSON.parse(ssh('clone zz me/zz').out).state, 'exists');
    assert.match(ssh('clone zz2 evil/zz').out, /non autorise/);
  });
});
