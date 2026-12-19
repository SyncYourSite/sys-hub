import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { makeHub, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { appScore, belongsTo, assignApps, statusOf, ProjectApps, seedDemoApps, type AppContainer } from '../src/apps.ts';
import { validateProjectConf, writeProjectConf, type ProjectConf } from '../src/projectconf.ts';
import { listRoles } from '../src/brains.ts';
import { Db } from '../src/db.ts';
import type { Transport } from '../src/transport.ts';

// Tout passe par le faux docker (test/stub/docker) ou par un faux transport: jamais le vrai Docker de la machine.
const c = (name: string, o: Partial<AppContainer> = {}): AppContainer => ({ id: name.slice(0, 12), name, image: 'nginx:alpine', state: 'running', created: 1_790_000_000, project: null, service: null, owner: null, keep: false, ports: [], ...o });
const conf = (apps: { name: string; server: string }[], hosts: ProjectConf['hosts'] = [{ node: 'vm', mode: 'host' }]) => ({ project: 'demo', hosts, apps }) as unknown as ProjectConf;
const NODES = [{ id: 'vm', caps: ['docker'], max_parallel: 1 }, { id: 'dev-hub', caps: ['build'], max_parallel: 2 }];
const P = 'com.docker.compose.project';
let n = 0;
const ctr = (name: string, labels: Record<string, string>, status = 'running') => ({ Id: `${(++n).toString(16).padStart(4, '0')}${'b'.repeat(60)}`, Name: `/${name}`, Created: new Date(Date.now() - 600_000).toISOString(),
  State: { Status: status }, Config: { Image: 'nginx:alpine', Labels: labels }, NetworkSettings: { Ports: {} } });

describe('applications d\'un projet (HÉBERGEMENT en direct)', () => {
  it('rattachement conteneur → app: étiquette syshub.app, service compose, puis nom; aucun faux positif', () => {
    assert.ok(belongsTo(c('web-1', { app: 'site' }), 'site'), 'étiquette syshub.app');
    assert.ok(!belongsTo(c('site', { app: 'blog' }), 'site'), 'l\'étiquette décide seule, même si le nom ressemble');
    assert.ok(belongsTo(c('hub-p_aaaaaa111111-web-1', { service: 'site', project: 'hub-p_aaaaaa111111' }), 'site'), 'service compose');
    assert.ok(belongsTo(c('hub-p_aaaaaa111111-api-1', { project: 'hub-p_aaaaaa111111' }), 'api'), '<projet compose>-<app>-<n>');
    assert.ok(belongsTo(c('demo_api_1', { project: 'demo' }), 'api'), 'ancien compose: <projet>_<app>_<n>');
    for (const x of ['api', 'api-2', '/api_3', 'API']) assert.ok(belongsTo(c(x), 'api'), x);
    for (const x of ['rapide', 'api-gateway', 'myapi', 'apiv2', 'api-x-1', 'api-']) assert.ok(!belongsTo(c(x), 'api'), `${x} n'est pas « api »`);
    assert.ok(!belongsTo(c('hub-p_x1x1x1-rapide-1', { project: 'hub-p_x1x1x1', service: 'rapide' }), 'api'));
    assert.ok(!belongsTo(c('hub-p_x1x1x1-api-1', { project: 'other' }), 'api'), 'le préfixe doit être le projet compose du conteneur');
    // un navigateur de test d'agent n'est jamais une app, quelles que soient ses étiquettes
    assert.ok(!belongsTo(c('api', { browser: 'r_bbbbbb222222' }), 'api'));
    assert.ok(!belongsTo(c('syshub-browser-r_x', { browser: 'r_x', app: 'api', service: 'api' }), 'api'));
    // le plus précis gagne: « site-2 » est l'app site-2 (nom exact) avant d'être « site » numéroté
    assert.ok(appScore(c('site-2'), 'site-2') > appScore(c('site-2'), 'site'));
    const by = assignApps([c('site-2'), c('site-1'), c('hub-p_x1x1x1-site-1', { project: 'hub-p_x1x1x1' }), c('rapide')], ['site', 'site-2', 'api']);
    assert.deepEqual(by.get('site')!.map(x => x.name), ['site-1', 'hub-p_x1x1x1-site-1']);
    assert.deepEqual(by.get('site-2')!.map(x => x.name), ['site-2']);
    assert.deepEqual(by.get('api'), []);
  });

  it('état: en ligne dès qu\'un conteneur tourne, démarre, arrêtée, pas encore lancée', () => {
    assert.equal(statusOf([]), 'absent');
    assert.equal(statusOf([c('a')]), 'online');
    assert.equal(statusOf([c('a', { state: 'exited' }), c('b')]), 'online');
    assert.equal(statusOf([c('a', { state: 'created' })]), 'starting');
    assert.equal(statusOf([c('a', { state: 'restarting' }), c('b', { state: 'exited' })]), 'starting');
    assert.equal(statusOf([c('a', { state: 'exited' }), c('b', { state: 'dead' })]), 'stopped');
    assert.equal(statusOf([c('a', { state: 'paused' })]), 'stopped');
  });

  it('un seul appel par serveur, gardé ~5 s (erreur comprise); un changement de conteneur ou un arrêt périme la liste', async () => {
    const db = new Db(':memory:'); const bus = new EventEmitter();
    let calls = 0; let fail = false; const containers = [c('site-1')];
    const transport: Transport = { exec: async (_n, cmd) => {
      calls++; assert.equal(cmd, 'docker-stacks');
      await new Promise(r => setTimeout(r, 20));
      if (fail) throw new Error('ssh: connect to host vm port 22: Connection refused');
      return { code: 0, stdout: `${JSON.stringify({ now: 1, grace: 300, active: [], containers })}\n`, stderr: '' };
    } };
    const cf = conf([{ name: 'site', server: 'vm' }, { name: 'api', server: 'vm' }, { name: 'web', server: 'gone' }, { name: 'blog', server: 'dev-hub' }]);
    const svc = new ProjectApps({ db, transport, nodes: () => NODES, confOf: () => cf, docker: { activeOwners: () => [], live: {} }, bus });
    try {
      const r1 = await svc.list('demo');
      assert.deepEqual(r1.apps.map(a => [a.name, a.server, a.status, a.mode]), [['site', 'vm', 'online', 'host'], ['api', 'vm', 'absent', 'host'], ['web', 'gone', 'unknown', null], ['blog', 'dev-hub', 'unknown', null]]);
      assert.equal(calls, 1, 'deux apps sur la même VM: un seul appel; serveur inconnu ou sans Docker: aucun');
      assert.equal(r1.apps[2]!.config, true); assert.match(r1.apps[2]!.error!, /« gone » n'existe plus/);
      assert.equal(r1.apps[3]!.config, true); assert.match(r1.apps[3]!.error!, /« dev-hub » n'est pas une VM Docker/);
      await Promise.all([svc.list('demo'), svc.list('other')]);
      assert.equal(calls, 1, 'gardé quelques secondes, pour tous les projets');
      svc.invalidate(); await Promise.all([svc.list('demo'), svc.list('demo'), svc.list('demo', { fresh: true })]);
      assert.equal(calls, 2, 'demandes simultanées: un seul appel en cours');
      // le flux en direct: des mesures seules ne changent rien, un conteneur qui s'arrête périme la liste de SA VM
      containers.push(c('api-1', { state: 'exited' }));
      bus.emit('push', { type: 'docker-live', data: { host: 'vm', stats: [] } });
      bus.emit('push', { type: 'docker-live', data: { host: 'autre-vm', event: { action: 'die' } } });
      assert.equal((await svc.list('demo')).apps[1]!.status, 'absent'); assert.equal(calls, 2);
      bus.emit('push', { type: 'docker-live', data: { host: 'vm', event: { action: 'die', name: 'api-1' } } });
      assert.equal((await svc.list('demo')).apps[1]!.status, 'stopped'); assert.equal(calls, 3);
      // serveur injoignable: état inconnu avec le message, gardé lui aussi (pas un appel SSH à chaque rafraîchissement)
      fail = true;
      const r3 = await svc.list('demo', { fresh: true });
      assert.deepEqual(r3.apps.map(a => a.status), ['unknown', 'unknown', 'unknown', 'unknown']);
      assert.match(r3.apps[0]!.error!, /Connection refused/); assert.equal(r3.apps[0]!.config, undefined, 'pas un réglage: le serveur ne répond pas');
      await svc.list('demo'); assert.equal(calls, 4, 'erreur gardée quelques secondes');
      // « Arrêter » depuis le hub (événement docker): tout est relu
      fail = false; bus.emit('push', { type: 'docker', data: null });
      assert.equal((await svc.list('demo')).apps[0]!.status, 'online'); assert.equal(calls, 5);
    } finally { db.close(); }
  });

  it('« utilisée par »: workflow et ses agents, session, relecture, gardée, sans propriétaire; jamais la pile d\'un autre projet', async () => {
    const db = new Db(':memory:'); const now = Date.now();
    const pr = (id: string, name: string, state: string, repo = 'demo', branch = 'hub/x') => db.run('INSERT INTO pipeline_runs(id, pipeline, spec, task, repo, branch, state, created_at) VALUES(?,?,?,?,?,?,?,?)', id, name, '{}', `${name}: la tâche\n\ndétails`, repo, branch, state, now);
    const run = (id: string, o: { pr?: string; step?: string; role?: string; state?: string; purpose?: string; node?: string; branch?: string; at?: number; task?: object; repo?: string }) =>
      db.run('INSERT INTO runs(id, pipeline_run_id, step_id, node_id, repo, branch, role, state, task, purpose, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        id, o.pr ?? null, o.step ?? null, o.node ?? 'dev-hub', o.repo ?? 'demo', o.branch ?? 'hub/demo-5', o.role ?? null, o.state ?? 'running', JSON.stringify(o.task ?? {}), o.purpose ?? null, o.at ?? now);
    const A = 'p_aaaaaa111111'; const B = 'p_bbbbbb222222'; const C = 'p_cccccc333333';
    // workflow A: deux devs au travail (l'un a la place 2 de l'équipe), une discussion (pas un agent), un manager qui a fini
    pr(A, 'demo-team', 'running', 'demo', 'hub/demo-5');
    db.run('INSERT INTO tasks(id, project, num, title, status, pipeline_run_id, created_at) VALUES(?,?,?,?,?,?,?)', 't_a', 'demo', 5, 'Espace client', 'doing', A, now);
    run('r_dev1aaaaaa', { pr: A, step: 'devs', role: 'build', at: now + 1 });
    run('r_dev2aaaaaa', { pr: A, step: 'devs', role: 'build', node: 'dev-hub-2', at: now + 2 });
    run('r_chataaaaaa', { pr: A, step: 'devs', role: 'build', purpose: 'chat', at: now + 3 });
    run('r_mgraaaaaaa', { pr: A, step: 'manager', role: 'manager', state: 'done' });
    db.run('INSERT INTO team_tasks(pipeline_run_id, step_id, round, key, agent, run_id) VALUES(?,?,?,?,?,?)', A, 'devs', 1, 'b', 2, 'r_dev2aaaaaa');
    // workflow B à sa relecture: l'application de test tourne (session « preview »), avec sa porte
    pr(B, 'demo-live', 'waiting', 'demo', 'hub/demo-6');
    db.run('INSERT INTO tasks(id, project, num, title, status, pipeline_run_id, created_at) VALUES(?,?,?,?,?,?,?)', 't_b', 'demo', 6, 'Page contact', 'review', B, now);
    run('r_prev111111', { pr: B, step: 'review', purpose: 'preview', branch: 'hub/demo-6', task: { kind: 'script', script: 'preview' } });
    db.run('INSERT INTO gates(id, pipeline_run_id, step_id, state, created_at, preview_run) VALUES(?,?,?,?,?,?)', 'g_b1', B, 'review', 'pending', now, 'r_prev111111');
    // une session hors workflow (testeur), et le workflow C d'un AUTRE projet sur la même VM
    run('r_solo111111', { role: 'qa', node: 'qa-hub', branch: 'fix/menu' });
    pr(C, 'other-flow', 'running', 'other');
    const containers = [
      c(`hub-${A}-site-1`, { project: `hub-${A}`, service: 'site', owner: A, ports: ['8080:80/tcp'] }), c(`hub-${A}-site-2`, { project: `hub-${A}`, service: 'site', owner: A }),
      c(`hub-${A}-api-1`, { project: `hub-${A}`, service: 'api', owner: A, state: 'exited' }), c('syshub-browser-r_dev1aaaaaa', { owner: A, browser: 'r_dev1aaaaaa' }),
      c(`hub-${C}-site-1`, { project: `hub-${C}`, service: 'site', owner: C }),
      c('shop', { owner: B, app: 'shop' }), c('docs-1', { owner: 'r_prev111111' }), c('mail', { owner: 'r_solo111111', service: 'mail' }),
      c('db', { keep: true, owner: A }), c('cache'), c('ghost', { owner: 'p_dddddd444444' }),
    ];
    const transport: Transport = { exec: async () => ({ code: 0, stdout: JSON.stringify({ containers }), stderr: '' }) };
    const live = { vm: { at: now, stats: [{ name: `hub-${A}-site-1`, cpu: '0.50%', mem: '20MiB / 2GiB', memp: '1.00%', net: '1kB / 2kB', pids: '3' }, { name: `hub-${A}-site-2`, cpu: '1.25%', mem: '1GiB / 2GiB', memp: '50.00%', net: '', pids: '4' },
      { name: `hub-${A}-api-1`, cpu: '9.00%', mem: '9MiB / 2GiB', memp: '0.40%', net: '', pids: '1' }] } };
    const svc = new ProjectApps({ db, transport, nodes: () => NODES, docker: { activeOwners: () => [A, B, 'r_prev111111', 'r_solo111111'], live },
      confOf: () => conf(['site', 'api', 'shop', 'docs', 'mail', 'db', 'cache', 'ghost'].map(name => ({ name, server: 'vm' }))),
      previews: { info: (g: string) => (g === 'g_b1' ? { state: 'ready', url: 'http://127.0.0.1:5555', open: '/contact' } : null) } });
    try {
      const r = await svc.list('demo'); const app = (name: string) => r.apps.find(a => a.name === name)!;
      const site = app('site');
      assert.equal(site.status, 'online');
      assert.deepEqual(site.containers.map(x => x.name), [`hub-${A}-site-1`, `hub-${A}-site-2`], 'la pile « site » d\'un autre projet n\'est pas la sienne; le navigateur de test non plus');
      assert.equal(site.users.length, 1);
      const u = site.users[0]!;
      assert.deepEqual([u.kind, u.owner, u.active, u.label], ['pipeline', A, true, 'demo-team · DEMO-5 Espace client']);
      assert.deepEqual(u.workflow, { id: A, name: 'demo-team', state: 'running', branch: 'hub/demo-5' });
      assert.deepEqual(u.task, { id: 't_a', key: 'DEMO-5', title: 'Espace client' });
      assert.deepEqual(u.agents.map(g => [g.runId, g.role, g.nodeId, g.agent]), [['r_dev1aaaaaa', 'build', 'dev-hub', null], ['r_dev2aaaaaa', 'build', 'dev-hub-2', 2]], 'agents au travail seulement (pas la discussion ni le manager fini)');
      assert.equal(u.review, null);
      assert.deepEqual([...u.stop].sort(), [`hub-${A}-api-1`, `hub-${A}-site-1`, `hub-${A}-site-2`, 'syshub-browser-r_dev1aaaaaa'], '« Arrêter » supprime tout ce qui est à ce propriétaire (sauf « keep »)');
      // mesures en direct: par conteneur (texte du flux) et pour l'app (somme)
      assert.deepEqual(site.containers[0]!.stats, { cpu: '0.50%', mem: '20MiB', memp: '1.00%' });
      assert.deepEqual(site.stats, { cpu: 1.75, mem: 1044 });
      assert.deepEqual(site.containers[0]!.ports, ['8080:80/tcp']);
      assert.equal(app('api').status, 'stopped');
      assert.deepEqual([app('api').stats, app('api').containers[0]!.stats], [undefined, undefined], 'arrêtée: pas de mesures (même si le flux en a encore)');
      // la relecture: le workflow qui attend, son application de test (la session preview n'est pas un « agent »)
      const shop = app('shop').users[0]!;
      assert.deepEqual([shop.kind, shop.active, shop.agents.length], ['pipeline', true, 0]);
      assert.deepEqual(shop.review, { runId: 'r_prev111111', branch: 'hub/demo-6', gateId: 'g_b1', state: 'running' });
      assert.deepEqual(shop.task, { id: 't_b', key: 'DEMO-6', title: 'Page contact' });
      assert.deepEqual(app('shop').open, { url: 'http://127.0.0.1:5555/contact', gateId: 'g_b1', prId: B }, '« Ouvrir »: l\'application de test prête');
      const docs = app('docs').users[0]!;
      assert.deepEqual([docs.kind, docs.label, docs.review?.branch, docs.task?.key], ['run', 'relecture de hub/demo-6', 'hub/demo-6', 'DEMO-6']);
      const mail = app('mail').users[0]!;
      assert.deepEqual([mail.kind, mail.label, mail.active, mail.agents.map(g => [g.runId, g.role, g.nodeId])], ['run', 'session qa', true, [['r_solo111111', 'qa', 'qa-hub']]]);
      assert.deepEqual([app('db').users[0]!.kind, app('db').users[0]!.stop], ['keep', []], 'gardée à la main: rien à arrêter');
      assert.deepEqual([app('cache').users[0]!.kind, app('cache').users[0]!.label, app('cache').users[0]!.active], ['orphan', 'sans propriétaire', false]);
      assert.deepEqual([app('ghost').users[0]!.kind, app('ghost').users[0]!.active], ['unknown', false]);
      // flux en direct trop vieux: pas de mesures
      live.vm.at = now - 60_000; svc.invalidate();
      assert.equal((await svc.list('demo')).apps[0]!.stats, undefined);
    } finally { db.close(); }
  });

  it('« Ouvrir »: la relecture dont la session d\'aperçu porte le conteneur de l\'app, même si une autre relecture est plus récente', async () => {
    const db = new Db(':memory:'); const now = Date.now();
    const A = 'p_aaaaaa777777'; const B = 'p_bbbbbb888888';
    for (const [id, at] of [[A, now - 60_000], [B, now]] as const) {
      db.run('INSERT INTO pipeline_runs(id, pipeline, spec, task, repo, branch, state, created_at) VALUES(?,?,?,?,?,?,?,?)', id, 'demo-live', '{}', 'tâche', 'demo', `hub/${id}`, 'waiting', at);
      db.run('INSERT INTO runs(id, pipeline_run_id, step_id, node_id, repo, branch, role, state, task, purpose, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        `r_${id.slice(2)}`, id, 'review', 'qa-hub', 'demo', `hub/${id}`, null, 'running', JSON.stringify({ kind: 'script', script: 'preview', owner: `r_${id.slice(2)}` }), 'preview', at);
      db.run('INSERT INTO gates(id, pipeline_run_id, step_id, state, created_at, preview_run) VALUES(?,?,?,?,?,?)', `g_${id.slice(2, 8)}`, id, 'review', 'pending', at, `r_${id.slice(2)}`);
    }
    // l'app « site » n'est servie que par l'application de test de A (conteneur de sa session d'aperçu); « api » par le workflow B
    const containers = [c(`hub-r_${A.slice(2)}-site`, { owner: `r_${A.slice(2)}`, app: 'site' }), c(`hub-${B}-api-1`, { project: `hub-${B}`, service: 'api', owner: B })];
    const transport: Transport = { exec: async () => ({ code: 0, stdout: JSON.stringify({ containers }), stderr: '' }) };
    const svc = new ProjectApps({ db, transport, nodes: () => NODES, docker: { activeOwners: () => [A, B, `r_${A.slice(2)}`, `r_${B.slice(2)}`], live: {} },
      confOf: () => conf(['site', 'api', 'blog'].map(name => ({ name, server: 'vm' }))),
      previews: { info: (g: string) => ({ state: 'ready', url: `http://127.0.0.1:${g === `g_${A.slice(2, 8)}` ? 5001 : 5002}`, open: '/' }) } });
    try {
      const r = await svc.list('demo'); const open = (name: string) => r.apps.find(a => a.name === name)!.open;
      assert.equal(open('site')?.gateId, `g_${A.slice(2, 8)}`, 'site: l\'application de test de A, pas celle de B (plus récente)');
      assert.equal(open('site')?.url, 'http://127.0.0.1:5001/');
      assert.equal(open('api')?.gateId, `g_${B.slice(2, 8)}`, 'api: la relecture de son workflow');
      assert.equal(open('blog')?.gateId, `g_${B.slice(2, 8)}`, 'personne ne s\'en sert: la relecture la plus récente');
    } finally { db.close(); }
  });

  it('route /api/apps avec le faux docker: apps de la démo en ligne (fusion sans rien écraser), mesures du flux, serveur injoignable', async () => {
    const t: TestHub = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }, { id: 'dock', caps: ['docker'] }, { id: 'dock2', caps: ['docker'] }], start: false });
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = async (path: string) => { const r = await fetch(`${base}${path}`); return { status: r.status, body: await r.json() as any }; };
    const psCalls = () => readFileSync(join(t.sb.stubState, 'docker.calls'), 'utf8').split('\n').filter(l => l.startsWith('ps ')).length;
    try {
      const v = validateProjectConf({ hosts: [{ node: 'dock', mode: 'test-host' }, { node: 'dock2', mode: 'host' }],
        apps: [{ name: 'site', server: 'dock' }, { name: 'api', server: 'dock' }, { name: 'blog', server: 'dock' }, { name: 'mail', server: 'dock2' }] },
      'demo', { nodes: t.hub.nodes(), roles: listRoles(t.sb.brains), mcp: new Set(), pipelines: [] });
      assert.deepEqual(v.errors, []); writeProjectConf(t.sb.brains, v.conf!); t.hub.forgetConf('demo');
      const prId = 'p_dddddd444444';
      t.hub.db.run('INSERT INTO pipeline_runs(id, pipeline, spec, task, repo, branch, state, created_at) VALUES(?,?,?,?,?,?,?,?)', prId, 'demo-team', '{}', 'Espace client', 'demo', 'hub/demo-1', 'running', Date.now());
      // ce que d'autres ont déjà mis dans le faux docker (un navigateur de test, un réseau, une image): la démo n'y touche pas
      writeFileSync(join(t.sb.stubState, 'docker.json'), JSON.stringify({ containers: [ctr('syshub-browser-r_eeeeee555555', { 'syshub.browser': 'r_eeeeee555555', 'syshub.owner': prId })],
        networks: [{ name: 'x', labels: {} }], volumes: [], images: ['syshub/browser:1'], stats: [{ Name: 'syshub-browser-r_eeeeee555555', CPUPerc: '3.00%', MemUsage: '100MiB / 2GiB' }] }));
      assert.deepEqual(seedDemoApps(t.sb.stubState, prId), [`hub-${prId}-site-1`, `hub-${prId}-api-1`]);
      seedDemoApps(t.sb.stubState, prId);                          // relancée: pas de doublon
      const st = JSON.parse(readFileSync(join(t.sb.stubState, 'docker.json'), 'utf8'));
      assert.deepEqual(st.containers.map((x: any) => x.Name), ['/syshub-browser-r_eeeeee555555', `/hub-${prId}-site-1`, `/hub-${prId}-api-1`]);
      assert.deepEqual(st.stats.map((x: any) => x.Name), ['syshub-browser-r_eeeeee555555', `hub-${prId}-site-1`, `hub-${prId}-api-1`]);
      assert.deepEqual([st.networks, st.images], [[{ name: 'x', labels: {} }], ['syshub/browser:1']]);
      // dock2 ne répond plus (son point d'entrée a disparu)
      rmSync(join(t.hub.nodes().find(x => x.id === 'dock2')!.local!.hub_home, 'bin', 'entry.sh'));

      assert.equal((await get('/api/apps?project=..')).status, 400);
      const r = await get('/api/apps?project=demo');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.project, 'demo'); assert.ok(r.body.at > 0);
      assert.deepEqual(r.body.apps.map((a: any) => [a.name, a.server, a.mode, a.status]),
        [['site', 'dock', 'test-host', 'online'], ['api', 'dock', 'test-host', 'online'], ['blog', 'dock', 'test-host', 'absent'], ['mail', 'dock2', 'host', 'unknown']]);
      const site = r.body.apps[0];
      assert.deepEqual(site.containers.map((x: any) => [x.name, x.image, x.state, x.ports, x.service, x.owner]), [[`hub-${prId}-site-1`, 'nginx:alpine', 'running', ['8080:80/tcp'], 'site', prId]]);
      assert.ok(Date.now() / 1000 - site.containers[0].created > 600, 'lancée il y a quelques minutes');
      assert.deepEqual([site.users[0].kind, site.users[0].owner, site.users[0].active, site.users[0].workflow.name], ['pipeline', prId, true, 'demo-team']);
      assert.deepEqual([...site.users[0].stop].sort(), [`hub-${prId}-api-1`, `hub-${prId}-site-1`, 'syshub-browser-r_eeeeee555555']);
      assert.equal(r.body.apps[1].containers[0].image, 'node:22-alpine');
      assert.match(r.body.apps[3].error, /entry\.sh|No such file/); assert.equal(r.body.apps[3].config, undefined);
      assert.equal(psCalls(), 1, 'trois apps sur dock: un seul appel');
      await get('/api/apps?project=demo'); assert.equal(psCalls(), 1, 'gardé quelques secondes');
      await get('/api/apps?project=demo&fresh=1'); assert.equal(psCalls(), 2, '« Actualiser »: relu tout de suite');
      // le flux en direct (faux « docker stats » avec les mesures de la démo): CPU et mémoire de chaque app
      t.hub.docker.watch('dock');
      await waitFor(() => (t.hub.docker.live.dock?.stats ?? []).length >= 3, 15_000, 'mesures du flux en direct');
      const r2 = await get('/api/apps?project=demo');
      assert.deepEqual(r2.body.apps[0].stats, { cpu: 0.42, mem: 24.6 });
      assert.deepEqual(r2.body.apps[0].containers[0].stats, { cpu: '0.42%', mem: '24.6MiB', memp: '1.20%' });
      assert.deepEqual(r2.body.apps[1].stats, { cpu: 1.35, mem: 58.2 });
      assert.equal(r2.body.apps[2].stats, undefined);
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); }
  });
});
