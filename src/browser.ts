// Navigateur de test des agents: un Chromium par session (conteneur « syshub-browser-<clé> » sur la VM Docker), piloté
// par l'agent via Playwright MCP et visible en direct dans le hub.
// - Au démarrage d'une session dont l'étape a « browser: true », le hub demande le conteneur à la VM (docker-browser-start)
//   et passe son nom à la machine de dev (run.sh y branche le serveur MCP « hubbrowser » par docker exec).
// - La page de visionnage du conteneur n'écoute que son 127.0.0.1: le hub ouvre un port local (127.0.0.1 du Mac) et relaie
//   chaque connexion par la commande « docker-browser-pipe » (clé du hub restreinte, aucune redirection de port ssh).
// - Le conteneur porte le propriétaire du workflow: le nettoyeur de la VM le supprime avec le reste quand c'est fini.
import { createServer, type Server, type Socket } from 'node:net';
import type { Db } from './db.ts';
import type { Transport } from './transport.ts';
import type { NodeConf, RunRow, TaskSpec } from './types.ts';
import { StartLater, StartRefused } from './runs.ts';

export interface BrowserRow { key: string; host: string; owner: string; container: string; token: string; created_at: number }
interface Tunnel { server: Server; port: number; socks: Set<Socket>; idle: NodeJS.Timeout | null }
const OWNER = /^[pr]_[a-z0-9]{6,40}$/; const KEY = /^r_[a-z0-9]{6,40}$/;
const IDLE_MS = 15 * 60_000;

export class Browsers {
  private tunnels = new Map<string, Tunnel>();
  private o: { db: Db; transport: Transport; nodes: () => NodeConf[]; log: (m: string) => void; retryMs?: number };
  constructor(o: Browsers['o']) { this.o = o; }

  private hosts() { return this.o.nodes().filter(n => n.caps.includes('docker')); }
  /** Première session de la chaîne de reprises: une relance ou une réponse garde le même navigateur (et ses onglets). */
  rootOf(runId: string): string {
    let id = runId;
    for (let i = 0; i < 100; i++) {
      const r = this.o.db.get<{ parent_run_id: string | null }>('SELECT parent_run_id FROM runs WHERE id=?', id);
      if (!r?.parent_run_id) break; id = r.parent_run_id;
    }
    return id;
  }
  row(runId: string): BrowserRow | undefined { return this.o.db.get<BrowserRow>('SELECT * FROM browsers WHERE key=?', this.rootOf(runId)); }

  /** RunManager.prepare: démarre (ou retrouve) le navigateur de la session avant de l'envoyer à sa machine. */
  prepare(run: RunRow, node: NodeConf, t: TaskSpec): TaskSpec | Promise<TaskSpec> {
    if (!t.browser || (t.kind && t.kind !== 'agent')) return t;          // rien à préparer: réponse immédiate
    return this.start(run, node, t);
  }
  private async start(run: RunRow, _node: NodeConf, t: TaskSpec): Promise<TaskSpec> {
    const host = this.hosts()[0];
    if (!host) throw new StartRefused('navigateur de test: aucune VM Docker (ajoute une machine avec la seule capacité « docker »)');
    const key = this.rootOf(run.id); const owner = t.owner ?? run.pipeline_run_id ?? run.id;
    if (!KEY.test(key) || !OWNER.test(owner)) throw new StartRefused('navigateur de test: identifiants invalides');
    let r;
    try { r = await this.o.transport.exec(host, `docker-browser-start ${owner} ${key}`); }
    catch (e) { throw new StartLater(`navigateur de test: VM Docker ${host.id} injoignable (${(e as Error).message})`, this.o.retryMs ?? 10_000); }
    let j: any = {}; try { j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); } catch { /* illisible */ }
    if (r.code !== 0 || !j) throw new StartRefused(`navigateur de test: ${r.stderr.trim().split('\n').pop() || `erreur ${r.code}`}`);
    if (j.building) throw new StartLater(`navigateur de test: construction de l'image sur ${host.id} (la première fois, quelques minutes)`, this.o.retryMs ?? 5000);
    if (typeof j.container !== 'string' || j.container !== `syshub-browser-${key}` || !/^[a-f0-9]{32,128}$/.test(j.token ?? '')) throw new StartRefused('navigateur de test: réponse illisible de la VM Docker');
    this.o.db.run(`INSERT INTO browsers(key,host,owner,container,token,created_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET host=excluded.host, owner=excluded.owner, container=excluded.container, token=excluded.token`, key, host.id, owner, j.container, j.token, Date.now());
    if (j.created) this.o.log(`navigateur de test démarré sur ${host.id} pour la session ${run.id} (${j.container})`);
    return { ...t, browser_container: j.container };
  }

  /** Adresse de la page de visionnage (port local relayé), pour l'iframe du hub. */
  async open(runId: string): Promise<{ url: string; container: string; host: string }> {
    const b = this.row(runId); if (!b) throw new Error('cette session n\'a pas de navigateur de test');
    const host = this.o.nodes().find(n => n.id === b.host); if (!host) throw new Error(`VM Docker ${b.host} absente de la configuration`);
    const t = await this.tunnel(b.key, host);
    return { url: `http://127.0.0.1:${t.port}/?t=${b.token}`, container: b.container, host: b.host };
  }
  async stopBrowser(runId: string): Promise<void> {
    const b = this.row(runId); if (!b) throw new Error('cette session n\'a pas de navigateur de test');
    const host = this.o.nodes().find(n => n.id === b.host);
    this.close(b.key);
    if (host) { const r = await this.o.transport.exec(host, `docker-browser-stop ${b.key}`); if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'arrêt impossible'); }
    this.o.db.run('DELETE FROM browsers WHERE key=?', b.key);
  }

  private async tunnel(key: string, host: NodeConf): Promise<Tunnel> {
    const cur = this.tunnels.get(key); if (cur) { this.touch(key, cur); return cur; }
    if (!this.o.transport.spawn) throw new Error('transport sans relais');
    const socks = new Set<Socket>();
    const t: Tunnel = { server: null as unknown as Server, port: 0, socks, idle: null };
    t.server = createServer((sock) => {
      socks.add(sock); if (t.idle) { clearTimeout(t.idle); t.idle = null; }
      const child = this.o.transport.spawn!(host, `docker-browser-pipe ${key}`);
      sock.pipe(child.stdin!); child.stdout!.pipe(sock);
      const end = () => { socks.delete(sock); sock.destroy(); if (child.exitCode === null) child.kill('SIGTERM'); if (!socks.size) this.touch(key, t); };
      child.on('close', end); child.on('error', end); sock.on('close', end); sock.on('error', end);
      child.stdin!.on('error', () => {}); child.stderr?.resume();
    });
    t.port = await new Promise<number>((ok, ko) => { t.server.once('error', ko); t.server.listen(0, '127.0.0.1', () => ok((t.server.address() as { port: number }).port)); });
    this.tunnels.set(key, t); this.touch(key, t);
    return t;
  }
  /** Un relais sans connexion pendant 15 min se ferme (le navigateur, lui, reste jusqu'au nettoyage). */
  private touch(key: string, t: Tunnel) {
    if (t.idle) clearTimeout(t.idle);
    t.idle = t.socks.size ? null : setTimeout(() => this.close(key), IDLE_MS);
    t.idle?.unref();
  }
  private close(key: string) {
    const t = this.tunnels.get(key); if (!t) return;
    this.tunnels.delete(key); if (t.idle) clearTimeout(t.idle);
    for (const s of t.socks) s.destroy(); t.server.close();
  }
  stopAll() { for (const k of [...this.tunnels.keys()]) this.close(k); }
}
