// REME-41: sur une machine chargée, le start d'un run dépassait le délai du hub, qui le renvoyait pendant que le premier
// tournait encore. Le second effaçait le dossier de run du premier (« dossier de run absent sur le nœud ») alors que son
// agent travaillait, et la relance échouait: « a branch named '…-dev' already exists ».
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, settle, waitFor, agentTask, gitOut, stubCalls, sleep, type TestHub } from './helpers.ts';

describe('démarrages qui se chevauchent, branche déjà là', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 4 }] }); });
  after(async () => { await t.close(); });
  const home = () => join(t.sb.root, 'nodes', 'dev', 'hub');
  const wtOf = (id: string) => join(t.sb.work('dev', 'demo'), '..', '.wt', id);
  const calls = (s: string) => stubCalls(t.sb).filter(c => c.args.some(a => a.includes(s)));

  it('le même start envoyé deux fois à la fois: un seul agent, son dossier de run reste', async () => {
    // un git dont le fetch est lent: les deux starts sont en cours en même temps
    const slow = join(t.sb.root, 'slowbin'); mkdirSync(slow);
    writeFileSync(join(slow, 'git'), '#!/bin/bash\nPATH="${PATH#*:}"\n[[ " $* " == *" fetch "* ]] && sleep 1\nexec git "$@"\n'); chmodSync(join(slow, 'git'), 0o755);
    const node = (t.hub.runs as any).node('dev');
    const l = node.local; const id = 'r_double0001ab';
    const start = () => new Promise<{ code: number | null; out: string }>(ok => {
      const c = spawn('bash', [join(l.hub_home, 'bin', 'entry.sh')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(l.env ?? {}), HUB_HOME: l.hub_home, WORK_HOME: l.work_home, BRAINS_HOME: l.brains_home, SSH_ORIGINAL_COMMAND: `start ${id}`, PATH: `${slow}:${l.path_prepend ? `${l.path_prepend}:` : ''}${process.env.PATH}` } });
      let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
      c.on('close', code => ok({ code, out })); c.stdin.end(JSON.stringify(agentTask('STUB sleep 1\nSTUB say une-seule-fois', { branch: 't/double' })));
    });
    const a = start(); await sleep(400); const b = start();
    for (const r of await Promise.all([a, b])) { assert.equal(r.code, 0, r.out); assert.match(r.out, /"state":"(running|done)"/); }
    await waitFor(() => existsSync(join(home(), 'runs', id, 'exit_code')), 10_000, 'fin de l\'agent');
    assert.equal(calls('une-seule-fois').length, 1);
    assert.ok(!existsSync(join(home(), 'locks', `start-${id}`)), 'verrou rendu');
  });

  /** entry.sh lancé à la main, avec une fausse commande devant les vraies ($R: le dossier du run) */
  const entry = (cmd: string, input: string, bin?: string) => new Promise<{ code: number | null; out: string }>(ok => {
    const l = (t.hub.runs as any).node('dev').local;
    const c = spawn('bash', [join(l.hub_home, 'bin', 'entry.sh')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(l.env ?? {}), HUB_HOME: l.hub_home, WORK_HOME: l.work_home, BRAINS_HOME: l.brains_home, SSH_ORIGINAL_COMMAND: cmd, PATH: `${bin ? `${bin}:` : ''}${l.path_prepend ? `${l.path_prepend}:` : ''}${process.env.PATH}` } });
    let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
    c.on('close', code => ok({ code, out })); c.stdin.on('error', () => {}); c.stdin.end(input);
  });
  const shim = (dir: string, names: string[], body: string) => {
    const d = join(t.sb.root, dir); mkdirSync(d);
    for (const n of names) { writeFileSync(join(d, n), `#!/bin/bash\nPATH="\${PATH#*:}"\n${body}\nexec ${n} "$@"\n`); chmodSync(join(d, n), 0o755); }
    return d;
  };

  it('annulation écrite pendant que le start nettoie le dossier: la marque reste, claude ne part pas', async () => {
    const id = 'r_cancel0001ab'; const run = join(home(), 'runs', id); mkdirSync(run, { recursive: true });   // le mkdir de cancel
    const bin = shim('markbin', ['rm', 'find'], `[[ " $* " == *" ${run} "* && ! -e "${run}/task.json" ]] && : >"${run}/cancel"`);
    await entry(`start ${id}`, JSON.stringify(agentTask('STUB say malgré-annulation-1', { branch: 't/annule1' })), bin);
    await waitFor(() => existsSync(join(run, 'exit_code')), 10_000, 'fin du run');
    assert.equal(readFileSync(join(run, 'exit_code'), 'utf8').trim(), '130');
    assert.equal(calls('malgré-annulation-1').length, 0);
  });

  it('annulation pendant que le wrapper prépare la commande: claude ne part pas', async () => {
    const id = 'r_cancel0002ab'; const run = join(home(), 'runs', id); const flag = join(t.sb.root, 'prep');
    const bin = shim('slowcat', ['cat'], `[[ "$*" == "${run}/prompt.txt" ]] && { : >"${flag}"; sleep 1; }`);
    const before = stubCalls(t.sb).length;
    await entry(`start ${id}`, JSON.stringify(agentTask('STUB say malgré-annulation-2', { branch: 't/annule2' })), bin);
    await waitFor(() => existsSync(flag), 10_000, 'préparation en cours');
    await entry(`cancel ${id}`, '');
    await waitFor(() => existsSync(join(run, 'exit_code')), 10_000, 'fin du run');
    assert.equal(stubCalls(t.sb).filter(c => !c.args.includes('--help')).length, before, 'claude jamais lancé');
  });

  /** un agent a commité sans pousser, puis son dossier de run a disparu de la machine */
  const orphan = async (branch: string) => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB write a.txt 1\nSTUB commit travail', { branch }) });
    assert.equal((await settle(t.hub, id)).state, 'done');
    writeFileSync(join(wtOf(id), 'brouillon.txt'), 'pas enregistré');
    rmSync(join(home(), 'runs', id), { recursive: true });
    return id;
  };

  it('branche tenue par le worktree d\'un run effacé: reprise avec ses commits et ses fichiers', async () => {
    const old = await orphan('t/orphelin');
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say reprise', { branch: 't/orphelin' }) });
    const r = await settle(t.hub, id); assert.equal(r.state, 'done', r.note ?? '');
    assert.equal(gitOut(wtOf(id), 'log', '--format=%s', '-1'), 'travail');
    assert.equal(readFileSync(join(wtOf(id), 'brouillon.txt'), 'utf8'), 'pas enregistré');
    assert.ok(!existsSync(wtOf(old)));
  });

  it('machine avec beaucoup de worktrees (git écrit encore sa liste quand la branche est trouvée): reprise quand même', async () => {
    const old = await orphan('t/liste'); const id = 'r_liste00001ab';
    const bin = shim('slowlist', ['git'], '[[ "$*" == *"worktree list"* ]] && { git "$@" || exit; sleep 0.3; echo; exit; }');
    const r = await entry(`start ${id}`, JSON.stringify(agentTask('STUB say liste', { branch: 't/liste' })), bin);
    assert.equal(r.code, 0, `code ${r.code} ${r.out}`);
    await waitFor(() => existsSync(join(home(), 'runs', id, 'exit_code')), 10_000, 'fin du run');
    assert.equal(gitOut(wtOf(id), 'log', '--format=%s', '-1'), 'travail'); assert.ok(!existsSync(wtOf(old)));
  });

  it('l\'agent du run effacé tourne encore: refus clair, rien n\'est déplacé', async () => {
    const old = await orphan('t/vivant');
    const ghost = spawn('bash', ['-c', 'sleep 30; :', `${home()}/runs/${old}/role.md`], { stdio: 'ignore' });
    try {
      const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say non', { branch: 't/vivant' }) });
      const r = await settle(t.hub, id); assert.equal(r.state, 'failed'); assert.match(r.note ?? '', /un agent travaille encore sur la branche t\/vivant/);
      assert.ok(existsSync(join(wtOf(old), 'brouillon.txt')));
    } finally { ghost.kill(); }
  });

  it('branche locale jamais poussée, sans worktree: ses commits sont gardés', async () => {
    const old = await orphan('t/locale'); gitOut(t.sb.work('dev', 'demo'), 'worktree', 'remove', '--force', wtOf(old));
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say suite', { branch: 't/locale' }) });
    const r = await settle(t.hub, id); assert.equal(r.state, 'done', r.note ?? '');
    assert.equal(gitOut(wtOf(id), 'log', '--format=%s', '-1'), 'travail');
  });

  it('branche d\'une session connue: jamais prise', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say a', { branch: 't/connue' }) }); await settle(t.hub, a);
    const b = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say b', { branch: 't/connue' }) });
    const r = await settle(t.hub, b); assert.equal(r.state, 'failed'); assert.match(r.note ?? '', new RegExp(`celle de la session ${a}`));
    assert.ok(existsSync(wtOf(a)));
  });
});
