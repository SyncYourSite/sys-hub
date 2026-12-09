#!/usr/bin/env node
// Serveur MCP « brains »: accès en LECTURE SEULE aux Brains de cette machine (BRAINS_HOME).
// Protocole: JSON-RPC 2.0 sur stdio, un message JSON par ligne. Aucune dépendance, aucun accès réseau, aucune écriture.
// Les agents lisent les Brains par ici; seul l'humain (ou le hub, après validation humaine) les modifie.
import { createInterface } from 'node:readline';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const ROOT_RAW = resolve(process.env.BRAINS_HOME || join(homedir(), 'brains'));
const MAX_FILE = 200_000;          // octets lus par fichier
const MAX_RESULTS = 20;
const TEXT_EXT = /\.(md|markdown|ya?ml|json|txt)$/i;
const SKIP_DIR = new Set(['.git', 'node_modules', '.hub']);

let ROOT = ROOT_RAW;
try { ROOT = realpathSync(ROOT_RAW); } catch { /* BRAINS_HOME absent: les outils répondront par une erreur claire */ }

/** Résout un chemin relatif aux Brains. Refuse: absolu, `..`, `.git`, liens sortants, fichiers non texte. */
function safe(rel, { dir = false } = {}) {
  if (typeof rel !== 'string') throw new Error('chemin attendu (texte)');
  if (rel.includes('\0')) throw new Error('chemin invalide');
  const clean = rel.replace(/^\/+/, '');
  const abs = resolve(ROOT, clean);
  const real = (() => { try { return realpathSync(abs); } catch { throw new Error(`introuvable: ${clean || '.'}`); } })();
  if (real !== ROOT && !real.startsWith(ROOT + sep)) throw new Error('chemin hors des Brains');
  const parts = relative(ROOT, real).split(sep);
  if (parts.some(p => SKIP_DIR.has(p))) throw new Error('chemin interdit');
  const st = statSync(real);
  if (dir) { if (!st.isDirectory()) throw new Error('ce n\'est pas un dossier'); }
  else {
    if (!st.isFile()) throw new Error('ce n\'est pas un fichier');
    if (!TEXT_EXT.test(real)) throw new Error('type de fichier non lisible (md, yml, json, txt seulement)');
  }
  return real;
}

function* walk(dir, depth = 0) {
  if (depth > 8) return;
  let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (SKIP_DIR.has(e.name) || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, depth + 1);
    else if (e.isFile() && TEXT_EXT.test(e.name)) yield p;
  }
}

const TOOLS = {
  brains_list: {
    description: 'Liste le contenu d\'un dossier des Brains (relatif à la racine). Sans argument: la racine.',
    inputSchema: { type: 'object', properties: { dir: { type: 'string', description: 'Dossier relatif, ex. "projects/demo"' } } },
    run({ dir = '' }) {
      const real = safe(String(dir), { dir: true });
      const out = readdirSync(real, { withFileTypes: true })
        .filter(e => !SKIP_DIR.has(e.name) && !e.name.startsWith('.') && (e.isDirectory() || (e.isFile() && TEXT_EXT.test(e.name))))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(e => (e.isDirectory() ? `${e.name}/` : e.name));
      return out.length ? out.join('\n') : '(vide)';
    },
  },
  brains_read: {
    description: 'Lit un fichier texte des Brains (md, yml, json, txt), 200 Ko maximum.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Chemin relatif, ex. "projects/demo/README.md"' } }, required: ['path'] },
    run({ path }) {
      const real = safe(String(path));
      const buf = readFileSync(real);
      const text = buf.subarray(0, MAX_FILE).toString('utf8');
      return buf.length > MAX_FILE ? `${text}\n\n[… tronqué: ${buf.length} octets au total]` : text;
    },
  },
  brains_search: {
    description: 'Recherche plein texte (insensible à la casse) dans tous les fichiers texte des Brains. Rend chemin + extrait.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: MAX_RESULTS } }, required: ['query'] },
    run({ query, limit = 10 }) {
      const words = String(query).toLowerCase().split(/\s+/).filter(w => w.length > 1).slice(0, 8);
      if (!words.length) throw new Error('requête vide');
      const hits = [];
      for (const f of walk(ROOT)) {
        let text; try { text = readFileSync(f, 'utf8'); } catch { continue; }
        if (text.length > 2_000_000) continue;
        const low = text.toLowerCase();
        if (!words.every(w => low.includes(w))) continue;
        const score = words.reduce((s, w) => s + low.split(w).length - 1, 0);
        const i = low.indexOf(words[0]);
        const start = Math.max(0, i - 80);
        hits.push({ path: relative(ROOT, f), score, excerpt: text.slice(start, i + 160).replace(/\s+/g, ' ').trim() });
      }
      hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      const n = Math.min(Math.max(1, Number(limit) || 10), MAX_RESULTS);
      if (!hits.length) return 'aucun résultat';
      return hits.slice(0, n).map(h => `${h.path}\n  …${h.excerpt}…`).join('\n');
    },
  },
};

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function handle(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg && 'id' in msg) fail(msg.id ?? null, -32600, 'requête invalide');
    return;
  }
  const { id, method, params } = msg;
  const isNotification = !('id' in msg);
  switch (method) {
    case 'initialize': {
      const want = params?.protocolVersion;
      return ok(id, {
        protocolVersion: SUPPORTED.includes(want) ? want : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'brains', version: '0.2.0' },
        instructions: 'Accès en lecture seule aux Brains (contexte des projets). Les écrire est interdit aux agents.',
      });
    }
    case 'notifications/initialized': case 'notifications/cancelled': return;
    case 'ping': return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS[params?.name];
      if (!tool) return fail(id, -32602, `outil inconnu: ${String(params?.name).slice(0, 60)}`);
      try {
        if (!existsSync(ROOT)) throw new Error('Brains introuvables sur cette machine (BRAINS_HOME)');
        const text = tool.run(params?.arguments && typeof params.arguments === 'object' ? params.arguments : {});
        return ok(id, { content: [{ type: 'text', text }] });
      } catch (e) {
        return ok(id, { content: [{ type: 'text', text: `Erreur: ${e.message}` }], isError: true });
      }
    }
    default:
      if (!isNotification) fail(id, -32601, `méthode inconnue: ${method.slice(0, 60)}`);
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'JSON invalide'); }
  if (Array.isArray(msg)) return fail(null, -32600, 'les lots ne sont pas gérés');
  try { handle(msg); } catch (e) { fail(msg?.id ?? null, -32603, `erreur interne: ${e.message}`); }
});
