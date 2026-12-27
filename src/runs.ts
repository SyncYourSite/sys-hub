import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from './db.ts';
import type { Transport } from './transport.ts';
import { redact } from './redactor.ts';
import { readFileSync } from 'node:fs';
import { parseLine, toFeed, metaFrom, type Meta } from './stream.ts';
import { ATTACH_NAME, IMAGES_ONLY, RUN_IMAGES, UPLOAD_ID, attachmentsSection, type Uploads } from './uploads.ts';
import { toolsSection } from './toolsbrief.ts';
import { autoSection, hubKeeps } from './automode.ts';
import type { Denial, FeedItem, NodeConf, Question, RunRow, RunState, TaskSpec } from './types.ts';

export type OnDenied = 'auto' | 'pause' | 'ignore';
/** task.expects: des commits (jamais le nom d'un fichier de .hub/). */
export const COMMITS = '@commits';
const NO_AUTO = 'mode auto indisponible pour cette session (modèle, compte ou réglage de la machine) : seulement ses commandes autorisées';
const onDeniedOf = (v: string): OnDenied => (v === 'ignore' || v === 'auto' ? v : 'pause');

export interface LaunchSpec {
  task: TaskSpec;
  nodeId?: string; cap?: string;
  pipelineRunId?: string; stepId?: string; parentRunId?: string;
  /** Des actions refusées pendant la session: « auto » (une étape sans réglage) n'arrête le workflow que si ce que l'étape
   *  attend manque (task.expects); « pause » (par défaut hors workflow) demande toujours; « ignore » jamais. */
  onDenied?: OnDenied;
  /** Pourquoi ce run existe (ex. 'setup', 'proposal'): affiché dans l'UI, ne change pas le comportement. */
  purpose?: string;
}

export interface RunManagerOptions {
  db: Db; transport: Transport; nodes: () => NodeConf[];
  pollMs?: number; rateLimitPauseMs?: number; healthMs?: number;
  log?: (msg: string) => void;
  /** Dernière chance d'ajuster la tâche avant l'envoi à la machine (ex. y attacher les serveurs MCP par défaut). */
  taskHook?: (node: NodeConf, task: TaskSpec, run: { purpose: string | null }) => TaskSpec;
  /** Le projet permet-il de continuer les sessions précédentes (Réglages du projet: sessions.reuse)? Absent: oui. */
  reuse?: (repo: string) => boolean;
  /** Images envoyées par l'humain: jointes aux runs (attachments), déposées sur la machine avant le start. */
  uploads?: Uploads;
}

/** Préparation pas encore prête (ex. image du navigateur en construction): la session reste en attente et réessaie. */
export class StartLater extends Error { retryMs: number; constructor(msg: string, retryMs = 5000) { super(msg); this.retryMs = retryMs; } }
/** Ce qu'une machine envoie d'un fichier de .hub/, au plus (run.sh artifact). 200 Ko avec ses anciens scripts. */
const ARTIFACT_MAX = 2_000_000; const ARTIFACT_OLD = 200_000;
/** Un fichier lu sur une machine a-t-il été coupé en route? 'big': plus gros que le maximum; 'old': coupé par des scripts pas
 *  encore à jour (le caractère coupé au milieu ajoute un ou deux octets une fois relu). */
export function cutArtifact(txt: string): 'big' | 'old' | null {
  const n = Buffer.byteLength(txt);
  return n >= ARTIFACT_MAX ? 'big' : n >= ARTIFACT_OLD && n <= ARTIFACT_OLD + 2 ? 'old' : null;
}
/** Une session refusée au démarrage (ou dont la machine n'a jamais répondu): elle n'a rien fait. */
export const neverStarted = (r: Pick<RunRow, 'state' | 'note'>) => ['failed', 'lost', 'cancelled'].includes(r.state) && NEVER_STARTED.test(r.note ?? '');

/** Préparation impossible: la session échoue avec ce message (démarrage refusé). */
export class StartRefused extends Error {}
const PREPARE_MAX_MS = 20 * 60_000;
/** Les notes d'un run qui n'a jamais tourné sur sa machine (pas de worktree): démarrage refusé, machine injoignable après
 *  ses essais, dossier du run disparu, annulé avant le démarrage. Écrites en tête de note par ce fichier, et seulement là. */
const NEVER_STARTED = /^(démarrage refusé|nœud injoignable:|dossier de run absent|annulé avant le démarrage)/;

const ACTIVE: RunState[] = ['starting', 'running'];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const uniq = <T>(a: T[]) => [...new Set(a)];

// Reprise des sessions d'un projet: un nouvel agent (même projet, même machine, même rôle) continue en copie la session
// d'un passage récent au lieu de tout redécouvrir. Au-delà de ce contexte ou de cet âge, une session neuve repart propre.
export const REUSE_MAX_CTX = 100_000;
export const REUSE_MAX_AGE = 7 * 24 * 3600_000;
/** Attente maximale, à l'arrêt du hub, d'un démarrage de run en cours. */
const STOP_WAIT_MS = 10_000;
/** Une reprise ou une relance ne reprend jamais la décision de son parent (ni ne l'affiche). */
const noReuse = ({ reuse_session: _s, reuse_from: _f, reuse_ctx: _c, ...t }: TaskSpec): TaskSpec => t;
/** Session qui fait partie de celles du projet, dans les deux sens (elle en continue une, une autre la continuera): un agent
 *  d'un workflow (sauf reuse: false) ou une session lancée à la main (reuse: true). Jamais une session à part, hors workflow
 *  sans reuse: true: proposition de workflow (elle lit le web), analyse d'un problème par l'observateur (preuves venues de la
 *  page testée)… Ce qu'elles ont lu n'entre ainsi dans la session d'aucun agent du projet (et ses outils). */
const shared = (r: RunRow, t: TaskSpec) => (t.kind ?? 'agent') === 'agent' && !!r.role && t.reuse !== false && (!!r.pipeline_run_id || t.reuse === true);
const lastJson = (out: string): any => { try { return JSON.parse(out.trim().split('\n').pop() || '{}'); } catch { return {}; } };

export class RunManager extends EventEmitter {
  private db: Db; private transport: Transport; private getNodes: () => NodeConf[];
  private pollMs: number; private rateLimitPauseMs: number; private healthMs: number;
  private timer: NodeJS.Timeout | null = null; private healthTimer: NodeJS.Timeout | null = null;
  private ticking = false; private scheduling = false; private again = false;
  private inflight = new Set<string>(); private rateLimitedUntil = 0; private startFailures = new Map<string, number>();
  private current: Promise<void> = Promise.resolve(); private taskHook?: RunManagerOptions['taskHook'];
  private reusePolicy?: RunManagerOptions['reuse']; uploads?: Uploads;
  /** Ordonnancement en cours (lancé par le cycle ou par launch) et arrêt demandé: stop attend les démarrages en cours. */
  private sched: Promise<void> = Promise.resolve(); private stopped = false;
  private deferred = new Map<string, { until: number; since: number }>();
  /** Préparation asynchrone juste avant l'envoi à la machine (ex. démarrer le navigateur de test sur la VM Docker). */
  prepare?: (run: RunRow, node: NodeConf, task: TaskSpec) => TaskSpec | Promise<TaskSpec>;
  /** Un run relancé: son modèle et son effort d'après le choix actuel de sa tâche (le moteur les connaît). */
  retune?: (run: RunRow, task: TaskSpec) => TaskSpec;
  log: (msg: string) => void;

  constructor(o: RunManagerOptions) {
    super();
    this.db = o.db; this.transport = o.transport; this.getNodes = o.nodes;
    this.pollMs = o.pollMs ?? 1000; this.rateLimitPauseMs = o.rateLimitPauseMs ?? 300_000;
    this.healthMs = o.healthMs ?? 0;
    this.log = o.log ?? (() => {}); this.taskHook = o.taskHook; this.reusePolicy = o.reuse; this.uploads = o.uploads;
    for (const n of this.getNodes()) this.db.run('INSERT OR IGNORE INTO nodes(id) VALUES(?)', n.id);
  }

  // ---------- cycle de vie du service ----------
  start() {
    if (this.timer) return;
    this.stopped = false;
    const loop = () => { if (!this.ticking) this.current = this.tick(); };   // stop() attend le passage en cours, pas un appel rendu aussitôt
    this.timer = setInterval(loop, this.pollMs); loop();
    if (this.healthMs > 0) {
      this.healthTimer = setInterval(() => { for (const n of this.getNodes()) void this.health(n.id).catch(() => {}); }, this.healthMs);
    }
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer); this.timer = null;
    if (this.healthTimer) clearInterval(this.healthTimer); this.healthTimer = null;
    await this.current.catch(() => {});
    // un démarrage en cours (lancé par launch, hors du cycle) se termine avant que le hub ne ferme sa base; borné: une
    // machine injoignable ne retient pas l'arrêt jusqu'au délai du transport
    let bound: NodeJS.Timeout | undefined;
    await Promise.race([this.sched.catch(() => {}), new Promise<void>(r => { bound = setTimeout(r, STOP_WAIT_MS); })]);
    clearTimeout(bound);
  }

  // ---------- lecture ----------
  get(id: string) { return this.db.get<RunRow>('SELECT * FROM runs WHERE id=?', id); }
  /** Sans les tours de l'assistant du mode debug (un toutes les 45 s): ils vivent dans sa page. */
  list(limit = 200) { return this.db.all<RunRow>(`SELECT * FROM runs WHERE purpose IS NOT 'debug' ORDER BY created_at DESC, id DESC LIMIT ?`, limit); }
  node(id: string | null | undefined) { return this.getNodes().find(n => n.id === id); }
  denials(row: RunRow): Denial[] { return row.denials ? JSON.parse(row.denials) : []; }
  questionOf(row: RunRow): Question | null { return row.question ? JSON.parse(row.question) : null; }

  feed(runId: string, after = 0): { seq: number; ts: number; items: FeedItem[] }[] {
    const rows = this.db.all<{ seq: number; ts: number; json: string }>(
      'SELECT seq, ts, json FROM run_events WHERE run_id=? AND seq>? ORDER BY seq', runId, after);
    return rows.map(r => ({ seq: r.seq, ts: r.ts, items: toFeed(parseLine(r.json)) }));
  }

  // ---------- lancement ----------
  launch(spec: LaunchSpec, created?: (id: string) => void): string {
    if (spec.nodeId && !this.node(spec.nodeId)) throw new Error(`nœud inconnu: ${spec.nodeId}`);
    if (!spec.nodeId) {
      if (!spec.cap) throw new Error('nodeId ou cap requis');
      if (!this.getNodes().some(n => n.caps.includes(spec.cap!))) throw new Error(`aucun nœud avec la capacité "${spec.cap}"`);
    }
    // images jointes: celles d'un agent seulement, 10 au plus, noms sûrs (ceux que la machine revalide)
    const att = spec.task.attachments;
    if (att !== undefined) {
      if (!Array.isArray(att) || att.length > RUN_IMAGES) throw new Error(`${RUN_IMAGES} images au plus par session`);
      if (att.some(a => !a || !UPLOAD_ID.test(String(a.id)) || !ATTACH_NAME.test(String(a.name)))) throw new Error('image jointe invalide');
      if (!att.length || (spec.task.kind ?? 'agent') !== 'agent') { const { attachments: _a, ...rest } = spec.task; spec = { ...spec, task: rest }; }
    }
    const id = `r_${randomBytes(6).toString('hex')}`;
    // le worktree désigné par un run refusé au démarrage (rien de créé sur la machine): celui de sa relance, ou un neuf
    if (spec.task.wt_of) {
      const w = this.worktreeOf(spec.task.wt_of);
      if (w !== spec.task.wt_of) {
        this.log(`lancement: worktree de ${spec.task.wt_of} jamais créé (démarrage refusé) : ${w ? `celui de sa relance ${w}` : 'un neuf'}`);
        const { wt_of: _w, ...rest } = spec.task; spec = { ...spec, task: w ? { ...rest, wt_of: w } : rest };
      }
    }
    let owner = id;
    if (spec.task.wt_of) owner = this.get(spec.task.wt_of)?.wt_owner ?? spec.task.wt_of;
    // propriétaire des conteneurs Docker de la session: son workflow (sinon la session elle-même), gardé par les reprises.
    // L'application d'une relecture (preview) est à elle seule: gardée tant qu'elle tourne, supprimée après la décision.
    spec = { ...spec, task: { ...spec.task, owner: spec.task.owner ?? (spec.purpose === 'preview' ? id : spec.pipelineRunId ?? id) } };
    this.db.run(
      `INSERT INTO runs(id,pipeline_run_id,step_id,node_id,cap,repo,branch,role,state,parent_run_id,wt_owner,task,on_denied,created_at,purpose)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, spec.pipelineRunId, spec.stepId, spec.nodeId, spec.cap, spec.task.repo, spec.task.branch,
      spec.task.role ?? spec.task.script, 'pending', spec.parentRunId, owner, JSON.stringify(spec.task),
      spec.onDenied ?? 'pause', Date.now(), spec.purpose ?? null);
    if (spec.task.attachments?.length) this.uploads?.link(spec.task.attachments.map(a => a.id), 'run', id);   // gardées avec le run
    // l'appelant note le run (étape du workflow…) AVANT que quiconque l'apprenne: le suivi des tâches voit déjà la bonne étape
    try { created?.(id); } catch (e) { this.log(`lancement ${id}: ${(e as Error).message}`); }
    this.emit('run:state', this.get(id));
    void this.schedule();
    return id;
  }

  /** Images d'une requête (identifiants d'uploads) → pièces jointes d'un run (vérifiées: connues, 6 au plus par requête). */
  attachmentsOf(images: unknown, max?: number): NonNullable<TaskSpec['attachments']> {
    if (images === undefined || images === null || (Array.isArray(images) && !images.length)) return [];
    if (!this.uploads) throw new Error('images indisponibles sur ce hub');
    return this.uploads.attachments(this.uploads.resolve(images, max));
  }

  /** Dépose les images jointes sur la machine (attach, base64 sur stdin), juste avant le start: la consigne envoyée ne cite
   *  que celles qui y sont. Idempotent (un start rejoué les redépose); une image introuvable ou refusée n'empêche jamais le
   *  démarrage (notée sur le run). Après le premier start, la machine répond « déjà démarré »: elles sont dans le worktree. */
  private async stage(id: string, node: NodeConf, t: TaskSpec): Promise<string[]> {
    const ok: string[] = []; const miss: string[] = [];
    for (const a of (t.kind ?? 'agent') === 'agent' ? t.attachments ?? [] : []) {
      try {
        const f = this.uploads?.file(a.id);
        if (!f || !ATTACH_NAME.test(a.name)) { miss.push(a.title ?? a.name); continue; }
        const r = await this.transport.exec(node, `attach ${id} ${a.name}`, readFileSync(f.path).toString('base64'));
        if (r.code === 0) ok.push(a.name); else { miss.push(a.title ?? a.name); this.log(`image ${a.name} pour ${id} : ${r.stderr.trim().slice(0, 200) || `code ${r.code}`}`); }
      } catch (e) { miss.push(a.title ?? a.name); this.log(`image ${a.name} pour ${id} : ${(e as Error).message}`); }
    }
    if (miss.length) this.db.run('UPDATE runs SET note=? WHERE id=?', `image(s) non transmise(s) à l'agent : ${miss.join(', ')}`.slice(0, 500), id);
    return ok;
  }
  /** Ce que l'agent a le droit de lancer, dit à une nouvelle session, et à une session reprise dont le mode a changé (elle
   *  se croirait encore tenue par l'ancienne liste). */
  private permBrief(id: string, t: TaskSpec): string {
    if ((t.kind ?? 'agent') !== 'agent') return '';
    if (t.resume) {
      const up = this.get(this.get(id)?.parent_run_id ?? '');
      if (!up || (this.taskOf(up).permission === 'auto') === (t.permission === 'auto')) return '';
    }
    return t.permission === 'auto' ? autoSection(t) : toolsSection(t.allowedTools ?? []);
  }
  /** La tâche envoyée à la machine: ses images déposées, citées à la fin de la consigne, et ce qu'elle a le droit de lancer
   *  (un seul endroit, toutes les voies). */
  private async sendStart(id: string, node: NodeConf, t: TaskSpec, payload: string) {
    const staged = await this.stage(id, node, t);
    const more = `${staged.length ? attachmentsSection(staged) : ''}${this.permBrief(id, t)}`;
    const body = more ? JSON.stringify({ ...t, prompt: `${t.prompt ?? ''}${more}` }) : payload;
    return this.transport.exec(node, `start ${id}`, body);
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
    const run = (async () => {
      try { do { this.again = false; await this.scheduleOnce(); } while (this.again && !this.stopped); }
      finally { this.scheduling = false; }
    })();
    this.sched = run;
    return run;
  }

  // (mode debug: ni l'application, ni son assistant, un seul à la fois, que quelqu'un attend devant son écran)
  // l'application d'une relecture (run « preview ») ne prend pas de place: elle attend la décision humaine, parfois des jours,
  // et ne doit ni bloquer les agents de la machine ni attendre qu'une place se libère
  private load(nodeId: string) {
    return this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM runs WHERE node_id=? AND state IN ('starting','running') AND (purpose IS NULL OR purpose NOT IN ('preview','debug-app','debug'))`, nodeId)!.n;
  }
  private pickNode(run: RunRow): NodeConf | undefined {
    // un run qui continue le worktree d'un autre part sur la machine de ce worktree, et nulle part ailleurs
    const want = this.wtOwnerOf(run)?.node_id ?? run.node_id;
    const cands = want ? this.getNodes().filter(n => n.id === want)
      : this.getNodes().filter(n => run.cap && n.caps.includes(run.cap));
    let best: NodeConf | undefined; let bestLoad = Infinity;
    for (const n of cands) {
      const paused = this.db.get<{ paused: number }>('SELECT paused FROM nodes WHERE id=?', n.id)?.paused;
      if (paused) continue;
      const l = ['preview', 'debug-app', 'debug'].includes(run.purpose ?? '') ? 0 : this.load(n.id);
      if (l < n.max_parallel && l < bestLoad) { best = n; bestLoad = l; }
    }
    return best;
  }

  private async scheduleOnce() {
    if (Date.now() < this.rateLimitedUntil) return;
    // à horodatage égal, l'ordre d'insertion (rowid): jamais l'ordre aléatoire des identifiants
    let waiting = false, started = false;
    for (const run of this.db.all<RunRow>(`SELECT * FROM runs WHERE state='pending' ORDER BY created_at, rowid`)) {
      if (this.stopped) return;                              // arrêt du hub: plus aucun nouveau démarrage
      if ((this.deferred.get(run.id)?.until ?? 0) > Date.now()) continue;
      if (this.waitsForWorktree(run)) { waiting = true; continue; }
      const node = this.pickNode(run);
      if (node) { await this.startOn(run.id, node); if (this.get(run.id)?.state !== 'pending') started = true; }
    }
    if (waiting && started) this.again = true;               // un worktree vient d'être créé: ceux qui l'attendaient partent
  }

  /** Le run dont ce run continue le worktree (wt_of: étapes parallèles d'un workflow, reprise, relance). */
  private wtOwnerOf(run: RunRow): RunRow | undefined { const w = this.taskOf(run).wt_of; return w ? this.get(w) : undefined; }
  /** Le worktree à continuer n'existe pas encore (son run attend ou démarre): partir maintenant, c'est « wt_of invalide »
   *  sur la machine. Ex.: étapes parallèles lancées dans la même milliseconde, la première remise en attente (préparation,
   *  machine injoignable) ou la file relue après une pause. */
  private waitsForWorktree(run: RunRow): boolean { const o = this.wtOwnerOf(run); return !!o && (o.state === 'pending' || o.state === 'starting'); }

  private async startOn(id: string, node: NodeConf) {
    this.inflight.add(id);                                  // le suivi ne doit pas interroger un run dont le start est en cours
    try { await this.startOnInner(id, node); } finally { this.inflight.delete(id); }
  }
  /** Annulation demandée pendant le démarrage, avant que la machine n'ait lancé quoi que ce soit: le run s'arrête là. */
  private abortStart(id: string): boolean {
    const c = this.get(id); if (!c?.cancelling) return false;
    this.deferred.delete(id); this.startFailures.delete(id);
    this.setState(id, 'cancelled', { note: 'annulé avant le démarrage', finished_at: Date.now() });
    if (c.interrupting) this.emit('run:interrupted', this.get(id)); else this.emit('run:finished', this.get(id));
    return true;
  }
  private async startOnInner(id: string, node: NodeConf) {
    // file relue avant ce démarrage (un autre démarrage attendu entre-temps): annulé ou déjà parti, on n'y touche plus
    if (this.get(id)?.state !== 'pending') return;
    this.setState(id, 'starting', { node_id: node.id });
    const row = this.get(id)!;
    try {
      let payload = row.task;
      const t0 = JSON.parse(row.task) as TaskSpec; let t1 = this.taskHook ? this.taskHook(node, t0, { purpose: row.purpose ?? null }) : t0;
      if (this.prepare) {
        // synchrone quand il n'y a rien à préparer: pas d'attente de plus avant l'envoi (même déroulé qu'avant)
        try { const p = this.prepare(row, node, t1); t1 = p instanceof Promise ? await p : p; this.deferred.delete(id); }
        catch (e) {
          if (this.abortStart(id)) return;                    // annulé pendant la préparation: ni attente ni échec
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
      // session précédente du projet à continuer: choisie ET notée dans la tâche avant tout await (relue par un start rejoué
      // après un crash), pour que deux runs démarrés ensemble ne prennent pas la même
      t1 = this.withReuse(row, node, t1);
      if (t1 !== t0) { payload = JSON.stringify(t1); this.db.run('UPDATE runs SET task=? WHERE id=?', payload, id); }
      if (this.abortStart(id)) return;                       // annulé pendant la préparation: rien n'est envoyé
      const r = await this.sendStart(id, node, t1, payload);
      const j = lastJson(r.stdout);                          // sortie illisible: {}
      if (r.code !== 0 || j.error) {
        // annulé pendant l'envoi: la machine a vu la marque d'annulation avant de lancer quoi que ce soit
        if (this.abortStart(id)) return;
        this.startFailures.delete(id);
        this.setState(id, 'failed', { note: `démarrage refusé: ${j.error ?? (r.stderr.trim() || `code ${r.code}, sans message de la machine`)}`, finished_at: Date.now() });
        this.emit('run:finished', this.get(id));
        return;
      }
      this.startFailures.delete(id);
      this.setState(id, 'running', this.reuseCols(t1, j));
    } catch (e) {
      if (this.abortStart(id)) return;
      const n = (this.startFailures.get(id) ?? 0) + 1; this.startFailures.set(id, n);
      this.log(`start ${id} sur ${node.id}: ${(e as Error).message} (essai ${n})`);
      if (n >= 5) {
        this.setState(id, 'failed', { note: `nœud injoignable: ${(e as Error).message}`, finished_at: Date.now() });
        this.emit('run:finished', this.get(id));
      } else this.setState(id, 'pending', { note: `nœud injoignable (essai ${n})` });
    }
  }

  // ---------- reprise des sessions d'un projet ----------
  /** Décide, sans await, si ce run continue (en copie) la session d'un passage précédent: la tâche avec la décision
   *  (reuse_session, reuse_from, reuse_ctx; jamais dans resume, qu'un ancien nœud essaierait dans le nouveau worktree),
   *  sinon la tâche telle quelle. Seulement un nouveau passage d'un agent du projet: jamais une reprise, une discussion ni
   *  une relance (runs enfants: ils continuent ou recommencent le passage de leur parent), ni une session à part. */
  private withReuse(row: RunRow, node: NodeConf, t: TaskSpec): TaskSpec {
    if (t.reuse_session) return t;                // déjà décidé (start relancé après une erreur): même décision, le nœud a pu la suivre
    if (t.resume || t.wt_of || row.parent_run_id || row.purpose || !shared(row, t)) return t;
    try {
      if (this.reusePolicy && !this.reusePolicy(t.repo)) return t;
      const src = this.reuseSource(row, node.id); if (!src) return t;
      return { ...t, reuse_session: src.session_id!, reuse_from: src.id, reuse_ctx: src.ctx_tokens! };
    } catch (e) { this.log(`reprise de session pour ${row.id}: ${(e as Error).message}`); return t; }
  }

  /** La session à continuer: même projet, même machine, même rôle; une session du projet (pas à part, depuis la racine de
   *  sa chaîne), terminée, dernière de sa chaîne (rien ne l'a reprise depuis), récente, au contexte raisonnable, utilisée par
   *  aucun run en cours. La plus récente qui n'est pas déjà la source d'un autre run actif (chaque agent d'une équipe garde
   *  sa lignée), sinon la plus récente quand même (copies indépendantes). */
  private reuseSource(row: RunRow, nodeId: string): RunRow | undefined {
    const cands = this.db.all<RunRow>(
      `SELECT * FROM runs c WHERE c.repo=? AND c.node_id=? AND c.role=? AND c.id<>? AND c.state='done' AND c.session_id IS NOT NULL
         AND c.waiting_for IS NULL AND c.resolved_by IS NULL AND (c.purpose IS NULL OR c.purpose='chat')
         AND c.ctx_tokens IS NOT NULL AND c.ctx_tokens<=? AND c.finished_at>=?
         AND NOT EXISTS (SELECT 1 FROM runs x WHERE x.parent_run_id=c.id)
         AND NOT EXISTS (SELECT 1 FROM runs x WHERE x.session_id=c.session_id AND x.id<>c.id AND x.created_at>=c.created_at)
       ORDER BY c.finished_at DESC, c.id DESC LIMIT 50`,
      row.repo, nodeId, row.role, row.id, REUSE_MAX_CTX, Date.now() - REUSE_MAX_AGE)
      .filter(c => { try { return shared(c, JSON.parse(c.task) as TaskSpec) && this.plainChain(c); } catch { return false; } });
    if (!cands.length) return undefined;
    // runs actifs: les sessions qu'ils utilisent (reprise, discussion) et les sources qu'ils continuent déjà
    const busy = new Set<string>(); const taken = new Set<string>();
    for (const a of this.db.all<{ session_id: string | null; resume: unknown; src_run: unknown; src_session: unknown }>(
      `SELECT session_id, json_extract(task,'$.resume') resume, json_extract(task,'$.reuse_from') src_run, json_extract(task,'$.reuse_session') src_session
       FROM runs WHERE state IN ('pending','starting','running','waiting_human') AND id<>? AND json_valid(task)`, row.id)) {
      if (a.session_id) busy.add(a.session_id);
      if (typeof a.resume === 'string') busy.add(a.resume);
      if (typeof a.src_run === 'string') taken.add(a.src_run);
      if (typeof a.src_session === 'string') taken.add(a.src_session);
    }
    const free = cands.filter(c => !busy.has(c.session_id!));
    return free.find(c => !taken.has(c.id) && !taken.has(c.session_id!)) ?? free[0];
  }

  /** Session partie d'un passage ordinaire: en remontant ses reprises (parent_run_id), seulement des reprises ou des
   *  discussions jusqu'à une racine sans but. Une proposition de workflow (ou toute session à but) le reste dans ses
   *  réponses, autorisations et discussions, qui perdent ce but. Chaîne trop longue ou parent disparu: écartée. */
  private plainChain(c: RunRow): boolean {
    let r: RunRow | undefined = c;
    for (let k = 0; r && k < 100; k++) {
      if (!r.parent_run_id) return !r.purpose;
      if (r.purpose && r.purpose !== 'chat') return false;
      r = this.get(r.parent_run_id);
    }
    return false;
  }

  /** La reprise n'est confirmée que par le nœud (« reuse »: « ok »); un ancien nœud ou « none »: session neuve. */
  private reuseCols(t: TaskSpec, st: any): Record<string, unknown> {
    return st?.reuse === 'ok' && t.reuse_from ? { reused_from: t.reuse_from, reuse_ctx: t.reuse_ctx ?? null } : {};
  }
  private taskOf(row: RunRow): TaskSpec { try { return JSON.parse(row.task) as TaskSpec; } catch { return { repo: row.repo, branch: row.branch }; } }

  // ---------- suivi ----------
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const active = this.db.all<RunRow>(`SELECT id FROM runs WHERE state IN ('starting','running')`);
      await Promise.allSettled(active.map(r => this.pollRun(r.id)));
      if (!this.stopped) await this.schedule();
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
          if (this.abortStart(id)) return;               // …sauf s'il a été annulé entre-temps: rien n'a été lancé
          const r = await this.sendStart(id, node, this.taskOf(row), row.task);   // même tâche, même décision de reprise
          if (r.code === 0) this.setState(id, 'running', this.reuseCols(this.taskOf(row), lastJson(r.stdout)));
          return;
        }
        st = { state: 'lost' };
        this.db.run(`UPDATE runs SET note='dossier de run absent sur le nœud' WHERE id=?`, id);
      } else if (row.state === 'starting') this.setState(id, 'running', this.reuseCols(this.taskOf(row), st));
      else if (st.reuse === 'none' && row.reused_from) {
        // claude a refusé la session copiée: le nœud est reparti d'une session neuve (consigne d'origine)
        this.setState(id, row.state, { reused_from: null, reuse_ctx: null, note: 'session précédente refusée par claude : nouvelle session' });
      }
      const terminal = ['done', 'failed', 'lost'].includes(st.state);
      await this.drain(row, node, terminal, terminal && !(Number(st.bytes) > 0));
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

  /** noStream: session finie sans rien avoir écrit (arrêtée dans ses premiers instants, dossier disparu): la machine n'a
   *  peut-être aucun flux à lire. Ce n'est pas une erreur: sans cela, le run ne se terminait jamais. Une machine
   *  injoignable (ssh: 255), elle, reste une erreur: on relit au passage suivant. */
  private async drain(row: RunRow, node: NodeConf, flush: boolean, noStream = false) {
    const fresh = this.get(row.id)!;
    const r = await this.transport.exec(node, `tail ${row.id} ${fresh.stream_offset}`);
    if (r.code !== 0) { if (noStream && r.code > 0 && r.code !== 255) return; throw new Error(`tail: ${r.stderr.trim()}`); }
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
      const perm = meta.permissionMode === undefined ? null : meta.permissionMode === 'auto' ? 'auto' : 'list';
      // mode auto demandé mais refusé par claude (modèle, compte, réglage de la machine): la session suit sa liste d'outils
      const noAuto = perm === 'list' && this.taskOf(cur).permission === 'auto' && !cur.note?.includes(NO_AUTO) ? [cur.note, NO_AUTO].filter(Boolean).join(' · ') : null;
      for (const d of meta.denials) if (!known.has(d.rule)) { known.add(d.rule); all.push({ tool: d.tool, rule: redact(d.rule) }); }
      this.db.run(
        `UPDATE runs SET stream_offset=stream_offset+?, session_id=COALESCE(?,session_id), cost_usd=COALESCE(?,cost_usd),
         result_text=COALESCE(?,result_text), denials=?, ctx_tokens=COALESCE(?,ctx_tokens), perm=COALESCE(?,perm), model=COALESCE(?,model), note=COALESCE(?,note) WHERE id=?`,
        advance, meta.sessionId, meta.costUsd, meta.resultText === undefined ? null : redact(meta.resultText),
        all.length ? JSON.stringify(all) : null, meta.ctxTokens, perm, meta.model, noAuto, row.id);
    });
    if (meta.rateLimited) { this.rateLimitedUntil = Date.now() + this.rateLimitPauseMs; this.emit('ratelimit', this.rateLimitedUntil); }
    for (const e of emitted) this.emit('run:event', { runId: row.id, nodeId: row.node_id, ...e });
  }

  private async finalize(id: string, st: any) {
    const row = this.get(id); if (!row || !ACTIVE.includes(row.state)) return;
    const node = this.node(row.node_id)!;
    let state: RunState;
    // annulation demandée: annulé, même si claude a fini juste avant (ou n'a jamais démarré: marque vue par la machine).
    // Une interruption (« interrompre et envoyer ») garde un tour terminé: la reprise part de lui.
    if (row.cancelling && !row.interrupting) state = 'cancelled';
    else if (st.state === 'done') state = 'done';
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
      // mode auto: ce que le hub garde pour lui (publier, clés de la machine) n'est pas une question à te poser
      const auto = row.perm === 'auto'; const task = this.taskOf(row); const all = this.denials(this.get(id)!);
      const dens = auto ? all.filter(d => !hubKeeps(d.rule, task)) : all;
      if (!waitingFor && all.length && row.on_denied !== 'ignore') {
        // l'agent a trouvé un autre moyen et rendu ce que l'étape attendait: ses refus (toujours refusés) sont notés, rien ne
        // s'arrête. Une discussion garde sa demande: tu es là pour y répondre. En mode auto, une étape dont rien ne se vérifie
        // va aussi jusqu'au bout: seul ce qui est dangereux y est bloqué, et l'agent a fait autrement
        const given = row.on_denied === 'auto' && row.purpose !== 'chat' && await this.delivered(row, node, st);
        if (given || !dens.length || (auto && row.on_denied === 'auto' && row.purpose !== 'chat' && !task.expects?.length)) {
          note = [note, `${all.length > 1 ? `${all.length} actions refusées` : 'une action refusée'} en route${given ? ', travail rendu quand même' : ''}`].filter(Boolean).join(' · ');
        } else waitingFor = 'approval';
      }
      if (waitingFor) {
        for (const d of dens) {
          // l'empreinte de toute la règle: deux commandes qui commencent pareil sont deux demandes
          this.db.run('INSERT OR IGNORE INTO approvals(id,run_id,rule,tool,state) VALUES(?,?,?,?,?)',
            `${id}:${createHash('sha256').update(d.rule).digest('hex').slice(0, 24)}`, id, d.rule, d.tool, 'pending');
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

  /** Tout ce que l'étape attendait de cette session est là (task.expects): son travail enregistré, sans rien laisser de côté
   *  (compté par la machine à la fin de la session), et ses fichiers de .hub/, remplis. Rien d'attendu, ou une machine dont
   *  les scripts ne comptent pas encore: non, on demande. */
  private async delivered(row: RunRow, node: NodeConf, st: any): Promise<boolean> {
    const want = this.taskOf(row).expects ?? []; if (!want.length) return false;
    for (const w of want) {
      if (w === COMMITS) { if (Number(st.work?.commits) > 0 && Number(st.work?.dirty) === 0) continue; return false; }
      const r = await this.transport.exec(node, `artifact ${row.id} ${w}`);
      if (r.code !== 0 || !r.stdout.trim()) return false;
      if (w.endsWith('.json')) { try { if (!JSON.parse(r.stdout)) return false; } catch { return false; } }
    }
    return true;
  }

  // ---------- actions ----------
  async cancel(id: string) {
    const row = this.get(id); if (!row) throw new Error('run inconnu');
    if (row.state === 'pending' || row.state === 'waiting_human') {
      this.deferred.delete(id);
      this.setState(id, 'cancelled', { waiting_for: null, finished_at: Date.now(), ...(row.state === 'pending' ? { note: 'annulé avant le démarrage' } : {}) });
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

  resumeRun(parentId: string, o: { prompt: string; extraTools?: string[]; purpose?: string | null; attachments?: TaskSpec['attachments'] }): string {
    const p = this.get(parentId); if (!p) throw new Error('run inconnu');
    if (!p.session_id) throw new Error('pas de session à reprendre pour ce run');
    // les images du parent sont déjà dans le worktree (et dans la session): la reprise n'emporte que les nouvelles
    const { attachments: _parent, ...task } = noReuse(JSON.parse(p.task) as TaskSpec);
    if ((task.kind ?? 'agent') !== 'agent') throw new Error('seul un run agent peut être repris');
    const nt: TaskSpec = {
      ...task, prompt: o.prompt, resume: p.session_id, wt_of: p.wt_owner ?? p.id, detach: false, continue: true,
      allowedTools: uniq([...(task.allowedTools ?? []), ...(o.extraTools ?? [])]),
      ...(o.attachments?.length ? { attachments: o.attachments } : {}),
    };
    const child = this.launch({
      task: nt, nodeId: p.node_id!, pipelineRunId: p.pipeline_run_id ?? undefined, stepId: p.step_id ?? undefined,
      parentRunId: p.id, onDenied: onDeniedOf(p.on_denied),
      // une discussion reste une discussion jusqu'au bout (question, autorisation…): elle ne relance jamais la suite du workflow
      // purpose: null = reprise qui fait de nouveau partie du déroulé (relance d'une étape bloquée), même après une discussion
      purpose: o.purpose === null ? undefined : o.purpose ?? (p.purpose === 'chat' ? 'chat' : undefined),
    });
    this.db.run('UPDATE runs SET resolved_by=?, waiting_for=NULL WHERE id=?', child, parentId);
    // interrompue par ton message: c'est la reprise qui finira l'étape. Sans cette marque, un redémarrage du hub prenait la
    // session interrompue pour une étape finie, et le workflow avançait pendant que l'agent travaillait encore
    if (p.interrupting) this.db.run('UPDATE runs SET handled=1 WHERE id=?', parentId);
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
  /** L'invite de la console: répond à une question, interrompt un agent qui travaille, ou reprend une session terminée.
   *  images: identifiants d'uploads (6 au plus), déposés dans le worktree et cités dans la consigne; un message peut n'être
   *  fait que d'images. */
  async message(runId: string, text: string, images?: unknown): Promise<{ id: string; mode: 'answer' | 'interrupt' | 'chat' }> {
    let r = this.get(runId); if (!r) throw new Error('run inconnu');
    for (let i = 0; i < 100 && r.resolved_by; i++) { const n = this.get(r.resolved_by); if (!n) break; r = n; }   // toujours la dernière reprise
    const att = this.attachmentsOf(images);
    const t = String(text ?? '').trim() || (att.length ? IMAGES_ONLY : ''); if (!t) throw new Error('message vide');
    if (t.length > 20_000) throw new Error('message trop long');
    // avant toute interruption: un script en marche (l'application d'une relecture…) serait arrêté pour rien
    if (r.purpose === 'debug-app' || r.purpose === 'debug') throw new Error('cette session appartient au mode debug : écris à l\'assistant depuis la page « Mode debug »');
    if (r.purpose === 'preview') throw new Error('l\'application de test ne lit pas de messages : ouvre-la depuis sa relecture (À traiter)');
    if ((JSON.parse(r.task) as TaskSpec).kind === 'script') throw new Error('un script ne se discute pas: relance-le');
    if (r.state === 'waiting_human' && r.waiting_for === 'question') return { id: this.answerWith(r.id, t, att), mode: 'answer' };
    if (r.state === 'waiting_human') throw new Error('cet agent attend une autorisation: autorise ou continue sans, puis écris-lui');
    if (ACTIVE.includes(r.state)) return { id: await this.interruptWith(r.id, t, att), mode: 'interrupt' };
    if (!r.session_id) throw new Error('pas de session Claude Code à reprendre pour ce run');
    return { id: this.resumeRun(r.id, { prompt: t, purpose: 'chat', attachments: att }), mode: 'chat' };
  }

  /** allow: les actions refusées pendant la session que la réponse autorise (les règles exactes en attente sur ce run, aucune
   *  autre); les autres restent refusées, et l'agent en est prévenu pour ne pas les redemander. */
  answer(runId: string, text: string, images?: unknown, allow?: string[]): string {
    return this.answerWith(runId, text, this.attachmentsOf(images), allow);
  }
  private answerWith(runId: string, text: string, att: NonNullable<TaskSpec['attachments']>, allow: string[] = []): string {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    if (r.state !== 'waiting_human' || r.waiting_for !== 'question') throw new Error("ce run n'attend pas de réponse");
    const t = String(text ?? '').trim() || (att.length ? IMAGES_ONLY : ''); if (!t) throw new Error('réponse vide');
    if (t.length > 20_000) throw new Error('réponse trop longue');
    const q = this.questionOf(r)!; const pend = this.pendingApprovals(runId);
    if (allow.some(x => !pend.some(a => a.rule === x))) throw new Error('aucune autorisation en attente correspondante');
    const yes = pend.filter(a => allow.includes(a.rule)); const no = pend.filter(a => !yes.includes(a));
    this.decide(pend, yes);
    const line = (x: string) => `- ${x.length > 300 ? `${x.slice(0, 300)}…` : x}`;
    return this.resumeRun(runId, { extraTools: yes.map(a => a.rule), attachments: att, prompt: [
      `Réponse de l'utilisateur à ta question « ${q.question} »:\n${t}`,
      ...(yes.length ? [`L'utilisateur t'autorise maintenant, exactement comme tu les avais écrites:\n${yes.map(a => `- ${a.rule}`).join('\n')}`] : []),
      ...(no.length ? [`Ces actions restent refusées:\n${no.map(a => line(a.rule)).join('\n')}\nNe les retente pas et ne les redemande pas: fais autrement, ou termine sans elles.`] : []),
      'Continue ta tâche.'].join('\n\n') });
  }

  private decide(pend: { id: string }[], yes: { id: string }[]) {
    for (const a of pend) this.db.run('UPDATE approvals SET state=?, decided_at=? WHERE id=?', yes.includes(a) ? 'approved' : 'ignored', Date.now(), a.id);
  }
  /** Les actions refusées en attente de ta décision. Jamais un outil entier (« Bash » sans commande, noté par les versions
   *  d'avant à côté de l'action précise): l'autoriser donnerait toutes les commandes. */
  pendingApprovals(runId: string) {
    return this.db.all<{ id: string; rule: string; tool: string }>(`SELECT id, rule, tool FROM approvals WHERE run_id=? AND state='pending'`, runId)
      .filter(a => !/^(Bash|Read|Edit|MultiEdit|Write|NotebookEdit)$/.test(a.rule));
  }

  approve(runId: string, rules?: string[]): string {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    if (r.state !== 'waiting_human') throw new Error("ce run n'attend pas d'autorisation");
    const pend = this.pendingApprovals(runId);
    const chosen = rules ? pend.filter(a => rules.includes(a.rule)) : pend;
    if (!chosen.length) throw new Error('aucune autorisation en attente correspondante');
    this.decide(pend, chosen);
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

  async interruptAndSend(runId: string, message: string, images?: unknown): Promise<string> {
    return this.interruptWith(runId, message, this.attachmentsOf(images));
  }
  private async interruptWith(runId: string, message: string, att: NonNullable<TaskSpec['attachments']>): Promise<string> {
    let r = this.get(runId); if (!r) throw new Error('run inconnu');
    if (!ACTIVE.includes(r.state)) throw new Error("le run n'est pas en cours");
    message = String(message ?? '').trim() || (att.length ? IMAGES_ONLY : '');
    if (!message) throw new Error('message vide');
    // en plein démarrage: attendre qu'il tourne (son worktree existe alors); l'interrompre avant, c'est une reprise sans dossier
    if (r.state === 'starting') r = await this.waitState(runId, s => s !== 'starting', 60_000);
    // tout juste lancé: claude n'a pas encore ouvert sa session (rien à reprendre après l'interruption): on l'attend un peu
    for (const t0 = Date.now(); ACTIVE.includes(r.state) && !r.session_id && Date.now() - t0 < 20_000;) { await sleep(Math.max(10, Math.min(this.pollMs, 100))); r = this.get(runId) ?? r; }
    if (!ACTIVE.includes(r.state)) throw new Error(r.state === 'pending' ? "l'agent n'a pas encore démarré : réessaie dans un instant" : "le run s'est arrêté avant l'interruption : écris-lui de nouveau");
    this.db.run('UPDATE runs SET interrupting=1, cancelling=1 WHERE id=?', runId);
    await this.transport.exec(this.node(r.node_id)!, `cancel ${runId}`);
    await this.waitState(runId, s => !ACTIVE.includes(s), 40_000);
    return this.resumeRun(runId, { prompt: `Message de l'utilisateur (tu avais été interrompu):\n${message}\n\nPrends-le en compte et continue.`, attachments: att });
  }

  /** Le run qui a créé le worktree que désigne « id » (wt_of d'un lancement), ou null s'il n'y en a aucun. Un run refusé au
   *  démarrage (base absente, nœud injoignable…) n'a rien créé sur la machine: relancé, c'est sa relance qui a créé le
   *  worktree (« Relancer » ne lui donne pas de wt_of). Sans cela, les étapes suivantes le désigneraient encore, et la
   *  machine les refuserait (« wt_of invalide »). */
  worktreeOf(id: string): string | null {
    let r = this.get(id); if (!r) return id;            // inconnu du hub: la machine jugera
    for (let k = 0; r && k < 100; k++) {
      if (r.wt_owner && r.wt_owner !== r.id) { r = this.get(r.wt_owner); continue; }
      if (!['failed', 'lost', 'cancelled'].includes(r.state) || !NEVER_STARTED.test(r.note ?? '')) return r.id;
      if (!r.resolved_by) return null;
      r = this.get(r.resolved_by);
    }
    return r ? r.id : null;
  }

  /** Des reprises refusées au démarrage n'ont rien fait: la session d'avant (terminée) redevient le dernier passage. */
  forget(dead: string[], keep: string) {
    this.db.tx(() => {
      this.db.run('UPDATE runs SET resolved_by=NULL WHERE id=?', keep);
      for (const id of dead) this.db.run('UPDATE runs SET resolved_by=? WHERE id=?', keep, id);
    });
  }

  /** Relance un run perdu ou en échec avec la même tâche, sur le même nœud, avec un nouvel identifiant. */
  retry(runId: string): string {
    const r = this.get(runId); if (!r) throw new Error('run inconnu');
    if (!['lost', 'failed', 'cancelled'].includes(r.state)) throw new Error('seul un run perdu, en échec ou annulé peut être relancé');
    // déjà relancé (double clic, page pas à jour): jamais deux sessions dans le même worktree. Une discussion finie ne compte pas.
    for (let n = r.resolved_by ? this.get(r.resolved_by) : undefined, k = 0; n && k < 100; n = n.resolved_by ? this.get(n.resolved_by) : undefined, k++)
      if (n.purpose !== 'chat' || !['done', 'failed', 'lost', 'cancelled'].includes(n.state)) throw new Error('ce run a déjà été relancé : rafraîchis la page');
    const old = noReuse(JSON.parse(r.task) as TaskSpec); const task = this.retune?.(r, old) ?? old;
    // un run qui avait démarré garde son worktree (et sa branche): git refuse deux worktrees sur la même branche. « Jamais
    // démarré »: la note entière d'un démarrage raté, en tête (jamais un mot pris ailleurs, comme le titre d'une image non
    // transmise « bouton absent.png »); un « nœud injoignable (essai n) » resté sur un run qui a démarré ensuite ne compte pas
    const started = !NEVER_STARTED.test(r.note ?? '');
    if (started && !task.detach && !task.wt_of) task.wt_of = r.wt_owner ?? r.id;
    const id = this.launch({ task, nodeId: r.node_id ?? undefined, cap: r.node_id ? undefined : r.cap ?? undefined, pipelineRunId: r.pipeline_run_id ?? undefined, stepId: r.step_id ?? undefined, parentRunId: r.id, onDenied: onDeniedOf(r.on_denied) });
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
  /** Dernière réponse retenue par machine: le numéro de son contrôle, et si la machine répondait. */
  private healthSeq = 0; private healthLast = new Map<string, { seq: number; up: boolean }>();
  /** Deux contrôles se croisent: une réponse partie avant ne contredit jamais un contrôle plus récent (en ligne ↔ hors ligne). */
  private outdated(nodeId: string, seq: number, up: boolean): boolean {
    const last = this.healthLast.get(nodeId); if (last && last.seq > seq) return last.up !== up;
    this.healthLast.set(nodeId, { seq, up }); return false;
  }
  async health(nodeId: string, deep = false) {
    const n = this.node(nodeId); if (!n) throw new Error('nœud inconnu'); const seq = ++this.healthSeq;
    try {
      const r = await this.transport.exec(n, deep ? 'health deep' : 'health');
      const j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); if (this.outdated(nodeId, seq, true)) return j;
      const dockerVm = n.caps.length > 0 && n.caps.every(c => c === 'docker');      // VM Docker: pas d'agent, pas de claude attendu
      const bad = r.code !== 0 || (!dockerVm && (j.claude_version === 'absent' || Object.values(j.repos ?? {}).includes('ko') || j.claude_login === 'ko'));
      this.db.run(
        `UPDATE nodes SET state=?, claude_version=?, claude_login=CASE WHEN ?='unknown' THEN claude_login ELSE ? END,
         last_health=?, last_seen=?, last_deep_check=CASE WHEN ? THEN ? ELSE last_deep_check END WHERE id=?`,
        bad ? 'degraded' : 'ok', j.claude_version ?? null, j.claude_login ?? 'unknown', j.claude_login ?? 'unknown',
        JSON.stringify(j), Date.now(), deep ? 1 : 0, Date.now(), nodeId);
      this.emit('node:state', nodeId); if (r.code === 0) this.emit('node:health', nodeId);
      return j;
    } catch (e) {
      if (this.outdated(nodeId, seq, false)) throw e;
      this.db.run(`UPDATE nodes SET state='down' WHERE id=?`, nodeId); this.emit('node:state', nodeId); throw e;
    }
  }
  async sync(nodeId: string) { const n = this.node(nodeId); if (!n) throw new Error('nœud inconnu'); const r = await this.transport.exec(n, 'sync');
    if (r.code !== 0) throw new Error(`Brains pas synchronisés sur ${nodeId} : ${r.stderr.trim().split('\n').pop()?.slice(0, 300) || `code ${r.code}`}`);
    const j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}');
    if (j.fetch === 'ko') throw new Error(`${nodeId} n'arrive pas à lire le dépôt des Brains (réseau, ou accès Git de la machine)`);
    return j;
  }
  async clone(nodeId: string, name: string, slug: string) { const n = this.node(nodeId); if (!n) throw new Error('nœud inconnu'); const r = await this.transport.exec(n, `clone ${name} ${slug}`); return JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); }
  setPaused(nodeId: string, paused: boolean) { this.db.run('UPDATE nodes SET paused=? WHERE id=?', paused ? 1 : 0, nodeId); this.emit('node:state', nodeId); if (!paused) void this.schedule(); }
  nodeRows(): Record<string, any>[] {
    return this.getNodes().map(n => ({ ...n, local: undefined, key: undefined, ...(this.db.get<Record<string, any>>('SELECT * FROM nodes WHERE id=?', n.id) ?? {}), running: this.load(n.id) }));
  }
}
