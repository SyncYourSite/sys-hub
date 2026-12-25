// Supprimer une tâche avec ce qui n'existe que pour elle: son workflow s'arrête, ses agents aussi, puis ses branches Git
// partent (sur origin et sur les machines, dans le dépôt du projet et ses dépôts liés) si rien d'autre ne s'en sert.
// Une branche reste, et on dit pourquoi, quand:
//   - le hub ne l'a pas créée pour cette tâche (choisie au lancement d'un workflow);
//   - une autre tâche, un autre workflow, une autre session ou le mode debug s'en sert, ou elle sert de branche de base;
//   - une pull request ouverte part d'elle ou la vise, ou GitHub ne répond pas;
//   - elle est ouverte ailleurs que dans un espace de travail d'agent sur une machine.
// Le panneau Git supprime aussi des branches choisies une à une (checkBranches, removeBranches), dans le dépôt montré: mêmes
// protections, mais une tâche au repos ne retient pas la sienne (elle reste, sans branche).
import type { Db } from './db.ts';
import { okBranch, type GitView, type DropCheck, type DropInfo } from './gitview.ts';
import type { PipelineEngine } from './pipeline.ts';
import type { RunManager } from './runs.ts';
import { keyPrefix, type TaskBoard } from './tasks.ts';
import { PROJECT_RE, baseOfRepo, type ProjectConf } from './projectconf.ts';

export interface TaskRemovalOpts {
  db: Db; tasks: TaskBoard; engine: PipelineEngine; runs: RunManager; git: GitView; confOf: (project: string) => ProjectConf;
  /** Tous les projets des Brains, aussi ceux sans tâche: aucune de leurs branches de base ne part. */
  projects?: () => string[];
  log: (m: string) => void;
  /** Temps laissé aux agents pour s'arrêter avant de toucher à leurs branches. */
  stopMs?: number;
}
/** Une branche de la tâche dans la fenêtre « Supprimer »: ce qui partirait (repos), ou pourquoi elle reste (why). */
export interface BranchPlan { branch: string; why: string | null; repos: (DropInfo & { repo: string })[] }
export interface RemovalPlan { state: string | null; working: number; branches: BranchPlan[]; missed: string[]; error: string | null }
/** Ce qu'est devenue une branche. left: machines où une copie reste. */
export interface BranchResult { branch: string; deleted: boolean; why: string | null; left: string[] }
/** Une branche choisie dans le panneau Git: ce qu'elle emporterait, les tâches dont c'est la branche, ce qui la retient. */
export type PickedBranch = DropInfo & { tasks: string[] };

const LIVE = `('pending','starting','running','waiting_human')`;
// liste vide: « IN () », que SQLite accepte (« NOT IN (NULL) » ne garderait aucune ligne)
const marks = (a: unknown[]) => a.map(() => '?').join(',');
const errText = (e: unknown) => (e as Error).message;

export class TaskRemoval {
  private o: TaskRemovalOpts; private busy = new Set<string>();
  constructor(o: TaskRemovalOpts) { this.o = o; }
  private get db() { return this.o.db; }

  private reposOf(project: string): string[] {
    if (!PROJECT_RE.test(project)) return [];
    let links: string[] = []; try { links = this.o.confOf(project).links.map(l => l.name); } catch { /* réglages illisibles: son dépôt seul */ }
    return [...new Set([project, ...links])];
  }
  /** Sessions de ces lancements qui travaillent encore (ou attendent ta réponse). */
  private live(runs: string[]) { return this.db.all<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id IN (${marks(runs)}) AND state IN ${LIVE}`, ...runs).map(x => x.id); }

  /** Ce qui se sert encore de cette branche en dehors de la tâche, dans l'un de ces dépôts (null: rien). */
  private usedBy(branch: string, repos: string[], own: { ids: string[]; runs: string[] }): string | null {
    const shared = (project: string | null) => !!project && this.reposOf(project).some(r => repos.includes(r));
    for (const t of this.db.all<{ project: string; num: number; branch: string | null; base: string | null }>(
      `SELECT project, num, branch, base FROM tasks WHERE deleted_at IS NULL AND id NOT IN (${marks(own.ids)}) AND (branch=? OR own_branch=? OR base=? OR id IN
        (SELECT x.task_id FROM task_runs x JOIN pipeline_runs p ON p.id=x.pipeline_run_id WHERE p.branch=?)) ORDER BY num`, ...own.ids, branch, branch, branch, branch)) {
      if (!shared(t.project)) continue;
      const key = `${keyPrefix(t.project)}-${t.num}`; return t.base === branch ? `c'est la branche de base de ${key}` : `${key} s'en sert aussi`;
    }
    for (const p of this.db.all<{ repo: string | null; branch: string | null; pipeline: string | null }>(
      `SELECT repo, branch, pipeline FROM pipeline_runs WHERE state IN ('running','waiting','stuck') AND id NOT IN (${marks(own.runs)}) AND (branch=? OR base=?)`, ...own.runs, branch, branch))
      if (shared(p.repo)) return p.branch === branch ? `un autre workflow (${p.pipeline ?? '?'}) s'en sert` : `c'est la branche de base d'un autre workflow (${p.pipeline ?? '?'})`;
    for (const r of this.db.all<{ repo: string | null }>(`SELECT repo FROM runs WHERE branch=? AND state IN ${LIVE} AND (pipeline_run_id IS NULL OR pipeline_run_id NOT IN (${marks(own.runs)}))`, branch, ...own.runs))
      if (shared(r.repo)) return 'une autre session y travaille encore';
    return this.pinned(branch, repos, shared);
  }
  /** Le mode debug, ou un projet dont c'est la branche de base. */
  private pinned(branch: string, repos: string[], shared: (project: string | null) => boolean): string | null {
    for (const s of this.db.all<{ project: string }>(`SELECT project FROM debug_sessions WHERE branch=? AND state IN ('starting','ready')`, branch))
      if (shared(s.project)) return 'elle est ouverte dans le mode debug';
    for (const project of new Set([...this.db.all<{ project: string }>('SELECT DISTINCT project FROM tasks').map(x => x.project), ...(this.o.projects?.() ?? [])])) {
      if (!shared(project)) continue;
      const c = this.o.confOf(project); if (this.reposOf(project).some(r => repos.includes(r) && baseOfRepo(c, r) === branch)) return `c'est la branche de base du projet ${project}`;
    }
    return null;
  }
  /** Ce qui retient une branche choisie dans le panneau Git (null: rien): un travail en cours, ou une tâche qui part d'elle. */
  private heldBy(repo: string, branch: string): string | null {
    const shared = (project: string | null) => !!project && this.reposOf(project).includes(repo);
    for (const t of this.db.all<{ project: string; num: number }>(`SELECT project, num FROM tasks WHERE deleted_at IS NULL AND status<>'done' AND base=? ORDER BY num`, branch))
      if (shared(t.project)) return `c'est la branche de base de ${keyPrefix(t.project)}-${t.num}`;
    // la branche d'un workflow pas fini, sa base, ou celle d'un dev de son équipe (pas encore fusionnée)
    for (const p of this.db.all<{ id: string; repo: string | null; base: string | null; branch: string | null; pipeline: string | null }>(
      `SELECT id, repo, base, branch, pipeline FROM pipeline_runs WHERE state IN ('running','waiting','stuck') AND (branch=? OR base=? OR id IN (SELECT pipeline_run_id FROM team_tasks WHERE branch=?))`, branch, branch, branch)) {
      if (!shared(p.repo)) continue;
      const who = this.o.tasks.cardOf(p.id)?.key ?? p.pipeline ?? '?';
      return p.base === branch && p.branch !== branch ? `c'est la branche de base du workflow de ${who}` : `le workflow de ${who} n'est pas fini : arrête-le d'abord`;
    }
    for (const r of this.db.all<{ repo: string | null }>(`SELECT repo FROM runs WHERE branch=? AND state IN ${LIVE}`, branch)) if (shared(r.repo)) return 'un agent y travaille encore';
    return this.pinned(branch, [repo], shared);
  }

  /** Ce que Git ou GitHub dit contre la suppression (null: rien). */
  private stopWhy(x: DropInfo, where = ''): string | null {
    return x.pr === 'open' ? `sa pull request est ouverte${where}` : x.pr === 'target' ? `une pull request ouverte la vise${where}`
      : x.why ?? (x.pr === 'unknown' ? 'GitHub ne dit pas si une pull request est ouverte (compte GitHub des machines, page Connexions)' : null);
  }

  // ───────────── branches choisies dans le panneau Git ─────────────
  /** Pour la fenêtre du panneau Git: ce que chaque branche emporterait dans ce dépôt, ou ce qui la retient. Lecture seule.
   *  owner: le projet (repo peut être un de ses dépôts liés). */
  async checkBranches(repo: string, names: unknown, owner = repo): Promise<{ branches: PickedBranch[]; missed: string[] }> {
    const { branches, missed } = await this.look(repo, names, owner); return { branches, missed };
  }
  private async look(repo: string, names: unknown, owner: string) {
    if (!Array.isArray(names) || !names.length || names.length > 60) throw new Error('choisis de 1 à 60 branches');
    const list = [...new Set(names.map(String))];
    const held = new Map(list.map(b => [b, okBranch(b) ? this.heldBy(repo, b) : 'son nom n\'est pas pris en charge par le hub']));
    const c = await this.o.git.dropCheck(repo, list.filter(okBranch), null, owner);
    const branches = list.map((branch): PickedBranch => {
      const x = c.list.find(y => y.branch === branch) ?? { branch, remote: false, local: [], commits: 0, dirty: 0, pr: 'none' as const, url: null, why: 'introuvable : elle est déjà supprimée' };
      const tasks = this.db.all<{ num: number }>('SELECT num FROM tasks WHERE project=? AND branch=? AND deleted_at IS NULL ORDER BY num', owner, branch).map(t => `${keyPrefix(owner)}-${t.num}`);
      return { ...x, why: held.get(branch) ?? this.stopWhy(x), tasks };
    });
    return { branches, missed: c.missed, nodes: c.nodes };
  }
  /** Supprime ces branches dans ce dépôt, sur origin et sur les machines, avec leurs espaces de travail. Tout est revérifié:
   *  une branche retenue reste, avec la raison. Les tâches dont c'était la branche restent, sans elle. */
  async removeBranches(repo: string, names: unknown, owner = repo): Promise<{ branches: BranchResult[] }> {
    const lock = `git:${repo}`; if (this.busy.has(lock)) throw new Error('une suppression de branches est déjà en cours dans ce dépôt');
    this.busy.add(lock);
    try {
      const { branches, missed, nodes } = await this.look(repo, names, owner);
      const go = branches.filter(b => !b.why).map(b => b.branch);
      const done = new Map((go.length ? await this.o.git.drop(repo, go, null, nodes, owner) : []).map(d => [d.branch, d]));
      const res = branches.map((b): BranchResult => {
        const d = done.get(b.branch); if (!d) return { branch: b.branch, deleted: false, why: b.why, left: [] };
        if (!d.deleted) return { branch: b.branch, deleted: false, why: d.why ?? 'pas supprimée', left: d.left };
        this.o.tasks.branchGone(owner, b.branch, repo, d.sha);
        // plus de pull request à garder à jour pour une branche partie de son dépôt principal
        this.db.run(`UPDATE pipeline_runs SET delivered=NULL WHERE repo=? AND branch=? AND state='done'`, repo, b.branch);
        return { branch: b.branch, deleted: true, why: null, left: [...new Set([...d.left, ...missed])] };
      });
      return { branches: this.told(res) };
    } finally { this.busy.delete(lock); }
  }

  /** Les branches de la tâche, dépôt par dépôt: ce qui partirait, ce qui reste et pourquoi. Lecture seule. */
  private async plan(project: string, base: string | null, own: ReturnType<TaskBoard['owned']>): Promise<{ branches: BranchPlan[]; checks: Map<string, DropCheck>; missed: string[]; error: string | null }> {
    // ses dépôts: celui du projet, ses dépôts liés, et ceux où une étape a travaillé (« repo: » du workflow)
    const repos = [...new Set([...this.reposOf(project), ...this.db.all<{ repo: string | null }>(`SELECT DISTINCT repo FROM runs WHERE pipeline_run_id IN (${marks(own.runs)})`, ...own.runs)
      .map(x => x.repo ?? '').filter(r => PROJECT_RE.test(r))])];
    const branches: BranchPlan[] = [...own.branches.map(branch => ({ branch, why: this.usedBy(branch, repos, own), repos: [] })),
      ...own.foreign.map(branch => ({ branch, why: 'le hub ne l\'a pas créée pour cette tâche', repos: [] }))];
    const ask = branches.filter(b => !b.why).map(b => b.branch); const checks = new Map<string, DropCheck>(); const missed = new Set<string>(); let error: string | null = null;
    if (ask.length) await Promise.all(repos.map(async repo => {
      try { const c = await this.o.git.dropCheck(repo, ask, base, project); checks.set(repo, c); for (const m of c.missed) missed.add(m); }
      catch (e) { error ??= errText(e); }
    }));
    // un dépôt qu'on n'a pas pu lire: on ne sait pas ce qui s'y perdrait, rien ne part nulle part
    const out = branches.flatMap((b): BranchPlan[] => {
      if (b.why) return [b];
      if (error) return [{ ...b, why: error }];
      const rs = repos.flatMap(repo => (checks.get(repo)?.list ?? []).filter(x => x.branch === b.branch).map(x => ({ ...x, repo })));
      if (!rs.length) return [];                                                     // nulle part: rien à supprimer
      const stop = rs.find(x => x.pr === 'open') ?? rs.find(x => x.pr === 'target') ?? rs.find(x => x.why) ?? rs.find(x => x.pr === 'unknown');
      return [{ branch: b.branch, why: stop ? this.stopWhy(stop, ` (${stop.repo})`) : null, repos: rs }];
    });
    return { branches: out, checks, missed: [...missed].sort(), error };
  }

  /** Pour la fenêtre « Supprimer »: l'état du workflow et le sort de chaque branche. */
  async preview(id: string): Promise<RemovalPlan> {
    const t = this.o.tasks.get(id); const own = this.o.tasks.owned(id);
    const { branches, missed, error } = await this.plan(t.project, t.base, own);
    return { state: t.live?.pipelineState ?? null, working: this.live(own.runs).length, branches, missed, error };
  }

  /** Supprime la tâche. stop: arrête d'abord son workflow et ses agents (sinon refusé tant qu'il travaille); branches: supprime
   *  aussi ses branches. La tâche part toujours du tableau; une branche qui n'a pas pu l'être est dite avec sa raison. */
  async remove(id: string, opts: { stop?: boolean; branches?: boolean } = {}): Promise<{ ok: true; branches: BranchResult[] }> {
    const t = this.o.tasks.get(id);
    if (t.teamRef) throw new Error('sous-tâche d\'une équipe : elle suit le workflow');
    if (this.busy.has(id)) throw new Error('cette tâche est déjà en train d\'être supprimée');
    this.busy.add(id);
    try {
      const own = this.o.tasks.owned(id);                                            // avant remove(): il efface ces liens
      if (opts.stop) await this.stop(own.runs);
      this.o.tasks.remove(id);
      this.o.log(`tâche ${t.key} supprimée`);
      if (!opts.branches || !(own.branches.length + own.foreign.length)) return { ok: true, branches: [] };
      return { ok: true, branches: await this.dropBranches(t.project, t.base, own) };
    } finally { this.busy.delete(id); }
  }

  /** Ses workflows pas finis (aussi un workflow bloqué: « Relancer » recréerait la branche) et ses sessions encore ouvertes. */
  private async stop(runs: string[]) {
    for (const p of this.db.all<{ id: string }>(`SELECT id FROM pipeline_runs WHERE id IN (${marks(runs)}) AND state IN ('running','waiting','stuck')`, ...runs)) await this.o.engine.cancel(p.id);
    for (const r of this.live(runs)) await this.o.runs.cancel(r).catch(() => {});      // une discussion ouverte après la fin du workflow
  }
  private async settled(runs: string[]): Promise<boolean> {
    for (const t0 = Date.now(); this.live(runs).length;) {
      if (Date.now() - t0 > (this.o.stopMs ?? 20_000)) return false;
      await new Promise(r => setTimeout(r, 150));
    }
    return true;
  }

  private async dropBranches(project: string, base: string | null, own: ReturnType<TaskBoard['owned']>): Promise<BranchResult[]> {
    const keep = (branch: string, why: string): BranchResult => ({ branch, deleted: false, why, left: [] });
    try {
      if (!await this.settled(own.runs)) return own.branches.map(b => keep(b, 'un agent n\'a pas fini de s\'arrêter'));
      const { branches, checks } = await this.plan(project, base, own);
      const res: BranchResult[] = branches.filter(b => b.why).map(b => keep(b.branch, b.why!));
      const go = branches.filter(b => !b.why); if (!go.length) return this.told(res);
      // les espaces de travail de ses agents (aussi ceux des testeurs, sur une copie détachée, et des dépôts liés)
      const names = go.map(b => b.branch);
      const spaces = this.db.all<{ id: string }>(`SELECT id FROM runs WHERE pipeline_run_id IN (${marks(own.runs)}) AND branch IN (${marks(names)}) AND node_id IS NOT NULL AND cleaned_at IS NULL
        AND (wt_owner IS NULL OR wt_owner=id) AND (purpose IS NULL OR purpose<>'preview')`, ...own.runs, ...names);
      await Promise.all(spaces.map(r => this.o.runs.cleanup(r.id).catch(() => {})));
      const out = new Map(go.map(b => [b.branch, { branch: b.branch, deleted: false, why: null, left: [] } as BranchResult]));
      for (const [repo, c] of checks) {
        const here = go.filter(b => b.repos.some(r => r.repo === repo)).map(b => b.branch); if (!here.length) continue;
        for (const d of await this.o.git.drop(repo, here, base, c.nodes, project)) {
          const r = out.get(d.branch)!;
          if (d.deleted) r.deleted = true; else r.why ??= `${d.why ?? 'pas supprimée'} (${repo})`;
          for (const n of [...d.left, ...c.missed]) if (!r.left.includes(n)) r.left.push(n);
        }
      }
      // plus de pull request à garder à jour pour une branche partie
      const gone = [...out.values()].filter(r => r.deleted && !r.why).map(r => r.branch);
      this.db.run(`UPDATE pipeline_runs SET delivered=NULL WHERE id IN (${marks(own.runs)}) AND branch IN (${marks(gone)})`, ...own.runs, ...gone);
      return this.told([...res, ...[...out.values()].map(r => ({ ...r, deleted: r.deleted && !r.why }))]);
    } catch (e) { return this.told(own.branches.map(b => keep(b, errText(e)))); }
  }
  private told(res: BranchResult[]) { for (const r of res) if (!r.deleted) this.o.log(`branche ${r.branch} gardée : ${r.why}`); return res; }
}
