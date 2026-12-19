// Conteneurs d'une machine depuis le hub (page Machines → « Conteneurs »): liste, démarrer, arrêter, redémarrer,
// supprimer, redémarrage automatique, journal. Tout passe par le faux docker (test/stub/docker), jamais le vrai.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, openTab, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { assertCommand } from '../src/transport.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const iso = (secAgo: number) => new Date(Date.now() - secAgo * 1000).toISOString();
const ctr = (id: string, name: string, o: { state?: string; labels?: Record<string, string>; exit?: number; restart?: string; image?: string } = {}) => ({
  Id: id.padEnd(64, '0'), Name: `/${name}`, Created: iso(7200),
  State: { Status: o.state ?? 'running', ExitCode: o.exit ?? 0, StartedAt: iso(3600) }, HostConfig: { RestartPolicy: { Name: o.restart ?? 'no' } },
  Config: { Image: o.image ?? 'nginx:alpine', Labels: o.labels ?? {} },
  NetworkSettings: { Ports: o.state === 'exited' ? {} : { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }] } } });

describe('Conteneurs d\'une machine, depuis le hub', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>; let state = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() as any };
  };
  const docker = () => JSON.parse(readFileSync(join(state, 'docker.json'), 'utf8'));
  const reset = () => writeFileSync(join(state, 'docker.json'), JSON.stringify({ networks: [], volumes: [], containers: [
    ctr('a1', 'site-web-1', { labels: { 'com.docker.compose.project': 'site', 'com.docker.compose.service': 'web' }, restart: 'unless-stopped' }),
    ctr('b2', 'worker', { state: 'exited', exit: 1, image: 'acme/worker:2' }),
    ctr('c3', 'hub-p_aaaaaa111111-api-1', { labels: { 'com.docker.compose.project': 'hub-p_aaaaaa111111' } }),
  ] }));

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 1 }] });
    state = t.sb.stubState; reset();
    (t.hub.docker as any).activeOwners = () => ['p_aaaaaa111111'];     // un workflow en cours se sert de c3
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
  });
  after(async () => { await close?.(); await t?.close(); });

  it('liste: tous les conteneurs, en marche d\'abord, avec état, ports, compose, redémarrage auto et workflow qui s\'en sert', async () => {
    const r = await call('GET', '/api/nodes/dev/containers');
    assert.equal(r.status, 200); assert.equal(r.json.available, true); assert.equal(r.json.docker, '27.0.0-stub');
    assert.deepEqual(r.json.containers.map((c: any) => c.name), ['hub-p_aaaaaa111111-api-1', 'site-web-1', 'worker']);
    const web = r.json.containers.find((c: any) => c.name === 'site-web-1');
    assert.equal(web.state, 'running'); assert.equal(web.restart, 'unless-stopped'); assert.deepEqual(web.ports, ['8080:80/tcp']);
    assert.equal(web.project, 'site'); assert.equal(web.service, 'web'); assert.equal(web.usedBy, null); assert.ok(web.started > 0);
    const w = r.json.containers.find((c: any) => c.name === 'worker'); assert.equal(w.state, 'exited'); assert.equal(w.exit, 1);
    assert.equal(r.json.containers[0].usedBy, 'p_aaaaaa111111', 'conteneur d\'un workflow en cours signalé');
  });

  it('arrêter, démarrer, redémarrer, redémarrage auto, journal, supprimer: sur la machine, notés dans le journal du hub et de la machine', async () => {
    assert.equal((await call('POST', '/api/nodes/dev/containers/site-web-1/stop')).json.state, 'exited');
    assert.equal(docker().containers.find((c: any) => c.Name === '/site-web-1').State.Status, 'exited');
    assert.equal((await call('POST', '/api/nodes/dev/containers/site-web-1/start')).json.state, 'running');
    assert.equal((await call('POST', '/api/nodes/dev/containers/worker/restart')).json.state, 'running');
    const p = await call('PUT', '/api/nodes/dev/containers/worker/policy', { policy: 'always' }); assert.equal(p.status, 200); assert.equal(p.json.restart, 'always');
    assert.equal(docker().containers.find((c: any) => c.Name === '/worker').HostConfig.RestartPolicy.Name, 'always');
    mkdirSync(join(state, 'ctr'), { recursive: true });
    writeFileSync(join(state, 'ctr', `${'b2'.padEnd(64, '0')}.log`), Array.from({ length: 30 }, (_, i) => `ligne ${i + 1}`).join('\n') + '\n');
    const lg = await call('GET', '/api/nodes/dev/containers/worker/logs?n=10'); assert.equal(lg.status, 200);
    assert.deepEqual(lg.json.lines, Array.from({ length: 10 }, (_, i) => `ligne ${i + 21}`));
    const rm = await call('POST', '/api/nodes/dev/containers/worker/rm'); assert.equal(rm.status, 200); assert.equal(rm.json.state, 'removed');
    assert.ok(!docker().containers.some((c: any) => c.Name === '/worker'));
    const logs = await call('GET', '/api/logs?limit=200'); const text = JSON.stringify(logs.json);
    for (const re of [/site-web-1 arrêté depuis le hub/, /site-web-1 démarré depuis le hub/, /worker redémarré depuis le hub/, /worker, redémarrage automatique « always »/, /worker supprimé depuis le hub/]) assert.match(text, re);
    const audit = (await call('GET', '/api/nodes/dev/audit')).json.lines.join('\n');
    assert.match(audit, /docker-ctl stop site-web-1/); assert.match(audit, /docker-policy worker always/); assert.match(audit, /docker-ctl rm worker/);
    assert.ok(!/docker-ps|docker-clogs/.test(audit), 'la lecture n\'encombre pas le journal de la machine');
    reset();
  });

  it('refusé: nom de conteneur douteux, action ou redémarrage inconnus, conteneur absent, machine inconnue', async () => {
    for (const bad of ['-f', 'a%3Bb', '.hidden', '%2Fetc']) assert.equal((await call('POST', `/api/nodes/dev/containers/${bad}/rm`)).status, 400, bad);
    assert.equal((await call('POST', '/api/nodes/dev/containers/worker/kill')).status, 404);
    assert.match((await call('PUT', '/api/nodes/dev/containers/worker/policy', { policy: 'sometimes' })).json.error, /redémarrage invalide/);
    const none = await call('POST', '/api/nodes/dev/containers/nope/stop'); assert.equal(none.status, 400); assert.match(none.json.error, /introuvable/);
    assert.equal((await call('GET', '/api/nodes/ghost/containers')).status, 404);
    assert.throws(() => assertCommand('docker-ctl rm --all')); assert.throws(() => assertCommand('docker-ctl kill web')); assert.throws(() => assertCommand('docker-policy web; maybe'));
    assert.throws(() => assertCommand('docker-clogs -f')); assertCommand('docker-ctl rm site-web-1'); assertCommand('docker-clogs worker 200');
    assert.equal(docker().containers.length, 3, 'rien n\'a bougé');
  });

  it('Docker arrêté sur la machine: dit clairement, sans erreur', async () => {
    writeFileSync(join(state, 'docker.down'), '');
    try {
      const r = await call('GET', '/api/nodes/dev/containers');
      assert.equal(r.status, 200); assert.equal(r.json.available, false); assert.match(r.json.error, /docker ne répond pas/); assert.deepEqual(r.json.containers, []);
    } finally { rmSync(join(state, 'docker.down')); }
  });

  describe('interface', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
    let browser: Browser; let page: Page;
    before(async () => {
      browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
      page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
      page.on('pageerror', (e) => { throw e; });
    });
    after(async () => { await browser?.close(); });

    it('Machines → « Conteneurs »: liste, arrêter, journal, supprimer avec confirmation', async () => {
      reset();
      await page.goto(base); await openTab(page, 'nodes');
      await page.click('.card[data-node=dev] [data-act=containers]');
      await page.waitForSelector('#ctr-list .ctr[data-ctr=site-web-1]');
      assert.equal(await page.locator('#ctr-list .ctr').count(), 3);
      assert.match(await page.locator('.ctr[data-ctr="hub-p_aaaaaa111111-api-1"] .ctr-meta').innerText(), /workflow en cours/);
      await page.click('.ctr[data-ctr=site-web-1] [data-act=stop]');
      await waitFor(async () => (await page.locator('.ctr[data-ctr=site-web-1] [data-act=start]').count()) === 1, 10_000, 'site-web-1 arrêté');
      await page.click('.ctr[data-ctr=worker] [data-act=logs]');
      await page.waitForSelector('.ctr[data-ctr=worker] .ctr-logs pre', { timeout: 15_000 });
      assert.match(await page.locator('.ctr[data-ctr=worker] .ctr-logs pre').innerText(), /ligne 30/);
      await page.fill('#ctr-q', 'work');
      await waitFor(async () => (await page.locator('#ctr-list .ctr').count()) === 1, 5000, 'recherche');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'ctr-q', 'la recherche garde le focus');
      await page.click('.ctr[data-ctr=worker] [data-act=rm]');
      await page.waitForSelector('#confirm-ok');
      await page.screenshot({ path: join(process.cwd(), 'test-output', 'containers-confirm.png') }).catch(() => {});
      await page.click('#confirm-cancel');
      assert.ok(docker().containers.some((c: any) => c.Name === '/worker'), 'annulé: rien supprimé');
      await page.fill('#ctr-q', '');
      await page.screenshot({ path: join(process.cwd(), 'test-output', 'containers.png') }).catch(() => {});
    });
  });
});
