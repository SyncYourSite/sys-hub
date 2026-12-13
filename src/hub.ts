import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { Db } from './db.ts';
import { RunManager } from './runs.ts';
import { PipelineEngine, type ValidationCtx } from './pipeline.ts';
import { PreviewService } from './preview.ts';
import { LocalTransport, SshTransport, type Transport } from './transport.ts';
import { ClaudeLogins } from './claudelogin.ts';
import { LogStore, LoggingTransport } from './logs.ts';
import { McpSync } from './mcp.ts';
import { ProposalService } from './proposals.ts';
import { SetupEngine, SshAdmin, LocalAdmin, SshKeyscan, type Admin, type HostKeys } from './setup.ts';
import { indexBrains, listRoles, loadNodes, readPipeline, writeJournal } from './brains.ts';
import { GitHubs } from './github.ts';
import { Plane } from './plane.ts';
import { DockerHosts } from './docker.ts';
import { Browsers } from './browser.ts';
import type { NodeConf, RunRow, TaskSpec } from './types.ts';
import { VsCodes } from './vscode.ts';
import { Obsidian } from './obsidian.ts';

export interface HubConfig {
  brains: string; data: string; port: number; host: string;
  transport: 'local' | 'ssh'; pollMs: number; healthMs: number; scripts: string[];
  sshControlDir?: string; sshKey?: string; token?: string;
  /** URL Git des Brains (clonés sur chaque machine par ses propres accès Git) et propriétaires GitHub autorisés pour `clone`. */
  brainsRepo?: string; owners?: string[];
  /** Relecture humaine: ouvrir le navigateur de cette machine sur l'application de test dès qu'elle est prête. */
  openBrowser?: boolean;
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
  };
}

export interface Hub {
  cfg: HubConfig; db: Db; runs: RunManager; engine: PipelineEngine; previews: PreviewService; bus: EventEmitter; logs: LogStore; transport: Transport; mcp: McpSync; setup: SetupEngine; proposals: ProposalService; logins: ClaudeLogins; vscode: VsCodes; github: GitHubs; obsidian: Obsidian; plane: Plane; docker: DockerHosts; browsers: Browsers;
  nodes: () => NodeConf[]; ctx: () => ValidationCtx; reload: () => void; start: () => void; stop: () => Promise<void>;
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
  const mcp = new McpSync({ db, brains: cfg.brains, nodes: () => nodes, transport, log });
  mcp.reload();
  const ctx = (): ValidationCtx => ({ nodes, roles: listRoles(cfg.brains), scripts: new Set(cfg.scripts), mcp: new Set(Object.keys(mcp.cur.servers)) });
  // Un run d'agent reçoit les serveurs MCP « default » déjà appliqués sur sa machine, sauf si l'étape a dit autre chose (mcp: none | liste).
  const taskHook = (node: NodeConf, t: TaskSpec): TaskSpec => {
    if (t.kind && t.kind !== 'agent') return t;
    const names = t.mcp ?? mcp.defaultsFor(node.id);
    if (!names.length) return t;
    const tools = new Set(t.allowedTools ?? []); for (const n of names) tools.add(`mcp__${n}__*`);
    return { ...t, mcp: names, allowedTools: [...tools] };
  };
  const runs = new RunManager({ db, transport, nodes: () => nodes, pollMs: cfg.pollMs, healthMs: cfg.healthMs, log, taskHook });
  const engine = new PipelineEngine({ db, runs, nodes: () => nodes, ctx, log });
  const previews = new PreviewService({ db, runs, openBrowser: !!cfg.openBrowser, log: text => logs.add({ source: 'hub', node: null, level: 'info', kind: 'review', text }) });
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
  for (const ev of ['run:finished', 'run:interrupted', 'run:resolved']) runs.on(ev, () => bus.emit('push', { type: 'inbox', data: null }));
  engine.on('gate:opened', () => bus.emit('push', { type: 'inbox', data: null }));
  runs.on('run:finished', (r: RunRow) => { try { writeJournal(cfg.brains, r); } catch (e) { log(`journal: ${(e as Error).message}`); } });
  const reload = () => { nodes = loadNodes(cfg.brains); for (const n of nodes) db.run('INSERT OR IGNORE INTO nodes(id) VALUES(?)', n.id); indexBrains(db, cfg.brains); mcp.reload(); };
  const localMode = cfg.transport === 'local';
  const setup = new SetupEngine({
    db, brains: cfg.brains, data: cfg.data, localMode, nodes: () => nodes, reload,
    clone: (id, name, slug) => runs.clone(id, name, slug), health: (id, deep) => runs.health(id, deep), sync: id => runs.sync(id), setPaused: (id, p) => runs.setPaused(id, p),
    mcpPush: id => mcp.push(id), mcpConfigured: () => mcp.cur.exists && mcp.valid,
    dockerStatus: async id => { const n = nodes.find(x => x.id === id); if (!n) throw new Error('machine inconnue'); const r = await transport.exec(n, 'docker-status'); if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'docker-status'); return JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); },
    admin: opts.admin ?? (localMode ? new LocalAdmin() : new SshAdmin(join(cfg.data, 'known_hosts'))), hostKeys: opts.hostKeys ?? new SshKeyscan(),
    log: (node, level, text) => { logs.add({ source: 'hub', node, level, kind: 'setup', text }); },
    brainsRepo: cfg.brainsRepo, owners: cfg.owners,
  });
  setup.on('change', (id: string) => bus.emit('push', { type: 'setup', data: id }));
  const proposals = new ProposalService({
    db, brains: cfg.brains, runs, nodes: () => nodes, ctx, mcpNames: () => Object.keys(mcp.cur.servers),
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'proposal', text }); },
  });
  proposals.on('change', (id: string) => { bus.emit('push', { type: 'proposal', data: id }); bus.emit('push', { type: 'inbox', data: null }); });
  runs.on('run:finished', (r: RunRow) => { proposals.onRunFinished(r).catch(e => log(`proposition: ${(e as Error).message}`)); });
  const vscode = new VsCodes({ transport, node: id => nodes.find(n => n.id === id), nodeIds: () => nodes.map(n => n.id), basePort: cfg.port || undefined,
    log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'vscode', text }); },
    // « lance le workflow… » écrit dans le chat Claude de VS Code: la demande déposée sur la machine démarre le workflow ici
    onRequest: async (node, r) => {
      const yaml = readPipeline(cfg.brains, r.pipeline);
      const skip = r.skip ?? vscode.skipOf(r.pipeline);
      const prId = await engine.start(yaml, r.task, { skip });
      logs.add({ source: 'hub', node, level: 'info', kind: 'vscode', text: `workflow ${r.pipeline} lancé depuis le chat Claude de VS Code (${node})${skip.length ? `, sans ${skip.join(', ')}` : ''}` });
      bus.emit('push', { type: 'vscode:launch', data: { node, prId, pipeline: r.pipeline } });
    } });
  const obsidian = new Obsidian({ brains: cfg.brains, data: cfg.data, hubPort: cfg.port, log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'obsidian', text }); }, onChange: () => bus.emit('push', { type: 'obsidian' }) });
  const plane = new Plane({ data: cfg.data, db, log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'plane', text }); } });
  plane.attach(engine);
  const docker = new DockerHosts({ db, transport, nodes: () => nodes, data: cfg.data,
    log: (text, level) => { logs.add({ source: 'hub', node: null, level: level ?? 'info', kind: 'docker', text }); }, onChange: () => bus.emit('push', { type: 'docker', data: null }) });
  const browsers = new Browsers({ db, transport, nodes: () => nodes, log: text => { logs.add({ source: 'hub', node: null, level: 'info', kind: 'docker', text }); } });
  runs.prepare = (r, n, t) => browsers.prepare(r, n, t);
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
    cfg, db, runs, engine, previews, bus, logs, transport, mcp, setup, proposals, logins, vscode, github, obsidian, plane, docker, browsers, nodes: () => nodes, ctx,
    reload,
    start: () => { indexBrains(db, cfg.brains); mcp.reload(); runs.start(); engine.recover(); previews.recover(); mcp.watch(); docker.start(); if (mcp.cur.exists && mcp.valid) void mcp.pushAll();
      // VS Code déjà lancé sur une machine (hub redémarré): on relève tout de suite les demandes de son chat Claude
      if (cfg.transport === 'ssh') setTimeout(() => { for (const n of nodes) void vscode.status(n.id).catch(() => {}); }, 1500).unref(); },
    stop: async () => { docker.stop(); browsers.stopAll(); logins.stop(); github.stop(); obsidian.stopAll(); vscode.stopAll(); mcp.stop(); previews.stop(); await runs.stop(); await engine.idle(); db.close(); },
  };
}

export function summary(r: RunRow) {
  return {
    id: r.id, pipelineRunId: r.pipeline_run_id, stepId: r.step_id, nodeId: r.node_id, repo: r.repo, branch: r.branch,
    role: r.role, state: r.state, waitingFor: r.waiting_for, sessionId: r.session_id, exitCode: r.exit_code,
    parentRunId: r.parent_run_id, wtOwner: r.wt_owner ?? undefined, resolvedBy: r.resolved_by, cost: r.cost_usd, note: r.note,
    createdAt: r.created_at, finishedAt: r.finished_at, chat: r.purpose === 'chat' || undefined, preview: r.purpose === 'preview' || undefined,
    browser: /"browser":true/.test(r.task) || undefined,
  };
}
