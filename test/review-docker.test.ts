import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { makeHub, waitFor, settle, sleep, agentTask, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { createHub, summary } from '../src/hub.ts';
import { validatePipeline } from '../src/pipeline.ts';
import { Db } from '../src/db.ts';
import { reviewTarget, parseRelay, PreviewService } from '../src/preview.ts';
import { defaultConf } from '../src/projectconf.ts';
import { PKG_ROOT } from '../src/install.ts';
import type { NodeConf } from '../src/types.ts';

// Relecture: chaque porte humaine a l'application de la branche, lancée sur le serveur « Test et hébergement » du projet
// (conteneur de la VM Docker) par la machine de test qui a l'accès à cette VM; le hub la joint par docker-http.
const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 1 }, { id: 'vm', caps: ['docker'], max_parallel: 1 }];
const REVIEW = '{"summary":"Page de contact","open":"/index.html","checklist":["Le titre s\'affiche"]}';
const flow = (gate = '{ id: review, type: gate }') => `
name: t-review-docker
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write index.html <h1>Contact de la branche</h1>\\nSTUB write .hub/review.json ${REVIEW.replace(/"/g, '\\"')}\\nSTUB commit feat" }
  - ${gate}
  - { id: ship, type: command, command: ship }
edges:
  - { id: e1, from: task, to: build, label: "Fais-le." }
  - { id: e2, from: build, to: review }
  - { id: e3, from: review, to: ship, when: ok }
`;
/** Donne à une machine l'accès à la VM Docker partagée (ce que fait « Donner l'accès » dans Infrastructure). */
const grantDocker = (t: TestHub, node: string) => {
  const d = join(t.sb.root, 'nodes', node, 'hub', 'docker'); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=vm\n');
};
const teamYml = (t: TestHub, body: string) => { const d = join(t.sb.brains, 'projects', 'demo'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'team.yml'), body); t.hub.forgetConf('demo'); };
const dockerState = (t: TestHub) => { const f = join(t.sb.stubState, 'docker.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { containers: [] }; };
const gateOf = (t: TestHub, pr: string) => waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture');
const prState = (t: TestHub, id: string) => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)!.state;

describe('relecture: où lancer l\'application (réglages du projet)', () => {
  const N = (id: string, caps: string[]): NodeConf => ({ id, caps, max_parallel: 1 });
  const nodes = [N('dev1', ['build']), N('qa1', ['qa']), N('vm1', ['docker']), N('vm2', ['docker'])];
  it('VM « Test et hébergement » de la 1re application, machine de TEST qui a le code, nom de l\'application', () => {
    const c = defaultConf('demo', nodes);
    assert.deepEqual(reviewTarget(c, nodes), { host: 'vm1', node: 'qa1', app: 'app' }, 'sans application: la 1re VM, « app »');
    assert.deepEqual(reviewTarget({ ...c, apps: [{ name: 'api', server: 'vm2' }, { name: 'site', server: 'vm1' }] }, nodes), { host: 'vm2', node: 'qa1', app: 'api' });
    // une VM « hébergement seulement » ne sert pas aux tests; sans serveur de test, le 1er serveur de DEV
    assert.deepEqual(reviewTarget({ ...c, hosts: [{ node: 'vm1', mode: 'host' }, { node: 'vm2', mode: 'test-host' }], test: { ...c.test, servers: [] } }, nodes), { host: 'vm2', node: 'dev1', app: 'app' });
    assert.equal(reviewTarget({ ...c, hosts: [] }, nodes), 'no-host');
    assert.equal(reviewTarget({ ...c, hosts: [{ node: 'dev1', mode: 'test-host' }] }, nodes), 'no-host', 'une machine sans Docker n\'est pas une VM');
    assert.equal(reviewTarget({ ...c, test: { ...c.test, servers: ['vm1'] }, dev: { ...c.dev, servers: [] } }, nodes), 'no-node', 'la VM n\'a pas le code');
  });
  it('plusieurs VM: la machine lance l\'application sur SA VM Docker, si le projet y fait ses tests; sinon une autre machine de l\'équipe, sinon le dire', () => {
    const c = { ...defaultConf('demo', nodes), apps: [{ name: 'site', server: 'vm1' }] };
    const on = (m: Record<string, string>) => (id: string) => m[id];
    const only = (...v: string[]) => ({ ...c, hosts: ['vm1', 'vm2'].map(node => ({ node, mode: v.includes(node) ? 'test-host' as const : 'host' as const })) });
    // tests sur la VM de la machine de test, applications en ligne sur l'autre: la relecture suit la machine de test
    assert.deepEqual(reviewTarget(only('vm2'), nodes, on({ qa1: 'vm2', dev1: 'vm1' })), { host: 'vm2', node: 'qa1', app: 'app' });
    assert.deepEqual(reviewTarget(only('vm1', 'vm2'), nodes, on({ qa1: 'vm2', dev1: 'vm1' })), { host: 'vm2', node: 'qa1', app: 'app' }, 'pas la VM de l\'application si la machine de test ne la joint pas');
    assert.deepEqual(reviewTarget(only('vm1'), nodes, on({ qa1: 'vm2', dev1: 'vm1' })), { host: 'vm1', node: 'dev1', app: 'site' }, 'la machine de dev, qui la joint');
    assert.equal(reviewTarget(only('vm1'), nodes, on({ qa1: 'vm2', dev1: 'vm2' })), 'no-access');
    assert.equal(reviewTarget(only('vm1'), nodes, on({})), 'no-access', 'leur VM n\'est plus dans le hub');
    // qa1 dit qu'elle n'a pas Docker: la machine suivante; aucune ne l'a: sans conteneur, comme avant
    const none = (...ids: string[]) => (id: string) => ids.includes(id);
    assert.deepEqual(reviewTarget(only('vm1', 'vm2'), nodes, on({ dev1: 'vm2' }), none('qa1')), { host: 'vm2', node: 'dev1', app: 'app' });
    assert.deepEqual(reviewTarget(only('vm1'), nodes, on({}), none('qa1', 'dev1')), { host: 'vm1', node: 'qa1', app: 'app' });
    assert.equal(reviewTarget(only('vm1'), nodes, on({ qa1: 'vm2', dev1: 'vm2' }), none()), 'no-access');
  });
  it('validation: preview: false (aucune application) et true (par défaut) acceptés; autre chose refusé', () => {
    const y = (pv: unknown) => validatePipeline({ name: 'p', repo: 'demo', steps: [{ id: 'task', type: 'input' }, { id: 'r', type: 'gate', preview: pv }], edges: [{ from: 'task', to: 'r' }] }, { scripts: new Set(['preview']) }).errors;
    assert.deepEqual(y(false), []); assert.deepEqual(y(true), []); assert.deepEqual(y({ node_cap: 'qa' }), []);
    assert.match(y('oui').join(), /objet attendu .* ou false/);
  });
});

describe('relecture: l\'application de la branche tourne sur la VM Docker du projet, avec son lien', () => {
  it('la 1re machine de test n\'a pas Docker (elle le dit elle-même): la relecture part sur la suivante, qui l\'a', async () => {
    const t = makeHub({ github: true, nodes: [...NODES, { id: 'qa2', caps: ['qa'], max_parallel: 2 }] });
    try {
      teamYml(t, 'test: { servers: [qa1, qa2] }\nhosts: [{ node: vm, mode: test-host }]\n');
      const bin = join(t.sb.root, 'nodes', 'qa2', 'hub'); assert.ok(existsSync(join(bin, 'bin')), 'qa2 est installée'); grantDocker(t, 'qa2');
      await Promise.all(['qa1', 'qa2'].map(id => t.hub.runs.health(id)));
      assert.ok(t.hub.docker.without('qa1')); assert.equal(t.hub.docker.vmOf('qa1'), undefined); assert.equal(t.hub.docker.vmOf('qa2')?.id, 'vm');
      const pr = await t.hub.engine.start(flow(), 'Deux machines de test'); const g = await gateOf(t, pr);
      assert.equal(t.hub.runs.get(g.preview_run!)!.node_id, 'qa2');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête'); assert.equal(info.where, 'docker');
      await t.hub.engine.decideGate(g.id, 'ok', '');
    } finally { await t.close(); }
  });
  it('porte sans preview: conteneur lancé par la machine de test sur la VM, lien prêt quand l\'application répond, relais par docker-http, supprimé après la décision', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\napps: [{ name: site, server: vm }]\n');
      const pr = await t.hub.engine.start(flow(), 'Ajoute une page de contact');
      const g = await gateOf(t, pr);
      assert.ok(g.preview_run, 'l\'application est lancée sans rien configurer dans le workflow');
      const run = t.hub.runs.get(g.preview_run)!;
      assert.equal(run.node_id, 'qa1', 'par la machine de test, qui a le code et l\'accès à la VM');
      assert.equal(run.purpose, 'preview');
      assert.equal(summary(run).previewHost, 'vm', 'l\'interface montre la VM où tourne l\'application, pas seulement la machine qui la construit');
      const task = JSON.parse(run.task); assert.equal(task.app, 'site'); assert.equal(task.docker_host, 'vm'); assert.equal(task.owner, run.id, 'le conteneur appartient au run de l\'aperçu');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      assert.equal(info.where, 'docker'); assert.equal(info.host, 'vm'); assert.equal(info.node, 'qa1');
      assert.equal(info.container, `hub-${run.id}-site`); assert.match(info.url!, /^http:\/\/127\.0\.0\.1:\d+$/); assert.equal(info.open, '/index.html');
      // le conteneur sur la VM: étiquettes du hub, aucun port publié, le code copié (pas de dossier monté), sans .git
      const ctr = dockerState(t).containers.find((c: any) => c.Name === `/${info.container}`);
      assert.deepEqual([ctr.Config.Labels['syshub.owner'], ctr.Config.Labels['syshub.app'], ctr.Config.Labels['syshub.preview']], [run.id, 'site', t.hub.db.get<{ branch: string }>('SELECT branch FROM pipeline_runs WHERE id=?', pr)!.branch]);
      assert.deepEqual(ctr.NetworkSettings.Ports, {}, 'rien de publié sur la VM');
      const copied = join(t.sb.stubState, 'ctr', ctr.Id, 'app');
      assert.ok(existsSync(join(copied, 'index.html')), 'docker cp du code de la branche'); assert.ok(!existsSync(join(copied, '.git')), 'jamais le dépôt Git');
      // le navigateur de l'humain → hub → VM (docker-http) → conteneur
      const page = await fetch(`${info.url}/index.html`); assert.equal(page.status, 200);
      assert.match(await page.text(), /Contact de la branche/);
      assert.ok(readFileSync(join(t.sb.stubState, 'docker.calls'), 'utf8').includes(`inspect --type container ${info.container}`), 'relayé par la VM Docker');
      // dans le panneau de la VM Docker: l'application de la relecture, nommée comme telle (pas « session preview »)
      const stack = (await t.hub.docker.stacks('vm')).stacks.find((x) => x.owner === run.id)!;
      assert.equal(stack.kind, 'run'); assert.match(stack.label, /^Application de test · relecture · .+ · Ajoute une page de contact$/);
      assert.equal(prState(t, pr), 'waiting', 'l\'aperçu ne fait pas passer le workflow « en cours »');
      // l'aperçu ne prend pas la place d'un agent sur la machine de test (1 seul à la fois)
      const other = t.hub.runs.launch({ nodeId: 'qa1', task: agentTask('STUB say je teste autre chose', { role: 'qa' }) });
      assert.equal((await settle(t.hub, other, 30_000)).state, 'done');
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => t.hub.previews.info(g.id)?.state === 'stopped', 30_000, 'aperçu arrêté après la décision');
      await waitFor(() => !dockerState(t).containers.some((c: any) => c.Name === `/${info.container}`), 30_000, 'conteneur supprimé de la VM');
      await assert.rejects(() => fetch(`${info.url}/index.html`), 'le relais est fermé');
      await waitFor(() => prState(t, pr) === 'done', 30_000, 'workflow terminé');
    } finally { await t.close(); }
  });

  it('VM réglée « publier sur son adresse »: lien direct vers un relais publié sur la VM (port choisi par Docker), supprimé avec l\'application', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\napps: [{ name: site, server: vm }]\n');
      t.hub.setup.editNode('vm', { publish_previews: true });
      assert.equal(t.hub.nodes().find((n) => n.id === 'vm')!.publish_previews, true);
      assert.match(readFileSync(join(t.sb.brains, 'infra', 'nodes.yml'), 'utf8'), /publish_previews: true/);
      const pr = await t.hub.engine.start(flow(), 'Ajoute une page de contact');
      const g = await gateOf(t, pr);
      const run = t.hub.runs.get(g.preview_run!)!;
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id, '10.0.0.5:8790'); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      assert.equal(info.published, true); assert.equal(info.publishError, undefined);
      assert.match(info.url!, /^http:\/\/127\.0\.0\.1:\d+$/, 'adresse de la VM (machine locale du test: 127.0.0.1), pas celle du hub');
      assert.equal(info.open, '/index.html', 'pas de secret: le lien va directement à la VM');
      // le relais sur la VM: même propriétaire que l'application (supprimé avec elle), seul à publier un port
      const pub = dockerState(t).containers.find((c: any) => c.Name.startsWith('/syshub-pub-'));
      assert.ok(pub, 'relais publié sur la VM');
      assert.deepEqual([pub.Config.Labels['syshub.owner'], pub.Config.Labels['syshub.app'], pub.Config.Labels['syshub.publish']], [run.id, 'site', info.container]);
      assert.equal(pub.NetworkSettings.Ports['8080/tcp'][0].HostIp, '0.0.0.0');
      assert.equal(`http://127.0.0.1:${pub.NetworkSettings.Ports['8080/tcp'][0].HostPort}`, info.url);
      const app = dockerState(t).containers.find((c: any) => c.Name === `/${info.container}`);
      assert.deepEqual(app.NetworkSettings.Ports, {}, 'l\'application elle-même ne publie rien');
      // ton navigateur → VM (port publié) → relais → application, sans le hub
      const page = await fetch(`${info.url}/index.html`); assert.equal(page.status, 200);
      assert.match(await page.text(), /Contact de la branche/);
      // demandé deux fois (relance du hub…): le même relais
      const again = await t.hub.docker.publish('vm', info.container!, (await waitFor(() => dockerState(t).containers.find((c: any) => c.Name === `/${info.container}`)?._port, 5000, 'port')));
      assert.equal(`http://127.0.0.1:${again.port}`, info.url); assert.equal(again.container, pub.Name.slice(1));
      await assert.rejects(() => t.hub.transport.exec(t.hub.nodes().find((n) => n.id === 'vm')!, 'docker-publish conteneur-inconnu 80').then((r) => { if (r.code) throw new Error(r.stderr); }), /introuvable/);
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => t.hub.previews.info(g.id)?.state === 'stopped', 30_000, 'aperçu arrêté après la décision');
      await waitFor(() => !dockerState(t).containers.some((c: any) => c.Name.startsWith('/syshub-pub-')), 30_000, 'relais supprimé de la VM');
      t.hub.setup.editNode('vm', { publish_previews: false });
      assert.equal(t.hub.nodes().find((n) => n.id === 'vm')!.publish_previews, undefined);
      assert.doesNotMatch(readFileSync(join(t.sb.brains, 'infra', 'nodes.yml'), 'utf8'), /publish_previews/);
    } finally { await t.close(); }
  });

  it('VM réglée « publier sur son adresse » mais qui n\'y arrive pas (scripts d\'avant ce réglage): lien par le hub, et la raison', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\napps: [{ name: site, server: vm }]\n');
      t.hub.setup.editNode('vm', { publish_previews: true });
      t.hub.docker.publish = async () => { throw new Error('la VM Docker vm ne connaît pas encore cette commande (commande refusée) : relance l\'étape « Scripts du moteur sur la machine » de son installation'); };
      const pr = await t.hub.engine.start(flow(), 'Ajoute une page de contact');
      const g = await gateOf(t, pr);
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      assert.equal(info.published, undefined); assert.match(info.publishError ?? '', /Scripts du moteur/);
      const page = await fetch(`${info.url}/index.html`); assert.equal(page.status, 200, 'relayée par le hub');
      assert.ok(!dockerState(t).containers.some((c: any) => c.Name.startsWith('/syshub-pub-')));
      await t.hub.engine.decideGate(g.id, 'fix', 'à revoir');
      await waitFor(() => t.hub.previews.info(g.id)?.state === 'stopped', 30_000, 'aperçu arrêté');
    } finally { await t.close(); }
  });

  it('preview: false → aucune application; relancer est refusé', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      const pr = await t.hub.engine.start(flow('{ id: review, type: gate, preview: false }'), 'Sans application');
      const g = await gateOf(t, pr);
      assert.equal(g.preview_run, null);
      assert.deepEqual([t.hub.previews.info(g.id)?.state, t.hub.previews.info(g.id)?.reason], ['none', 'disabled']);
      await assert.rejects(() => t.hub.engine.restartPreview(g.id), /preview: false/);
    } finally { await t.close(); }
  });

  it('pas de serveur « Test et hébergement » dans le projet: aucune application, la relecture dit quoi régler', async () => {
    const t = makeHub({ github: true, nodes: NODES.filter(n => n.id !== 'vm') });
    try {
      const pr = await t.hub.engine.start(flow(), 'Projet sans VM');
      const g = await gateOf(t, pr);
      assert.equal(g.preview_run, null);
      const info = t.hub.previews.info(g.id)!;
      assert.deepEqual([info.state, info.reason, info.project], ['none', 'no-host', 'demo']);
      await assert.rejects(() => t.hub.engine.restartPreview(g.id), /Test et hébergement/);
    } finally { await t.close(); }
  });

  it('machine de test sans accès à la VM Docker: l\'application tourne sur la machine, et la relecture le dit (et l\'attente de la machine)', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      t.hub.runs.setPaused('qa1', true);                       // machine de test en pause: l'application l'attend, et le bloc le dit
      const pr = await t.hub.engine.start(flow(), 'Sans accès Docker');
      const g = await gateOf(t, pr);
      const wait = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.step ? i : undefined; }, 20_000, 'attente annoncée');
      assert.equal(wait.state, 'starting'); assert.equal(wait.step, 'En attente de la machine qa1…');
      t.hub.runs.setPaused('qa1', false);
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      assert.equal(info.step, undefined, 'plus de message d\'attente');
      assert.equal(info.where, 'node'); assert.equal(info.node, 'qa1'); assert.equal(info.container, undefined);
      assert.match(info.why ?? '', /pas accès à la VM Docker/);
      const page = await fetch(`${info.url}/index.html`); assert.equal(page.status, 200); assert.match(await page.text(), /Contact de la branche/);
      assert.equal(dockerState(t).containers.length, 0, 'aucun conteneur');
      // arrêtée à la demande (pas par une erreur): « Arrêtée », pas « Échec »
      await t.hub.runs.cancel(info.runId);
      const st = await waitFor(() => { const i = t.hub.previews.info(g.id); return i && i.state !== 'ready' && i.state !== 'starting' ? i : undefined; }, 30_000, 'application arrêtée');
      assert.equal(st.state, 'stopped');
      // relancée pendant que la machine est en pause: c'est la nouvelle qu'on voit (elle attend la machine), pas l'ancienne
      t.hub.runs.setPaused('qa1', true);
      const fresh = await t.hub.engine.restartPreview(g.id);
      const w2 = t.hub.previews.info(g.id)!;
      assert.equal(w2.runId, fresh); assert.equal(w2.state, 'starting'); assert.equal(w2.step, 'En attente de la machine qa1…');
      t.hub.runs.setPaused('qa1', false);
      await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i.runId === fresh; }, 60_000, 'relancée');
      await t.hub.engine.decideGate(g.id, 'fix', 'à revoir');
      await waitFor(() => t.hub.previews.info(g.id)?.state === 'stopped', 30_000, 'aperçu arrêté');
    } finally { await t.close(); }
  });
});

describe('relecture: fichier compose adapté à la VM partagée (filtre jq de preview.sh)', () => {
  // le filtre est lu dans le script lui-même: ce qui est testé est ce qui tourne sur la machine
  const SCRIPT = readFileSync(new URL('../node/scripts/preview.sh', import.meta.url), 'utf8');
  const filter = /^\s*COMPOSE_CLEAN='([\s\S]*?)'$/m.exec(SCRIPT)?.[1];
  const clean = (y: unknown) => {
    const r = spawnSync('jq', ['--arg', 'o', 'r_abcdef123456', '--arg', 'a', 'site', '--arg', 'b', 'hub/x', filter!], { input: JSON.stringify(y), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
  };
  it('ni port publié, ni nom fixe, ni dossier monté; rien qui sorte de la pile (privilégié, réseau ou processus de la VM, autre pile); étiquettes du hub', () => {
    assert.ok(filter, 'COMPOSE_CLEAN introuvable dans preview.sh');
    const out = clean({ services: {
      web: { image: 'nginx', ports: [{ target: 80, published: '8080' }], container_name: 'fixe', volumes: [{ type: 'bind', source: '/etc', target: '/x' }, { type: 'volume', source: 'data', target: '/data' }],
        privileged: true, cap_add: ['SYS_ADMIN'], devices: ['/dev/sda:/dev/sda'], pid: 'host', ipc: 'host', userns_mode: 'host', cgroup_parent: 'x', network_mode: 'host',
        volumes_from: ['container:autre-pile-db', 'db'], build: { context: '/w' } },
      db: { image: 'postgres', network_mode: 'container:autre-pile-web', expose: ['5432'] },
      api: { image: 'node', network_mode: 'service:web' },
    } });
    const w = out.services.web;
    for (const k of ['ports', 'container_name', 'privileged', 'cap_add', 'devices', 'pid', 'ipc', 'userns_mode', 'cgroup_parent', 'network_mode']) assert.equal(w[k], undefined, k);
    assert.deepEqual(w.expose, ['80'], 'le port publié reste exposé sur le réseau de la pile');
    assert.deepEqual(w.volumes, [{ type: 'volume', source: 'data', target: '/data' }], 'volume nommé gardé, dossier monté retiré');
    assert.deepEqual(w.volumes_from, ['db'], 'pas les volumes du conteneur d\'une autre pile');
    assert.deepEqual(w.labels, { 'syshub.owner': 'r_abcdef123456', 'syshub.app': 'site', 'syshub.preview': 'hub/x' });
    assert.deepEqual(w.build.labels, { 'syshub.owner': 'r_abcdef123456', 'syshub.app': 'site' });
    assert.equal(out.services.db.network_mode, undefined, 'pas le réseau du conteneur d\'une autre pile');
    assert.equal(out.services.api.network_mode, 'service:web', 'un service de la même pile, gardé');
  });
});

describe('docker-http: le relais de la VM ne joint que les conteneurs du hub', () => {
  const STUB = join(PKG_ROOT, 'test', 'stub');
  it('refuse un conteneur sans propriétaire du hub, un port hors 1-65535, un nom invalide; relaie sinon', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      const vm = t.hub.nodes().find(n => n.id === 'vm')!;
      const env = { ...process.env, PATH: `${STUB}:${process.env.PATH}`, STUB_STATE: t.sb.stubState };
      const docker = (...a: string[]) => spawnSync('docker', a, { env, encoding: 'utf8' });
      const serve = 'require("http").createServer((q,s)=>s.end("ok "+q.url)).listen(+process.env.PORT,process.env.HOST)';
      const mk = (name: string, labels: string[]) => { const c = docker('create', '--name', name, ...labels.flatMap(l => ['--label', l]), '--expose', '8080', 'node:22-alpine', 'node', '-e', serve); assert.equal(c.status, 0, c.stderr); assert.equal(docker('start', name).status, 0); };
      mk('hub-r_abcdef123456-site', ['syshub.owner=r_abcdef123456', 'syshub.preview=x']);
      mk('autre-service', ['syshub.preview=x']);                                     // lancé à la main sur la VM, sans propriétaire
      const port = (n: string) => Number(Object.keys(JSON.parse(docker('inspect', n).stdout)[0].Config.ExposedPorts)[0]!.split('/')[0]);
      const req = JSON.stringify({ method: 'GET', path: '/a?b=1', headers: [], body: '' });
      const ok = await waitFor(async () => { const r = await t.hub.docker.http('vm', 'hub-r_abcdef123456-site', port('hub-r_abcdef123456-site'), req); return r.code === 0 && r; }, 10_000, 'relais');
      assert.equal(parseRelay(ok.stdout)!.body.toString(), 'ok /a?b=1');
      const own = await t.hub.transport.exec(vm, `docker-http autre-service ${port('autre-service')}`, req);
      assert.notEqual(own.code, 0); assert.match(own.stderr, /sans propriétaire du hub/);
      await assert.rejects(() => t.hub.docker.http('vm', 'hub-r_abcdef123456-site', 70000, req), /port invalide/);
      await assert.rejects(() => t.hub.docker.http('vm', '../etc', 80, req), /conteneur invalide/);
      await assert.rejects(() => t.hub.transport.exec(vm, 'docker-http hub-r_abcdef123456-site 0', req), /refus/i, 'liste blanche du hub');
      // la VM revérifie elle-même (clé du hub volée: entry.sh puis docker-host.sh)
      const sh = (a: string[]) => spawnSync('bash', [join(PKG_ROOT, 'node', 'docker-host.sh'), ...a], { env: { ...env, HUB_HOME: join(t.sb.root, 'nodes', 'vm', 'hub') }, input: req, encoding: 'utf8' });
      assert.match(sh(['http', 'hub-r_abcdef123456-site', '70000']).stderr, /port invalide/);
      assert.match(sh(['http', '-x', '80']).stderr, /conteneur invalide/);
      assert.match(sh(['http', 'introuvable', '80']).stderr, /introuvable/);
      docker('rm', '-f', 'hub-r_abcdef123456-site', 'autre-service');
    } finally { await t.close(); }
  });

  it('faux docker: lancés en même temps (deux relectures, un agent), ils ne s\'écrasent pas l\'état', async () => {
    const st = mkdtempSync(join(tmpdir(), 'stub-docker-'));
    try {
      const env = { ...process.env, STUB_STATE: st };
      const one = (i: number) => new Promise<number>(res => spawn(process.execPath, [join(STUB, 'docker'), 'create', '--name', `hub-r_aaaaaa00000${i}-site`, '--label', `syshub.owner=r_aaaaaa00000${i}`, 'busybox'], { env, stdio: 'ignore' }).on('exit', c => res(c ?? 1)));
      assert.deepEqual(await Promise.all([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(one)), Array(10).fill(0));
      assert.equal(JSON.parse(readFileSync(join(st, 'docker.json'), 'utf8')).containers.length, 10, 'aucun conteneur perdu');
    } finally { rmSync(st, { recursive: true, force: true }); }
  });
});

describe('relecture: jamais d\'application lancée sans sa relecture (relances, décision)', () => {
  const liveOf = (t: TestHub, pr: string) => t.hub.db.all<{ id: string }>(`SELECT id FROM runs WHERE purpose='preview' AND pipeline_run_id=? AND state IN ('pending','starting','running')`, pr).map(r => r.id);
  const shown = (t: TestHub, g: string) => t.hub.db.get<{ preview_run: string }>('SELECT preview_run FROM gates WHERE id=?', g)!.preview_run;
  it('double clic sur « Relancer », puis relance suivie aussitôt de la décision: une seule application, puis aucune; conteneurs et espaces de travail rangés', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\n');
      const pr = await t.hub.engine.start(flow(), 'Double clic');
      const g = await gateOf(t, pr);
      await waitFor(() => t.hub.previews.info(g.id)?.state === 'ready', 60_000, 'application prête');
      // deux relances en même temps (double clic, deux onglets): l'ancienne s'arrête pendant que l'autre demande arrive
      const [a, b] = await Promise.all([t.hub.engine.restartPreview(g.id), t.hub.engine.restartPreview(g.id)]);
      assert.notEqual(a, b);
      await waitFor(() => { const l = liveOf(t, pr); return l.length === 1 && l[0] === shown(t, g.id); }, 30_000, 'une seule application lancée: celle que montre la relecture');
      await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i.runId === shown(t, g.id); }, 60_000, 'la relancée est prête');
      // relancer puis décider tout de suite: la décision arrive pendant l'arrêt de l'ancienne
      const again = t.hub.engine.restartPreview(g.id);
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await again.catch(() => {});
      await waitFor(() => liveOf(t, pr).length === 0, 30_000, 'plus aucune application après la décision');
      await waitFor(() => !dockerState(t).containers.some((c: any) => /^\/hub-r_/.test(c.Name)), 30_000, 'plus aucun conteneur d\'aperçu sur la VM');
      await waitFor(() => t.hub.db.all(`SELECT id FROM runs WHERE purpose='preview' AND pipeline_run_id=? AND cleaned_at IS NULL`, pr).length === 0, 30_000, 'les espaces de travail des aperçus sont rangés');
    } finally { await t.close(); }
  });

  it('décision pendant le démarrage de l\'application (son arrêt ne l\'atteint pas encore): elle est arrêtée dès qu\'elle tourne', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\n');
      // le démarrage sur la machine de test prend du temps (git fetch, espace de travail): la décision arrive avant la fin
      const tr = t.hub.transport as unknown as { exec: (n: NodeConf, c: string, s?: string) => Promise<unknown> };
      const exec0 = tr.exec.bind(tr);
      tr.exec = async (n, c, s) => { if (n.id === 'qa1' && c.startsWith('start ')) await sleep(1500); return exec0(n, c, s); };
      const pr = await t.hub.engine.start(flow(), 'Décision rapide');
      const g = await gateOf(t, pr);
      await waitFor(() => t.hub.runs.get(g.preview_run!)?.state === 'starting', 10_000, 'application en cours de démarrage');
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => !['pending', 'starting', 'running'].includes(t.hub.runs.get(g.preview_run!)!.state), 30_000, 'application arrêtée après la décision');
      await waitFor(() => !dockerState(t).containers.some((c: any) => /^\/hub-r_/.test(c.Name)), 30_000, 'aucun conteneur d\'aperçu sur la VM');
    } finally { await t.close(); }
  });

  it('relecture décidée alors que son application n\'a pas pu être arrêtée (machine injoignable): la VM la supprime quand même', async () => {
    const t = makeHub({ github: true, nodes: NODES, env: { HUB_DOCKER_GRACE: '0' } });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\n');
      const pr = await t.hub.engine.start(flow(), 'Machine endormie');
      const g = await gateOf(t, pr);
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      assert.ok(t.hub.docker.activeOwners().includes(info.runId), 'gardée tant que la relecture est ouverte');
      const cancel0 = t.hub.runs.cancel.bind(t.hub.runs);
      t.hub.runs.cancel = async () => { throw new Error('machine injoignable'); };      // qa1 endormie au moment de la décision
      await t.hub.engine.decideGate(g.id, 'ok', '');
      t.hub.runs.cancel = cancel0;
      assert.equal(t.hub.runs.get(info.runId)!.state, 'running', 'son arrêt n\'a pas abouti');
      assert.ok(!t.hub.docker.activeOwners().includes(info.runId), 'plus active: sa relecture est décidée');
      await waitFor(async () => { await t.hub.docker.tick(); return !dockerState(t).containers.some((c: any) => c.Name === `/${info.container}`); }, 20_000, 'le nettoyeur de la VM supprime son conteneur');
    } finally { await t.close(); }
  });

  it('un message écrit au terminal « Application de test » du cockpit est refusé, sans arrêter l\'application', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\n');
      const g = await gateOf(t, await t.hub.engine.start(flow(), 'Message à l\'application'));
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      await assert.rejects(t.hub.runs.message(info.runId, 'bonjour'), /l'application de test ne lit pas de messages/);
      await sleep(1500);
      assert.equal(t.hub.runs.get(info.runId)!.state, 'running', 'toujours lancée');
      assert.equal(t.hub.previews.info(g.id)!.state, 'ready');
      assert.ok(dockerState(t).containers.some((c: any) => c.Name === `/${info.container}`), 'conteneur toujours là');
    } finally { await t.close(); }
  });

  it('hub redémarré: l\'application d\'une relecture décidée (arrêt pas abouti) est arrêtée; celle d\'une relecture ouverte retrouve son lien', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    let hub2: ReturnType<typeof createHub> | undefined;
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\n');
      // l'une après l'autre: le faux docker n'a pas de verrou sur son état (deux démarrages en même temps peuvent s'écraser)
      const gA = await gateOf(t, await t.hub.engine.start(flow(), 'Décidée'));
      const a = await waitFor(() => { const i = t.hub.previews.info(gA.id); return i?.state === 'ready' && i; }, 60_000, 'application A prête');
      const gB = await gateOf(t, await t.hub.engine.start(flow(), 'Encore ouverte'));
      await waitFor(() => t.hub.previews.info(gB.id)?.state === 'ready', 60_000, 'application B prête');
      const cancel0 = t.hub.runs.cancel.bind(t.hub.runs);
      t.hub.runs.cancel = async () => { throw new Error('machine injoignable'); };
      await t.hub.engine.decideGate(gA.id, 'ok', '');
      t.hub.runs.cancel = cancel0;
      assert.equal(t.hub.runs.get(a.runId)!.state, 'running', 'son arrêt n\'a pas abouti');
      await t.hub.stop();                                       // le hub s'arrête avant d'avoir pu l'arrêter
      hub2 = createHub({ ...t.sb.cfg }); hub2.reload(); hub2.start();
      const h = hub2;
      await waitFor(() => !['pending', 'starting', 'running'].includes(h.runs.get(a.runId)!.state), 30_000, 'application de la relecture décidée arrêtée');
      await waitFor(() => !dockerState(t).containers.some((c: any) => c.Name === `/${a.container}`), 30_000, 'son conteneur supprimé');
      const b = await waitFor(() => { const i = h.previews.info(gB.id); return i?.state === 'ready' && !!i.url && i; }, 30_000, 'lien de la relecture ouverte retrouvé');
      assert.equal(b.where, 'docker');
      const r = await fetch(b.url!); assert.equal(r.status, 200);
    } finally { await hub2?.stop(); await (async () => { try { await t.close(); } catch { /* base déjà fermée */ } })(); }
  });

  it('VM Docker aux scripts trop anciens (docker-http refusé): échec tout de suite, avec quoi faire (pas 10 minutes d\'attente)', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\n');
      const entry = join(t.sb.root, 'nodes', 'vm', 'hub', 'bin', 'entry.sh');
      writeFileSync(entry, readFileSync(entry, 'utf8').replace('\n  docker-http)', '\n  docker-http-ancien)'));
      const pr = await t.hub.engine.start(flow(), 'VM pas à jour');
      const g = await gateOf(t, pr);
      const i = await waitFor(() => { const x = t.hub.previews.info(g.id); return x?.state === 'failed' && x; }, 30_000, 'échec annoncé');
      assert.match(i.note ?? '', /la VM Docker vm refuse/); assert.match(i.note ?? '', /Scripts/);
    } finally { await t.close(); }
  });

  it('conteneur supprimé de la VM pendant la relecture (« Arrêter » dans Infrastructure): la raison est dite, pas « la VM ne répond plus »', async () => {
    const t = makeHub({ github: true, nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\n');
      const pr = await t.hub.engine.start(flow(), 'Conteneur arrêté à la main');
      const g = await gateOf(t, pr);
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      await t.hub.docker.stopOwner('vm', info.runId);
      const f = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'failed' && i; }, 25_000, 'échec annoncé');
      assert.match(f.note ?? '', /supprimé de la VM Docker/);
    } finally { await t.close(); }
  });

  it('relance pendant que l\'ancienne application répond enfin: le lien reste celui de la nouvelle, jamais l\'ancienne relayée', async () => {
    const db = new Db(':memory:');
    const runs = new (class extends EventEmitter {
      rows = new Map<string, any>(); files = new Map<string, string>();
      get(id: string) { return this.rows.get(id); }
      async artifact(id: string, f: string) { return this.files.get(`${id}/${f}`) ?? null; }
      async cleanup() {} async cancel() {}
      async previewHttp() { return { code: 1, stdout: '', stderr: 'pas sur la machine' }; }
    })();
    type R = { code: number; stdout: string; stderr: string };
    let release: ((r: R) => void) | undefined; const asked: string[] = [];
    const dockerHttp = (_h: string, ctr: string): Promise<R> => { asked.push(ctr); return ctr.startsWith('hub-r_aaaaaaaa-') ? new Promise<R>(r => { release = r; }) : Promise.resolve({ code: 7, stdout: '', stderr: 'application injoignable' }); };
    const pv = new PreviewService({ db, runs: runs as any, openBrowser: false, log: () => {}, dockerHttp });
    try {
      db.run(`INSERT INTO pipeline_runs(id,pipeline,spec,task,repo,branch,state,created_at) VALUES('p_x','t','{"steps":[{"id":"review","type":"gate"}]}','t','demo','hub/x','waiting',0)`);
      db.run(`INSERT INTO gates(id,pipeline_run_id,step_id,state,created_at,preview_run) VALUES('g_x','p_x','review','pending',0,'r_aaaaaaaa')`);
      const run = (id: string) => ({ id, pipeline_run_id: 'p_x', step_id: 'review', node_id: 'qa1', state: 'running', purpose: 'preview', task: JSON.stringify({ kind: 'script', script: 'preview', app: 'site', docker_host: 'vm', owner: id }) });
      runs.rows.set('r_aaaaaaaa', run('r_aaaaaaaa'));
      runs.files.set('r_aaaaaaaa/preview.json', JSON.stringify({ ready: true, how: 'site statique', where: 'docker', docker: { targets: [{ container: 'hub-r_aaaaaaaa-site', port: 8080 }] } }));
      runs.emit('run:state', runs.rows.get('r_aaaaaaaa'));
      await waitFor(() => release, 5000, 'l\'ancienne application est interrogée (sa réponse se fait attendre)');
      // « Relancer »: la relecture suit maintenant r_bbbbbbbb, qui démarre
      db.run(`UPDATE gates SET preview_run='r_bbbbbbbb' WHERE id='g_x'`);
      runs.rows.set('r_bbbbbbbb', run('r_bbbbbbbb')); runs.emit('run:state', runs.rows.get('r_bbbbbbbb'));
      release!({ code: 0, stdout: `HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\n\n--SYSHUB-BODY--\n${Buffer.from('ancienne').toString('base64')}`, stderr: '' });
      await sleep(300);
      const i = pv.info('g_x')!;
      assert.equal(i.runId, 'r_bbbbbbbb'); assert.equal(i.state, 'starting', 'pas de lien vers l\'ancienne application'); assert.equal(i.url, undefined);
    } finally { pv.stop(); db.close(); }
  });
});

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
async function listenOn(srv: Server) { await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`; }

describe('relecture: le bloc « Application à tester » du tiroir (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  it('prête: lien de l\'application (relayé par la VM), « sur vm · conteneur … »; sans serveur de test: le bouton ouvre les réglages du projet; démarrage et échec dits simplement', async () => {
    const t = makeHub({ github: true, nodes: NODES }); const srv = createServerFor(t.hub); const base = await listenOn(srv);
    const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const errors: string[] = [];
    try {
      grantDocker(t, 'qa1');
      const pr = await t.hub.engine.start(flow(), 'Page de contact');
      const g = await gateOf(t, pr);
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
      page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
      page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
      await page.goto(base);
      await page.waitForFunction(() => !!(window as any).__hub?.hooks?.openDrawer && !!(window as any).__hub.state);
      await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'gate', id }), g.id);
      await page.waitForSelector('#drawer .rva.ready #pv-open');
      assert.equal(await page.locator('#pv-open').getAttribute('href'), `${info.url}/index.html`);
      assert.equal((await page.locator('#pv-open').textContent())!.trim(), 'Ouvrir l\'application ↗');
      assert.equal(await page.locator('#drawer .rva .rva-badge').textContent(), 'En ligne');
      assert.match((await page.locator('#drawer .rva-where').textContent())!, new RegExp(`^sur vm · conteneur hub-${t.hub.previews.info(g.id)!.runId}-app$`), 'sans application déclarée: « app »');
      const [app] = await Promise.all([page.waitForEvent('popup'), page.click('#pv-open')]);
      await app.waitForLoadState(); assert.match(await app.locator('h1').textContent() ?? '', /Contact de la branche/, 'la vraie application, par le hub et la VM');
      await app.close();
      // les autres états, dessinés par le même bloc
      const states = await page.evaluate(async () => {
        const path = '/preview.js'; const m = await import(path);
        const box = (preview: unknown, state = 'pending') => { const el = m.previewBlock({ id: 'g_x', state, preview }, () => {}); return { cls: el.className, text: el.textContent, btn: el.querySelector('button.primary')?.textContent ?? null }; };
        return {
          starting: box({ state: 'starting', where: 'docker', host: 'docker-vm', node: 'qa-hub', step: 'Copie du code de la branche dans le conteneur…' }),
          failed: box({ state: 'failed', where: 'docker', host: 'docker-vm', container: 'hub-r_1-site', note: 'le conteneur ne démarre pas' }),
          fallback: box({ state: 'ready', where: 'node', node: 'qa-hub', url: 'http://127.0.0.1:1', open: '/', why: 'cette machine n\'a pas accès à la VM Docker' }),
          disabled: box({ state: 'none', reason: 'disabled' }), decided: box({ state: 'stopped' }, 'decided'),
        };
      });
      assert.match(states.starting.cls, /starting/); assert.match(states.starting.text, /Copie du code de la branche dans le conteneur…sur docker-vm · construite par qa-hub/);
      assert.match(states.failed.text, /Échec : le conteneur ne démarre pas/); assert.match(states.failed.btn!, /Relancer l'application/);
      assert.match(states.fallback.text, /sur la machine qa-hub · sans Docker/); assert.match(states.fallback.text, /Pas de conteneur : cette machine n'a pas accès à la VM Docker/);
      assert.match(states.disabled.text, /Pas d'application pour cette relecture/); assert.equal(states.disabled.btn, null);
      assert.match(states.decided.text, /Application arrêtée : la relecture est décidée/);
      // pas de serveur « Test et hébergement »: le bloc le dit et ouvre les réglages du projet, sur la carte Hébergement
      teamYml(t, 'hosts: []\n');
      const pr2 = await t.hub.engine.start(flow(), 'Sans serveur de test');
      const g2 = await gateOf(t, pr2);
      await page.evaluate((id) => (window as any).__hub.hooks.openDrawer({ type: 'gate', id }), g2.id);
      await page.waitForSelector('#drawer .rva.none #pv-settings');
      assert.match((await page.locator('#drawer .rva').textContent())!, /Choisis un serveur « Test et hébergement » dans les réglages du projet/);
      await page.click('#pv-settings');
      await page.waitForFunction(() => location.hash === '#settings' && !!document.querySelector('section[data-team=host]') && !document.querySelector('#drawer .rva'));
      await page.waitForFunction(() => !!document.activeElement?.closest('section[data-team=host]'), undefined, { timeout: 5000 });
      assert.deepEqual(errors, []);
    } finally { await browser.close(); srv.closeAllConnections(); await new Promise(r => srv.close(r)); await t.close(); }
  });
});
