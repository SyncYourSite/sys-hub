#!/usr/bin/env node
// Serveur MCP « hub », pour le chat Claude de VS Code seulement (HUB_VSCODE_CHAT=1, posé par vscode-claude.sh): lancer un
// workflow depuis le chat. La machine ne peut pas joindre le hub (par conception): la demande est déposée dans
// $HUB_HOME/requests/, le hub la relève et lance le workflow (avec les étapes choisies dans son interface).
// Protocole: JSON-RPC 2.0 sur stdio, un message par ligne. Aucune dépendance, aucun accès réseau.
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const HUB = resolve(process.env.HUB_HOME || join(homedir(), 'hub'));
const BRAINS = resolve(process.env.BRAINS_HOME || join(homedir(), 'brains'));
const CHAT = process.env.HUB_VSCODE_CHAT === '1';

/** Workflows des Brains: projects/<projet>/pipelines/<fichier>.yml -> « projet/fichier.yml » (+ nom et étapes, lus simplement). */
function workflows() {
  const root = join(BRAINS, 'projects'); const out = [];
  if (!existsSync(root)) return out;
  for (const p of readdirSync(root)) {
    const d = join(root, p, 'pipelines'); if (!/^[\w.-]+$/.test(p) || !existsSync(d)) continue;
    for (const f of readdirSync(d)) {
      if (!/^[\w.-]+\.ya?ml$/.test(f)) continue;
      let txt = ''; try { txt = readFileSync(join(d, f), 'utf8').slice(0, 200_000); } catch { continue; }
      const name = /^name:\s*["']?([\w.-]+)/m.exec(txt)?.[1] ?? f.replace(/\.ya?ml$/, '');
      // les étapes: seulement la section « steps: » (les flèches « edges: » ont aussi des id)
      const sec = /^steps:\s*\n([\s\S]*?)(?=^\S)/m.exec(`${txt}\n_end:`)?.[1] ?? '';
      const steps = [...sec.matchAll(/^\s*-\s*(?:\{\s*)?id:\s*["']?([\w-]+)/gm)].map(m => m[1]);
      out.push({ id: `${p}/${f}`, name, steps });
    }
  }
  return out;
}

const TOOLS = {
  workflows: {
    description: 'Liste les workflows du hub (identifiant « projet/fichier.yml », nom, étapes). À utiliser avant lancer_workflow.',
    inputSchema: { type: 'object', properties: {} },
    run() {
      const list = workflows();
      return list.length ? list.map(w => `- ${w.id} (« ${w.name} ») : ${w.steps.join(' → ')}`).join('\n') : 'Aucun workflow dans les Brains de cette machine.';
    },
  },
  lancer_workflow: {
    description: 'Lance un workflow du hub avec une tâche (ce que l\'humain demande). Les étapes à sauter sont celles choisies dans l\'interface du hub, sauf si « sauter » est donné. Le hub démarre le workflow quelques secondes plus tard; on le suit dans le hub (onglet VS Code, en haut).',
    inputSchema: {
      type: 'object', required: ['tache'],
      properties: {
        workflow: { type: 'string', description: 'Identifiant « projet/fichier.yml » (voir l\'outil workflows). Facultatif s\'il n\'y en a qu\'un.' },
        tache: { type: 'string', description: 'La tâche, rédigée clairement (ce qu\'il faut faire, critères de réussite).' },
        sauter: { type: 'array', items: { type: 'string' }, description: 'Étapes à sauter (facultatif).' },
      },
    },
    run({ workflow, tache, sauter }) {
      if (!CHAT) throw new Error('outil réservé au chat Claude de VS Code (pas aux agents des workflows)');
      const task = String(tache ?? '').trim();
      if (task.length < 3 || task.length > 8000) throw new Error('tâche vide ou trop longue (8000 caractères au plus)');
      const list = workflows();
      const w = workflow ? list.find(x => x.id === workflow || x.name === workflow) : (list.length === 1 ? list[0] : null);
      if (!w) throw new Error(workflow ? `workflow inconnu: ${String(workflow).slice(0, 80)} (voir l'outil workflows)` : 'plusieurs workflows: précise lequel (outil workflows)');
      const skip = Array.isArray(sauter) ? sauter.map(String).filter(s => /^[\w-]{1,64}$/.test(s)).slice(0, 50) : undefined;
      if (skip?.some(s => !w.steps.includes(s))) throw new Error(`étape inconnue dans « sauter » (étapes: ${w.steps.join(', ')})`);
      const dir = join(HUB, 'requests'); mkdirSync(dir, { recursive: true, mode: 0o700 });
      const id = `${Date.now()}-${randomBytes(4).toString('hex')}`;
      const tmp = join(dir, `.${id}.tmp`);
      writeFileSync(tmp, JSON.stringify({ kind: 'launch', pipeline: w.id, task, ...(skip ? { skip } : {}), at: new Date().toISOString() }), { mode: 0o600 });
      renameSync(tmp, join(dir, `${id}.json`));            // dépôt atomique: le hub ne lit jamais un fichier à moitié écrit
      return `Demande envoyée au hub : le workflow « ${w.name} » (${w.id}) démarre dans quelques secondes${skip?.length ? `, sans ${skip.join(', ')}` : ''}. L'humain le suit dans le hub (onglet VS Code, en haut).`;
    },
  },
};

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function handle(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') { if (msg && 'id' in msg) fail(msg.id ?? null, -32600, 'requête invalide'); return; }
  const { id, method, params } = msg; const isNotification = !('id' in msg);
  switch (method) {
    case 'initialize': {
      const want = params?.protocolVersion;
      return ok(id, { protocolVersion: SUPPORTED.includes(want) ? want : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'hub', version: '0.1.0' },
        instructions: 'Outils du hub sys-hub: lister les workflows et en lancer un avec une tâche, quand l\'humain le demande.' });
    }
    case 'notifications/initialized': case 'notifications/cancelled': return;
    case 'ping': return ok(id, {});
    case 'tools/list': return ok(id, { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS[params?.name];
      if (!tool) return fail(id, -32602, `outil inconnu: ${String(params?.name).slice(0, 60)}`);
      try { return ok(id, { content: [{ type: 'text', text: tool.run(params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}) }] }); }
      catch (e) { return ok(id, { content: [{ type: 'text', text: `Erreur: ${e.message}` }], isError: true }); }
    }
    default: if (!isNotification) fail(id, -32601, `méthode inconnue: ${method.slice(0, 60)}`);
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'JSON invalide'); }
  if (Array.isArray(msg)) return fail(null, -32600, 'les lots ne sont pas gérés');
  try { handle(msg); } catch (e) { fail(msg?.id ?? null, -32603, `erreur interne: ${e.message}`); }
});
