// Espaces de travail: le dossier isolé (worktree Git) où une session travaille sur une machine. Une étape, ses reprises
// (réponse, boucle, discussion) partagent le même espace; chaque étape d'un workflow a le sien. Vue « infrastructure ».
import type { Db } from './db.ts';
import type { RunRow, TaskSpec } from './types.ts';

const ACTIVE = ['pending', 'starting', 'running', 'waiting_human'];
type Row = RunRow & { purpose: string | null; cleaned_at: number | null };

export interface Workspace {
  id: string; node: string | null; repo: string | null; branch: string | null; step: string | null; role: string | null;
  kind: 'agent' | 'script'; purpose: string | null; pipelineRunId: string | null; pipeline: string | null;
  state: 'actif' | 'prêt' | 'supprimé' | 'jamais créé'; sessions: number; runState: string; commands: number; lastCommand: string | null;
  createdAt: number; usedAt: number; path: string; cost: number;
  /** les passages dans cet espace (le premier, puis les reprises: réponse, boucle, discussion), du plus ancien au plus récent */
  passes: { id: string; state: string; at: number; end: number | null }[];
  /** les dernières commandes de l'agent (3 au plus, la plus récente en dernier) */
  recent: string[];
}

/** Commandes Bash lancées par l'agent dans cet espace (lu dans le flux stream-json enregistré). */
function bashCommands(db: Db, ids: string[]): string[] {
  if (!ids.length) return [];
  const rows = db.all<{ json: string }>(`SELECT json FROM run_events WHERE run_id IN (${ids.map(() => '?').join(',')}) AND json LIKE '%"Bash"%' ORDER BY ts, seq`, ...ids);
  const out: string[] = [];
  for (const r of rows) {
    try {
      const j = JSON.parse(r.json);
      if (j.type !== 'assistant' || j.parent_tool_use_id) continue;
      for (const c of j.message?.content ?? []) if (c?.type === 'tool_use' && c.name === 'Bash' && typeof c.input?.command === 'string') out.push(c.input.command.slice(0, 300));
    } catch { /* ligne illisible: ignorée */ }
  }
  return out;
}

export function listWorkspaces(db: Db, limit = 60): Workspace[] {
  const rows = db.all<Row>('SELECT * FROM runs ORDER BY created_at DESC LIMIT 600');
  const groups = new Map<string, Row[]>();
  for (const r of rows) { const k = r.wt_owner ?? r.id; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(r); }
  // dossiers réellement présents sur chaque machine (dernier contrôle de santé), pour ne pas afficher d'espace fantôme
  const onDisk = new Map<string, Set<string>>();
  for (const n of db.all<{ id: string; last_health: string | null }>('SELECT id, last_health FROM nodes')) {
    try { const hl = JSON.parse(n.last_health ?? '{}'); if (Array.isArray(hl.wt_ids)) onDisk.set(n.id, new Set(hl.wt_ids)); } catch { /* santé illisible */ }
  }
  const pipes = new Map(db.all<{ id: string; pipeline: string }>('SELECT id, pipeline FROM pipeline_runs').map(p => [p.id, p.pipeline]));
  const out: Workspace[] = [];
  for (const [id, list] of groups) {
    list.sort((a, b) => a.created_at - b.created_at);
    const root = list.find(r => r.id === id) ?? list[0]!; const last = list[list.length - 1]!;
    let task: TaskSpec | null = null; try { task = JSON.parse(root.task) as TaskSpec; } catch { /* tâche illisible */ }
    const cmds = bashCommands(db, list.map(r => r.id));
    const lastEv = db.get<{ ts: number }>(`SELECT MAX(ts) ts FROM run_events WHERE run_id IN (${list.map(() => '?').join(',')})`, ...list.map(r => r.id))?.ts ?? 0;
    out.push({
      id, node: root.node_id, repo: root.repo, branch: root.branch, step: root.step_id, role: root.role,
      kind: (task?.kind ?? 'agent') === 'script' ? 'script' : 'agent', purpose: root.purpose, pipelineRunId: root.pipeline_run_id,
      pipeline: root.pipeline_run_id ? pipes.get(root.pipeline_run_id) ?? null : null,
      state: list.some(r => ACTIVE.includes(r.state)) ? 'actif' : root.cleaned_at ? 'supprimé'
        : root.node_id && onDisk.has(root.node_id) && !onDisk.get(root.node_id)!.has(id) ? (root.session_id || cmds.length || last.state === 'done' ? 'supprimé' : 'jamais créé') : 'prêt',
      sessions: list.length, runState: last.state, commands: cmds.length, lastCommand: cmds[cmds.length - 1] ?? null,
      createdAt: root.created_at, usedAt: Math.max(lastEv, ...list.map(r => r.finished_at ?? r.created_at)),
      path: `~/work/.wt/${id}`, cost: list.reduce((s, r) => s + (r.cost_usd ?? 0), 0),
      passes: list.slice(-12).map(r => ({ id: r.id, state: r.state, at: r.created_at, end: r.finished_at ?? null })), recent: cmds.slice(-3),
    });
  }
  return out.sort((a, b) => b.usedAt - a.usedAt).slice(0, limit);
}
