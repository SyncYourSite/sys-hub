// Applications d'un projet (Réglages du projet → HÉBERGEMENT): sont-elles en ligne, et qui s'en sert en ce moment?
//  - les conteneurs viennent de la VM Docker de l'app (« docker-stacks »: un seul appel par VM, gardé ~5 s, erreur comprise);
//  - un conteneur est à l'app s'il porte son étiquette syshub.app, sinon son service compose, sinon son nom (site, site-1,
//    <projet compose>-site-1); un navigateur de test n'est jamais une app; une pile d'un autre projet n'est jamais la sienne;
//  - « utilisée par »: le propriétaire des conteneurs (workflow p_…, session r_…, gardés à la main, sans propriétaire),
//    actif ou non pour le hub, avec ses agents au travail et sa relecture (application de test) s'il y en a une.
import type { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Db } from './db.ts';
import type { NodeConf } from './types.ts';
import type { Transport } from './transport.ts';
import type { ProjectConf } from './projectconf.ts';
import type { LiveStat } from './docker.ts';
import { keyPrefix } from './tasks.ts';

/** Un conteneur tel que le donne docker-host.sh (« app » et « browser » peuvent manquer sur une VM pas à jour). */
export interface AppContainer {
  id: string; name: string; image: string; state: string; created: number; project: string | null; service: string | null;
  owner: string | null; keep: boolean; browser?: string | null; app?: string | null; ports: string[];
}
export type AppStatus = 'online' | 'starting' | 'stopped' | 'absent' | 'unknown';
export interface AppAgent { runId: string; role: string | null; stepId: string | null; nodeId: string | null; state: string; agent: number | null }
export interface AppReview { runId: string; branch: string | null; gateId: string | null; state: string }
export interface AppUser {
  owner: string; kind: 'pipeline' | 'run' | 'keep' | 'orphan' | 'unknown'; active: boolean; label: string;
  workflow?: { id: string; name: string; state: string; branch: string | null };
  run?: { id: string; role: string | null; stepId: string | null; nodeId: string | null; state: string; branch: string | null };
  task?: { id: string; key: string; title: string } | null;
  agents: AppAgent[]; review: AppReview | null;
  /** ses conteneurs de cette app, et tout ce que « Arrêter » supprimerait sur ce serveur (même propriétaire, pas « keep ») */
  containers: string[]; stop: string[];
}
export interface AppView {
  name: string; server: string; mode: 'test-host' | 'host' | null; status: AppStatus; error?: string; config?: boolean;
  containers: (Omit<AppContainer, 'browser' | 'app'> & { stats?: { cpu: string; mem: string; memp: string } })[];
  users: AppUser[]; stats?: { cpu: number; mem: number }; open?: { url: string; gateId: string; prId: string };
}

const OWNER = /^[pr]_[a-z0-9]{6,40}$/;
const ACTIVE = ['pending', 'starting', 'running', 'waiting_human'];
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lastLine = (s: string) => s.trim().split('\n').filter(Boolean).pop() ?? '';

/** À quel point un conteneur est celui de l'app (0: pas du tout). Étiquette syshub.app > service compose > nom exact >
 *  <projet compose>-<app>-<n> > <app>-<n>. « api » n'attrape ni « rapide » ni « api-gateway ». */
export function appScore(c: AppContainer, app: string): number {
  if (c.browser) return 0;                                       // navigateur de test d'un agent: jamais une app
  const a = app.toLowerCase();
  if (c.app) return c.app.toLowerCase() === a ? 5 : 0;           // étiquette posée exprès: elle seule décide
  if (c.service && c.service.toLowerCase() === a) return 4;
  const n = c.name.toLowerCase().replace(/^\//, '');
  if (n === a) return 3;
  if (c.project && new RegExp(`^${esc(c.project.toLowerCase())}[-_]${esc(a)}[-_]\\d+$`).test(n)) return 2;
  return new RegExp(`^${esc(a)}[-_]\\d+$`).test(n) ? 1 : 0;
}
export const belongsTo = (c: AppContainer, app: string) => appScore(c, app) > 0;

/** Range les conteneurs sous les apps: chacun va à celle qui lui correspond le mieux (« site-2 » à l'app site-2, pas à site). */
export function assignApps(cs: AppContainer[], apps: string[]): Map<string, AppContainer[]> {
  const out = new Map(apps.map(a => [a, [] as AppContainer[]]));
  for (const c of cs) {
    let best = ''; let score = 0;
    for (const a of apps) { const s = appScore(c, a); if (s > score) { best = a; score = s; } }
    if (best) out.get(best)!.push(c);
  }
  return out;
}

/** État d'une app d'après ses conteneurs: un seul qui tourne suffit pour qu'elle soit en ligne. */
export function statusOf(cs: AppContainer[]): AppStatus {
  if (!cs.length) return 'absent';
  if (cs.some(c => c.state === 'running')) return 'online';
  if (cs.some(c => c.state === 'created' || c.state === 'restarting')) return 'starting';
  return 'stopped';
}

const toMiB = (m: string) => { const x = /([\d.]+)\s*(KiB|MiB|GiB|kB|MB|GB|B)\b/.exec(m || ''); if (!x) return 0; const v = parseFloat(x[1]!); return ({ KiB: v / 1024, kB: v / 1024, MiB: v, MB: v, GiB: v * 1024, GB: v * 1024, B: v / 1048576 } as Record<string, number>)[x[2]!] ?? 0; };

interface Snap { at: number; containers?: AppContainer[]; error?: string }
interface Opts {
  db: Db; transport: Transport; nodes: () => NodeConf[]; confOf: (project: string) => ProjectConf;
  /** propriétaires actifs et dernières mesures du flux en direct (DockerHosts) */
  docker: { activeOwners(): string[]; live: Record<string, { stats: LiveStat[]; at: number }> };
  /** application de test d'une relecture (PreviewService.info) */
  previews?: { info(gateId: string, reqHost?: string): { state: string; url?: string; open?: string } | null };
  /** flux du hub: un conteneur qui change (docker-live) ou une action (docker) périme la liste du serveur */
  bus?: EventEmitter; cacheMs?: number;
}

export class ProjectApps {
  private o: Opts; private cache = new Map<string, { at: number; done: boolean; p: Promise<Snap> }>();
  constructor(o: Opts) {
    this.o = o;
    o.bus?.on('push', (m: { type: string; data?: { host?: string; event?: unknown } | null }) => {
      if (m.type === 'docker') this.invalidate();
      else if (m.type === 'docker-live' && m.data?.event && m.data.host) this.invalidate(m.data.host);
    });
  }
  invalidate(host?: string) { if (host) this.cache.delete(host); else this.cache.clear(); }

  /** Conteneurs d'une VM: un seul appel en cours à la fois, réponse (ou erreur) gardée cacheMs. */
  private snap(n: NodeConf, fresh: boolean): Promise<Snap> {
    const c = this.cache.get(n.id);
    if (c && (!c.done || (!fresh && Date.now() - c.at < (this.o.cacheMs ?? 5000)))) return c.p;
    const e = { at: Date.now(), done: false, p: null as unknown as Promise<Snap> };
    e.p = (async (): Promise<Snap> => {
      try {
        const r = await this.o.transport.exec(n, 'docker-stacks');
        if (r.code !== 0) return { at: Date.now(), error: lastLine(r.stderr) || `docker-stacks : code ${r.code}` };
        const j = JSON.parse(lastLine(r.stdout)) as { containers?: AppContainer[] };
        return { at: Date.now(), containers: Array.isArray(j.containers) ? j.containers : [] };
      } catch (err) { return { at: Date.now(), error: err instanceof SyntaxError ? 'réponse illisible de la machine' : (err as Error).message }; }
      finally { e.at = Date.now(); e.done = true; }
    })();
    this.cache.set(n.id, e); return e.p;
  }

  /** Les apps d'un projet, dans l'ordre des réglages: serveur, mode, conteneurs, état, qui s'en sert, mesures en direct. */
  /** o.host: l'en-tête Host de la page du hub (liens des relectures, quand les relais sont publiés). */
  async list(project: string, o: { fresh?: boolean; host?: string } = {}): Promise<{ project: string; at: number; apps: AppView[] }> {
    const conf = this.o.confOf(project); const nodes = this.o.nodes();
    const servers = [...new Set(conf.apps.map(a => a.server))];
    const snaps = new Map<string, Snap & { config?: boolean }>(await Promise.all(servers.map(async (s): Promise<[string, Snap & { config?: boolean }]> => {
      const n = nodes.find(x => x.id === s);
      if (!n) return [s, { at: Date.now(), error: `le serveur « ${s} » n'existe plus (Réglages du projet)`, config: true }];
      if (!n.caps.includes('docker')) return [s, { at: Date.now(), error: `« ${s} » n'est pas une VM Docker (capacité docker, page Serveurs)`, config: true }];
      return [s, await this.snap(n, !!o.fresh)];
    })));
    const active = new Set(this.o.docker.activeOwners());
    const repoOf = this.memo((owner: string) => !OWNER.test(owner) ? null
      : this.o.db.get<{ repo: string }>(`SELECT repo FROM ${owner.startsWith('p_') ? 'pipeline_runs' : 'runs'} WHERE id=?`, owner)?.repo ?? null);
    const reviews = this.reviews(project, o.host);
    const out: AppView[] = [];
    for (const a of conf.apps) {
      const snap = snaps.get(a.server)!; const mode = conf.hosts.find(x => x.node === a.server)?.mode ?? null;
      if (snap.error || !snap.containers) {
        out.push({ name: a.name, server: a.server, mode, status: 'unknown', error: snap.error ?? 'pas de réponse', ...(snap.config ? { config: true } : {}), containers: [], users: [], ...(reviews[0] ? { open: reviews[0] } : {}) });
        continue;
      }
      // les piles d'un autre projet (même VM, même nom d'app) ne sont pas les siennes
      const all = snap.containers;
      const mine = all.filter(c => { const r = c.owner && !c.keep ? repoOf(c.owner) : null; return !r || r === project; });
      const cs = assignApps(mine, conf.apps.filter(x => x.server === a.server).map(x => x.name)).get(a.name) ?? [];
      const L = this.o.docker.live[a.server]; const live = L && Date.now() - L.at < 15_000 ? L.stats : [];
      const containers = cs.map(c => {
        const st = c.state === 'running' ? live.find(s => s.name === c.name) : undefined;   // un conteneur arrêté ne consomme rien
        return { id: c.id, name: c.name, image: c.image, state: c.state, created: c.created, project: c.project, service: c.service, owner: c.owner, keep: c.keep, ports: c.ports ?? [],
          ...(st ? { stats: { cpu: st.cpu, mem: st.mem.split(' / ')[0]!, memp: st.memp } } : {}) };
      });
      const groups = new Map<string, AppContainer[]>();
      for (const c of cs) { const k = c.keep ? 'keep' : c.owner ?? '-'; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(c); }
      const users = [...groups.entries()].map(([k, list]) => this.user(k, list, all, active.has(k)))
        .sort((x, y) => Number(y.active) - Number(x.active) || x.owner.localeCompare(y.owner));
      const measured = containers.filter(c => c.stats);
      const stats = measured.length ? { cpu: Math.round(measured.reduce((s, c) => s + (parseFloat(c.stats!.cpu) || 0), 0) * 100) / 100, mem: Math.round(measured.reduce((s, c) => s + toMiB(c.stats!.mem), 0) * 10) / 10 } : undefined;
      // « Ouvrir »: l'application de test prête d'une relecture du projet (d'abord celle qui se sert de l'app: son workflow,
      // ou sa session d'aperçu r_… qui porte le conteneur), sinon la plus récente
      const open = reviews.find(r => users.some(u => u.owner === r.prId || u.review?.gateId === r.gateId)) ?? reviews[0];
      out.push({ name: a.name, server: a.server, mode, status: statusOf(cs), containers, users, ...(stats ? { stats } : {}), ...(open ? { open } : {}) });
    }
    return { project, at: Date.now(), apps: out };
  }

  private memo<T>(f: (k: string) => T) { const m = new Map<string, T>(); return (k: string) => { if (!m.has(k)) m.set(k, f(k)); return m.get(k)!; }; }

  /** Relectures du projet dont l'application de test est prête (URL du relais du hub). */
  private reviews(project: string, host?: string) {
    if (!this.o.previews) return [];
    const out: { url: string; gateId: string; prId: string }[] = [];
    for (const g of this.o.db.all<{ id: string; pipeline_run_id: string }>(`SELECT g.id, g.pipeline_run_id FROM gates g JOIN pipeline_runs p ON p.id=g.pipeline_run_id
        WHERE g.state='pending' AND g.preview_run IS NOT NULL AND p.repo=? ORDER BY g.created_at DESC`, project)) {
      const i = this.o.previews.info(g.id, host);
      if (i && i.state === 'ready' && i.url) out.push({ url: i.url + (i.open || '/'), gateId: g.id, prId: g.pipeline_run_id });
    }
    return out;
  }

  private taskOf(prId: string | null) {
    if (!prId) return null;
    const t = this.o.db.get<{ id: string; num: number; title: string; project: string }>(`SELECT id, num, title, project FROM tasks WHERE deleted_at IS NULL AND parent_id IS NULL
      AND (pipeline_run_id=? OR id IN (SELECT task_id FROM task_runs WHERE pipeline_run_id=?)) ORDER BY pipeline_run_id=? DESC LIMIT 1`, prId, prId, prId);
    return t ? { id: t.id, key: `${keyPrefix(t.project)}-${t.num}`, title: t.title } : null;
  }
  private agent(r: { id: string; role: string | null; step_id: string | null; node_id: string | null; state: string }): AppAgent {
    const slot = this.o.db.get<{ agent: number | null }>('SELECT agent FROM team_tasks WHERE run_id=? LIMIT 1', r.id)?.agent ?? null;
    return { runId: r.id, role: r.role, stepId: r.step_id, nodeId: r.node_id, state: r.state, agent: slot };
  }
  private review(r: { id: string; branch: string | null; state: string }): AppReview {
    return { runId: r.id, branch: r.branch, gateId: this.o.db.get<{ id: string }>('SELECT id FROM gates WHERE preview_run=?', r.id)?.id ?? null, state: r.state };
  }

  /** Qui se sert des conteneurs de ce propriétaire, en clair. */
  private user(owner: string, list: AppContainer[], all: AppContainer[], active: boolean): AppUser {
    const base = { owner, active, agents: [] as AppAgent[], review: null as AppReview | null, containers: list.map(c => c.name),
      stop: OWNER.test(owner) ? all.filter(c => c.owner === owner && !c.keep).map(c => c.name) : [] };
    if (owner === 'keep') return { ...base, kind: 'keep', label: 'gardée à la main (syshub.keep)' };
    if (owner === '-') return { ...base, kind: 'orphan', label: 'sans propriétaire' };
    type R = { id: string; role: string | null; step_id: string | null; node_id: string | null; state: string; purpose: string | null; branch: string | null; pipeline_run_id: string | null; repo: string };
    const COLS = 'id, role, step_id, node_id, state, purpose, branch, pipeline_run_id, repo';
    const ph = ACTIVE.map(() => '?').join(',');
    if (owner.startsWith('p_')) {
      const p = this.o.db.get<{ id: string; pipeline: string; state: string; task: string; branch: string | null }>('SELECT id, pipeline, state, task, branch FROM pipeline_runs WHERE id=?', owner);
      if (p) {
        // ses agents au travail (les discussions et la fusion faite par le hub n'en sont pas), et sa relecture en cours
        const rs = this.o.db.all<R>(`SELECT ${COLS} FROM runs WHERE (pipeline_run_id=? OR instr(task, ?) > 0) AND state IN (${ph}) AND (purpose IS NULL OR purpose NOT IN ('chat','merge','proposal','sync','sync-pr')) ORDER BY created_at, id`,
          owner, `"owner":"${owner}"`, ...ACTIVE);
        const pv = rs.find(r => r.purpose === 'preview');
        const task = this.taskOf(p.id);
        return { ...base, kind: 'pipeline', label: `${p.pipeline} · ${task ? `${task.key} ${task.title}` : p.task.split('\n')[0]!.slice(0, 80)}`,
          workflow: { id: p.id, name: p.pipeline, state: p.state, branch: p.branch }, task, agents: rs.filter(r => r.purpose !== 'preview').map(r => this.agent(r)), review: pv ? this.review(pv) : null };
      }
    } else if (owner.startsWith('r_')) {
      const r = this.o.db.get<R>(`SELECT ${COLS} FROM runs WHERE id=?`, owner);
      if (r) {
        const review = r.purpose === 'preview' ? this.review(r) : null;
        // la session et ses reprises (réponse, discussion): celle qui travaille en ce moment porte le même propriétaire
        const rs = review ? [] : this.o.db.all<R>(`SELECT ${COLS} FROM runs WHERE (id=? OR instr(task, ?) > 0) AND state IN (${ph}) AND (purpose IS NULL OR purpose NOT IN ('merge','debug-app')) ORDER BY created_at DESC, id LIMIT 1`,
          owner, `"owner":"${owner}"`, ...ACTIVE);
        return { ...base, kind: 'run', label: r.purpose === 'debug-app' ? `mode debug (${r.branch ?? '?'})` : review ? `relecture de ${r.branch ?? '?'}` : `session ${r.role ?? r.step_id ?? owner}`,
          run: { id: r.id, role: r.role, stepId: r.step_id, nodeId: r.node_id, state: r.state, branch: r.branch }, task: this.taskOf(r.pipeline_run_id),
          agents: rs.map(x => this.agent(x)), review };
      }
    }
    return { ...base, kind: 'unknown', label: `propriétaire inconnu (${owner})` };
  }
}

/** Démo (faux docker, test/stub/docker): les applications « site » et « api » du projet de démo, lancées par l'équipe en
 *  marche (owner: son workflow), avec leurs ports et des mesures pour le flux en direct. Lit, fusionne puis écrit
 *  <stub>/docker.json: ce que d'autres y ont mis (navigateurs de test, autres piles) reste. */
export function seedDemoApps(stubState: string, owner: string) {
  const f = join(stubState, 'docker.json');
  let st: Record<string, any> = {};
  try { st = JSON.parse(readFileSync(f, 'utf8')); } catch { /* pas encore d'état */ }
  if (!st || typeof st !== 'object') st = {};
  for (const k of ['containers', 'networks', 'volumes', 'stats']) if (!Array.isArray(st[k])) st[k] = [];
  const project = `hub-${owner}`;
  const apps = [{ name: 'site', image: 'nginx:alpine', port: 8080, inner: 80, cpu: '0.42%', mem: '24.6MiB', memp: '1.20%', min: 14 },
    { name: 'api', image: 'node:22-alpine', port: 3000, inner: 3000, cpu: '1.35%', mem: '58.2MiB', memp: '2.84%', min: 11 }];
  for (const a of apps) {
    const name = `${project}-${a.name}-1`; const id = createHash('sha256').update(name).digest('hex');
    st.containers = [...st.containers.filter((x: { Name?: string }) => x.Name !== `/${name}`), { Id: id, Name: `/${name}`, Created: new Date(Date.now() - a.min * 60_000).toISOString(),
      State: { Status: 'running' }, Config: { Image: a.image, Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': a.name, 'syshub.app': a.name, 'syshub.owner': owner } },
      NetworkSettings: { Ports: { [`${a.inner}/tcp`]: [{ HostIp: '0.0.0.0', HostPort: String(a.port) }] } } }];
    st.stats = [...st.stats.filter((x: { Name?: string }) => x.Name !== name), { BlockIO: '0B / 0B', CPUPerc: a.cpu, Container: id.slice(0, 12), ID: id.slice(0, 12),
      MemPerc: a.memp, MemUsage: `${a.mem} / 2GiB`, Name: name, NetIO: '12.4kB / 48.1kB', PIDs: '7' }];
  }
  const tmp = `${f}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(st, null, 1)); renameSync(tmp, f);
  return apps.map(a => `${project}-${a.name}-1`);
}
