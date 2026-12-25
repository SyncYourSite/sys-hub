import { EventEmitter } from 'node:events';
import type { Db } from './db.ts';
import type { ExecResult, Transport } from './transport.ts';
import type { NodeConf } from './types.ts';
import { redact } from './redactor.ts';
import { parseLine, toFeed } from './stream.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogSource = 'machine' | 'session' | 'hub';
export interface LogEntry { id: number; ts: number; source: LogSource; node_id: string | null; run_id: string | null; level: LogLevel; kind: string; text: string }
export interface LogFilter { node?: string; run?: string; source?: string; level?: string; kind?: string; q?: string; before?: number; limit?: number }

const MAX_TEXT = 2000;

/** Journal unifié: ce que font les machines (SSH, santé, stderr), les sessions Claude Code et le hub lui-même. */
export class LogStore extends EventEmitter {
  private db: Db; private max: number; private inserts = 0;
  constructor(db: Db, max = 20_000) { super(); this.db = db; this.max = max; }

  add(e: { source: LogSource; node?: string | null; run?: string | null; level?: LogLevel; kind?: string; text: string }): LogEntry {
    const ts = Date.now();
    const text = redact(String(e.text)).slice(0, MAX_TEXT);
    const r = this.db.run('INSERT INTO logs(ts,source,node_id,run_id,level,kind,text) VALUES(?,?,?,?,?,?,?)',
      ts, e.source, e.node ?? null, e.run ?? null, e.level ?? 'info', e.kind ?? e.source, text);
    const entry: LogEntry = { id: Number(r.lastInsertRowid), ts, source: e.source, node_id: e.node ?? null, run_id: e.run ?? null, level: e.level ?? 'info', kind: e.kind ?? e.source, text };
    if (++this.inserts % 500 === 0) this.db.run('DELETE FROM logs WHERE id <= (SELECT MAX(id) FROM logs) - ?', this.max);
    this.emit('log', entry);
    return entry;
  }

  query(f: LogFilter = {}): LogEntry[] {
    const w: string[] = []; const p: (string | number)[] = [];
    if (f.node) { w.push('node_id=?'); p.push(f.node); }
    if (f.run) { w.push('run_id=?'); p.push(f.run); }
    if (f.source) { w.push('source=?'); p.push(f.source); }
    if (f.level) { w.push('level=?'); p.push(f.level); }
    if (f.kind) { w.push('kind=?'); p.push(f.kind); }
    if (f.q) { w.push('text LIKE ?'); p.push(`%${f.q.replace(/[%_]/g, '')}%`); }
    if (f.before) { w.push('id<?'); p.push(f.before); }
    const rows = this.db.all<LogEntry>(`SELECT * FROM logs ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...p, Math.min(f.limit ?? 200, 1000));
    return rows.reverse();
  }

  /**
   * Flux mélangé pour l'écran « Activité »: journal (machines, hub) + événements des sessions Claude Code,
   * du plus ancien au plus récent. Les événements de session sont lus dans run_events (ils n'y sont pas dupliqués).
   */
  activity(f: { node?: string; run?: string; source?: string; q?: string; limit?: number } = {}): ActivityItem[] {
    const limit = Math.min(f.limit ?? 300, 1000);
    const items: ActivityItem[] = [];
    if (f.source !== 'session') {
      for (const l of this.query({ node: f.node, run: f.run, source: f.source, q: f.q, limit })) {
        items.push({ key: `l${l.id}`, ts: l.ts, source: l.source, node: l.node_id, run: l.run_id, level: l.level, kind: l.kind, text: l.text });
      }
    }
    if (!f.source || f.source === 'session') {
      const w: string[] = []; const p: (string | number)[] = [];
      if (f.node) { w.push('r.node_id=?'); p.push(f.node); }
      if (f.run) { w.push('e.run_id=?'); p.push(f.run); }
      const rows = this.db.all<{ run_id: string; seq: number; ts: number; json: string; node_id: string | null }>(
        `SELECT e.run_id, e.seq, e.ts, e.json, r.node_id FROM run_events e JOIN runs r ON r.id=e.run_id
         ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY e.ts DESC, e.seq DESC LIMIT ?`, ...p, limit);
      for (const r of rows.reverse()) {
        toFeed(parseLine(r.json)).forEach((it, i) => {
          if (f.q && !it.text.toLowerCase().includes(f.q.toLowerCase())) return;
          items.push({ key: `e${r.run_id}:${r.seq}:${i}`, ts: r.ts, source: 'session', node: r.node_id, run: r.run_id, level: it.kind === 'error' || it.kind === 'denied' ? 'warn' : 'info', kind: it.kind, text: it.text });
        });
      }
    }
    items.sort((a, b) => a.ts - b.ts || a.key.localeCompare(b.key));
    return items.slice(-limit);
  }
}
export interface ActivityItem { key: string; ts: number; source: LogSource; node: string | null; run: string | null; level: LogLevel; kind: string; text: string }

// docker-http: chaque page de l'application d'une relecture passe par la VM Docker (une ligne par requête serait du bruit)
const QUIET = new Set(['github-status', 'vscode-requests', 'vscode-status', 'status', 'tail', 'stderr', 'logs', 'docker-http', 'docker-tail']);

/** Enregistre dans le journal chaque échange avec une machine (sauf le suivi de routine quand tout va bien). */
export class LoggingTransport implements Transport {
  private inner: Transport; private logs: LogStore;
  constructor(inner: Transport, logs: LogStore) { this.inner = inner; this.logs = logs; }
  spawn(node: NodeConf, command: string) {
    if (!this.inner.spawn) throw new Error('ce transport ne permet pas les commandes interactives');
    if (command === 'vscode-pipe') return this.inner.spawn(node, command);   // une connexion du navigateur vers VS Code: pas de bruit au journal
    this.logs.add({ source: 'machine', node: node.id, run: null, level: 'info', kind: 'ssh', text: `${command} → démarré` });
    return this.inner.spawn(node, command);
  }
  async exec(node: NodeConf, command: string, stdin?: string): Promise<ExecResult> {
    const name = command.split(' ')[0]!; const t0 = Date.now();
    const run = /^(start|status|cancel|push|cleanup|tail|artifact|stderr) (r_[A-Za-z0-9_-]+)/.exec(command)?.[2] ?? null;
    let r: ExecResult;
    try { r = await this.inner.exec(node, command, stdin); }
    catch (e) {
      this.logs.add({ source: 'machine', node: node.id, run, level: 'error', kind: 'ssh', text: `${command} → échec: ${(e as Error).message}` });
      throw e;
    }
    const ms = Date.now() - t0;
    if (name === 'artifact' && r.code === 3 && r.stdout.includes('"missing":true')) {
      // le hub demande souvent un fichier que l'agent n'a pas (encore) écrit: c'est un résultat normal, pas une alerte
      this.logs.add({ source: 'machine', node: node.id, run, level: 'info', kind: 'ssh', text: `${command} → absent (${ms} ms)` });
    } else if (r.code !== 0) {
      const why = r.stderr.trim().split('\n')[0] || r.stdout.trim().split('\n').pop() || '';
      this.logs.add({ source: 'machine', node: node.id, run, level: 'warn', kind: 'ssh', text: `${command} → code ${r.code} (${ms} ms) ${why}`.trim() });
    } else if (!QUIET.has(name)) {
      this.logs.add({ source: 'machine', node: node.id, run, level: 'info', kind: 'ssh', text: `${command} → ok (${ms} ms)` });
    }
    return r;
  }
}
