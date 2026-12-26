import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHub, waitFor, type TestHub } from './helpers.ts';
import { PKG_ROOT } from '../src/install.ts';
import { Db } from '../src/db.ts';
import { DockerHosts } from '../src/docker.ts';
import type { NodeConf } from '../src/types.ts';

// Tout passe par le faux docker (test/stub/docker): jamais le vrai Docker de la machine.
const STUB = join(PKG_ROOT, 'test', 'stub');
const iso = (secAgo: number) => new Date(Date.now() - secAgo * 1000).toISOString();
let n = 0;
const ctr = (name: string, labels: Record<string, string>, secAgo = 3600) => ({ Id: `${(++n).toString(16).padStart(4, '0')}${'a'.repeat(60)}`, Name: `/${name}`, Created: iso(secAgo), State: { Status: 'running' }, Config: { Image: 'nginx:alpine', Labels: labels }, NetworkSettings: { Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '32768' }] } } });
const P = 'com.docker.compose.project';

function box(state: object) {
  const root = mkdtempSync(join(tmpdir(), 'hub-docker-')); const hub = join(root, 'hub'); const st = join(root, 'stub'); const home = join(root, 'home');
  mkdirSync(hub, { recursive: true }); mkdirSync(st, { recursive: true }); mkdirSync(home, { recursive: true });
  writeFileSync(join(st, 'docker.json'), JSON.stringify(state));
  const run = (args: string[], input = '', env: Record<string, string> = {}) => spawnSync('bash', [join(PKG_ROOT, 'node', 'docker-host.sh'), ...args],
    { input, encoding: 'utf8', env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HUB_HOME: hub, HOME: home, STUB_STATE: st, ...env } });
  const docker = () => JSON.parse(readFileSync(join(st, 'docker.json'), 'utf8'));
  return { root, hub, home, run, docker, done: () => rmSync(root, { recursive: true, force: true }) };
}

describe('VM Docker partagée: le nettoyeur supprime ce que plus aucun agent n\'utilise (faux docker)', () => {
  it('status sans accès au démon (docker écrit une ligne vide et échoue): « absent » tout court, jamais une version vide', () => {
    const d = mkdtempSync(join(tmpdir(), 'dk-')); mkdirSync(join(d, 'bin'));
    try {
      writeFileSync(join(d, 'bin', 'docker'), '#!/bin/bash\ncase "$1" in compose) echo 2.40.3 ;; version) echo; echo "permission denied" >&2; exit 1 ;; *) exit 1 ;; esac\n'); chmodSync(join(d, 'bin', 'docker'), 0o755);
      const r = spawnSync('bash', [join(import.meta.dirname, '..', 'node', 'docker-host.sh'), 'status'], { encoding: 'utf8', env: { ...process.env, HUB_HOME: d, PATH: `${join(d, 'bin')}:${process.env.PATH}` } });
      assert.equal(r.status, 0, r.stderr); const s = JSON.parse(r.stdout); assert.equal(s.docker, 'absent'); assert.equal(s.compose, '2.40.3');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  it('propriétaires actifs gardés; pile d\'un workflow fini supprimée avec réseaux et volumes; orphelin supprimé; « keep » gardé', () => {
    const b = box({
      containers: [
        ctr('hub-p_aaaaaa111111-web-1', { [P]: 'hub-p_aaaaaa111111', 'com.docker.compose.service': 'web' }),
        ctr('hub-p_aaaaaa111111-db-db-1', { [P]: 'hub-p_aaaaaa111111-db' }),
        ctr('api', { 'syshub.owner': 'p_bbbbbb222222' }),
        ctr('perdu', {}),
        ctr('registry', { 'syshub.keep': 'true' }),
      ],
      networks: [{ name: 'hub-p_aaaaaa111111_default', labels: { [P]: 'hub-p_aaaaaa111111' } }, { name: 'a-la-main', labels: { 'syshub.owner': 'p_aaaaaa111111' } }, { name: 'autre', labels: {} }],
      volumes: [{ name: 'hub-p_aaaaaa111111_data', labels: { [P]: 'hub-p_aaaaaa111111' } }, { name: 'v-b', labels: { 'syshub.owner': 'p_bbbbbb222222' } }],
      images: ['hub-p_aaaaaa111111-web:latest', 'syshub-cache/demo-web:last', 'outil-a:1', 'nginx:alpine', 'hub-p_bbbbbb222222-api:latest'],
      imageLabels: { 'hub-p_aaaaaa111111-web:latest': { [P]: 'hub-p_aaaaaa111111' }, 'syshub-cache/demo-web:last': { [P]: 'hub-p_aaaaaa111111', 'syshub.owner': 'p_aaaaaa111111' }, 'outil-a:1': { 'syshub.owner': 'p_aaaaaa111111' }, 'hub-p_bbbbbb222222-api:latest': { [P]: 'hub-p_bbbbbb222222' } },
    });
    try {
      const st = JSON.parse(b.run(['stacks']).stdout);
      assert.deepEqual(st.containers.map((c: any) => c.owner), ['p_aaaaaa111111', 'p_aaaaaa111111', 'p_bbbbbb222222', null, null]);
      assert.deepEqual(st.containers[0].ports, ['32768:80/tcp']);
      assert.ok(st.containers[0].created > 0 && Date.now() / 1000 - st.containers[0].created > 3500);
      const r = b.run(['active'], JSON.stringify({ owners: ['p_bbbbbb222222', '../evil', 'x'] }));
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal(out.fresh, true);
      assert.deepEqual(out.removed.map((g: any) => [g.owner, g.containers.length]).sort(), [['-', 1], ['p_aaaaaa111111', 2]]);
      assert.match(out.removed.find((g: any) => g.owner === '-').reason, /orphelin/);
      const d = b.docker();
      assert.deepEqual(d.containers.map((c: any) => c.Name), ['/api', '/registry']);
      assert.deepEqual(d.networks.map((x: any) => x.name), ['autre'], 'réseaux de la pile et du propriétaire supprimés');
      assert.deepEqual(d.volumes.map((x: any) => x.name), ['v-b'], 'volume de la pile supprimé, celui du propriétaire actif gardé');
      assert.deepEqual(d.images, ['syshub-cache/demo-web:last', 'nginx:alpine', 'hub-p_bbbbbb222222-api:latest'], 'images construites par la pile et par le propriétaire supprimées; image gardée pour la prochaine relecture, image téléchargée et pile active gardées');
      assert.match(readFileSync(join(b.root, 'stub', 'docker.calls'), 'utf8'), /^builder prune -f --filter until=(24|168)h$/m, 'vieux cache de construction purgé');
      assert.deepEqual(JSON.parse(readFileSync(join(b.hub, 'docker', 'active.json'), 'utf8')).owners, ['p_bbbbbb222222'], 'propriétaires invalides ignorés');
      const log = readFileSync(join(b.hub, 'docker', 'reaper.log'), 'utf8');
      assert.match(log, /supprimé owner=p_aaaaaa111111 raison="plus aucun agent actif" conteneurs=hub-p_aaaaaa111111-web-1,hub-p_aaaaaa111111-db-db-1/);
      // arrêt manuel depuis le hub
      const s = JSON.parse(b.run(['stop', 'p_bbbbbb222222']).stdout);
      assert.deepEqual(s.removed[0].containers, ['api']);
      assert.equal(b.run(['stop', 'p_x; rm -rf /']).status, 1);
    } finally { b.done(); }
  });

  it('disque de la VM: de la place, le cache de construction sert 7 jours; presque plein, les images gardées et le cache partent', () => {
    const st = { containers: [ctr('hub-p_eeeeee555555-web-1', { [P]: 'hub-p_eeeeee555555' }, 3600)], networks: [], volumes: [], images: ['syshub-cache/demo-web:last', 'nginx:alpine'], imageLabels: { 'syshub-cache/demo-web:last': { 'syshub.app': 'web' } } };
    const calls = (b: ReturnType<typeof box>) => readFileSync(join(b.root, 'stub', 'docker.calls'), 'utf8');
    const wide = box(st);
    try {
      assert.equal(wide.run(['active'], JSON.stringify({ owners: [] }), { HUB_FREE_GB: '60' }).status, 0);
      assert.match(calls(wide), /^builder prune -f --filter until=168h$/m); assert.ok(wide.docker().images.includes('syshub-cache/demo-web:last'), 'gardée');
    } finally { wide.done(); }
    const full = box(st);
    try {
      const r = full.run(['active'], JSON.stringify({ owners: [] }), { HUB_FREE_GB: '4' }); assert.equal(r.status, 0, r.stderr); assert.ok(JSON.parse(r.stdout), 'la sortie reste lisible par le hub');
      assert.match(calls(full), /^builder prune -f --filter until=1h$/m); assert.deepEqual(full.docker().images, ['nginx:alpine'], 'images gardées retirées, le reste non');
      assert.match(readFileSync(join(full.hub, 'docker', 'reaper.log'), 'utf8'), /disque presque plein \(4 Go libres\)/);
    } finally { full.done(); }
  });

  it('délai de grâce: un workflow tout juste fini garde ses conteneurs; hub muet: seuls les très vieux partent', () => {
    const b = box({ containers: [ctr('neuf', { 'syshub.owner': 'p_cccccc333333' }, 30), ctr('vieux', { 'syshub.owner': 'p_dddddd444444' }, 8 * 3600)], networks: [], volumes: [] });
    try {
      // p_cccccc333333 vient d'être vu actif, il ne l'est plus: gardé pendant la grâce
      b.run(['active'], JSON.stringify({ owners: ['p_cccccc333333', 'p_dddddd444444'] }));
      const r1 = JSON.parse(b.run(['active'], JSON.stringify({ owners: [] })).stdout);
      assert.deepEqual(r1.removed, [], 'rien avant la fin de la grâce');
      const r2 = JSON.parse(b.run(['active'], JSON.stringify({ owners: [] }), { HUB_DOCKER_GRACE: '0' }).stdout);
      assert.equal(r2.removed.length, 2, 'grâce écoulée: supprimés');
    } finally { b.done(); }
    const c = box({ containers: [ctr('neuf', { 'syshub.owner': 'p_cccccc333333' }, 60), ctr('vieux', { 'syshub.owner': 'p_dddddd444444' }, 8 * 3600)], networks: [], volumes: [] });
    try {
      mkdirSync(join(c.hub, 'docker'), { recursive: true });
      writeFileSync(join(c.hub, 'docker', 'active.json'), JSON.stringify({ ts: Math.floor(Date.now() / 1000) - 7200, owners: [] }));
      const r = JSON.parse(c.run(['reap', 'timer']).stdout);
      assert.equal(r.fresh, false);
      assert.deepEqual(r.removed.map((g: any) => g.containers[0]), ['vieux'], 'hub muet: seulement au-delà de la durée maximale');
      assert.match(r.removed[0].reason, /hub sans nouvelles/);
    } finally { c.done(); }
  });

  it('accès d\'une machine de dev: clé réduite à « docker system dial-stdio », sans doublon, retirable; clé invalide refusée', () => {
    const b = box({ containers: [], networks: [], volumes: [] });
    try {
      mkdirSync(join(b.home, '.ssh'), { recursive: true });
      writeFileSync(join(b.home, '.ssh', 'authorized_keys'), 'restrict,command="/home/agent/hub/bin/entry.sh" ssh-ed25519 AAAAHUBKEYHUBKEYHUBKEYHUBKEYHUBKEYHUBKEYHUBKEYHUBKEY hub-docker\n');
      const key = `ssh-ed25519 ${'A'.repeat(68)} hub-docker-dev`;
      assert.equal(b.run(['allow'], key + '\n').status, 0);
      assert.equal(b.run(['allow'], key + '\n').status, 0);
      const ak = readFileSync(join(b.home, '.ssh', 'authorized_keys'), 'utf8').trim().split('\n');
      assert.equal(ak.length, 2, 'clé du hub gardée, clé du dev une seule fois');
      assert.equal(ak[1], `restrict,command="docker system dial-stdio" ${key}`);
      assert.equal(b.run(['allow'], 'ssh-rsa AAAA x\n').status, 1);
      assert.equal(b.run(['allow'], `command="sh" ${key}\n`).status, 1, 'pas d\'options glissées dans la clé');
      b.run(['revoke'], key + '\n');
      assert.equal(readFileSync(join(b.home, '.ssh', 'authorized_keys'), 'utf8').trim().split('\n').length, 1);
    } finally { b.done(); }
  });

  it('machine de dev: bloc ssh géré (en tête, empreinte stricte), env pour run.sh, retrait propre; entrées invalides refusées', () => {
    const root = mkdtempSync(join(tmpdir(), 'hub-dclient-')); const home = join(root, 'home'); const hub = join(root, 'hub');
    mkdirSync(join(home, '.ssh'), { recursive: true }); writeFileSync(join(home, '.ssh', 'config'), 'Host *\n  ServerAliveInterval 30\n');
    const run = (cmd: string, input = '') => spawnSync('bash', [join(PKG_ROOT, 'node', 'docker-client.sh'), cmd], { input, encoding: 'utf8', env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HOME: home, HUB_HOME: hub, STUB_STATE: root } });
    try {
      const pub = run('key').stdout.trim(); assert.match(pub, /^ssh-ed25519 \S+ hub-docker-/);
      assert.equal(run('key').stdout.trim(), pub, 'la clé n\'est créée qu\'une fois');
      const kh = 'syshub-docker.orb.local ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
      assert.equal(run('config', JSON.stringify({ host: 'syshub-docker.orb.local; rm -rf ~', port: 22, user: 'agent', known_hosts: [kh] })).status, 1, 'hôte refusé');
      assert.equal(run('config', JSON.stringify({ host: 'syshub-docker.orb.local', port: 22, user: 'agent', known_hosts: [] })).status, 1, 'sans empreinte: refusé');
      assert.equal(run('config', JSON.stringify({ host: 'syshub-docker.orb.local', port: 22, user: 'agent', known_hosts: ['x\nProxyCommand evil'] })).status, 1);
      const r = run('config', JSON.stringify({ host: 'syshub-docker.orb.local', port: 22, user: 'agent', known_hosts: [kh] }));
      assert.equal(r.status, 0, r.stderr);
      const cfg = readFileSync(join(home, '.ssh', 'config'), 'utf8');
      assert.match(cfg, /^# >>> sys-hub docker[^\n]*\nHost syshub-docker\n  HostName syshub-docker\.orb\.local\n  Port 22\n  User agent\n  IdentityFile \S+id_ed25519_hub_docker\n  IdentitiesOnly yes\n  UserKnownHostsFile \S+known_hosts\n  StrictHostKeyChecking yes\n/);
      assert.match(cfg, /Host \*\n  ServerAliveInterval 30\n$/, 'la config existante est gardée, après le bloc');
      run('config', JSON.stringify({ host: 'syshub-docker.orb.local', port: 2200, user: 'agent', known_hosts: [kh] }));
      assert.equal(readFileSync(join(home, '.ssh', 'config'), 'utf8').match(/Host syshub-docker/g)!.length, 1, 'un seul bloc, remplacé');
      assert.equal(readFileSync(join(hub, 'docker', 'env'), 'utf8'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=syshub-docker.orb.local\n');
      const s = JSON.parse(run('status').stdout);
      assert.equal(s.cli, '27.0.0-stub'); assert.equal(s.configured, true); assert.equal(s.reach, 'ok');
      run('remove');
      assert.equal(readFileSync(join(home, '.ssh', 'config'), 'utf8'), 'Host *\n  ServerAliveInterval 30\n');
      assert.ok(!existsSync(join(hub, 'docker', 'env')));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('hub: workflow en cours = conteneurs gardés; workflow fini = supprimés au passage suivant; l\'agent reçoit DOCKER_HOST et son projet compose', async () => {
    const t: TestHub = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }, { id: 'dock', caps: ['docker'] }] });
    // seulement les passages de ce test: le premier automatique (3 s après le démarrage) en cours, tick() ne ferait rien
    const auto = t.hub.docker as unknown as { timer: NodeJS.Timeout; first: NodeJS.Timeout }; clearInterval(auto.timer); clearTimeout(auto.first);
    try {
      const nodeHub = (id: string) => t.hub.nodes().find(x => x.id === id)!.local!.hub_home;
      assert.deepEqual(t.hub.mcp.overview().nodes.map((n: { id: string }) => n.id), ['dev'], 'la VM Docker reste hors de la synchronisation MCP');
      // la machine de dev a reçu l'accès (ici sans SSH: on écrit ce que « config » aurait écrit)
      mkdirSync(join(nodeHub('dev'), 'docker'), { recursive: true });
      writeFileSync(join(nodeHub('dev'), 'docker', 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=syshub-docker.orb.local\n');
      const id = await t.hub.engine.start('name: d\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: b, type: agent, role: build, node_cap: build, prompt: "STUB env DOCKER_HOST COMPOSE_PROJECT_NAME HUB_DOCKER_OWNER\\nSTUB bash for i in $(seq 300); do [ -e $STUB_STATE/fini ] && break; sleep 0.1; done" }\nedges:\n  - { from: task, to: b }\n', 'Lance la pile');
      const run = await waitFor(() => t.hub.db.get<{ id: string; state: string }>(`SELECT id, state FROM runs WHERE pipeline_run_id=? AND state='running'`, id), 20_000, 'agent au travail');
      // l'agent « lance » sa pile sur la VM (faux docker partagé par les deux machines du bac à sable)
      const st = join(t.sb.stubState, 'docker.json');
      writeFileSync(st, JSON.stringify({ containers: [ctr(`hub-${id}-web-1`, { [P]: `hub-${id}` }), ctr('vieux', { 'syshub.owner': 'p_eeeeee555555' })], networks: [], volumes: [] }));
      assert.deepEqual(t.hub.docker.activeOwners(), [id]);
      await t.hub.docker.tick();
      assert.equal(t.hub.docker.last.dock!.ok, true, t.hub.docker.last.dock!.error);
      assert.deepEqual(JSON.parse(readFileSync(st, 'utf8')).containers.map((c: any) => c.Name), [`/hub-${id}-web-1`], 'pile du workflow en cours gardée, l\'autre (jamais vu actif, vieille) supprimée');
      const view = await t.hub.docker.stacks('dock');
      assert.equal(view.stacks[0]!.owner, id); assert.equal(view.stacks[0]!.kind, 'pipeline'); assert.equal(view.stacks[0]!.active, true);
      assert.match(view.stacks[0]!.label, /^d · Lance la pile/);
      writeFileSync(join(t.sb.stubState, 'fini'), '');        // l'agent travaille jusqu'ici, même sur une machine très chargée
      await waitFor(() => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)!.state === 'done', 20_000, 'workflow fini');
      const env = readFileSync(join(t.sb.stubState, `env-${run.id}`), 'utf8');
      assert.match(env, /^DOCKER_HOST=ssh:\/\/syshub-docker$/m); assert.match(env, new RegExp(`^COMPOSE_PROJECT_NAME=hub-${id}$`, 'm')); assert.match(env, new RegExp(`^HUB_DOCKER_OWNER=${id}$`, 'm'));
      const role = readFileSync(join(nodeHub('dev'), 'runs', run.id, 'role.md'), 'utf8');
      assert.match(role, /## Docker \(VM partagée\)[\s\S]*syshub-docker\.orb\.local[\s\S]*--label syshub\.owner=\$HUB_DOCKER_OWNER/);
      // fini: plus actif; la grâce (5 min) protège encore, puis le nettoyeur supprime
      assert.deepEqual(t.hub.docker.activeOwners(), []);
      await t.hub.docker.tick();
      assert.equal(JSON.parse(readFileSync(st, 'utf8')).containers.length, 1, 'encore là pendant la grâce');
      const seen = join(nodeHub('dock'), 'docker', 'seen.json'); const s = JSON.parse(readFileSync(seen, 'utf8')); s[id] -= 600; writeFileSync(seen, JSON.stringify(s));
      await t.hub.docker.tick();
      assert.equal(JSON.parse(readFileSync(st, 'utf8')).containers.length, 0, 'supprimée après la grâce');
      const logs = t.hub.db.all<{ text: string }>(`SELECT text FROM logs WHERE kind='docker'`).map(l => l.text).join('\n');
      assert.match(logs, new RegExp(`VM Docker dock : conteneurs supprimés \\(plus aucun agent actif\\) : hub-${id}-web-1 · ${id}`));
      await assert.rejects(t.hub.docker.stacks('dev'), /n'est pas une VM Docker/);
      await assert.rejects(t.hub.docker.stopOwner('dock', 'p_x;ls'), /propriétaire invalide/);
    } finally { await t.close(); }
  });

  // Le hub parti (connexion coupée, hub redémarré, page fermée), le flux de la VM doit s'arrêter seul. Avant: « kill -0 %1 »,
  // qui en bash 5.2 tourne sans fin à 100 % de CPU quand le jq d'un tube est mort et pas docker events (flux orphelins
  // sur la VM, un par coupure); et sans conteneur, rien ne s'écrivait: la coupure ne se voyait jamais.
  for (const [what, events] of [['jq des événements tué par la coupure', 2], ['rien à écrire (aucun conteneur, aucun événement)', 0]] as const) {
    it(`direct: le hub parti, le flux de la VM s'arrête seul et ne laisse rien (${what})`, async () => {
      const ev = Array.from({ length: events }, (_, i) => ({ Type: 'container', Action: 'start', Actor: { ID: `abcdef12345${i}`, Attributes: { name: `web-${i}` } }, time: 1797000000 + i }));
      const b = box({ containers: [], networks: [], volumes: [], events: ev, stats: [] });
      const st = join(b.root, 'stub');
      const mine = () => spawnSync('pgrep', ['-f', 'test/stub/docker (events|stats)'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
        .filter(pid => spawnSync('ps', ['eww', '-o', 'command=', '-p', pid], { encoding: 'utf8' }).stdout.includes(`STUB_STATE=${st}`));
      const w = spawn('bash', [join(PKG_ROOT, 'node', 'docker-host.sh'), 'watch'], { stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HUB_HOME: b.hub, HOME: b.home, STUB_STATE: st, HUB_DOCKER_BEAT: '1' } });
      try {
        const exited = new Promise<number | null>((r) => w.on('exit', (code) => r(code)));
        await waitFor(() => mine().length >= 2 || null, 10_000, 'flux démarré (faux docker events + stats)');
        w.stdout!.destroy();                                       // le hub ne lit plus: comme une connexion coupée
        const code = await Promise.race([exited, new Promise<'bloqué'>((r) => setTimeout(() => r('bloqué'), 8000))]);
        assert.notEqual(code, 'bloqué', 'le flux doit s\'arrêter seul (avant: bloqué, 100 % de CPU sous bash 5.2)');
        await waitFor(() => mine().length === 0 || null, 5000, 'docker events et stats arrêtés avec lui');
      } finally { if (w.exitCode === null) w.kill('SIGKILL'); for (const pid of mine()) spawnSync('kill', ['-9', pid]); b.done(); }
    });
  }
  it('direct: tant que l\'interface regarde, un flux « docker-watch » donne les changements de conteneurs et les mesures; fermé ensuite', async () => {
    const t: TestHub = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }, { id: 'dock', caps: ['docker'] }] });
    const WEB = 'hub-p_aaaaaa111111-web-1';
    // seulement les flux de CE bac à sable (STUB_STATE dans leur environnement): une démo qui tourne à côté a les siens
    const leftovers = () => spawnSync('pgrep', ['-f', 'test/stub/docker (events|stats)'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
      .filter(pid => spawnSync('ps', ['eww', '-o', 'command=', '-p', pid], { encoding: 'utf8' }).stdout.includes(`STUB_STATE=${t.sb.stubState}`)).join('\n');
    try {
      writeFileSync(join(t.sb.stubState, 'docker.json'), JSON.stringify({ containers: [], networks: [], volumes: [],
        events: [{ Type: 'container', Action: 'start', Actor: { ID: 'abcdef1234567890', Attributes: { name: WEB, [P]: 'hub-p_aaaaaa111111' } }, time: 1797000000 },
          { Type: 'container', Action: 'die', Actor: { ID: 'abcdef1234567890', Attributes: { name: WEB, exitCode: '137', 'syshub.owner': 'p_aaaaaa111111' } }, time: 1797000001 }],
        stats: [{ BlockIO: '0B / 0B', CPUPerc: '1.25%', Container: 'abcdef123456', ID: 'abcdef123456', MemPerc: '0.61%', MemUsage: '12.5MiB / 2GiB', Name: WEB, NetIO: '1kB / 2kB', PIDs: '3' }] }));
      const got: { host: string; event?: { action: string; name: string; exit: string | null; owner: string | null; project: string | null }; stats?: unknown[] }[] = [];
      t.hub.bus.on('push', (m: { type: string; data: never }) => { if (m.type === 'docker-live') got.push(m.data); });
      (t.hub.docker as unknown as { o: { watchIdleMs: number } }).o.watchIdleMs = 3000;
      assert.deepEqual(t.hub.docker.watch('dock'), { live: null });
      assert.throws(() => t.hub.docker.watch('dev'), /n'est pas une VM Docker/);
      await waitFor(() => got.some(x => x.stats), 10_000, 'mesures reçues');
      assert.deepEqual(got.filter(x => x.event).map(x => [x.host, x.event!.action, x.event!.name, x.event!.exit, x.event!.owner, x.event!.project]),
        [['dock', 'start', WEB, null, null, 'hub-p_aaaaaa111111'], ['dock', 'die', WEB, '137', 'p_aaaaaa111111', null]]);
      assert.deepEqual(got.find(x => x.stats)!.stats, [{ name: WEB, cpu: '1.25%', mem: '12.5MiB / 2GiB', memp: '0.61%', net: '1kB / 2kB', pids: '3' }]);
      assert.equal(t.hub.docker.live.dock.events[0].action, 'die', 'le plus récent d\'abord');
      assert.ok(t.hub.docker.watching('dock')); assert.notEqual(leftovers(), '', 'le flux tourne (faux docker events + stats)');
      t.hub.docker.watch('dock');                                 // l'interface regarde encore: le même flux
      assert.equal(readFileSync(join(t.sb.stubState, 'docker.calls'), 'utf8').split('\n').filter(l => l.startsWith('events ')).length, 1, 'un seul flux');
      // plus personne ne regarde: le flux se ferme, sans laisser de processus derrière
      await waitFor(() => !t.hub.docker.watching('dock'), 15_000, 'flux fermé');
      await waitFor(() => leftovers() === '', 5000, 'processus du flux arrêtés');
    } finally { await t.close(); }
  });
});
void execFileSync;

// Les tests sur la machine de test, les applications en ligne sur l'hébergement: chaque machine d'agents a SA VM Docker.
// Transport simulé (aucun SSH, rien dans le vrai ~/.ssh): ce que chaque machine a reçu, et les clés acceptées par chaque VM.
describe('plusieurs VM Docker: chaque machine d\'agents a la sienne', () => {
  const N = (id: string, caps: string[], host: string, user = 'agent'): NodeConf => ({ id, caps, max_parallel: 1, host, user });
  function setup() {
    const data = mkdtempSync(join(tmpdir(), 'hub-vms-')); const db = new Db(':memory:');
    // « test-docker »: la machine de test, ajoutée une 2e fois avec la seule capacité docker et un autre utilisateur
    let nodes = [N('dev', ['build'], '10.0.0.1'), N('test', ['qa'], '10.0.0.3'), N('host', ['docker'], '10.0.0.4'), N('test-docker', ['docker'], '10.0.0.3', 'agentdocker')];
    writeFileSync(join(data, 'known_hosts'), nodes.map(n => `${n.host} ssh-ed25519 AAAAcle${n.host}`).join('\n') + '\n');
    const env: Record<string, { host: string; user: string }> = {}; const keys: Record<string, Set<string>> = { host: new Set(), 'test-docker': new Set() };
    const down = new Set<string>(); const logs: string[] = [];
    const d = new DockerHosts({ db, data, nodes: () => nodes, log: m => logs.push(m), transport: { exec: async (n, cmd, stdin = '') => {
      const ok = (o: unknown = { ok: true }) => ({ code: 0, stdout: `${typeof o === 'string' ? o : JSON.stringify(o)}\n`, stderr: '' });
      if (down.has(n.id)) return { code: 255, stdout: '', stderr: 'connexion refusée' };
      if (cmd === 'docker-client-status') return ok({ cli: '29.1.3', compose: '2.40', configured: !!env[n.id], host: env[n.id]?.host ?? '', reach: env[n.id] ? 'ok' : 'none', server: '29.1.3' });
      if (cmd === 'docker-client-key') return ok(`ssh-ed25519 ${'A'.repeat(68)} hub-docker-${n.id}`);
      if (cmd === 'docker-allow') { keys[n.id]!.add(stdin.trim().split(' ')[2]!); return ok(); }
      if (cmd === 'docker-revoke') { keys[n.id]!.delete(stdin.trim().split(' ')[2]!); return ok(); }
      if (cmd === 'docker-client-config') { const j = JSON.parse(stdin); assert.ok(j.known_hosts.every((l: string) => l.startsWith(`${j.host} `)), 'empreinte de cette VM'); env[n.id] = { host: j.host, user: j.user }; return ok(); }
      if (cmd === 'docker-client-remove') { delete env[n.id]; return ok(); }
      throw new Error(`commande inattendue: ${cmd}`);
    } } });
    return { d, db, env, keys, down, logs, setNodes: (f: (n: NodeConf[]) => NodeConf[]) => { nodes = f(nodes); }, done: () => rmSync(data, { recursive: true, force: true }) };
  }
  const busy = (db: Db, state: string, purpose: string | null = null) => db.run('INSERT INTO runs(id,node_id,state,purpose,task) VALUES(?,?,?,?,?)', 'r_travail1', 'test', state, purpose, '{}');

  it('sans choix: la 1re VM; la machine de test passe sur la sienne: adresse, utilisateur et clé de la nouvelle, accès à l\'ancienne retiré', async () => {
    const x = setup();
    try {
      await x.d.grant('dev'); await x.d.grant('test');
      assert.deepEqual([x.d.vmOf('dev')!.id, x.d.vmOf('test')!.id], ['host', 'host']);
      const st = await x.d.grant('test', 'test-docker');
      assert.equal(st.vm, 'test-docker'); assert.equal(x.d.vmOf('test')!.id, 'test-docker'); assert.equal(x.d.vmOf('dev')!.id, 'host', 'les autres machines ne bougent pas');
      assert.deepEqual(x.env.test, { host: '10.0.0.3', user: 'agentdocker' });
      assert.deepEqual([[...x.keys.host!], [...x.keys['test-docker']!]], [['hub-docker-dev'], ['hub-docker-test']], 'une seule VM accepte la clé de chaque machine');
      await x.d.grant('test'); assert.equal(x.d.vmOf('test')!.id, 'test-docker', 'redonner l\'accès sans choisir: la même VM');
      await assert.rejects(x.d.grant('test', 'dev'), /n'est pas une VM Docker/);
      await x.d.revoke('test');
      assert.equal(x.keys['test-docker']!.size, 0, 'retiré de SA VM, pas de la 1re'); assert.deepEqual([...x.keys.host!], ['hub-docker-dev']); assert.equal(x.env.test, undefined);
    } finally { x.done(); }
  });

  it('un agent travaille sur la machine: changement refusé, rien n\'a bougé; l\'application d\'une relecture ne bloque pas', async () => {
    const x = setup();
    try {
      await x.d.grant('test'); busy(x.db, 'waiting_human');
      await assert.rejects(x.d.grant('test', 'test-docker'), /1 agent\(s\) travaillent sur test, avec leurs conteneurs sur host/);
      assert.equal(x.d.vmOf('test')!.id, 'host'); assert.equal(x.env.test!.host, '10.0.0.4'); assert.equal(x.keys['test-docker']!.size, 0);
      await x.d.grant('test');                                           // la même VM: rien ne change pour lui
      x.db.run('DELETE FROM runs'); busy(x.db, 'running', 'preview');
      await x.d.grant('test', 'test-docker'); assert.equal(x.d.vmOf('test')!.id, 'test-docker');
    } finally { x.done(); }
  });

  it('accès donné avant que le hub le note: retrouvé par l\'adresse que dit la machine; ancienne VM injoignable ou retirée du hub: dit, sans bloquer', async () => {
    const x = setup();
    try {
      x.env.test = { host: '10.0.0.3', user: 'agentdocker' };
      assert.equal(x.d.vmOf('test')!.id, 'host', 'pas encore noté: la 1re');
      assert.equal((await x.d.clientStatus('test')).vm, 'test-docker'); assert.equal(x.d.vmOf('test')!.id, 'test-docker');
      assert.equal((await x.d.clientStatus('dev')).vm, null, 'pas d\'accès'); assert.equal(x.d.vmOf('dev'), undefined, 'et le hub ne lui en suppose plus un'); assert.ok(x.d.without('dev'));
      x.d.onHealth('dev', { docker_addr: '10.0.0.4' }); assert.equal(x.d.vmOf('dev')!.id, 'host', 'ce que dit la machine fait foi'); assert.ok(!x.d.without('dev'));
      x.d.onHealth('dev', {}); x.d.onHealth('dev', { docker_addr: '10.9.9.9' }); assert.equal(x.d.vmOf('dev')!.id, 'host', 'scripts trop anciens, ou adresse inconnue du hub: rien ne change');
      x.d.onHealth('dev', { docker_addr: '' }); assert.equal(x.d.vmOf('dev'), undefined);
      x.down.add('test-docker'); await x.d.grant('test', 'host');
      assert.equal(x.d.vmOf('test')!.id, 'host'); assert.ok(x.logs.some(l => /test est passé sur host, mais test-docker garde encore sa clé : connexion refusée/.test(l)), x.logs.join(' | '));
      x.down.clear(); await x.d.grant('test', 'test-docker'); x.setNodes(ns => ns.filter(n => n.id !== 'test-docker'));
      assert.equal(x.d.vmOf('test'), undefined, 'VM retirée du hub: ne pas en inventer une autre');
    } finally { x.done(); }
  });
});
