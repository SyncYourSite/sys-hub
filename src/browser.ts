// Navigateur de test des agents: un Chromium par session (conteneur « syshub-browser-<clé> » sur la VM Docker), piloté
// par l'agent via Playwright MCP et visible en direct dans le hub.
// - Au démarrage d'une session dont l'étape a « browser: true », le hub demande le conteneur à la VM (docker-browser-start)
//   et passe son nom à la machine de dev (run.sh y branche le serveur MCP « hubbrowser » par docker exec).
// - La page de visionnage du conteneur n'écoute que son 127.0.0.1: le hub ouvre un port local (127.0.0.1 du Mac) et relaie
//   chaque connexion par la commande « docker-browser-pipe » (clé du hub restreinte, aucune redirection de port ssh).
// - Hub en conteneur (plage de relais publiée, src/relay.ts): un relais HTTP sur un port de la plage, devant ce tunnel. La
//   page de visionnage n'accepte que l'hôte 127.0.0.1 et ne se laisse afficher que par 127.0.0.1: le relais lui présente
//   cet hôte, et autorise la page du hub (même adresse, autre port) à l'afficher. Son jeton (?t=) reste exigé.
// - Le conteneur porte le propriétaire du workflow: le nettoyeur de la VM le supprime avec le reste quand c'est fini.
// - Plus utilisé, il s'arrête avant: CLOSE_MS après la fin de sa session, si plus aucune session de sa chaîne (réponses,
//   relances) ne tourne ni n'attend de réponse, et que personne ne le regarde dans la visionneuse. Une reprise plus tard
//   en redémarre un neuf.
import { createServer, type Server, type Socket } from 'node:net';
import { Agent, createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { Relays, hostOf } from './relay.ts';
import type { Db } from './db.ts';
import type { Transport } from './transport.ts';
import type { NodeConf, RunRow, TaskSpec } from './types.ts';
import { StartLater, StartRefused } from './runs.ts';

export interface BrowserRow { key: string; host: string; owner: string; container: string; token: string; created_at: number }
/** front: le relais HTTP publié (plage de relais réglée), devant le tunnel; frontPort: son port. */
interface Tunnel { server: Server; port: number; socks: Set<Socket>; idle: NodeJS.Timeout | null; front?: HttpServer; frontPort?: number; agent?: Agent }
const OWNER = /^[pr]_[a-z0-9]{6,40}$/; const KEY = /^r_[a-z0-9]{6,40}$/;
const IDLE_MS = 15 * 60_000;
/** Délai entre la fin d'une session et l'arrêt de son navigateur: le temps de voir où l'agent s'est arrêté. */
const CLOSE_MS = 2 * 60_000;
const BUSY = `'pending','starting','running','waiting_human'`;

export class Browsers {
  private tunnels = new Map<string, Tunnel>();
  /** Arrêts prévus (navigateur dont la session vient de finir), par clé. */
  private closing = new Map<string, NodeJS.Timeout>();
  private stopped = false;                                  // hub arrêté: plus aucun arrêt différé ne part
  closeAfterMs = CLOSE_MS;
  /** vmOf: la VM Docker des conteneurs d'une machine (src/docker.ts); la session y pilote son navigateur par docker exec. */
  private o: { db: Db; transport: Transport; nodes: () => NodeConf[]; vmOf: (nodeId: string) => NodeConf | undefined; log: (m: string) => void; retryMs?: number; relays?: Relays };
  private relays: Relays;
  constructor(o: Browsers['o']) { this.o = o; this.relays = o.relays ?? new Relays({ range: null, host: '127.0.0.1' }); }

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
  private async start(run: RunRow, node: NodeConf, t: TaskSpec): Promise<TaskSpec> {
    if (!this.hosts().length) throw new StartRefused('navigateur de test: aucune VM Docker (ajoute une machine avec la seule capacité « docker »)');
    const host = this.o.vmOf(node.id);
    if (!host) throw new StartRefused(`navigateur de test: la VM Docker de ${node.id} n'est plus dans le hub (Infrastructure → VM Docker → donne-lui l'accès à une autre)`);
    const key = this.rootOf(run.id); const owner = t.owner ?? run.pipeline_run_id ?? run.id;
    if (!KEY.test(key) || !OWNER.test(owner)) throw new StartRefused('navigateur de test: identifiants invalides');
    let r;
    try { r = await this.o.transport.exec(host, `docker-browser-start ${owner} ${key}`); }
    catch (e) { throw new StartLater(`navigateur de test: VM Docker ${host.id} injoignable (${(e as Error).message})`, this.o.retryMs ?? 10_000); }
    let j: any = {}; try { j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); } catch { /* illisible */ }
    if (r.code !== 0 || !j) throw new StartRefused(`navigateur de test: ${r.stderr.trim().split('\n').pop() || `erreur ${r.code}`}`);
    if (j.building) throw new StartLater(`navigateur de test: construction de l'image sur ${host.id} (la première fois, quelques minutes)`, this.o.retryMs ?? 5000);
    if (typeof j.container !== 'string' || j.container !== `syshub-browser-${key}` || !/^[a-f0-9]{32,128}$/.test(j.token ?? '')) throw new StartRefused('navigateur de test: réponse illisible de la VM Docker');
    if (this.row(run.id)?.host !== host.id) this.close(key);               // la machine a changé de VM: le relais d'avant mène à l'ancienne
    this.o.db.run(`INSERT INTO browsers(key,host,owner,container,token,created_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET host=excluded.host, owner=excluded.owner, container=excluded.container, token=excluded.token`, key, host.id, owner, j.container, j.token, Date.now());
    if (j.created) this.o.log(`navigateur de test démarré sur ${host.id} pour la session ${run.id} (${j.container})`);
    return { ...t, browser_container: j.container };
  }

  /** Adresse de la page de visionnage (port relayé), pour l'iframe du hub. reqHost: l'en-tête Host de la page du hub. */
  async open(runId: string, reqHost?: string): Promise<{ url: string; container: string; host: string }> {
    const b = this.row(runId); if (!b) throw new Error('cette session n\'a pas de navigateur de test');
    const host = this.o.nodes().find(n => n.id === b.host); if (!host) throw new Error(`VM Docker ${b.host} absente de la configuration`);
    const t = await this.tunnel(b.key, host);
    return { url: `${this.relays.url(t.frontPort ?? t.port, reqHost)}/?t=${b.token}`, container: b.container, host: b.host };
  }
  /** Mode debug: démarre le navigateur d'une session de test (clé et propriétaire: le run de son application). */
  async launch(key: string, node: NodeConf): Promise<string> {
    const t = await this.start({ id: key, pipeline_run_id: null } as RunRow, node, { repo: '', branch: '', browser: true, owner: key }); return t.browser_container!;
  }
  /** Mode debug: une requête du hub à la visionneuse (erreurs relevées, capture, taille d'écran…), par le même relais. */
  async call(key: string, path: string, body?: unknown, ms = 15_000): Promise<{ status: number; data: Buffer }> {
    const b = this.row(key); const host = b && this.o.nodes().find(n => n.id === b.host); if (!b || !host) throw new Error('navigateur de test absent');
    const t = await this.tunnel(b.key, host); t.agent ??= new Agent({ keepAlive: true, maxSockets: 8, timeout: 60_000 });
    return new Promise((ok, ko) => {
      const req = httpRequest({ host: '127.0.0.1', port: t.port, agent: t.agent, method: body === undefined ? 'GET' : 'POST', path: `${path}${path.includes('?') ? '&' : '?'}t=${b.token}`, timeout: ms,
        headers: body === undefined ? {} : { 'content-type': 'application/json' } }, (r) => {
        const d: Buffer[] = []; let n = 0; r.on('data', (x: Buffer) => { n += x.length; if (n > 12 * 1024 * 1024) req.destroy(new Error('réponse trop grosse')); else d.push(x); });
        r.on('end', () => ok({ status: r.statusCode ?? 0, data: Buffer.concat(d) })); r.on('error', ko);
      });
      req.on('timeout', () => req.destroy(new Error('navigateur de test : pas de réponse'))); req.on('error', ko); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  /** Relais HTTP publié: la requête du navigateur vers la page de visionnage, avec l'hôte qu'elle attend (127.0.0.1); sa
   *  réponse, avec la page du hub autorisée à l'afficher (frame-ancestors). Le flux en direct (SSE) passe sans attente. */
  private forward(t: Tunnel, req: IncomingMessage, res: ServerResponse) {
    const headers = { ...req.headers, host: `127.0.0.1:${t.port}` };
    let done = false;
    const up = httpRequest({ host: '127.0.0.1', port: t.port, method: req.method, path: req.url, headers, agent: t.agent }, (r) => {
      const h = { ...r.headers };
      const csp = h['content-security-policy'];
      const me = hostOf(req.headers.host);
      if (typeof csp === 'string') h['content-security-policy'] = csp.replace(/frame-ancestors[^;]*/i, `frame-ancestors http://${me}:* https://${me}:*`);
      res.writeHead(r.statusCode ?? 502, h); r.on('end', () => { done = true; }); r.pipe(res);
    });
    up.on('error', (e) => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end(`navigateur de test injoignable : ${e.message}`); });
    res.on('close', () => { if (!done) up.destroy(); });                    // onglet fermé pendant le flux en direct
    req.pipe(up);
  }
  /** La session et ses reprises (réponses, relances): combien tournent ou attendent encore, et leur dernière fin. */
  private chain(key: string): { busy: number; last: number } {
    return this.o.db.get<{ busy: number; last: number }>(`WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT r.id FROM runs r JOIN chain c ON r.parent_run_id = c.id)
      SELECT COALESCE(SUM(state IN (${BUSY})), 0) AS busy, COALESCE(MAX(finished_at), 0) AS last FROM runs WHERE id IN (SELECT id FROM chain)`, key) ?? { busy: 0, last: 0 };
  }
  /** Fin d'une session (run:finished): son navigateur s'arrêtera closeAfterMs plus tard s'il ne sert plus. */
  release(runId: string): void {
    if (this.stopped) return;
    const b = this.row(runId); if (!b) return;
    clearTimeout(this.closing.get(b.key));
    const t = setTimeout(() => { this.closing.delete(b.key); void this.closeIfIdle(b.key); }, this.closeAfterMs);
    t.unref?.(); this.closing.set(b.key, t);
  }
  /** Démarrage du hub et chaque heure: les navigateurs de sessions finies depuis plus de closeAfterMs (délais perdus au redémarrage). */
  sweepIdle(now = Date.now()): void {
    if (this.stopped) return;
    for (const b of this.o.db.all<BrowserRow>('SELECT * FROM browsers')) {
      const c = this.chain(b.key);
      if (c.busy || now - Math.max(c.last, b.created_at) < this.closeAfterMs) continue;
      clearTimeout(this.closing.get(b.key)); this.closing.delete(b.key);
      void this.closeIfIdle(b.key);
    }
  }
  private async closeIfIdle(key: string): Promise<void> {
    if (this.stopped) return;
    const b = this.o.db.get<BrowserRow>('SELECT * FROM browsers WHERE key=?', key); if (!b || this.chain(key).busy) return;
    if (this.tunnels.get(key)?.socks.size) { this.release(key); return; }      // regardé dans la visionneuse: plus tard
    try { await this.stopBrowser(key); if (!this.stopped) this.o.log(`navigateur de test ${b.container} arrêté sur ${b.host} : plus utilisé`); }
    catch (e) { if (!this.stopped) this.o.log(`navigateur de test ${b.container} : arrêt impossible (${(e as Error).message})`); }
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
    if (this.relays.exposed) {
      // quelques connexions gardées ouvertes vers le tunnel: chaque clic de « prendre la main » ne relance pas un relais ssh
      t.agent = new Agent({ keepAlive: true, maxSockets: 8, timeout: 60_000 });
      t.front = createHttpServer((req, res) => this.forward(t, req, res));
      try { t.frontPort = await this.relays.listen(t.front); }
      catch (e) { t.server.close(); t.agent.destroy(); throw e; }
    }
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
    if (t.front) { t.front.closeAllConnections(); t.front.close(); } t.agent?.destroy();
  }
  stopAll() { this.stopped = true; for (const k of [...this.tunnels.keys()]) this.close(k); for (const t of this.closing.values()) clearTimeout(t); this.closing.clear(); }
}
