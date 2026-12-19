// Accès administrateur donné dans la page (hub sans ssh-agent, par exemple dans un conteneur sur un serveur): mot de passe
// ou clé privée, gardés en mémoire seulement. Faux ssh et faux sudo: aucune vraie connexion, aucun vrai sudo.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHub } from '../src/hub.ts';
import { createServerFor } from '../src/server.ts';
import { buildSandbox } from '../src/sandbox.ts';
import { SshAdmin, SetupEngine, adminCredOf, type Admin, type AdminCred, type HostKeys } from '../src/setup.ts';
import type { ExecResult } from '../src/transport.ts';
import type { NodeConf } from '../src/types.ts';
import { chromium, type Browser, type Page } from 'playwright-core';
import { openTab, waitFor } from './helpers.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
const ko = (stderr: string, code = 1): ExecResult => ({ code, stdout: '', stderr });
// fausse clé (92 octets, inutilisable); l'en-tête est assemblé pour ne pas ressembler à une vraie clé commitée
const PK = ['PRIVATE', 'KEY'].join(' ');
const KEY = `-----BEGIN OPENSSH ${PK}-----` + '\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\nQyNTUxOQAAACBkZXZ0ZXN0a2V5ZGV2dGVzdGtleWRldnRlc3RrZXk=\n-----END OPENSSH ' + PK + '-----';
const NODE = { id: 'm', host: 'h.example.test', admin_user: 'alice', caps: ['build'] } as unknown as NodeConf;

describe('Accès administrateur donné dans la page', () => {
  it('adminCredOf: méthode, compte, une seule ligne par secret, clé privée complète', () => {
    assert.deepEqual(adminCredOf({ method: 'password', user: 'root', password: 'p w"\'$x' }), { method: 'password', user: 'root', password: 'p w"\'$x' });
    const k = adminCredOf({ method: 'key', key: KEY.replace(/\n/g, '\r\n') + '\r\n', passphrase: 'pp', sudo: 'sp' });
    assert.equal(k.key, KEY + '\n'); assert.equal(k.passphrase, 'pp'); assert.equal(k.sudo, 'sp');
    for (const [bad, re] of [
      [{}, /méthode/], [{ method: 'agent' }, /méthode/], [{ method: 'password' }, /mot de passe manquant/],
      [{ method: 'password', password: 'a\nb' }, /mot de passe invalide/], [{ method: 'password', password: 'x', sudo: 'a\rb' }, /sudo invalide/],
      [{ method: 'password', password: 'x', user: '-oProxyCommand=x' }, /compte/], [{ method: 'password', password: 'x', user: 'a b' }, /compte/],
      [{ method: 'key', key: 'ssh-ed25519 AAAA…' }, /clé privée invalide/], [{ method: 'key', key: `-----BEGIN OPENSSH ${PK}-----` + '\nx' }, /clé privée invalide/],
      [{ method: 'password', password: 'x'.repeat(2000) }, /invalide/],
    ] as [Record<string, unknown>, RegExp][]) assert.throws(() => adminCredOf(bad), re, JSON.stringify(bad));
  });

  it('SshAdmin.args: mot de passe sans clé ni agent; clé seule par fichier; toujours empreinte stricte et aucun transfert', () => {
    const a = new SshAdmin('/tmp/known');
    const pw = a.args(NODE, 'id', 'agent', '', { method: 'password', user: 'root', password: 'secret-1' });
    const j = pw.join(' ');
    for (const must of ['BatchMode=no', 'IdentityAgent=none', 'PubkeyAuthentication=no', 'NumberOfPasswordPrompts=1', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes']) assert.match(j, new RegExp(must));
    assert.equal(pw[pw.indexOf('--') - 1], 'root@h.example.test', 'le compte donné dans la page passe avant admin_user');
    assert.ok(!j.includes('secret-1'), 'jamais le mot de passe dans la ligne de commande');
    assert.match(pw[pw.length - 1]!, /IFS= read -r SYSHUB_PW/, 'mot de passe sudo lu sur stdin');
    const key = a.args(NODE, 'id', 'agent', '', { method: 'key', key: KEY + '\n' }, '/tmp/x/key');
    assert.equal(key[key.indexOf('-i') + 1], '/tmp/x/key'); assert.match(key.join(' '), /IdentitiesOnly=yes/); assert.match(key.join(' '), /BatchMode=yes/);
    assert.equal(key[key.indexOf('--') - 1], 'alice@h.example.test');
    assert.ok(!/SYSHUB_PW/.test(key[key.length - 1]!), 'clé sans mot de passe sudo: stdin intact');
    assert.throws(() => a.args(NODE, 'id', 'agent', '', { method: 'key', key: KEY }), /fichier temporaire/);
    const plain = a.args(NODE, 'id', 'agent').join(' ');
    assert.match(plain, /BatchMode=yes/); assert.ok(!/IdentityAgent=none/.test(plain), 'sans accès donné: ton ssh-agent, comme avant');
  });

  describe('SshAdmin.run avec un faux ssh et un faux sudo', () => {
    let dir: string; let oldPath: string | undefined;
    before(() => {
      dir = mkdtempSync(join(tmpdir(), 'adm-')); mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'home'));
      // faux ssh: note ses arguments, la clé (droits), ce que donne SSH_ASKPASS, puis lance la commande « distante » ici
      writeFileSync(join(dir, 'bin', 'ssh'), `#!/bin/bash
printf '%s\\n' "$@" > "${dir}/argv"
k=''; prev=''; for x in "$@"; do [ "$prev" = -i ] && k="$x"; prev="$x"; done
if [ -n "$k" ]; then stat -f '%Lp' "$k" 2>/dev/null > "${dir}/keymode" || stat -c '%a' "$k" > "${dir}/keymode"; cp "$k" "${dir}/keycopy"; echo "$k" > "${dir}/keypath"; fi
if [ -n "\${SSH_ASKPASS:-}" ]; then "$SSH_ASKPASS" > "${dir}/askpass"; else : > "${dir}/askpass"; fi
last="\${@: -1}"
HOME="${dir}/home" exec sh -c "$last"
`);
      // faux sudo: -A demande le mot de passe à SUDO_ASKPASS; sans -A (sudo -n), refuse comme un vrai sudo à mot de passe
      writeFileSync(join(dir, 'bin', 'sudo'), `#!/bin/bash
a=0; while [ $# -gt 0 ]; do case "$1" in -A) a=1; shift ;; -n) shift ;; -u) shift 2 ;; --) shift; break ;; -*) shift ;; *) break ;; esac; done
[ $a = 1 ] || { echo 'sudo: a password is required' >&2; exit 1; }
[ "$("$SUDO_ASKPASS")" = 'sudo-pass' ] || { echo 'sudo: incorrect password' >&2; exit 1; }
exec "$@"
`);
      chmodSync(join(dir, 'bin', 'ssh'), 0o755); chmodSync(join(dir, 'bin', 'sudo'), 0o755);
      oldPath = process.env.PATH; process.env.PATH = `${join(dir, 'bin')}:${oldPath}`;
    });
    after(() => { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });
    const script = `if sudo -n true; then echo sudo=yes; else echo sudo=no; fi; IFS= read -r x || true; echo "got=$x"`;

    it('mot de passe: donné à ssh par SSH_ASKPASS (jamais en argument), sudo par son propre askpass, stdin intact', async () => {
      const r = await new SshAdmin(join(dir, 'known')).run(NODE, script, { agent: 'agent', stdin: 'payload\n', cred: { method: 'password', user: 'root', password: 'login-pass', sudo: 'sudo-pass' } });
      assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /sudo=yes/); assert.match(r.stdout, /got=payload/);
      assert.equal(readFileSync(join(dir, 'askpass'), 'utf8'), 'login-pass\n');
      const argv = readFileSync(join(dir, 'argv'), 'utf8'); assert.ok(!argv.includes('login-pass') && !argv.includes('sudo-pass'), 'aucun secret dans les arguments');
      assert.deepEqual(readdirSync(join(dir, 'home')), [], 'le petit programme sudo est effacé à la fin');
    });
    it('mot de passe sudo faux: sudo refuse (sudo=no), rien n\'est lancé avec les droits', async () => {
      const r = await new SshAdmin(join(dir, 'known')).run(NODE, script, { agent: 'agent', stdin: 'payload\n', cred: { method: 'password', password: 'login-pass', sudo: 'wrong' } });
      assert.match(r.stdout, /sudo=no/); assert.match(r.stdout, /got=payload/);
    });
    it('clé privée: fichier 0600 le temps de ssh, effacé après (même dossier jamais réutilisé), phrase de passe par SSH_ASKPASS', async () => {
      const r = await new SshAdmin(join(dir, 'known')).run(NODE, 'echo ok', { agent: 'agent', cred: { method: 'key', key: KEY + '\n', passphrase: 'pp-1' } });
      assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /ok/);
      assert.equal(readFileSync(join(dir, 'keymode'), 'utf8').trim(), '600');
      assert.equal(readFileSync(join(dir, 'keycopy'), 'utf8'), KEY + '\n');
      const kp = readFileSync(join(dir, 'keypath'), 'utf8').trim(); assert.ok(!existsSync(kp), 'clé effacée'); assert.ok(!existsSync(join(kp, '..')), 'dossier effacé');
      assert.equal(readFileSync(join(dir, 'askpass'), 'utf8'), 'pp-1\n');
    });
    it('sans accès donné: ni SSH_ASKPASS ni fichier de clé (ton ssh-agent, comme avant)', async () => {
      rmSync(join(dir, 'keypath'), { force: true });
      const r = await new SshAdmin(join(dir, 'known')).run(NODE, 'echo plain', { agent: 'agent' });
      assert.match(r.stdout, /plain/); assert.equal(readFileSync(join(dir, 'askpass'), 'utf8'), ''); assert.ok(!existsSync(join(dir, 'keypath')));
    });
  });

  describe('Moteur et API: en mémoire seulement, jamais renvoyé, oublié', () => {
    class Recorder implements Admin {
      creds: (AdminCred | undefined)[] = []; deny = false;
      async run(_n: NodeConf, script: string, o: { stdin?: Buffer | string; timeoutMs?: number; agent: string; cred?: AdminCred }) {
        this.creds.push(o.cred);
        if (/sudo -n true/.test(script)) return this.deny ? ko('Permission denied (password).', 255) : ok('who=root\nos=Linux\nsudo=yes\nagent=missing\n');
        return ko('arrêt du test ici', 9);
      }
    }
    // une machine qui présente trois types de clé, RSA d'abord (comme ssh-keyscan peut le faire)
    const MULTI = [
      { fp: 'SHA256:' + 'R'.repeat(43), type: 'RSA', line: 'h2.example.test ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ' },
      { fp: 'SHA256:' + 'E'.repeat(43), type: 'ECDSA', line: 'h2.example.test ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY' },
      { fp: 'SHA256:' + 'D'.repeat(43), type: 'ED25519', line: 'h2.example.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK0gZmFrZSBrZXkgZm9yIHRlc3Rz' }];
    let admin: Recorder; let base: string; let close: () => Promise<void>; let hub: ReturnType<typeof createHub>; let sbRoot: string;
    before(async () => {
      const sb = buildSandbox(); sbRoot = sb.root; admin = new Recorder();
      const hostKeys: HostKeys = { scan: async (n) => n.id === 'srv2' ? MULTI : [{ fp: 'SHA256:' + 'A'.repeat(43), type: 'ED25519', line: 'h.example.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ9G8dZkP3m6Zq1uR4b0hJm2n5wX7yT8aV3cL6eB1fQs' }] };
      hub = createHub({ ...sb.cfg, transport: 'ssh' }, { transport: { exec: async () => ko('down', 255) }, admin, hostKeys }); hub.reload();
      const server = createServerFor(hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await hub.stop(); rmSync(sbRoot, { recursive: true, force: true }); };
      hub.setup.addNode({ id: 'srv', host: 'h.example.test', admin_user: 'alice', caps: ['build'] } as never);
    });
    after(async () => { await close(); });
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
      const text = await r.text(); return { status: r.status, text, json: JSON.parse(text) as any };
    };

    it('« Lancer » avec un mot de passe: passé à chaque commande admin, visible seulement comme « mot de passe en mémoire »', async () => {
      const bad = await call('POST', '/api/setup/srv/run', { wait: true, confirmFingerprint: 'SHA256:' + 'A'.repeat(43), admin: { method: 'password', password: 'a\nb' } });
      assert.equal(bad.status, 400); assert.equal(admin.creds.length, 0, 'accès invalide: rien n\'est lancé ni gardé');
      const r = await call('POST', '/api/setup/srv/run', { wait: true, confirmFingerprint: 'SHA256:' + 'A'.repeat(43), admin: { method: 'password', user: 'root', password: 'TopSecret-42' } });
      assert.equal(r.status, 200);
      assert.equal(r.json.steps.find((s: any) => s.id === 'reach').state, 'ok'); assert.match(r.json.steps.find((s: any) => s.id === 'reach').detail, /root@h\.example\.test/);
      assert.ok(admin.creds.length >= 2 && admin.creds.every((c) => c?.password === 'TopSecret-42'));
      assert.deepEqual({ ...r.json.admin, until: 0 }, { method: 'password', user: 'root', sudo: false, until: 0 });
      const snap = await call('GET', '/api/setup/srv'); assert.ok(!snap.text.includes('TopSecret-42'), 'le secret ne revient jamais à la page');
      const all = await call('GET', '/api/setup'); assert.ok(!all.text.includes('TopSecret-42'));
      const logs = await call('GET', '/api/logs?limit=500'); assert.ok(!logs.text.includes('TopSecret-42'), 'ni dans le journal');
      const db = hub.db.all<{ data: string; detail: string; output: string }>('SELECT data, detail, output FROM setup_steps'); assert.ok(!JSON.stringify(db).includes('TopSecret-42'), 'ni en base');
    });
    it('« Réessayer » sans le redonner: le même accès sert encore; « Oublier » l\'efface; un échec d\'accès le dit', async () => {
      admin.creds = [];
      await call('POST', '/api/setup/srv/reset', { from: 'reach' });
      await call('POST', '/api/setup/srv/run', { wait: true });
      assert.equal(admin.creds[0]?.password, 'TopSecret-42');
      const f = await call('DELETE', '/api/setup/srv/admin'); assert.equal(f.status, 200); assert.equal(f.json.admin, null);
      admin.creds = []; admin.deny = true;
      await call('POST', '/api/setup/srv/reset', { from: 'reach' });
      const r = await call('POST', '/api/setup/srv/run', { wait: true });
      assert.equal(admin.creds[0], undefined, 'oublié: plus envoyé');
      const reach = r.json.steps.find((s: any) => s.id === 'reach'); assert.equal(reach.state, 'failed'); assert.equal(reach.data.needs, 'admin');
      assert.match(reach.detail, /ssh-agent/); assert.match(reach.data.instructions, /Accès administrateur/);
      admin.deny = false;
    });
    describe('interface', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
      let browser: Browser; let page: Page;
      before(async () => {
        browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
        page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
        page.on('pageerror', (e) => { throw e; });
      });
      after(async () => { await browser?.close(); });
      it('« Accès administrateur »: mot de passe proposé après un refus, envoyé une fois, affiché « en mémoire », champs vidés, « Oublier »', async () => {
        admin.creds = []; admin.deny = true; hub.setup.setAdmin('srv', null);
        await call('POST', '/api/setup/srv/reset', { from: 'reach' }); await call('POST', '/api/setup/srv/run', { wait: true });
        await page.goto(base); await openTab(page, 'nodes');
        await page.click('.card[data-node=srv] [data-act=setup]');
        await page.waitForSelector('#su-admin.attention');
        assert.equal(await page.getAttribute('[data-adm=password]', 'aria-checked'), 'true', 'après un refus: mot de passe proposé');
        await page.fill('#su-adm-user', 'root'); await page.fill('#su-adm-password', 'Ui-Secret-7');
        await page.screenshot({ path: join(process.cwd(), 'test-output', 'setup-admin.png') }).catch(() => {});
        admin.deny = false;
        await page.click('#setup-run');
        await page.waitForSelector('#su-adm-kept', { timeout: 15_000 });
        assert.equal(admin.creds.find(Boolean)?.password, 'Ui-Secret-7');
        // la mise à jour en direct (« en mémoire ») peut arriver juste avant la réponse qui vide le champ: on attend celle-ci
        await waitFor(async () => (await page.inputValue('#su-adm-password').catch(() => 'x')) === '', 10_000, 'le mot de passe n\'est plus dans la page');
        assert.match(await page.locator('#su-adm-kept').innerText(), /Mot de passe en mémoire/);
        await page.screenshot({ path: join(process.cwd(), 'test-output', 'setup-admin-kept.png') }).catch(() => {});
        await page.click('#su-adm-forget');
        await waitFor(async () => (await page.locator('#su-adm-kept').count()) === 0, 10_000, 'oublié');
        assert.equal(hub.setup.adminInfo('srv'), null);
        await page.click('[data-adm=key]'); await page.waitForSelector('#su-adm-key');
        await page.click('#setup-run'); await page.waitForSelector('#toast, .toast');
        assert.match(await page.locator('#toast, .toast').first().innerText(), /Clé privée manquante/);
      });
    });
    describe('empreinte à confirmer', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
      let browser: Browser; let page: Page;
      before(async () => {
        browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
        page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
        page.on('pageerror', (e) => { throw e; });
      });
      after(async () => { await browser?.close(); });
      it('« À faire maintenant » en haut, ED25519 (celle de la commande) en premier, pas de « Réessayer »; « Elle correspond » fait avancer', async () => {
        admin.deny = false;
        hub.setup.addNode({ id: 'srv2', host: 'h2.example.test', admin_user: 'alice', caps: ['build'] } as never);
        await call('POST', '/api/setup/srv2/run', { wait: true });
        await page.goto(base); await openTab(page, 'nodes');
        await page.click('.card[data-node=srv2] [data-act=setup]');
        await page.waitForSelector('#setup-next');
        assert.match(await page.locator('#setup-next').innerText(), /À faire maintenant/);
        const hk = page.locator('[data-step-id=hostkey]');
        assert.match(await hk.locator('.fp-row').first().innerText(), /^ED25519 SHA256:D{43}/);
        assert.equal(await hk.locator('.fp-row.fp-main').count(), 1);
        assert.equal(await hk.locator('.fp-row').nth(1).locator('button.ghost').count(), 1, 'les autres types: bouton secondaire');
        assert.equal(await hk.locator('button', { hasText: 'Réessayer' }).count(), 0, 'Réessayer ne confirmait rien: retiré');
        await page.click('#setup-next button');
        await page.screenshot({ path: join(process.cwd(), 'test-output', 'setup-fingerprint.png') }).catch(() => {});
        await hk.locator('.fp-main button').click(); await page.click('#confirm-ok');
        await waitFor(async () => /\bok\b/.test((await page.locator('[data-step-id=hostkey]').getAttribute('class')) ?? ''), 15_000, 'empreinte confirmée');
        assert.equal(await page.locator('#setup-next').count(), 0);
        assert.ok(readFileSync(join(hub.cfg.data, 'known_hosts'), 'utf8').includes('h2.example.test ssh-ed25519'), 'la clé ED25519 est épinglée');
      });
    });
    it('oublié tout seul après 30 min sans servir', async () => {
      const ttl = SetupEngine.ADMIN_TTL_MS;
      try {
        SetupEngine.ADMIN_TTL_MS = 30;
        hub.setup.setAdmin('srv', { method: 'password', password: 'x' }); assert.ok(hub.setup.adminInfo('srv'));
        await new Promise(r => setTimeout(r, 60)); assert.equal(hub.setup.adminInfo('srv'), null);
      } finally { SetupEngine.ADMIN_TTL_MS = ttl; }
    });
  });
});
