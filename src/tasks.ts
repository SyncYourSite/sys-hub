// Gestionnaire de tâches du hub (tableau façon ClickUp / Plane), une liste par projet.
//
//   À faire → En cours → En test → À relire → Terminé
//
// Une tâche lancée avec un workflow suit ses agents toute seule: « En cours » quand un dev travaille, « En test » quand le
// testeur ou la sécurité prend la main, « À relire » quand le workflow attend ta relecture, « Terminé » à la livraison.
// Quand un manager découpe la tâche pour son équipe, chaque morceau devient une sous-tâche avec son dev et sa branche.
// Un workflow lancé ailleurs (graphe, VS Code, CLI) apparaît aussi au tableau: rien ne travaille sans carte.
// Les titres et descriptions sont du texte d'humain ou d'agent: l'interface les affiche toujours comme du texte.
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import { TASK_MAX, okEffort, okModel, toWho, whoOf, type PipelineEngine } from './pipeline.ts';
import type { RunManager } from './runs.ts';
import type { RunRow, TaskSpec } from './types.ts';
import { teamOfStep, PROJECT_RE, okBase, type ProjectConf } from './projectconf.ts';
import { okBranch } from './gitview.ts';
import { REQUEST_IMAGES, RUN_IMAGES, TASK_ATTACHMENTS, type ImageRef, type UploadRow, type Uploads } from './uploads.ts';

export const STATUSES = ['todo', 'doing', 'test', 'review', 'done'] as const;
export type TaskStatus = typeof STATUSES[number];
const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'];
const ACTIVE = ['pending', 'starting', 'running', 'waiting_human'];
/** Les colonnes du tableau, comme l'interface les nomme (historique des statuts). */
export const STATUS_LABEL: Record<TaskStatus, string> = { todo: 'À faire', doing: 'En cours', test: 'En test', review: 'À relire', done: 'Terminé' };
/** Qui a changé le statut: toi (dans l'interface), le suivi du workflow, ou le hub (lancement, pull request). */
export type By = 'toi' | 'workflow' | 'hub';
export const COMMENT_MAX = 10_000;
const TERMINAL = ['done', 'failed', 'lost', 'cancelled'];
interface CommentRow { id: string; task_id: string; ts: number; text: string; images: string | null; sent: string | null }
type Send = { mode: 'answer' | 'message' | 'chat' | null; runId: string | null; label: string | null; why: string | null };
const bad = (m: string, code = 400) => Object.assign(new Error(m), { code });
const ids = (raw: string | null): string[] => { try { const v = JSON.parse(raw ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

interface Row {
  id: string; project: string; num: number; title: string; description: string | null; status: TaskStatus; priority: string | null;
  parent_id: string | null; team_ref: string | null; pipeline: string | null; pipeline_run_id: string | null; branch: string | null;
  assignee: string | null; blocked: string | null; ext_source: string | null; ext_id: string | null; ext_url: string | null;
  position: number | null; created_at: number; updated_at: number; done_at: number | null;
  /** hub: écrite par un humain dans le hub; auto: carte d'un workflow lancé ailleurs; team: sous-tâche d'une équipe. */
  origin: string | null; deleted_at: number | null;
  /** Branche de base choisie pour cette tâche seule (null: celle du projet): ses branches en partent, sa pull request la vise. */
  base: string | null;
  /** Étapes du workflow à sauter pour cette tâche (JSON, ex. ["test","security"]): données au lancement, et au lancement en
   *  cours quand on les change. null: toutes. */
  skip: string | null;
  /** Branche que le hub a créée pour cette tâche (« Créer la branche »): supprimée avec elle si rien d'autre ne s'en sert. */
  own_branch: string | null;
  /** Modèle Claude et niveau d'effort de ses agents (null: ceux du workflow). */
  model: string | null; effort: string | null;
}
/** Champs réservés au hub (sous-tâches d'équipe, cartes automatiques): jamais repris d'une requête. */
/** Étapes à sauter d'une tâche: identifiants d'étapes (comme dans le workflow), 30 au plus. */
const STEP_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function parseSkip(v: unknown): string[] {
  if (v === null || v === '') return [];
  if (!Array.isArray(v) || v.length > 30) throw new Error('skip: liste d\'étapes attendue');
  const out = [...new Set(v.map(x => String(x).trim()))];
  for (const x of out) if (!STEP_ID.test(x)) throw new Error(`skip: étape invalide « ${x.slice(0, 40)} »`);
  return out;
}
const skipOf = (s: string | null | undefined): string[] => { try { const v = JSON.parse(s ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
interface Internal { parentId?: string; teamRef?: string; branch?: string; assignee?: string; origin?: 'hub' | 'auto' | 'team' }
interface TeamTaskRow { pipeline_run_id: string; step_id: string; round: number; key: string; title: string; details: string | null; state: string; agent: number | null; run_id: string | null; branch: string; note: string | null }
type AttRow = UploadRow & { task_id: string; added_at: number };

export interface TaskOpts {
  db: Db; engine: PipelineEngine; runs: RunManager;
  confOf: (project: string) => ProjectConf | null;
  /** Lance un workflow (id Brains « projet/fichier.yml ») sur une demande; renvoie l'id du lancement. images: identifiants
   *  d'uploads (pièces jointes et images des commentaires), donnés aux premiers agents. */
  /** base: la branche de base choisie pour la tâche (vide: celle du projet). */
  /** skip: les étapes à sauter (celles que ce workflow n'a pas sont ignorées). fast: lancement rapide d'une petite tâche. */
  start: (pipeline: string, task: string, repo: string, branch?: string, images?: string[], base?: string, skip?: string[], fast?: boolean, tuning?: { model?: string; effort?: string }) => Promise<string>;
  /** Images envoyées par l'humain: pièces jointes des tâches, images des commentaires. */
  uploads?: Uploads;
  /** Identifiant Brains d'un workflow d'après son nom (cartes des workflows lancés ailleurs). */
  pipelineId?: (project: string, name: string) => string | null;
  log: (m: string) => void;
  /** Dossier des pièces jointes (captures de l'agent observateur): <data>/task-files/<tâche>/<fichier>. */
  files?: string;
}

/** Pièces jointes permises: des images, reconnues à leurs premiers octets (jamais au nom ni au type annoncé). */
export function imageType(b: Buffer): { mime: 'image/png' | 'image/jpeg'; ext: 'png' | 'jpg' } | null {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  return null;
}

/** Préfixe des clés: initiales d'un nom composé (mon-site → MS), sinon les 4 premières lettres (demo → DEMO). */
export function keyPrefix(project: string): string {
  const words = project.split(/[-_.\s]+/).filter(Boolean);
  const k = words.length > 1 ? words.map(w => w[0]).join('') : project.slice(0, 4);
  return (k.replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'T').slice(0, 5);
}

const DESC_MAX = 12_000;          // la description reprise au lancement…
const DESC_KEEP = 6_000;          // …dont au moins ça quand les commentaires manquent de place
const TALK_HEAD = '\n\n## Commentaires sur la tâche\n';
const DESC_CUT = '\n[…] (description coupée : demande trop longue avec les commentaires)';
const talkLine = (c: CommentRow) => {
  const n = ids(c.images).length; const t = c.text.trim().slice(0, 2000).replace(/\n/g, '\n  ');
  return `- ${t || '(images seulement)'}${n ? ` (${n} image${n > 1 ? 's' : ''} jointe${n > 1 ? 's' : ''})` : ''}`;
};
const talkLeft = (k: number) => `(${k} commentaire${k > 1 ? 's' : ''} plus ancien${k > 1 ? 's' : ''} laissé${k > 1 ? 's' : ''} de côté : demande trop longue)`;
/** La demande d'un lancement: « CLÉ-n — titre », la description, puis les derniers commentaires (talk: du plus ancien au plus
 *  récent). Elle tient toujours dans ce que le moteur garde (TASK_MAX), sans coupe muette à la fin (là où sont tes consignes
 *  les plus récentes): trop longue, les commentaires les plus récents passent d'abord, la description est coupée (DESC_KEEP
 *  caractères gardés au moins) et les plus anciens commentaires sont laissés de côté, en le disant. kept: ceux repris. */
function launchText(head: string, description: string, talk: CommentRow[]): { text: string; kept: CommentRow[] } {
  const desc = description.slice(0, DESC_MAX); const lines = talk.map(talkLine);
  const full = `${head}${desc ? `\n\n${desc}` : ''}${lines.length ? `${TALK_HEAD}${lines.join('\n')}` : ''}`;
  if (full.length <= TASK_MAX) return { text: full, kept: talk };
  let room = TASK_MAX - head.length - (desc ? 2 + Math.min(desc.length, DESC_KEEP) + DESC_CUT.length : 0) - TALK_HEAD.length - talkLeft(10).length - 1;
  let from = lines.length;                                  // du plus récent au plus ancien, tant qu'il y a la place
  while (from > 0 && lines[from - 1]!.length + 1 <= room) { room -= lines[from - 1]!.length + 1; from--; }
  const body = [...(from ? [talkLeft(from)] : []), ...lines.slice(from)];
  const tail = body.length ? `${TALK_HEAD}${body.join('\n')}` : '';
  const left = TASK_MAX - head.length - tail.length - 2;    // la place de la description (après « \n\n »)
  const d = desc.length <= left ? desc : `${desc.slice(0, Math.max(0, left - DESC_CUT.length))}${DESC_CUT}`;
  return { text: `${head}${d ? `\n\n${d}` : ''}${tail}`, kept: talk.slice(from) };
}

export class TaskBoard extends EventEmitter {
  private o: TaskOpts; private launching = 0; private launchingIds = new Set<string>();
  constructor(o: TaskOpts) { super(); this.o = o; }
  private get db() { return this.o.db; }

  // une tâche supprimée reste en base (deleted_at): sa clé n'est jamais redonnée, et son workflow ne la recrée pas
  private row(id: string) { return this.db.get<Row>('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL', id); }
  private need(id: string) { const r = this.row(id); if (!r) throw Object.assign(new Error('tâche inconnue'), { code: 404 }); return r; }
  /** by: qui fait ce changement (historique des statuts, affiché dans l'activité de la tâche). */
  private touch(id: string, cols: Partial<Row>, by: By = 'hub') {
    const keys = Object.keys(cols); if (!keys.length) return;
    const before = cols.status ? this.row(id)?.status : undefined;
    const st = cols.status; const extra = st ? { done_at: st === 'done' ? Date.now() : null } : {};
    const all = { ...cols, ...extra, updated_at: Date.now() } as Record<string, unknown>;
    const ks = Object.keys(all);
    this.db.run(`UPDATE tasks SET ${ks.map(k => `${k}=?`).join(',')} WHERE id=? AND deleted_at IS NULL`, ...ks.map(k => all[k] as any), id);   // jamais une carte supprimée
    if (st && before && before !== st) this.event(id, 'status', `Statut : ${STATUS_LABEL[before] ?? before} → ${STATUS_LABEL[st] ?? st}`, by);
    const r = this.row(id); if (r) this.emit('change', { project: r.project, id });
  }
  private event(taskId: string, kind: string, text: string, by: By, data?: unknown) {
    this.db.run('INSERT INTO task_events(task_id,ts,kind,text,by,data) VALUES(?,?,?,?,?,?)', taskId, Date.now(), kind, text.slice(0, 2000), by, data === undefined ? null : JSON.stringify(data));
  }

  /** La carte d'un lancement, aussi d'un ancien lancement d'une carte relancée depuis (null: lancé sans carte, ou supprimée). */
  cardOf(prId: string): { id: string; key: string; title: string } | null {
    const r = this.db.get<Row>('SELECT * FROM tasks WHERE pipeline_run_id=? AND parent_id IS NULL AND deleted_at IS NULL', prId)
      ?? this.db.get<Row>('SELECT t.* FROM tasks t JOIN task_runs x ON x.task_id=t.id WHERE x.pipeline_run_id=? AND t.parent_id IS NULL AND t.deleted_at IS NULL', prId);
    return r ? { id: r.id, key: `${keyPrefix(r.project)}-${r.num}`, title: r.title } : null;
  }
  /** Les pull requests ouvertes pour la tâche (livraison de son workflow, ou « Pull request »), dans son activité: l'adresse de
   *  chacune, et les dépôts passés (rien de changé sur la branche). Rien d'ouvert: rien de noté (l'arrêt le dit). */
  notePrs(id: string, res: { repo: string; url?: string | null; exists?: true; skipped?: true }[], by: By) {
    const open = res.filter(x => x.url); const r = this.row(id); if (!open.length || !r) return;
    const parts = res.map(x => x.url ? `${x.repo} ${x.url}${x.exists ? ' (déjà ouverte)' : ''}` : x.skipped ? `${x.repo} : rien de changé` : null).filter(Boolean);
    this.event(id, 'pr', `${open.length > 1 ? 'Pull requests' : 'Pull request'} : ${parts.join(' · ')}`, by, { prs: open.map(x => ({ repo: x.repo, url: x.url })) });
    // la carte a changé: son panneau ouvert relit son activité
    this.db.run('UPDATE tasks SET updated_at=? WHERE id=? AND deleted_at IS NULL', Date.now(), id);
    this.emit('change', { project: r.project, id });
  }

  /** La branche de la tâche a pris sa base à jour, ou un conflit a été confié à un agent. */
  noteSync(prId: string, text: string) { const c = this.cardOf(prId); if (c) { this.event(c.id, 'sync', text, 'hub'); this.emit('change', { project: this.row(c.id)!.project, id: c.id }); } }

  // ───────────── lecture ─────────────
  list(project: string) {
    if (!PROJECT_RE.test(project)) throw new Error('projet invalide');
    const rows = this.db.all<Row>('SELECT * FROM tasks WHERE project=? AND deleted_at IS NULL ORDER BY position, created_at DESC', project);
    const kids = new Map<string, Row[]>();
    for (const r of rows) if (r.parent_id) { const a = kids.get(r.parent_id) ?? []; a.push(r); kids.set(r.parent_id, a); }
    // pièces jointes et nombre de commentaires du projet: deux requêtes pour tout le tableau
    const att = new Map<string, AttRow[]>();
    for (const a of this.db.all<AttRow>(`SELECT a.task_id, a.added_at, u.* FROM task_attachments a JOIN uploads u ON u.id = a.upload_id JOIN tasks t ON t.id = a.task_id
      WHERE t.project=? AND t.deleted_at IS NULL ORDER BY a.added_at, a.rowid`, project)) { const l = att.get(a.task_id) ?? []; l.push(a); att.set(a.task_id, l); }
    const cc = new Map(this.db.all<{ task_id: string; n: number }>(`SELECT c.task_id, COUNT(*) AS n FROM task_comments c JOIN tasks t ON t.id = c.task_id
      WHERE t.project=? AND t.deleted_at IS NULL GROUP BY c.task_id`, project).map(x => [x.task_id, x.n]));
    return rows.map(r => this.view(r, kids.get(r.id) ?? [], att.get(r.id) ?? [], cc.get(r.id) ?? 0));
  }
  get(id: string) {
    const r = this.need(id);
    return this.view(r, this.db.all<Row>('SELECT * FROM tasks WHERE parent_id=? AND deleted_at IS NULL ORDER BY position', id), this.attachmentRows(id),
      this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM task_comments WHERE task_id=?', id)?.n ?? 0);
  }
  private attachmentRows(id: string) {
    return this.db.all<AttRow>('SELECT a.task_id, a.added_at, u.* FROM task_attachments a JOIN uploads u ON u.id = a.upload_id WHERE a.task_id=? ORDER BY a.added_at, a.rowid', id);
  }

  private view(r: Row, kids: Row[], att: AttRow[] = [], comments = 0) {
    const attachments = att.map(a => ({ id: a.id, url: `/api/uploads/${a.id}`, name: a.name ?? 'image', type: a.mime, size: a.size, addedAt: a.added_at }));
    return {
      id: r.id, key: `${keyPrefix(r.project)}-${r.num}`, project: r.project, title: r.title, description: r.description ?? '', status: r.status,
      priority: r.priority ?? 'none', parentId: r.parent_id, teamRef: r.team_ref, pipeline: r.pipeline, pipelineRunId: r.pipeline_run_id, branch: r.branch, base: r.base ?? null,
      skip: skipOf(r.skip), model: r.model ?? null, effort: r.effort ?? null,
      assignee: r.assignee, blocked: r.blocked, ext: r.ext_id ? { source: r.ext_source, id: r.ext_id, url: r.ext_url } : null,
      position: r.position ?? 0, createdAt: r.created_at, updatedAt: r.updated_at, doneAt: r.done_at, origin: r.origin ?? 'hub',
      children: kids.length ? { total: kids.length, done: kids.filter(k => k.status === 'done').length } : null,
      live: this.liveOf(r),
      // pièces jointes (des images), la première en couverture de la carte; nombre de commentaires
      attachments, cover: attachments[0]?.url ?? null, commentCount: comments,
    };
  }

  /** Qui travaille sur la tâche maintenant (étape, rôle, serveur, état de la session). */
  private liveOf(r: Row) {
    if (r.team_ref) {
      const [prId, stepId, round, key] = r.team_ref.split(':');
      const t = this.db.get<TeamTaskRow>('SELECT * FROM team_tasks WHERE pipeline_run_id=? AND step_id=? AND round=? AND key=?', prId, stepId, Number(round), key);
      const run = t?.run_id ? this.last(t.run_id) : undefined;
      // une sous-tâche finie n'a plus d'agent « en direct » (le dev qui l'a faite reste dans assignee)
      return run && ACTIVE.includes(run.state) ? { pipelineState: null, step: stepId, role: run.role, runId: run.id, nodeId: run.node_id, runState: run.state, waitingFor: run.waiting_for, agent: t?.agent ? `Dev ${t.agent}` : null } : null;
    }
    if (!r.pipeline_run_id) return null;
    const pr = this.db.get<{ state: string; stuck_reason: string | null }>('SELECT state, stuck_reason FROM pipeline_runs WHERE id=?', r.pipeline_run_id);
    if (!pr) return null;
    const act = this.db.all<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND state IN ('pending','starting','running','waiting_human') AND (purpose IS NULL OR purpose NOT IN ('chat','preview','debug','debug-app')) ORDER BY created_at DESC`, r.pipeline_run_id);
    const run = act.find(x => x.state === 'waiting_human') ?? act[0];
    const gate = this.db.get<{ id: string; step_id: string }>(`SELECT id, step_id FROM gates WHERE pipeline_run_id=? AND state='pending' ORDER BY created_at DESC LIMIT 1`, r.pipeline_run_id);
    return { pipelineState: pr.state, stuck: pr.stuck_reason, step: run?.step_id ?? gate?.step_id ?? null, role: run?.role ?? null, runId: run?.id ?? null, nodeId: run?.node_id ?? null,
      runState: run?.state ?? null, waitingFor: run?.waiting_for ?? null, gateId: gate?.id ?? null, active: act.length, agent: null };
  }
  private last(id: string): RunRow | undefined {
    let r = this.o.runs.get(id);
    for (let k = 0; r?.resolved_by && k < 100; k++) { const n = this.o.runs.get(r.resolved_by); if (!n) break; r = n; }
    return r;
  }

  // ───────────── écriture ─────────────
  /** Nouvelle tâche. `input` vient d'un humain (titre, description, priorité, statut); `internal` seulement du hub. */
  create(project: string, input: { title?: unknown; description?: unknown; priority?: unknown; status?: unknown; model?: unknown; effort?: unknown }, internal: Internal = {}) {
    if (!PROJECT_RE.test(project)) throw new Error('projet invalide');
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!title) throw new Error('titre requis');
    // absente: la valeur par défaut; présente mais inconnue: refusée (comme une modification)
    if (input.status != null && input.status !== '' && !STATUSES.includes(input.status as TaskStatus)) throw new Error('statut inconnu');
    if (input.priority != null && input.priority !== '' && !PRIORITIES.includes(String(input.priority))) throw new Error('priorité inconnue');
    const status = (input.status || 'todo') as TaskStatus; const priority = String(input.priority || 'none');
    if (internal.branch != null && !okBranch(internal.branch)) throw new Error('branche invalide');
    const model = okModel(input.model); const effort = okEffort(input.effort);
    const id = `t_${randomBytes(6).toString('hex')}`; const now = Date.now();
    // le numéro compte aussi les tâches supprimées: une clé (DEMO-12) désigne toujours la même tâche (branches, PR, contexte)
    const num = (this.db.get<{ n: number | null }>('SELECT MAX(num) n FROM tasks WHERE project=?', project)?.n ?? 0) + 1;
    const top = this.db.get<{ p: number | null }>('SELECT MIN(position) p FROM tasks WHERE project=? AND status=? AND deleted_at IS NULL', project, status)?.p ?? 0;
    this.db.run(`INSERT INTO tasks(id,project,num,title,description,status,priority,parent_id,team_ref,branch,assignee,position,created_at,updated_at,done_at,origin,model,effort) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, project, num, title, String(input.description ?? '').slice(0, 20_000), status, priority, internal.parentId ?? null, internal.teamRef ?? null, internal.branch ?? null, internal.assignee ?? null, top - 1, now, now, status === 'done' ? now : null, internal.origin ?? 'hub', model, effort);
    this.emit('change', { project, id });
    return this.get(id);
  }

  /** by: « toi » pour une modification depuis l'interface, « hub » quand le hub la fait (pull request ouverte…). */
  update(id: string, p: { title?: unknown; description?: unknown; status?: unknown; priority?: unknown; position?: unknown; branch?: unknown; base?: unknown; skip?: unknown; model?: unknown; effort?: unknown }, by: By = 'toi') {
    const r = this.need(id); const cols: Partial<Row> = {};
    if (p.title !== undefined) { const t = String(p.title).replace(/\s+/g, ' ').trim().slice(0, 200); if (!t) throw new Error('titre requis'); cols.title = t; }
    if (p.description !== undefined) cols.description = String(p.description).slice(0, 20_000);
    if (p.status !== undefined) { if (!STATUSES.includes(p.status as TaskStatus)) throw new Error('statut inconnu'); cols.status = p.status as TaskStatus; if (cols.status !== r.status) cols.blocked = null; }
    if (p.priority !== undefined) { if (!PRIORITIES.includes(String(p.priority))) throw new Error('priorité inconnue'); cols.priority = String(p.priority); }
    if (p.position !== undefined) { const n = Number(p.position); if (!Number.isFinite(n)) throw new Error('position invalide'); cols.position = n; }
    if (p.branch !== undefined) { const b = String(p.branch ?? '').trim(); if (b && !okBranch(b)) throw new Error('branche invalide'); cols.branch = b || null; }
    // branche de base de cette tâche seule (vide: celle du projet); jamais sa propre branche de travail
    if (p.base !== undefined) {
      const b = String(p.base ?? '').trim(); if (b && !okBase(b)) throw new Error('branche de base invalide');
      if (b && b === (cols.branch !== undefined ? cols.branch : r.branch)) throw new Error('la branche de base ne peut pas être la branche de la tâche');
      if (b !== (r.base ?? '')) this.event(id, 'base', b ? `Branche de base : ${b}` : 'Branche de base : celle du projet', by);
      cols.base = b || null;
    }
    // étapes à sauter (ex. test et sécurité, pour relire soi-même l'application): gardées pour les prochains lancements, et
    // données tout de suite au lancement en cours (celles qui n'ont pas encore commencé)
    let live: string[] | null = null;
    if (p.skip !== undefined) {
      const list = parseSkip(p.skip);
      const was = skipOf(r.skip);
      if (list.join(',') !== was.join(',')) this.event(id, 'skip', list.length ? `Étapes sautées : ${list.join(', ')}` : 'Toutes les étapes du workflow seront lancées', by);
      cols.skip = list.length ? JSON.stringify(list) : null; live = list;
    }
    // modèle et effort des agents de cette tâche: gardés pour les prochains lancements, et donnés tout de suite au lancement
    // en cours (les agents déjà partis gardent les leurs)
    const tuning: { model?: string | null; effort?: string | null } = {};
    if (p.model !== undefined) tuning.model = okModel(p.model);
    if (p.effort !== undefined) tuning.effort = okEffort(p.effort);
    if (r.parent_id && Object.keys(tuning).length) throw new Error('le modèle et l\'effort se choisissent sur la tâche parente');
    if (tuning.model !== undefined && tuning.model !== (r.model ?? null)) this.event(id, 'model', tuning.model ? `Modèle Claude : ${tuning.model}` : 'Modèle Claude : celui du workflow', by);
    if (tuning.effort !== undefined && tuning.effort !== (r.effort ?? null)) this.event(id, 'effort', tuning.effort ? `Effort : ${tuning.effort}` : 'Effort : celui du workflow', by);
    Object.assign(cols, tuning);
    this.touch(id, cols, by);
    if (Object.keys(tuning).length && r.pipeline_run_id) {
      const pr = this.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', r.pipeline_run_id);
      if (pr && !['done', 'cancelled'].includes(pr.state)) this.o.engine.setTuning(r.pipeline_run_id, tuning);
    }
    if (live && r.pipeline_run_id) {
      const pr = this.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', r.pipeline_run_id);
      const known = new Set((this.o.engine.snapshot(r.pipeline_run_id)?.steps ?? []).filter(s => s.type !== 'input').map(s => s.id));
      if (pr && !['done', 'cancelled'].includes(pr.state)) this.o.engine.setSkip(r.pipeline_run_id, live.filter(x => known.has(x)));
    }
    return this.get(id);
  }

  /** « Créer la branche »: elle est à cette tâche (une branche seulement choisie ne l'est pas). */
  madeBranch(id: string, branch: string) { this.need(id); this.touch(id, { branch, own_branch: branch }); }

  /** Une branche supprimée depuis le panneau Git, dans ce dépôt: les tâches du projet qui l'avaient restent, sans elle (partie
   *  d'un dépôt lié seulement: elles la gardent dans les autres). Le dernier commit reste noté, pour la retrouver. */
  branchGone(project: string, branch: string, repo: string, sha: string | null) {
    for (const r of this.db.all<Row>('SELECT * FROM tasks WHERE project=? AND deleted_at IS NULL AND (branch=? OR own_branch=?)', project, branch, branch)) {
      this.event(r.id, 'branch', `Branche ${branch} supprimée${repo === project ? '' : ` (${repo})`}${sha ? `, dernier commit ${sha}` : ''}`, 'toi');
      this.touch(r.id, repo === project ? { branch: r.branch === branch ? null : r.branch, own_branch: r.own_branch === branch ? null : r.own_branch } : { branch: r.branch });
    }
  }

  /** Les branches que cette tâche a fait créer (ses lancements, ceux de l'équipe, « Créer la branche ») et les lancements qui
   *  sont à elle. À lire avant remove(), qui efface les liens vers les lancements. */
  owned(id: string): { ids: string[]; runs: string[]; branches: string[]; foreign: string[] } {
    const r = this.need(id); const key = `${keyPrefix(r.project)}-${r.num}`.toLowerCase();
    const rows = this.db.all<Row>('SELECT * FROM tasks WHERE (id=? OR parent_id=?) AND deleted_at IS NULL', id, id);
    const runs = [...new Set([r.pipeline_run_id, ...this.db.all<{ pipeline_run_id: string }>('SELECT pipeline_run_id FROM task_runs WHERE task_id=?', id).map(x => x.pipeline_run_id)].filter((x): x is string => !!x))];
    const all = new Set<string>(); for (const x of rows) for (const b of [x.branch, x.own_branch]) if (b) all.add(b);
    for (const p of runs) {
      const b = this.db.get<{ branch: string | null }>('SELECT branch FROM pipeline_runs WHERE id=?', p)?.branch; if (b) all.add(b);
      for (const t of this.db.all<{ branch: string | null }>('SELECT DISTINCT branch FROM team_tasks WHERE pipeline_run_id=?', p)) if (t.branch) all.add(t.branch);
    }
    // hub/…: nommée par le hub pour un lancement; feat/<clé>…: le nom proposé par « Créer la branche » (avant own_branch)
    const mine = (b: string) => b.startsWith('hub/') || rows.some(x => x.own_branch === b) || b === `feat/${key}` || b.startsWith(`feat/${key}-`)
      || [...all].some(x => b.startsWith(`${x}-`) && rows.some(y => y.own_branch === x));
    return { ids: rows.map(x => x.id), runs, branches: [...all].filter(mine), foreign: [...all].filter(b => !mine(b)) };
  }

  remove(id: string) {
    const r = this.need(id);
    // « Lancer » attend encore le moteur: supprimée maintenant, son workflow tournerait sans carte
    if (this.launchingIds.has(id)) throw new Error('cette tâche est en train d\'être lancée : réessaie dans un instant');
    if (r.pipeline_run_id) {
      const pr = this.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', r.pipeline_run_id);
      if (pr && ['running', 'waiting'].includes(pr.state)) throw new Error('un workflow travaille sur cette tâche : annule-le d\'abord');
    }
    if (r.team_ref) throw new Error('sous-tâche d\'une équipe : elle suit le workflow');
    const gone = this.db.all<{ id: string }>('SELECT id FROM tasks WHERE (id=? OR parent_id=?) AND deleted_at IS NULL', id, id).map(x => x.id);
    this.db.run('UPDATE tasks SET deleted_at=? WHERE (id=? OR parent_id=?) AND deleted_at IS NULL', Date.now(), id, id);
    this.dropFiles(gone);                                 // ses pièces jointes partent avec elle (disque compris)
    this.dropTalk(gone);                                  // commentaires, historique, images que plus rien ne cite, lancements
    this.emit('change', { project: r.project, id });
  }
  /** Tout ce qui pend à ces tâches (supprimées): commentaires, historique, pièces jointes (et les images que plus rien ne
   *  cite: disque compris), liens vers leurs lancements. La ligne de la tâche reste (deleted_at): sa clé n'est jamais redonnée. */
  private dropTalk(taskIds: string[]) {
    if (!taskIds.length) return;
    const q = taskIds.map(() => '?').join(',');
    const U = this.o.uploads; const freed: string[] = [];
    freed.push(...this.db.all<{ upload_id: string }>(`SELECT upload_id FROM task_attachments WHERE task_id IN (${q})`, ...taskIds).map(x => x.upload_id));
    for (const c of this.db.all<{ id: string; images: string | null }>(`SELECT id, images FROM task_comments WHERE task_id IN (${q})`, ...taskIds)) {
      freed.push(...ids(c.images)); U?.unlink('comment', c.id);
    }
    this.db.tx(() => {
      for (const t of ['task_comments', 'task_events', 'task_attachments', 'task_runs']) this.db.run(`DELETE FROM ${t} WHERE task_id IN (${q})`, ...taskIds);
    });
    U?.dropIfUnused(freed);
  }

  // ───────────── pièces jointes (captures de l'agent observateur) ─────────────
  /** Joint une image à une tâche: type reconnu à ses octets, nom de fichier choisi ici (jamais celui d'une requête). */
  addFile(taskId: string, f: { name: string; data: Buffer }) {
    const r = this.need(taskId); const type = imageType(f.data);
    if (!this.o.files) throw new Error('pièces jointes indisponibles');
    if (!type) throw new Error('seules les images PNG ou JPEG sont jointes');
    if (f.data.length > 5_000_000) throw new Error('image trop grosse');
    const id = `f_${randomBytes(6).toString('hex')}`; const dir = join(this.o.files, taskId); const path = join(dir, `${id}.${type.ext}`);
    mkdirSync(dir, { recursive: true }); writeFileSync(path, f.data);
    const name = (String(f.name).replace(/[^\w.() -]+/g, '-').replace(/\.(png|jpe?g)$/i, '').trim().slice(0, 80) || 'capture') + `.${type.ext}`;
    this.db.run('INSERT INTO task_files(id, task_id, name, mime, path, created_at) VALUES(?,?,?,?,?,?)', id, taskId, name, type.mime, path, Date.now());
    this.linkFile(taskId, id, path, name, Date.now());    // aussi en pièce jointe (couverture de la carte, donnée aux agents)
    this.emit('change', { project: r.project, id: taskId });
    return id;
  }
  /** Une image jointe à l'ancienne (task_files: captures de l'observateur) devient aussi une pièce jointe de la tâche. */
  private linkFile(taskId: string, fid: string, path: string, name: string, at: number) {
    const U = this.o.uploads; if (!U) return;
    const n = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM task_attachments WHERE task_id=?', taskId)?.n ?? 0;
    const u = n < TASK_ATTACHMENTS ? U.import(path, name) : undefined;
    if (u) this.db.run('INSERT OR IGNORE INTO task_attachments(task_id, upload_id, added_at) VALUES(?,?,?)', taskId, u.id, at);
    this.db.run('UPDATE task_files SET upload_id=? WHERE id=?', u?.id ?? '-', fid);   // « - »: rien à joindre (plus de place, image illisible)
  }
  /** Au démarrage du hub: les captures jointes avant les pièces jointes (task_files) le deviennent, une fois. */
  importFiles() {
    for (const f of this.db.all<{ id: string; task_id: string; name: string; path: string; created_at: number }>(
      'SELECT f.id, f.task_id, f.name, f.path, f.created_at FROM task_files f JOIN tasks t ON t.id = f.task_id WHERE f.upload_id IS NULL AND t.deleted_at IS NULL ORDER BY f.created_at')) {
      try { this.linkFile(f.task_id, f.id, f.path, f.name, f.created_at); } catch (e) { this.o.log(`pièce jointe ${f.id} : ${(e as Error).message}`); }
    }
  }
  /** Les pièces jointes d'une tâche, pour l'interface: jamais leur chemin sur le disque. attached: la capture est (ou a été)
   *  reprise en pièce jointe: l'interface ne la montre plus à part (même retirée ensuite, ou partagée avec une autre tâche). */
  files(taskId: string) {
    this.need(taskId);
    return this.db.all<{ id: string; name: string; mime: string; created_at: number; upload_id: string | null }>('SELECT id, name, mime, created_at, upload_id FROM task_files WHERE task_id=? ORDER BY created_at, rowid', taskId)
      .map(f => ({ id: f.id, name: f.name, mime: f.mime, createdAt: f.created_at, url: `/api/tasks/${taskId}/files/${f.id}`, attached: !!f.upload_id && f.upload_id !== '-' }));
  }
  /** Un fichier joint (route du hub qui le sert): son type et son chemin, gardés côté hub. */
  file(taskId: string, fid: string) {
    if (!this.row(taskId) || !/^f_[0-9a-f]{12}$/.test(fid)) return undefined;
    return this.db.get<{ name: string; mime: string; path: string }>('SELECT name, mime, path FROM task_files WHERE id=? AND task_id=?', fid, taskId);
  }
  private dropFiles(taskIds: string[]) {
    if (!taskIds.length) return;
    const q = taskIds.map(() => '?').join(',');
    this.db.run(`DELETE FROM task_files WHERE task_id IN (${q})`, ...taskIds);
    if (this.o.files) for (const t of taskIds) { try { rmSync(join(this.o.files, t), { recursive: true, force: true }); } catch { /* déjà parti */ } }
  }

  /** Lance un workflow sur la tâche: la demande = clé + titre + description; la tâche suit ensuite les agents. fast: « Rapide »,
   *  pour ce lancement seulement (un seul dev, puis ta relecture; les étapes à sauter de la tâche ne changent pas). */
  async launch(id: string, pipeline: string, opts: { fast?: boolean } = {}) {
    const r = this.need(id);
    if (r.parent_id) throw new Error('lance la tâche parente : ses sous-tâches suivent');
    // réservée tout de suite (avant le premier await): un double clic ne lance pas deux équipes
    if (this.launchingIds.has(id)) throw new Error('cette tâche est déjà en train d\'être lancée');
    if (r.pipeline_run_id) {
      const pr = this.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', r.pipeline_run_id);
      if (pr && ['running', 'waiting', 'stuck'].includes(pr.state)) throw new Error('un workflow travaille déjà sur cette tâche');
    }
    const key = `${keyPrefix(r.project)}-${r.num}`;
    // tes commentaires partent avec la tâche (les 10 derniers, du plus ancien au plus récent; les plus récents d'abord si la
    // demande est trop longue), avec leurs images et les pièces jointes de la tâche: 10 images au plus, les plus récentes d'abord
    const talk = this.db.all<CommentRow>('SELECT * FROM task_comments WHERE task_id=? ORDER BY ts DESC, rowid DESC LIMIT 10', id).reverse();
    const { text, kept } = launchText(`${key} — ${r.title}`, r.description ?? '', talk);
    const images = this.launchImages(id, kept);
    this.launching++; this.launchingIds.add(id);
    let prId: string;
    // une branche créée pour la tâche (« Créer la branche ») sert au workflow: les agents travaillent dedans. Seulement
    // si aucun workflow ne s'en est encore servi: les dossiers de travail d'un passage précédent la gardent ouverte sur
    // le serveur (git refuserait de l'ouvrir une 2e fois), comme ses branches d'équipe <branche>-<tâche>.
    const mine = r.branch && !r.branch.startsWith('hub/') && okBranch(r.branch) ? r.branch : undefined;
    const own = mine && !this.db.get('SELECT 1 AS x FROM pipeline_runs WHERE repo=? AND branch=? LIMIT 1', r.project, mine) ? mine : undefined;
    try { prId = await this.o.start(pipeline, text, r.project, own, images.length ? images : undefined, r.base ?? undefined, skipOf(r.skip), opts.fast === true, { ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}) }); }
    finally { this.launching--; this.launchingIds.delete(id); }
    // chaque lancement reste à sa carte: un ancien (relancée depuis) ne crée jamais de carte « auto » ni ne change son statut
    for (const p of [r.pipeline_run_id, prId]) if (p) this.db.run('INSERT OR IGNORE INTO task_runs(pipeline_run_id, task_id, created_at) VALUES(?,?,?)', p, id, Date.now());
    // relancée: les sous-tâches pas finies des lancements précédents disparaissent (comme à une nouvelle manche)
    this.db.run(`UPDATE tasks SET deleted_at=? WHERE parent_id=? AND team_ref IS NOT NULL AND team_ref NOT LIKE ? AND status<>'done' AND deleted_at IS NULL`, Date.now(), id, `${prId}:%`);
    const pr = this.db.get<{ pipeline: string; branch: string }>('SELECT pipeline, branch FROM pipeline_runs WHERE id=?', prId);
    // l'identifiant Brains (« demo/vite.yml »): c'est lui qu'ouvre « Voir le workflow »
    this.touch(id, { pipeline, pipeline_run_id: prId, branch: pr?.branch ?? null, status: 'doing', blocked: null }, 'hub');
    this.o.log(`tâche ${key} lancée ${opts.fast ? 'en rapide ' : ''}avec le workflow ${pr?.pipeline ?? pipeline} (branche ${pr?.branch ?? '?'})`);
    this.sync(prId);
    return { id, pipelineRunId: prId, branch: pr?.branch ?? null };
  }
  /** Les images d'un lancement: pièces jointes de la tâche et images de ses commentaires, les plus récentes d'abord (10 au plus,
   *  celles encore sur le disque). */
  private launchImages(id: string, talk: CommentRow[]): string[] {
    const U = this.o.uploads; if (!U) return [];
    const all = [...this.attachmentRows(id).map(a => ({ id: a.id, at: a.added_at })), ...talk.flatMap(c => ids(c.images).map(x => ({ id: x, at: c.ts })))];
    const out: string[] = [];
    for (const x of all.sort((a, b) => b.at - a.at)) if (!out.includes(x.id) && U.file(x.id)) { out.push(x.id); if (out.length >= RUN_IMAGES) break; }
    return out;
  }

  // ───────────── pièces jointes (images envoyées depuis l'interface) ─────────────
  /** Ajoute des images (identifiants d'uploads, 6 par requête) aux pièces jointes de la tâche: 20 au plus par tâche. */
  addAttachments(id: string, images: unknown) {
    const r = this.need(id); const U = this.o.uploads; if (!U) throw bad('pièces jointes indisponibles sur ce hub');
    const rows = U.resolve(images, REQUEST_IMAGES); if (!rows.length) throw bad('aucune image à joindre');
    const have = new Set(this.db.all<{ upload_id: string }>('SELECT upload_id FROM task_attachments WHERE task_id=?', id).map(x => x.upload_id));
    const add = rows.filter(x => !have.has(x.id));
    if (have.size + add.length > TASK_ATTACHMENTS) throw bad(`${TASK_ATTACHMENTS} pièces jointes au plus par tâche (elle en a ${have.size})`);
    const now = Date.now();
    add.forEach((x, i) => this.db.run('INSERT OR IGNORE INTO task_attachments(task_id, upload_id, added_at) VALUES(?,?,?)', id, x.id, now + i));
    this.emit('change', { project: r.project, id });
    return this.get(id);
  }
  removeAttachment(id: string, uploadId: string) {
    const r = this.need(id);
    const res = this.db.run('DELETE FROM task_attachments WHERE task_id=? AND upload_id=?', id, String(uploadId));
    if (!Number(res.changes)) throw bad('pièce jointe inconnue', 404);
    this.o.uploads?.dropIfUnused([String(uploadId)]);
    this.emit('change', { project: r.project, id });
    return this.get(id);
  }

  // ───────────── discussion: commentaires, réponses des agents, historique ─────────────
  private images(raw: string | null): ImageRef[] { return this.o.uploads ? this.o.uploads.refs(ids(raw)) : []; }
  private commentView(c: CommentRow) {
    let sent: unknown = null; try { sent = c.sent ? JSON.parse(c.sent) : null; } catch { /* illisible: pas envoyé */ }
    return { kind: 'comment' as const, id: c.id, ts: c.ts, text: c.text, images: this.images(c.images), sent };
  }
  /** Les lancements de la tâche (le dernier compris), du plus ancien au plus récent. */
  private launchesOf(r: Row) {
    if (r.team_ref) return [];
    return this.db.all<{ id: string; pipeline: string; state: string; created_at: number; finished_at: number | null; stuck_step: string | null }>(
      `SELECT id, pipeline, state, created_at, finished_at, stuck_step FROM pipeline_runs WHERE id IN (SELECT pipeline_run_id FROM task_runs WHERE task_id=?) OR id=? ORDER BY created_at`, r.id, r.pipeline_run_id ?? '');
  }
  /** Les runs d'agent de la tâche: ceux de ses workflows (discussions comprises), ou la session du dev d'une sous-tâche. */
  private agentRuns(r: Row, prIds: string[]): RunRow[] {
    let rows: RunRow[];
    if (r.team_ref) {
      const [prId, stepId, round, key] = r.team_ref.split(':');
      const t = this.db.get<TeamTaskRow>('SELECT * FROM team_tasks WHERE pipeline_run_id=? AND step_id=? AND round=? AND key=?', prId, stepId, Number(round), key);
      rows = t?.run_id ? this.o.runs.chain(t.run_id).map(x => this.o.runs.get(x)).filter((x): x is RunRow => !!x) : [];
    } else {
      if (!prIds.length) return [];
      rows = this.db.all<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id IN (${prIds.map(() => '?').join(',')}) AND (purpose IS NULL OR purpose='chat') ORDER BY created_at, rowid`, ...prIds);
    }
    return rows.filter(x => { try { return ((JSON.parse(x.task) as TaskSpec).kind ?? 'agent') === 'agent'; } catch { return false; } });
  }
  /** Qui est l'agent d'un run, en mots simples: « Dev 2 » dans une équipe, sinon d'après son rôle (« le manager »). */
  private whoRun(x: RunRow): string {
    const t = x.pipeline_run_id ? this.o.engine.taskOfRun(x) : undefined;
    if (t?.agent) return `Dev ${t.agent}`;
    return whoOf({ id: x.step_id ?? '', type: 'agent', role: x.role ?? undefined });
  }

  /** Où « Envoyer à l'agent » irait maintenant: répondre à une question, écrire à un agent qui travaille (comme la console),
   *  reprendre la dernière session terminée du workflow en cours; sinon null et pourquoi. */
  sendTarget(id: string): Send { return this.sendOf(this.need(id)); }
  private sendOf(r: Row): Send {
    const none = (why: string): Send => ({ mode: null, runId: null, label: null, why });
    const cur = r.team_ref ? [] : r.pipeline_run_id ? [r.pipeline_run_id] : [];
    if (!r.team_ref && !cur.length) return none('aucun agent ne travaille sur cette tâche : lance-la avec un workflow, tes commentaires partiront avec');
    const runs = this.agentRuns(r, cur).reverse();                                     // le plus récent d'abord
    if (!runs.length) return none(r.team_ref ? 'le dev de cette sous-tâche n\'a pas encore commencé' : 'aucun agent n\'a encore démarré sur cette tâche');
    const q = runs.find(x => x.state === 'waiting_human' && x.waiting_for === 'question');
    if (q) return { mode: 'answer', runId: q.id, label: `Répondre ${toWho(this.whoRun(q))}`, why: null };
    const act = runs.find(x => x.state === 'starting' || x.state === 'running');
    if (act) return { mode: 'message', runId: act.id, label: `Envoyer ${toWho(this.whoRun(act))}`, why: null };
    if (runs.some(x => x.state === 'waiting_human')) return none('l\'agent attend ton autorisation : autorise-le ou continue sans depuis sa console, puis écris-lui');
    if (runs.some(x => x.state === 'pending')) return none('l\'agent n\'a pas encore démarré : réessaie dans un instant');
    const fin = runs.find(x => TERMINAL.includes(x.state) && !!x.session_id);
    if (!fin) return none('aucune session d\'agent à reprendre sur cette tâche');
    // le workflow arrêté repart avec ton message: le test même de l'envoi (messageIfStuck), jamais une promesse qu'il ne tient
    // pas (run en échec ou perdu, dev d'une équipe: une discussion, le workflow reste arrêté, « Relancer » le fait repartir)
    const resumes = this.o.engine.resumesOnMessage(fin.id);
    return { mode: 'chat', runId: fin.id, label: `Envoyer ${toWho(this.whoRun(fin))}${resumes ? ' (le workflow reprend)' : ''}`, why: null };
  }

  /** Nouveau commentaire: du texte (10 000 caractères au plus), des images (6 au plus), ou les deux. send: il part aussi à
   *  l'agent que désigne sendTarget (même logique que la console), et le commentaire garde où il est allé. */
  async comment(id: string, input: { text?: unknown; images?: unknown; send?: unknown }) {
    const r = this.need(id);
    const text = String(input.text ?? '').trim();
    if (text.length > COMMENT_MAX) throw bad(`commentaire trop long : ${COMMENT_MAX} caractères au plus`);
    const U = this.o.uploads;
    const has = Array.isArray(input.images) ? input.images.length > 0 : input.images != null;
    if (has && !U) throw bad('images indisponibles sur ce hub');
    const rows = U ? U.resolve(input.images, REQUEST_IMAGES) : [];
    if (!text && !rows.length) throw bad('commentaire vide : écris un texte ou joins une image');
    const cid = `c_${randomBytes(6).toString('hex')}`; const imgs = rows.map(x => x.id);
    this.db.run('INSERT INTO task_comments(id, task_id, ts, text, images, sent) VALUES(?,?,?,?,?,?)', cid, id, Date.now(), text, imgs.length ? JSON.stringify(imgs) : null, null);
    if (imgs.length) U!.link(imgs, 'comment', cid);
    let sent: { mode: string; runId: string; label: string } | null = null; let why: string | null = null;
    if (input.send === true) {
      const s = this.sendOf(r);
      if (!s.mode || !s.runId) why = s.why;
      else {
        try {
          // la logique de la console: workflow arrêté sur cette étape → elle reprend; sinon réponse, interruption ou reprise
          const res = this.o.engine.messageIfStuck(s.runId, text, imgs) ?? await this.o.runs.message(s.runId, text, imgs);
          const mode = res.mode === 'interrupt' ? 'message' : res.mode === 'resume' ? 'chat' : res.mode;
          sent = { mode, runId: res.id, label: s.label! };
          this.db.run('UPDATE task_comments SET sent=? WHERE id=?', JSON.stringify(sent), cid);
        } catch (e) { why = (e as Error).message; }
      }
    }
    this.emit('change', { project: r.project, id });
    return { comment: this.commentView(this.db.get<CommentRow>('SELECT * FROM task_comments WHERE id=?', cid)!), sent, why };
  }
  deleteComment(id: string, cid: string) {
    const r = this.need(id);
    const c = this.db.get<CommentRow>('SELECT * FROM task_comments WHERE id=? AND task_id=?', String(cid), id);
    if (!c) throw bad('commentaire inconnu', 404);
    this.db.run('DELETE FROM task_comments WHERE id=?', c.id);
    const U = this.o.uploads; if (U) { U.unlink('comment', c.id); U.dropIfUnused(ids(c.images)); }
    this.emit('change', { project: r.project, id });
  }

  /** L'activité d'une tâche, du plus ancien au plus récent (200 au plus): tes commentaires, ce que ses agents ont dit à la fin
   *  de leur session, et l'historique (statuts, lancements, relectures, corrections, fin ou arrêt du workflow). Avec où
   *  « Envoyer à l'agent » irait (send) et la relecture qui t'attend (review). */
  activity(id: string) {
    const r = this.need(id);
    const items: { kind: string; ts: number; [k: string]: unknown }[] = [];
    for (const c of this.db.all<CommentRow>('SELECT * FROM task_comments WHERE task_id=? ORDER BY ts, rowid', id)) items.push(this.commentView(c));
    for (const e of this.db.all<{ ts: number; kind: string; text: string; by: string | null }>('SELECT ts, kind, text, by FROM task_events WHERE task_id=? ORDER BY ts, id', id))
      items.push({ kind: 'event', ts: e.ts, text: e.text, event: e.kind, ...(e.by ? { by: e.by } : {}) });
    const prs = this.launchesOf(r);
    for (const p of prs) {
      items.push({ kind: 'event', ts: p.created_at, text: `Workflow « ${p.pipeline} » lancé`, event: 'launched' });
      for (const g of this.db.all<{ id: string; state: string; decision: string | null; comment: string | null; images: string | null; direct: number | null; created_at: number; decided_at: number | null }>(
        'SELECT id, state, decision, comment, images, direct, created_at, decided_at FROM gates WHERE pipeline_run_id=? ORDER BY created_at', p.id)) {
        items.push({ kind: 'event', ts: g.created_at, text: 'Relecture humaine demandée', event: 'review', gateId: g.id });
        if (g.state !== 'decided' || !g.decided_at) continue;
        const c = (g.comment ?? '').trim(); const images = this.images(g.images);
        items.push(g.decision === 'fix'
          ? { kind: 'event', ts: g.decided_at, text: `Correction ${g.direct ? 'rapide ' : ''}demandée${c ? ` : ${c}` : ''}`, event: 'fix', gateId: g.id, ...(images.length ? { images } : {}) }
          : { kind: 'event', ts: g.decided_at, text: `Relecture validée${c ? ` : ${c}` : ''}`, event: 'validated', gateId: g.id, ...(images.length ? { images } : {}) });
      }
      if (p.state === 'done' && p.finished_at) items.push({ kind: 'event', ts: p.finished_at, text: 'Workflow terminé', event: 'done' });
      if (p.state === 'cancelled' && p.finished_at) items.push({ kind: 'event', ts: p.finished_at, text: 'Workflow annulé', event: 'cancelled' });
    }
    for (const x of this.agentRuns(r, prs.map(p => p.id))) {
      let text = (x.result_text ?? '').trim();
      if (x.state === 'waiting_human' && x.waiting_for === 'question') {
        const q = this.o.runs.questionOf(x);
        if (q) text = `${text ? `${text}\n\n` : ''}Question : ${q.question}${q.options?.length ? `\n${q.options.map(o => `- ${o}`).join('\n')}` : ''}`;
      } else if (!TERMINAL.includes(x.state)) continue;                                  // il travaille encore: il parlera à la fin
      if (!text) continue;
      const t = x.pipeline_run_id ? this.o.engine.taskOfRun(x) : undefined;
      items.push({ kind: 'agent', ts: x.finished_at ?? x.created_at, runId: x.id, role: x.role, stepId: x.step_id, teamKey: t?.key ?? null, node: x.node_id,
        text: text.slice(0, 1500), state: x.state, ...(x.purpose === 'chat' ? { chat: true } : {}) });
    }
    items.sort((a, b) => a.ts - b.ts);
    const gate = !r.team_ref && r.pipeline_run_id ? this.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending' ORDER BY created_at DESC LIMIT 1`, r.pipeline_run_id) : undefined;
    // review: où repartirait une correction (fixTarget) et, si personne ne peut la recevoir, pourquoi (fixWhy)
    return { items: items.slice(-200), send: this.sendOf(r), review: gate ? { gateId: gate.id, ...this.o.engine.fixInfo(gate.id) } : null };
  }

  // ───────────── suivi automatique ─────────────
  attach() {
    const { engine, runs } = this.o;
    this.safe(() => this.importFiles());
    engine.on('pipeline:state', (e: { prId: string }) => this.safe(() => this.sync(e.prId)));
    engine.on('gate:opened', (e: { prId: string }) => this.safe(() => this.sync(e.prId)));
    engine.on('sync', (e: { prId: string; text: string }) => this.safe(() => this.noteSync(e.prId, e.text)));
    engine.on('gate:decided', (e: { prId: string }) => this.safe(() => this.sync(e.prId)));   // l'activité de la tâche change
    runs.on('run:state', (r: RunRow) => { if (r.pipeline_run_id) this.safe(() => this.sync(r.pipeline_run_id!)); });
    engine.on('team:round', (e: { prId: string; stepId: string; round: number; tasks: TeamTaskRow[] }) => this.safe(() => this.onRound(e)));
    engine.on('team:task', (t: TeamTaskRow) => this.safe(() => this.onTeamTask(t)));
  }
  private safe(fn: () => void) { try { fn(); } catch (e) { this.o.log(`tâches : ${(e as Error).message}`); } }

  /** Statut d'une tâche d'après son workflow: null = on ne touche pas (bloqué, annulé, rien d'actif). */
  private derive(prId: string): { status: TaskStatus | null; blocked: string | null; stuck?: boolean } {
    const snap = this.o.engine.snapshot(prId); if (!snap) return { status: null, blocked: null };
    if (snap.state === 'done') return { status: 'done', blocked: null };
    if (snap.state === 'cancelled') return { status: null, blocked: 'workflow annulé' };
    if (snap.state === 'stuck') return { status: null, blocked: String(snap.stuckReason ?? 'workflow bloqué').slice(0, 300), stuck: true };
    const conf = this.o.confOf(snap.repo) ?? null;
    const live = snap.steps.filter((s: any) => ['pending', 'starting', 'running', 'waiting_human', 'waiting_gate'].includes(s.state) || (s.type === 'team' && ['running', 'merging'].includes(s.state)));
    if (live.some((s: any) => s.type === 'gate')) return { status: 'review', blocked: null };
    const team = (s: any) => conf ? teamOfStep(s, conf) : /^(qa|test)/.test(String(s.role ?? '')) || s.script === 'scan' ? 'test' : 'dev';
    if (live.some((s: any) => ['test', 'security'].includes(team(s) as string))) return { status: 'test', blocked: null };
    if (live.length) return { status: 'doing', blocked: null };
    return { status: null, blocked: null };
  }

  sync(prId: string) {
    let t = this.db.get<Row>('SELECT * FROM tasks WHERE pipeline_run_id=? AND parent_id IS NULL ORDER BY deleted_at IS NOT NULL', prId);
    if (t?.deleted_at) return;                            // carte supprimée par toi: son workflow ne la fait pas revenir
    if (!t) {
      if (this.launching) return;                         // la tâche qui lance ce workflow va s'y relier
      // ancien lancement d'une carte relancée depuis (discussion dans sa console, annulation tardive): elle ne bouge pas
      if (this.db.get('SELECT 1 AS x FROM task_runs WHERE pipeline_run_id=?', prId)) return;
      const pr = this.db.get<{ pipeline: string; task: string; repo: string; branch: string; created_at: number }>('SELECT pipeline, task, repo, branch, created_at FROM pipeline_runs WHERE id=?', prId);
      if (!pr || !PROJECT_RE.test(pr.repo || '')) return;
      if (Date.now() - pr.created_at > 7 * 86_400_000) return;   // vieux lancements: pas de carte rétroactive
      // lancé avant ce suivi, ou carte supprimée depuis (remove efface ses liens): la demande « CLÉ-n — titre » (écrite par
      // launch) est celle d'une carte qui existe déjà et qui a été relancée depuis (son lancement actuel est plus récent). La clé
      // suffit: elle n'est jamais redonnée, et la carte a pu être renommée depuis (le titre de l'en-tête est alors l'ancien).
      // Un nouveau workflow qui reprend cet en-tête (plus récent que le lancement actuel de la carte) garde sa propre carte.
      const k = /^([A-Z0-9]{1,5})-(\d+) — /.exec(pr.task.split('\n')[0] ?? '');
      const old = k && k[1] === keyPrefix(pr.repo) ? this.db.get<{ id: string; cur: string | null; cur_at: number | null; gone: number | null }>(`SELECT t.id, t.pipeline_run_id AS cur, p.created_at AS cur_at, t.deleted_at AS gone
        FROM tasks t LEFT JOIN pipeline_runs p ON p.id = t.pipeline_run_id WHERE t.project=? AND t.num=? AND t.parent_id IS NULL`, pr.repo, Number(k[2])) : undefined;
      if (old && old.cur && old.cur !== prId && (old.cur_at ?? 0) > pr.created_at) {
        // carte supprimée depuis (remove a tout effacé): son ancien lancement ne s'y rattache plus, ni ne crée de carte
        if (!old.gone) this.db.run('INSERT OR IGNORE INTO task_runs(pipeline_run_id, task_id, created_at) VALUES(?,?,?)', prId, old.id, Date.now());
        return;
      }
      const first = pr.task.split('\n').map(l => l.trim()).find(Boolean) ?? pr.pipeline;
      const created = this.create(pr.repo, { title: first.replace(/^[A-Z0-9]{1,5}-\d+\s+—\s+/, '').slice(0, 200), description: pr.task.slice(0, 20_000), status: 'doing' }, { origin: 'auto' });
      this.db.run('UPDATE tasks SET pipeline=?, pipeline_run_id=?, branch=? WHERE id=? AND deleted_at IS NULL', this.o.pipelineId?.(pr.repo, pr.pipeline) ?? pr.pipeline, prId, pr.branch, created.id);
      this.db.run('INSERT OR IGNORE INTO task_runs(pipeline_run_id, task_id, created_at) VALUES(?,?,?)', prId, created.id, Date.now());
      t = this.row(created.id)!;
    }
    const d = this.derive(prId);
    const cols: Partial<Row> = {};
    if (d.status && d.status !== t.status) cols.status = d.status;
    if ((d.blocked ?? null) !== (t.blocked ?? null)) cols.blocked = d.blocked;
    // l'arrêt du workflow entre dans l'historique de la tâche, une fois par arrêt: noté « ouvert », refermé quand le workflow
    // repart. Un statut changé à la main ou par une PR (qui efface « bloqué ») ne le fait donc jamais noter une 2e fois.
    if (d.stuck && d.blocked) {
      const text = `Workflow bloqué : ${d.blocked}`;
      if (d.blocked !== t.blocked && !this.db.get(`SELECT 1 AS x FROM task_events WHERE task_id=? AND kind='stuck' AND text=? AND json_extract(data,'$.pr')=? AND json_extract(data,'$.open')=1`, t.id, text, prId))
        this.event(t.id, 'stuck', text, 'workflow', { pr: prId, open: 1 });
    } else this.db.run(`UPDATE task_events SET data=json_set(data,'$.open',0) WHERE task_id=? AND kind='stuck' AND json_extract(data,'$.open')=1`, t.id);
    if (Object.keys(cols).length) this.touch(t.id, cols, 'workflow');
    else this.emit('change', { project: t.project, id: t.id });          // qui travaille a pu changer (étape, serveur)
  }

  private onRound(e: { prId: string; stepId: string; round: number; tasks: TeamTaskRow[] }) {
    // carte supprimée: son workflow ne lui rattache plus de sous-tâches
    const parent = this.db.get<Row>('SELECT * FROM tasks WHERE pipeline_run_id=? AND parent_id IS NULL AND deleted_at IS NULL', e.prId); if (!parent) return;
    // une nouvelle manche remplace la précédente (le manager a redécoupé): ses sous-tâches pas finies disparaissent
    for (const k of this.db.all<Row>('SELECT * FROM tasks WHERE parent_id=? AND team_ref LIKE ? AND deleted_at IS NULL', parent.id, `${e.prId}:${e.stepId}:%`)) {
      const round = Number(String(k.team_ref).split(':')[2]); if (round < e.round && k.status !== 'done') this.db.run('UPDATE tasks SET deleted_at=? WHERE id=? AND deleted_at IS NULL', Date.now(), k.id);
    }
    for (const t of e.tasks) {
      const ref = `${e.prId}:${e.stepId}:${e.round}:${t.key}`;
      if (this.db.get('SELECT id FROM tasks WHERE team_ref=?', ref)) continue;
      this.create(parent.project, { title: t.title, description: t.details ?? '', status: 'todo' }, { parentId: parent.id, teamRef: ref, branch: okBranch(t.branch) ? t.branch : undefined, origin: 'team' });
    }
    this.emit('change', { project: parent.project, id: parent.id });
  }
  private onTeamTask(t: TeamTaskRow) {
    const ref = `${t.pipeline_run_id}:${t.step_id}:${t.round}:${t.key}`;
    const k = this.db.get<Row>('SELECT * FROM tasks WHERE team_ref=? AND deleted_at IS NULL', ref); if (!k) return;
    const status: TaskStatus = t.state === 'running' ? 'doing' : t.state === 'done' ? 'done' : 'todo';
    const blocked = ['failed', 'cancelled'].includes(t.state) ? (t.note ?? 'le dev n\'a pas pu terminer').slice(0, 300) : null;
    this.touch(k.id, { status, blocked, assignee: t.agent ? `Dev ${t.agent}` : k.assignee, branch: okBranch(t.branch) ? t.branch : k.branch }, 'workflow');
  }

  /** Ce qui reste ouvert dans un projet (pour le contexte des Brains). */
  summary(project: string) {
    const rows = this.db.all<Row>('SELECT * FROM tasks WHERE project=? AND parent_id IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200', project);
    return { open: rows.filter(r => r.status !== 'done'), done: rows.filter(r => r.status === 'done').slice(0, 10), key: (r: Row) => `${keyPrefix(r.project)}-${r.num}` };
  }
  /** Les tâches liées à des branches (pour l'arbre Git). */
  byBranch(project: string): Map<string, { id: string; key: string; title: string; status: string }> {
    const m = new Map<string, { id: string; key: string; title: string; status: string }>();
    for (const r of this.db.all<Row>('SELECT * FROM tasks WHERE project=? AND branch IS NOT NULL AND deleted_at IS NULL ORDER BY updated_at', project)) m.set(r.branch!, { id: r.id, key: `${keyPrefix(r.project)}-${r.num}`, title: r.title, status: r.status });
    return m;
  }
  isActive(id: string) { const r = this.row(id); return !!r?.pipeline_run_id && !!this.db.get(`SELECT 1 FROM runs WHERE pipeline_run_id=? AND state IN (${ACTIVE.map(() => '?').join(',')})`, r.pipeline_run_id, ...ACTIVE); }
}
