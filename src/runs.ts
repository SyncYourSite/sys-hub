import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import type { Db } from './db.ts';
import type { Transport } from './transport.ts';
import { redact } from './redactor.ts';
import { parseLine, toFeed, metaFrom, type Meta } from './stream.ts';
import type { Denial, FeedItem, NodeConf, Question, RunRow, RunState, TaskSpec } from './types.ts';

export interface LaunchSpec {
  task: TaskSpec;
  nodeId?: string; cap?: string;
  pipelineRunId?: string; stepId?: string; parentRunId?: string;
  onDenied?: 'pause' | 'ignore';
  /** Pourquoi ce run existe (ex. 'setup', 'proposal'): affiché dans l'UI, ne change pas le comportement. */
  purpose?: string;
}

export interface RunManagerOptions {
  db: Db; transport: Transport; nodes: () => NodeConf[];
  pollMs?: number; rateLimitPauseMs?: number; healthMs?: number; maxQuestionsPerStep?: number;
  log?: (msg: string) => void;
  /** Dernière chance d'ajuster la tâche avant l'envoi à la machine (ex. y attacher les serveurs MCP par défaut). */
  taskHook?: (node: NodeConf, task: TaskSpec) => TaskSpec;
}

/** Préparation pas encore prête (ex. image du navigateur en construction): la session reste en attente et réessaie. */
export class StartLater extends Error { retryMs: number; constructor(msg: string, retryMs = 5000) { super(msg); this.retryMs = retryMs; } }
/** Préparation impossible: la session échoue avec ce message (démarrage refusé). */
export class StartRefused extends Error {}
const PREPARE_MAX_MS = 20 * 60_000;

const ACTIVE: RunState[] = ['starting', 'running'];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const uniq = <T>(a: T[]) => [...new Set(a)];

export class RunManager extends EventEmitter {
  private db: Db; private transport: Transport; private getNodes: () => NodeConf[];
  private pollMs: number; private rateLimitPauseMs: number; private healthMs: number; private maxQ: number;
  private timer: NodeJS.Timeout | null = null; private healthTimer: NodeJS.Timeout | null = null;
  private ticking = false; private scheduling = false; private again = false;
  private inflight = new Set<string>(); private rateLimitedUntil = 0; private startFailures = new Map<string, number>();
  private current: Promise<void> = Promise.resolve(); private taskHook?: RunManagerOptions['taskHook'];
  private deferred = new Map<string, { until: number; since: number }>();
  /** Préparation asynchrone juste avant l'envoi à la machine (ex. démarrer le navigateur de test sur la VM Docker). */
  prepare?: (run: RunRow, node: NodeConf, task: TaskSpec) => TaskSpec | Promise<TaskSpec>;
  log: (msg: string) => void;

  constructor(o: RunManagerOptions) {
    super();
    this.db = o.db; this.transport = o.transport; this.getNodes = o.nodes;
    this.pollMs = o.pollMs ?? 1000; this.rateLimitPauseMs = o.rateLimitPauseMs ?? 300_000;
    this.healthMs = o.healthMs ?? 0; this.maxQ = o.maxQuestionsPerStep ?? 5;
    this.log = o.log ?? (() => {}); this.taskHook = o.taskHook;
    for (const n of this.getNodes()) this.db.run('INSERT OR IGNORE INTO nodes(id) VALUES(?)', n.id);
  }

  // ---------- cycle de vie du service ----------
  start() {
    if (this.timer) return;
    const loop = () => { this.current = this.tick(); };
    this.timer = setInterval(loop, this.pollMs); loop();
    if (this.healthMs > 0) {
      this.healthTimer = setInterval(() => { for (const n of this.getNodes()) void this.health(n.id).catch(() => {}); }, this.healthMs);
    }
  }
  async stop() {
    if (this.timer) clearInterval(this.timer); this.timer = null;
    if (this.healthTimer) clearInterval(this.healthTimer); this.healthTimer = null;
    await this.current.catch(() => {});
  }

  // ---------- lecture ----------
  get(id: string) { return this.db.get<RunRow>('SELECT * FROM runs WHERE id=?', id); }
  list(limit = 200) { return this.db.all<RunRow>('SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT ?', limit); }
  node(id: string | null | undefined) { return this.getNodes().find(n => n.id === id); }
  denials(row: RunRow): Denial[] { return row.denials ? JSON.parse(row.denials) : []; }
  questionOf(row: RunRow): Question | null { return row.question ? JSON.parse(row.question) : null; }

  feed(runId: string, after = 0): { seq: number; ts: number; items: FeedItem[] }[] {
    const rows = this.db.all<{ seq: number; ts: number; json: string }>(
      'SELECT seq, ts, json FROM run_events WHERE run_id=? AND seq>? ORDER BY seq', runId, after);
    return rows.map(r => ({ seq: r.seq, ts: r.ts, items: toFeed(parseLine(r.json)) }));
  }

  // ---------- lancement ----------
  launch(spec: LaunchSpec): string {
    if (spec.nodeId && !this.node(spec.nodeId)) throw new Error(`nœud inconnu: ${spec.nodeId}`);
    if (!spec.nodeId) {
      if (!spec.cap) throw new Error('nodeId ou cap requis');
      if (!this.getNodes().some(n => n.caps.includes(spec.cap!))) throw new Error(`aucun nœud avec la capacité "${spec.cap}"`);
    }
    const id = `r_${randomBytes(6).toString('hex')}`;
    let owner = id;
    if (spec.task.wt_of) owner = this.get(spec.task.wt_of)?.wt_owner ?? spec.task.wt_of;
    // propriétaire des conteneurs Docker de la session: son workflow (sinon la session elle-même), gardé par les reprises
    spec = { ...spec, task: { ...spec.task, owner: spec.task.owner ?? spec.pipelineRunId ?? id } };
    this.db.run(
      `INSERT INTO runs(id,pipeline_run_id,step_id,node_id,cap,repo,branch,role,state,parent_run_id,wt_owner,task,on_denied,created_at,purpose)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, spec.pipelineRunId, spec.stepId, spec.nodeId, spec.cap, spec.task.repo, spec.task.branch,
      spec.task.role ?? spec.task.script, 'pending', spec.parentRunId, owner, JSON.stringify(spec.task),
      spec.onDenied ?? 'pause', Date.now(), spec.purpose ?? null);
    this.emit('run:state', this.get(id));
    void this.schedule();
    return id;
  }

  private setState(id: string, state: RunState, extra: Record<string, unknown> = {}) {
    const cols = ['state=?']; const vals: any[] = [state];
    for (const [k, v] of Object.entries(extra)) { cols.push(`${k}=?`); vals.push(v); }
    this.db.run(`UPDATE runs SET ${cols.join(',')} WHERE id=?`, ...vals, id);
    this.emit('run:state', this.get(id));
  }

  // ---------- ordonnancement ----------
  async schedule(): Promise<void> {
    if (this.scheduling) { this.again = true; return; }
    this.scheduling = true;
    try { do { this.again = false; await this.scheduleOnce(); } while (this.again); }
    finally { this.scheduling = false; }
  }

  private load(nodeId: string) {
    return this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM runs WHERE node_id=? AND state IN ('starting','running')`, nodeId)!.n;
  }
  private pickNode(run: RunRow): NodeConf | undefined {
    const cands = run.node_id ? this.getNodes().filter(n => n.id === run.node_id)
      : this.getNodes().filter(n => run.cap && n.caps.includes(run.cap));
    let best: NodeConf | undefined; let bestLoad = Infinity;
    for (const n of cands) {
      const paused = this.db.get<{ paused: number }>('SELECT paused FROM nodes WHERE id=?', n.id)?.paused;
      if (paused) continue;
      const l = this.load(n.id);
      if (l < n.max_parallel && l < bestLoad) { best = n; bestLoad = l; }
    }
    return best;
  }

  private async scheduleOnce() {
    if (Date.now() < this.rateLimitedUntil) return;
    for (const run of this.db.all<RunRow>(`SELECT * FROM runs WHERE state='pending' ORDER BY created_at, id`)) {
      if ((this.deferred.get(run.id)?.until ?? 0) > Date.now()) continue;
      const node = this.pickNode(run);
      if (node) await this.startOn(run.id, node);
    }
  }

  private async startOn(id: string, node: NodeConf) {
    this.inflight.add(id);                                  // le suivi ne doit pas interroger un run dont le start est en cours
    try { await this.startOnInner(id, node); } finally { this.inflight.delete(id); }
  }
  private async startOnInner(id: string, node: NodeConf) {
    this.setState(id, 'starting', { node_id: node.id });
    const row = this.get(id)!;
    try {
      let payload = row.task;
      const t0 = JSON.parse(row.task) as TaskSpec; let t1 = this.taskHook ? this.taskHook(node, t0) : t0;
      if (this.prepare) {
        // synchrone quand il n'y a rien à préparer: pas d'attente de plus avant l'envoi (même déroulé qu'avant)
        try { const p = this.prepare(row, node, t1); t1 = p instanceof Promise ? await p : p; this.deferred.delete(id); }
        catch (e) {
          const d = this.deferred.get(id);
          if (e instanceof StartLater && (!d || Date.now() - d.since < PREPARE_MAX_MS)) {
            this.deferred.set(id, { until: Date.now() + e.retryMs, since: d?.since ?? Date.now() });
            this.setState(id, 'pending', { note: e.message });
            return;
          }
          if (e instanceof StartLater || e instanceof StartRefused) {
            this.deferred.delete(id);
            this.setState(id, 'failed', { note: `démarrage refusé: ${e instanceof StartLater ? `délai dépassé (${e.message})` : e.message}`, finished_at: Date.now() });
            this.emit('run:finished', this.get(id));
            return;
          }
          throw e;
        }
      }
      if (t1 !== t0) { payload = JSON.stringify(t1); this.db.run('UPDATE runs SET task=? WHERE id=?', payload, id); }
      const r = await this.transport.exec(node, `start ${id}`, payload);
      let j: any = {}; try { j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); } catch { /* sortie illisible */ }
      if (r.code !== 0 || j.error) {
        this.startFailures.delete(id);
        this.setState(id, 'failed', { note: `démarrage refusé: ${j.error ?? r.stderr.trim() ?? r.code}`, finished_at: Date.now() });
        this.emit('run:finished', this.get(id));
        return;
      }
      this.startFailures.delete(id);
      this.setState(id, 'running');
    } catch (e) {
      const n = (this.startFailures.get(id) ?? 0) + 1; this.startFailures.set(id, n);
      this.log(`start ${id} sur ${node.id}: ${(e as Error).message} (essai ${n})`);
      if (n >= 5) {
        this.setState(id, 'failed', { note: `nœud injoignable: ${(e as Error).message}`, finished_at: Date.now() });
        this.emit('run:finished', this.get(id));
      } else this.setState(id, 'pending', { note: `nœud injoignable (essai ${n})` });
    }
  }

  // ---------- suivi ----------
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const active = this.db.all<RunRow>(`SELECT id FROM runs WHERE state IN ('starting','running')`);
      await Promise.allSettled(active.map(r => this.pollRun(r.id)));
      await this.schedule();
    } finally { this.ticking = false; }
  }

  private async json(node: NodeConf, cmd: string): Promise<any> {
    const r = await this.transport.exec(node, cmd);
    try { return JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); }
    catch { throw new Error(`réponse illisible pour "${cmd}": ${r.stdout.slice(0, 100)}`); }
  }

  private async pollRun(id: string) {
    const row = this.get(id); if (!row || !ACTIVE.includes(row.state) || this.inflight.has(id)) return;
    const node = this.node(row.node_id); if (!node) return;
    try {
      let st = await this.json(node, `status ${id}`);
      if (st.state === 'unknown') {
        if (row.state === 'starting') {                  // crash du hub entre l'insertion et le start: relancer (idempotent)
          const r = await this.transport.exec(node, `start ${id}`, row.task);
          if (r.code === 0) this.setState(id, 'running');
          return;
        }
        st = { state: 'lost' };
        this.db.run(`UPDATE runs SET note='dossier de run absent sur le nœud' WHERE id=?`, id);
      } else if (row.state === 'starting') this.setState(id, 'running');
      const terminal = ['done', 'failed', 'lost'].includes(st.state);
      await this.drain(row, node, terminal);
      if (Number(st.err_bytes) > (this.get(id)?.err_offset ?? 0)) await this.drainStderr(row, node).catch(() => {});
      if (terminal) await this.finalize(id, st);
    } catch (e) {
      this.log(`poll ${id}: ${(e as Error).message}`);
    }
  }

  /** stderr de la session Claude Code (erreurs de démarrage, MCP, auth…): visible dans l'Activité, pas dans le flux JSON. */
  private async drainStderr(row: RunRow, node: NodeConf) {
    const off = this.get(row.id)?.err_offset ?? 0;
    const r = await this.transport.exec(node, `stderr ${row.id} ${off}`);
    if (r.code !== 0 || !r.stdout) return;
    const cut = r.stdout.lastIndexOf('\n');
    const consumed = cut >= 0 ? r.stdout.slice(0, cut + 1) : '';
    if (!consumed) return;
    this.db.run('UPDATE runs SET err_offset=err_offset+? WHERE id=?', Buffer.byteLength(consumed), row.id);
    const lines = consumed.split('\n').map(l => l.trimEnd()).filter(Boolean).slice(0, 200);
    this.emit('run:stderr', { runId: row.id, nodeId: row.node_id, lines });
  }

  private async drain(row: RunRow, node: NodeConf, flush: boolean) {
    const fresh = this.get(row.id)!;
    const r = await this.transport.exec(node, `tail ${row.id} ${fresh.stream_offset}`);
    if (r.code !== 0) throw new Error(`tail: ${r.stderr.trim()}`);
    const text = r.stdout; if (!text) return;
    const cut = text.lastIndexOf('\n');
    const consumed = flush ? text : (cut >= 0 ? text.slice(0, cut + 1) : '');
    if (!consumed) return;
    const lines = consumed.split('\n').filter(l => l.length > 0);
    const advance = Buffer.byteLength(consumed);
    const meta: Meta = { denials: [], rateLimited: false };
    const emitted: { seq: number; ts: number; items: FeedItem[] }[] = [];
    this.db.tx(() => {
      let seq = this.db.get<{ m: number }>('SELECT COALESCE(MAX(seq),0) m FROM run_events WHERE run_id=?', row.id)!.m;
      for (const line of lines) {
        const p = parseLine(line); metaFrom(p, meta);
        const safe = redact(line); const ts = Date.now(); seq++;
        this.db.run('INSERT INTO run_events(run_id,seq,ts,type,json) VALUES(?,?,?,?,?)', row.id, seq, ts, p.type, safe);
        emitted.push({ seq, ts, items: toFeed(parseLine(safe)) });
      }
      const cur = this.get(row.id)!;
      const known = new Set(this.denials(cur).map(d => d.rule));
      const all = [...this.denials(cur)];
      for (const d of meta.denials) if (!known.has(d.rule)) { known.add(d.rule); all.push({ tool: d.tool, rule: redact(d.rule) }); }
      this.db.run(
        `UPDATE runs SET stream_offset=stream_offset+?, session_id=COALESCE(?,session_id), cost_usd=COALESCE(?,cost_usd),
         result_text=COALESCE(?,result_text), denials=? WHERE id=?`,
        advance, meta.sessionId, meta.costUsd, meta.resultText === undefined ? null : redact(meta.resultText),
        all.length ? JSON.stringify(all) : null, row.id);
    });
    if (meta.rateLimited) { this.rateLimitedUntil = Date.now() + this.rateLimitPauseMs; this.emit('ratelimit', this.rateLimitedUntil); }
    for (const e of emitted) this.emit('run:event', { runId: row.id, nodeId: row.node_id, ...e });
  }

  private async finalize(id: string, st: any) {
    const row = this.get(id); if (!row || !ACTIVE.includes(row.state)) return;
    const node = this.node(row.node_id)!;
    let state: RunState;
    if (st.state === 'done') state = 'done';
    else if (row.cancelling) state = 'cancelled';
    else state = st.state === 'lost' ? 'lost' : 'failed';
    let waitingFor: string | null = null; let question: string | null = null; let note = row.note;

    if (state === 'done' && !row.interrupting) {
      const q = await this.transport.exec(node, `artifact ${id} question.json`);
      if (q.code === 0) {
        try {
          const j = JSON.parse(q.stdout);
          if (j && typeof j.question === 'string') {
            const qq: Question = {
              question: j.question.slice(0, 4000),
              options: Array.isArray(j.options) ? j.options.slice(0, 10).map((o: unknown) => String(o).slice(0, 200)) : undefined,
              context: typeof j.context === 'string' ? j.context.slice(0, 4000) : undefined,
            };
            question = redact(JSON.stringify(qq)); waitingFor = 'question';
          }
        } catch { /* question.json illisible: ignorée */ }
      }
      if (waitingFor === 'question' && row.step_id && row.pipeline_run_id) {
        const n = this.db.get<{ n: number }>(
          `SELECT COUNT(*) n FROM runs WHERE pipeline_run_id=? AND step_id=? AND question IS NOT NULL`, row.pipeline_run_id, row.step_id)!.n;
        if (n >= this.maxQ) { state = 'failed'; note = `limite de ${this.maxQ} questions atteinte`; waitingFor = null; question = null; }
      }
      const dens = this.denials(this.get(id)!);
      if (!waitingFor && state === 'done' && dens.length && row.on_denied !== 'ignore') waitingFor = 'approval';
      if (waitingFor) {
        for (const d of dens) {
          this.db.run('INSERT OR IGNORE INTO approvals(id,run_id,rule,tool,state) VALUES(?,?,?,?,?)',
            `${id}:${Buffer.from(d.rule).toString('hex').slice(0, 24)}`, id, d.rule, d.tool, 'pending');
        }
        state = 'waiting_human';
      }
    }
    this.setState(id, state, {
      exit_code: st.exit_code ?? null, question, waiting_for: waitingFor, note,
      finished_at: state === 'waiting_human' ? null : Date.now(),
    });
    const final = this.get(id)!;
    if (row.interrupting) this.emit('run:interrupted', final);
    else this.emit('run:finished', final);
  }

  // ---------- actions ----------
  async cancel(id: string) {
    const row = this.get(id); if (!row) throw new Error('run inconnu');
    if (row.state === 'pending' || row.state === 'waiting_human') {
      this.setState(id, 'cancelled', { waiting_for: null, finished_at: Date.now() });
      this.db.run(`UPDATE approvals SET state='ignored' WHERE run_id=? AND state='pending'`, id);
      this.emit('run:finished', this.get(id)); return;
    }
    if (!ACTIVE.includes(row.state)) return;
    this.db.run('UPDATE runs SET cancelling=1 WHERE id=?', id);
    await this.transport.exec(this.node(row.node_id)!, `cancel ${id}`);
  }

  async waitState(id: string, pred: (s: RunState) => boolean, timeoutMs = 30_000) {
    const t0 = Date.now();
    for (;;) {
      const r = this.get(id); if (r && pred(r.state)) return r;
      if (Date.now() - t0 > timeoutMs) throw new Error(`délai dépassé en attendant le run ${id}`);
      await sleep(Math.max(10, Math.min(this.pollMs, 100)));
    }
  }

  resumeRun(parentId: string, o: { prompt: string; extraTools?: string[]; purpose?: string | null }): string {
    const p = this.get(parentId); if (!p) throw new Error('run inconnu');
    if (!p.session_id) throw new Error('pas de session à reprendre pour ce run');
    const task = JSON.parse(p.task) as TaskSpec;
    if ((task.kind ?? 'agent') !== 'agent') throw new Error('seul un run agent peut être repris');
    const nt: TaskSpec = {
      ...task, prompt: o.prompt, resume: p.session_id, wt_of: p.wt_owner ?? p.id, detach: false, continue: true,
      allowedTools: uniq([...(task.allowedTools ?? []), ...(o.extraTools ?? [])]),
    };
    const child = this.launch({
      task: nt, nodeId: p.node_id!, pipelineRunId: p.pipeline_run_id ?? undefined, stepId: p.step_id ?? undefined,
      parentRunId: p.id, onDenied: p.on_denied === 'ignore' ? 'ignore' : 'pause',
      // une discussion reste une discussion jusqu'au bout (question, autorisation…): elle ne relance jamais la suite du workflow
      // purpose: null = reprise qui fait de nouveau partie du déroulé (relance d'une étape bloquée), même après une discussion
      purpose: o.purpose === null ? undefined : o.purpose ?? (p.purpose === 'chat' ? 'chat' : undefined),
    });
    this.db.run('UPDATE runs SET resolved_by=?, waiting_for=NULL WHERE id=?', child, parentId);
    if (p.state === 'waiting_human') this.setState(parentId, 'done', { finished_at: Date.now(), handled: 1 });
    this.emit('run:resolved', { parent: this.get(parentId), child: this.get(child) });
    return child;
  }

  /** Toute la session d'un run: de la racine (parent_run_id) à toutes ses reprises, dans l'ordre. */
  chain(runId: string): string[] {
    let root = this.get(runId); if (!root) throw new Error('run inconnu');
    for (let i = 0; i < 100 && root.parent_run_id; i++) { const up = this.get(root.parent_run_id); if (!up) break; root = up; }
    const out: RunRow[] = []; const todo = [root];
    while (todo.length && out.length < 200) { const r = todo.shift()!; out.push(r); todo.push(...this.db.all<RunRow>('SELECT * FROM runs WHERE parent_run_id=?', r.id)); }
    return out.sort((a, b) => a.created_at - b.created_at).map(r => r.id);
  }

  /** L'invite de la console: répond à une question, interrompt un agent qui travaille, ou reprend une session terminée. */
  async message(runId: string, text: string): Promise<{ id: string; mode: 'answer' | 'interrupt' | 'chat' }> {
    let r = this.get(runId); if (!r) throw new Error('run inconnu');
    for (let i = 0; i < 100 && r.resolved_by; i++) { const n = this.get(r.resolved_by); if (!n) break; r = n; }   // toujours la dernière reprise
    const t = String(text ?? '').trim(); if (!t) throw new Error('message vide');
    if (t.length > 20_000) throw new Error('message trop long');
    if (r.state === 'waiting_human' && r.waiting_for === 'question') return { id: this.answer(r.id, t), mode: 'answer' };
    if (r.state === 'waiting_human') throw new Error('cet agent attend une autorisation: autorise ou continue sans, puis écris-lui');
    if (ACTIVE.includes(r.state)) return { id: await this.interruptAndSend(r.id, t), mode: 'interrupt' };
    if ((JSON.parse(r.task) as TaskSpec).kind === 'script') throw new Error('un script ne se discute pas: relance-le');
    if (!r.session_id) throw new Error('pas de session Claude Code à reprendre pour ce run');
    return { id: this.resumeRun(r.id, { prompt: t, purpose: 'chat' }), mode: 'chat' };
  }

  answer(runId: string, text: string): string {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    if (r.state !== 'waiting_human' || r.waiting_for !== 'question') throw new Error("ce run n'attend pas de réponse");
    const t = String(text ?? '').trim(); if (!t) throw new Error('réponse vide');
    if (t.length > 20_000) throw new Error('réponse trop longue');
    const q = this.questionOf(r)!;
    return this.resumeRun(runId, { prompt: `Réponse de l'utilisateur à ta question « ${q.question} »:\n${t}\n\nContinue ta tâche.` });
  }

  pendingApprovals(runId: string) { return this.db.all<{ id: string; rule: string; tool: string }>(`SELECT id, rule, tool FROM approvals WHERE run_id=? AND state='pending'`, runId); }

  approve(runId: string, rules?: string[]): string {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    if (r.state !== 'waiting_human') throw new Error("ce run n'attend pas d'autorisation");
    const pend = this.pendingApprovals(runId);
    const chosen = rules ? pend.filter(a => rules.includes(a.rule)) : pend;
    if (!chosen.length) throw new Error('aucune autorisation en attente correspondante');
    for (const a of pend) this.db.run('UPDATE approvals SET state=?, decided_at=? WHERE id=?', chosen.includes(a) ? 'approved' : 'ignored', Date.now(), a.id);
    return this.resumeRun(runId, {
      extraTools: chosen.map(a => a.rule),
      prompt: `L'utilisateur t'autorise maintenant: ${chosen.map(a => a.rule).join(', ')}. Reprends ta tâche là où elle s'est arrêtée.`,
    });
  }

  /** « Continuer sans »: ignore les refus et laisse le pipeline avancer comme si le run était terminé. */
  skipApprovals(runId: string) {
    const r = this.get(runId); if (!r || r.state !== 'waiting_human' || r.waiting_for !== 'approval') throw new Error("ce run n'attend pas d'autorisation");
    this.db.run(`UPDATE approvals SET state='ignored', decided_at=? WHERE run_id=? AND state='pending'`, Date.now(), runId);
    this.setState(runId, 'done', { waiting_for: null, finished_at: Date.now() });
    this.emit('run:finished', this.get(runId));
  }

  async interruptAndSend(runId: string, message: string): Promise<string> {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    if (!ACTIVE.includes(r.state)) throw new Error("le run n'est pas en cours");
    if (!String(message ?? '').trim()) throw new Error('message vide');
    this.db.run('UPDATE runs SET interrupting=1, cancelling=1 WHERE id=?', runId);
    await this.transport.exec(this.node(r.node_id)!, `cancel ${runId}`);
    await this.waitState(runId, s => !ACTIVE.includes(s), 40_000);
    return this.resumeRun(runId, { prompt: `Message de l'utilisateur (tu avais été interrompu):\n${String(message).trim()}\n\nPrends-le en compte et continue.` });
  }

  /** Relance un run perdu ou en échec avec la même tâche, sur le même nœud, avec un nouvel identifiant. */
  retry(runId: string): string {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    if (!['lost', 'failed', 'cancelled'].includes(r.state)) throw new Error('seul un run perdu, en échec ou annulé peut être relancé');
    const task = JSON.parse(r.task) as TaskSpec;
    // un run qui avait démarré garde son worktree (et sa branche): git refuse deux worktrees sur la même branche
    const started = !/démarrage refusé|injoignable|absent/.test(r.note ?? '');
    if (started && !task.detach && !task.wt_of) task.wt_of = r.wt_owner ?? r.id;
    const id = this.launch({ task, nodeId: r.node_id ?? undefined, cap: r.node_id ? undefined : r.cap ?? undefined, pipelineRunId: r.pipeline_run_id ?? undefined, stepId: r.step_id ?? undefined, parentRunId: r.id, onDenied: r.on_denied === 'ignore' ? 'ignore' : 'pause' });
    this.db.run('UPDATE runs SET resolved_by=? WHERE id=?', id, runId);
    this.emit('run:resolved', { parent: this.get(runId), child: this.get(id) });
    return id;
  }

  async artifact(runId: string, name: string): Promise<string | null> {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    const res = await this.transport.exec(this.node(r.node_id)!, `artifact ${runId} ${name}`);
    return res.code === 0 ? res.stdout : null;
  }
  /** Une requête HTTP vers l'aperçu de relecture d'un run « preview » (relayée par la clé restreinte, jamais de forwarding). */
  async previewHttp(runId: string, request: string) {
    const r = this.get(runId); if (!r || r.purpose !== 'preview' || !r.node_id) throw new Error('aperçu inconnu');
    return this.transport.exec(this.node(r.node_id)!, `preview-http ${runId}`, request);
  }
  async push(runId: string) {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    const res = await this.transport.exec(this.node(r.node_id)!, `push ${runId}`);
    if (res.code !== 0) throw new Error(`push impossible: ${res.stderr.trim().slice(0, 300)}`);
  }
  async cleanup(runId: string) {
    const r = this.get(runId); if (!r || !r.node_id) return;
    await this.transport.exec(this.node(r.node_id)!, `cleanup ${runId}`).catch(() => {});
    this.db.run('UPDATE runs SET cleaned_at=? WHERE id=? OR wt_owner=?', Date.now(), runId, runId);
  }

  // ---------- nœuds ----------
  async health(nodeId: string, deep = false) {
    const n = this.node(nodeId); if (!n) throw new Error('nœud inconnu');
    try {
      const r = await this.transport.exec(n, deep ? 'health deep' : 'health');
      const j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}');
      const dockerVm = n.caps.length > 0 && n.caps.every(c => c === 'docker');      // VM Docker: pas d'agent, pas de claude attendu
      const bad = r.code !== 0 || (!dockerVm && (j.claude_version === 'absent' || Object.values(j.repos ?? {}).includes('ko') || j.claude_login === 'ko'));
      this.db.run(
        `UPDATE nodes SET state=?, claude_version=?, claude_login=CASE WHEN ?='unknown' THEN claude_login ELSE ? END,
         last_health=?, last_seen=?, last_deep_check=CASE WHEN ? THEN ? ELSE last_deep_check END WHERE id=?`,
        bad ? 'degraded' : 'ok', j.claude_version ?? null, j.claude_login ?? 'unknown', j.claude_login ?? 'unknown',
        JSON.stringify(j), Date.now(), deep ? 1 : 0, Date.now(), nodeId);
      this.emit('node:state', nodeId);
      return j;
    } catch (e) {
      this.db.run(`UPDATE nodes SET state='down' WHERE id=?`, nodeId); this.emit('node:state', nodeId); throw e;
    }
  }
  async sync(nodeId: string) { const n = this.node(nodeId); if (!n) throw new Error('nœud inconnu'); const r = await this.transport.exec(n, 'sync'); return JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); }
  async clone(nodeId: string, name: string, slug: string) { const n = this.node(nodeId); if (!n) throw new Error('nœud inconnu'); const r = await this.transport.exec(n, `clone ${name} ${slug}`); return JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); }
  setPaused(nodeId: string, paused: boolean) { this.db.run('UPDATE nodes SET paused=? WHERE id=?', paused ? 1 : 0, nodeId); this.emit('node:state', nodeId); if (!paused) void this.schedule(); }
  nodeRows(): Record<string, any>[] {
    return this.getNodes().map(n => ({ ...n, local: undefined, key: undefined, ...(this.db.get<Record<string, any>>('SELECT * FROM nodes WHERE id=?', n.id) ?? {}), running: this.load(n.id) }));
  }
}
