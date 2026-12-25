import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createServerFor } from '../src/server.ts';
import { PKG_ROOT, scriptsVersion } from '../src/install.ts';
import { makeHub, openTab, waitFor, type TestHub } from './helpers.ts';

// Serveurs: où en sont les scripts du hub sur chaque machine, et une installation rejouée sans mot de passe.
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = process.env.SHOTS_DIR || join(PKG_ROOT, 'test-output');

describe('scripts des machines dans l\'interface (Playwright + Chrome)', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
  let t: TestHub; let browser: Browser; let page: Page; let close: () => Promise<void>; const errors: string[] = [];
  const home = (id: string) => t.hub.nodes().find(n => n.id === id)!.local!.hub_home;
  const card = (id: string) => page.locator(`.card[data-node=${id}]`); const state = (id: string) => card(id).locator('[data-scripts]').getAttribute('data-scripts');
  before(async () => {
    mkdirSync(SHOTS, { recursive: true });
    t = makeHub({ nodes: [{ id: 'm1', caps: ['build'] }, { id: 'm2', caps: ['build'] }] }); for (const id of ['m1', 'm2']) await t.hub.runs.health(id);
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); };
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await (await browser.newContext({ viewport: { width: 1400, height: 900 }, colorScheme: 'dark' })).newPage(); page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); await openTab(page, 'nodes'); await card('m1').waitFor();
  });
  after(async () => { await browser?.close(); await close(); });

  it('à jour: dit, sans bouton; en retard: un clic, aucun mot de passe', async () => {
    assert.equal(await state('m1'), 'ok'); assert.equal(await card('m1').locator('[data-act=scripts]').count(), 0);
    // une machine en retard que le hub n'a pas encore mise à jour (la santé dit une autre version)
    writeFileSync(join(home('m1'), 'VERSION'), 'aaaaaaaaaaaa\n');
    t.hub.db.run(`UPDATE nodes SET last_health=json_set(last_health,'$.scripts','aaaaaaaaaaaa') WHERE id='m1'`); t.hub.runs.emit('node:state', 'm1');
    await waitFor(async () => (await state('m1')) === 'late', 10_000, 'en retard'); await page.screenshot({ path: join(SHOTS, 'scripts-1-retard.png') });
    await card('m1').locator('[data-act=scripts]').click(); await waitFor(async () => (await state('m1')) === 'ok', 15_000, 'à jour');
    assert.equal(readFileSync(join(home('m1'), 'VERSION'), 'utf8').trim(), scriptsVersion()); assert.equal(await page.locator('#su-adm-password').count(), 0); assert.deepEqual(errors, []);
  });
  it('installation rejouée: « Aucun mot de passe nécessaire », et elle va au bout; un accès administrateur reste possible', async () => {
    t.hub.setup.reset('m2', 'scripts'); await page.evaluate(() => (window as unknown as { __hub: { hooks: { openDrawer(d: object): void } } }).__hub.hooks.openDrawer({ type: 'setup', node: 'm2' }));
    await page.locator('#su-admin').waitFor(); assert.match(await page.locator('#su-admin').innerText(), /Aucun mot de passe nécessaire/); await page.screenshot({ path: join(SHOTS, 'scripts-2-installation.png') });
    await page.click('#su-adm-open'); await page.locator('#su-adm-password').waitFor(); await page.click('[data-adm=agent]'); assert.equal(await page.locator('#su-adm-password').count(), 0);
    await page.click('#setup-run'); await waitFor(() => !t.hub.setup.isRunning('m2') && t.hub.setup.snapshot('m2')!.steps.find(s => s.id === 'scripts')!.state === 'ok', 20_000, 'scripts installés');
    assert.match(t.hub.setup.snapshot('m2')!.steps.find(s => s.id === 'scripts')!.detail, /avec la clé du hub, sans mot de passe/); assert.deepEqual(errors, []);
  });
  it('scripts d\'avant cette fonction: la carte ouvre l\'assistant, avec le mot de passe une dernière fois', async () => {
    await page.keyboard.press('Escape'); t.hub.db.run(`UPDATE nodes SET last_health=json_remove(last_health,'$.scripts','$.self_update') WHERE id='m1'`); t.hub.runs.emit('node:state', 'm1');
    await waitFor(async () => (await state('m1')) === 'old', 10_000, 'anciens'); assert.match(await card('m1').innerText(), /Une dernière fois avec un accès administrateur/); await page.screenshot({ path: join(SHOTS, 'scripts-3-anciens.png') });
    await card('m1').locator('[data-act=scripts]').click(); await page.locator('#su-adm-password').waitFor(); assert.equal(await page.locator('[data-step-id=scripts].pending').count(), 1); assert.deepEqual(errors, []);
  });
});
