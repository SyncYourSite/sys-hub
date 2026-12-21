// Deux VM Docker dans l'interface: chaque machine d'agents choisit la sienne (page Infrastructure), et les réglages du projet
// disent qui lance ses conteneurs où (carte « Hébergement »). Machines simulées: aucun SSH.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { stringify } from 'yaml';
import { createHub } from '../src/hub.ts';
import { createServerFor } from '../src/server.ts';
import { buildSandbox } from '../src/sandbox.ts';
import { openTab, waitFor } from './helpers.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = join(process.cwd(), 'test-output');

describe('deux VM Docker: la machine de test lance ses conteneurs chez elle (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let hub: ReturnType<typeof createHub>; let browser: Browser; let page: Page; let base = ''; let close: () => Promise<void>;
  const env: Record<string, string> = { dev: '10.0.0.4', test: '10.0.0.4' }; const errors: string[] = [];
  before(async () => {
    const sb = buildSandbox(); const at = (id: string, caps: string[], host: string, user = 'agent') => ({ id, caps, max_parallel: 2, host, user, admin_user: 'admin' });
    const nodes = [at('dev', ['build'], '10.0.0.1'), at('test', ['qa'], '10.0.0.3'), at('host', ['docker'], '10.0.0.4'), at('test-docker', ['docker'], '10.0.0.3', 'agentdocker')];
    writeFileSync(join(sb.cfg.brains, 'infra', 'nodes.yml'), stringify({ nodes }));
    mkdirSync(join(sb.cfg.brains, 'projects', 'demo'), { recursive: true });
    writeFileSync(join(sb.cfg.brains, 'projects', 'demo', 'team.yml'), stringify({ dev: { servers: ['dev'] }, test: { servers: ['test'] }, hosts: [{ node: 'host', mode: 'test-host' }] }));
    mkdirSync(sb.cfg.data, { recursive: true }); writeFileSync(join(sb.cfg.data, 'known_hosts'), nodes.map(n => `${n.host} ssh-ed25519 AAAAcle`).join('\n') + '\n');
    const ok = (o: unknown = { ok: true }) => ({ code: 0, stdout: `${typeof o === 'string' ? o : JSON.stringify(o)}\n`, stderr: '' });
    hub = createHub({ ...sb.cfg, transport: 'ssh' }, { transport: { exec: async (n, cmd, stdin = '') => {
      if (cmd === 'docker-client-status') return ok({ cli: '29.1.3', compose: '2.40', configured: !!env[n.id], host: env[n.id] ?? '', reach: 'ok', server: '29.1.3' });
      if (cmd === 'docker-client-key') return ok(`ssh-ed25519 ${'A'.repeat(68)} hub-docker-${n.id}`);
      if (cmd === 'docker-client-config') { env[n.id] = JSON.parse(stdin).host; return ok(); }
      if (cmd === 'docker-stacks') return ok({ grace: 300, containers: [] });
      if (cmd === 'docker-status') return ok({ docker: '29.1.3', compose: '2.40', running: 0, fresh: true });
      if (cmd === 'docker-allow' || cmd === 'docker-revoke') return ok();
      return { code: 255, stdout: '', stderr: 'machine simulée' };
    } } });
    hub.reload();
    const server = createServerFor(hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await hub.stop(); rmSync(sb.root, { recursive: true, force: true }); };
    mkdirSync(SHOTS, { recursive: true });
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1400, height: 1000 } })).newPage();
    page.on('pageerror', e => errors.push(e.message));
  });
  after(async () => { await browser?.close(); await close?.(); });

  it('Infrastructure: la machine de test passe sur sa VM (choix, confirmation); la phrase dit qui est où', async () => {
    await page.goto(base); await openTab(page, 'infra');
    const row = page.locator('[data-docker-client=test]');
    await waitFor(async () => /accès à host · 10\.0\.0\.4/.test(await row.innerText().catch(() => '')), 15_000, 'accès actuel affiché');
    assert.equal(await page.locator('[data-docker-move]').count(), 0, 'rien à changer tant qu\'on ne choisit pas une autre VM');
    await page.selectOption('[data-docker-vm=test]', 'test-docker');
    await page.click('[data-docker-move=test]');
    assert.match(await page.locator('.modal-card, .modal').first().innerText(), /tests, navigateur de test, applications des relectures/);
    await page.screenshot({ path: join(SHOTS, 'docker-vms-1-confirmation.png') });
    await page.click('#confirm-ok');
    await waitFor(async () => /accès à test-docker · 10\.0\.0\.3/.test(await row.innerText().catch(() => '')), 15_000, 'passée sur sa VM');
    assert.equal(hub.docker.vmOf('test')!.id, 'test-docker'); assert.equal(hub.docker.vmOf('dev')!.id, 'host');
    await waitFor(async () => /host : dev · test-docker : test\./.test(await page.locator('[data-docker-choice]').innerText().catch(() => '')), 5000, 'qui est où');
    await page.locator('.dk-access').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'docker-vms-2-acces.png') });
    assert.deepEqual(errors, []);
  });

  it('Réglages du projet: qui lance ses conteneurs où; VM de test que l\'équipe ne joint pas: dit avant d\'enregistrer', async () => {
    await openTab(page, 'settings'); const card = page.locator('section[data-team=host]'); await card.waitFor();
    const row = (id: string) => card.locator('.host-row', { hasText: id }).filter({ has: page.locator(`[aria-label="Héberger sur ${id}"]`) });
    await waitFor(async () => /conteneurs de test/.test(await row('test-docker').innerText()), 10_000, 'machine de test');
    assert.match(await row('host').innerText(), /conteneurs de dev/);
    assert.equal(await card.locator('[data-host-away]').count(), 0, 'dev joint host: les relectures ont une application');
    // host pour l'hébergement seulement, tests nulle part que l'équipe joigne… puis la VM de la machine de test
    await hub.docker.grant('dev', 'test-docker'); await page.reload(); await card.waitFor();
    await waitFor(() => card.locator('[data-host-away]').count(), 10_000, 'avertissement');
    assert.match(await card.locator('[data-host-away]').innerText(), /ne lance ses conteneurs sur host : les relectures n'auront pas d'application/);
    await card.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'docker-vms-3-reglages.png') });
    await row('test-docker').getByRole('switch').click(); await row('host').getByRole('radio', { name: 'Hébergement seul' }).click();
    assert.equal(await card.locator('[data-host-away]').count(), 0);
    await card.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'docker-vms-4-corrige.png') });
    assert.deepEqual(errors, []);
  });
});
