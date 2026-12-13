export type RunState =
  | 'pending' | 'starting' | 'running' | 'done' | 'failed' | 'lost' | 'cancelled' | 'waiting_human';

export interface LocalNodeConf {
  hub_home: string; work_home: string; brains_home: string;
  path_prepend?: string; env?: Record<string, string>;
}

export interface NodeConf {
  id: string;
  host?: string; ssh_port?: number; user?: string; key?: string; admin_user?: string;
  caps: string[];
  max_parallel: number;
  local?: LocalNodeConf;            // transport local (tests, démo): exécute entry.sh sur cette machine
}

export interface TaskSpec {
  kind?: 'agent' | 'script';
  repo: string; branch: string; base?: string;
  role?: string; script?: string;
  prompt?: string;
  allowedTools?: string[]; mcp?: string[];
  resume?: string; wt_of?: string; detach?: boolean;
  /** Arguments d'un script (ex: branches à fusionner), validés sur la machine. */
  args?: string[];
  /** Propriétaire des conteneurs Docker de la session (VM partagée): l'id du workflow, sinon celui de la session. */
  owner?: string;
  /** Navigateur de test demandé par l'étape; le hub le démarre sur la VM Docker et donne son conteneur (browser_container). */
  browser?: boolean; browser_container?: string;
  /** Modèle Claude de la session (alias « sonnet », « opus », « haiku »… ou nom complet). Absent: celui du compte. */
  model?: string;
  /** Reprise du même passage (autorisation, réponse, discussion, relance d'une étape bloquée): le verdict déjà écrit est gardé. */
  continue?: boolean;
}

export interface RunRow {
  id: string; pipeline_run_id: string | null; step_id: string | null; node_id: string | null; cap: string | null;
  repo: string; branch: string; role: string | null; state: RunState;
  session_id: string | null; exit_code: number | null; parent_run_id: string | null; resolved_by: string | null;
  wt_owner: string | null; question: string | null; waiting_for: string | null;
  task: string; stream_offset: number; cost_usd: number | null; result_text: string | null; denials: string | null;
  cancelling: number; interrupting: number; on_denied: string; note: string | null; handled: number; purpose: string | null; err_offset: number;
  created_at: number; finished_at: number | null;
}

export interface FeedItem {
  kind: 'text' | 'tool' | 'tool_result' | 'denied' | 'final' | 'system' | 'raw' | 'error' | 'agent' | 'agent_end';
  text: string;
  meta?: Record<string, unknown>;
}

export interface Denial { tool: string; rule: string; input?: unknown }
export interface Question { question: string; options?: string[]; context?: string }
