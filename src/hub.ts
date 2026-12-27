import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { Db } from './db.ts';
import { RunManager } from './runs.ts';
import { PipelineEngine, parsePipelineText, type ValidationCtx } from './pipeline.ts';
import { PreviewService, reviewTarget } from './preview.ts';
import { LocalTransport, SshTransport, type Transport } from './transport.ts';
import { ClaudeLogins } from './claudelogin.ts';
import { LogStore, LoggingTransport } from './logs.ts';
import { McpSync } from './mcp.ts';
import { ProposalService } from './proposals.ts';
import { MachineScripts } from './selfupdate.ts';
import { MachinePhp } from './machinephp.ts';
import { SetupEngine, SshAdmin, LocalAdmin, SshKeyscan, dockerOnly, type Admin, type HostKeys } from './setup.ts';
import { indexBrains, listRoles, loadNodes, readPipeline, writeJournal } from './brains.ts';
import { GitHubs } from './github.ts';
import { GitHubAccount } from './ghaccount.ts';
import { Plane } from './plane.ts';
import { DockerHosts } from './docker.ts';
import { Browsers } from './browser.ts';
import type { NodeConf, RunRow, TaskSpec } from './types.ts';
import { VsCodes } from './vscode.ts';
import { Obsidian } from './obsidian.ts';
import { existsSync } from 'node:fs';
import { listPipelines, pipelinesFor, pipelineIdFor } from './brains.ts';
import { publishBrains } from './brainsgit.ts';
import { BrainsSync } from './brainsync.ts';
import { TaskRemoval } from './taskdel.ts';
import { readProjectConf, serversFor, extrasFor, teamOfStep, PROJECT_RE, isCommonPipe, okBase, baseOfRepo, type ProjectConf } from './projectconf.ts';
import { TaskBoard } from './tasks.ts';
import { GitView } from './gitview.ts';
import { redact } from './redactor.ts';
import { ProjectMemory } from './context.ts';
import { autoTask } from './automode.ts';
import { Observer } from './observer.ts';
import { Uploads } from './uploads.ts';
import { DebugService } from './debug.ts';
import { Relays, parsePortRange, type PortRange } from './relay.ts';

export interface HubConfig {
  brains: string; data: string; port: number; host: string;
  transport: 'local' | 'ssh'; pollMs: number; healthMs: number; scripts: string[];
  sshControlDir?: string; sshKey?: string; token?: string;
  /** URL Git des Brains (clonés sur chaque machine par ses propres accès Git) et propriétaires GitHub autorisés pour `clone`. */
  brainsRepo?: string; owners?: string[];
  /** Relecture humaine: ouvrir le navigateur de cette machine sur l'application de test dès qu'elle est prête. */
  openBrowser?: boolean;
  /** Ports des relais (VS Code, application d'une relecture, navigateur de test), publiés à côté du port du hub quand il
   *  tourne en conteneur (HUB_RELAY_PORTS=8800-8819). Sans: 127.0.0.1 seulement (src/relay.ts). */
  relayPorts?: PortRange | null;
}

/** L'adresse d'une machine pour un lien du navigateur: son adresse SSH (nom ou IPv4/IPv6), 127.0.0.1 pour une machine
 *  locale (démo, tests); rien si elle est illisible. */
function publicAddr(n: NodeConf): string | null {
  if (!n.host) return n.local ? '127.0.0.1' : null;
  if (/^[0-9a-fA-F:]{2,39}$/.test(n.host) && n.host.includes(':')) return `[${n.host}]`;
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(n.host) && !n.host.includes('..') ? n.host : null;
}

export function loadConfig(file?: string, env = process.env): HubConfig {
  const y: any = file ? parseYaml(readFileSync(file, 'utf8')) ?? {} : {};
  const base = file ? resolve(file, '..') : process.cwd();
  const p = (v: string | undefined, d: string) => resolve(base, v ?? d);
  return {
    brains: p(env.HUB_BRAINS ?? y.brains, './brains'), data: p(env.HUB_DATA ?? y.data, './data'),
    port: Number(env.HUB_PORT ?? y.port ?? 8787), host: String(env.HUB_HOST ?? y.host ?? '127.0.0.1'),
    transport: (env.HUB_TRANSPORT ?? y.transport ?? 'ssh') as 'local' | 'ssh',
    pollMs: Number(y.poll_ms ?? 1000), healthMs: Number(y.health_ms ?? 60_000), scripts: y.scripts ?? ['scan', 'preview'],
    sshControlDir: y.ssh?.control_dir ? p(y.ssh.control_dir, '') : undefined, sshKey: y.ssh?.default_key, token: env.HUB_TOKEN ?? y.token,
    brainsRepo: env.HUB_BRAINS_REPO ?? y.brains_repo, owners: Array.isArray(y.github_owners) ? y.github_owners.map(String) : undefined,
    openBrowser: env.HUB_OPEN_BROWSER ? env.HUB_OPEN_BROWSER === '1' : y.review?.open_browser === true,
    relayPorts: parsePortRange(env.HUB_RELAY_PORTS ?? y.relay_ports),
  };
}

export interface Hub {
  cfg: HubConfig; relays: Relays; db: Db; runs: RunManager; engine: PipelineEngine; previews: PreviewService; bus: EventEmitter; logs: LogStore; transport: Transport; mcp: McpSync; setup: SetupEngine; scripts: MachineScripts; php: MachinePhp; brainsSync: BrainsSync; proposals: ProposalService; logins: ClaudeLogins; vscode: VsCodes; github: GitHubs; ghHub: GitHubAccount; obsidian: Obsidian; plane: Plane; docker: DockerHosts; browsers: Browsers;
  nodes: () => NodeConf[]; ctx: () => ValidationCtx; reload: () => void; start: () => void; stop: () => Promise<void>;
  tasks: TaskBoard; taskDel: TaskRemoval; git: GitView; memory: ProjectMemory; confOf: (project: string) => ProjectConf;
  /** Les workflows qu'un projet peut lancer (les siens et les communs); ownPipelinesOf: les siens seulement (dans son dossier). */
  pipelinesOf: (project: string) => string[]; ownPipelinesOf: (project: string) => string[];
  /** Agent observateur de la relecture humaine (erreurs, requêtes en échec, actions, captures → tâches). */
  observer: Observer;
  /** Mode debug: l'application complète, un navigateur partagé et un assistant de test (src/debug.ts). */
  debug: DebugService;
  /** Images envoyées par l'humain (POST /api/uploads), jointes aux commentaires, relectures, messages et tâches. */
  uploads: Uploads;
  publish: (paths: string[], message: string) => Promise<{ commit: string | null; pushed: boolean; error?: string }>; forgetConf: (project?: string) => void;
}

export function createHub(cfg: HubConfig, opts: { transport?: Transport; logger?: (m: string) => void; admin?: Admin; hostKeys?: HostKeys } = {}): Hub {
  mkdirSync(cfg.data, { recursive: true });
  const db = new Db(join(cfg.data, 'hub.sqlite'));
  let nodes = loadNodes(cfg.brains);
  const log = opts.logger ?? (() => {});
  const lastNodeState = new Map<string, string>();
  const logs = new LogStore(db);
  const rawTransport = opts.transport ?? (cfg.transport === 'local'
    ? new LocalTransport()
    : new SshTransport({ controlDir: cfg.sshControlDir ?? join(cfg.data, 'ssh'), defaultKey: cfg.sshKey, knownHosts: join(cfg.data, 'known_hosts') }));
  const transport = new LoggingTransport(rawTransport, logs);
  if (!opts.transport && cfg.transport === 'ssh') mkdirSync(cfg.sshControlDir ?? join(cfg.data, 'ssh'), { recursive: true, mode: 0o700 });
  // une VM Docker n'a ni agent ni MCP: elle reste hors de la synchronisation MCP
  const mcp = new McpSync({ db, brains: cfg.brains, nodes: () => nodes.filter(n => !dockerOnly(n)), transport, log });
  mcp.reload();
  const ctx = (): ValidationCtx => ({ nodes, roles: listRoles(cfg.brains), scripts: new Set(cfg.scripts), mcp: new Set(Object.keys(mcp.cur.servers)) });
  // Réglages de chaque projet (Brains: projects/<projet>/team.yml), relus au plus toutes les 2 s.
  const confCache = new Map<string, { at: number; conf: ProjectConf }>();
  const confOf = (project: string): ProjectConf => {
    const hit = confCache.get(project); if (hit && Date.now() - hit.at < 2000) return hit.conf;
    const conf = readProjectConf(cfg.brains, project, nodes, listRoles(cfg.brains)); confCache.set(project, { at: Date.now(), conf }); return conf;
  };
  const confIf = (project: string | null | undefined) => project && PROJECT_RE.test(project) ? confOf(project) : null;
  // branche par défaut de chaque dépôt, dite par les machines (health: « bases »). node: celle-là d'abord (son clone).
  const reportedBase = (repo: string, node?: string): string | null => {
    const rows = db.all<{ id: string; last_health: string | null }>('SELECT id, last_health FROM nodes');
    for (const r of [...rows.filter(x => x.id === node), ...rows.filter(x => x.id !== node)]) {
      try { const b = JSON.parse(r.last_health ?? '{}')?.bases?.[repo]; if (typeof b === 'string' && okBase(b)) return b; } catch { /* santé illisible */ }
    }
    return null;
  };
  // la branche de base d'un dépôt du projet: celle des réglages (le sien ou un dépôt lié), sinon sa branche par défaut
  const baseFor = (project: string, repo: string, node?: string): string | null => baseOfRepo(confIf(project), repo) || reportedBase(repo, node);
  // Un run d'agent reçoit les serveurs MCP « default » déjà appliqués sur sa machine, sauf si l'étape a dit autre chose (mcp: none | liste),
  // plus les outils et MCP que les réglages du projet donnent à son équipe (ex: Xcode pour les devs iOS) — seulement là où ils sont installés.
  // mode auto: le réglage du projet (oui sans réglages), sur une machine qui sait faire (scripts et Claude Code récents, dit
  // par sa santé). Une proposition de workflow lit le web, l'analyse de l'observateur lit des données d'une page: jamais.
  const canAuto = (id: string): boolean => {
    try { return JSON.parse(db.get<{ last_health: string | null }>('SELECT last_health FROM nodes WHERE id=?', id)?.last_health ?? '{}')?.auto_mode === true; } catch { return false; }
  };
  const taskHook = (node: NodeConf, t0: TaskSpec, run?: { purpose: string | null }): TaskSpec => {
    const t = toolsHook(node, t0, run);
    if ((t.kind ?? 'agent') !== 'agent' || t.permission === 'list') return t;
    if (run?.purpose !== 'proposal' && confIf(t.repo)?.permissions !== 'list' && canAuto(node.id)) return autoTask(t);
    if (!t.permission) return t;
    const { permission: _p, denyTools: _d, hubFilesOnly: _h, auto_mode: _a, ...plain } = t; return plain;      // reprise d'une session auto, réglage changé depuis
  };
  const toolsHook = (node: NodeConf, t0: TaskSpec, run?: { purpose: string | null }): TaskSpec => {
    // dépôts liés du projet (front, back…): la machine les met à côté du worktree, sur la même branche (tout type de run:
    // la fusion d'une équipe et la relecture les voient aussi). Une reprise (wt_of) garde ceux de son worktree.
    const links = confIf(t0.repo)?.links.map(l => l.name).filter(n => n !== t0.repo) ?? [];
    const t1 = links.length && !t0.links ? { ...t0, links } : t0;
    // la branche de base de chaque dépôt (le sien et ses dépôts liés): réglages du projet, sinon la branche par défaut que
    // cette machine a dite; celle d'une tâche (t0.bases) passe devant. Inconnue: la machine prend origin/HEAD.
    const bases: Record<string, string> = {};
    for (const r of [t1.repo, ...(t1.links ?? [])]) { const b = PROJECT_RE.test(t1.repo) ? baseFor(t1.repo, r, node.id) : null; if (b) bases[r] = b; }
    Object.assign(bases, t0.bases ?? {});
    const t = Object.keys(bases).length ? { ...t1, bases } : t1;
    if (t.kind && t.kind !== 'agent') return t;
    // les outils et MCP d'équipe (Réglages du projet): jamais pour une proposition de workflow (elle lit le web);
    // une étape qui a choisi ses MCP (mcp: none ou une liste) garde son choix
    const extra = run?.purpose === 'proposal' || run?.purpose === 'debug' ? { tools: [], mcp: [] } : extrasFor(t.role, confIf(t.repo));
    const teamMcp = t.mcp !== undefined ? [] : mcp.availableFor(node.id, extra.mcp);
    const names = [...new Set([...(t.mcp ?? mcp.defaultsFor(node.id)), ...teamMcp])];
    if (!names.length && !extra.tools.length) return t;
    const tools = new Set(t.allowedTools ?? []); for (const n of names) tools.add(`mcp__${n}__*`); for (const x of extra.tools) tools.add(x);
    return { ...t, ...(names.length ? { mcp: names } : {}), allowedTools: [...tools] };
  };
  // reprise des sessions (Réglages du projet: sessions.reuse): oui sans réglages; les sessions sont choisies par projet
  const reuse = (repo: string) => confIf(repo)?.sessions?.reuse !== false;
  // images envoyées par l'humain (commentaires, relectures, réponses aux agents, pièces jointes des tâches): <data>/uploads
  const uploads = new Uploads({ db, dir: join(cfg.data, 'uploads'), log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'uploads', text }); } });
  let sweepTimer: ReturnType<typeof setInterval> | undefined; let syncTimer: ReturnType<typeof setInterval> | undefined; let brainsTimer: ReturnType<typeof setInterval> | undefined;
  const runs = new RunManager({ db, transport, nodes: () => nodes, pollMs: cfg.pollMs, healthMs: cfg.healthMs, log, taskHook, reuse, uploads });
  let memory: ProjectMemory | null = null;
  const engine = new PipelineEngine({ db, runs, nodes: () => nodes, ctx, log, hooks: {
    servers: (repo, step) => serversFor(step, confIf(repo)),
    // une équipe de devs prend dev.workers, une équipe de testeurs test.testers (0 = aucun: l'étape attend, avec un message)
    teamSize: (repo, step) => { const c = confIf(repo); if (!c?.exists || step.type !== 'team') return null; const t = teamOfStep(step, c); return t === 'dev' ? c.dev.workers : t === 'test' ? c.test.testers : null; },
    context: repo => memory && PROJECT_RE.test(repo) ? memory.forPrompt(repo) : '',
    // connaissance du projet: la version actuelle (pour l'étape qui la réécrit), et son enregistrement à une relecture validée
    knowledge: repo => memory && PROJECT_RE.test(repo) ? memory.knowledge(repo) : '',
    saveKnowledge: async (repo, text, why) => {
      if (!memory || !PROJECT_RE.test(repo)) throw new Error(`projet invalide (${repo})`);
      const r = await memory.setKnowledge(repo, text, why); bus.emit('push', { type: 'project', data: repo }); return r;
    },
    // relecture: l'application de la branche sur le serveur « Test et hébergement » du projet (réglages du projet)
    previewTarget: repo => { const c = confIf(repo); return c ? reviewTarget(c, nodes, id => docker.vmOf(id)?.id, id => docker.without(id)) : 'no-host'; },
    dockerVmOf: id => docker.vmOf(id)?.id,
    baseOf: (project, repo) => PROJECT_RE.test(project) ? baseFor(project, repo) : null,
    // l'application laissée en marche par le test (previews créé plus bas, appelé seulement après)
    reusePreview: (gateId, prepared): Promise<boolean> | null => previews.reuse(gateId, prepared),
    trackPreview: (runId: string) => previews.track(runId),
    // livraison (ship): la pull request dans le dépôt et dans chacun de ses dépôts liés (front, back…). Sur GitHub, le titre de
    // la carte (sinon la 1re ligne de la tâche) et une phrase: jamais la description de la tâche
    baseShas: async (project, base) => {
      const out: Record<string, string> = {};
      for (const repo of PROJECT_RE.test(project) ? [project, ...(confIf(project)?.links.map(l => l.name) ?? [])] : []) {
        const g = await git.graph(repo, true); const b = (repo === project && base) || baseFor(project, repo) || g.base.replace(/^origin\//, '');
        const x = g.branches.find(y => y.name === b); const sha = x?.remoteSha ?? x?.sha; if (!sha) return null; out[repo] = sha;
      }
      return Object.keys(out).length ? out : null;
    },
    openPrs: async ({ prId, project, branch, base, title, pipeline }) => {
      const card = tasks.cardOf(prId); const head = card ? `${card.key} ${card.title}` : title;
      const body = `${card ? `Tâche ${card.key} : ${card.title}\n\n` : ''}Ouverte par SyS Hub après la relecture validée (workflow « ${pipeline} »).`;
      const res = await git.prEach(project, confIf(project)?.links.map(l => l.name) ?? [], branch, redact(head), redact(body), base);
      if (card) tasks.notePrs(card.id, res, 'workflow');
      return res;
    },
  } });
  // l'observateur se branche sur le relais de l'aperçu: chaque page de l'application testée passe par lui (tasks: créé plus bas)
  const observer = new Observer({ db, data: cfg.data, runs, nodes: () => nodes, confOf, tasks: () => tasks, exposed: () => relays.exposed,
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'review', text }); } });
  // un seul jeu de ports pour les trois relais (une plage publiée en conteneur, sinon 127.0.0.1)
  const relays = new Relays({ range: cfg.relayPorts ?? null, host: cfg.host });
  const previews = new PreviewService({ db, runs, relays, openBrowser: !!cfg.openBrowser, log: text => logs.add({ source: 'hub', node: null, level: 'info', kind: 'review', text }), observer,
    // application dans un conteneur de la VM Docker: relayée par la VM (docker créé plus bas, appelé seulement après)
    dockerHttp: (host, ctr, port, req) => docker.http(host, ctr, port, req), plan: id => engine.previewPlan(id),
    // VM réglée « publier les applications des relectures sur son adresse » (infra/nodes.yml: publish_previews)
    dockerPublish: (host, ctr, port) => docker.publish(host, ctr, port),
    publishAddr: (host) => { const n = nodes.find(x => x.id === host); return n?.publish_previews ? publicAddr(n) : null; },
    vmAddrs: () => nodes.filter(n => n.caps.includes('docker')).flatMap(n => { const a = publicAddr(n); return a ? [{ id: n.id, addr: a }] : []; }) });
  const bus = new EventEmitter();
  logs.on('log', e => bus.emit('push', { type: 'log', data: e }));
  runs.on('run:stderr', (d: { runId: string; nodeId: string | null; lines: string[] }) => {
    for (const l of d.lines) logs.add({ source: 'machine', node: d.nodeId, run: d.runId, level: 'warn', kind: 'stderr', text: l });
  });
  runs.on('run:state', (r: RunRow) => {
    if (r.state === 'pending') return;
    const lvl = r.state === 'failed' || r.state === 'lost' ? 'error' : r.state === 'waiting_human' ? 'warn' : 'info';
    const what = [r.role, r.repo && `${r.repo}${r.branch ? '@' + r.branch : ''}`].filter(Boolean).join(' · ');
    logs.add({ source: 'hub', node: r.node_id, run: r.id, level: lvl, kind: 'run', text: `run ${r.id} → ${r.state}${what ? ' (' + what + ')' : ''}${r.note ? ': ' + r.note : ''}` });
  });
  mcp.on('state', (id: string, st: { hash: string | null; servers: Record<string, string>; env_missing: string[]; error?: string }) => {
    const bad = Object.entries(st.servers).filter(([, v]) => v !== 'ok');
    const text = st.error ? `MCP: échec d'application sur ${id}: ${st.error}`
      : `MCP appliqué sur ${id}: ${Object.keys(st.servers).length - bad.length} serveur(s) ok${bad.length ? `, ${bad.map(([k, v]) => `${k} ${v}`).join('; ')}` : ''}${st.env_missing.length ? ` — variables manquantes dans mcp.env: ${st.env_missing.join(', ')}` : ''}`;
    logs.add({ source: 'hub', node: id, level: st.error ? 'error' : bad.length || st.env_missing.length ? 'warn' : 'info', kind: 'mcp', text });
    bus.emit('push', { type: 'mcp', data: id });
  });
  runs.on('node:state', (id: string) => {
    const n = db.get<{ state: string | null; last_health: string | null }>('SELECT state, last_health FROM nodes WHERE id=?', id);
    if (n?.state === 'ok' || n?.state === 'degraded') {
      let rep: string | undefined; try { rep = JSON.parse(n.last_health ?? '{}').mcp_hash; } catch { /* santé illisible */ }
      void mcp.maybeSync(id, rep).catch(() => {});
    }
  });
  runs.on('node:state', (id: string) => {
    const n = db.get<{ state: string | null }>('SELECT state FROM nodes WHERE id=?', id);
    if (n?.state && n.state !== lastNodeState.get(id)) {
      logs.add({ source: 'hub', node: id, level: n.state === 'ok' ? 'info' : 'warn', kind: 'node', text: `machine ${id}: ${n.state}` });
      lastNodeState.set(id, n.state);
    }
  });
  const fwd = (src: EventEmitter, ev: string, as = ev) => src.on(ev, (d: unknown) => bus.emit('push', { type: as, data: d }));
  fwd(runs, 'run:event'); fwd(runs, 'node:state'); fwd(runs, 'ratelimit');
  runs.on('run:state', (r: RunRow) => bus.emit('push', { type: 'run:state', data: summary(r) }));
  runs.on('run:resolved', () => bus.emit('push', { type: 'inbox', data: null }));
  for (const ev of ['team:round', 'team:task', 'team:merged']) engine.on(ev, () => bus.emit('push', { type: 'team', data: null }));
  fwd(engine, 'pipeline:state'); fwd(engine, 'edge:fired'); fwd(engine, 'gate:opened'); fwd(previews, 'change', 'preview');
  fwd(observer, 'change', 'observer');
  for (const ev of ['run:finished', 'run:interrupted', 'run:resolved']) runs.on(ev, () => bus.emit('push', { type: 'inbox', data: null }));
  engine.on('gate:opened', () => bus.emit('push', { type: 'inbox', data: null }));
  engine.on('gate:decided', () => bus.emit('push', { type: 'inbox', data: null }));
  runs.on('run:finished', (r: RunRow) => { try { writeJournal(cfg.brains, r); } catch (e) { log(`journal: ${(e as Error).message}`); } });
  const reload = () => { confCache.clear(); nodes = loadNodes(cfg.brains); for (const n of nodes) db.run('INSERT OR IGNORE INTO nodes(id) VALUES(?)', n.id); indexBrains(db, cfg.brains); mcp.reload(); };
  const localMode = cfg.transport === 'local';
  /** Dernière santé connue d'une machine (JSON de health.sh), null si aucune. */
  const lastHealth = (id: string): Record<string, unknown> | null => { const x = db.get<{ last_health: string | null }>('SELECT last_health FROM nodes WHERE id=?', id)?.last_health; try { return x ? JSON.parse(x) : null; } catch { return null; } };
  // les scripts des machines suivent la version du hub, avec sa clé: plus de mot de passe après une mise à jour
  const scripts: MachineScripts = new MachineScripts({
    transport, node: id => nodes.find(n => n.id === id), refresh: id => runs.health(id),
    health: lastHealth,
    busy: id => setup.isRunning(id) || !!db.get(`SELECT 1 FROM runs WHERE node_id=? AND state='starting' LIMIT 1`, id),
    log: (node, level, text) => { logs.add({ source: 'hub', node, level, kind: 'setup', text }); },
    onChange: id => bus.emit('push', { type: 'node:state', data: id }),
  });
  // PHP et Composer là où un projet PHP est cloné, avec la même clé
  const php: MachinePhp = new MachinePhp({
    transport, node: id => nodes.find(n => n.id === id), refresh: id => runs.health(id), health: lastHealth,
    busy: id => setup.isRunning(id) || scripts.view(id).state === 'updating',
    log: (node, level, text) => { logs.add({ source: 'hub', node, level, kind: 'setup', text }); },
    onChange: id => bus.emit('push', { type: 'node:state', data: id }),
  });
  // les Brains suivent GitHub: le hub reprend ce qui y arrive, puis chaque machine d'agents
  const brainsSync: BrainsSync = new BrainsSync({
    brains: cfg.brains, node: id => nodes.find(n => n.id === id), reload,
    health: lastHealth,
    sync: async id => { await runs.sync(id); await runs.health(id).catch(() => { /* le prochain contrôle le dira */ }); },
    busy: id => setup.isRunning(id) || !!db.get(`SELECT 1 FROM runs WHERE node_id=? AND state='starting' LIMIT 1`, id),
    log: (node, level, text) => { logs.add({ source: 'hub', node, level, kind: 'brains', text }); },
  });
  runs.on('node:health', (id: string) => { scripts.onHealth(id); void brainsSync.onHealth(id); php.onHealth(id); });
  const setup: SetupEngine = new SetupEngine({
    db, brains: cfg.brains, data: cfg.data, localMode, nodes: () => nodes, reload,
    clone: (id, name, slug) => runs.clone(id, name, slug), health: (id, deep) => runs.health(id, deep), sync: id => runs.sync(id), setPaused: (id, p) => runs.setPaused(id, p),
    mcpPush: id => mcp.push(id), mcpConfigured: () => mcp.cur.exists && mcp.valid,
    own: scripts,
    dockerStatus: async id => { const n = nodes.find(x => x.id === id); if (!n) throw new Error('machine inconnue'); const r = await transport.exec(n, 'docker-status'); if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'docker-status'); return JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); },
    admin: opts.admin ?? (localMode ? new LocalAdmin() : new SshAdmin(join(cfg.data, 'known_hosts'))), hostKeys: opts.hostKeys ?? new SshKeyscan(),
    log: (node, level, text) => { logs.add({ source: 'hub', node, level, kind: 'setup', text }); },
    brainsRepo: cfg.brainsRepo, owners: cfg.owners,
  });
  setup.on('change', (id: string) => bus.emit('push', { type: 'setup', data: id }));
  /** « laravel » ou « php » si un clone de ce dépôt en est un, d'après la santé des machines; vide sinon. */
  const stackOf = (repo: string): string => { for (const n of nodes) { const s = (lastHealth(n.id)?.stacks as Record<string, unknown> | undefined)?.[repo]; if (s === 'laravel' || s === 'php') return s; } return ''; };
  const proposals = new ProposalService({
    stackOf, db, brains: cfg.brains, runs, nodes: () => nodes, ctx, mcpNames: () => Object.keys(mcp.cur.servers),
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'proposal', text }); },
  });
  proposals.on('change', (id: string) => { bus.emit('push', { type: 'proposal', data: id }); bus.emit('push', { type: 'inbox', data: null }); });
  runs.on('run:finished', (r: RunRow) => { proposals.onRunFinished(r).catch(e => log(`proposition: ${(e as Error).message}`)); });
  const vscode = new VsCodes({ transport, relays, node: id => nodes.find(n => n.id === id), nodeIds: () => nodes.map(n => n.id), basePort: cfg.port || undefined,
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'vscode', text }); },
    // « lance le workflow… » écrit dans le chat Claude de VS Code: la demande déposée sur la machine démarre le workflow ici
    onRequest: async (node, r) => {
      const yaml = readPipeline(cfg.brains, r.pipeline);
      const skip = r.skip ?? vscode.skipOf(r.pipeline);
      // un workflow commun travaille sur le projet choisi dans l'onglet VS Code (envoyé avec la demande)
      if (isCommonPipe(r.pipeline) && !r.repo) throw new Error('workflow commun : choisis le projet en haut de l\'onglet VS Code du hub');
      const prId = await engine.start(yaml, r.task, { skip, ...(r.repo ? { repo: r.repo } : {}) });
      logs.add({ source: 'hub', node, level: 'info', kind: 'vscode', text: `workflow ${r.pipeline} lancé depuis le chat Claude de VS Code (${node})${skip.length ? `, sans ${skip.join(', ')}` : ''}` });
      bus.emit('push', { type: 'vscode:launch', data: { node, prId, pipeline: r.pipeline } });
    } });
  const obsidian = new Obsidian({ brains: cfg.brains, data: cfg.data, hubPort: cfg.port, log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'obsidian', text }); }, onChange: () => bus.emit('push', { type: 'obsidian' }) });
  const plane = new Plane({ data: cfg.data, db, log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'plane', text }); } });
  plane.attach(engine);
  // Publications des Brains faites par le hub lui-même (contexte, notes, réglages): une à la fois, jamais d'erreur bloquante.
  let pubQ: Promise<unknown> = Promise.resolve();
  const publish = (paths: string[], message: string): Promise<{ commit: string | null; pushed: boolean; error?: string }> => {
    const job = pubQ.catch(() => {}).then(async () => {
      if (!existsSync(join(cfg.brains, '.git'))) return { commit: null, pushed: false, error: 'Brains n\'est pas un dépôt Git : enregistré sur le hub seulement' };
      try { return await publishBrains(cfg.brains, paths, message); } catch (e) { return { commit: null, pushed: false, error: (e as Error).message }; }
    });
    pubQ = job; return job;
  };
  const tasks = new TaskBoard({ db, engine, runs, confOf, uploads,
    start: async (pipeline, task, repo, branch, images, base, skip, fast, tuning) => {
      const yaml = readPipeline(cfg.brains, pipeline);
      // les étapes à sauter de la tâche: seulement celles de ce workflow (choisies pour un autre, elles ne bloquent pas le lancement)
      const ids = new Set((parsePipelineText(yaml).pipeline?.steps ?? []).filter(s => s.type !== 'input').map(s => s.id));
      const sk = (skip ?? []).filter(x => ids.has(x));
      return engine.start(yaml, task, { repo, ...(branch ? { branch } : {}), ...(images?.length ? { images } : {}), ...(base ? { base } : {}), ...(sk.length ? { skip: sk } : {}), ...(fast ? { fast } : {}), ...tuning });
    },
    pipelineId: (project, name) => pipelineIdFor(cfg.brains, project, name),
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'tasks', text }); }, files: join(cfg.data, 'task-files') });
  tasks.attach();
  tasks.on('change', (d: { project: string; id: string }) => bus.emit('push', { type: 'tasks', data: d }));
  const pipelinesOf = (p: string) => pipelinesFor(cfg.brains, p).map(x => x.id);
  const ownPipelinesOf = (p: string) => listPipelines(cfg.brains).filter(x => !x.common && x.project === p).map(x => x.id);
  memory = new ProjectMemory({ brains: cfg.brains, tasks, confOf, pipelines: pipelinesOf, publish,
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'brains', text }); } });
  engine.on('pipeline:state', (e: { prId: string; state: string }) => {
    if (e.state !== 'done' && e.state !== 'cancelled') return;
    const repo = db.get<{ repo: string }>('SELECT repo FROM pipeline_runs WHERE id=?', e.prId)?.repo;
    if (repo && PROJECT_RE.test(repo)) void memory!.save(repo, e.state === 'done' ? 'workflow terminé' : 'workflow annulé').catch(err => log(`contexte ${repo}: ${(err as Error).message}`));
  });
  const git = new GitView({ transport, nodes: () => nodes, db, devServers: p => confOf(p).dev.servers, baseOf: (p, r) => baseOfRepo(confIf(p), r),
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'git', text }); } });
  const taskDel = new TaskRemoval({ db, tasks, engine, runs, git, confOf, projects: () => { try { return readdirSync(join(cfg.brains, 'projects')).filter(d => PROJECT_RE.test(d)); } catch { return []; } }, log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'tasks', text }); } });
  const docker = new DockerHosts({ db, transport, nodes: () => nodes, data: cfg.data,
    log: (text, level) => { logs.add({ source: 'hub', node: null, level: level ?? 'info', kind: 'docker', text }); }, onChange: () => bus.emit('push', { type: 'docker', data: null }),
    installClient: id => setup.dockerClient(id), refresh: id => runs.health(id), onLive: (host, data) => bus.emit('push', { type: 'docker-live', data: { host, ...data } }) });
  runs.on('node:health', (id: string) => docker.onHealth(id, lastHealth(id)));
  setup.grantDocker = id => docker.grant(id);     // option « accès à la VM Docker » de l'installation d'une machine
  const browsers = new Browsers({ db, transport, relays, nodes: () => nodes, vmOf: id => docker.vmOf(id), log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'docker', text }); } });
  runs.on('run:finished', (r: RunRow) => browsers.release(r.id));    // navigateur de test arrêté quand plus rien ne s'en sert
  const debug = new DebugService({ db, data: cfg.data, brains: cfg.brains, runs, transport, browsers, nodes: () => nodes, confOf, tasks: () => tasks, baseOf: p => baseFor(p, p), stackOf, vmOf: id => docker.vmOf(id)?.id,
    vmAddr: host => { const n = nodes.find(x => x.id === host); return n ? publicAddr(n) : null; }, dockerHttp: (host, ctr, port, req) => docker.http(host, ctr, port, req),
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'debug', text }); } });
  fwd(debug, 'change', 'debug');
  runs.prepare = (r, n, t) => debug.owns(r) ? debug.prepare(r, n, t) : browsers.prepare(r, n, t);
  const ghHub = new GitHubAccount({ data: cfg.data, log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'github', text }); bus.emit('push', { type: 'github', data: 'hub' }); } });
  const github = new GitHubs({ transport, node: id => nodes.find(n => n.id === id),
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'github', text }); },
    onChange: id => bus.emit('push', { type: 'github', data: id }) });
  const logins = new ClaudeLogins({ transport, node: id => nodes.find(n => n.id === id), refresh: id => runs.health(id),
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'claude-login', text }); },
    // l'installation de la machine attendait cette connexion (étape « login » manuelle): elle reprend toute seule
    onLoggedIn: id => {
      const snap = setup.snapshot(id);
      if (snap && !setup.isRunning(id) && snap.steps.some(s => s.id === 'login' && s.state === 'manual')) setup.run(id, {}).catch(e => log(`installation de ${id} après connexion: ${(e as Error).message}`));
    } });
  return {
    cfg, relays, db, runs, engine, previews, bus, logs, transport, mcp, setup, scripts, php, brainsSync, proposals, logins, vscode, github, ghHub, obsidian, plane, docker, browsers, nodes: () => nodes, ctx,
    tasks, taskDel, git, memory: memory!, confOf, publish, pipelinesOf, ownPipelinesOf, forgetConf: (p?: string) => { if (p) confCache.delete(p); else confCache.clear(); },
    observer, debug, reload, uploads,
    start: () => { indexBrains(db, cfg.brains); mcp.reload(); runs.start(); engine.recover(); previews.recover(); debug.recover(); mcp.watch(); docker.start(); if (mcp.cur.exists && mcp.valid) void mcp.pushAll();
      // ménage des images que plus rien ne cite (24 h après leur envoi): au démarrage puis toutes les heures
      const sweep = () => { try { uploads.sweep(); } catch (e) { log(`images : ${(e as Error).message}`); } try { browsers.sweepIdle(); } catch (e) { log(`navigateurs de test : ${(e as Error).message}`); } };
      // pull requests ouvertes: gardées à jour quand leur base avance
      clearInterval(syncTimer); syncTimer = setInterval(() => { void engine.syncDelivered().catch(e => log(`synchronisation : ${(e as Error).message}`)); }, 600_000); syncTimer.unref();
      void brainsSync.pull(); clearInterval(brainsTimer); brainsTimer = setInterval(() => { void brainsSync.pull(); }, 120_000); brainsTimer.unref();
      sweep(); clearInterval(sweepTimer); sweepTimer = setInterval(sweep, 3600_000); sweepTimer.unref();
      // VS Code déjà lancé sur une machine (hub redémarré): on relève tout de suite les demandes de son chat Claude
      if (cfg.transport === 'ssh') setTimeout(() => { for (const n of nodes) void vscode.status(n.id).catch(() => {}); }, 1500).unref(); },
    stop: async () => { clearInterval(sweepTimer); clearInterval(syncTimer); clearInterval(brainsTimer); await brainsSync.stop(); docker.stop(); browsers.stopAll(); logins.stop(); github.stop(); obsidian.stopAll(); vscode.stopAll(); mcp.stop(); previews.stop(); debug.stop(); observer.stop(); await runs.stop(); await engine.idle(); db.close(); },
  };
}

export function summary(r: RunRow) {
  return {
    id: r.id, pipelineRunId: r.pipeline_run_id, stepId: r.step_id, nodeId: r.node_id, repo: r.repo, branch: r.branch,
    role: r.role, state: r.state, waitingFor: r.waiting_for, sessionId: r.session_id, exitCode: r.exit_code,
    parentRunId: r.parent_run_id, wtOwner: r.wt_owner ?? undefined, resolvedBy: r.resolved_by, cost: r.cost_usd, note: r.note,
    createdAt: r.created_at, finishedAt: r.finished_at, chat: r.purpose === 'chat' || undefined, preview: r.purpose === 'preview' || r.purpose === 'debug-app' || undefined, merge: ['merge', 'sync', 'sync-pr'].includes(r.purpose ?? '') || undefined,
    browser: /"browser":true/.test(r.task) || undefined,
    previewHost: r.purpose === 'preview' || r.purpose === 'debug-app' ? dockerHostOf(r.task) : undefined,   // l'application de test tourne sur cette VM Docker
    // reprise de session: le run dont la session est continuée (confirmée par le nœud) et le contexte repris; ctxTokens: contexte
    // du fil principal de ce run (dernier message de l'agent)
    reusedFrom: r.reused_from ?? undefined, reuseCtx: r.reused_from ? r.reuse_ctx ?? undefined : undefined, ctxTokens: r.ctx_tokens ?? undefined,
    model: r.model ?? undefined,   // le modèle exact que la session a eu
  };
}
function dockerHostOf(task: string) { try { const h = (JSON.parse(task) as { docker_host?: unknown }).docker_host; return typeof h === 'string' && h ? h : undefined; } catch { return undefined; } }
