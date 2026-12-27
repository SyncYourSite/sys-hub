import type { Denial, FeedItem } from './types.ts';

// Format stream-json de Claude Code: HYPOTHÈSE basée sur la doc (messages system/assistant/user/result).
// Les événements inconnus sont affichés en "raw" plutôt que perdus. À valider avec le vrai flux (voir README).

export interface ParsedLine { type: string; json?: any; raw: string }

export function parseLine(line: string): ParsedLine {
  try {
    const j = JSON.parse(line);
    if (j && typeof j === 'object') {
      const t = typeof j.type === 'string' ? j.type : 'json';
      return { type: j.subtype ? `${t}/${j.subtype}` : t, json: j, raw: line };
    }
  } catch { /* ligne non JSON (sortie d'un script, par exemple) */ }
  return { type: 'raw', raw: line };
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

export function toolSummary(name: string, input: any): string {
  const i = input && typeof input === 'object' ? input : {};
  if (name === 'Bash') return `Bash ${clip(String(i.command ?? ''), 200)}`;
  const path = i.file_path ?? i.path ?? i.notebook_path;
  if (path) return `${name} ${path}`;
  if (i.pattern) return `${name} ${clip(String(i.pattern), 120)}`;
  if (i.url) return `${name} ${clip(String(i.url), 160)}`;
  if (i.query) return `${name} ${clip(String(i.query), 160)}`;
  const s = JSON.stringify(i);
  return s === '{}' ? name : `${name} ${clip(s, 160)}`;
}

export function ruleFor(tool: string, input: any): string {
  const i = input && typeof input === 'object' ? input : {};
  if (tool === 'Bash' && i.command) return `Bash(${String(i.command)})`;
  const path = i.file_path ?? i.path;
  if (path && /^(Edit|Write|Read|MultiEdit|NotebookEdit)$/.test(tool)) return `${tool}(${path})`;
  return tool;
}

export function denialFrom(j: any): Denial | null {
  const tool = j?.tool_name ?? j?.tool ?? j?.name;
  if (typeof tool !== 'string') return null;
  const input = j.tool_input ?? j.input;
  return { tool, rule: ruleFor(tool, input), input };
}

function blocksText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => (typeof c === 'string' ? c : c?.text ?? '')).join('\n');
  return '';
}

// ---- console façon Claude Code: assez de détail pour redessiner un diff, une commande, un sous-agent ----
// Les sous-agents (outil Agent, anciennement Task) émettent leurs messages avec parent_tool_use_id = l'appel qui les a lancés;
// task_started / task_notification les encadrent (y compris en arrière-plan). Tout reste plafonné: c'est un affichage.
const CAP = 6000;
const cap = (v: unknown, n = CAP) => (typeof v === 'string' ? clip(v, n) : undefined);
export const isAgentTool = (name: string, input: any) => name === 'Agent' || name === 'Task' || (!!input && typeof input === 'object' && typeof input.subagent_type === 'string');
function consoleInput(name: string, input: any): Record<string, unknown> | undefined {
  const i = input && typeof input === 'object' ? input : {};
  if (isAgentTool(name, i)) return { description: cap(i.description, 200), subagent_type: cap(i.subagent_type, 80), prompt: cap(i.prompt, 1500), background: i.run_in_background === true || undefined };
  switch (name) {
    case 'Bash': return { command: cap(i.command, 2000), description: cap(i.description, 200) };
    case 'Edit': return { file_path: cap(i.file_path, 500), old_string: cap(i.old_string), new_string: cap(i.new_string), replace_all: i.replace_all === true || undefined };
    case 'MultiEdit': return { file_path: cap(i.file_path, 500), edits: Array.isArray(i.edits) ? i.edits.slice(0, 20).map((e: any) => ({ old_string: cap(e?.old_string, 2000), new_string: cap(e?.new_string, 2000) })) : [] };
    case 'Write': return { file_path: cap(i.file_path, 500), content: cap(i.content), lines: typeof i.content === 'string' ? i.content.split('\n').length : undefined };
    case 'Read': return { file_path: cap(i.file_path, 500), offset: i.offset, limit: i.limit };
    case 'TodoWrite': return { todos: Array.isArray(i.todos) ? i.todos.slice(0, 30).map((t: any) => ({ content: cap(t?.content, 200), status: cap(t?.status, 20) })) : [] };
    default: return undefined;
  }
}
type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };
function patchOf(r: any): Hunk[] | undefined {
  const sp = r && typeof r === 'object' ? r.structuredPatch : undefined;
  if (!Array.isArray(sp) || !sp.length) return undefined;
  let budget = 400; const out: Hunk[] = [];
  for (const h of sp.slice(0, 30)) {
    if (!h || !Array.isArray(h.lines) || budget <= 0) break;
    const lines = h.lines.slice(0, budget).map((l: unknown) => clip(String(l), 400)); budget -= lines.length;
    out.push({ oldStart: Number(h.oldStart) || 0, oldLines: Number(h.oldLines) || 0, newStart: Number(h.newStart) || 0, newLines: Number(h.newLines) || 0, lines });
  }
  return out;
}
/** Pourquoi une session a fini en erreur, d'après son message « result » (texte de l'erreur, ou liste errors). */
const why = (j: any) => {
  const t = (typeof j.result === 'string' && j.result.trim()) || (Array.isArray(j.errors) ? j.errors.filter((e: unknown) => typeof e === 'string').join(' ; ').trim() : '');
  return t ? ` : ${clip(t, 600)}` : '';
};
const withParent = (j: any, m: Record<string, unknown> = {}) => (typeof j?.parent_tool_use_id === 'string' && j.parent_tool_use_id ? { ...m, parent: j.parent_tool_use_id } : m);

export function toFeed(p: ParsedLine): FeedItem[] {
  const j = p.json;
  if (!j) return [{ kind: 'raw', text: clip(p.raw, 2000) }];
  switch (j.type) {
    case 'system': {
      if (j.subtype === 'init') return [{ kind: 'system', text: `session ${j.session_id ?? '?'} démarrée${j.permissionMode === 'auto' ? ' en mode auto' : ''}`, meta: { model: typeof j.model === 'string' ? j.model : undefined } }];
      if (j.subtype === 'permission_denied') {
        const d = denialFrom(j);
        // claude ne donne ici que l'outil et un message: la commande y est écrite, sinon le message dit pourquoi
        const cmd = d && d.input === undefined && typeof j.message === 'string' ? /with command ([\s\S]+) has been denied/.exec(j.message)?.[1] : undefined;
        const rule = d && cmd ? ruleFor(d.tool, { command: cmd }) : d?.rule;
        const says = d && d.input === undefined && !cmd && typeof j.message === 'string' ? ` (${clip(j.message, 400)})` : '';
        return [{ kind: 'denied', text: rule ? `Autorisation refusée: ${rule}${says}` : 'Autorisation refusée', meta: withParent(j, rule ? { rule } : {}) }];
      }
      if (j.subtype === 'api_retry') {
        return [{ kind: 'system', text: `Nouvelle tentative API (${j.error ?? 'erreur'}, essai ${j.attempt ?? '?'})`, meta: { error: j.error } }];
      }
      if (j.subtype === 'task_started' && typeof j.tool_use_id === 'string') {
        return [{ kind: 'agent', text: `sous-agent ${j.subagent_type ?? ''} lancé: ${j.description ?? ''}`.trim(), meta: { id: j.tool_use_id, task: j.task_id, description: cap(j.description, 200), subagent_type: cap(j.subagent_type, 80), background: j.is_backgrounded === true || undefined } }];
      }
      if (j.subtype === 'task_notification' && typeof j.tool_use_id === 'string') {
        return [{ kind: 'agent_end', text: `sous-agent ${j.status ?? 'terminé'}${j.summary ? `: ${clip(String(j.summary), 300)}` : ''}`, meta: { id: j.tool_use_id, status: cap(j.status, 40), summary: cap(j.summary, 2000) } }];
      }
      if (typeof j.subtype === 'string' && j.subtype.startsWith('task_')) return [];   // progression des tâches: déjà résumée par les messages du sous-agent
      return [{ kind: 'system', text: p.type }];
    }
    case 'assistant': {
      const out: FeedItem[] = [];
      const content = j.message?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type === 'text' && b.text) out.push({ kind: 'text', text: String(b.text), meta: withParent(j) });
          else if (b?.type === 'tool_use') {
            const name = String(b.name);
            out.push({ kind: 'tool', text: toolSummary(name, b.input), meta: withParent(j, { tool: name, id: typeof b.id === 'string' ? b.id : undefined, input: consoleInput(name, b.input), agent: isAgentTool(name, b.input) || undefined }) });
          }
        }
      } else if (typeof content === 'string' && content) out.push({ kind: 'text', text: content, meta: withParent(j) });
      return out;
    }
    case 'user': {
      const out: FeedItem[] = [];
      const content = j.message?.content;
      if (Array.isArray(content)) {
        let first = true;
        for (const b of content) {
          if (b?.type === 'tool_result') {
            const full = blocksText(b.content);
            out.push({ kind: 'tool_result', text: clip(full, 2000), meta: withParent(j, { error: !!b.is_error, id: typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined, lines: full ? full.split('\n').length : 0, patch: first ? patchOf(j.tool_use_result) : undefined }) });
            first = false;
          }
        }
      }
      return out;
    }
    case 'result': {
      const cost = typeof j.total_cost_usd === 'number' ? ` · ${j.total_cost_usd.toFixed(4)} $` : '';
      return [{ kind: j.is_error ? 'error' : 'final', text: `${j.is_error ? `Terminé avec erreur${why(j)}` : 'Terminé'}${cost}`, meta: { cost: j.total_cost_usd } }];
    }
    case 'rate_limit_event': {
      const i = j.rate_limit_info ?? {}; if (!i.status || i.status === 'allowed') return [];
      const at = typeof i.resetsAt === 'number' ? new Date(i.resetsAt * (i.resetsAt < 1e12 ? 1000 : 1)).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' }) : '';
      return [{ kind: 'system', text: `Limite d'usage Claude ${i.status === 'rejected' ? 'atteinte' : 'bientôt atteinte'}${at ? ` (réinitialisation à ${at})` : ''}` }];
    }
    default:
      // événement JSON d'un type inconnu: une ligne courte (son type), pas le JSON entier; la ligne brute reste en base
      return typeof j.type === 'string' ? [{ kind: 'system', text: `événement Claude Code « ${clip(j.type, 60)} »` }] : [{ kind: 'raw', text: clip(p.raw, 600) }];
  }
}

export interface Meta {
  sessionId?: string; costUsd?: number; resultText?: string; denials: Denial[]; rateLimited: boolean;
  /** Taille du contexte du fil principal au dernier message de l'agent du lot (sous-agents exclus). */
  ctxTokens?: number;
  /** Mode de permissions dans lequel la session a vraiment démarré (default, auto…). */
  permissionMode?: string;
  /** Modèle exact de la session (« claude-opus-5-5 »): dit à son démarrage, puis par chaque message du fil principal. */
  model?: string;
}

/** Contexte du fil principal d'après l'usage d'un message assistant: entrée + cache (créé et lu) + sortie, en jetons.
 *  null pour un sous-agent (parent_tool_use_id), un message sans usage ou un usage vide (message synthétique). */
export function ctxTokensOf(j: any): number | null {
  if (j?.type !== 'assistant' || j.parent_tool_use_id) return null;
  const u = j.message?.usage; if (!u || typeof u !== 'object') return null;
  const n = (k: string) => (typeof u[k] === 'number' && Number.isFinite(u[k]) && u[k] > 0 ? u[k] : 0);
  const total = Math.round(n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens') + n('output_tokens'));
  return total > 0 ? total : null;
}

export function metaFrom(p: ParsedLine, acc: Meta): void {
  const j = p.json;
  if (!j) return;
  const ctx = ctxTokensOf(j); if (ctx !== null) acc.ctxTokens = ctx;      // le dernier du lot l'emporte
  if (j.type === 'system' && j.subtype === 'init' && j.session_id) acc.sessionId = j.session_id;
  if (j.type === 'system' && j.subtype === 'init' && typeof j.permissionMode === 'string') acc.permissionMode = j.permissionMode;
  // le nom court demandé (« opus ») devient une version exacte sur la machine; claude peut aussi en changer en route (modèle indisponible)
  const mod = j.type === 'system' && j.subtype === 'init' ? j.model : j.type === 'assistant' && !j.parent_tool_use_id ? j.message?.model : undefined;
  if (typeof mod === 'string' && /^claude-[a-z0-9.\[\]-]{1,80}$/.test(mod)) acc.model = mod;
  if (j.type === 'system' && j.subtype === 'permission_denied') {
    // sans l'action refusée (claude ne la redonne qu'à la fin, dans « result »): rien à noter, la règle serait l'outil entier
    // (« Bash »), et l'autoriser donnerait toutes les commandes
    const d = denialFrom(j); if (d && d.input !== undefined) acc.denials.push(d);
  }
  if (j.type === 'system' && j.subtype === 'api_retry' && j.error === 'rate_limit') acc.rateLimited = true;
  if (j.type === 'result') {
    if (j.session_id) acc.sessionId = j.session_id;
    if (typeof j.total_cost_usd === 'number') acc.costUsd = j.total_cost_usd;
    if (typeof j.result === 'string') acc.resultText = j.result;
    if (Array.isArray(j.permission_denials)) for (const x of j.permission_denials) { const d = denialFrom(x); if (d) acc.denials.push(d); }
  }
}
