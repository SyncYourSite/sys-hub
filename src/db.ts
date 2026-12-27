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
CREATE INDEX IF NOT EXISTS runs_reuse ON runs(repo, node_id, role);
CREATE INDEX IF NOT EXISTS runs_session ON runs(session_id);
CREATE INDEX IF NOT EXISTS runs_parent ON runs(parent_run_id);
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
-- projets supprimés: cachés de la liste; pending = serveurs (JSON) qui ont encore une copie (hors ligne ou en échec)
CREATE TABLE IF NOT EXISTS removed_projects(name TEXT PRIMARY KEY, at INT, pending TEXT);
CREATE TABLE IF NOT EXISTS tasks(
  id TEXT PRIMARY KEY, project TEXT NOT NULL, num INT NOT NULL, title TEXT NOT NULL, description TEXT, status TEXT NOT NULL, priority TEXT,
  parent_id TEXT, team_ref TEXT, pipeline TEXT, pipeline_run_id TEXT, branch TEXT, assignee TEXT, blocked TEXT,
  ext_source TEXT, ext_id TEXT, ext_url TEXT, position REAL, created_at INT, updated_at INT, done_at INT, origin TEXT, deleted_at INT);
CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project, status);
CREATE INDEX IF NOT EXISTS tasks_pr ON tasks(pipeline_run_id);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_team ON tasks(team_ref);
CREATE TABLE IF NOT EXISTS task_runs(
  pipeline_run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, created_at INT);
CREATE TABLE IF NOT EXISTS proposals(
  id TEXT PRIMARY KEY, kind TEXT, state TEXT, project TEXT, repo TEXT, node_id TEXT, run_id TEXT, goal TEXT,
  payload TEXT, errors TEXT, warnings TEXT, created_at INT, decided_at INT);
CREATE TABLE IF NOT EXISTS observations(
  id TEXT PRIMARY KEY, gate_id TEXT NOT NULL, project TEXT, at INT, kind TEXT NOT NULL, message TEXT, detail TEXT, url TEXT,
  count INT DEFAULT 1, shot TEXT, task_id TEXT);
CREATE INDEX IF NOT EXISTS observations_gate ON observations(gate_id, kind, at);
-- mode debug (src/debug.ts): sessions, ce que le hub relève, bugs proposés, discussion avec l'assistant
CREATE TABLE IF NOT EXISTS debug_sessions(
  id TEXT PRIMARY KEY, project TEXT NOT NULL, branch TEXT NOT NULL, state TEXT NOT NULL, node TEXT, host TEXT, app_run TEXT, agent_run TEXT,
  opts TEXT, url TEXT, step TEXT, note TEXT, cursor TEXT, created_at INT, finished_at INT);
CREATE INDEX IF NOT EXISTS debug_sessions_app ON debug_sessions(app_run);
CREATE TABLE IF NOT EXISTS debug_events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, ts INT, kind TEXT, source TEXT, text TEXT, item_id TEXT);
CREATE INDEX IF NOT EXISTS debug_events_session ON debug_events(session_id, kind, seq);
CREATE TABLE IF NOT EXISTS debug_items(
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, at INT, by TEXT, kind TEXT, key TEXT, title TEXT, detail TEXT, url TEXT, shot TEXT,
  count INT DEFAULT 1, state TEXT, task_id TEXT);
CREATE INDEX IF NOT EXISTS debug_items_session ON debug_items(session_id, key);
CREATE TABLE IF NOT EXISTS debug_chat(
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, ts INT, by TEXT, text TEXT);
CREATE INDEX IF NOT EXISTS debug_chat_session ON debug_chat(session_id, id);
CREATE TABLE IF NOT EXISTS task_files(
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, name TEXT, mime TEXT, path TEXT, created_at INT);
CREATE INDEX IF NOT EXISTS task_files_task ON task_files(task_id);
-- images envoyées par l'humain (<data>/uploads/<id>.<ext>); gardées tant que quelque chose les cite: upload_refs
-- (comment, gate, run, debug) ou task_attachments; les autres partent après 24 h
CREATE TABLE IF NOT EXISTS uploads(
  id TEXT PRIMARY KEY, mime TEXT NOT NULL, size INT NOT NULL, sha256 TEXT NOT NULL, name TEXT, created_at INT NOT NULL);
CREATE INDEX IF NOT EXISTS uploads_sha ON uploads(sha256);
CREATE TABLE IF NOT EXISTS upload_refs(
  upload_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, created_at INT, PRIMARY KEY(upload_id, kind, ref));
CREATE INDEX IF NOT EXISTS upload_refs_ref ON upload_refs(kind, ref);
CREATE TABLE IF NOT EXISTS task_attachments(
  task_id TEXT NOT NULL, upload_id TEXT NOT NULL, added_at INT NOT NULL, PRIMARY KEY(task_id, upload_id));
CREATE INDEX IF NOT EXISTS task_attachments_upload ON task_attachments(upload_id);
-- discussion d'une tâche: commentaires (images, où ils ont été envoyés) et historique (statuts, workflow, relecture)
CREATE TABLE IF NOT EXISTS task_comments(
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, ts INT NOT NULL, text TEXT NOT NULL, images TEXT, sent TEXT);
CREATE INDEX IF NOT EXISTS task_comments_task ON task_comments(task_id, ts);
CREATE TABLE IF NOT EXISTS task_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, ts INT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, by TEXT, data TEXT);
CREATE INDEX IF NOT EXISTS task_events_task ON task_events(task_id, ts);
`;

/** Colonnes ajoutées après la v0.1: on les ajoute aux bases existantes. */
const MIGRATIONS: [table: string, column: string, ddl: string][] = [
  ['nodes', 'mcp_state', 'TEXT'], ['nodes', 'mcp_hash', 'TEXT'],
  // la VM Docker où les agents de cette machine lancent leurs conteneurs (accès donné dans Infrastructure); vide: la 1re
  ['nodes', 'docker_vm', 'TEXT'],
  ['runs', 'purpose', 'TEXT'], ['runs', 'err_offset', 'INT DEFAULT 0'], ['gates', 'preview_run', 'TEXT'], ['runs', 'cleaned_at', 'INT'],
  ['pipeline_runs', 'stuck_step', 'TEXT'], ['pipeline_runs', 'skip', 'TEXT'], ['pipeline_runs', 'stuck_entry', 'TEXT'],
  ['tasks', 'origin', 'TEXT'], ['tasks', 'deleted_at', 'INT'],
  // reprise des sessions d'un projet: contexte du fil principal, session continuée (confirmée par le nœud) et contexte repris
  ['runs', 'ctx_tokens', 'INT'], ['runs', 'reused_from', 'TEXT'], ['runs', 'reuse_ctx', 'INT'],
  // images jointes à une décision de relecture (identifiants d'uploads, JSON), et à la manche d'équipe qui la reçoit
  ['gates', 'images', 'TEXT'], ['team_rounds', 'images', 'TEXT'],
  // capture jointe à l'ancienne (observateur): l'upload qui la porte en pièce jointe de la tâche
  ['task_files', 'upload_id', 'TEXT'],
  // images arrivées à une étape qui ne les regarde pas (script, relecture): elles attendent sa fin ou ta décision, puis
  // partent vers l'étape suivante, jusqu'au premier agent. JSON { étape: [identifiants d'uploads] }
  ['pipeline_runs', 'carry', 'TEXT'],
  // branche de base choisie pour ce lancement (une tâche peut en choisir une autre que celle du projet); vide: celle du projet
  ['pipeline_runs', 'base', 'TEXT'],
  ['tasks', 'base', 'TEXT'],
  ['tasks', 'skip', 'TEXT'],
  // branche créée par « Créer la branche » de la tâche: la seule, avec celles des workflows (hub/…), que sa suppression peut emporter
  ['tasks', 'own_branch', 'TEXT'],
  // modèle Claude et niveau d'effort choisis pour une tâche (et son lancement): null, ceux de chaque étape du workflow
  ['tasks', 'model', 'TEXT'], ['tasks', 'effort', 'TEXT'], ['pipeline_runs', 'model', 'TEXT'], ['pipeline_runs', 'effort', 'TEXT'],
  // connaissance du projet proposée par une étape « knowledge: true », en attente de la relecture humaine qui la suit
  ['pipeline_runs', 'knowledge', 'TEXT'], ['pipeline_runs', 'knowledge_at', 'INT'], ['pipeline_runs', 'knowledge_step', 'TEXT'],
  // application de la prochaine relecture, construite pendant l'étape d'avant (run « preview » sans relecture encore)
  ['pipeline_runs', 'app_run', 'TEXT'],
  // lancement rapide d'une petite tâche (« Rapide »): un seul dev, puis ta relecture
  ['pipeline_runs', 'fast', 'INT'],
  // correction rapide (le dev seul, puis ta relecture), et synchronisation de la branche avec sa base (voir PRow)
  ['gates', 'direct', 'INT'], ['pipeline_runs', 'direct', 'TEXT'], ['pipeline_runs', 'sync', 'TEXT'], ['pipeline_runs', 'sync_wait', 'TEXT'], ['pipeline_runs', 'delivered', 'TEXT'],
  // permissions avec lesquelles la session a vraiment démarré (dites par claude): auto | list
  ['runs', 'perm', 'TEXT'],
  // modèle exact que la session a eu (« opus » demandé: claude-opus-5-5…), dit par claude
  ['runs', 'model', 'TEXT'],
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
      if (cols.some(c => c.name === column)) continue;
      this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
      // les sessions d'avant cette colonne: leur modèle est dans leur premier événement
      if (table === 'runs' && column === 'model') this.raw.exec(`UPDATE runs SET model=(SELECT json_extract(e.json,'$.model') FROM run_events e WHERE e.run_id=runs.id AND e.seq<=50 AND e.type='system/init' AND json_valid(e.json) ORDER BY e.seq LIMIT 1)`);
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
