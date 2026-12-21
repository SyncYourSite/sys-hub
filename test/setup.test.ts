import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parse as parseYaml } from 'yaml';
import { createHub } from '../src/hub.ts';
import { createServerFor } from '../src/server.ts';
import { buildSandbox, type Sandbox } from '../src/sandbox.ts';
import { addNodeToYaml, loadNodes } from '../src/brains.ts';
import { SshAdmin, fingerprintsOf, shq, validateNewNode, STEPS, type Admin, type HostKeys } from '../src/setup.ts';
import type { ExecResult } from '../src/transport.ts';
import type { NodeConf } from '../src/types.ts';
import { makeHub, waitFor, sleep, agentTask, settle, type TestHub } from './helpers.ts';

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
const ko = (stderr: string, code = 1): ExecResult => ({ code, stdout: '', stderr });

class FakeAdmin implements Admin {
  calls: { script: string; stdin?: string | Buffer; agent: string; node: string }[] = [];
  rules: [RegExp, (script: string) => ExecResult | Promise<ExecResult>][] = [];
  on(re: RegExp, h: (script: string) => ExecResult | Promise<ExecResult>) { this.rules.unshift([re, h]); return this; }
  async run(node: NodeConf, script: string, o: { stdin?: Buffer | string; timeoutMs?: number; agent: string }) {
    this.calls.push({ script, stdin: o.stdin, agent: o.agent, node: node.id });
    for (const [re, h] of this.rules) if (re.test(script)) return h(script);
    return ok();
  }
}
const goodAdmin = () => new FakeAdmin()
  .on(/sudo -n true/, () => ok('who=alice\nos=Linux\nsudo=yes\nagent=missing\n'))
  .on(/useradd/, () => ok('home=/home/agent\n'))
  .on(/authorized_keys/, () => ok())
  .on(/tar -xzf/, () => ok('abc123def456\n'))
  .on(/command -v \$t/, () => ok('git=git version 2.43.0\njq=jq-1.7\ncurl=curl 8.5\nnode=v22.19.0\nclaude=2.1.0\n'))
  .on(/rev-parse --short HEAD/, () => ok('none\n'))
  .on(/ls-remote/, () => ok('cloned=yes\ngitfp=(ED25519) SHA256:abcDEF123;\n'));

const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ9G8dZkP3m6Zq1uR4b0hJm2n5wX7yT8aV3cL6eB1fQs';

/** Hub en mode SSH mais sans réseau: transport factice (rien ne répond), admin et scan d'empreintes injectés. */
function sshHub(o: { admin: Admin; hostKeys: HostKeys; extra?: Record<string, unknown> }) {
  const sb = buildSandbox();
  const down = { exec: async () => ko('ssh: connect to host h.example.test port 22: Connection refused', 255) };
  const hub = createHub({ ...sb.cfg, transport: 'ssh', brainsRepo: 'git@git.example.test:me/brains.git', owners: ['alice'], ...(o.extra ?? {}) }, { transport: down, admin: o.admin, hostKeys: o.hostKeys });
  hub.reload();
  return { sb, hub, close: async () => { await hub.stop(); rmSync(sb.root, { recursive: true, force: true }); } };
}
const scanOf = (...keys: { fp: string; type: string; line: string }[]): HostKeys => ({ scan: async () => keys });
const KEY = (fp: string, line = `h.example.test ${KEY_A}`) => ({ fp, type: 'ED25519', line });
const NEW = { id: 'mini', host: 'h.example.test', admin_user: 'alice', caps: ['build', 'qa'] };

describe('Installation automatique des machines', () => {
  describe('entrées', () => {
    it('refuse les ids, hôtes, utilisateurs, ports et capacités douteux (injection, option SSH, etc.)', () => {
      const base = { ...NEW };
      assert.deepEqual(validateNewNode(base), []);
      const cases: [Partial<typeof base> & Record<string, unknown>, RegExp][] = [
        [{ id: 'Mini' }, /id/], [{ id: 'a b' }, /id/], [{ id: '../x' }, /id/], [{ id: '' }, /id/],
        [{ host: '-oProxyCommand=id' }, /host/], [{ host: 'a;id' }, /host/], [{ host: 'a b' }, /host/], [{ host: '' }, /host/],
        [{ admin_user: 'root;id' }, /admin_user/], [{ admin_user: '' }, /admin_user/], [{ admin_user: '-x' }, /admin_user/],
        [{ user: 'A' }, /user/], [{ ssh_port: 0 }, /ssh_port/], [{ ssh_port: 70000 }, /ssh_port/], [{ ssh_port: 22.5 }, /ssh_port/],
        [{ caps: [] }, /caps/], [{ caps: ['a b'] }, /caps/], [{ caps: ['$(id)'] }, /caps/], [{ max_parallel: 0 }, /max_parallel/], [{ max_parallel: 99 }, /max_parallel/],
      ];
      for (const [patch, re] of cases) assert.match(validateNewNode({ ...base, ...patch } as never).join(' '), re, JSON.stringify(patch));
    });
    it('shq entoure de quotes sûres, même avec des apostrophes', () => {
      assert.equal(shq('a b'), `'a b'`);
      for (const evil of ["x'; id; '", "$(id)", "`id`", "a\nb"]) {
        const r = spawnSync('bash', ['-c', `printf %s ${shq(evil)}`], { encoding: 'utf8' }); assert.equal(r.stdout, evil);
      }
    });
    it('addNodeToYaml garde les commentaires, refuse un doublon, écrit un YAML relisible', () => {
      const sb = buildSandbox();
      try {
        const f = join(sb.brains, 'infra', 'nodes.yml');
        writeFileSync(f, '# mes machines (ne pas toucher)\nnodes:\n  # la principale\n  - { id: dev, host: a.test, caps: [build] }\n');
        addNodeToYaml(sb.brains, { id: 'neuf', host: 'b.test', caps: ['qa'], max_parallel: 2 });
        const txt = readFileSync(f, 'utf8');
        assert.match(txt, /# mes machines \(ne pas toucher\)/); assert.match(txt, /# la principale/);
        assert.deepEqual((parseYaml(txt) as any).nodes.map((n: any) => n.id), ['dev', 'neuf']);
        assert.throws(() => addNodeToYaml(sb.brains, { id: 'neuf', host: 'c.test', caps: [] }), /existe déjà/);
        assert.equal(loadNodes(sb.brains).length, 2);
      } finally { rmSync(sb.root, { recursive: true, force: true }); }
    });
    it('SshAdmin: BatchMode, empreinte stricte, aucun forwarding, script passé en un seul argument après `--`', () => {
      const a = new SshAdmin('/tmp/known').args({ id: 'm', host: 'h.example.test', ssh_port: 2222, admin_user: 'alice', caps: ['build'] } as never, "echo 'x'; id", 'agent');
      const joined = a.join(' ');
      for (const must of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes', 'UserKnownHostsFile=']) assert.match(joined, new RegExp(must));
      assert.ok(!/StrictHostKeyChecking=(no|accept-new)/.test(joined), 'jamais de confiance à la première connexion pour le hub');
      assert.equal(a[a.indexOf('--') - 1], 'alice@h.example.test'); assert.equal(a.length - a.indexOf('--'), 2, 'un seul argument de commande');
      assert.equal(a[a.indexOf('-p') + 1], '2222');
      assert.throws(() => new SshAdmin().args({ id: 'm', host: 'h', caps: [] } as never, 'true', 'agent'), /admin_user/);
      assert.throws(() => new SshAdmin().args({ id: 'm', admin_user: 'k', caps: [] } as never, 'true', 'agent'), /host/);
      const script = a[a.length - 1]!; assert.equal(spawnSync('bash', ['-n', '-c', script.replace(/^bash -c /, 'true ')]).status, 0);
    });
    it('fingerprintsOf donne la même empreinte que ssh-keygen pour une vraie clé', async () => {
      const d = mkdtempSync(join(tmpdir(), 'fp-'));
      try {
        execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(d, 'k')]);
        const pub = readFileSync(join(d, 'k.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' ');
        const expected = /(SHA256:\S+)/.exec(execFileSync('ssh-keygen', ['-lf', join(d, 'k.pub')]).toString())![1];
        const r = await fingerprintsOf([`h.example.test ${pub}`, 'ligne qui n\'est pas une clé']);
        assert.equal(r.length, 1); assert.equal(r[0]!.fp, expected); assert.equal(r[0]!.type, 'ED25519');
      } finally { rmSync(d, { recursive: true, force: true }); }
    });
  });

  describe('étapes avec un administrateur factice (aucun SSH réel)', () => {
    let t: ReturnType<typeof sshHub>; let admin: FakeAdmin;
    const known = () => join(t.sb.data, 'known_hosts');
    before(() => { admin = goodAdmin(); t = sshHub({ admin, hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))) }); });
    after(async () => { await t.close(); });
    const S = () => t.hub.setup;
    const state = (id: string, step: string) => S().snapshot(id)!.steps.find(s => s.id === step)!;

    it('une machine ajoutée est inscrite dans nodes.yml avec sa clé dédiée, et en pause tant que l\'installation n\'est pas finie', () => {
      S().addNode(NEW);
      const n = loadNodes(t.sb.brains).find(x => x.id === 'mini')!;
      assert.equal(n.host, 'h.example.test'); assert.equal(n.user, 'agent'); assert.equal(n.admin_user, 'alice'); assert.equal(n.key, join(t.sb.data, 'keys', 'mini'));
      assert.ok(t.hub.runs.nodeRows().find(r => r.id === 'mini')!.paused, 'en pause');
      assert.equal(S().snapshot('mini')!.steps.length, STEPS.length); assert.ok(S().snapshot('mini')!.steps.every(s => s.state === 'pending'));
      assert.throws(() => S().addNode(NEW), /existe déjà/);
      assert.throws(() => S().addNode({ ...NEW, id: 'x2', host: '-oProxyCommand=x' }), /host/);
      assert.throws(() => S().addNode({ ...NEW, id: 'loc' }, { local: true }), /mode local/);
    });
    it('sans confirmation: elle s\'arrête sur l\'empreinte, montre ce que la machine présente, et rien d\'autre n\'est exécuté', async () => {
      const snap = await S().run('mini');
      const h = state('mini', 'hostkey'); assert.equal(h.state, 'manual');
      assert.deepEqual((h.data as any).fingerprints, [{ type: 'ED25519', fp: 'SHA256:' + 'A'.repeat(43) }]);
      assert.match(String((h.data as any).check), /ssh-keygen -lf/); assert.equal((h.data as any).changed, false);
      assert.equal(admin.calls.length, 0, 'aucune commande d\'admin avant que l\'humain ait confirmé');
      assert.ok(!existsSync(known()), 'known_hosts non écrit sans confirmation'); assert.ok(snap.steps.slice(1).every(s => s.state === 'pending'));
    });
    it('une mauvaise empreinte est refusée avec un message clair; une empreinte au mauvais format est refusée avant tout', async () => {
      const r = await S().run('mini', { confirmFingerprint: 'SHA256:' + 'B'.repeat(43) });
      assert.equal(state('mini', 'hostkey').state, 'manual'); assert.match(state('mini', 'hostkey').detail, /ne correspond à aucune clé/);
      assert.ok(!existsSync(known())); assert.equal(admin.calls.length, 0); assert.equal(r.running, false);
      assert.throws(() => S().check('mini', { confirmFingerprint: 'oui' }), /empreinte invalide/);
      assert.throws(() => S().check('mini', { brainsRepo: 'https://user:ghp_secret@github.com/me/b.git' }), /URL Git invalide/);
      assert.throws(() => S().check('mini', { owners: ['a;b'] }), /propriétaire/);
    });
    it('la bonne empreinte est enregistrée (0600) puis l\'installation déroule: accès, utilisateur, clé dédiée, scripts, outils', async () => {
      await S().run('mini', { confirmFingerprint: 'SHA256:' + 'A'.repeat(43), owners: ['alice', 'acme'] });
      assert.equal(state('mini', 'hostkey').state, 'ok');
      assert.match(readFileSync(known(), 'utf8'), /^h\.example\.test ssh-ed25519 /m); assert.equal(statSync(known()).mode & 0o777, 0o600);
      for (const s of ['reach', 'user', 'key', 'scripts', 'tools']) assert.equal(state('mini', s).state, 'ok', `${s}: ${state('mini', s).detail}`);
      assert.match(state('mini', 'reach').detail, /sudo sans mot de passe/); assert.match(state('mini', 'user').detail, /acme/);
      assert.equal(state('mini', 'login').state, 'manual', 'le hub ne peut pas se connecter à Claude à ta place');
      assert.match(String((state('mini', 'login').data as any).instructions), /sudo -iu agent claude/);
      assert.ok(admin.calls.every(c => c.agent === 'agent' && c.node === 'mini'));
    });
    it('la clé hub→machine est générée ici (0600), seule la partie publique part, avec commande forcée et sans shell ni forwarding', () => {
      const priv = join(t.sb.data, 'keys', 'mini'); assert.ok(existsSync(priv)); assert.equal(statSync(priv).mode & 0o777, 0o600);
      const call = admin.calls.find(c => /authorized_keys/.test(c.script))!; const sent = String(call.stdin);
      assert.match(sent, /^restrict,command="\/home\/agent\/hub\/bin\/entry\.sh" ssh-ed25519 AAAA[A-Za-z0-9+/=]+ hub-mini\n$/);
      assert.ok(!/PRIVATE KEY/.test(sent + call.script), 'jamais la clé privée vers la machine');
      const privText = readFileSync(priv, 'utf8'); assert.match(privText, /PRIVATE KEY/);
      const everything = JSON.stringify(S().snapshot('mini')) + admin.calls.map(c => c.script + String(c.stdin ?? '')).join('\n');
      assert.ok(!everything.includes(privText.split('\n')[1]!), 'la clé privée n\'apparaît ni dans les scripts ni dans l\'état renvoyé à l\'interface');
      assert.equal((state('mini', 'key').data as any).public_key.split(' ')[0], 'ssh-ed25519');
    });
    it('les scripts du moteur sont envoyés en archive: entry.sh, run.sh, health.sh, mcp-apply.sh et le serveur MCP brains', () => {
      const call = admin.calls.find(c => /tar -xzf/.test(c.script))!;
      const tmp = mkdtempSync(join(tmpdir(), 'tar-'));
      try {
        writeFileSync(join(tmp, 'a.tgz'), call.stdin as Buffer);
        const list = execFileSync('tar', ['-tzf', join(tmp, 'a.tgz')]).toString();
        for (const f of ['bin/entry.sh', 'bin/run.sh', 'bin/mcp-apply.sh', 'mcp/brains-server.mjs', 'VERSION']) assert.ok(list.includes(f), `${f} absent de l'archive:\n${list}`);
        assert.ok(!/id_ed25519|\.pem|data\/keys|hub\.sqlite/.test(list), 'aucun secret ni base dans l\'archive');
      } finally { rmSync(tmp, { recursive: true, force: true }); }
    });
    it('chaque script d\'admin est du bash valide et ne contient ni identifiant Claude ni jeton GitHub', () => {
      for (const c of admin.calls) {
        const r = spawnSync('bash', ['-n'], { input: c.script, encoding: 'utf8' }); assert.equal(r.status, 0, `${r.stderr}\n${c.script}`);
        assert.ok(!/ANTHROPIC|CLAUDE_CODE_OAUTH|ghp_|github_pat_|sk-ant-/.test(c.script), 'aucun identifiant dans les scripts');
      }
    });
    it('reprendre ne refait pas ce qui est fait; `reset` rejoue une étape et les suivantes', async () => {
      const before = admin.calls.length; await S().run('mini');
      assert.equal(admin.calls.length, before, 'reprise: les étapes « ok » ne sont pas rejouées (le login manuel est revérifié sans admin)');
      S().reset('mini', 'scripts');
      assert.deepEqual(S().snapshot('mini')!.steps.filter(s => s.state === 'pending').map(s => s.id), STEPS.slice(STEPS.findIndex(s => s.id === 'scripts')).map(s => s.id));
      await S().run('mini'); assert.ok(admin.calls.length > before); assert.equal(state('mini', 'scripts').state, 'ok');
      assert.throws(() => S().reset('mini', 'nimporte'), /étape inconnue/);
    });
    it('un changement d\'empreinte sur une machine déjà connue est signalé comme tel et n\'est pas accepté en silence', async () => {
      const fresh = sshHub({ admin: goodAdmin(), hostKeys: { scan: async () => [KEY('SHA256:' + 'C'.repeat(43), 'h.example.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERKEYOTHERKEYOTHERKEYOTHERKEY00000000000')] } });
      try {
        writeFileSync(join(fresh.sb.data, 'known_hosts'), `h.example.test ${KEY_A}\n`);
        fresh.hub.setup.addNode(NEW); await fresh.hub.setup.run('mini');
        const h = fresh.hub.setup.snapshot('mini')!.steps[0]!;
        assert.equal(h.state, 'manual'); assert.match(h.detail, /ATTENTION: une autre empreinte est déjà enregistrée/); assert.equal((h.data as any).changed, true);
        assert.match(readFileSync(join(fresh.sb.data, 'known_hosts'), 'utf8'), /AAAAIJ9G8dZk/, 'l\'ancienne empreinte reste tant que tu n\'as pas confirmé');
        await fresh.hub.setup.run('mini', { confirmFingerprint: 'SHA256:' + 'C'.repeat(43) });
        const after = readFileSync(join(fresh.sb.data, 'known_hosts'), 'utf8'); assert.match(after, /OTHERKEY/); assert.ok(!/AAAAIJ9G8dZk/.test(after));
        assert.match(fresh.hub.setup.snapshot('mini')!.steps[0]!.detail, /remplace l'ancienne/);
      } finally { await fresh.close(); }
    });
    it('un port SSH non standard est enregistré au format [hôte]:port', async () => {
      const f = sshHub({ admin: goodAdmin(), hostKeys: scanOf(KEY('SHA256:' + 'D'.repeat(43), `[h.example.test]:2222 ${KEY_A}`)) });
      try {
        f.hub.setup.addNode({ ...NEW, ssh_port: 2222 });
        await f.hub.setup.run('mini', { confirmFingerprint: 'SHA256:' + 'D'.repeat(43) });
        assert.match(readFileSync(join(f.sb.data, 'known_hosts'), 'utf8'), /^\[h\.example\.test\]:2222 ssh-ed25519/m);
      } finally { await f.close(); }
    });
  });

  describe('cas d\'échec guidés', () => {
    const confirmed = (extra: Record<string, unknown> = {}) => ({ confirmFingerprint: 'SHA256:' + 'A'.repeat(43), ...extra });
    it('pas d\'accès administrateur: échec expliqué (ssh-agent), rien d\'autre ne tourne', async () => {
      const f = sshHub({ admin: new FakeAdmin().on(/sudo -n true/, () => ko('alice@h.example.test: Permission denied (publickey).', 255)), hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))) });
      try {
        f.hub.setup.addNode(NEW); const s = await f.hub.setup.run('mini', confirmed());
        const r = s.steps.find(x => x.id === 'reach')!; assert.equal(r.state, 'failed'); assert.match(r.detail, /ssh-agent/); assert.match(String((r.data as any).instructions), /Accès administrateur/); assert.equal((r.data as any).needs, 'admin');
        assert.ok(s.steps.slice(2).every(x => x.state === 'pending'));
      } finally { await f.close(); }
    });
    it('sudo indisponible pour créer l\'utilisateur: instructions à faire à la main, puis reprise possible', async () => {
      const a = goodAdmin().on(/useradd/, () => ko('sudo: a password is required', 1));
      const f = sshHub({ admin: a, hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))) });
      try {
        f.hub.setup.addNode(NEW); const s = await f.hub.setup.run('mini', confirmed());
        const u = s.steps.find(x => x.id === 'user')!; assert.equal(u.state, 'failed'); assert.match(String((u.data as any).instructions), /sudo useradd -m -s \/bin\/bash agent/);
        a.on(/useradd/, () => ok('home=/home/agent\n')); const s2 = await f.hub.setup.run('mini', confirmed());
        assert.equal(s2.steps.find(x => x.id === 'user')!.state, 'ok');
      } finally { await f.close(); }
    });
    it('outils manquants: demande d\'accord explicite avant d\'installer quoi que ce soit; rien n\'est installé sans', async () => {
      let pkgs = false; let claude = false;
      const a = goodAdmin().on(/command -v \$t/, () => ok(`git=${pkgs ? 'git version 2' : 'absent'}\njq=jq-1.7\ncurl=curl 8\nnode=v22\nclaude=${claude ? '2.1' : 'absent'}\n`))
        .on(/apt-get install/, () => { pkgs = true; return ok(); }).on(/claude\.ai\/install\.sh/, () => { claude = true; return ok(); });
      const f = sshHub({ admin: a, hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))) });
      try {
        f.hub.setup.addNode(NEW); const s = await f.hub.setup.run('mini', confirmed());
        const t = s.steps.find(x => x.id === 'tools')!; assert.equal(t.state, 'manual'); assert.match(t.detail, /Manquent sur la machine: git/);
        assert.ok(!a.calls.some(c => /apt-get install|install\.sh/.test(c.script)), 'aucune installation sans accord');
        await f.hub.setup.run('mini', confirmed({ installPackages: true, installClaude: true }));
        assert.ok(a.calls.some(c => /sudo -n apt-get install -y git jq curl/.test(c.script))); assert.ok(a.calls.some(c => /claude\.ai\/install\.sh/.test(c.script)));
        assert.equal(f.hub.setup.snapshot('mini')!.steps.find(x => x.id === 'tools')!.state, 'ok');
      } finally { await f.close(); }
    });
    it('VM Docker sur une machine où docker est déjà là mais fermé à l\'utilisateur: vu comme absent, donc installé (groupe docker), et jamais « prête » si le démon ne répond toujours pas', async () => {
      // le vrai docker sans accès au démon: une ligne VIDE sur la sortie, puis un échec. Les scripts tournent pour de vrai.
      const d = mkdtempSync(join(tmpdir(), 'dk-')); const bin = join(d, 'bin'); mkdirSync(bin); let repaired = true;
      const put = (f: string, t: string) => { writeFileSync(join(bin, f), `#!/bin/bash\n${t}\n`); chmodSync(join(bin, f), 0o755); };
      put('docker', `case "$1" in compose) echo 2.40.3 ;; version) if [ -e "${d}/groupe" ]; then echo 29.1.0; else echo; echo "permission denied" >&2; exit 1; fi ;; *) echo "permission denied" >&2; exit 1 ;; esac`);
      put('jq', 'echo jq-1.8'); put('systemctl', 'exit 0');
      const sh = (script: string) => { const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: d } }); return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }; };
      const a = goodAdmin().on(/docker version --format/, s => sh(`as_agent() { bash -c "$1"; }\n${s}`))
        .on(/apt-get install -y -qq jq docker\.io/, () => { if (repaired) writeFileSync(join(d, 'groupe'), ''); return ok('done=0\n'); });
      const f = sshHub({ admin: a, hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))) });
      const tools = () => f.hub.setup.snapshot('mini')!.steps.find(x => x.id === 'tools')!;
      const apt = () => a.calls.filter(c => /apt-get install -y -qq jq docker\.io/.test(c.script));
      try {
        f.hub.setup.addNode({ ...NEW, caps: ['docker'] }); await f.hub.setup.run('mini', confirmed());
        assert.equal(tools().state, 'manual'); assert.match(tools().detail, /agent n'est pas dans le groupe docker\) : docker$/); assert.equal(apt().length, 0, 'rien installé sans accord');
        repaired = false; await f.hub.setup.run('mini', confirmed({ installPackages: true }));
        assert.equal(apt().length, 1); assert.equal(tools().state, 'manual', 'démon toujours fermé: jamais « prête »');
        repaired = true; await f.hub.setup.run('mini', confirmed({ installPackages: true }));
        assert.equal(tools().state, 'ok'); assert.match(tools().detail, /^Docker 29\.1\.0 · compose 2\.40\.3/);
        // le groupe n'est vu que par une nouvelle connexion: celles du hub (partagées) sont fermées, jamais celle de l'admin
        assert.match(apt()[0]!.script, /usermod -aG docker "\$AGENT" && \{ \[ "\$\(id -un\)" = "\$AGENT" \] \|\| sudo -n pkill -u "\$AGENT" '\^sshd'/);
        assert.equal(spawnSync('bash', ['-n', '-c', apt()[0]!.script]).status, 0);
      } finally { await f.close(); rmSync(d, { recursive: true, force: true }); }
    });
    it('accès à la VM Docker pendant l\'installation: seulement sur demande, avec l\'accès admin de l\'installation; un échec arrête sur une action claire', async () => {
      const f = sshHub({ admin: goodAdmin(), hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))) });
      try {
        // branché sur la vraie VM Docker du hub: ici il n'y en a pas, et l'étape le dit au lieu de passer en silence
        assert.equal(typeof f.hub.setup.grantDocker, 'function');
        f.hub.setup.addNode(NEW);
        let s = await f.hub.setup.run('mini', confirmed({ installDocker: true }));
        const tools = () => s.steps.find(x => x.id === 'tools')!;
        assert.equal(tools().state, 'manual'); assert.match(tools().detail, /accès à la VM Docker : aucune VM Docker/);
        assert.equal(s.steps.find(x => x.id === 'login')!.state, 'pending', 'l\'installation s\'arrête là');
        // VM Docker joignable: l'accès est donné pendant l'étape, quand l'accès admin de l'installation est encore là
        const granted: string[] = [];
        f.hub.setup.grantDocker = async (id) => { granted.push(id); };
        s = await f.hub.setup.run('mini', confirmed({ installDocker: true }));
        assert.deepEqual(granted, ['mini']); assert.equal(tools().state, 'ok'); assert.match(tools().detail, /accès à la VM Docker donné/);
        // sans la case: jamais demandé
        f.hub.setup.reset('mini', 'tools'); granted.length = 0;
        s = await f.hub.setup.run('mini', confirmed());
        assert.deepEqual(granted, []); assert.equal(tools().state, 'ok'); assert.doesNotMatch(tools().detail, /VM Docker/);
      } finally { await f.close(); }
    });
    it('dépôts: un propriétaire non autorisé ou un clone impossible deviennent des actions claires, jamais un échec muet', async () => {
      const calls: string[] = []; let mode: 'owner' | 'git' | 'ok' = 'owner';
      const f = sshHub({ admin: goodAdmin(), hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))) });
      try {
        (f.hub.setup as any).d.clone = async (_id: string, name: string, slug: string) => { calls.push(`${name}|${slug}`); return mode === 'owner' ? { error: 'proprietaire non autorise' } : mode === 'git' ? {} : { state: 'cloned' }; };
        f.hub.setup.addNode(NEW);
        await f.hub.setup.run('mini', confirmed());
        (f.hub.db as any).run(`UPDATE setup_steps SET state='ok' WHERE node_id='mini' AND step_id IN ('login','brains')`);
        let s = await f.hub.setup.run('mini', confirmed({ repos: ['me/site'] })); let r = s.steps.find(x => x.id === 'repos')!;
        assert.equal(r.state, 'manual'); assert.equal((r.data as any).needs, 'owners'); assert.match(r.detail, /propriétaire de me\/site n'est pas autorisé/);
        mode = 'git'; s = await f.hub.setup.run('mini', confirmed({ repos: ['me/site'] })); r = s.steps.find(x => x.id === 'repos')!;
        assert.equal(r.state, 'manual'); assert.equal((r.data as any).needs, 'repo_access');
        mode = 'ok'; s = await f.hub.setup.run('mini', confirmed({ repos: ['me/site', 'me/site', 'me/autre'] })); r = s.steps.find(x => x.id === 'repos')!;
        assert.equal(r.state, 'ok'); assert.deepEqual(calls.slice(-2), ['site|me/site', 'autre|me/autre'], 'doublons ignorés, nom du dossier = nom du dépôt');
      } finally { await f.close(); }
    });
    it('Brains: sans accès Git, la machine génère SA clé de déploiement et le hub n\'affiche que la partie publique; sans URL, il la demande', async () => {
      const a = goodAdmin().on(/ls-remote/, () => ok('cloned=no\npub=ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAADEPLOYKEY brains-mini\ngitfp=(ED25519) SHA256:gitgit;\n'));
      const f = sshHub({ admin: a, hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))), extra: { brainsRepo: undefined } });
      try {
        f.hub.setup.addNode(NEW);
        let s = await f.hub.setup.run('mini', confirmed()); let b = s.steps.find(x => x.id === 'brains');
        assert.ok(!b || b.state === 'pending', 'on n\'arrive pas aux Brains tant que claude n\'est pas connecté');
        // simulons que le login est déjà fait: on saute l'étape (état « ok » écrit comme le ferait l'étape réelle)
        (f.hub.db as any).run(`UPDATE setup_steps SET state='ok' WHERE node_id='mini' AND step_id='login'`);
        s = await f.hub.setup.run('mini', confirmed()); b = s.steps.find(x => x.id === 'brains')!;
        assert.equal(b.state, 'manual'); assert.equal((b.data as any).needs, 'brains_repo');
        s = await f.hub.setup.run('mini', confirmed({ brainsRepo: 'git@git.example.test:me/brains.git' })); b = s.steps.find(x => x.id === 'brains')!;
        assert.equal(b.state, 'manual'); assert.equal((b.data as any).needs, 'deploy_key'); assert.equal((b.data as any).public_key, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAADEPLOYKEY brains-mini');
        assert.match(b.detail, /deploy key/); assert.match(b.detail, /empreinte du serveur Git acceptée à la première connexion/);
        const clone = a.calls.find(c => /ls-remote/.test(c.script))!; assert.match(clone.script, /probe 'git@git\.example\.test:me\/brains\.git'/); assert.ok(!/ssh\.github\.com/.test(clone.script), 'pas de détour par le 443 hors de GitHub');
        assert.ok(!/ghp_|token|password/i.test(clone.script), 'aucun jeton dans le script de clonage');
        assert.equal(spawnSync('bash', ['-n'], { input: clone.script }).status, 0);
      } finally { await f.close(); }
    });
    it('Brains: la vraie erreur de git est montrée, avec la bonne explication (dépôt non vu, réseau, clé refusée, clonage raté)', async () => {
      let out = '';
      const a = goodAdmin().on(/ls-remote/, () => ok(out));
      const f = sshHub({ admin: a, hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))), extra: { brainsRepo: undefined } });
      const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAADEPLOYKEY brains-mini';
      try {
        f.hub.setup.addNode(NEW);
        await f.hub.setup.run('mini', confirmed());
        (f.hub.db as any).run(`UPDATE setup_steps SET state='ok' WHERE node_id='mini' AND step_id='login'`);
        const brains = async (repo: string, o: string) => { out = o; f.hub.setup.reset('mini', 'brains'); return (await f.hub.setup.run('mini', confirmed({ brainsRepo: repo }))).steps.find(x => x.id === 'brains')!; };
        const no = (err: string) => `cloned=no\npub=${PUB}\nerr=${err}\n`;
        // https: la machine essaie l'URL telle quelle, puis sa forme SSH (sa clé ne sert qu'en SSH), puis le 443 de GitHub
        let b = await brains('https://github.com/me/brains.git', no('git@github.com: Permission denied (publickey). fatal: Could not read from remote repository.'));
        assert.equal(b.state, 'manual'); assert.match(b.detail, /ajoute sa clé publique comme « deploy key »/); assert.match(b.detail, /La machine passe par SSH \(git@github\.com:me\/brains\.git\)/);
        assert.match(b.detail, /Erreur de git sur la machine : git@github\.com: Permission denied \(publickey\)/);
        assert.equal((b.data as any).git_error, 'git@github.com: Permission denied (publickey). fatal: Could not read from remote repository.');
        assert.equal((b.data as any).test_cmd, 'sudo -u agent ssh -T -i /home/agent/.ssh/id_ed25519_hub_brains -o IdentitiesOnly=yes git@github.com', 'chemin absolu: pas de « ~ » développé côté administrateur');
        let clone = a.calls.filter(c => /ls-remote/.test(c.script)).pop()!;
        assert.match(clone.script, /probe 'https:\/\/github\.com\/me\/brains\.git' \|\| probe 'git@github\.com:me\/brains\.git' \|\| \{ .*probe 'ssh:\/\/git@ssh\.github\.com:443\/me\/brains\.git'; \}/);
        assert.equal(spawnSync('bash', ['-n'], { input: clone.script }).status, 0);
        b = await brains('git@github.com:me/brains.git', no('ERROR: Repository not found. fatal: Could not read from remote repository.'));
        assert.equal(b.state, 'manual'); assert.match(b.detail, /ce dépôt ne lui est pas ouvert/); assert.equal((b.data as any).public_key, PUB); assert.doesNotMatch(b.detail, /passe par SSH/);
        b = await brains('git@github.com:me/brains.git', no('ssh: connect to host ssh.github.com port 443: Connection timed out fatal: Could not read from remote repository.'));
        assert.equal(b.state, 'failed'); assert.match(b.detail, /ne joint pas github\.com en SSH/); assert.match(b.detail, /ni par le port 443/);
        assert.equal((b.data as any).test_cmd, 'sudo -u agent ssh -T -i /home/agent/.ssh/id_ed25519_hub_brains -o IdentitiesOnly=yes -p 443 git@ssh.github.com');
        b = await brains('git@github.com:me/brains.git', 'cloned=no\nstage=clone\nerr=fatal: destination path \'/home/agent/brains\' already exists and is not an empty directory.\n');
        assert.equal(b.state, 'failed'); assert.match(b.detail, /lit bien le dépôt, mais le clonage dans ~\/brains a échoué/); assert.match(b.detail, /already exists/);
        b = await brains('https://github.com/me/brains.git', 'cloned=yes\nurl=ssh://git@ssh.github.com:443/me/brains.git\n');
        assert.equal(b.state, 'ok'); assert.match(b.detail, /par ssh:\/\/git@ssh\.github\.com:443\/me\/brains\.git/);
        // serveur Git sur un autre port: son empreinte est notée « [hôte]:port » dans known_hosts
        await brains('ssh://git@git.example.test:2223/srv/git/brains.git', no('x'));
        clone = a.calls.filter(c => /ls-remote/.test(c.script)).pop()!; assert.match(clone.script, /ssh-keygen -F "\[git\.example\.test\]:2223"/);
      } finally { await f.close(); }
    });
    it('Brains: le script de la machine, exécuté pour de vrai (faux git): https privé et port 22 bloqué → clone par le 443', async () => {
      const a = goodAdmin();
      const f = sshHub({ admin: a, hostKeys: scanOf(KEY('SHA256:' + 'A'.repeat(43))), extra: { brainsRepo: undefined } });
      const dir = mkdtempSync(join(tmpdir(), 'syshub-brains-'));
      try {
        // le faux git: https sans identifiants refusé, github.com:22 injoignable, ssh.github.com:443 répond
        mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'home', '.ssh'), { recursive: true });
        writeFileSync(join(dir, 'bin', 'git'), `#!/bin/sh
echo "git $* | $GIT_SSH_COMMAND" >> "$HOME/git.log"
case "$1" in
  ls-remote) case "$2" in
    ssh://git@ssh.github.com:443/*) [ -n "$NET_OK" ] && exit 0; echo "ssh: connect to host ssh.github.com port 443: Connection timed out" >&2; exit 128 ;;
    https://*) echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2; exit 128 ;;
    *) echo "Warning: Permanently added 'github.com' (ED25519) to the list of known hosts." >&2; echo "ssh: connect to host github.com port 22: Connection timed out" >&2; echo "fatal: Could not read from remote repository." >&2; exit 128 ;;
  esac ;;
  clone) mkdir -p "$4/.git" ;;
esac
exit 0
`, { mode: 0o755 });
        f.hub.setup.addNode(NEW);
        await f.hub.setup.run('mini', confirmed());
        (f.hub.db as any).run(`UPDATE setup_steps SET state='ok' WHERE node_id='mini' AND step_id='login'`);
        await f.hub.setup.run('mini', confirmed({ brainsRepo: 'https://github.com/me/brains.git' }));
        const script = a.calls.filter(c => /ls-remote/.test(c.script)).pop()!.script;
        const sh = (env: Record<string, string>) => spawnSync('bash', ['-c', `as_agent() { bash -c "$1"; }\n${script}`], { encoding: 'utf8', env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: join(dir, 'home'), ...env } });
        // 1er passage: rien n'ouvre le dépôt → la machine crée SA clé et donne l'erreur du dernier essai (le 443)
        let r = sh({});
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /^cloned=no$/m); assert.match(r.stdout, /^pub=ssh-ed25519 \S+ brains-/m);
        assert.match(r.stdout, /^err=ssh: connect to host ssh\.github\.com port 443: Connection timed out $/m);
        let log = readFileSync(join(dir, 'home', 'git.log'), 'utf8');
        assert.match(log, /ls-remote https:\/\/github\.com\/me\/brains\.git/); assert.match(log, /ls-remote git@github\.com:me\/brains\.git/); assert.match(log, /ls-remote ssh:\/\/git@ssh\.github\.com:443\/me\/brains\.git/);
        // 2e passage: le 443 répond → clone par le 443 avec la clé de la machine, gardée pour les pull suivants
        r = sh({ NET_OK: '1' });
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /^cloned=yes$/m); assert.match(r.stdout, /^url=ssh:\/\/git@ssh\.github\.com:443\/me\/brains\.git$/m);
        log = readFileSync(join(dir, 'home', 'git.log'), 'utf8');
        assert.match(log, /clone -q ssh:\/\/git@ssh\.github\.com:443\/me\/brains\.git \S+\/home\/brains \| ssh .*-i \S+id_ed25519_hub_brains -o IdentitiesOnly=yes/);
        assert.match(log, /-C \S+\/home\/brains config core\.sshCommand ssh .*ConnectTimeout=20/);
        assert.ok(existsSync(join(dir, 'home', 'brains', '.git')));
      } finally { rmSync(dir, { recursive: true, force: true }); await f.close(); }
    });
  });
});

describe('Installation automatique — mode local complet (aucun SSH)', () => {
  let t: TestHub; let base: string; let close: () => Promise<void>; let oldPath: string | undefined; let h: TestHub['hub'];
  before(async () => {
    oldPath = process.env.PATH; chmodSync(join(import.meta.dirname, 'stub', 'claude'), 0o755);
    process.env.PATH = `${join(import.meta.dirname, 'stub')}:${oldPath}`;
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build', 'qa', 'architect'] }] }); h = t.hub;
    writeFileSync(join(t.sb.brains, 'infra', 'mcp.yml'), 'version: 1\nservers:\n  brains:\n    preset: brains\n    default: true\n');
    h.mcp.reload();
    const server = createServerFor(h);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); };
  });
  after(async () => { process.env.PATH = oldPath; delete process.env.GIT_CLONE_PREFIX; await close(); });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() as any };
  };

  it('GET /api/setup décrit les étapes et le contexte; POST ajoute la machine (en pause), les erreurs sont des 400', async () => {
    const g = await call('GET', '/api/setup');
    assert.equal(g.status, 200); assert.equal(g.json.localMode, true); assert.deepEqual(g.json.steps.map((s: any) => s.id), STEPS.map(s => s.id));
    assert.equal((await call('POST', '/api/setup/nodes', { id: 'Bad Id', caps: ['build'], local: true })).status, 400);
    assert.equal((await call('POST', '/api/setup/nodes', { id: 'dev', caps: ['build'], local: true })).status, 400, 'doublon');
    const c = await call('POST', '/api/setup/nodes', { id: 'neuf', caps: ['build', 'qa'], local: true });
    assert.equal(c.status, 201); assert.ok(c.json.steps.every((s: any) => s.state === 'pending'));
    assert.ok(h.runs.nodeRows().find(r => r.id === 'neuf')!.paused, 'en pause avant la fin de l\'installation');
    assert.equal((await call('GET', '/api/setup/inconnu')).status, 404); assert.equal((await call('POST', '/api/setup/inconnu/run', {})).status, 404);
  });
  it('installation de bout en bout via l\'API: toutes les étapes passent, la config MCP du hub est appliquée, la machine est activée', async () => {
    execFileSync('git', ['clone', '--bare', '-q', t.sb.origin('demo'), join(t.sb.root, 'origin', 'acme', 'demo.git')]);
    process.env.GIT_CLONE_PREFIX = `${join(t.sb.root, 'origin')}/`;
    const r = await call('POST', '/api/setup/neuf/run', { wait: true, owners: ['acme'], repos: ['acme/demo'] });
    assert.equal(r.status, 200);
    const by = Object.fromEntries(r.json.steps.map((s: any) => [s.id, s]));
    for (const id of ['hostkey', 'key']) assert.equal(by[id].state, 'skipped', id);
    for (const s of r.json.steps) assert.ok(['ok', 'skipped'].includes(s.state), `${s.id}: ${s.state} — ${s.detail}`);
    assert.equal(r.json.done, true);
    assert.match(by.repos.detail, /acme\/demo \(cloné\)/);
    assert.match(by.mcp.detail, /1 serveur\(s\) appliqué\(s\)/, 'la config MCP faite sur le hub arrive toute seule sur la nouvelle machine');
    assert.equal(h.mcp.overview().nodes.find((n: any) => n.id === 'neuf')?.state, 'synced');
    assert.ok(!h.runs.nodeRows().find(x => x.id === 'neuf')!.paused, 'activée à la fin');
    const home = loadNodes(t.sb.brains).find(n => n.id === 'neuf')!.local!.hub_home;
    for (const f of ['bin/entry.sh', 'bin/run.sh', 'mcp/brains-server.mjs', 'mcp-state/config.json', 'owners.allow', '../work/demo/README.md']) assert.ok(existsSync(join(home, f)), f);
    assert.equal(readFileSync(join(home, 'owners.allow'), 'utf8').trim(), 'acme');
  });
  it('la machine installée prend un vrai run, avec le MCP brains attaché automatiquement', async () => {
    const id = h.runs.launch({ nodeId: 'neuf', task: agentTask('STUB write a.txt ok\nSTUB commit ajout', { branch: 'setup/test-run' }) });
    const run = await settle(h, id); assert.equal(run.state, 'done', run.note ?? '');
  });
  it('hubctl setup: ajoute et installe une machine par le hub en marche (même assistant que l\'interface), code 0 à la fin, aucun identifiant sur la ligne de commande', async () => {
    const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
    const args = ['--disable-warning=ExperimentalWarning', cli, 'setup', 'viacli', '--add', '--local', '--caps', 'build,qa', '--url', base, '--owners', 'acme', '--repos', 'acme/demo'];
    const { stdout } = await promisify(execFile)(process.execPath, args, { env: process.env });   // asynchrone: le hub tourne dans ce même processus
    assert.match(stdout, /Machine viacli ajoutée/); assert.match(stdout, /\[ok\]\s+Connexions MCP du hub/); assert.match(stdout, /Machine viacli installée et activée/);
    assert.ok(!h.runs.nodeRows().find(x => x.id === 'viacli')!.paused);
    // relancée, la commande ne refait rien (idempotente) et sort toujours avec 0
    const again = await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'setup', 'viacli', '--url', base], { env: process.env });
    assert.match(again.stdout, /installée et activée/);
    // une machine inconnue est une erreur claire, pas un plantage
    await assert.rejects(promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'setup', 'fantome', '--url', base], { env: process.env }), (e: any) => /machine inconnue/.test(`${e.stderr}${e.stdout}`) || e.code !== 0);
  });
  it('relancer une installation terminée ne refait rien et ne casse rien; `reset` puis relance rejoue seulement la fin', async () => {
    const r = await call('POST', '/api/setup/neuf/run', { wait: true }); assert.equal(r.json.done, true);
    assert.equal((await call('POST', '/api/setup/neuf/reset', { from: 'mcp' })).json.steps.find((s: any) => s.id === 'mcp').state, 'pending');
    const r2 = await call('POST', '/api/setup/neuf/run', { wait: true }); assert.equal(r2.json.done, true);
    assert.equal((await call('POST', '/api/setup/neuf/reset', { from: 'nimporte' })).status, 400);
  });
  it('une seule installation à la fois par machine (409), et la réponse arrive tout de suite (202) quand on ne demande pas d\'attendre', async () => {
    await call('POST', '/api/setup/nodes', { id: 'lent', caps: ['build'], local: true });
    const a = await call('POST', '/api/setup/lent/run', {});
    assert.equal(a.status, 202); assert.equal(a.json.running, true);
    const b = await call('POST', '/api/setup/lent/run', {}); assert.equal(b.status, 409);
    assert.equal((await call('POST', '/api/setup/lent/reset', { from: 'reach' })).status, 409);
    await waitFor(() => !h.setup.isRunning('lent'), 30_000, 'fin de l\'installation lente');
    assert.equal(h.setup.snapshot('lent')!.done, true);
  });
  it('la machine locale n\'est possible qu\'en mode local; un jeton dans l\'URL des Brains est refusé avec un 400', async () => {
    assert.equal((await call('POST', '/api/setup/neuf/run', { brainsRepo: 'https://me:ghp_abc@github.com/me/brains.git' })).status, 400);
    assert.equal((await call('POST', '/api/setup/neuf/run', { confirmFingerprint: 'pas-une-empreinte' })).status, 400);
    assert.equal((await call('POST', '/api/setup/neuf/run', { owners: ['x y'] })).status, 400);
    assert.equal((await call('POST', '/api/setup/neuf/run', { repos: ['../etc/passwd'] })).status, 400);
    assert.equal((await call('POST', '/api/setup/neuf/run', { repos: ['a b/c'] })).status, 400);
  });
  it('l\'avancement est diffusé en direct (événements « setup ») et le journal du hub garde la trace de chaque étape', async () => {
    const seen: string[] = []; const ac = new AbortController();
    const res = await fetch(base + '/api/events', { signal: ac.signal }); const reader = res.body!.getReader(); const dec = new TextDecoder();
    void (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; seen.push(dec.decode(value)); } } catch { /* fermé */ } })();
    await call('POST', '/api/setup/nodes', { id: 'direct', caps: ['qa'], local: true });
    await call('POST', '/api/setup/direct/run', { wait: true });
    ac.abort();
    assert.match(seen.join(''), /event: setup\ndata: "direct"/);
    const logs = h.logs.query({ node: 'direct', kind: 'setup', limit: 200 }).map(l => l.text).join('\n');
    assert.match(logs, /installation direct: Scripts du moteur sur la machine → ok/); assert.match(logs, /installation direct: Machine activée → ok/);
  });
});
void sleep;
