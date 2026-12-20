// Identité Git des machines: l'utilisateur agent d'une machine neuve n'a ni user.name ni user.email. Les commits (ceux
// des agents, le bouton « Commit » du hub) ne doivent jamais buter sur « Author identity unknown »: le compte GitHub
// connecté donne son identité (adresse « noreply »), sinon repli « sys-hub ». Une identité réglée n'est jamais écrasée.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSandbox, type Sandbox } from '../src/sandbox.ts';
import { loadNodes } from '../src/brains.ts';
import { gitOut } from './helpers.ts';

describe('identité Git des commits sur une machine sans identité', () => {
  let sb: Sandbox; let env: NodeJS.ProcessEnv; let hubHome: string; let work: string; let gcfg: string;
  before(() => {
    sb = buildSandbox(); const n = loadNodes(sb.brains)[0]!; hubHome = n.local!.hub_home; work = n.local!.work_home;
    gcfg = join(sb.root, 'agent-gitconfig');
    // l'utilisateur agent tel qu'une machine neuve l'a: aucune identité (ni variables, ni ~/.gitconfig)
    const e: NodeJS.ProcessEnv = { ...process.env, ...n.local!.env, HUB_HOME: hubHome, WORK_HOME: work, BRAINS_HOME: n.local!.brains_home, PATH: `${n.local!.path_prepend}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: gcfg, EMAIL: '' };
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete e[k];
    env = e;
  });
  after(() => { rmSync(sb.root, { recursive: true, force: true }); });
  beforeEach(() => { writeFileSync(gcfg, ''); rmSync(join(sb.stubState, 'gh', 'hosts'), { force: true }); });
  const ssh = (cmd: string, stdin = '') => {
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, input: stdin, encoding: 'utf8' });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const ghLogged = () => { mkdirSync(join(sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(sb.stubState, 'gh', 'hosts'), 'token'); };
  const cfg = (k: string) => spawnSync('git', ['config', '--get', k], { env, cwd: sb.root, encoding: 'utf8' }).stdout.trim();
  let k = 0; const ID = () => `r_ident${String(++k).padStart(5, '0')}`;
  const waitDone = (id: string) => { for (let i = 0; i < 150 && JSON.parse(ssh(`status ${id}`).out).state === 'running'; i++) spawnSync('sleep', ['0.1']); };
  // un « git commit » simple, comme un vrai agent (le « STUB commit » du faux claude force sa propre identité)
  const task = (branch: string) => JSON.stringify({ kind: 'agent', repo: 'demo', branch, role: 'build', prompt: 'STUB write a.txt 1\nSTUB bash git add -A && git commit -qm "par l\'agent"' });
  const author = (id: string) => gitOut(join(work, '.wt', id), 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s');

  it('sans compte GitHub: l\'agent commite quand même, signé « sys-hub »; le bouton « Commit » du hub aussi', () => {
    assert.equal(cfg('user.email'), '', 'machine sans identité');
    const id = ID(); assert.equal(ssh(`start ${id}`, task('n/sans-id')).code, 0); waitDone(id);
    assert.equal(JSON.parse(ssh(`status ${id}`).out).state, 'done');
    assert.equal(author(id), 'sys-hub <sys-hub@localhost>|sys-hub <sys-hub@localhost>|par l\'agent');
    writeFileSync(join(work, '.wt', id, 'b.txt'), '2');
    const r = ssh(`commit ${id}`, 'depuis le hub'); assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).committed, true);
    assert.equal(author(id), 'sys-hub <sys-hub@localhost>|sys-hub <sys-hub@localhost>|depuis le hub');
    assert.equal(cfg('user.email'), '', 'rien n\'est écrit sans compte GitHub');
    assert.equal(JSON.parse(ssh('health').out).git_ident, '', 'santé: identité absente');
  });

  it('compte GitHub connecté: son nom et son adresse « noreply » deviennent l\'identité (une fois pour toutes)', () => {
    ghLogged();
    const id = ID(); assert.equal(ssh(`start ${id}`, task('n/gh-id')).code, 0); waitDone(id);
    assert.equal(author(id), 'octo-stub <4242+octo-stub@users.noreply.github.com>|octo-stub <4242+octo-stub@users.noreply.github.com>|par l\'agent');
    assert.equal(cfg('user.name'), 'octo-stub'); assert.equal(cfg('user.email'), '4242+octo-stub@users.noreply.github.com');
    assert.equal(JSON.parse(ssh('health').out).git_ident, 'octo-stub <4242+octo-stub@users.noreply.github.com>');
  });

  it('connexion GitHub depuis le hub: l\'identité est réglée tout de suite; une identité déjà là n\'est jamais écrasée', () => {
    ghLogged();
    assert.equal(ssh('github-login').code, 0);
    assert.equal(cfg('user.email'), '4242+octo-stub@users.noreply.github.com');
    writeFileSync(gcfg, '[user]\n\tname = Alice\n\temail = alice@example.test\n');
    assert.equal(ssh('github-login').code, 0);
    assert.equal(cfg('user.name'), 'Alice'); assert.equal(cfg('user.email'), 'alice@example.test');
    const id = ID(); assert.equal(ssh(`start ${id}`, task('n/alice')).code, 0); waitDone(id);
    assert.equal(author(id), 'Alice <alice@example.test>|Alice <alice@example.test>|par l\'agent');
    // nom réglé, adresse absente: seule l'adresse est ajoutée
    writeFileSync(gcfg, '[user]\n\tname = Bob\n');
    assert.equal(ssh('github-login').code, 0);
    assert.equal(cfg('user.name'), 'Bob'); assert.equal(cfg('user.email'), '4242+octo-stub@users.noreply.github.com');
  });
});
