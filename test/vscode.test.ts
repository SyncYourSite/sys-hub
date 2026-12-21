import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { writePipeline } from '../src/brains.ts';
import { pipelineToYaml } from '../src/pipefile.ts';
import { PKG_ROOT } from '../src/install.ts';
import { assertCommand } from '../src/transport.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const SHOTS = join(PKG_ROOT, 'test-output');
const J = { 'content-type': 'application/json' };
const LONG = `python3 - <<'EOF'\n${Array.from({ length: 40 }, (_, i) => `print("ligne ${i} d'un très long script qui ne doit pas écraser la console")`).join('\n')}\nEOF`;

// faux openvscode-server: mêmes options que le vrai, répond seulement avec le jeton (ou son cookie)
const FAKE = `#!/usr/bin/env node
const http = require('http'); const fs = require('fs'); const a = process.argv;
const port = Number(a[a.indexOf('--port') + 1]); const tok = fs.readFileSync(a[a.indexOf('--connection-token-file') + 1], 'utf8').trim();
const flags = a.slice(2).join(' ');
http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x'); const ok = u.searchParams.get('tkn') === tok || (q.headers.cookie || '').includes('vscode-tkn=' + tok);
  r.writeHead(ok ? 200 : 403, { 'content-type': 'text/html; charset=utf-8' });
  r.end(ok ? '<!doctype html><title>faux VS Code</title><body style="background:#1e1e1e;color:#ddd"><p id="fake">faux VS Code</p><p id="folder">' + (u.searchParams.get('folder') || '') + '</p><p id="flags">' + flags + '</p>' : 'interdit');
}).listen(port, '127.0.0.1');
`;
/** Appelle un outil du serveur MCP « hub » (stdio JSON-RPC) et rend son texte. */
const mcpCall = (env: Record<string, string>, name: string, args: object) => {
  const input = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const out = execFileSync(process.execPath, [join(PKG_ROOT, 'node', 'mcp', 'hub-server.mjs')], { input, env: { PATH: process.env.PATH ?? '', ...env } }).toString().trim().split('\n');
  return (JSON.parse(out[1]!).result.content[0].text as string);
};
const freePort = () => new Promise<number>((ok) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => ok(p)); }); });

describe('VS Code dans le navigateur (machine → relais du hub → onglet « VS Code »)', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>;
  const devHub = () => join(t.sb.root, 'nodes', 'dev', 'hub');
  const req = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: J, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };

  before(async () => {
    t = makeHub({ github: true, nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }] });
    const fake = join(t.sb.root, 'fake-vscode.cjs'); writeFileSync(fake, FAKE); chmodSync(fake, 0o755);
    process.env.HUB_VSCODE_BIN = fake; process.env.HUB_VSCODE_PORT = String(await freePort());
    mkdirSync(join(t.sb.root, 'nodes', 'dev', 'vscode-data', 'extensions', 'anthropic.claude-code-2.1.337-linux-x64'), { recursive: true });
    writePipeline(t.sb.brains, 'demo/vs.yml', pipelineToYaml({
      name: 'vs', repo: 'demo',
      steps: [{ id: 'task', type: 'input' }, { id: 'build', type: 'agent', role: 'build', node_cap: 'build', push: true, tools: ['Edit'] },
        { id: 'test', type: 'agent', role: 'qa', node_cap: 'qa', detach: true, verdict: '.hub/verdict.json', tools: ['Read'] },
        { id: 'review', type: 'gate' }, { id: 'ship', type: 'command', command: 'ship' }],
      edges: [{ id: 'e1', from: 'task', to: 'build', handoff: { task: true } }, { id: 'e2', from: 'build', to: 'test', label: 'STUB verdict ok pass' },
        { id: 'e3', from: 'test', to: 'review', when: 'pass' }, { id: 'e4', from: 'review', to: 'ship', when: 'ok' }],
    }));
    writePipeline(t.sb.brains, 'demo/refus.yml', pipelineToYaml({
      name: 'refus', repo: 'demo',
      steps: [{ id: 'task', type: 'input' }, { id: 'build', type: 'agent', role: 'build', node_cap: 'build', tools: ['Edit'] }, { id: 'review', type: 'gate' }],
      edges: [{ id: 'e1', from: 'task', to: 'build', handoff: { task: true }, label: `STUB deny Bash(${LONG.replace(/\n/g, '\\n')})` }, { id: 'e2', from: 'build', to: 'review' }],
    }));
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
  });
  after(async () => { await req('POST', '/api/vsweb/dev/stop', {}).catch(() => {}); await close?.(); await t.close(); delete process.env.HUB_VSCODE_BIN; delete process.env.HUB_VSCODE_PORT; });

  it('API: lancement, relais avec jeton (sans jeton: refusé), arrêt; la clé du hub ne fait rien d\'autre', async () => {
    assert.equal((await req('GET', '/api/vsweb/nope')).status, 404);
    let st = (await req('GET', '/api/vsweb/dev')).body;
    assert.equal(st.installed, true); assert.equal(st.running, false); assert.equal(st.url, undefined);
    st = (await req('POST', '/api/vsweb/dev/start', {})).body;
    assert.equal(st.running, true); assert.match(st.url, /^http:\/\/127\.0\.0\.1:\d+\/\?tkn=[a-f0-9]{48}$/);
    const page = await fetch(st.url); assert.equal(page.status, 200);
    const html = await page.text(); assert.match(html, /faux VS Code/);
    assert.match(html, /--host 127\.0\.0\.1/, 'n\'écoute que la machine elle-même'); assert.match(html, /--disable-workspace-trust/);
    assert.equal((await fetch(st.url.replace(/\?tkn=.*/, ''))).status, 403, 'sans jeton: refusé');
    // relancer ne crée pas un second serveur, et l'adresse reste la même
    assert.equal((await req('POST', '/api/vsweb/dev/start', {})).body.url, st.url);
    // le hub n'envoie que ces commandes-là, sans argument (pas de relais vers un autre port)
    assertCommand('vscode-pipe'); assert.throws(() => assertCommand('vscode-pipe 22'), /commande refusée/);
    await req('POST', '/api/vsweb/dev/stop', {});
    const after = (await req('GET', '/api/vsweb/dev')).body;
    assert.equal(after.running, false); assert.equal(after.url, undefined);
    await assert.rejects(() => fetch(st.url), 'relais fermé après l\'arrêt');
  });

  it('chat Claude: le serveur MCP « hub » lance seulement depuis VS Code; le script de l\'extension parle à l\'agent visé (session reprise, rôle, MCP)', () => {
    const tmp = mkdtempSync(join(t.sb.root, 'hubmcp-'));
    assert.match(mcpCall({ HUB_HOME: tmp, BRAINS_HOME: t.sb.brains }, 'workflows', {}), /demo\/vs\.yml .*task → build → test → review → ship$/m);
    assert.match(mcpCall({ HUB_HOME: tmp, BRAINS_HOME: t.sb.brains }, 'lancer_workflow', { workflow: 'demo/vs.yml', tache: 'x y z' }), /réservé au chat Claude de VS Code/);
    assert.match(mcpCall({ HUB_HOME: tmp, BRAINS_HOME: t.sb.brains, HUB_VSCODE_CHAT: '1' }, 'lancer_workflow', { workflow: 'demo/vs.yml', tache: 'x y z', sauter: ['nope'] }), /étape inconnue/);
    // le script de l'extension (claudeCode.claudeProcessWrapper), avec un faux claude qui affiche ce qu'il reçoit
    const fake = join(tmp, 'fakeclaude'); writeFileSync(fake, '#!/bin/sh\necho "cwd=$PWD"\nfor a in "$@"; do echo "arg=$a"; done\n'); chmodSync(fake, 0o755);
    const hubHome = join(tmp, 'hub'); const work = join(tmp, 'work'); const wt = join(work, '.wt', 'r_focus0001'); const rd = join(hubHome, 'runs', 'r_focus0001');
    mkdirSync(wt, { recursive: true }); mkdirSync(join(rd, 'plugin'), { recursive: true }); mkdirSync(join(hubHome, 'vscode'), { recursive: true });
    writeFileSync(join(rd, 'wt'), wt); writeFileSync(join(rd, 'role.md'), '# rôle build de ce passage\n'); writeFileSync(join(rd, 'task.json'), '{"branch":"hub/abc"}');
    writeFileSync(join(rd, 'stream.jsonl'), '{"type":"system","subtype":"init","session_id":"11111111-2222-3333-4444-555555555555"}\n'); writeFileSync(join(rd, 'mcp.json'), '{"mcpServers":{}}');
    const wrap = (focus?: object) => {
      if (focus) writeFileSync(join(hubHome, 'vscode', 'focus'), JSON.stringify(focus)); else rmSync(join(hubHome, 'vscode', 'focus'), { force: true });
      return execFileSync('bash', [join(PKG_ROOT, 'node', 'vscode-claude.sh'), fake, '--output-format', 'stream-json'], { cwd: work, env: { ...process.env, HUB_HOME: hubHome, WORK_HOME: work, BRAINS_HOME: t.sb.brains, TMPDIR: tmp } }).toString();
    };
    let out = wrap();
    assert.match(out, /^cwd=.*\/work$/m); assert.match(out, /arg=--append-system-prompt-file/);
    assert.match(out, /arg=--settings\narg=\{"hooks":\{"UserPromptSubmit":\[\{"hooks":\[\{"type":"command","command":".*vscode-prompt\.sh/, 'hook du chat ajouté'); assert.match(out, /arg=\{"mcpServers":\{"hub"/); assert.doesNotMatch(out, /--resume/);
    out = wrap({ run: 'r_focus0001', role: 'build', step: 'build', pipeline: 'vs', task: 'la tâche' });
    assert.match(out, /^cwd=.*\/\.wt\/r_focus0001$/m, 'dans le dossier de l\'agent');
    assert.match(out, /arg=--resume\narg=11111111-2222-3333-4444-555555555555\narg=--fork-session/, 'sa session reprise (copie)');
    assert.match(out, /arg=--plugin-dir\narg=.*r_focus0001\/plugin/); assert.match(out, /arg=.*r_focus0001\/mcp\.json/);
    const prompt = readFileSync(/arg=--append-system-prompt-file\narg=(.*)/.exec(out)![1]!, 'utf8');
    assert.match(prompt, /rôle build de ce passage/); assert.match(prompt, /étape « build » du workflow « vs »/); assert.match(prompt, /branche hub\/abc/);
  });

  it('hook du chat: un message lance le workflow choisi (mode « workflow »); « discuter », « ? » et « /… » passent au chat', () => {
    const tmp = mkdtempSync(join(t.sb.root, 'hook-')); mkdirSync(join(tmp, 'vscode'), { recursive: true });
    const hook = (prompt: string, focus?: object) => {
      if (focus) writeFileSync(join(tmp, 'vscode', 'focus'), JSON.stringify(focus)); else rmSync(join(tmp, 'vscode', 'focus'), { force: true });
      const out = execFileSync('bash', [join(PKG_ROOT, 'node', 'vscode-prompt.sh')], { input: JSON.stringify({ prompt }), env: { ...process.env, HUB_HOME: tmp, BRAINS_HOME: t.sb.brains } }).toString().trim();
      return out ? JSON.parse(out) : null;
    };
    const reqs = () => (existsSync(join(tmp, 'requests')) ? readdirSync(join(tmp, 'requests')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(tmp, 'requests', f), 'utf8'))) : []);
    let r = hook('ajoute une carte à la page contact', { mode: 'workflow', wf: 'demo/vs.yml' });
    assert.equal(r.decision, 'block'); assert.match(r.reason, /lancé/);
    assert.deepEqual(reqs().map((q) => [q.kind, q.pipeline, q.task]), [['launch', 'demo/vs.yml', 'ajoute une carte à la page contact']]);
    assert.equal(hook('ajoute une carte', { mode: 'chat', wf: 'demo/vs.yml' }), null, 'mode discuter: le message va au chat');
    assert.equal(hook('? pourquoi ce test échoue', { mode: 'workflow', wf: 'demo/vs.yml' }), null, '« ? »: une question au chat');
    assert.equal(hook('/compact', { mode: 'workflow', wf: 'demo/vs.yml' }), null, 'commande du chat');
    r = hook('ajoute une carte', { mode: 'workflow', wf: '../../etc/passwd.yml' });
    assert.match(r.reason, /introuvable/, 'workflow inconnu: rien lancé (pas de repli sur un autre)');
    assert.equal(reqs().length, 1, 'une seule demande déposée');
  });

  it('agent visé: API (session de la machine seulement), écrit sur la machine; les commandes restent fermées', async () => {
    assert.equal((await req('PUT', '/api/vsweb/dev/focus', { run: 'r_inconnu123' })).status, 400);
    const r = await req('PUT', '/api/vsweb/dev/focus', { role: 'build' });
    assert.equal(r.status, 200); assert.equal(r.body.run, ''); assert.equal(r.body.role, 'build');
    assert.equal(JSON.parse(readFileSync(join(devHub(), 'vscode', 'focus'), 'utf8')).role, 'build');
    assertCommand('vscode-focus'); assertCommand('vscode-requests'); assert.throws(() => assertCommand('vscode-focus r_x'), /commande refusée/);
    assert.equal((await req('PUT', '/api/vsweb/dev/skip', { pipeline: '../x', skip: [] })).status, 400);
  });

  describe('interface', { skip: CHROME ? false : 'aucun Chrome/Chromium trouvé (CHROME_PATH)' }, () => {
    let browser: Browser; let page: Page; const errors: string[] = [];
    before(async () => {
      mkdirSync(SHOTS, { recursive: true });
      browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
      page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
      page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
      page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} (${m.location().url})`); });
      await page.goto(base); await page.waitForSelector('#tabs button[data-tab=code]');
    });
    after(async () => { await browser?.close(); });

    it('onglet VS Code: installer/lancer depuis l\'interface, l\'éditeur s\'affiche (CSP ok), un clic ouvre le projet', async () => {
      await page.click('#tabs button[data-tab=code]');
      await page.waitForSelector('#vs-start:not(.hidden)');
      assert.equal(await page.locator('#vs-node').inputValue(), 'dev', 'la machine de build par défaut');
      await page.click('#vs-start');
      await page.waitForSelector('#vs-iframe', { timeout: 15_000 });
      const fr = page.frameLocator('#vs-iframe');
      await fr.locator('#fake').waitFor({ timeout: 15_000 });
      assert.ok(await page.locator('#vs-tab').isVisible(), 'lien « Ouvrir dans un onglet »');
      await page.click('#vs-folders .vs-row[data-folder$="/demo"]');
      await waitFor(async () => /\/demo$/.test((await fr.locator('#folder').textContent()) ?? ''), 10_000, 'dossier du projet ouvert dans VS Code');
      await page.screenshot({ path: join(SHOTS, 'vscode-onglet.png') });
    });

    it('en haut le workflow seul; étapes retenues par le hub; « lance le workflow » dans le chat Claude le démarre; un clic sur une étape la saute', async () => {
      await page.selectOption('#vs-wf', 'demo/vs.yml');
      await page.waitForSelector('#vs-steps .vs-chip[data-step=test] input');
      assert.equal(await page.locator('#vs-task, #vs-launch').count(), 0, 'en haut: le workflow seulement, pas de saisie');
      await page.uncheck('#vs-steps .vs-chip[data-step=test] input');
      await waitFor(() => t.hub.vscode.skipOf('demo/vs.yml').includes('test'), 5000, 'étapes retenues par le hub');
      // le hub a dit à la machine: mode « lancer le workflow », workflow choisi en haut
      const focus = () => { try { return JSON.parse(readFileSync(join(devHub(), 'vscode', 'focus'), 'utf8')); } catch { return {}; } };
      await waitFor(() => focus().wf === 'demo/vs.yml' && focus().mode === 'workflow', 10_000, 'workflow choisi transmis à la machine');
      assert.equal(await page.locator('#vs-mode-wf.on').count(), 1, 'mode par défaut: chaque message lance le workflow');
      // un message tapé dans le chat Claude: le hook le bloque (rien envoyé au modèle) et dépose la demande, le hub la relève
      const said = JSON.parse(execFileSync('bash', [join(devHub(), 'bin', 'vscode-prompt.sh')], { input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'STUB commit build fait\nSTUB sleep 9' }), env: { ...process.env, HUB_HOME: devHub(), BRAINS_HOME: t.sb.brains } }).toString());
      assert.equal(said.decision, 'block'); assert.match(said.reason, /Workflow « vs » lancé/);
      const pr = await waitFor(() => t.hub.engine.list().find((r: any) => r.pipeline === 'vs'), 15_000, 'workflow lancé par le hub') as any;
      assert.deepEqual(t.hub.engine.snapshot(pr.id)!.skip, ['test'], 'les étapes décochées en haut sont sautées');
      // lancement en cours: un clic sur « review » dans le chemin la saute
      await waitFor(async () => /^en cours/.test((await page.locator('#vs-wf-state').textContent()) ?? ''), 10_000, 'lancement affiché en haut');
      await page.click('.vs-flow .fnode[data-step=review]');
      await waitFor(() => (t.hub.engine.snapshot(pr.id)!.skip ?? []).includes('review'), 10_000, 'relecture sautée');
      await waitFor(() => t.hub.engine.snapshot(pr.id)!.state === 'done', 30_000, 'workflow terminé sans test ni relecture');
      assert.equal(t.hub.engine.snapshot(pr.id)!.steps.find((s: any) => s.id === 'test')!.state, 'skip');
      // « Lui parler dans VS Code »: le chat Claude de la machine est relié à la session de cet agent
      const talk = page.locator('#vs-agents [data-talk]').first();
      await talk.waitFor({ timeout: 10_000 });
      const runId = await talk.getAttribute('data-talk');
      await talk.click();
      await waitFor(() => focus().run === runId && focus().mode === 'chat', 10_000, 'agent visé écrit sur la machine (mode « discuter »)');
      await waitFor(async () => (await page.locator('#vs-target .vs-tg').getAttribute('data-target')) === runId, 5000, 'panneau « parle à » à jour');
      await page.screenshot({ path: join(SHOTS, 'vscode-chat-agent.png') });
    });

    it('autorisation demandée: la commande (très longue) reste repliée et les boutons visibles', async () => {
      const r = await req('POST', '/api/pipeline-runs', { pipeline: 'demo/refus.yml', task: 'tâche' });
      await waitFor(() => (t.hub.engine.snapshot(r.body.id)!.steps.find((s: any) => s.id === 'build') as any).state === 'waiting_human', 30_000, 'refus en attente');
      // comme l'utilisateur: le projet, puis le workflow (qui tourne: ses consoles s'affichent)
      await page.click('#tabs button[data-tab=canvas]'); await page.click('.pcard[data-project=demo]');
      await page.click('.wcard[data-pipeline="demo/refus.yml"]');
      await page.waitForSelector('.win[data-step=build] .apr-cmd', { timeout: 15_000 });
      const box = await page.locator('.win[data-step=build] .apr-cmd').first().boundingBox();
      assert.ok(box && box.height < 140, `commande repliée (${box?.height}px)`);
      const allow = page.locator('.win[data-step=build] .apr-btns button:has-text("Autoriser")'); const skip = page.locator('.win[data-step=build] .apr-btns button:has-text("Continuer sans")');
      assert.ok(await allow.isVisible() && await skip.isVisible(), 'boutons visibles');
      const win = await page.locator('.win[data-step=build]').boundingBox(); const btn = await skip.boundingBox();
      assert.ok(win && btn && btn.y + btn.height <= win.y + win.height + 1, 'boutons dans la fenêtre de l\'agent (pas cachés en dessous)');
      await page.locator('.win[data-step=build] .apr-more').click();
      assert.ok(((await page.locator('.win[data-step=build] .apr-cmd').boundingBox())?.height ?? 0) > (box?.height ?? 0), 'dépliée sur demande');
      const win2 = await page.locator('.win[data-step=build]').boundingBox(); const btn2 = await skip.boundingBox();
      assert.ok(win2 && btn2 && btn2.y + btn2.height <= win2.y + win2.height + 1, 'dépliée: les boutons restent dans la fenêtre');
      await page.screenshot({ path: join(SHOTS, 'autorisation.png') });
      await skip.click();
      await waitFor(() => (t.hub.engine.snapshot(r.body.id)!.steps.find((s: any) => s.id === 'review') as any).state === 'waiting_gate', 15_000, 'la relecture s\'ouvre après « Continuer sans »');
      assert.deepEqual(errors, [], errors.join('\n'));
    });
  });
});
