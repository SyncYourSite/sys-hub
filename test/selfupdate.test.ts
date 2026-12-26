import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHub } from '../src/hub.ts';
import { installNodeScripts, scriptsArchive, scriptsVersion } from '../src/install.ts';
import { assertCommand, LocalTransport, type ExecResult } from '../src/transport.ts';
import { MachineScripts } from '../src/selfupdate.ts';
import { STEPS, type Admin, type HostKeys } from '../src/setup.ts';
import { buildSandbox } from '../src/sandbox.ts';
import type { NodeConf } from '../src/types.ts';
import { agentTask, makeHub, settle, waitFor, sleep, type TestHub } from './helpers.ts';

// Les scripts du hub sur une machine, remplacés par la clé du hub (commande forcée « scripts-update »): sans mot de passe,
// tout seul après une nouvelle version du hub, et jamais avec une archive douteuse.

const OLD = 'aaaaaaaaaaaa';
/** Une machine restée à une version d'avant: un script différent, une autre VERSION. */
const makeOld = (hubHome: string) => { appendFileSync(join(hubHome, 'bin', 'git.sh'), '\n# ancienne version\n'); writeFileSync(join(hubHome, 'VERSION'), OLD + '\n'); };
const versionOn = (hubHome: string) => readFileSync(join(hubHome, 'VERSION'), 'utf8').trim();

describe('scripts du hub: version et archive', () => {
  it('une seule version pour tous les scripts, la même à l\'installation et dans l\'archive; rien d\'autre que des scripts dedans', async () => {
    const v = scriptsVersion(); assert.match(v, /^[0-9a-f]{12}$/); assert.equal(scriptsVersion(), v);
    const a = await scriptsArchive(); assert.equal(a.version, v);
    const d = mkdtempSync(join(tmpdir(), 'su-')); try {
      installNodeScripts(d); assert.equal(versionOn(d), v);
      writeFileSync(join(d, 'a.tgz'), a.tgz); const list = execFileSync('tar', ['-tzf', join(d, 'a.tgz')], { encoding: 'utf8' }).trim().split('\n');
      for (const f of ['bin/entry.sh', 'bin/update.sh', 'scripts/preview.sh', 'mcp/brains-server.mjs', 'VERSION']) assert.ok(list.includes(f), f);
      assert.deepEqual(list.filter(f => !/^(VERSION|(bin|scripts|mcp|browser|sim)\/([A-Za-z0-9][A-Za-z0-9._-]*)?)$/.test(f)), []);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  it('le hub n\'envoie que les deux commandes prévues, bien formées', () => {
    for (const c of ['scripts-status', 'scripts-status docker', `scripts-update ${OLD}`]) assert.doesNotThrow(() => assertCommand(c));
    for (const c of ['scripts-update', 'scripts-update x', `scripts-update ${OLD} ; id`, 'scripts-update ../../../../x', 'scripts-status tout']) assert.throws(() => assertCommand(c), /refusée/, c);
  });
});

describe('scripts du hub: sur la machine (vrai entry.sh)', () => {
  let t: TestHub; let n: NodeConf; let H: string; const tr = new LocalTransport();
  before(() => { t = makeHub({ nodes: [{ id: 'm1', caps: ['build'] }], start: false }); n = t.hub.nodes()[0]!; H = n.local!.hub_home; });
  after(async () => { await t.close(); });
  beforeEach(() => { installNodeScripts(H); makeOld(H); });
  const send = (tgz: Buffer | string, v: string) => tr.exec(n, `scripts-update ${v}`, typeof tgz === 'string' ? tgz : tgz.toString('base64') + '\n');
  /** Une archive fabriquée: les vrais scripts, modifiés par change(dossier). */
  const forged = (change: (d: string) => void, names?: string[]) => {
    const d = mkdtempSync(join(tmpdir(), 'su-')); try { installNodeScripts(d); change(d); return execFileSync('tar', ['-czf', '-', '-C', d, ...(names ?? readdirSync(d))], { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 1 << 26 }); } finally { rmSync(d, { recursive: true, force: true }); }
  };
  const untouched = () => { assert.equal(versionOn(H), OLD, 'la version n\'a pas bougé'); assert.match(readFileSync(join(H, 'bin', 'git.sh'), 'utf8'), /# ancienne version/, 'aucun script remplacé'); assert.deepEqual(readdirSync(H).filter(f => f.startsWith('.update')), [], 'aucun reste'); };

  it('remplace les scripts et rien d\'autre: réglages de la machine intacts, fichiers exécutables, aucune trace', async () => {
    writeFileSync(join(H, 'owners.allow'), 'acme\n'); writeFileSync(join(H, 'mcp.env'), 'X=1\n'); mkdirSync(join(H, 'runs', 'r_garde00000'), { recursive: true });
    const a = await scriptsArchive(); const r = await send(a.tgz, a.version); assert.equal(r.code, 0, r.stderr); assert.equal(r.stdout.trim(), a.version);
    assert.equal(versionOn(H), a.version); assert.doesNotMatch(readFileSync(join(H, 'bin', 'git.sh'), 'utf8'), /ancienne version/);
    assert.equal(statSync(join(H, 'bin', 'entry.sh')).mode & 0o777, 0o755); assert.equal(statSync(join(H, 'mcp', 'brains-server.mjs')).mode & 0o777, 0o755);
    assert.equal(readFileSync(join(H, 'owners.allow'), 'utf8'), 'acme\n'); assert.equal(readFileSync(join(H, 'mcp.env'), 'utf8'), 'X=1\n'); assert.ok(existsSync(join(H, 'runs', 'r_garde00000')));
    assert.deepEqual(readdirSync(H).filter(f => f.startsWith('.update')), []);
    assert.match(readFileSync(join(H, 'audit.log'), 'utf8'), new RegExp(`scripts-update ${a.version}`), 'noté dans le journal de la machine');
    const s = await tr.exec(n, 'scripts-status'); assert.match(s.stdout, new RegExp(`^version=${a.version}$`, 'm')); assert.match(s.stdout, /^update=yes$/m); assert.match(s.stdout, /^owners=acme/m);
    rmSync(join(H, 'owners.allow'));
  });
  it('une archive douteuse est refusée avant de toucher au premier fichier', async () => {
    const v = scriptsVersion(); const good = (await scriptsArchive()).tgz;
    const out = mkdtempSync(join(tmpdir(), 'su-out-'));
    const cases: [string, Buffer | string, string][] = [
      ['pas du base64', '%%%%\n', v], ['vide', '', v],
      // dans les fichiers, pas dans les zéros que le tar de macOS ajoute à la fin
      ['coupée', good.subarray(0, good.length >> 1).toString('base64') + '\n', v], ['coupée vers la fin', good.subarray(0, good.length - 12_000).toString('base64') + '\n', v],
      ['pas la version annoncée', good, 'bbbbbbbbbbbb'],
      ['un dossier de plus', forged(d => { mkdirSync(join(d, 'runs')); writeFileSync(join(d, 'runs', 'x'), 'x'); }), v],
      ['un fichier à la racine', forged(d => writeFileSync(join(d, 'mcp.allow'), '* cmd *\n')), v],
      ['un sous-dossier', forged(d => { mkdirSync(join(d, 'bin', 'x')); writeFileSync(join(d, 'bin', 'x', 'y.sh'), ':'); }), v],
      ['un lien vers dehors', forged(d => symlinkSync(join(out, 'cible'), join(d, 'bin', 'lien.sh'))), v],
      ['sans porte d\'entrée', forged(d => rmSync(join(d, 'bin', 'entry.sh'))), v],
      ['un script coupé', forged(d => writeFileSync(join(d, 'bin', 'run.sh'), 'if true; then\n')), v],
    ];
    // un chemin qui sort du dossier: fabriqué à la main (tar le retire de lui-même)
    const d = mkdtempSync(join(tmpdir(), 'su-')); mkdirSync(join(d, 'a')); writeFileSync(join(d, 'pirate.sh'), ':');
    const up = spawnSync('tar', ['-czPf', '-', '../pirate.sh'], { cwd: join(d, 'a'), maxBuffer: 1 << 24 }); assert.equal(up.status, 0); cases.push(['un chemin « .. »', up.stdout, v]);
    try {
      for (const [what, x, ver] of cases) { const r = await send(x, ver); assert.equal(r.code, 65, `${what}: ${r.code} ${r.stderr}`); assert.match(r.stderr, /rien n'a changé/, what); untouched(); }
      assert.deepEqual(readdirSync(out), []); assert.ok(!existsSync(join(dirname(H), 'pirate.sh')) && !existsSync(join(H, 'pirate.sh')));
    } finally { rmSync(d, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
  });
  it('~/hub/no-update l\'interdit sur la machine', async () => {
    const a = await scriptsArchive(); writeFileSync(join(H, 'no-update'), '');
    try {
      const r = await send(a.tgz, a.version); assert.equal(r.code, 77); assert.match(r.stderr, /interdite sur cette machine/); untouched();
      await t.hub.runs.health('m1'); assert.equal(t.hub.scripts.view('m1').state, 'locked'); await sleep(100); untouched();
    } finally { rmSync(join(H, 'no-update')); }
  });
});

describe('scripts du hub: tenus à jour tout seuls', () => {
  let t: TestHub; let H: string;
  before(() => { t = makeHub({ nodes: [{ id: 'm1', caps: ['build'] }] }); H = t.hub.nodes()[0]!.local!.hub_home; });
  after(async () => { await t.close(); });

  it('un agent au travail pendant la mise à jour finit normalement; la machine est à jour au contrôle de santé suivant', async () => {
    const id = t.hub.runs.launch({ nodeId: 'm1', task: agentTask('STUB sleep 2') });
    await t.hub.runs.waitState(id, s => s === 'running', 15_000); makeOld(H);
    await t.hub.runs.health('m1'); await waitFor(() => t.hub.scripts.view('m1').state === 'ok', 15_000, 'à jour');
    assert.equal(versionOn(H), scriptsVersion()); assert.equal((await settle(t.hub, id)).state, 'done');
    assert.ok(t.hub.logs.query({ kind: 'setup' }).some(l => /scripts du hub mis à jour sur m1 .*avec la clé du hub/.test(l.text)), 'dit dans le journal');
  });
  it('un autre hub qui remet les siens: pas de ping-pong, mais un clic les remplace', async () => {
    makeOld(H); await t.hub.runs.health('m1'); await sleep(400); assert.equal(versionOn(H), OLD); assert.equal(t.hub.scripts.view('m1').state, 'late');
    await t.hub.scripts.update('m1'); assert.equal(t.hub.scripts.view('m1').state, 'ok'); assert.equal(versionOn(H), scriptsVersion());
  });
  it('scripts d\'avant cette fonction, installation en cours, échec: rien de forcé, et ça se dit', async () => {
    let health: Record<string, unknown> | null = null; let busy = false; let answer: ExecResult = { code: 65, stdout: '', stderr: 'mise à jour refusée, rien n\'a changé : test' }; let calls = 0;
    const s = new MachineScripts({ transport: { exec: async () => { calls++; return answer; } }, node: id => ({ id, caps: ['build'], max_parallel: 1 }) as NodeConf, health: () => health, refresh: async () => {}, busy: () => busy, log: () => {}, onChange: () => {} });
    assert.equal(s.view('x').state, 'unknown'); health = { claude_version: '2' }; assert.equal(s.view('x').state, 'old'); s.onHealth('x'); assert.equal(calls, 0, 'jamais tenté sur d\'anciens scripts');
    health = { scripts: OLD, self_update: true }; busy = true; s.onHealth('x'); assert.equal(calls, 0, 'pas pendant une installation'); busy = false;
    s.onHealth('x'); await waitFor(() => s.view('x').state === 'failed', 5000, 'échec dit'); assert.equal(calls, 1); assert.match(s.view('x').error!, /rien n'a changé/);
    s.onHealth('x'); await sleep(50); assert.equal(calls, 1, 'pas de nouvel essai avant 10 min');
    answer = { code: 64, stdout: '', stderr: 'commande refusée' }; await assert.rejects(s.update('x'), /trop anciens/); assert.equal(calls, 2, 'un clic réessaie tout de suite');
  });
});

describe('installation rejouée avec la clé du hub', () => {
  const FP = 'SHA256:' + 'A'.repeat(43); const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
  const status = (over: Record<string, string> = {}) => ok(Object.entries({ version: OLD, update: 'yes', who: 'agent', os: 'Linux', home: '/home/agent', owners: 'acme', git: 'git version 2.43.0', jq: 'jq-1.7', curl: 'curl 8', node: 'v22', claude: '2.1.0', brains: 'abc1234', ...over }).map(([k, v]) => `${k}=${v}`).join('\n'));
  const hostKeys: HostKeys = { scan: async () => [{ fp: FP, type: 'ED25519', line: 'h.example.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ9G8dZkP3m6Zq1uR4b0hJm2n5wX7yT8aV3cL6eB1fQs' }] };
  const setup = async (st: () => ExecResult, f: (x: { hub: ReturnType<typeof createHub>; sent: string[]; admin: string[] }) => Promise<void>) => {
    const sb = buildSandbox(); const sent: string[] = []; const admin: string[] = []; const want = scriptsVersion(); let v = OLD;
    const transport = { exec: async (_n: NodeConf, c: string) => {
      sent.push(c); if (c.startsWith('scripts-status')) return st(); if (c.startsWith('scripts-update')) { v = want; return ok(want + '\n'); }
      if (c.startsWith('health')) return ok(JSON.stringify({ claude_version: '2.1.0', claude_login: 'ok', repos: {}, brains_commit: 'abc1234', scripts: v, self_update: true })); return ok('{}'); } };
    const adm: Admin = { run: async (_n, script) => { admin.push(script); return { code: 255, stdout: '', stderr: 'Permission denied (publickey,password).' }; } };
    const hub = createHub({ ...sb.cfg, transport: 'ssh' }, { transport, admin: adm, hostKeys }); hub.reload();
    try {
      hub.setup.addNode({ id: 'srv', host: 'h.example.test', admin_user: 'alice', caps: ['build'] });
      const key = hub.nodes().find(n => n.id === 'srv')!.key!; mkdirSync(dirname(key), { recursive: true }); writeFileSync(key, 'clé\n', { mode: 0o600 });       // déjà installée: le hub a sa clé
      await f({ hub, sent, admin });
    } finally { await hub.stop(); rmSync(sb.root, { recursive: true, force: true }); }
  };
  const stepOf = (s: { steps: { id: string; state: string; detail: string; data: Record<string, unknown> }[] }, id: string) => s.steps.find(x => x.id === id)!;

  it('toutes les étapes passent sans aucun accès administrateur', async () => {
    await setup(() => status(), async ({ hub, sent, admin }) => {
      const s = await hub.setup.run('srv', { confirmFingerprint: FP, owners: ['acme'] });
      assert.deepEqual(s.steps.filter(x => x.state !== 'ok' && x.state !== 'skipped'), []); assert.equal(s.done, true); assert.deepEqual(admin, [], 'aucune commande administrateur');
      assert.match(stepOf(s, 'reach').detail, /aucun mot de passe nécessaire/); assert.match(stepOf(s, 'scripts').detail, new RegExp(`clé du hub, sans mot de passe \\(version ${scriptsVersion()}\\)`));
      assert.equal(sent.filter(c => c.startsWith('scripts-update')).length, 1); assert.equal(s.own, true);
      hub.setup.reset('srv', 'scripts'); assert.equal((await hub.setup.run('srv')).done, true); assert.deepEqual(admin, []);
    });
  });
  it('ce qui protège la machine ou demande sudo passe encore par l\'administrateur', async () => {
    await setup(() => status(), async ({ hub, admin }) => {
      const s = await hub.setup.run('srv', { confirmFingerprint: FP, owners: ['acme', 'autre'] }); const u = stepOf(s, 'user');
      assert.equal(u.state, 'failed'); assert.equal(u.data.needs, 'admin'); assert.match(u.detail, /Autoriser autre/); assert.deepEqual(admin, []);
    });
    await setup(() => status({ jq: 'absent' }), async ({ hub }) => {
      const x = stepOf(await hub.setup.run('srv', { confirmFingerprint: FP }), 'tools'); assert.equal(x.state, 'manual'); assert.match(x.detail, /jq/);
    });
  });
  it('scripts d\'avant cette fonction, ou mise à jour interdite: l\'accès administrateur est demandé, avec la raison', async () => {
    for (const st of [() => ({ code: 64, stdout: '', stderr: 'commande refusée' }), () => status({ update: 'no' })]) await setup(st, async ({ hub, sent, admin }) => {
      for (const id of STEPS.slice(0, 4).map(x => x.id)) hub.db.run(`INSERT INTO setup_steps(node_id,step_id,state,detail,output,data,updated_at) VALUES('srv',?,'ok','','','{}',1) ON CONFLICT(node_id,step_id) DO UPDATE SET state='ok'`, id);
      const x = stepOf(await hub.setup.run('srv'), 'scripts'); assert.equal(x.state, 'failed'); assert.equal(x.data.needs, 'admin'); assert.match(x.detail, /une dernière fois.*avec sa clé/);
      assert.equal(admin.length, 1); assert.ok(!sent.some(c => c.startsWith('scripts-update')));
    });
  });
});
