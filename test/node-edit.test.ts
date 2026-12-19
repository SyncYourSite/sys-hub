// Modifier ou retirer une machine depuis la page Serveurs. Faux accès admin et fausses empreintes: aucune vraie
// connexion. Une nouvelle adresse fait refaire l'empreinte et l'installation; retirer efface du hub la clé restreinte,
// l'empreinte et l'état d'installation, jamais rien sur la machine, et ne se fait pas sous une session en cours.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { createHub } from '../src/hub.ts';
import { createServerFor } from '../src/server.ts';
import { buildSandbox } from '../src/sandbox.ts';
import type { Admin, HostKeys } from '../src/setup.ts';
import type { ExecResult } from '../src/transport.ts';
import { chromium, type Browser, type Page } from 'playwright-core';
import { openTab, waitFor } from './helpers.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const ko = (stderr: string, code = 1): ExecResult => ({ code, stdout: '', stderr });
const FP = 'SHA256:' + 'K'.repeat(43);

describe('Modifier ou retirer une machine', () => {
  let base = ''; let close: () => Promise<void>; let hub: ReturnType<typeof createHub>; let brains = ''; let data = '';
  const admin: Admin = { run: async (_n, script) => /sudo -n true/.test(script) ? { code: 0, stdout: 'who=root\nos=Linux\nsudo=yes\nagent=missing\n', stderr: '' } : ko('arrêt du test ici', 9) };
  const hostKeys: HostKeys = { scan: async (n) => [{ fp: FP, type: 'ED25519', line: `${(n.ssh_port ?? 22) === 22 ? n.host : `[${n.host}]:${n.ssh_port}`} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK0gZmFrZSBrZXkgZm9yIHRlc3Rz` }] };
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    const text = await r.text(); return { status: r.status, json: JSON.parse(text) as any };
  };
  const yml = () => readFileSync(join(brains, 'infra', 'nodes.yml'), 'utf8');
  const known = () => existsSync(join(data, 'known_hosts')) ? readFileSync(join(data, 'known_hosts'), 'utf8') : '';
  const step = async (id: string, s: string) => (await call('GET', `/api/setup/${id}`)).json.steps.find((x: any) => x.id === s);

  before(async () => {
    const sb = buildSandbox(); brains = sb.cfg.brains; data = sb.cfg.data;
    hub = createHub({ ...sb.cfg, transport: 'ssh' }, { transport: { exec: async () => ko('down', 255) }, admin, hostKeys }); hub.reload();
    const server = createServerFor(hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await hub.stop(); rmSync(sb.root, { recursive: true, force: true }); };
    for (const [id, host] of [['m1', 'a.example.test'], ['m2', 'b.example.test']]) {
      assert.equal((await call('POST', '/api/setup/nodes', { id, host, admin_user: 'alice', caps: ['build'] })).status, 201);
      await call('POST', `/api/setup/${id}/run`, { wait: true, confirmFingerprint: FP });
    }
    // un commentaire dans nodes.yml: il doit survivre aux modifications
    writeFileSync(join(brains, 'infra', 'nodes.yml'), `# mes machines (commentaire gardé)\n${yml()}`);
    // un projet dont l'équipe DEV et l'hébergement utilisent m1
    mkdirSync(join(brains, 'projects', 'site'), { recursive: true });
    writeFileSync(join(brains, 'projects', 'site', 'team.yml'), 'dev: { servers: [m1] }\nhosts: [{ node: m1, mode: test-host }]\n');
  });
  after(async () => { await close?.(); });

  it('capacités et sessions: appliquées tout de suite, rien à refaire, commentaires de nodes.yml gardés', async () => {
    assert.equal((await step('m1', 'hostkey')).state, 'ok');
    const r = await call('PATCH', '/api/setup/m1', { caps: ['build', 'qa'], max_parallel: 4 });
    assert.equal(r.status, 200); assert.equal(r.json.reset, null); assert.deepEqual(r.json.node.caps, ['build', 'qa']); assert.equal(r.json.node.max_parallel, 4);
    assert.match(yml(), /^# mes machines \(commentaire gardé\)/); assert.equal((await step('m1', 'hostkey')).state, 'ok');
    assert.match(JSON.stringify((await call('GET', '/api/logs?limit=200')).json), /machine m1 modifiée \(caps, max_parallel\)/, 'seuls les champs changés');
    assert.equal((await call('PATCH', '/api/setup/m1', { ssh_port: 0 })).status, 400);
    assert.match((await call('PATCH', '/api/setup/m1', { caps: [] })).json.error ?? '', /caps|capacité/, 'au moins une capacité');
  });

  it('nouvel utilisateur des agents: installation reprise à sa création', async () => {
    const r = await call('PATCH', '/api/setup/m1', { user: 'robot' });
    assert.equal(r.json.reset, 'user'); assert.equal((await step('m1', 'hostkey')).state, 'ok'); assert.equal((await step('m1', 'user')).state, 'pending');
    assert.match(yml(), /user: robot/);
  });

  it('nouvelle adresse: empreinte et installation à refaire, ancienne empreinte oubliée, machine en pause', async () => {
    assert.match(known(), /^a\.example\.test ssh-ed25519/m);
    const r = await call('PATCH', '/api/setup/m1', { host: 'c.example.test', ssh_port: 2222 });
    assert.equal(r.status, 200); assert.equal(r.json.reset, 'hostkey');
    assert.equal((await step('m1', 'hostkey')).state, 'pending'); assert.equal((await step('m1', 'reach')).state, 'pending');
    assert.ok(!/^a\.example\.test /m.test(known()), 'ancienne empreinte oubliée'); assert.match(known(), /^b\.example\.test /m, 'celle des autres machines reste');
    assert.match(yml(), /host: c\.example\.test/); assert.match(yml(), /ssh_port: 2222/);
    const st = (await call('GET', '/api/state')).json; assert.equal(st.nodes.find((n: any) => n.id === 'm1').paused, 1);
  });

  it('une session tourne: ni nouvelle adresse ni retrait (409); les capacités restent modifiables', async () => {
    hub.db.run(`INSERT INTO runs(id,node_id,state,created_at) VALUES('r_busy','m2','running',?)`, Date.now());
    try {
      assert.equal((await call('PATCH', '/api/setup/m2', { host: 'z.example.test' })).status, 409);
      const d = await call('DELETE', '/api/setup/m2', { confirm: 'm2' }); assert.equal(d.status, 409); assert.match(d.json.error, /session\(s\) tournent/);
      assert.equal((await call('PATCH', '/api/setup/m2', { max_parallel: 3 })).status, 200);
    } finally { hub.db.run(`UPDATE runs SET state='done' WHERE id='r_busy'`); }
  });

  it('retirer: nom à taper, projets qui l\'utilisent signalés, clé, empreinte et état effacés, rien sur la machine', async () => {
    // réglages effectifs: DEV et hébergement écrits dans team.yml, TEST et SÉCURITÉ par défaut (m1 a la capacité qa)
    const uses = await call('GET', '/api/setup/m1/uses'); assert.equal(uses.json.length, 1); assert.equal(uses.json[0].project, 'site');
    for (const w of ['équipe DEV', 'Test & hébergement']) assert.ok(uses.json[0].where.includes(w), w);
    assert.equal((await call('DELETE', '/api/setup/m1', { confirm: 'm2' })).status, 400, 'mauvais nom: refusé');
    const key = join(data, 'keys', 'm1'); mkdirSync(join(data, 'keys'), { recursive: true }); writeFileSync(key, 'x'); writeFileSync(`${key}.pub`, 'x');
    const r = await call('DELETE', '/api/setup/m1', { confirm: 'm1' });
    assert.equal(r.status, 200); assert.match(r.json.cleanup, /sudo userdel -r robot/); assert.equal(r.json.uses.length, 1);
    assert.ok(!/id: m1/.test(yml())); assert.match(yml(), /id: m2/); assert.match(yml(), /^# mes machines/);
    assert.ok(!existsSync(key) && !existsSync(`${key}.pub`));
    assert.equal(hub.db.get<{ n: number }>(`SELECT COUNT(*) n FROM setup_steps WHERE node_id='m1'`)!.n, 0);
    assert.equal((await call('GET', '/api/setup/m1')).status, 404);
    assert.match(JSON.stringify((await call('GET', '/api/logs?limit=200')).json), /machine m1 retirée du hub/);
  });

  describe('interface', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
    let browser: Browser; let page: Page;
    before(async () => {
      browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
      page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
      page.on('pageerror', (e) => { throw e; });
    });
    after(async () => { await browser?.close(); });

    it('Serveurs → « Modifier » puis « Retirer… » (nom à taper, commandes de nettoyage)', async () => {
      await page.goto(base); await openTab(page, 'nodes');
      await page.click('.card[data-node=m2] [data-act=edit-node]');
      await page.waitForSelector('#ne-host');
      assert.equal(await page.inputValue('#ne-host'), 'b.example.test');
      await page.fill('#ne-host', 'd.example.test');
      assert.match(await page.locator('#ne-warn').innerText(), /Nouvelle adresse/);
      await page.screenshot({ path: join(process.cwd(), 'test-output', 'node-edit.png') }).catch(() => {});
      await page.fill('#ne-host', 'b.example.test');
      assert.equal((await page.locator('#ne-warn').innerText()).trim(), '');
      await page.fill('#ne-caps', 'build, qa, ios');
      await page.click('#ne-save');
      await waitFor(async () => /ios/.test(await page.locator('.card[data-node=m2]').innerText().catch(() => '')), 10_000, 'capacités affichées');
      await page.click('.card[data-node=m2] [data-act=delete-node]');
      await page.waitForSelector('#nd-confirm');
      assert.ok(await page.isDisabled('#nd-go'));
      await page.fill('#nd-confirm', 'm2'); assert.ok(!(await page.isDisabled('#nd-go')));
      await page.screenshot({ path: join(process.cwd(), 'test-output', 'node-delete.png') }).catch(() => {});
      await page.click('#nd-go');
      await page.waitForSelector('.pdel-ok');
      assert.match(await page.locator('.modal-card').innerText(), /sudo userdel -r agent/);
      await page.click('#nd-cancel');
      await waitFor(async () => (await page.locator('.card[data-node=m2]').count()) === 0, 10_000, 'carte retirée');
    });
  });
});
