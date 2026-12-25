// Supprimer un projet (Projets → « ⋯ » → Supprimer…, Réglages du projet → Zone dangereuse). Pour le hub, un projet existe
// s'il a un dossier dans les Brains (projects/<p>/), un workflow (projects/<p>/pipelines/) ou une copie sur un serveur
// ($WORK/<p>, vue par health.sh): il doit perdre les trois, sinon il revient au prochain relevé de santé.
//  - check(): ce qui serait supprimé, ce qui serait perdu (branches pas poussées, fichiers pas commités: « repo-check » sur
//    chaque serveur qui a la copie, en parallèle, délai court) et ce qui bloque (sessions et workflows en cours);
//  - remove(): applications hébergées arrêtées, tâches (avec leurs fichiers), propositions et observations, dossier des
//    Brains et dépôts lisibles des rôles (un seul commit), copies sur les serveurs (« repo-remove »), et une pierre tombale
//    (removed_projects) qui cache le nom. Un serveur hors ligne garde sa copie « en attente »: supprimée à son retour.
// Le dépôt GitHub n'est jamais touché (aucun push, aucune suppression distante). L'historique des sessions et des workflows
// reste (coûts, audit): les pages affichent un run d'un projet qui n'existe plus comme les autres.
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import type { Hub } from './hub.ts';
import type { NodeConf, RunRow } from './types.ts';
import type { AppView } from './apps.ts';
import { PROJECT_RE, brainsAlias } from './projectconf.ts';
import { roleConfigs } from './agents.ts';
import { brainsChanges, type BrainsChange } from './brainsgit.ts';
import { indexBrains } from './brains.ts';
import { dockerOnly } from './setup.ts';
import { REPO_CHECK_MS, REPO_REMOVE_MS } from './transport.ts';

export interface Active { id: string; kind: 'workflow' | 'run' | 'chat' | 'preview' | 'proposal'; label: string }
type Branch = { branch: string; ahead: number }; type Dirty = { name: string; branch: string; files: number };
export interface NodeCheck {
  node: string; online: boolean; hasRepo: boolean; unpushed: Branch[]; dirty: Dirty[]; worktrees: number; others?: number; error?: string;
  /** vérification pas faite jusqu'au bout (hors ligne, délai dépassé, erreur): ce qui serait perdu sur ce serveur est inconnu */
  incomplete?: boolean;
  /** un dossier du même nom laissé en place, pas une copie du projet (worktree d'un autre dépôt, lien…): pourquoi */
  kept?: string;
}
export interface AppItem { name: string; server: string; status: string; containers: number; stoppable: number; kept: number; error?: string }
export interface Step { id: string; label: string; state: 'todo' | 'running' | 'done' | 'warn' | 'error'; detail?: string }
export interface NodeResult { node: string; state: 'removed' | 'pending' | 'error'; error?: string; worktrees?: number; kept?: string }
export interface DeleteResult {
  ok: boolean; project: string; tasks: number; workflows: string[];
  apps: { stopped: number; containers: number; kept: string[]; errors: string[] };
  /** held: rôles dont le retrait du projet attend leurs autres modifications pas encore relues (Brains → Modifications) */
  brains: { commit: string | null; pushed: boolean; error?: string; held?: string[] }; nodes: NodeResult[]; steps: Step[]; error?: string;
}
/** Ce que repo-check a vu sur un serveur, ou pourquoi il n'a pas pu le voir. */
type Seen = { kind: 'ok'; exists: boolean; kept?: string; unpushed: Branch[]; dirty: Dirty[]; worktrees: number; others: number }
  | { kind: 'timeout' | 'unreachable' | 'error'; error: string };
/** Ce qu'une copie ferait perdre: branches pas poussées, espaces de travail avec des fichiers pas commités. */
type Loss = { unpushed: Branch[]; dirty: Dirty[] };
const NO_LOSS: Loss = { unpushed: [], dirty: [] };
/** Tout ce que la copie ferait perdre maintenant a-t-il été montré (même branche, pas plus de commits; même espace de
 *  travail, pas plus de fichiers)? Une session a pu travailler entre la fenêtre et la confirmation. */
function covered(cur: Loss, shown: Loss | null) {
  if (!cur.unpushed.length && !cur.dirty.length) return true;
  if (!shown) return false;
  return cur.unpushed.every(b => shown.unpushed.some(x => x.branch === b.branch && x.ahead >= b.ahead))
    && cur.dirty.every(d => shown.dirty.some(x => x.name === d.name && x.files >= d.files));
}

/** Refus lisible pour la route: 400 (confirmation), 409 (sessions en cours: la liste suit), 404… */
export class DeleteError extends Error {
  status: number; active?: Active[];
  constructor(status: number, m: string, active?: Active[]) { super(m); this.status = status; this.active = active; }
}

type AppsLike = { list(project: string, o?: { fresh?: boolean }): Promise<{ apps: AppView[] }>; invalidate(host?: string): void };
type NodeRow = { id: string; state: string | null; last_health: string | null };

const STEPS: [string, string][] = [
  ['apps', 'Applications hébergées'], ['tasks', 'Tâches'], ['data', 'Propositions et observations'],
  ['brains', 'Brains (dossier du projet, rôles)'], ['nodes', 'Copies sur les serveurs'], ['finish', 'Liste des projets'],
];
const RUN_FR: Record<string, string> = { pending: 'en attente', starting: 'démarre', running: 'en cours', waiting_human: 'attend ta réponse' };
const PR_FR: Record<string, string> = { running: 'en cours', waiting: 'attend une décision', stuck: 'bloqué' };
const OWNER = /^[pr]_[a-z0-9]{6,40}$/;
const SEEN_MS = 3_600_000;           // une vérification montrée dans la fenêtre vaut une heure pour la suppression qui suit
const OLD_SCRIPTS = 'scripts du serveur trop anciens : mets-les à jour (page Serveurs, installation, étape « Scripts »)';
const OFFLINE = 'serveur hors ligne : la copie sera supprimée à son retour, si rien n\'y serait perdu';
const ROLE_FILE = /^global\/claude\/roles\/([a-z0-9][a-z0-9_-]{0,31})\.json$/;
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
const sleep = (ms: number) => new Promise<void>(r => { const t = setTimeout(r, ms); t.unref?.(); });
const s = (n: number, one = '', many = 's') => (n > 1 ? many : one);
/** Ce qu'une copie ferait perdre (branches pas poussées, fichiers pas commités), en une phrase; vide: rien. */
function lossOf(v: { unpushed: Branch[]; dirty: Dirty[] }) {
  const out: string[] = []; const u = v.unpushed; const f = v.dirty.reduce((n, d) => n + d.files, 0);
  if (u.length) out.push(`${u.length} branche${s(u.length)} pas poussée${s(u.length)} (${u.slice(0, 3).map(b => `${b.branch} ↑${b.ahead}`).join(', ')}${u.length > 3 ? '…' : ''})`);
  if (f) out.push(`${f} fichier${s(f)} pas commité${s(f)}`);
  return out.join(', ');
}
// fichier JSON d'un rôle: objet ou null; sans le projet dans ses dépôts; forme canonique (clés triées) pour comparer
const objOf = (t: string | null): Record<string, unknown> | null => { if (t === null) return null; try { const j = JSON.parse(t); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; } };
const without = (j: Record<string, unknown>, p: string) => ({ ...j, repos: arr(j.repos).filter(x => x !== p) });
const canon = (v: unknown) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

/** Le disque des Brains ignore la casse (macOS par défaut): projects et PROJECTS y sont le même dossier. */
function foldsCase(b: string) {
  try { const a = statSync(join(b, 'projects')); const c = statSync(join(b, 'PROJECTS')); return a.ino === c.ino && a.dev === c.dev; } catch { return false; }
}
/** Le dossier d'un projet dans les Brains. own: une entrée de projects/ à son nom exact (lue, comptée, supprimée). alias: une
 *  AUTRE entrée que son chemin ouvre (disque qui ignore la casse: projects/Demo est projects/demo, le dossier d'un autre
 *  projet): pour Demo, rien n'y est lu, compté, supprimé ni publié. under: un chemin Git de son dossier, au nom exact; sur un
 *  tel disque, aussi sous une autre casse (git donne le nom gardé dans son index, pas toujours celui du disque). Décidé par
 *  l'alias, pas par la présence du dossier: déjà effacé du disque (suppression refaite après un commit raté, dossier retiré
 *  à la main), ses suppressions pas encore publiées restent les siennes, et la suppression les publie. */
function brainsDir(b: string, p: string) {
  const dir = join(b, 'projects', p); const rel = `projects/${p}`;
  let names: string[] = []; try { names = readdirSync(join(b, 'projects')); } catch { /* pas encore de projets */ }
  const own = names.includes(p); const alias = own ? null : brainsAlias(b, p);
  const fold = !alias && foldsCase(b); const lc = `${rel}/`.toLowerCase();
  const under = (path: string) => !alias && (path.startsWith(`${rel}/`) || (fold && path.toLowerCase().startsWith(lc)));
  return { dir, rel, own, alias, under };
}
/** Une durée lisible: « 3 min », « 20 s ». */
const dur = (ms: number) => (ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.max(1, Math.round(ms / 1000))} s`);

/** Fichiers d'un dossier, sous-dossiers compris, sans suivre les liens (au plus 100 000). */
function countFiles(dir: string): number {
  let n = 0; const stack = [dir];
  while (stack.length && n < 100_000) {
    const d = stack.pop()!; let ents: import('node:fs').Dirent[];
    try { if (!lstatSync(d).isDirectory()) continue; ents = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) { if (e.isDirectory()) stack.push(join(d, e.name)); else n++; }
  }
  return n;
}

function runLabel(r: RunRow): string {
  const what = r.purpose === 'debug-app' ? 'Mode debug (application)' : r.purpose === 'debug' ? 'Mode debug (assistant)' : r.purpose === 'preview' ? `Application de test${r.branch ? ` (${r.branch})` : ''}` : r.purpose === 'chat' ? `Discussion avec ${r.role ?? r.step_id ?? 'l\'agent'}`
    : r.purpose === 'proposal' ? 'Proposition de workflow (architecte)' : r.purpose === 'merge' ? 'Fusion des branches' : `Session ${r.role ?? r.step_id ?? ''}`.trim();
  const wait = r.state === 'waiting_human' ? (r.waiting_for === 'approval' ? 'attend ton autorisation' : 'attend ta réponse') : RUN_FR[r.state] ?? r.state;
  return `${what} · ${r.node_id ?? 'sans serveur'} · ${wait}`;
}

const deleters = new WeakMap<object, ProjectDeleter>();
/** Un seul par hub (plusieurs serveurs HTTP pour un hub: mêmes pierres tombales, mêmes reprises). */
export function projectDeleter(hub: Hub, apps: AppsLike): ProjectDeleter {
  let d = deleters.get(hub); if (!d) { d = new ProjectDeleter(hub, apps); deleters.set(hub, d); }
  return d;
}

export class ProjectDeleter {
  private hub: Hub; private apps: AppsLike;
  private deleting = new Map<string, Step[]>();                          // suppressions en cours (étapes, pour la progression)
  private done = new Map<string, Step[]>();                              // dernière suppression terminée de chaque projet
  private retrying = new Set<string>(); private tried = new Map<string, { at: number; fails: number; why: string }>();
  // copies vérifiées jusqu'au bout dans la fenêtre (projet → serveur → quand, et ce qu'elles feraient perdre): montré
  private seen = new Map<string, Map<string, { at: number; loss: Loss }>>();
  // copie restée « en attente » (projet\nserveur) dont la perte a été montrée puis confirmée: supprimée à son retour si
  // rien de plus n'y serait perdu. En mémoire seulement: après un redémarrage, elle n'est supprimée que sans perte.
  private accepted = new Map<string, Loss>();
  private brainsQ: Promise<unknown> = Promise.resolve();                 // l'étape Brains, une suppression à la fois
  // repo-remove en route (projet\nserveur\nn°) et « Ajouter un projet » en route (projet → combien): l'un attend l'autre
  // (readd), jamais une copie annoncée « déjà là » puis supprimée
  private removing = new Map<string, Promise<unknown>>(); private readding = new Map<string, number>(); private seq = 0;
  /** Délais (ms): vérification montrée dans la fenêtre, vérification juste avant de supprimer une copie, suppression,
   *  premier nouvel essai sur un serveur (doublé à chaque échec, 30 min au plus). Les tests les raccourcissent. Le transport
   *  laisse au moins autant à repo-check et repo-remove (src/transport.ts): ce sont bien ces délais-là qui comptent. */
  timeouts = { check: 20_000, verify: REPO_CHECK_MS, remove: REPO_REMOVE_MS, retry: 30_000 };
  constructor(hub: Hub, apps: AppsLike) {
    this.hub = hub; this.apps = apps;
    // chaque relevé de santé: le nom effacé de ses dépôts, et la copie d'un serveur revenu supprimée
    hub.runs.on('node:state', (id: string) => { try { this.onNode(id); } catch (e) { this.log(`suppression de projet : ${(e as Error).message}`, 'warn'); } });
    // une session du projet supprimé qui se termine quand même (arrêtée juste avant): son journal ne recrée pas le dossier
    hub.runs.on('run:finished', (r: RunRow) => { try { if (r && this.isRemoved(r.repo)) this.dropJournal(r); } catch { /* rien à nettoyer */ } });
    // « Ajouter un projet » passe aussi par l'installation d'un serveur (étape « Dépôts du projet », src/setup.ts): même
    // chemin que la route de clonage (readd): le projet n'est plus caché, et la copie clonée ou « déjà là » reste
    if (hub.setup) hub.setup.readd = (name, clone) => this.readd(name, clone);
    // le contexte d'un projet supprimé (ou en train de l'être) n'est plus enregistré, d'où que vienne la demande (fin ou
    // annulation d'un vieux workflow, changement de projet): il recréerait son dossier dans les Brains et le publierait
    const mem = hub.memory as unknown as { save?: (p: string, why: string) => Promise<unknown>; pdelGuard?: boolean } | undefined;
    if (mem && typeof mem.save === 'function' && !mem.pdelGuard) {
      const save = mem.save.bind(mem); mem.pdelGuard = true;
      mem.save = (p: string, why: string) => (this.blocked(p) ? Promise.resolve({ changed: false, commit: null, pushed: false, removed: true }) : save(p, why));
    }
  }
  private get db() { return this.hub.db; }
  private log(text: string, level: 'info' | 'warn' = 'info') { this.hub.logs.add({ source: 'hub', node: null, level, kind: 'project', text }); }
  private need(p: string) { if (!PROJECT_RE.test(String(p ?? ''))) throw new DeleteError(400, 'projet invalide'); }
  /** Pourquoi rien ne doit plus créer de travail pour ce projet (tâche, session, workflow, proposition); null: libre. */
  refusal(p: string): string | null {
    if (!p || !this.blocked(p)) return null;
    return this.deleting.has(p) ? `le projet ${p} est en cours de suppression` : `le projet ${p} est supprimé : ajoute-le de nouveau (Projets → Ajouter un projet) pour y travailler`;
  }

  // ───────────── pierres tombales ─────────────
  tombstones(): { name: string; at: number; pending: string[] }[] {
    return this.db.all<{ name: string; at: number; pending: string | null }>('SELECT name, at, pending FROM removed_projects').map(r => {
      let pending: string[] = []; try { pending = arr(JSON.parse(r.pending ?? '[]')).map(String); } catch { /* illisible: rien en attente */ }
      return { name: r.name, at: r.at, pending };
    });
  }
  private tomb(p: string) { return this.tombstones().find(t => t.name === p); }
  isRemoved(p: string) { return !!p && !!this.db.get('SELECT 1 AS x FROM removed_projects WHERE name=?', p); }
  removedNames() { return new Set(this.tombstones().map(t => t.name)); }
  /** Supprimé ou en cours de suppression: plus rien ne doit écrire dans son dossier des Brains (contexte, notes, réglages). */
  blocked(p: string) { return this.deleting.has(p) || this.isRemoved(p); }
  /** « Ajouter un projet » avec ce nom: il redevient un projet comme les autres. */
  unremove(p: string) {
    if (!this.isRemoved(p)) return false;
    this.db.run('DELETE FROM removed_projects WHERE name=?', p);
    for (const m of [this.accepted, this.tried]) for (const k of [...m.keys()]) if (k.startsWith(`${p}\n`)) m.delete(k);
    this.log(`projet ${p} ajouté de nouveau : il n'est plus marqué supprimé`);
    this.hub.bus.emit('push', { type: 'project', data: p });
    return true;
  }
  /** « Ajouter un projet » (route de clonage, installation d'un serveur) avec ce nom. Une suppression de sa copie déjà en
   *  route (serveur revenu en ligne) est attendue avant de cloner: sinon le clonage dit « déjà là », puis la copie disparaît.
   *  Aucune autre ne commence pendant ce temps. Cloné ou déjà là: le projet n'est plus caché. Refusé pendant la suppression
   *  du projet elle-même (sa fenêtre en montre l'avancement). */
  async readd<R extends { state?: string; error?: string } | null | undefined>(p: string, clone: () => Promise<R>): Promise<R> {
    if (this.deleting.has(p)) throw new DeleteError(409, `le projet ${p} est en cours de suppression : attends qu'elle se termine, puis ajoute-le de nouveau`);
    this.readding.set(p, (this.readding.get(p) ?? 0) + 1);
    try {
      const busy = [...this.removing].filter(([k]) => k.startsWith(`${p}\n`)).map(([, job]) => job.catch(() => {}));
      if (busy.length) await Promise.all(busy);
      const r = await clone();
      if (r && !r.error && (r.state === 'cloned' || r.state === 'exists')) this.unremove(p);
      return r;
    } finally { const n = (this.readding.get(p) ?? 1) - 1; if (n > 0) this.readding.set(p, n); else this.readding.delete(p); }
  }
  private setPending(p: string, f: (x: string[]) => string[]) {
    const t = this.tomb(p); if (!t) return;
    this.db.run('UPDATE removed_projects SET pending=? WHERE name=?', JSON.stringify([...new Set(f(t.pending))]), p);
  }
  progress(p: string) { this.need(p); return { running: this.deleting.has(p), steps: this.deleting.get(p) ?? this.done.get(p) ?? [] }; }

  // ───────────── ce qui serait supprimé, ce qui bloque ─────────────
  /** Sessions et workflows du projet qui travaillent encore (ou attendent: réponse, autorisation, relecture, bloqués). */
  active(p: string): Active[] {
    const out: Active[] = [];
    const prs = this.db.all<{ id: string; pipeline: string; state: string }>(`SELECT id, pipeline, state FROM pipeline_runs WHERE repo=? AND state IN ('running','waiting','stuck') ORDER BY created_at`, p);
    const ids = new Set(prs.map(x => x.id));
    for (const x of prs) {
      const gate = x.state === 'waiting' && this.db.get('SELECT 1 AS x FROM gates WHERE pipeline_run_id=? AND state=\'pending\'', x.id);
      out.push({ id: x.id, kind: 'workflow', label: `Workflow ${x.pipeline} · ${gate ? 'attend ta relecture' : PR_FR[x.state] ?? x.state}` });
    }
    // les propositions de workflow du projet: leur architecte peut travailler dans un autre dépôt
    const runs = this.db.all<RunRow>(`SELECT * FROM runs WHERE (repo=? OR id IN (SELECT run_id FROM proposals WHERE project=? AND run_id IS NOT NULL))
      AND state IN ('pending','starting','running','waiting_human') ORDER BY created_at`, p, p);
    for (const r of runs) {
      if (r.pipeline_run_id && ids.has(r.pipeline_run_id)) continue;      // arrêtée avec son workflow
      out.push({ id: r.id, kind: r.purpose === 'preview' ? 'preview' : r.purpose === 'chat' ? 'chat' : r.purpose === 'proposal' ? 'proposal' : 'run', label: runLabel(r) });
    }
    return out;
  }

  private nodeRows() { return new Map(this.db.all<NodeRow>('SELECT id, state, last_health FROM nodes').map(r => [r.id, r])); }
  /** La copie vue au dernier relevé de santé: true/false, null si le serveur n'a jamais été relevé. */
  private hasRepo(row: NodeRow | undefined, p: string): boolean | null {
    if (!row?.last_health) return null;
    try { const j = JSON.parse(row.last_health); return !!j?.repos && typeof j.repos === 'object' && Object.prototype.hasOwnProperty.call(j.repos, p); } catch { return null; }
  }
  /** Serveurs qui ont (ou peuvent avoir) une copie: vue au relevé, en attente d'une suppression, ou serveur jamais relevé. */
  private targets(p: string, rows: Map<string, NodeRow>) {
    const pend = new Set(this.tomb(p)?.pending ?? []);
    return this.hub.nodes().map(n => ({ n, known: this.hasRepo(rows.get(n.id), p), state: rows.get(n.id)?.state ?? 'unknown', pending: pend.has(n.id) }))
      .filter(x => x.known === true || x.pending || (x.known === null && !dockerOnly(x.n)));
  }

  /** Une commande du serveur, avec un délai à nous (la connexion peut rester pendue): code, JSON de la dernière ligne. */
  private async call(n: NodeConf, cmd: string, ms: number) {
    let timer: NodeJS.Timeout | undefined;
    const r = await Promise.race([this.hub.transport.exec(n, cmd), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('délai dépassé')), ms); })])
      .finally(() => clearTimeout(timer));
    let json: any = null; try { json = JSON.parse(r.stdout.trim().split('\n').pop() || 'null'); } catch { /* pas du JSON */ }
    return { code: r.code, json, err: (r.stderr.trim().split('\n').filter(Boolean).pop() ?? '').slice(0, 200) };
  }
  private why(r: { code: number; json: any; err: string }) {
    if (r.code === 64 && /commande refus/.test(r.err)) return OLD_SCRIPTS;
    return String(r.json?.error || r.err || `code ${r.code}`).slice(0, 200);
  }
  /** repo-check: ce que la copie ferait perdre, ou pourquoi on ne le sait pas. Un serveur lent (gros dépôt, disque chargé)
   *  n'est pas un serveur hors ligne: « délai dépassé » reste une vérification incomplète. */
  private async look(n: NodeConf, p: string, ms: number): Promise<Seen> {
    let r: Awaited<ReturnType<ProjectDeleter['call']>>;
    try { r = await this.call(n, `repo-check ${p}`, ms); }
    catch (e) { const m = (e as Error).message; return /délai dépassé/.test(m) ? { kind: 'timeout', error: 'délai dépassé' } : { kind: 'unreachable', error: m.slice(0, 160) }; }
    if (r.code === 255) return { kind: 'unreachable', error: r.err || 'connexion impossible' };          // ssh n'a pas pu se connecter
    if (r.code !== 0 || !r.json || r.json.error) return { kind: 'error', error: this.why(r) };
    const j = r.json;
    return { kind: 'ok', exists: !!j.exists, ...(j.kept ? { kept: String(j.kept).slice(0, 300) } : {}), worktrees: num(j.worktrees), others: num(j.others),
      unpushed: arr(j.unpushed).slice(0, 50).map(u => ({ branch: String(u?.branch ?? '').slice(0, 200), ahead: num(u?.ahead) })),
      dirty: arr(j.dirty).slice(0, 50).map(d => ({ name: String(d?.name ?? '').slice(0, 100), branch: String(d?.branch ?? '').slice(0, 200), files: num(d?.files) })) };
  }

  private async scan(p: string): Promise<NodeCheck[]> {
    const seen = new Map<string, { at: number; loss: Loss }>();
    const out = await Promise.all(this.targets(p, this.nodeRows()).map(async ({ n, known, state, pending }): Promise<NodeCheck | null> => {
      const base: NodeCheck = { node: n.id, online: state !== 'down', hasRepo: known === true || pending, unpushed: [], dirty: [], worktrees: 0 };
      if (state === 'down') return { ...base, online: false, incomplete: true, error: OFFLINE };
      const v = await this.look(n, p, this.timeouts.check);
      if (v.kind !== 'ok') {
        return v.kind === 'unreachable' ? { ...base, online: false, incomplete: true, error: `serveur injoignable (${v.error}) : la copie sera supprimée à son retour, si rien n'y serait perdu` }
          : { ...base, incomplete: true, error: v.kind === 'timeout' ? `délai dépassé, ${dur(this.timeouts.check)}` : v.error };
      }
      seen.set(n.id, { at: Date.now(), loss: v.exists ? { unpushed: v.unpushed, dirty: v.dirty } : NO_LOSS });
      if (!v.exists) return base.hasRepo || v.kept ? { ...base, hasRepo: false, ...(v.kept ? { kept: v.kept } : {}) } : null;
      return { ...base, hasRepo: true, worktrees: v.worktrees, others: v.others, unpushed: v.unpushed, dirty: v.dirty };
    }));
    this.seen.set(p, seen);
    return out.filter((x): x is NodeCheck => !!x);
  }

  private async appsOf(p: string, fresh: boolean): Promise<{ views: AppView[]; items: AppItem[]; error?: string }> {
    if (!this.hub.confOf(p).apps.length) return { views: [], items: [] };
    try {
      const { apps } = await this.apps.list(p, { fresh });
      return { views: apps, items: apps.map(a => ({ name: a.name, server: a.server, status: a.status, containers: a.containers.length,
        stoppable: a.users.filter(u => (u.kind === 'pipeline' || u.kind === 'run') && OWNER.test(u.owner)).length,
        kept: a.users.filter(u => !(u.kind === 'pipeline' || u.kind === 'run')).reduce((s, u) => s + u.containers.length, 0), ...(a.error ? { error: a.error } : {}) })) };
    } catch (e) { return { views: [], items: [], error: (e as Error).message }; }
  }

  private brainsHead(): Promise<string | null> {
    const b = this.hub.cfg.brains; if (!existsSync(join(b, '.git'))) return Promise.resolve(null);
    return new Promise(ok => execFile('git', ['-C', b, 'rev-parse', '--short', 'HEAD'], { timeout: 10_000 }, (e, out) => ok(e ? null : String(out).trim() || null)));
  }

  async check(p: string) {
    this.need(p);
    // le dossier d'un autre projet (même nom, à une majuscule près, sur un disque qui ignore la casse) n'est pas montré
    const b = this.hub.cfg.brains; const bd = brainsDir(b, p); const dir = bd.dir; const mine = bd.own;
    const count = (sql: string) => this.db.get<{ n: number }>(sql, p)?.n ?? 0;
    const tasks = count('SELECT COUNT(*) AS n FROM tasks WHERE project=? AND parent_id IS NULL AND deleted_at IS NULL');
    const subtasks = count('SELECT COUNT(*) AS n FROM tasks WHERE project=? AND parent_id IS NOT NULL AND deleted_at IS NULL');
    const workflows = this.hub.ownPipelinesOf(p); const files = mine ? countFiles(dir) : 0;
    // unpublished: fichiers du projet jamais publiés (perdus avec lui); pendingDeletions: déjà effacés du disque, pas encore
    // publiés (suppression refaite après un commit raté, dossier retiré à la main): ils sont dans l'historique, la suppression
    // les publie
    let unpublished = 0; let pendingDeletions = 0;
    try {
      const ours = (await brainsChanges(b)).filter(c => bd.under(c.path));
      unpublished = ours.filter(c => !c.byHub && c.state !== 'supprimé').length; pendingDeletions = ours.filter(c => c.state === 'supprimé').length;
    } catch { /* Brains illisible */ }
    const roles = roleConfigs(b).filter(r => r.repos.includes(p)).map(r => r.role);
    const [apps, nodes, head, held] = await Promise.all([this.appsOf(p, false), this.scan(p), this.brainsHead(),
      Promise.all(roles.map(async r => ((await this.roleHeld(r, p)) ? r : ''))).then(x => x.filter(Boolean))]);
    const t = this.tomb(p);
    return {
      project: p, exists: files > 0 || workflows.length > 0 || nodes.some(n => n.hasRepo), tasks, subtasks, workflows, brainsFiles: files,
      // alias: projects/<alias>, le dossier d'un autre projet que le chemin de celui-ci ouvrirait: laissé en place
      brains: { files, team: mine && existsSync(join(dir, 'team.yml')), context: mine && existsSync(join(dir, 'context.md')), notes: mine && existsSync(join(dir, 'notes.md')),
        journal: mine ? countFiles(join(dir, 'journal')) : 0, git: existsSync(join(b, '.git')), head, unpublished, pendingDeletions, ...(bd.alias ? { alias: `projects/${bd.alias}` } : {}) },
      // rolesHeld: rôles qui ont d'autres modifications pas encore relues; le retrait du projet les attend (pas publié seul)
      roles, rolesHeld: held,
      apps: apps.items, ...(apps.error ? { appsError: apps.error } : {}),
      active: this.active(p), nodes, removed: t ? { at: t.at, pending: t.pending } : null, deleting: this.deleting.has(p),
    };
  }

  // ───────────── suppression ─────────────
  async remove(p: string, confirm: unknown): Promise<DeleteResult> {
    this.need(p);
    if (confirm !== p) throw new DeleteError(400, `confirmation incorrecte : tape exactement « ${p} »`);
    if (this.deleting.has(p)) throw new DeleteError(409, 'suppression déjà en cours');
    if (this.readding.has(p)) throw new DeleteError(409, `le projet ${p} est en train d'être ajouté (clonage en cours) : attends la fin, puis supprime-le`);
    const active = this.active(p);
    if (active.length) throw new DeleteError(409, `Arrête d'abord : ${active.map(a => a.label).join(' ; ')}`, active);
    const steps: Step[] = STEPS.map(([id, label]) => ({ id, label, state: 'todo' }));
    this.deleting.set(p, steps); this.done.delete(p);
    const res: DeleteResult = { ok: false, project: p, tasks: 0, workflows: this.hub.ownPipelinesOf(p), apps: { stopped: 0, containers: 0, kept: [], errors: [] },
      brains: { commit: null, pushed: false }, nodes: [], steps };
    this.log(`suppression du projet ${p} demandée (le dépôt GitHub n'est pas touché)`);
    try {
      const targets = this.targets(p, this.nodeRows());                    // avant que les relevés ne l'oublient
      await this.step(steps, 'apps', () => this.stopApps(p, res));
      await this.step(steps, 'tasks', () => this.dropTasks(p, res));
      await this.step(steps, 'data', () => this.dropData(p));
      // rien de commité dans les Brains: arrêt avant la pierre tombale, le projet reste dans la liste et la refaire reprend ici
      if (!await this.step(steps, 'brains', () => this.dropBrains(p, res))) {
        res.error = `Brains : ${steps.find(s => s.id === 'brains')!.detail ?? 'échec'}`;
        this.log(`suppression du projet ${p} arrêtée : ${res.error}`, 'warn');
        return res;
      }
      // pierre tombale tout de suite (copies encore toutes « en attente »): un relevé de santé pendant la suite, ou un arrêt
      // du hub, ne fait plus revenir le projet; la suppression des copies reprend au retour de chaque serveur
      this.db.run('INSERT OR REPLACE INTO removed_projects(name, at, pending) VALUES(?,?,?)', p, Date.now(), JSON.stringify(targets.map(x => x.n.id)));
      this.scrub();
      await this.step(steps, 'nodes', () => this.dropClones(p, targets, res));
      await this.step(steps, 'finish', async () => this.finish(p, res));
      res.ok = true;
      return res;
    } finally { this.deleting.delete(p); this.done.set(p, steps); this.seen.delete(p); }
  }

  private async step(steps: Step[], id: string, fn: () => Promise<{ detail: string; warn?: boolean }>) {
    const s = steps.find(x => x.id === id)!; s.state = 'running';
    try { const r = await fn(); s.state = r.warn ? 'warn' : 'done'; s.detail = r.detail; return true; }
    catch (e) { s.state = 'error'; s.detail = (e as Error).message.slice(0, 300); return false; }
  }

  /** 1. Applications hébergées: chaque propriétaire du projet (workflow p_…, session r_…) arrêté par le chemin habituel
   *  (docker-stop sur sa VM). Ce qui est gardé à la main (syshub.keep) ou sans propriétaire n'est pas à nous: signalé. */
  private async stopApps(p: string, res: DeleteResult) {
    const { views, error } = await this.appsOf(p, true);
    if (error) res.apps.errors.push(error);
    const seen = new Set<string>();
    for (const a of views) {
      if (a.error) res.apps.errors.push(`${a.name} (${a.server}) : ${a.error}`);
      for (const u of a.users) {
        if (!(u.kind === 'pipeline' || u.kind === 'run') || !OWNER.test(u.owner)) { if (u.containers.length) res.apps.kept.push(`${a.name} : ${u.containers.join(', ')} (${u.label})`); continue; }
        const k = `${a.server}\n${u.owner}`; if (seen.has(k)) continue; seen.add(k);
        try { await this.hub.docker.stopOwner(a.server, u.owner); res.apps.stopped++; res.apps.containers += u.stop.length; }
        catch (e) { res.apps.errors.push(`${a.name} (${a.server}) : ${(e as Error).message}`); }
      }
    }
    this.apps.invalidate();
    const n = res.apps.containers;
    const detail = views.length ? `${n} conteneur${n > 1 ? 's' : ''} arrêté${n > 1 ? 's' : ''}${res.apps.kept.length ? `, ${res.apps.kept.length} gardé(s) à la main laissé(s)` : ''}${res.apps.errors.length ? ` · ${res.apps.errors[0]}` : ''}` : 'aucune application hébergée';
    return { detail, warn: res.apps.errors.length > 0 || res.apps.kept.length > 0 };
  }

  /** 2. Tâches: par TaskBoard.remove (sous-tâches, fichiers et discussions avec elles); la clé n'est jamais redonnée. */
  private async dropTasks(p: string, res: DeleteResult) {
    const errs: string[] = [];
    for (const { id } of this.db.all<{ id: string }>('SELECT id FROM tasks WHERE project=? AND parent_id IS NULL AND deleted_at IS NULL', p)) {
      try { this.hub.tasks.remove(id); res.tasks++; } catch (e) { errs.push((e as Error).message); }
    }
    // restes sans carte parente (ne devrait pas arriver): sortis du tableau eux aussi
    const left = this.db.all<{ id: string }>('SELECT id FROM tasks WHERE project=? AND deleted_at IS NULL', p);
    for (const { id } of left) { try { this.hub.tasks.remove(id); } catch { this.db.run('UPDATE tasks SET deleted_at=? WHERE id=? AND deleted_at IS NULL', Date.now(), id); } }
    if (errs.length) throw new Error(`${errs.length} tâche(s) pas supprimée(s) : ${errs[0]}`);
    return { detail: `${res.tasks} tâche${res.tasks > 1 ? 's' : ''} supprimée${res.tasks > 1 ? 's' : ''}` };
  }

  /** 3. Propositions de workflow et observations des relectures (captures comprises). Runs, workflows et relectures
   *  restent: c'est l'historique (coûts, audit). */
  private async dropData(p: string) {
    const props = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM proposals WHERE project=?', p)?.n ?? 0;
    this.db.run('DELETE FROM proposals WHERE project=?', p);
    const gates = new Set([...this.db.all<{ id: string }>('SELECT DISTINCT gate_id AS id FROM observations WHERE project=?', p),
      ...this.db.all<{ id: string }>('SELECT g.id FROM gates g JOIN pipeline_runs r ON r.id=g.pipeline_run_id WHERE r.repo=?', p)].map(x => x.id));
    let obs = 0;
    for (const g of gates) {
      obs += this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM observations WHERE gate_id=?', g)?.n ?? 0;
      this.db.run('DELETE FROM observations WHERE gate_id=?', g);
      if (/^[A-Za-z0-9_-]{1,64}$/.test(g)) rmSync(join(this.hub.cfg.data, 'observations', g), { recursive: true, force: true });
    }
    const dbg = this.hub.debug.forget(p);
    if (props) { this.hub.bus.emit('push', { type: 'proposal', data: null }); this.hub.bus.emit('push', { type: 'inbox', data: null }); }
    return { detail: `${props} proposition${props > 1 ? 's' : ''}, ${obs} observation${obs > 1 ? 's' : ''}${dbg ? `, ${dbg} session${dbg > 1 ? 's' : ''} de debug` : ''}` };
  }

  /** Le fichier tel que publié (HEAD des Brains); null: jamais publié, ou Brains sans Git. */
  private headOf(rel: string): Promise<string | null> {
    const b = this.hub.cfg.brains; if (!existsSync(join(b, '.git'))) return Promise.resolve(null);
    return new Promise(ok => execFile('git', ['-C', b, 'show', `HEAD:${rel}`], { timeout: 10_000, maxBuffer: 4 << 20 }, (e, out) => ok(e ? null : String(out))));
  }
  /** Le rôle a d'autres modifications pas encore publiées que le retrait de p de ses dépôts (consignes ou skills changés à la
   *  main, rôle jamais publié…): elles restent à relire (Brains → Modifications), le retrait de p attend avec elles. */
  private async roleHeld(role: string, p: string): Promise<boolean> {
    const b = this.hub.cfg.brains; if (!existsSync(join(b, '.git'))) return false;
    const rel = `global/claude/roles/${role}.json`;
    const head = objOf(await this.headOf(rel)); if (!head) return true;
    let cur: Record<string, unknown> | null = null; try { cur = objOf(readFileSync(join(b, rel), 'utf8')); } catch { /* illisible */ }
    return !cur || canon(without(cur, p)) !== canon(without(head, p));
  }

  /** 4. Dossier du projet dans les Brains et dépôts lisibles des rôles: un seul commit (et push), l'historique garde tout.
   *  Une suppression à la fois: deux suppressions qui retirent chacune leur projet du même rôle ne se marchent pas dessus. */
  private dropBrains(p: string, res: DeleteResult): Promise<{ detail: string; warn?: boolean }> {
    const job = this.brainsQ.catch(() => {}).then(() => this.dropBrainsNow(p, res));
    this.brainsQ = job; return job;
  }
  /** Seul ce que la suppression change est publié: le dossier du projet, et la liste de dépôts (fichier .json) d'un rôle qui
   *  n'a pas d'autre modification en cours. Rien d'autre (consignes d'un rôle modifiées à la main…): rien n'est publié sans
   *  ton clic. Si la suppression n'arrive pas dans l'historique des Brains, l'étape échoue: la refaire reprend ici. */
  private async dropBrainsNow(p: string, res: DeleteResult) {
    const b = this.hub.cfg.brains; const bd = brainsDir(b, p); const { rel, dir } = bd; const git = existsSync(join(b, '.git'));
    // une sauvegarde du contexte en route (changement de projet, fin de workflow) d'abord: elle recréerait le dossier
    const saving = (this.hub.memory as unknown as { saving?: unknown }).saving;
    const pend = saving instanceof Map ? (saving.get(p) as Promise<unknown> | undefined) : undefined;
    if (pend) await Promise.race([Promise.resolve(pend).catch(() => {}), sleep(30_000)]);
    const before = git ? await brainsChanges(b) : [];                    // Brains illisibles: rien n'est touché, l'étape échoue
    const roles = roleConfigs(b).filter(r => r.repos.includes(p)).map(r => r.role);
    const held = new Set<string>(); for (const r of roles) if (await this.roleHeld(r, p)) held.add(r);
    // seulement son dossier à lui (nom exact): sur un disque qui ignore la casse, projects/Demo serait projects/demo, à un
    // autre projet, qui reste tel quel (rien de supprimé, rien de publié pour lui). Ses fichiers déjà effacés du disque mais
    // pas encore publiés (suppression refaite après un commit raté) sont publiés avec le reste, et comptés
    const files = (bd.own ? countFiles(dir) : 0) + before.filter(c => bd.under(c.path) && c.state === 'supprimé').length;
    if (bd.own) {
      let isLink = false; try { isLink = lstatSync(dir).isSymbolicLink(); } catch { /* absent */ }
      if (isLink || existsSync(dir)) rmSync(dir, { recursive: true, force: true });  // un lien: seul le lien part, jamais sa cible
      if (existsSync(dir)) throw new Error(`le dossier ${rel} est encore là (droits ?)`);
    }
    // la liste de dépôts du rôle (son .json) et rien d'autre: ses consignes (.md) ne sont ni réécrites ni publiées
    for (const r of roles) {
      const f = join(b, 'global', 'claude', 'roles', `${r}.json`);
      let j: Record<string, unknown> | null = null; try { j = objOf(readFileSync(f, 'utf8')); } catch { /* absent ou illisible: refait */ }
      writeFileSync(f, JSON.stringify(without(j ?? {}, p), null, 2) + '\n');
    }
    if (git) {
      const changes = await brainsChanges(b); const paths: string[] = [];
      // le dossier supprimé tel que git le nomme (son index peut garder une autre casse que le disque): ce qui est publié et
      // ce qui est vérifié ensuite (stuck) sont les mêmes chemins, ceux du dossier réellement supprimé
      for (const top of new Set(changes.filter(c => bd.under(c.path)).map(c => c.path.split('/').slice(0, 2).join('/')))) paths.push(top);
      for (const c of changes) {
        const role = ROLE_FILE.exec(c.path)?.[1]; if (!role || held.has(role)) continue;
        // un rôle déjà sans p (suppression refaite après un échec): sa liste n'est publiée que si p était sa seule différence
        if (roles.includes(role) || (arr(objOf(await this.headOf(c.path))?.repos).includes(p) && !(await this.roleHeld(role, p)))) paths.push(c.path);
      }
      if (paths.length) {
        const msg = `projet ${p} supprimé`;
        let r = await this.hub.publish(paths, msg);
        if (!r.commit && r.error) {
          // publié entre-temps par ailleurs (Brains → Modifications, un agent modifié…): seulement ce qui reste à publier
          let now: BrainsChange[] | null = null; try { now = await brainsChanges(b); } catch { /* la première erreur reste */ }
          const left = now ? paths.filter(x => now!.some(c => c.path === x || c.path.startsWith(`${x}/`))) : paths;
          if (!left.length) r = { commit: null, pushed: false };
          else if (left.length < paths.length) r = await this.hub.publish(left, msg);
        }
        res.brains = r;
      }
      // la suppression doit être dans l'historique: sinon l'origine et les autres machines gardent le projet
      const stuck = (await brainsChanges(b)).filter(c => !(c.byHub && c.state === 'nouveau') && (bd.under(c.path) || paths.includes(c.path)));
      if (stuck.length) throw new Error(`suppression pas publiée dans les Brains (${res.brains.error ?? 'commit impossible'}) : refais la suppression, ou publie-la depuis Brains → Modifications`);
    } else res.brains = { commit: null, pushed: false, error: 'Brains n\'est pas un dépôt Git : supprimé sur le hub seulement' };
    if (held.size) res.brains.held = [...held];
    try { indexBrains(this.db, b); } catch { /* recherche reconstruite au prochain démarrage */ }
    const what = `${files} fichier${s(files)}${roles.length ? `, retiré de ${roles.join(', ')}` : ''}`;
    const how = res.brains.commit ? ` · commit ${res.brains.commit}${res.brains.pushed ? '' : ' (pas poussé)'}` : '';
    const wait = held.size ? ` · rôle ${[...held].join(', ')} : retrait pas encore publié, il attend ses autres modifications (Brains → Modifications)` : '';
    const other = bd.alias ? ` · projects/${bd.alias} laissé en place : c'est le dossier du projet ${bd.alias} (même nom, à une majuscule près)` : '';
    return { detail: `${what}${how}${wait}${other}${res.brains.error ? ` · ${res.brains.error}` : ''}`, warn: !!res.brains.error || held.size > 0 || !!bd.alias };
  }

  /** 5. Copies sur les serveurs: « repo-remove » (worktrees de $WORK/.wt puis le clone), puis un relevé de santé. Chaque
   *  copie est vérifiée juste avant: gardée « en attente » si du travail y serait perdu sans avoir été montré dans la
   *  fenêtre (vérification incomplète, serveur hors ligne, session qui a travaillé depuis), jamais supprimée à l'aveugle. */
  private async dropClones(p: string, targets: ReturnType<ProjectDeleter['targets']>, res: DeleteResult) {
    const seen = this.seen.get(p); const shown = (id: string) => { const x = seen?.get(id); return x && Date.now() - x.at < SEEN_MS ? x.loss : null; };
    const out = await Promise.all(targets.map(x => this.removeOn(x.n, p, x.state, x.known === true || x.pending, shown(x.n.id))));
    res.nodes = out.filter(r => r.report).map(({ node, state, error, worktrees, kept }) => ({ node, state, ...(error ? { error } : {}), ...(worktrees ? { worktrees } : {}), ...(kept ? { kept } : {}) }));
    this.setPending(p, () => out.filter(r => r.state !== 'removed').map(r => r.node));
    // en attente (hors ligne…) après avoir été montrée et confirmée: cette perte-là est acceptée pour son retour
    // (ajouté de nouveau pendant ce temps: plus rien d'accepté pour lui)
    const still = this.isRemoved(p);
    for (const r of out) { const k = `${p}\n${r.node}`; const l = shown(r.node); if (still && r.state !== 'removed' && l) this.accepted.set(k, l); else this.accepted.delete(k); }
    await Promise.all(out.filter(r => r.reached).map(r => this.hub.runs.health(r.node).catch(() => {})));
    const gone = res.nodes.filter(r => r.state === 'removed' && !r.kept).length; const kept = res.nodes.filter(r => r.kept); const wait = res.nodes.filter(r => r.state !== 'removed');
    const detail = [`${gone} copie${s(gone)} supprimée${s(gone)}`, kept.length ? `laissé en place sur ${kept.map(k => k.node).join(', ')} (pas une copie du projet)` : '',
      wait.length ? `en attente : ${wait.map(w => w.node).join(', ')}` : ''].filter(Boolean).join(' · ');
    return { detail: res.nodes.length ? detail : 'aucune copie sur les serveurs', warn: wait.length > 0 || kept.length > 0 };
  }

  /** shown: ce que la fenêtre a montré de cette copie (null: rien). Vérifiée juste avant: supprimée seulement si tout ce
   *  qu'elle ferait perdre a été montré. */
  private async removeOn(n: NodeConf, p: string, state: string, known: boolean, shown: Loss | null) {
    const node = n.id; type R = { node: string; state: 'removed' | 'pending' | 'error'; error?: string; worktrees?: number; kept?: string; report: boolean; reached: boolean; readd?: boolean };
    if (state === 'down') return { node, state: 'pending', error: OFFLINE, report: true, reached: false } as R;
    const v = await this.look(n, p, this.timeouts.verify);
    if (v.kind === 'unreachable') return { node, state: 'pending', error: `serveur injoignable (${v.error}) : la copie sera supprimée à son retour, si rien n'y serait perdu`, report: true, reached: false } as R;
    if (v.kind !== 'ok') return { node, state: 'pending', error: `copie gardée pour l'instant : vérification incomplète (${v.error}), nouvel essai plus tard`, report: true, reached: false } as R;
    if (v.exists && !covered(v, shown)) return { node, state: 'pending', error: `copie gardée : du travail y serait perdu sans t'avoir été montré (${lossOf(v)})`, report: true, reached: false } as R;
    // ajouté de nouveau pendant la vérification, ou en train de l'être (« Ajouter un projet », installation d'un serveur):
    // sa copie reste, aucune suppression ne commence
    if (!this.isRemoved(p) || this.readding.has(p)) return { node, state: 'pending', error: 'projet ajouté de nouveau : copie gardée', report: true, reached: false, readd: true } as R;
    // en route: « Ajouter un projet » attend qu'elle se termine avant de cloner (readd)
    const key = `${p}\n${node}\n${++this.seq}`; const job = this.call(n, `repo-remove ${p}`, this.timeouts.remove);
    this.removing.set(key, job);
    try {
      const r = await job;
      if (r.code === 0 && r.json && (r.json.state === 'removed' || r.json.state === 'absent')) {
        // ses espaces de travail sont partis avec la copie: plus de « prêt » fantôme dans Infrastructure (un dossier laissé
        // en place, pas une copie du projet, n'a rien supprimé)
        const kept = r.json.kept ? String(r.json.kept).slice(0, 300) : '';
        if (!kept) this.db.run('UPDATE runs SET cleaned_at=? WHERE repo=? AND node_id=? AND cleaned_at IS NULL', Date.now(), p, node);
        return { node, state: 'removed', worktrees: num(r.json.worktrees), ...(kept ? { kept } : {}), report: known || r.json.state === 'removed' || !!kept, reached: true } as R;
      }
      return { node, state: 'error', error: this.why(r), report: true, reached: true } as R;
    } catch (e) {
      const m = (e as Error).message;
      // un serveur lent (gros dépôt, espaces de travail lourds, disque chargé) n'est pas hors ligne: la suppression a pu
      // s'arrêter en route, elle reprend au prochain relevé (la copie est vérifiée de nouveau avant)
      if (/délai dépassé/.test(m)) return { node, state: 'pending', error: `suppression incomplète (délai dépassé, ${dur(this.timeouts.remove)}) : nouvel essai au prochain relevé du serveur`, report: true, reached: false } as R;
      return { node, state: 'pending', error: `serveur injoignable (${m}) : la copie sera supprimée à son retour, si rien n'y serait perdu`, report: true, reached: false } as R;
    } finally { this.removing.delete(key); }
  }

  /** 6-8. Caches du hub oubliés, nom effacé des relevés, toutes les pages ouvertes prévenues. */
  private finish(p: string, res: DeleteResult) {
    this.hub.forgetConf(p);
    const g = this.hub.git as unknown as { invalidate?: (x: string) => void };     // arbre Git du projet (cache de GitView)
    if (typeof g.invalidate === 'function') { try { g.invalidate.call(this.hub.git, p); } catch { /* rien en cache */ } }
    this.apps.invalidate();
    for (const w of res.workflows) { try { this.hub.vscode.setSkip(w, []); } catch { /* identifiant ancien */ } }
    this.scrub();
    const wait = res.nodes.filter(n => n.state !== 'removed').map(n => n.node);
    this.log(`projet ${p} supprimé : ${res.tasks} tâche(s), ${res.workflows.length} workflow(s)${res.brains.commit ? `, Brains ${res.brains.commit}` : ''}${wait.length ? `, copie en attente sur ${wait.join(', ')}` : ''}`);
    this.hub.bus.emit('push', { type: 'project', data: p });
    this.hub.bus.emit('push', { type: 'inbox', data: null });
    return { detail: wait.length ? `projet caché · copie en attente sur ${wait.join(', ')} (la raison est au-dessus)` : 'projet retiré de toutes les pages' };
  }

  // ───────────── relevés de santé ─────────────
  /** Le nom d'un projet supprimé disparaît des dépôts relevés (sinon la liste et l'interface le font revenir). */
  private scrub(nodeId?: string, tombs = this.tombstones()) {
    if (!tombs.length) return;
    const gone = new Set(tombs.map(t => t.name));
    const rows = nodeId ? this.db.all<NodeRow>('SELECT id, state, last_health FROM nodes WHERE id=?', nodeId) : this.db.all<NodeRow>('SELECT id, state, last_health FROM nodes');
    for (const r of rows) {
      if (!r.last_health) continue;
      let j: any; try { j = JSON.parse(r.last_health); } catch { continue; }
      if (!j || !j.repos || typeof j.repos !== 'object') continue;
      const hit = Object.keys(j.repos).filter(k => gone.has(k)); if (!hit.length) continue;
      for (const k of hit) delete j.repos[k];
      this.db.run('UPDATE nodes SET last_health=? WHERE id=?', JSON.stringify(j), r.id);
    }
  }
  private onNode(id: string) {
    const tombs = this.tombstones(); if (!tombs.length) return;
    this.scrub(id, tombs);
    const st = this.db.get<{ state: string | null }>('SELECT state FROM nodes WHERE id=?', id)?.state;
    if (st !== 'ok' && st !== 'degraded') return;
    for (const t of tombs) if (t.pending.includes(id) && !this.deleting.has(t.name)) void this.retry(t.name, id);
  }
  /** Serveur revenu: sa copie du projet supprimé part à son tour, après vérification (gardée si du travail y serait perdu
   *  sans avoir été montré puis confirmé). Au plus une tentative à la fois, puis de plus en plus espacées s'il échoue encore
   *  (30 s, 1 min, 2 min… jusqu'à 30 min); Activité le dit à chaque nouvelle raison. */
  private async retry(p: string, nodeId: string) {
    const k = `${p}\n${nodeId}`; if (this.retrying.has(k)) return;
    const t = this.tried.get(k); if (t && Date.now() - t.at < Math.min(1_800_000, this.timeouts.retry * 2 ** (t.fails - 1))) return;
    const n = this.hub.nodes().find(x => x.id === nodeId);
    if (!n) { this.accepted.delete(k); this.setPending(p, x => x.filter(y => y !== nodeId)); return; }   // serveur retiré du hub: plus rien à attendre
    this.retrying.add(k);
    try {
      const r = await this.removeOn(n, p, 'ok', true, this.accepted.get(k) ?? null);
      // ajouté de nouveau (ou en train de l'être: si le clonage échoue, nouvel essai au prochain relevé, sans attente en plus)
      if (r.readd || !this.isRemoved(p)) return;
      if (r.state === 'removed') {
        this.tried.delete(k); this.accepted.delete(k); this.setPending(p, x => x.filter(y => y !== nodeId));
        this.log(`projet ${p} : ${r.kept ? `${r.kept} (${nodeId})` : `copie supprimée sur ${nodeId}, revenu en ligne`}`);
        this.hub.bus.emit('push', { type: 'project', data: p });
        void this.hub.runs.health(nodeId).catch(() => {});
      } else {
        const why = r.error ?? 'échec';
        this.tried.set(k, { at: Date.now(), fails: (t?.fails ?? 0) + 1, why });
        if (why !== t?.why) this.log(`projet ${p} : copie toujours sur ${nodeId} (${why})${/perdu/.test(why) ? ' · pousse ce travail ou retire-le du serveur : elle partira au prochain essai' : ''}`, 'warn');
      }
    } finally { this.retrying.delete(k); }
  }
  private dropJournal(r: RunRow) {
    if (!PROJECT_RE.test(r.repo ?? '')) return;
    const { dir, own } = brainsDir(this.hub.cfg.brains, r.repo);
    rmSync(join(dir, 'journal', `${new Date(r.created_at).toISOString().slice(0, 10)}-${r.id}.md`), { force: true });   // le journal de CE run
    if (!own) return;                         // le dossier d'un autre projet (même nom, à une majuscule près): jamais retiré
    for (const d of [join(dir, 'journal'), dir]) { try { if (!readdirSync(d).length) rmSync(d, { recursive: true, force: true }); } catch { /* déjà parti */ } }
  }
}
