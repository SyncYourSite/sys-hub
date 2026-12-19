import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, statSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { validateMcp, payloadFor, hashOf, loadMcp } from '../src/mcp.ts';
import { parsePipelineText } from '../src/pipeline.ts';
import { createServerFor } from '../src/server.ts';
import { PKG_ROOT } from '../src/install.ts';
import { makeHub, settle, waitFor, agentTask, stubCalls, sleep, type TestHub } from './helpers.ts';

const BRAINS_SERVER = join(PKG_ROOT, 'node', 'mcp', 'brains-server.mjs');
const ok = (raw: unknown, nodes: string[] = []) => validateMcp(raw, nodes);
const errs = (raw: unknown) => ok(raw).errors.join(' | ');

describe('MCP — validation de infra/mcp.yml', () => {
  it('accepte le preset brains, stdio, http, env_from_node (converti en références) et rien (config vide)', () => {
    assert.deepEqual(ok(null).errors, []); assert.deepEqual(ok({ version: 1 }).errors, []);
    const v = ok({ version: 1, servers: {
      brains: { preset: 'brains', default: true },
      ctx: { command: 'npx', args: ['-y', '@upstash/context7-mcp'], env_from_node: ['CTX_TOKEN'], env: { LANG: 'fr' } },
      docs: { type: 'http', url: 'https://mcp.exemple.com/x', headers: { Authorization: 'Bearer ${DOCS_TOKEN}', 'X-Team': 'sys' } },
      local: { type: 'sse', url: 'http://localhost:9000/sse' },
    } });
    assert.deepEqual(v.errors, []);
    assert.deepEqual(v.servers.ctx!.env, { CTX_TOKEN: '${CTX_TOKEN}', LANG: 'fr' }, 'le nom de variable voyage, jamais sa valeur');
    assert.equal(v.servers.docs!.headers!.Authorization, 'Bearer ${DOCS_TOKEN}');
  });
  it('refuse les noms dangereux ou ambigus (ils servent à nommer mcp__<nom>__*)', () => {
    for (const n of ['Bad', 'a__b', '1x', 'x'.repeat(33), 'a b', '../x', '']) assert.match(errs({ servers: { [n]: { preset: 'brains' } } }), /nom invalide/, JSON.stringify(n));
  });
  it('refuse les commandes qui ne sont pas un exécutable simple, les args démesurés et les clés inconnues', () => {
    for (const c of ['npx -y x', 'sh -c "id"', '../x', 'a;b', '$(id)', 'a b']) assert.match(errs({ servers: { s: { command: c } } }), /command/, c);
    assert.match(errs({ servers: { s: { command: 'npx', args: Array(21).fill('x') } } }), /args/);
    assert.match(errs({ servers: { s: { command: 'npx', args: ['a\nb'] } } }), /args/);
    assert.match(errs({ servers: { s: { command: 'npx', args: [5] } } }), /args/);
    assert.match(errs({ servers: { s: { command: 'npx', shell: true } } }), /clé inconnue: shell/);
    assert.match(errs({ servers: { s: { preset: 'brains', command: 'npx' } } }), /n'a pas de sens avec un preset/);
    assert.match(errs({ servers: { s: { preset: 'autre' } } }), /preset inconnu/);
    assert.match(errs({ servers: { s: { type: 'ws', command: 'npx' } } }), /type inconnu/);
    assert.match(errs({ servers: { s: { command: 'npx', url: 'https://x.y' } } }), /réservés aux serveurs http/);
    assert.match(errs({ servers: { s: { type: 'http', url: 'https://x.y', command: 'npx' } } }), /réservés aux serveurs stdio/);
  });
  it('refuse tout secret en clair: variable, en-tête, URL, motif connu (clé API, jeton GitHub)', () => {
    assert.match(errs({ servers: { s: { command: 'npx', env: { API_TOKEN: 'abc123' } } } }), /ressemble à un secret/);
    assert.match(errs({ servers: { s: { command: 'npx', env: { GITHUB_KEY: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' } } } }), /secret/);
    assert.match(errs({ servers: { s: { type: 'http', url: 'https://x.y', headers: { Authorization: 'Bearer abcdef' } } } }), /référence/);
    assert.match(errs({ servers: { s: { type: 'http', url: 'https://x.y', headers: { 'X-Api-Key': 'abcdef' } } } }), /référence/);
    assert.match(errs({ servers: { s: { type: 'http', url: 'https://x.y?token=abc' } } }), /secret en clair dans l'URL/);
    assert.match(errs({ servers: { s: { type: 'http', url: 'https://u:p@x.y' } } }), /identifiants/);
    assert.match(errs({ servers: { s: { command: 'npx', args: ['--key', 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV'] } } }), /secret/);
    assert.deepEqual(ok({ servers: { s: { command: 'npx', env: { API_TOKEN: '${API_TOKEN}' } } } }).errors, []);
    assert.deepEqual(ok({ servers: { s: { type: 'http', url: 'https://x.y?token=${T}' } } }).errors, []);
  });
  it('https obligatoire hors localhost; version, racine et nombre de serveurs contrôlés', () => {
    assert.match(errs({ servers: { s: { type: 'http', url: 'http://evil.example.com' } } }), /https obligatoire/);
    assert.match(errs({ servers: { s: { type: 'http', url: 'ftp://x.y' } } }), /https obligatoire/);
    assert.match(errs({ servers: { s: { type: 'http', url: 'pas une url' } } }), /url/);
    assert.match(errs({ version: 2 }), /version non gérée/);
    assert.match(errs([1]), /racine/); assert.match(errs({ servers: [1] }), /servers/);
    assert.match(errs({ servers: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, { preset: 'brains' }])) }), /trop de serveurs/);
    assert.match(ok({ foo: 1 }).warnings.join(), /clé inconnue/);
    assert.match(ok({ servers: { s: { preset: 'brains', nodes: ['zz'] } } }, ['dev']).warnings.join(), /machine inconnue.*zz/);
  });
  it('payloadFor: filtre par machine, retire default/nodes/note, hash stable et sensible au contenu', () => {
    const { servers } = ok({ servers: {
      brains: { preset: 'brains', default: true, note: 'x' }, only: { command: 'npx', nodes: ['qa1'] },
    } });
    const dev = payloadFor(servers, 'dev'); const qa = payloadFor(servers, 'qa1');
    assert.deepEqual(Object.keys(dev.servers), ['brains']); assert.deepEqual(Object.keys(qa.servers).sort(), ['brains', 'only']);
    assert.deepEqual(dev.servers.brains, { preset: 'brains' });
    assert.notEqual(dev.hash, qa.hash);
    assert.equal(hashOf({ a: 1, b: { c: 2, d: 3 } }), hashOf({ b: { d: 3, c: 2 }, a: 1 }), 'indépendant de l\'ordre des clés');
    assert.notEqual(hashOf({ a: 1 }), hashOf({ a: 2 }));
  });
  it('loadMcp: fichier absent = config vide valide; YAML cassé = erreur claire', () => {
    const d = mkdtempSync(join(tmpdir(), 'mcpload-')); mkdirSync(join(d, 'infra'));
    assert.deepEqual(loadMcp(d), { exists: false, errors: [], warnings: [], servers: {}, yaml: '' });
    writeFileSync(join(d, 'infra', 'mcp.yml'), 'servers: [oups');
    assert.match(loadMcp(d).errors[0]!, /YAML invalide/);
    rmSync(d, { recursive: true, force: true });
  });
});

// ───────────────────────── serveur MCP « brains » ─────────────────────────
class Rpc {
  proc; private buf = ''; private waiters = new Map<number, (m: any) => void>(); private nid = 1; all: any[] = [];
  constructor(brains: string) {
    this.proc = spawn(process.execPath, [BRAINS_SERVER], { env: { PATH: process.env.PATH, BRAINS_HOME: brains }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', d => {
      this.buf += d; let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); if (!line) continue;
        const m = JSON.parse(line); this.all.push(m); this.waiters.get(m.id)?.(m);
      }
    });
  }
  call(method: string, params?: unknown, ms = 5000): Promise<any> {
    const id = this.nid++;
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`pas de réponse à ${method}`)), ms);
      this.waiters.set(id, m => { clearTimeout(t); res(m); });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  raw(s: string) { this.proc.stdin.write(s + '\n'); }
  tool(name: string, args: unknown = {}) { return this.call('tools/call', { name, arguments: args }); }
  close() { this.proc.kill(); }
}
const text = (r: any) => r.result.content[0].text as string;
const tree = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? tree(join(d, e.name)).map(f => `${e.name}/${f}`) : [`${e.name}:${statSync(join(d, e.name)).size}`]);

describe('MCP — serveur « brains » (lecture seule, JSON-RPC stdio)', () => {
  let dir: string; let rpc: Rpc; let outside: string;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'brainsmcp-')); outside = mkdtempSync(join(tmpdir(), 'outside-'));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true }); mkdirSync(join(dir, '.git')); mkdirSync(join(dir, 'global'), { recursive: true });
    writeFileSync(join(dir, 'projects', 'demo', 'README.md'), '# Demo\nLe déploiement passe par Dokploy sur le Proxmox du labo.\n');
    writeFileSync(join(dir, 'global', 'regles.md'), 'Toujours écrire les tests avant le déploiement.\n');
    writeFileSync(join(dir, '.git', 'config'), '[remote "origin"] url = secret\n');
    writeFileSync(join(dir, 'image.png'), 'binaire'); writeFileSync(join(outside, 'secret.md'), 'TOP SECRET');
    symlinkSync(outside, join(dir, 'lien-sortant')); symlinkSync(join(outside, 'secret.md'), join(dir, 'lien.md'));
    writeFileSync(join(dir, 'gros.md'), 'x'.repeat(300_000));
    rpc = new Rpc(dir);
    const init = await rpc.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
  });
  after(() => { rpc.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); rmSync(outside, { recursive: true, force: true }); });

  it('négocie la version du protocole, répond à ping et liste trois outils en lecture', async () => {
    const r2 = new Rpc(dir);
    assert.equal((await r2.call('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-06-18');
    assert.equal((await r2.call('initialize', { protocolVersion: '2024-11-05' })).result.protocolVersion, '2024-11-05');
    assert.equal((await r2.call('initialize', {})).result.serverInfo.name, 'brains'); r2.close();
    assert.deepEqual((await rpc.call('ping')).result, {});
    const tools = (await rpc.call('tools/list')).result.tools as { name: string; inputSchema: { type: string } }[];
    assert.deepEqual(tools.map(t => t.name).sort(), ['brains_list', 'brains_read', 'brains_search']);
    assert.ok(tools.every(t => t.inputSchema.type === 'object'));
  });
  it('lit, liste et cherche dans les Brains', async () => {
    assert.match(text(await rpc.tool('brains_read', { path: 'projects/demo/README.md' })), /Dokploy/);
    assert.match(text(await rpc.tool('brains_list')), /projects\//);
    assert.doesNotMatch(text(await rpc.tool('brains_list')), /\.git|image\.png|lien/, 'ni .git ni liens ni fichiers non texte dans la liste');
    assert.match(text(await rpc.tool('brains_list', { dir: 'projects/demo' })), /README\.md/);
    const s = text(await rpc.tool('brains_search', { query: 'déploiement' }));
    assert.match(s, /projects\/demo\/README\.md/); assert.match(s, /global\/regles\.md/);
    assert.match(text(await rpc.tool('brains_search', { query: 'dokploy proxmox' })), /README\.md/, 'tous les mots, sans tenir compte de la casse');
    assert.equal(text(await rpc.tool('brains_search', { query: 'introuvableXYZ' })), 'aucun résultat');
    assert.equal((await rpc.tool('brains_search', { query: 'le', limit: 1 })).result.content[0].text.split('\n  …').length <= 2, true);
  });
  it('refuse de sortir des Brains: .., absolu, liens symboliques, .git, fichiers non texte, nul', async () => {
    const bad: [string, unknown][] = [
      ['brains_read', { path: '../../etc/passwd' }], ['brains_read', { path: '/etc/passwd' }], ['brains_read', { path: 'projects/../../etc/passwd' }],
      ['brains_read', { path: '.git/config' }], ['brains_read', { path: 'image.png' }], ['brains_read', { path: 'lien.md' }],
      ['brains_read', { path: 'lien-sortant/secret.md' }], ['brains_read', { path: 'a\0b' }], ['brains_read', { path: 42 }], ['brains_read', {}],
      ['brains_list', { dir: '..' }], ['brains_list', { dir: '.git' }], ['brains_list', { dir: 'lien-sortant' }], ['brains_list', { dir: 'global/regles.md' }],
    ];
    for (const [n, a] of bad) {
      const r = await rpc.tool(n, a);
      assert.equal(r.result.isError, true, `${n} ${JSON.stringify(a)}`);
      assert.doesNotMatch(text(r), /TOP SECRET|\[remote|root:/);
    }
    assert.doesNotMatch(text(await rpc.tool('brains_search', { query: 'secret' })), /TOP SECRET|\.git/, 'la recherche ne remonte ni .git ni liens');
  });
  it('tronque les gros fichiers; une requête vide est une erreur propre', async () => {
    const g = text(await rpc.tool('brains_read', { path: 'gros.md' }));
    assert.ok(g.length < 201_000 && /tronqué: 300000 octets/.test(g));
    assert.equal((await rpc.tool('brains_search', { query: '  ' })).result.isError, true);
  });
  it('erreurs de protocole: méthode/outil inconnus, JSON invalide, lots, notifications silencieuses', async () => {
    assert.equal((await rpc.call('resources/list')).error.code, -32601);
    assert.equal((await rpc.call('tools/call', { name: 'brains_write', arguments: { path: 'x', content: 'y' } })).error.code, -32602);
    const n = rpc.all.length; rpc.raw('{pas du json'); rpc.raw('[{"jsonrpc":"2.0","id":9,"method":"ping"}]');
    rpc.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })); rpc.raw(JSON.stringify({ jsonrpc: '2.0', method: 'inconnue' }));
    await waitFor(() => rpc.all.length >= n + 2, 3000, 'réponses aux lignes invalides');
    await sleep(100);
    assert.equal(rpc.all.length, n + 2, 'JSON invalide et lot → une erreur chacun; les notifications → aucune réponse');
    assert.deepEqual(rpc.all.slice(n).map(m => m.error.code), [-32700, -32600]);
    assert.deepEqual((await rpc.call('ping')).result, {}, 'le serveur continue de répondre');
  });
  it('n\'écrit rien: l\'arbre des Brains est identique avant/après tous ces appels', async () => {
    const before = tree(dir).sort();
    await rpc.tool('brains_read', { path: 'global/regles.md' }); await rpc.tool('brains_search', { query: 'tests' }); await rpc.tool('brains_list');
    assert.deepEqual(tree(dir).sort(), before);
    assert.ok(!existsSync(join(dir, 'x')), 'brains_write n\'existe pas');
  });
  it('BRAINS_HOME absent: erreur claire, pas de plantage', async () => {
    const r = new Rpc(join(dir, 'nexiste-pas'));
    const out = await r.tool('brains_list'); assert.equal(out.result.isError, true); assert.match(text(out), /Brains introuvables/); r.close();
  });
});

// ───────────────────────── côté nœud: mcp-apply.sh ─────────────────────────
describe('MCP — application sur une machine (mcp-apply.sh via entry.sh)', () => {
  let t: TestHub; let hubHome: string; let env: NodeJS.ProcessEnv;
  before(() => {
    t = makeHub({ start: false }); const n = t.hub.nodes()[0]!; hubHome = n.local!.hub_home;
    env = { ...process.env, ...n.local!.env, HUB_HOME: hubHome, WORK_HOME: n.local!.work_home, BRAINS_HOME: n.local!.brains_home, PATH: `${n.local!.path_prepend}:${process.env.PATH}` };
  });
  after(async () => { await t.close(); });
  const ssh = (cmd: string, stdin = '') => {
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, input: stdin, encoding: 'utf8' });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const apply = (servers: Record<string, unknown>, hash = 'h1') => ssh('mcp-apply', JSON.stringify({ hash, servers }));
  const allow = (s: string) => writeFileSync(join(hubHome, 'mcp.allow'), s);
  const state = (r: { out: string }) => JSON.parse(r.out);

  it('sans mcp.allow: seul « brains » est installé, avec le chemin absolu de node et BRAINS_HOME; le reste est bloqué', () => {
    rmSync(join(hubHome, 'mcp.allow'), { force: true });
    const r = apply({ brains: { preset: 'brains' }, ctx: { type: 'stdio', command: 'npx', args: ['-y', 'x'] }, docs: { type: 'http', url: 'https://mcp.exemple.com' } });
    assert.equal(r.code, 0, r.err);
    const s = state(r); assert.equal(s.hash, 'h1');
    assert.equal(s.servers.brains, 'ok'); assert.match(s.servers.ctx, /^blocked: commande npx absente de mcp\.allow/); assert.match(s.servers.docs, /^blocked: hôte mcp\.exemple\.com absent/);
    const cfg = JSON.parse(readFileSync(join(hubHome, 'mcp-state', 'config.json'), 'utf8'));
    assert.deepEqual(Object.keys(cfg.mcpServers), ['brains']);
    // entry.sh ajoute /usr/local/bin au PATH: selon la machine le même node peut être trouvé via un lien symbolique, on compare donc les vrais chemins
    assert.equal(realpathSync(cfg.mcpServers.brains.command), realpathSync(spawnSync('bash', ['-c', 'command -v node'], { env, encoding: 'utf8' }).stdout.trim()));
    assert.ok(cfg.mcpServers.brains.command.startsWith('/'), 'chemin absolu');
    assert.deepEqual(cfg.mcpServers.brains.args, [join(hubHome, 'mcp', 'brains-server.mjs')]); assert.equal(cfg.mcpServers.brains.env.BRAINS_HOME, env.BRAINS_HOME);
    assert.equal(statSync(join(hubHome, 'mcp-state', 'config.json')).mode & 0o777, 0o600, 'config lisible par l\'utilisateur seulement');
  });
  it('mcp.allow: seules les règles exactes ouvrent la porte (commande ou hôte), commentaires et lignes bancales ignorés', () => {
    const servers = { ctx: { type: 'stdio', command: 'npx', args: ['-y', 'x'] }, docs: { type: 'http', url: 'https://mcp.exemple.com/a' }, evil: { type: 'stdio', command: 'bash', args: ['-c', 'id'] } };
    allow('# commentaire\nctx cmd npx\ndocs host mcp.exemple.com\nevil cmd node\nctx cmd npx extra\n');
    let s = state(apply(servers));
    assert.equal(s.servers.ctx, 'ok'); assert.equal(s.servers.docs, 'ok'); assert.match(s.servers.evil, /^blocked: commande bash/, 'même nom mais autre commande: bloqué');
    allow('ctx cmd npx extra\ndocs host autre.exemple.com\n# ctx cmd npx\n');
    s = state(apply(servers)); assert.match(s.servers.ctx, /blocked/); assert.match(s.servers.docs, /blocked/);
    allow('ctx host npx\n'); assert.match(state(apply(servers)).servers.ctx, /blocked/, 'le type de règle doit correspondre');
  });
  it('refuse http hors localhost, presets inconnus, types inconnus, noms invalides; accepte http://localhost si autorisé', () => {
    allow('loc host localhost\nev host evil.example.com\n');
    const s = state(apply({
      ev: { type: 'http', url: 'http://evil.example.com' }, loc: { type: 'sse', url: 'http://localhost:9000/sse' }, p: { preset: 'autre' },
      t: { type: 'ws', command: 'npx' }, Bad: { preset: 'brains' }, ab__c: { preset: 'brains' }, nocmd: { type: 'stdio' },
    }));
    assert.match(s.servers.ev, /refused: https obligatoire/); assert.equal(s.servers.loc, 'ok'); assert.match(s.servers.p, /refused: preset inconnu/);
    assert.match(s.servers.t, /refused: type inconnu/); assert.match(s.servers.Bad, /refused: nom invalide/); assert.match(s.servers.ab__c, /refused: nom invalide/); assert.match(s.servers.nocmd, /refused/);
  });
  it('charge invalide → code 65 et rien n\'est modifié', () => {
    apply({ brains: { preset: 'brains' } }, 'avant');
    for (const body of ['', 'pas du json', '{}', '{"hash":"x"}', '{"hash":"x","servers":[]}']) { const r = ssh('mcp-apply', body); assert.equal(r.code, 65, body); }
    assert.equal(state(ssh('mcp-status')).hash, 'avant');
  });
  it('charge vide avec jq 1.6 (Debian 12, Ubuntu 22.04, image du hub) → code 65 aussi: la config n\'est jamais vidée', () => {
    apply({ brains: { preset: 'brains' } }, 'avant-jq16');
    // faux jq 1.6 en tête du PATH: le vrai jq, sauf qu'avec -e (sans -n) une entrée sans aucune valeur JSON sort avec 0
    // (jq 1.7 sort avec 4). C'est ce qui laissait passer une charge vide sur ces machines.
    const real = spawnSync('bash', ['-c', 'command -v jq'], { env, encoding: 'utf8' }).stdout.trim();
    assert.ok(real, 'jq installé');
    const dir = mkdtempSync(join(tmpdir(), 'jq16-'));
    try {
      writeFileSync(join(dir, 'jq'), ['#!/usr/bin/env bash', 'e=0; n=0',
        'for a in "$@"; do [[ $a =~ ^-[a-zA-Z]+$ ]] || continue; [[ $a == *e* ]] && e=1; [[ $a == *n* ]] && n=1; done',
        `if (( e && !n )); then in=$(cat); [[ -z \${in//[[:space:]]/} ]] && exit 0; exec '${real}' "$@" <<<"$in"; fi`,
        `exec '${real}' "$@"`, ''].join('\n'), { mode: 0o755 });
      const jq16 = (stdin: string) => spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, PATH: `${dir}:${env.PATH}`, SSH_ORIGINAL_COMMAND: 'mcp-apply' }, input: stdin, encoding: 'utf8' });
      assert.equal(spawnSync('bash', ['-c', 'printf "" | jq -e .hash; echo " $?"'], { env: { ...env, PATH: `${dir}:${env.PATH}` }, encoding: 'utf8' }).stdout.trim(), '0', 'le faux jq se comporte comme jq 1.6');
      for (const body of ['', '\n', '  \n ', 'pas du json', '{}', '{"hash":"x","servers":[]}']) assert.equal(jq16(body).status, 65, JSON.stringify(body));
      assert.equal(state(ssh('mcp-status')).hash, 'avant-jq16', 'rien n\'est modifié');
      const ok = jq16(JSON.stringify({ hash: 'apres-jq16', servers: { brains: { preset: 'brains' } } }));
      assert.equal(ok.status, 0, ok.stderr); assert.equal(state({ out: ok.stdout.trim() }).hash, 'apres-jq16', 'une vraie charge passe toujours');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('mcp-status: variables manquantes rapportées par NOM, jamais de valeurs', () => {
    allow('docs host mcp.exemple.com\nctx cmd npx\n');
    const srv = { docs: { type: 'http', url: 'https://mcp.exemple.com', headers: { Authorization: 'Bearer ${DOCS_TOKEN}' } }, ctx: { type: 'stdio', command: 'npx', env: { CTX_KEY: '${CTX_KEY}', LANG: 'fr' } } };
    rmSync(join(hubHome, 'mcp.env'), { force: true });
    let s = state(apply(srv)); assert.deepEqual(s.env_missing.sort(), ['CTX_KEY', 'DOCS_TOKEN']);
    writeFileSync(join(hubHome, 'mcp.env'), 'DOCS_TOKEN=valeur-secrete-12345\nexport CTX_KEY=autre-secret\n');
    const r = ssh('mcp-status'); s = state(r); assert.deepEqual(s.env_missing, []);
    assert.doesNotMatch(r.out, /valeur-secrete|autre-secret/, 'la sortie ne contient jamais les secrets');
    writeFileSync(join(hubHome, 'mcp.env'), 'DOCS_TOKEN=\n'); assert.deepEqual(state(ssh('mcp-status')).env_missing.sort(), ['CTX_KEY', 'DOCS_TOKEN'], 'une variable vide compte comme manquante');
  });
  it('un nœud sans node: « brains » est bloqué avec un message clair (pas de config cassée)', () => {
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, PATH: '/usr/bin:/bin', SSH_ORIGINAL_COMMAND: 'mcp-apply' }, input: JSON.stringify({ hash: 'z', servers: { brains: { preset: 'brains' } } }), encoding: 'utf8' });
    if (spawnSync('bash', ['-c', 'PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin command -v node'], { encoding: 'utf8' }).stdout.trim()) return;   // node dans un dossier que entry.sh ajoute lui-même au PATH: cas non testable ici
    assert.match(JSON.parse(r.stdout.trim()).servers.brains, /blocked: node introuvable/);
  });
  it('health reporte le hash MCP appliqué et la présence de node', () => {
    apply({ brains: { preset: 'brains' } }, 'hh-123');
    const h = JSON.parse(ssh('health').out); assert.equal(h.mcp_hash, 'hh-123'); assert.match(h.node, /^v\d+/);
  });
});

// ───────────────────────── hub: synchronisation et runs ─────────────────────────
describe('MCP — synchronisation hub → machines', () => {
  let t: TestHub; let base: string; let closeServer: () => Promise<void>;
  const mcpFile = () => join(t.sb.brains, 'infra', 'mcp.yml');
  const write = (s: string) => writeFileSync(mcpFile(), s);
  const homeOf = (id: string) => t.hub.nodes().find(n => n.id === id)!.local!.hub_home;
  const BRAINS_DEFAULT = 'version: 1\nservers:\n  brains: { preset: brains, default: true }\n';

  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build', 'architect'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }] });
    const server = createServerFor(t.hub);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
    t.hub.mcp.minIntervalMs = 0;
  });
  after(async () => { await closeServer(); await t.close(); });

  it('sans mcp.yml: aucune config, aucun appel mcp-apply, les runs ne reçoivent aucun --mcp-config', async () => {
    assert.equal(t.hub.mcp.cur.exists, false);
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('go\nSTUB write a.txt x\nSTUB commit un') });
    assert.equal((await settle(t.hub, id)).state, 'done');
    const call = stubCalls(t.sb).at(-1)!;
    assert.ok(!call.args.includes('--mcp-config') && !call.args.includes('--strict-mcp-config'));
    assert.ok(!t.hub.logs.query({ node: 'dev' }).some(l => /mcp-apply/.test(l.text)));
    assert.equal(t.hub.mcp.overview().nodes.find(n => n.id === 'dev')!.state, 'unknown');
  });

  it('une seule config sur le hub → appliquée sur TOUTES les machines (PUT /api/mcp), état « synced » partout', async () => {
    const r = await fetch(base + '/api/mcp', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ yaml: BRAINS_DEFAULT }) });
    assert.equal(r.status, 200); const j = await r.json() as any;
    assert.deepEqual(j.errors, []); assert.deepEqual(Object.keys(j.applied).sort(), ['dev', 'qa1']);
    assert.ok(readFileSync(mcpFile(), 'utf8').includes('preset: brains'), 'écrite dans les Brains');
    for (const id of ['dev', 'qa1']) {
      const cfg = JSON.parse(readFileSync(join(homeOf(id), 'mcp-state', 'config.json'), 'utf8'));
      assert.deepEqual(Object.keys(cfg.mcpServers), ['brains'], `machine ${id}`);
    }
    const ov = await (await fetch(base + '/api/mcp')).json() as any;
    assert.equal(ov.valid, true); assert.deepEqual(ov.nodes.map((n: any) => n.state), ['synced', 'synced']);
    assert.ok(t.hub.logs.query({ kind: 'mcp' }).some(l => /MCP appliqué sur qa1/.test(l.text)), 'visible dans le journal');
  });

  it('un run d\'agent reçoit automatiquement le MCP par défaut: --mcp-config filtré, --strict-mcp-config, outils mcp__brains__* autorisés', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('go\nSTUB write b.txt x\nSTUB commit deux', { tools: ['Edit'] }) });
    assert.equal((await settle(t.hub, id)).state, 'done');
    const call = stubCalls(t.sb).at(-1)!;
    const i = call.args.indexOf('--mcp-config'); assert.ok(i > 0, 'option --mcp-config présente');
    assert.match(call.args[i + 1]!, /runs\/r_[0-9a-f]+\/mcp\.json$/); assert.ok(call.args.includes('--strict-mcp-config'));
    assert.deepEqual(call.args[call.args.indexOf('--allowedTools') + 1]!.split(',').sort(), ['Edit', 'mcp__brains__*']);
    const used = JSON.parse(readFileSync(call.args[i + 1]!, 'utf8')); assert.deepEqual(Object.keys(used.mcpServers), ['brains']);
    assert.ok(JSON.parse(t.hub.runs.get(id)!.task).mcp.includes('brains'), 'la tâche enregistrée porte la résolution (reprise identique)');
  });

  it('mcp: [] (none) désactive; un nom inconnu fait échouer le démarrage avec un message clair, sans lancer claude', async () => {
    const n0 = stubCalls(t.sb).length;
    const a = t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('go'), mcp: [] } });
    assert.equal((await settle(t.hub, a)).state, 'done');
    assert.ok(!stubCalls(t.sb).at(-1)!.args.includes('--mcp-config'));
    const b = t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('go'), mcp: ['inexistant'] } });
    const rb = await settle(t.hub, b); assert.equal(rb.state, 'failed'); assert.match(rb.note ?? '', /mcp inconnu: inexistant/);
    assert.equal(stubCalls(t.sb).length, n0 + 1, 'claude n\'a pas été lancé pour le run refusé');
  });

  it('les secrets de ~/hub/mcp.env ne sont chargés que pour un run qui utilise du MCP', async () => {
    writeFileSync(join(homeOf('dev'), 'mcp.env'), 'MCP_TEST_VAR=jeton-local\n');
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('go') }); await settle(t.hub, a);
    assert.equal(stubCalls(t.sb).at(-1)!.mcpenv, 'jeton-local');
    const b = t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('go'), mcp: [] } }); await settle(t.hub, b);
    assert.equal(stubCalls(t.sb).at(-1)!.mcpenv, null, 'sans MCP, l\'agent ne voit pas ces variables');
  });

  it('un script n\'est jamais équipé de MCP', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: { kind: 'script', script: 'scan', repo: 'demo', branch: `s/${Date.now()}`, base: 'main', prompt: '' } });
    await settle(t.hub, id); assert.equal(JSON.parse(t.hub.runs.get(id)!.task).mcp, undefined);
  });

  it('PUT invalide: 422 avec la liste des erreurs, fichier inchangé, rien d\'appliqué; POST /validate sans effet de bord', async () => {
    const before = readFileSync(mcpFile(), 'utf8');
    const put = (yaml: string) => fetch(base + '/api/mcp', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ yaml }) });
    for (const [yaml, re] of [
      ['servers: { s: { command: "npx -y x" } }', /command/], ['servers: { s: { command: npx, env: { API_TOKEN: abc } } }', /secret/], ['servers: [oups', /YAML invalide/],
      ['servers: { s: { type: http, url: "http://evil.example.com" } }', /https/],
    ] as [string, RegExp][]) {
      const r = await put(yaml); assert.equal(r.status, 422, yaml); assert.match(((await r.json()) as any).errors.join(' '), re);
    }
    assert.equal(readFileSync(mcpFile(), 'utf8'), before);
    const v = await fetch(base + '/api/mcp/validate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ yaml: 'servers: { x: { preset: brains } }' }) });
    assert.equal(v.status, 200); assert.deepEqual(((await v.json()) as any).servers, ['x']); assert.equal(readFileSync(mcpFile(), 'utf8'), before);
    assert.equal((await fetch(base + '/api/mcp', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' })).status, 415);
  });

  it('serveur bloqué par la machine: signalé (warn) dans l\'état et le journal, et jamais attaché aux runs', async () => {
    const yaml = 'version: 1\nservers:\n  brains: { preset: brains, default: true }\n  ctx: { command: npx, args: [-y, x], default: true }\n';
    const r = await (await fetch(base + '/api/mcp', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ yaml }) })).json() as any;
    assert.match(r.applied.dev.servers.ctx, /^blocked/);
    assert.ok(t.hub.logs.query({ kind: 'mcp', level: 'warn' }).some(l => /ctx blocked/.test(l.text)));
    assert.deepEqual(t.hub.mcp.defaultsFor('dev'), ['brains']);
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('go') }); await settle(t.hub, id);
    assert.deepEqual(JSON.parse(t.hub.runs.get(id)!.task).mcp, ['brains']);
    writeFileSync(join(homeOf('dev'), 'mcp.allow'), 'ctx cmd npx\n');
    assert.equal(((await (await fetch(base + '/api/mcp/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ node: 'dev' }) })).json()) as any).dev.servers.ctx, 'ok');
    assert.deepEqual(t.hub.mcp.defaultsFor('dev').sort(), ['brains', 'ctx']);
    assert.deepEqual(t.hub.mcp.defaultsFor('qa1'), ['brains'], 'qa1 n\'a pas la règle locale: ctx reste bloqué chez elle');
  });

  it('serveur ciblé (nodes: [...]): envoyé seulement aux machines visées', async () => {
    const yaml = 'servers:\n  brains: { preset: brains, default: true }\n  only: { command: npx, nodes: [qa1] }\n';
    await t.hub.mcp.put(yaml);
    assert.ok(!('only' in JSON.parse(readFileSync(join(homeOf('dev'), 'mcp-state', 'config.json'), 'utf8')).mcpServers));
    writeFileSync(join(homeOf('qa1'), 'mcp.allow'), 'only cmd npx\n'); await t.hub.mcp.push('qa1');
    assert.ok('only' in JSON.parse(readFileSync(join(homeOf('qa1'), 'mcp-state', 'config.json'), 'utf8')).mcpServers);
    assert.ok(t.hub.mcp.overview().nodes.every(n => n.state === 'synced'));
  });

  it('dérive détectée au contrôle de santé (machine remise à zéro ou nouvelle): ré-appliquée automatiquement', async () => {
    await t.hub.mcp.put(BRAINS_DEFAULT);
    rmSync(join(homeOf('qa1'), 'mcp-state'), { recursive: true, force: true });                 // la machine a perdu sa config
    await t.hub.runs.health('qa1');
    await waitFor(() => t.hub.mcp.overview().nodes.find(n => n.id === 'qa1')!.state === 'synced' && existsSync(join(homeOf('qa1'), 'mcp-state', 'config.json')), 8000, 'ré-application après dérive');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(homeOf('qa1'), 'mcp-state', 'config.json'), 'utf8')).mcpServers), ['brains']);
  });

  it('modification du fichier à la main (git pull, éditeur): détectée, validée puis appliquée partout; une version invalide ne casse rien', async () => {
    t.hub.mcp.stop(); t.hub.mcp.watch(40);
    write('version: 1\nservers:\n  brains: { preset: brains, default: true }\n  nouveau: { preset: brains }\n');
    await waitFor(() => 'nouveau' in JSON.parse(readFileSync(join(homeOf('dev'), 'mcp-state', 'config.json'), 'utf8')).mcpServers, 8000, 'application après modif du fichier');
    const good = readFileSync(join(homeOf('dev'), 'mcp-state', 'config.json'), 'utf8');
    await sleep(60); write('servers: { cassé: { command: "a b" } }');
    await waitFor(() => !t.hub.mcp.overview().valid, 5000, 'config invalide détectée');
    await sleep(200); assert.equal(readFileSync(join(homeOf('dev'), 'mcp-state', 'config.json'), 'utf8'), good, 'la dernière bonne config reste en place sur la machine');
    assert.deepEqual(t.hub.mcp.defaultsFor('dev'), [], 'tant que le fichier est invalide, aucun run n\'est équipé');
    await sleep(60); write(BRAINS_DEFAULT);
    await waitFor(() => t.hub.mcp.overview().valid && !('nouveau' in JSON.parse(readFileSync(join(homeOf('dev'), 'mcp-state', 'config.json'), 'utf8')).mcpServers), 8000, 'retour à une config valide');
    t.hub.mcp.stop();
  });

  it('validation des pipelines: serveur MCP inconnu refusé, "none" accepté, résolution vers la tâche', async () => {
    const y = (mcp: string) => `name: p\nrepo: demo\nsteps:\n  - { id: t, type: input }\n  - { id: a, type: agent, node_cap: build, role: build, mcp: ${mcp} }\nedges:\n  - { id: e1, from: t, to: a, handoff: { task: true } }\n`;
    const ctx = t.hub.ctx();
    assert.ok(parsePipelineText(y('[brains]'), ctx).pipeline);
    assert.ok(parsePipelineText(y('none'), ctx).pipeline);
    assert.match(parsePipelineText(y('[nope]'), ctx).errors.join(), /serveur MCP "nope" absent de infra\/mcp\.yml/);
    assert.match(parsePipelineText(y('[Bad Name]'), ctx).errors.join(), /mcp/);
    assert.match(parsePipelineText(y('42'), ctx).errors.join(), /mcp/);
    const sc = `name: p\nrepo: demo\nsteps:\n  - { id: t, type: input }\n  - { id: a, type: script, node_cap: build, script: scan, mcp: [brains] }\nedges:\n  - { id: e1, from: t, to: a }\n`;
    assert.match(parsePipelineText(sc, ctx).errors.join(), /réservé aux étapes agent/);
    const id = await t.hub.engine.start(y('none'), 'tâche'); await waitFor(() => t.hub.runs.list(50).find(r => r.pipeline_run_id === id), 8000, 'run lancé');
    const run = t.hub.runs.list(50).find(r => r.pipeline_run_id === id)!; assert.deepEqual(JSON.parse(run.task).mcp, [], 'mcp: none → liste vide dans la tâche');
    await t.hub.engine.cancel(id).catch(() => {});
  });

  it('à un redémarrage du hub, la config est réappliquée aux machines qui ne l\'ont pas', async () => {
    rmSync(join(homeOf('dev'), 'mcp-state'), { recursive: true, force: true });
    t.hub.start();
    await waitFor(() => existsSync(join(homeOf('dev'), 'mcp-state', 'config.json')), 8000, 'réapplication au démarrage');
    t.hub.mcp.stop();
  });

  it('GET /api/mcp expose l\'attendu et le réel par machine, sans secrets ni chemins du hub', async () => {
    writeFileSync(join(homeOf('dev'), 'mcp.allow'), 'docs host mcp.exemple.com\n');
    await t.hub.mcp.put('servers:\n  brains: { preset: brains }\n  docs: { type: http, url: "https://mcp.exemple.com", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } }\n');
    const ov = await (await fetch(base + '/api/mcp')).json() as any;
    const dev = ov.nodes.find((n: any) => n.id === 'dev');
    assert.deepEqual(dev.expected.sort(), ['brains', 'docs']); assert.equal(dev.servers.docs, 'ok');
    assert.ok(dev.env_missing.includes('DOCS_TOKEN')); assert.equal(dev.state, 'synced');
    assert.match(ov.nodes.find((n: any) => n.id === 'qa1').servers.docs, /^blocked/);
    assert.doesNotMatch(JSON.stringify(ov), /jeton-local|syshub-/);
  });
});
