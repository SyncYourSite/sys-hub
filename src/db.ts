import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

type Param = string | number | bigint | null | Uint8Array | undefined;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes(
  id TEXT PRIMARY KEY, state TEXT DEFAULT 'unknown', paused INT DEFAULT 0,
  claude_version TEXT, claude_login TEXT DEFAULT 'unknown', last_health TEXT,
  last_seen INT, last_deep_check INT);
CREATE TABLE IF NOT EXISTS runs(
  id TEXT PRIMARY KEY, pipeline_run_id TEXT, step_id TEXT, node_id TEXT, cap TEXT,
  repo TEXT, branch TEXT, role TEXT, state TEXT, session_id TEXT, exit_code INT,
  parent_run_id TEXT, resolved_by TEXT, wt_owner TEXT, question TEXT, waiting_for TEXT,
  task TEXT, stream_offset INT DEFAULT 0, cost_usd REAL, result_text TEXT, denials TEXT,
  cancelling INT DEFAULT 0, interrupting INT DEFAULT 0, on_denied TEXT DEFAULT 'pause', note TEXT, handled INT DEFAULT 0,
  created_at INT, finished_at INT);
CREATE INDEX IF NOT EXISTS runs_state ON runs(state);
CREATE INDEX IF NOT EXISTS runs_pipe ON runs(pipeline_run_id);
CREATE TABLE IF NOT EXISTS run_events(
  run_id TEXT, seq INT, ts INT, type TEXT, json TEXT, PRIMARY KEY(run_id, seq));
CREATE TABLE IF NOT EXISTS pipeline_runs(
  id TEXT PRIMARY KEY, pipeline TEXT, spec TEXT, task TEXT, repo TEXT, branch TEXT,
  state TEXT, stuck_reason TEXT, iterations TEXT DEFAULT '{}', fired TEXT DEFAULT '{}',
  worktrees TEXT DEFAULT '{}', step_runs TEXT DEFAULT '{}', created_at INT, finished_at INT);
CREATE TABLE IF NOT EXISTS edge_events(
  pipeline_run_id TEXT, edge_id TEXT, ts INT, from_run TEXT, to_run TEXT, prompt TEXT);
CREATE TABLE IF NOT EXISTS gates(
  id TEXT PRIMARY KEY, pipeline_run_id TEXT, step_id TEXT, state TEXT, decision TEXT, comment TEXT,
  created_at INT, decided_at INT);
CREATE TABLE IF NOT EXISTS approvals(
  id TEXT PRIMARY KEY, run_id TEXT, rule TEXT, tool TEXT, state TEXT, decided_at INT);
CREATE TABLE IF NOT EXISTS brains_links(src TEXT, dst TEXT);
CREATE TABLE IF NOT EXISTS logs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INT, source TEXT, node_id TEXT, run_id TEXT, level TEXT, kind TEXT, text TEXT);
CREATE INDEX IF NOT EXISTS logs_ts ON logs(ts);
CREATE INDEX IF NOT EXISTS logs_node ON logs(node_id, id);
CREATE INDEX IF NOT EXISTS logs_run ON logs(run_id, id);
CREATE TABLE IF NOT EXISTS setup_steps(
  node_id TEXT, step_id TEXT, state TEXT, detail TEXT, output TEXT, data TEXT, updated_at INT, PRIMARY KEY(node_id, step_id));
CREATE TABLE IF NOT EXISTS team_tasks(
  pipeline_run_id TEXT, step_id TEXT, round INT, key TEXT, position INT, title TEXT, details TEXT, ref TEXT, state TEXT,
  agent INT, run_id TEXT, branch TEXT, ext_source TEXT, ext_id TEXT, ext_url TEXT, note TEXT, created_at INT, updated_at INT,
  PRIMARY KEY(pipeline_run_id, step_id, round, key));
CREATE INDEX IF NOT EXISTS team_tasks_run ON team_tasks(run_id);
CREATE TABLE IF NOT EXISTS team_rounds(
  pipeline_run_id TEXT, step_id TEXT, round INT, mission TEXT, state TEXT, merge_run TEXT, created_at INT,
  PRIMARY KEY(pipeline_run_id, step_id, round));
CREATE TABLE IF NOT EXISTS browsers(
  key TEXT PRIMARY KEY, host TEXT NOT NULL, owner TEXT NOT NULL, container TEXT NOT NULL, token TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pipeline_ext(
  pipeline_run_id TEXT, source TEXT, ext_id TEXT, ext_key TEXT, ext_url TEXT, title TEXT,
  PRIMARY KEY(pipeline_run_id, source, ext_id));
CREATE TABLE IF NOT EXISTS proposals(
  id TEXT PRIMARY KEY, kind TEXT, state TEXT, project TEXT, repo TEXT, node_id TEXT, run_id TEXT, goal TEXT,
  payload TEXT, errors TEXT, warnings TEXT, created_at INT, decided_at INT);
`;

/** Colonnes ajoutées après la v0.1: on les ajoute aux bases existantes. */
const MIGRATIONS: [table: string, column: string, ddl: string][] = [
  ['nodes', 'mcp_state', 'TEXT'], ['nodes', 'mcp_hash', 'TEXT'],
  ['runs', 'purpose', 'TEXT'], ['runs', 'err_offset', 'INT DEFAULT 0'], ['gates', 'preview_run', 'TEXT'], ['runs', 'cleaned_at', 'INT'],
  ['pipeline_runs', 'stuck_step', 'TEXT'], ['pipeline_runs', 'skip', 'TEXT'],
];

export class Db {
  raw: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
    this.raw.exec(SCHEMA);
    for (const [table, column, ddl] of MIGRATIONS) {
      const cols = this.raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some(c => c.name === column)) this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
    try { this.raw.exec('CREATE VIRTUAL TABLE IF NOT EXISTS brains_fts USING fts5(path, title, body)'); } catch { /* FTS5 absent */ }
  }
  private clean(p: Param[]): (string | number | bigint | null | Uint8Array)[] {
    return p.map(v => (v === undefined ? null : v));
  }
  run(sql: string, ...p: Param[]) { return this.raw.prepare(sql).run(...this.clean(p)); }
  get<T = Record<string, any>>(sql: string, ...p: Param[]): T | undefined {
    return this.raw.prepare(sql).get(...this.clean(p)) as T | undefined;
  }
  all<T = Record<string, any>>(sql: string, ...p: Param[]): T[] {
    return this.raw.prepare(sql).all(...this.clean(p)) as T[];
  }
  tx<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.raw.exec('COMMIT'); return r; }
    catch (e) { try { this.raw.exec('ROLLBACK'); } catch { /* déjà annulé */ } throw e; }
  }
  close() { try { this.raw.close(); } catch { /* déjà fermée */ } }
}
