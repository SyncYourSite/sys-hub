import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseYaml, parseDocument, stringify as yamlStringify } from 'yaml';
import type { Db } from './db.ts';
import type { Transport } from './transport.ts';
import type { NodeConf } from './types.ts';
import { redact } from './redactor.ts';

// ───────────────────────── format de infra/mcp.yml ─────────────────────────
// Configuré UNE fois sur le hub (dans les Brains); le hub l'applique ensuite sur toutes les machines.
//
//   version: 1
//   servers:
//     brains:   { preset: brains, default: true }                   # lecture seule des Brains, sur chaque machine
//     context7: { command: npx, args: [-y, "@upstash/context7-mcp"], default: true }
//     docs:     { type: http, url: https://mcp.exemple.com, headers: { Authorization: "Bearer ${DOCS_TOKEN}" }, nodes: [dev-hub] }
//
// Aucun secret ici: uniquement des références ${NOM} (ou env_from_node: [NOM]) résolues avec ~/hub/mcp.env, sur la machine.

export interface McpServer {
  preset?: 'brains'; type?: 'stdio' | 'http' | 'sse'; command?: string; args?: string[];
  env?: Record<string, string>; url?: string; headers?: Record<string, string>;
  default?: boolean; nodes?: string[]; note?: string;
}
export interface McpLoad {
  exists: boolean; errors: string[]; warnings: string[]; servers: Record<string, McpServer>; yaml: string;
}
export interface McpNodeState {
  hash: string | null; servers: Record<string, string>; env_missing: string[];
  applied_at?: string; checked_at: number; error?: string;
}

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const VARNAME = /^[A-Z_][A-Z0-9_]*$/;
const SECRETISH = /(token|key|secret|passw|auth|credential|cookie)/i;
const REF = /\$\{[A-Za-z_][A-Za-z0-9_]*(:-[^}]*)?\}/;
const KEYS = new Set(['preset', 'type', 'command', 'args', 'env', 'env_from_node', 'url', 'headers', 'default', 'nodes', 'note']);
const MAX_SERVERS = 20;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const clean = (s: string) => !/[\0\r\n]/.test(s);

/** Valide une config brute (objet YAML). Les erreurs bloquent l'application; les avertissements non. */
export function validateMcp(raw: unknown, knownNodes: string[] = []): { errors: string[]; warnings: string[]; servers: Record<string, McpServer> } {
  const errors: string[] = []; const warnings: string[] = []; const servers: Record<string, McpServer> = {};
  if (raw === null || raw === undefined) return { errors, warnings, servers };
  if (!isObj(raw)) return { errors: ['la racine doit être un objet (version, servers)'], warnings, servers };
  for (const k of Object.keys(raw)) if (!['version', 'servers'].includes(k)) warnings.push(`clé inconnue ignorée: ${k}`);
  if (raw.version !== undefined && raw.version !== 1) errors.push(`version non gérée: ${String(raw.version)} (attendu: 1)`);
  if (raw.servers === undefined || raw.servers === null) return { errors, warnings, servers };
  if (!isObj(raw.servers)) return { errors: [...errors, '"servers" doit être un objet nom → serveur'], warnings, servers };
  const entries = Object.entries(raw.servers);
  if (entries.length > MAX_SERVERS) errors.push(`trop de serveurs (${entries.length} > ${MAX_SERVERS})`);

  for (const [name, v] of entries) {
    const at = `serveur "${name}"`; const e = (m: string) => errors.push(`${at}: ${m}`);
    if (!NAME.test(name) || name.includes('__')) { e('nom invalide (a-z, 0-9, _ et -, 32 max, pas de "__"; il sert à nommer les outils mcp__<nom>__*)'); continue; }
    if (!isObj(v)) { e('doit être un objet'); continue; }
    for (const k of Object.keys(v)) if (!KEYS.has(k)) e(`clé inconnue: ${k}`);
    const s: McpServer = {};
    if (v.default !== undefined) { if (typeof v.default !== 'boolean') e('"default" doit être true/false'); else s.default = v.default; }
    if (v.note !== undefined) { if (typeof v.note !== 'string' || v.note.length > 200) e('"note": texte de 200 caractères max'); else s.note = v.note; }
    if (v.nodes !== undefined) {
      if (!Array.isArray(v.nodes) || !v.nodes.every(n => typeof n === 'string')) e('"nodes" doit être une liste d\'ids de machines');
      else {
        s.nodes = v.nodes as string[];
        for (const n of s.nodes) if (knownNodes.length && !knownNodes.includes(n)) warnings.push(`${at}: machine inconnue dans "nodes": ${n}`);
      }
    }

    if (v.preset !== undefined) {
      if (v.preset !== 'brains') e(`preset inconnu: ${String(v.preset)} (seul "brains" existe)`);
      else s.preset = 'brains';
      for (const k of ['command', 'args', 'env', 'env_from_node', 'url', 'headers', 'type']) if (v[k] !== undefined) e(`"${k}" n'a pas de sens avec un preset`);
      servers[name] = s; continue;
    }

    const type = v.type ?? 'stdio';
    if (type !== 'stdio' && type !== 'http' && type !== 'sse') { e(`type inconnu: ${String(type)} (stdio, http, sse)`); continue; }
    s.type = type;
    const env: Record<string, string> = {};

    if (type === 'stdio') {
      if (typeof v.command !== 'string' || !/^[A-Za-z0-9_@+][A-Za-z0-9._@+-]{0,99}$/.test(v.command)) e('"command" requis: un nom d\'exécutable simple (ex. npx, node, uvx), sans chemin, espace ni option');
      else s.command = v.command;
      if (v.args !== undefined) {
        if (!Array.isArray(v.args) || v.args.length > 20 || !v.args.every(a => typeof a === 'string' && a.length <= 300 && clean(a))) e('"args": liste de 20 textes max (300 caractères, une seule ligne)');
        else s.args = v.args as string[];
      }
      if (v.url !== undefined || v.headers !== undefined) e('"url"/"headers" sont réservés aux serveurs http/sse');
    } else {
      if (typeof v.url !== 'string') e('"url" requis');
      else {
        let u: URL | null = null; try { u = new URL(v.url.replace(/\$\{[^}]*\}/g, 'x')); } catch { /* invalide */ }
        if (!u) e('"url" invalide');
        else if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) e('https obligatoire (http seulement sur localhost)');
        else if (u.username || u.password) e('pas d\'identifiants dans l\'URL: utiliser headers avec ${VARIABLE}');
        else s.url = v.url;
        if (u && /[?&](token|key|api_?key|secret|access_token)=/i.test(v.url) && !REF.test(v.url)) e('secret en clair dans l\'URL: utiliser ${VARIABLE}');
      }
      if (v.headers !== undefined) {
        if (!isObj(v.headers)) e('"headers" doit être un objet');
        else {
          const h: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(v.headers)) {
            if (typeof hv !== 'string' || !/^[A-Za-z0-9-]{1,60}$/.test(hk) || !clean(hv)) { e(`en-tête invalide: ${hk}`); continue; }
            if (SECRETISH.test(hk) && !REF.test(hv)) { e(`en-tête "${hk}": la valeur doit être une référence \${VARIABLE}, jamais un secret en clair`); continue; }
            h[hk] = hv;
          }
          if (Object.keys(h).length) s.headers = h;
        }
      }
      if (v.command !== undefined || v.args !== undefined) e('"command"/"args" sont réservés aux serveurs stdio');
    }

    if (v.env !== undefined) {
      if (!isObj(v.env)) e('"env" doit être un objet');
      else for (const [k, val] of Object.entries(v.env)) {
        if (!VARNAME.test(k) || typeof val !== 'string' || !clean(val)) { e(`variable invalide: ${k}`); continue; }
        if (SECRETISH.test(k) && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(val)) { e(`"${k}" ressemble à un secret: écrire la référence \${${k}} ou l'ajouter à env_from_node`); continue; }
        env[k] = val;
      }
    }
    if (v.env_from_node !== undefined) {
      if (!Array.isArray(v.env_from_node) || !v.env_from_node.every(n => typeof n === 'string' && VARNAME.test(n))) e('"env_from_node": liste de NOMS de variables (MAJUSCULES)');
      else for (const n of v.env_from_node as string[]) env[n] = `\${${n}}`;   // la valeur vient de ~/hub/mcp.env, sur la machine
    }
    if (type === 'stdio' && Object.keys(env).length) s.env = env;
    else if (type !== 'stdio' && Object.keys(env).length) warnings.push(`${at}: "env" ignoré pour un serveur ${type}`);

    // dernier filet: rien qui ressemble à un secret connu (clé API, jeton GitHub…) ne doit se trouver dans la config
    const json = JSON.stringify(s);
    if (redact(json) !== json) { e('un secret semble figurer en clair dans cette définition; le retirer (références ${VARIABLE} seulement)'); continue; }
    servers[name] = s;
  }
  return { errors, warnings, servers };
}

export function loadMcp(brains: string, knownNodes: string[] = []): McpLoad {
  const file = join(brains, 'infra', 'mcp.yml');
  if (!existsSync(file)) return { exists: false, errors: [], warnings: [], servers: {}, yaml: '' };
  const yaml = readFileSync(file, 'utf8');
  let raw: unknown;
  try { raw = parseYaml(yaml); } catch (e) { return { exists: true, errors: [`YAML invalide: ${(e as Error).message.split('\n')[0]}`], warnings: [], servers: {}, yaml }; }
  return { exists: true, yaml, ...validateMcp(raw, knownNodes) };
}

const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
export const hashOf = (servers: Record<string, unknown>) => createHash('sha256').update(JSON.stringify(canon(servers))).digest('hex').slice(0, 16);

/** Ce qui est réellement envoyé à une machine: sans default/nodes/note (le nœud n'en a pas besoin). */
export function payloadFor(servers: Record<string, McpServer>, nodeId: string): { hash: string; servers: Record<string, unknown> } {
  const out: Record<string, unknown> = {};
  for (const [name, s] of Object.entries(servers)) {
    if (s.nodes && !s.nodes.includes(nodeId)) continue;
    const { default: _d, nodes: _n, note: _t, ...rest } = s;
    out[name] = rest;
  }
  return { hash: hashOf(out), servers: out };
}

// ───────────────────────── synchronisation vers les machines ─────────────────────────
export class McpSync extends EventEmitter {
  private db: Db; private brains: string; private getNodes: () => NodeConf[]; private transport: Transport; private log: (m: string) => void;
  cur: McpLoad = { exists: false, errors: [], warnings: [], servers: {}, yaml: '' };
  /** Délai minimal entre deux ré-applications automatiques sur une même machine (évite une boucle si elle refuse). */
  minIntervalMs = 10_000;
  private mtime = 0; private timer: NodeJS.Timeout | null = null; private inflight = new Map<string, Promise<McpNodeState>>(); private lastPush = new Map<string, number>();

  constructor(o: { db: Db; brains: string; nodes: () => NodeConf[]; transport: Transport; log?: (m: string) => void }) {
    super(); this.db = o.db; this.brains = o.brains; this.getNodes = o.nodes; this.transport = o.transport; this.log = o.log ?? (() => {});
  }
  private get file() { return join(this.brains, 'infra', 'mcp.yml'); }
  private ids() { return this.getNodes().map(n => n.id); }

  reload(): McpLoad {
    this.cur = loadMcp(this.brains, this.ids());
    try { this.mtime = existsSync(this.file) ? statSync(this.file).mtimeMs : 0; } catch { this.mtime = 0; }
    this.emit('config', this.cur);
    return this.cur;
  }
  get valid() { return this.cur.errors.length === 0; }

  expected(nodeId: string) { return payloadFor(this.valid ? this.cur.servers : {}, nodeId); }

  nodeState(nodeId: string): McpNodeState | null {
    const r = this.db.get<{ mcp_state: string | null }>('SELECT mcp_state FROM nodes WHERE id=?', nodeId);
    try { return r?.mcp_state ? JSON.parse(r.mcp_state) as McpNodeState : null; } catch { return null; }
  }
  private save(nodeId: string, st: McpNodeState) {
    this.db.run('UPDATE nodes SET mcp_state=?, mcp_hash=? WHERE id=?', JSON.stringify(st), st.hash, nodeId);
    this.emit('state', nodeId, st);
  }

  /** Serveurs attachés automatiquement à un run sur cette machine: default:true, ciblés, et réellement appliqués (« ok »). */
  defaultsFor(nodeId: string): string[] {
    if (!this.valid) return [];
    const st = this.nodeState(nodeId); if (!st || st.hash !== this.expected(nodeId).hash) return [];
    return Object.entries(this.cur.servers)
      .filter(([n, s]) => s.default && (!s.nodes || s.nodes.includes(nodeId)) && st.servers[n] === 'ok')
      .map(([n]) => n);
  }

  /** Parmi ces serveurs MCP, ceux qui sont vraiment installés sur la machine (config ciblée et appliquée « ok »). */
  availableFor(nodeId: string, names: string[]): string[] {
    if (!this.valid || !names.length) return [];
    const st = this.nodeState(nodeId); if (!st || st.hash !== this.expected(nodeId).hash) return [];
    return names.filter(n => { const s = this.cur.servers[n]; return !!s && (!s.nodes || s.nodes.includes(nodeId)) && st.servers[n] === 'ok'; });
  }

  /** Sur quelles machines un serveur MCP est installé (null = toutes). Le fichier garde ses commentaires. */
  async setNodes(name: string, nodes: string[] | null) {
    if (!this.cur.exists) return { errors: ['pas encore de config MCP (page Connexions)'], warnings: [] };
    const doc = parseDocument(this.cur.yaml);
    if (!doc.hasIn(['servers', name])) return { errors: [`serveur MCP inconnu: ${name}`], warnings: [] };
    if (nodes === null) doc.deleteIn(['servers', name, 'nodes']); else doc.setIn(['servers', name, 'nodes'], doc.createNode([...new Set(nodes)]));
    return this.put(String(doc));
  }
  /** Ajoute un serveur du catalogue (Xcode, simulateur iOS, navigateur…), sur les machines choisies seulement. */
  async addPreset(key: string, nodes: string[]) {
    const p = Object.hasOwn(MCP_CATALOG, key) ? MCP_CATALOG[key] : undefined; if (!p) return { errors: [`modèle MCP inconnu: ${key}`], warnings: [] };
    const doc = parseDocument(this.cur.exists && this.cur.yaml.trim() ? this.cur.yaml : mcpTemplate());
    if (!doc.has('servers') || !doc.get('servers')) doc.set('servers', doc.createNode({}));
    if (doc.hasIn(['servers', key])) return this.setNodes(key, nodes.length ? nodes : null);
    doc.setIn(['servers', key], doc.createNode({ ...p.server, default: false, ...(nodes.length ? { nodes } : {}), note: p.note }));
    return this.put(String(doc));
  }

  /** Envoie la config à une machine et mémorise ce qu'elle en a retenu. Les envois sur une même machine sont sérialisés:
   *  un envoi demandé pendant un autre repart ensuite avec la config la plus récente (jamais de résultat périmé renvoyé). */
  push(nodeId: string): Promise<McpNodeState> {
    const running = this.inflight.get(nodeId);
    const p: Promise<McpNodeState> = (running ? running.catch(() => {}).then(() => this.pushInner(nodeId)) : this.pushInner(nodeId))
      .finally(() => { if (this.inflight.get(nodeId) === p) this.inflight.delete(nodeId); });
    this.inflight.set(nodeId, p); return p;
  }
  private async pushInner(nodeId: string): Promise<McpNodeState> {
    const node = this.getNodes().find(n => n.id === nodeId); if (!node) throw new Error('nœud inconnu');
    if (!this.valid) throw new Error(`mcp.yml invalide: ${this.cur.errors[0]}`);
    const body = this.expected(nodeId); this.lastPush.set(nodeId, Date.now());
    try {
      const r = await this.transport.exec(node, 'mcp-apply', JSON.stringify(body));
      const j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}');
      if (r.code !== 0 || j.error) throw new Error(j.error ?? (r.stderr.trim() || `code ${r.code}`));
      const st: McpNodeState = { hash: j.hash ?? null, servers: j.servers ?? {}, env_missing: j.env_missing ?? [], applied_at: j.applied_at, checked_at: Date.now() };
      this.save(nodeId, st); return st;
    } catch (e) {
      const st: McpNodeState = { hash: this.nodeState(nodeId)?.hash ?? null, servers: this.nodeState(nodeId)?.servers ?? {}, env_missing: [], checked_at: Date.now(), error: (e as Error).message.slice(0, 300) };
      this.save(nodeId, st); throw e;
    }
  }
  async pushAll(): Promise<Record<string, McpNodeState | { error: string }>> {
    const out: Record<string, McpNodeState | { error: string }> = {};
    await Promise.all(this.getNodes().map(async n => { out[n.id] = await this.push(n.id).catch(e => ({ error: (e as Error).message })); }));
    return out;
  }

  /** À appeler quand une machine vient d'être jugée en ligne: ré-applique si elle n'a pas la même config que le hub. */
  async maybeSync(nodeId: string, reportedHash: string | undefined | null): Promise<boolean> {
    if (!this.valid) return false;
    const want = this.expected(nodeId).hash;
    if (reportedHash === want) return false;
    if (!this.cur.exists && (!reportedHash || reportedHash === 'none')) return false;    // rien configuré, rien à appliquer
    if (Date.now() - (this.lastPush.get(nodeId) ?? 0) < this.minIntervalMs) return false;           // pas de boucle si la machine refuse
    await this.push(nodeId).catch(() => {});
    return true;
  }

  /** Remplace infra/mcp.yml (après validation) puis applique partout. Les erreurs sont renvoyées sans rien écrire. */
  async put(yamlText: string): Promise<{ errors: string[]; warnings: string[]; applied?: Record<string, McpNodeState | { error: string }> }> {
    if (yamlText.length > 100_000) return { errors: ['fichier trop gros'], warnings: [] };
    let raw: unknown;
    try { raw = parseYaml(yamlText); } catch (e) { return { errors: [`YAML invalide: ${(e as Error).message.split('\n')[0]}`], warnings: [] }; }
    const v = validateMcp(raw, this.ids());
    if (v.errors.length) return { errors: v.errors, warnings: v.warnings };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, yamlText.endsWith('\n') ? yamlText : yamlText + '\n'); renameSync(`${this.file}.tmp`, this.file);
    this.reload();
    return { errors: [], warnings: v.warnings, applied: await this.pushAll() };
  }

  /** Surveille le fichier: une modification (à la main, git pull…) est validée puis appliquée à toutes les machines. */
  watch(everyMs = 2000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      let m = 0; try { m = existsSync(this.file) ? statSync(this.file).mtimeMs : 0; } catch { /* ignoré */ }
      if (m === this.mtime) return;
      const before = this.cur.errors.length;
      this.reload();
      this.log(this.cur.errors.length ? `mcp.yml modifié mais invalide: ${this.cur.errors[0]}` : 'mcp.yml modifié: application sur les machines');
      if (!this.cur.errors.length || before) void this.pushAll();
    }, everyMs);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** Pour l'écran « Connexions »: la config voulue + ce que chaque machine en a vraiment retenu. */
  overview() {
    const nodes = this.getNodes().map(n => {
      const st = this.nodeState(n.id); const want = this.expected(n.id);
      return {
        id: n.id, expected: Object.keys(want.servers), hash: st?.hash ?? null, wanted_hash: want.hash,
        state: !st ? 'unknown' : st.error ? 'error' : st.hash === want.hash ? 'synced' : 'drift',
        servers: st?.servers ?? {}, env_missing: st?.env_missing ?? [], applied_at: st?.applied_at ?? null, error: st?.error ?? null, checked_at: st?.checked_at ?? null,
      };
    });
    return { exists: this.cur.exists, valid: this.valid, errors: this.cur.errors, warnings: this.cur.warnings, yaml: this.cur.yaml, servers: this.cur.servers, nodes };
  }
}

/** Serveurs MCP prêts à l'emploi (page Réglages du projet → Outils & MCP). Chaque machine doit encore les autoriser dans
 *  ~/hub/mcp.allow (ligne indiquée dans « allow »): elle garde le dernier mot. */
export const MCP_CATALOG: Record<string, { label: string; note: string; allow: string; needs?: string; server: McpServer }> = {
  xcode: { label: 'Xcode (XcodeBuildMCP)', note: 'compiler, lancer et tester une app iOS ou macOS dans le simulateur', allow: 'xcode cmd npx', needs: 'un Mac avec Xcode et Node.js', server: { command: 'npx', args: ['-y', 'xcodebuildmcp@2.7.0', 'mcp'] } },   // 2.x: serveur MCP seulement avec « mcp »
  'ios-sim': { label: 'Simulateur iOS', note: 'démarrer un simulateur, installer l\'app, toucher l\'écran, faire des captures', allow: 'ios-sim cmd npx', needs: 'un Mac avec Xcode et Node.js', server: { command: 'npx', args: ['-y', 'ios-simulator-mcp@2.2.1'] } },
  playwright: { label: 'Navigateur (Playwright)', note: 'ouvrir et tester l\'application dans un navigateur', allow: 'playwright cmd npx', needs: 'Node.js', server: { command: 'npx', args: ['-y', '@playwright/mcp@0.0.87'] } },
  context7: { label: 'Documentation à jour (Context7)', note: 'la documentation récente des bibliothèques utilisées', allow: 'context7 cmd npx', needs: 'Node.js', server: { command: 'npx', args: ['-y', '@upstash/context7-mcp@4.9.14'] } },
};

export const mcpTemplate = (servers: Record<string, McpServer> = { brains: { preset: 'brains', default: true } }) =>
  `# Config MCP — faite une fois ici, appliquée automatiquement sur toutes les machines par le hub.\n# Aucun secret: seulement des références \${NOM}, résolues avec ~/hub/mcp.env sur chaque machine.\n${yamlStringify({ version: 1, servers })}`;
