import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentTask, makeHub, waitFor, type TestHub } from './helpers.ts';
import { PKG_ROOT, installNodeScripts } from '../src/install.ts';

// Navigateur de test des agents. Tout passe par le faux docker (test/stub/docker), jamais le vrai Docker de la machine.
const STUB = join(PKG_ROOT, 'test', 'stub');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function vm(state: object = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-browser-')); const hub = join(root, 'hub'); const st = join(root, 'stub');
  mkdirSync(st, { recursive: true }); installNodeScripts(hub);
  writeFileSync(join(st, 'docker.json'), JSON.stringify({ containers: [], networks: [], volumes: [], ...state }));
  const run = (args: string[], input = '', env: Record<string, string> = {}) => spawnSync('bash', [join(hub, 'bin', 'docker-host.sh'), ...args],
    { input, encoding: 'utf8', env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HUB_HOME: hub, STUB_STATE: st, ...env } });
  const docker = () => JSON.parse(readFileSync(join(st, 'docker.json'), 'utf8'));
  const set = (f: (d: any) => void) => { const d = docker(); f(d); writeFileSync(join(st, 'docker.json'), JSON.stringify(d)); };
  return { root, hub, st, run, docker, set, calls: () => readFileSync(join(st, 'docker.calls'), 'utf8'), done: () => rmSync(root, { recursive: true, force: true }) };
}

describe('navigateur de test (VM Docker, faux docker)', () => {
  it('VM: image construite en arrière-plan la 1re fois, conteneur limité et étiqueté, idempotent, supprimé par le nettoyeur', async () => {
    const b = vm();
    try {
      const r1 = b.run(['browser-start', 'p_aaaaaa111111', 'r_bbbbbb222222']);
      assert.equal(r1.status, 0, r1.stderr); assert.deepEqual(JSON.parse(r1.stdout), { building: true });
      await waitFor(() => b.docker().images.length === 1, 10_000, 'image construite');
      const tag = b.docker().images[0]; assert.match(tag, /^syshub\/browser:[a-f0-9]{12}$/);
      assert.match(b.calls(), new RegExp(`build -t ${tag.replace('/', '\\/')} --label syshub.browser-image=1 \\S+/browser`));
      await waitFor(() => !existsSync(join(b.hub, 'docker', 'build.lock')), 5000, 'verrou libéré');
      const j = JSON.parse(b.run(['browser-start', 'p_aaaaaa111111', 'r_bbbbbb222222']).stdout);
      assert.equal(j.container, 'syshub-browser-r_bbbbbb222222'); assert.match(j.token, /^[a-f0-9]{48}$/); assert.equal(j.created, true);
      const run = b.calls().split('\n').find(l => l.startsWith('run '))!;
      for (const x of ['--name syshub-browser-r_bbbbbb222222', '--label syshub.owner=p_aaaaaa111111', '--label syshub.browser=r_bbbbbb222222', `-e HUB_VIEW_TOKEN=${j.token}`,
        '--memory=2g', '--pids-limit=512', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--add-host=host.docker.internal:host-gateway']) assert.ok(run.includes(x), `docker run sans ${x}: ${run}`);
      assert.ok(run.endsWith(tag), 'l\'image construite');
      const tf = join(b.hub, 'docker', 'browsers', 'r_bbbbbb222222.token');
      assert.equal(statSync(tf).mode & 0o777, 0o600);
      // reprise de la session: le même navigateur, le même jeton
      const j2 = JSON.parse(b.run(['browser-start', 'p_aaaaaa111111', 'r_bbbbbb222222']).stdout);
      assert.deepEqual([j2.token, j2.created], [j.token, false]); assert.equal(b.docker().containers.length, 1);
      const st = JSON.parse(b.run(['stacks']).stdout).containers[0];
      assert.deepEqual([st.owner, st.browser], ['p_aaaaaa111111', 'r_bbbbbb222222']);
      // arguments refusés
      assert.equal(b.run(['browser-start', 'p_x;ls', 'r_bbbbbb222222']).status, 1);
      assert.equal(b.run(['browser-start', 'p_aaaaaa111111', '../r_b']).status, 1);
      assert.equal(b.run(['browser-pipe', 'r_b b']).status, 1);
      // workflow fini: le nettoyeur supprime le navigateur avec le reste (et son jeton), et l'image d'une version précédente
      const d0 = b.docker(); d0.images.push('syshub/browser:000000000000'); writeFileSync(join(b.st, 'docker.json'), JSON.stringify(d0));
      b.run(['active'], JSON.stringify({ owners: [] }), { HUB_DOCKER_GRACE: '0' });
      assert.equal(b.docker().containers.length, 0); assert.ok(!existsSync(tf), 'jeton supprimé avec le conteneur');
      assert.deepEqual(b.docker().images, [tag], 'ancienne image du navigateur supprimée, image actuelle gardée');
    } finally { b.done(); }
  });

  it('VM: construction en échec → message clair une fois, puis nouvel essai', async () => {
    const b = vm({ buildFail: true });
    try {
      assert.deepEqual(JSON.parse(b.run(['browser-start', 'p_aaaaaa111111', 'r_cccccc333333']).stdout), { building: true });
      await waitFor(() => existsSync(join(b.hub, 'docker', 'build.err')) && !existsSync(join(b.hub, 'docker', 'build.lock')), 10_000, 'échec noté');
      const r = b.run(['browser-start', 'p_aaaaaa111111', 'r_cccccc333333']);
      assert.equal(r.status, 1); assert.match(r.stderr, /construction de l'image du navigateur impossible : .*Unable to locate package chromium/);
      assert.deepEqual(JSON.parse(b.run(['browser-start', 'p_aaaaaa111111', 'r_cccccc333333']).stdout), { building: true }, 'l\'essai suivant relance la construction');
    } finally { b.done(); }
  });

  it('hub: étape « browser » → navigateur démarré au nom du workflow, Playwright MCP branché par docker exec, visionneuse relayée', async () => {
    const t: TestHub = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }, { id: 'dock', caps: ['docker'] }] });
    const app = createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/plain' }); r.end(`visionneuse ${q.url}`); });
    await new Promise<void>(r => app.listen(0, '127.0.0.1', r));
    try {
      const nodeHub = (id: string) => t.hub.nodes().find(x => x.id === id)!.local!.hub_home;
      mkdirSync(join(nodeHub('dev'), 'docker'), { recursive: true });
      writeFileSync(join(nodeHub('dev'), 'docker', 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=syshub-docker.orb.local\n');
      const sf = join(t.sb.stubState, 'docker.json');
      writeFileSync(sf, JSON.stringify({ containers: [], networks: [], volumes: [], viewPort: (app.address() as { port: number }).port }));
      // l'image est préparée par la commande autorisée (comme le fait l'assistant), pour ne pas attendre le réessai
      const dock = t.hub.nodes().find(n => n.id === 'dock')!;
      const img = await t.hub.transport.exec(dock, 'docker-browser-image'); assert.equal(img.code, 0, img.stderr);
      const yml = 'name: b\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: qa, type: agent, role: build, node_cap: build, browser: true, tools: [Read], prompt: "STUB env allowed\\nSTUB sleep 3" }\nedges:\n  - { from: task, to: qa }\n';
      const id = await t.hub.engine.start(yml, 'Teste la page contact');
      const run = await waitFor(() => t.hub.db.get<{ id: string; task: string }>(`SELECT id, task FROM runs WHERE pipeline_run_id=? AND state='running'`, id), 20_000, 'agent au travail');
      const name = `syshub-browser-${run.id}`;
      assert.equal(JSON.parse(run.task).browser_container, name);
      const c = JSON.parse(readFileSync(sf, 'utf8')).containers.find((x: any) => x.Name === `/${name}`);
      assert.deepEqual([c.Config.Labels['syshub.owner'], c.Config.Labels['syshub.browser']], [id, run.id], 'au nom du workflow: supprimé quand il est fini');
      // côté machine de dev: serveur MCP « hubbrowser » = Playwright MCP dans le conteneur, par la VM Docker
      const rd = join(nodeHub('dev'), 'runs', run.id);
      const mcp = JSON.parse(readFileSync(join(rd, 'mcp.json'), 'utf8'));
      assert.deepEqual(mcp.mcpServers.hubbrowser, { command: 'docker', args: ['exec', '-i', name, 'hub-browser-mcp', '--cdp-endpoint', 'http://127.0.0.1:9222'], env: { DOCKER_HOST: 'ssh://syshub-docker' } });
      assert.match(readFileSync(join(rd, 'role.md'), 'utf8'), new RegExp(`## Navigateur de test \\(en direct\\)[\\s\\S]*docker network connect "\\$\\{COMPOSE_PROJECT_NAME\\}_default" ${name}`));
      await waitFor(() => existsSync(join(t.sb.stubState, `env-${run.id}`)), 10_000, 'variables de la session');
      assert.match(readFileSync(join(t.sb.stubState, `env-${run.id}`), 'utf8'), /^allowed=Read,mcp__hubbrowser__\*$/m);
      const log = readFileSync(t.sb.stubLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(l => l.args.includes('--mcp-config') && l.args[l.args.indexOf('--mcp-config') + 1].includes(run.id));
      assert.ok(log, 'claude lancé avec --mcp-config'); assert.ok(log.args.includes('--strict-mcp-config'));
      // la visionneuse: port local du hub → docker-browser-pipe → docker exec → page du conteneur
      const v = await t.hub.browsers.open(run.id);
      assert.match(v.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]{48}$/);
      const body = await (await fetch(v.url)).text();
      assert.equal(body, `visionneuse /${v.url.split('/').pop()}`, 'la requête arrive telle quelle dans le conteneur');
      assert.equal((await t.hub.browsers.open(run.id)).url, v.url, 'un seul relais par navigateur');
      await waitFor(() => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', id)!.state === 'done', 20_000, 'workflow fini');
      // arrêt depuis le hub
      await t.hub.browsers.stopBrowser(run.id);
      assert.equal(JSON.parse(readFileSync(sf, 'utf8')).containers.length, 0);
      await assert.rejects(t.hub.browsers.open(run.id), /pas de navigateur/);
    } finally { app.close(); await t.close(); }
  });

  it('hub: plusieurs VM Docker: le navigateur démarre sur celle de la machine de la session (elle l\'y pilote), pas sur la 1re', async () => {
    const t: TestHub = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }, { id: 'dock', caps: ['docker'] }, { id: 'dock2', caps: ['docker'] }] });
    try {
      const nodeHub = (id: string) => t.hub.nodes().find(x => x.id === id)!.local!.hub_home;
      mkdirSync(join(nodeHub('dev'), 'docker'), { recursive: true });
      writeFileSync(join(nodeHub('dev'), 'docker', 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=dock2\n');
      writeFileSync(join(t.sb.stubState, 'docker.json'), JSON.stringify({ containers: [], networks: [], volumes: [] }));
      const img = await t.hub.transport.exec(t.hub.nodes().find(n => n.id === 'dock2')!, 'docker-browser-image'); assert.equal(img.code, 0, img.stderr);
      const vm = (v: string) => t.hub.db.run('INSERT INTO nodes(id,docker_vm) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET docker_vm=excluded.docker_vm', 'dev', v);
      const launch = () => t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('go\nSTUB sleep 1', { tools: ['Read'] }), browser: true } });
      vm('dock2');
      const a = launch(); await waitFor(() => t.hub.runs.get(a)!.state === 'done', 20_000, 'session finie');
      assert.equal(t.hub.db.get<{ host: string }>('SELECT host FROM browsers WHERE key=?', a)!.host, 'dock2');
      assert.ok(existsSync(join(nodeHub('dock2'), 'docker', 'browsers', `${a}.token`)), 'démarré par cette VM'); assert.ok(!existsSync(join(nodeHub('dock'), 'docker', 'browsers', `${a}.token`)));
      // sa VM n'est plus dans le hub: refus clair, pas un navigateur ailleurs que l'agent ne pourrait pas piloter
      vm('disparue');
      const b = launch(); await waitFor(() => t.hub.runs.get(b)!.state === 'failed', 20_000, 'session refusée');
      assert.match(t.hub.runs.get(b)!.note ?? '', /la VM Docker de dev n'est plus dans le hub/);
    } finally { await t.close(); }
  });

  it('hub: navigateur arrêté quand plus rien ne s\'en sert; gardé pendant une question et repris par la réponse', async () => {
    const t: TestHub = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }, { id: 'dock', caps: ['docker'] }] });
    try {
      const nodeHub = (id: string) => t.hub.nodes().find(x => x.id === id)!.local!.hub_home;
      mkdirSync(join(nodeHub('dev'), 'docker'), { recursive: true });
      writeFileSync(join(nodeHub('dev'), 'docker', 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=syshub-docker.orb.local\n');
      const sf = join(t.sb.stubState, 'docker.json');
      writeFileSync(sf, JSON.stringify({ containers: [], networks: [], volumes: [] }));
      const dock = t.hub.nodes().find(n => n.id === 'dock')!;
      const img = await t.hub.transport.exec(dock, 'docker-browser-image'); assert.equal(img.code, 0, img.stderr);
      const ctrs = () => JSON.parse(readFileSync(sf, 'utf8')).containers.map((c: any) => c.Name.slice(1)).sort();
      const launch = (prompt: string) => t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask(prompt, { tools: ['Read'] }), browser: true } });
      t.hub.browsers.closeAfterMs = 300;
      // une question: la session attend ta réponse → son navigateur reste
      const a = launch('go\nSTUB ask Quelle page ?|contact|accueil');
      await waitFor(() => t.hub.runs.get(a)!.state === 'waiting_human', 20_000, 'question posée');
      await sleep(1200);
      assert.deepEqual(ctrs(), [`syshub-browser-${a}`], 'gardé tant que la question attend');
      // la réponse reprend le même navigateur; la chaîne finie, il s'arrête peu après (conteneur et ligne du hub)
      const b = t.hub.runs.answer(a, 'contact');
      await waitFor(() => t.hub.runs.get(b)!.state === 'done', 20_000, 'reprise finie');
      assert.equal(JSON.parse(t.hub.runs.get(b)!.task).browser_container, `syshub-browser-${a}`, 'même navigateur pour la reprise');
      await waitFor(() => ctrs().length === 0 && !t.hub.db.get('SELECT key FROM browsers WHERE key=?', a), 10_000, 'navigateur arrêté (conteneur et ligne du hub)');
      // délai perdu (hub redémarré): le passage périodique arrête un navigateur dont la session est finie depuis longtemps
      t.hub.browsers.closeAfterMs = 3_600_000;
      const c = launch('go\nSTUB sleep 1');
      await waitFor(() => t.hub.runs.get(c)!.state === 'done', 20_000, 'session finie');
      assert.deepEqual(ctrs(), [`syshub-browser-${c}`], 'pas encore: le délai court toujours');
      t.hub.browsers.sweepIdle(Date.now() + 1000);
      await sleep(500); assert.deepEqual(ctrs(), [`syshub-browser-${c}`], 'session finie depuis moins que le délai: gardé');
      t.hub.browsers.sweepIdle(Date.now() + 3_700_000);
      await waitFor(() => ctrs().length === 0, 10_000, 'arrêté par le passage périodique');
    } finally { await t.close(); }
  });

  it('hub: machine de dev sans accès Docker → la session échoue avec la marche à suivre; workflow refusé sans VM Docker', async () => {
    const t: TestHub = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }, { id: 'dock', caps: ['docker'] }] });
    try {
      const dock = t.hub.nodes().find(n => n.id === 'dock')!;
      assert.equal((await t.hub.transport.exec(dock, 'docker-browser-image')).code, 0);
      const id = await t.hub.engine.start('name: b\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: qa, type: agent, role: build, node_cap: build, browser: true }\nedges:\n  - { from: task, to: qa }\n', 'x');
      const r = await waitFor(() => t.hub.db.get<{ state: string; note: string }>(`SELECT state, note FROM runs WHERE pipeline_run_id=? AND state='failed'`, id), 20_000, 'échec');
      assert.match(r.note, /navigateur de test: cette machine n'a pas accès à la VM Docker \(Infrastructure → VM Docker → Donner l'accès\)/);
    } finally { await t.close(); }
    const u: TestHub = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }] });
    try {
      await assert.rejects(u.hub.engine.start('name: b\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: qa, type: agent, role: build, node_cap: build, browser: true }\nedges:\n  - { from: task, to: qa }\n', 'x'), /qa\.browser: aucune VM Docker/);
    } finally { await u.close(); }
  });

  it('visionneuse (vrai Chromium si présent): jeton exigé, hôte vérifié, image de l\'onglet en direct', { skip: !CHROME && 'pas de Chrome sur cette machine' }, async () => {
    const tok = 'ef'.repeat(24); const port = 18000 + Math.floor(Math.random() * 2000); const cdp = port + 1;
    const v = spawn(process.execPath, [join(PKG_ROOT, 'node', 'browser', 'viewer.mjs')], { env: { ...process.env, CHROME_BIN: CHROME!, VIEW_PORT: String(port), CDP_PORT: String(cdp), HUB_VIEW_TOKEN: tok }, stdio: 'ignore' });
    try {
      const base = `http://127.0.0.1:${port}`;
      await waitFor(async () => { try { return (await fetch(`${base}/state?t=${tok}`)).ok; } catch { return false; } }, 20_000, 'visionneuse prête');
      assert.equal((await fetch(`${base}/`)).status, 403, 'sans jeton');
      assert.equal((await fetch(`${base}/?t=${'00'.repeat(24)}`)).status, 403, 'mauvais jeton');
      assert.equal((await fetch(`${base}/input?t=${tok}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
      const page = await (await fetch(`${base}/?t=${tok}`)).text(); assert.match(page, /Navigateur de test/);
      // le flux est lu en continu, à côté: une lecture attendrait sinon le prochain événement (page fixe: plus aucun)
      const ac = new AbortController(); const res = await fetch(`${base}/events?t=${tok}`, { signal: ac.signal });
      const rd = res.body!.getReader(); let buf = '';
      void (async () => { for (;;) { const { value, done } = await rd.read(); if (done) return; buf += Buffer.from(value!).toString(); } })().catch(() => {});
      const frames = () => [...buf.matchAll(/event: frame\ndata: \{"d":"(\/9j\/[^"]*)"/g)].map(m => m[1]!);
      await fetch(`${base}/input?t=${tok}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t: 'nav', url: 'about:blank' }) });
      await waitFor(() => frames().length > 0, 30_000, 'première image (page vide)');
      const blank = new Set(frames());
      // l'« agent » ouvre une page (comme Playwright MCP) → son adresse et son image arrivent dans le flux de la visionneuse,
      // dans l'ordre que Chromium choisit (une page chargée vite peut être dessinée avant que son adresse ne soit annoncée)
      const ws = (await (await fetch(`http://127.0.0.1:${cdp}/json/version`)).json()).webSocketDebuggerUrl as string;
      const sock = new WebSocket(ws); await new Promise(r => { sock.onopen = r; });
      sock.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'data:text/html,<title>Page de test</title><h1 style="font-size:80px">Bonjour</h1>' } }));
      await waitFor(() => buf.includes('event: page\ndata: {"url":"data:text/html'), 30_000, 'la visionneuse suit le nouvel onglet');
      await waitFor(() => frames().some(f => !blank.has(f)), 30_000, 'et envoie son image (JPEG)');
      sock.close(); ac.abort();
      await waitFor(async () => (await (await fetch(`${base}/state?t=${tok}`)).json()).title === 'Page de test', 10_000, 'titre de la page relu au chargement');
    } finally { v.kill('SIGTERM'); await sleep(300); }
  });
});
