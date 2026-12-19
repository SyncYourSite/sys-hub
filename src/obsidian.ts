// Obsidian pour lire et éditer les Brains, dans SON conteneur Docker (sur la machine du hub, pas dans celui d'une machine
// d'agents). Image: lscr.io/linuxserver/obsidian (l'application Obsidian affichée dans le navigateur).
//  - le coffre (vault) est le dossier Brains du hub; les modifications ne vont aux agents qu'après relecture et
//    « Publier » (commit + push, voir brainsgit.ts): les machines ne lisent que ce qui est poussé;
//  - le conteneur n'écoute que 127.0.0.1, avec un mot de passe aléatoire; le hub le relaie (port du hub + 3) et n'ouvre
//    le relais qu'avec son jeton (comme VS Code): une autre page du navigateur ne peut pas s'y connecter.
//  - hub dans un conteneur (docker compose, serveur): pas de Docker à piloter. Obsidian est le service « obsidian » de
//    compose.yaml, joignable par le hub seul (réseau interne), et le hub le sert sous /obsidian/ sur SA propre adresse
//    (HUB_OBSIDIAN_URL): il passe par le même HTTPS / tunnel que le hub, toujours avec le jeton puis un cookie.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http';
import { connect } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ObsOptions {
  brains: string; data: string; hubPort: number; log: (m: string) => void;
  docker?: string; image?: string; name?: string; proxyPort?: number; innerPort?: number; onChange?: () => void;
  /** service Obsidian de docker compose (http://obsidian:3000): servi par le hub sous /obsidian/ (défaut: HUB_OBSIDIAN_URL) */
  remote?: string;
  /** son dossier /config, partagé avec le hub, pour qu'il ouvre directement le coffre Brains (défaut: HUB_OBSIDIAN_CONFIG) */
  remoteConfig?: string;
  /** mot de passe du service, s'il en a un (défaut: HUB_OBSIDIAN_PASSWORD) */
  remotePassword?: string;
}
export interface ObsStatus {
  docker: boolean; image: boolean; container: boolean; running: boolean; ready: boolean; pulling: boolean; progress?: string;
  url?: string; error?: string; vault: string; imageName: string;
  /** « compose »: le service obsidian de docker compose (le hub ne le démarre ni ne l'arrête) */
  managed?: 'compose';
}
/** Chemin sous lequel le hub sert le service Obsidian de docker compose. */
export const OBS_PREFIX = '/obsidian';

const COOKIE = 'syshub-obs';
const run = (bin: string, args: string[], timeoutMs = 30_000) => new Promise<{ code: number; out: string; err: string }>((ok) => {
  execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 << 20 }, (e, out, err) => ok({ code: e ? (typeof (e as any).code === 'number' ? (e as any).code : 1) : 0, out: String(out), err: String(err) }));
});
const lastLine = (s: string) => s.trim().split('\n').filter(Boolean).pop() ?? '';

export class Obsidian {
  private o: ObsOptions; private docker: string; private image: string; private name: string;
  private proxyPort: number; private innerPort: number; private srv: Server | null = null; private boundPort = 0;
  private pull: { child: ChildProcess; line: string } | null = null; private lastError = '';
  private secret: { token: string; password: string };
  private remote: { host: string; port: number } | null = null; private remoteBad = '';

  constructor(o: ObsOptions) {
    this.o = o; this.docker = o.docker ?? process.env.HUB_DOCKER_BIN ?? 'docker';
    this.image = o.image ?? process.env.HUB_OBSIDIAN_IMAGE ?? 'lscr.io/linuxserver/obsidian:latest';
    this.name = o.name ?? process.env.HUB_OBSIDIAN_NAME ?? 'syshub-obsidian';
    this.proxyPort = o.proxyPort ?? (Number(process.env.HUB_OBSIDIAN_PORT) || (o.hubPort ? o.hubPort + 3 : 0));
    this.innerPort = o.innerPort ?? (Number(process.env.HUB_OBSIDIAN_INNER_PORT) || (o.hubPort ? o.hubPort + 4 : 0));
    this.secret = this.loadSecret();
    const r = o.remote ?? process.env.HUB_OBSIDIAN_URL;
    if (r) {
      const m = /^http:\/\/([A-Za-z0-9][A-Za-z0-9.-]{0,252}):([1-9][0-9]{0,4})\/?$/.exec(r.trim());
      if (m && Number(m[2]) <= 65535) { this.remote = { host: m[1]!, port: Number(m[2]) }; this.seedRemote(); }
      else this.remoteBad = `HUB_OBSIDIAN_URL invalide (${r.slice(0, 80)}): attendu http://hôte:port, par exemple http://obsidian:3000`;
    }
  }
  /** Le hub sert-il Obsidian sous /obsidian/ (service de docker compose) ? */
  get served() { return !!this.remote; }
  /** Le service de compose ouvre directement le coffre Brains (/brains), réglages d'Obsidian jamais publiés. */
  private seedRemote() {
    try {
      this.prepareVault();
      const cfg = this.o.remoteConfig ?? process.env.HUB_OBSIDIAN_CONFIG; if (!cfg || !existsSync(cfg)) return;
      const d = join(cfg, '.config', 'obsidian'); mkdirSync(d, { recursive: true });
      const vj = join(d, 'obsidian.json');
      if (!existsSync(vj)) writeFileSync(vj, JSON.stringify({ vaults: { brains0000000001: { path: '/brains', ts: Date.now(), open: true } } }));
    } catch (e) { this.o.log(`Obsidian: préparation du coffre impossible (${(e as Error).message})`); }
  }
  private dir() { const d = join(this.o.data, 'obsidian'); mkdirSync(d, { recursive: true, mode: 0o700 }); return d; }
  /** Jeton du relais et mot de passe du conteneur: tirés une fois, gardés dans les données du hub (fichier 600). */
  private loadSecret(): { token: string; password: string } {
    const f = join(this.dir(), 'secret.json');
    try { const j = JSON.parse(readFileSync(f, 'utf8')); if (/^[a-f0-9]{48}$/.test(j.token) && /^[a-f0-9]{32}$/.test(j.password)) return j; } catch { /* premier lancement */ }
    const s = { token: randomBytes(24).toString('hex'), password: randomBytes(16).toString('hex') };
    writeFileSync(f, JSON.stringify(s), { mode: 0o600 }); return s;
  }
  private basic() { return `Basic ${Buffer.from(`hub:${this.secret.password}`).toString('base64')}`; }
  private same(a: string, b: string) { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
  private cookieOk(h: IncomingHttpHeaders) {
    const c = String(h.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(`${COOKIE}=`));
    return !!c && this.same(c.slice(COOKIE.length + 1), this.secret.token);
  }
  private url() { return this.boundPort ? `http://127.0.0.1:${this.boundPort}/?tkn=${this.secret.token}` : undefined; }

  async status(): Promise<ObsStatus> {
    const base = { vault: this.o.brains, imageName: this.image, pulling: !!this.pull, progress: this.pull?.line || undefined };
    if (this.remoteBad) return { ...base, docker: false, image: false, container: false, running: false, ready: false, error: this.remoteBad };
    if (this.remote) {
      const r = await this.probeRemote();
      const running = r !== 'down'; const ready = r === 'ok';
      return { ...base, imageName: 'service « obsidian » de docker compose', managed: 'compose', docker: true, image: true, container: true, running, ready,
        url: ready ? `${OBS_PREFIX}/?tkn=${this.secret.token}` : undefined,
        error: running ? (ready ? undefined : 'Obsidian démarre…') : 'Obsidian ne répond pas : le service « obsidian » de docker compose est arrêté, désactivé (OBSIDIAN_REPLICAS=0) ou démarre encore. Sur le serveur : docker compose up -d obsidian' };
    }
    const v = await run(this.docker, ['version', '--format', '{{.Server.Version}}'], 8000).catch(() => ({ code: 1, out: '', err: 'docker introuvable' }));
    if (v.code !== 0) return { ...base, docker: false, image: false, container: false, running: false, ready: false,
      error: existsSync('/.dockerenv') ? 'Le hub tourne dans un conteneur, sans Docker à piloter : avec docker compose, Obsidian est le service « obsidian » de compose.yaml (HUB_OBSIDIAN_URL, voir docs/deploy.md).' : 'Docker ne répond pas sur la machine du hub (lance Docker / OrbStack).' };
    const img = (await run(this.docker, ['image', 'inspect', '--format', '{{.Id}}', this.image], 8000)).code === 0;
    const ins = await run(this.docker, ['inspect', '--format', '{{.State.Running}}', this.name], 8000);
    const running = ins.code === 0 && ins.out.trim() === 'true';
    if (running && !this.srv) await this.serve().catch((e: Error) => { this.lastError = e.message; });
    const ready = running && await this.probe();
    return { ...base, docker: true, image: img, container: ins.code === 0, running, ready, url: running ? this.url() : undefined, error: this.lastError || undefined };
  }

  /** Démarre (télécharge l'image la première fois, en fond: suivre status().pulling). */
  async start(): Promise<ObsStatus> {
    this.lastError = '';
    const st = await this.status();
    if (this.remote || this.remoteBad) { if (!st.running) throw new Error(st.error); return st; }
    if (!st.docker) throw new Error(st.error);
    if (!st.image) { this.startPull(); return this.status(); }
    await this.ensureContainer();
    await this.serve();
    return this.status();
  }

  async stop(): Promise<void> {
    if (this.remote) throw new Error('Obsidian est un service de docker compose : arrête-le sur le serveur (docker compose stop obsidian)');
    await run(this.docker, ['stop', '-t', '10', this.name], 30_000);
    this.close(); this.o.log('Obsidian arrêté'); this.o.onChange?.();
  }

  private startPull() {
    if (this.pull) return;
    const child = spawn(this.docker, ['pull', this.image], { stdio: ['ignore', 'pipe', 'pipe'] });
    const p = { child, line: 'téléchargement…' }; this.pull = p;
    this.o.log(`Obsidian: téléchargement de l'image ${this.image}`);
    const on = (d: Buffer) => { const l = lastLine(d.toString('utf8')).replace(/[^\x20-\x7e]/g, '').slice(0, 160); if (l) p.line = l; };
    child.stdout?.on('data', on); child.stderr?.on('data', on);
    child.on('close', async (code) => {
      this.pull = null;
      if (code !== 0) { this.lastError = `téléchargement de l'image impossible: ${p.line}`; this.o.log(`Obsidian: ${this.lastError}`); this.o.onChange?.(); return; }
      try { await this.ensureContainer(); await this.serve(); this.o.log('Obsidian prêt'); } catch (e) { this.lastError = (e as Error).message; }
      this.o.onChange?.();
    });
  }

  /** Le conteneur: créé une fois (coffre = Brains), relancé ensuite; recréé si le coffre ou les ports ont changé. */
  private async ensureContainer() {
    if (!this.innerPort) throw new Error('port d\'Obsidian inconnu (port du hub absent)');
    const want = `${this.o.brains}|${this.innerPort}`;
    const ins = await run(this.docker, ['inspect', '--format', '{{index .Config.Labels "syshub.obsidian"}}|{{.State.Running}}', this.name], 8000);
    if (ins.code === 0) {
      const [label, running] = [ins.out.trim().split('|').slice(0, -1).join('|'), ins.out.trim().split('|').pop()];
      if (label === want) { if (running !== 'true') { const r = await run(this.docker, ['start', this.name], 60_000); if (r.code !== 0) throw new Error(`démarrage d'Obsidian impossible: ${lastLine(r.err)}`); } this.o.log('Obsidian démarré'); return; }
      await run(this.docker, ['rm', '-f', this.name], 30_000);
    }
    this.prepareVault();
    const cfg = join(this.dir(), 'config'); mkdirSync(join(cfg, '.config', 'obsidian'), { recursive: true });
    // ouvre directement le coffre Brains (sinon Obsidian demande quel dossier ouvrir)
    const vj = join(cfg, '.config', 'obsidian', 'obsidian.json');
    if (!existsSync(vj)) writeFileSync(vj, JSON.stringify({ vaults: { brains0000000001: { path: '/brains', ts: Date.now(), open: true } } }));
    const args = ['run', '-d', '--name', this.name, '--restart', 'unless-stopped', '--label', `syshub.obsidian=${want}`,
      '-p', `127.0.0.1:${this.innerPort}:3000`, '--shm-size', '1g',
      '-e', `PUID=${process.getuid?.() ?? 1000}`, '-e', `PGID=${process.getgid?.() ?? 1000}`, '-e', `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'}`,
      '-e', 'CUSTOM_USER=hub', '-e', `PASSWORD=${this.secret.password}`, '-e', 'TITLE=Brains - Obsidian',
      '-v', `${cfg}:/config`, '-v', `${this.o.brains}:/brains`, this.image];
    const r = await run(this.docker, args, 120_000);
    if (r.code !== 0) throw new Error(`création du conteneur Obsidian impossible: ${lastLine(r.err)}`);
    this.o.log(`Obsidian lancé (conteneur ${this.name}, coffre ${this.o.brains})`);
  }

  /** Les réglages d'Obsidian (.obsidian/) et sa corbeille restent locaux: jamais publiés avec les Brains. */
  private prepareVault() {
    const ex = join(this.o.brains, '.git', 'info', 'exclude');
    if (!existsSync(join(this.o.brains, '.git'))) return;
    mkdirSync(join(this.o.brains, '.git', 'info'), { recursive: true });
    const cur = existsSync(ex) ? readFileSync(ex, 'utf8') : '';
    const add = ['.obsidian/', '.trash/'].filter(l => !cur.split('\n').includes(l));
    if (add.length) appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}# Obsidian (hub): réglages locaux\n${add.join('\n')}\n`);
  }

  private probe(): Promise<boolean> {
    return new Promise((ok) => {
      const r = request({ host: '127.0.0.1', port: this.innerPort, path: '/', method: 'GET', headers: { authorization: this.basic() }, timeout: 1500 }, (res) => { res.resume(); ok((res.statusCode ?? 500) < 500); });
      r.on('error', () => ok(false)); r.on('timeout', () => { r.destroy(); ok(false); }); r.end();
    });
  }

  private probeRemote(): Promise<'ok' | 'starting' | 'down'> {
    const r0 = this.remote!;
    return new Promise((ok) => {
      const r = request({ host: r0.host, port: r0.port, path: '/', method: 'GET', headers: this.remoteAuth({}), timeout: 2000 }, (res) => { res.resume(); ok((res.statusCode ?? 500) < 500 ? 'ok' : 'starting'); });
      r.on('error', () => ok('down')); r.on('timeout', () => { r.destroy(); ok('starting'); }); r.end();
    });
  }
  private remoteAuth(h: IncomingHttpHeaders): IncomingHttpHeaders {
    const pw = this.o.remotePassword ?? process.env.HUB_OBSIDIAN_PASSWORD ?? '';
    if (pw) h.authorization = `Basic ${Buffer.from(`hub:${pw}`).toString('base64')}`; else delete h.authorization;
    return h;
  }
  /** En-têtes vers le service: son mot de passe (s'il en a un) à la place de notre cookie, jamais transmis. */
  private fwdRemote(req: IncomingMessage): IncomingHttpHeaders {
    const h: IncomingHttpHeaders = { ...req.headers };
    const rest = String(req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s && !s.startsWith(`${COOKIE}=`));
    if (rest.length) h.cookie = rest.join('; '); else delete h.cookie;
    return this.remoteAuth(h);
  }
  /** Adresse vers le service: sans le préfixe /obsidian (la page d'Obsidian se cale sur son dossier pour le reste). */
  private inner(rawUrl: string) { const p = rawUrl.slice(OBS_PREFIX.length); return p.startsWith('/') ? p : `/${p}`; }

  /** Requête du hub sous /obsidian/: jeton -> cookie (HttpOnly, SameSite=Strict, Secure en HTTPS), puis le service.
   *  false: pas de service Obsidian de compose (le hub répond alors 404). */
  handle(req: IncomingMessage, res: import('node:http').ServerResponse, url: URL): boolean {
    if (!this.remote) return false;
    const r0 = this.remote;
    if (url.pathname === OBS_PREFIX) { res.writeHead(302, { location: `${OBS_PREFIX}/${url.search}`, 'cache-control': 'no-store' }); res.end(); return true; }
    const t = url.searchParams.get('tkn');
    if (t !== null) {
      if (!this.same(t, this.secret.token)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('accès refusé'); return true; }
      url.searchParams.delete('tkn');
      const https = req.headers['x-forwarded-proto'] === 'https' || (req.socket as { encrypted?: boolean }).encrypted === true;
      res.writeHead(302, { 'set-cookie': `${COOKIE}=${this.secret.token}; HttpOnly; SameSite=Strict; Path=${OBS_PREFIX}/${https ? '; Secure' : ''}`, location: `${url.pathname}${url.search}`, 'cache-control': 'no-store' });
      res.end(); return true;
    }
    if (!this.cookieOk(req.headers)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('accès refusé: ouvre Obsidian depuis le hub (page Brains)'); return true; }
    const up = request({ host: r0.host, port: r0.port, method: req.method, path: this.inner(req.url ?? '/'), headers: this.fwdRemote(req) }, (r) => {
      const h = { ...r.headers }; delete h['x-frame-options'];
      if (typeof h['content-security-policy'] === 'string') h['content-security-policy'] = h['content-security-policy'].replace(/frame-ancestors[^;]*;?/i, '');
      if (typeof h.location === 'string' && h.location.startsWith('/') && !h.location.startsWith('//')) h.location = OBS_PREFIX + h.location;
      res.writeHead(r.statusCode ?? 502, h); r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Obsidian ne répond pas (service « obsidian » de docker compose arrêté ou en démarrage)'); });
    req.pipe(up);
    return true;
  }
  /** Websocket sous /obsidian/ (l'écran d'Obsidian): même cookie, puis un tuyau vers le service. */
  upgrade(req: IncomingMessage, sock: import('node:stream').Duplex, head: Buffer): boolean {
    if (!this.remote) return false;
    if (!this.cookieOk(req.headers)) { sock.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n'); return true; }
    const up = connect(this.remote.port, this.remote.host, () => {
      let raw = `${req.method} ${this.inner(req.url ?? '/')} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(this.fwdRemote(req))) for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) raw += `${k}: ${x}\r\n`;
      up.write(`${raw}\r\n`); if (head.length) up.write(head);
      up.pipe(sock); sock.pipe(up);
    });
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy()); sock.on('close', () => up.destroy());
    return true;
  }

  /** Le relais: jeton -> cookie, puis tout (HTTP et websockets) vers le conteneur avec son mot de passe. */
  private async serve(): Promise<void> {
    if (this.srv) return;
    const srv = createServer((req, res) => {
      // une adresse illisible (« GET http://[/x ») faisait lever new URL hors de tout try: le relais tourne dans le processus du
      // hub, qui tombait (tout processus local pouvait le faire, sans jeton)
      let u: URL;
      try { u = new URL(req.url ?? '/', 'http://x'); }
      catch { res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }); res.end('requête invalide : adresse illisible'); return; }
      const t = u.searchParams.get('tkn');
      if (t !== null) {
        if (!this.same(t, this.secret.token)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('accès refusé'); return; }
        u.searchParams.delete('tkn');
        res.writeHead(302, { 'set-cookie': `${COOKIE}=${this.secret.token}; HttpOnly; SameSite=Strict; Path=/`, location: `${u.pathname}${u.search}`, 'cache-control': 'no-store' }); res.end(); return;
      }
      if (!this.cookieOk(req.headers)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('accès refusé: ouvre Obsidian depuis le hub (onglet Brains)'); return; }
      const up = request({ host: '127.0.0.1', port: this.innerPort, method: req.method, path: req.url, headers: this.fwd(req) }, (r) => {
        const h = { ...r.headers }; delete h['x-frame-options'];
        if (typeof h['content-security-policy'] === 'string') h['content-security-policy'] = h['content-security-policy'].replace(/frame-ancestors[^;]*;?/i, '');
        res.writeHead(r.statusCode ?? 502, h); r.pipe(res);
      });
      up.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Obsidian ne répond pas encore (démarrage en cours ?)'); });
      req.pipe(up);
    });
    srv.on('upgrade', (req: IncomingMessage, sock, head: Buffer) => {
      if (!this.cookieOk(req.headers)) { sock.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n'); return; }
      const up = connect(this.innerPort, '127.0.0.1', () => {
        let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
        for (const [k, v] of Object.entries(this.fwd(req))) for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) raw += `${k}: ${x}\r\n`;
        up.write(`${raw}\r\n`); if (head.length) up.write(head);
        up.pipe(sock); sock.pipe(up);
      });
      up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy()); sock.on('close', () => up.destroy());
    });
    const listen = (port: number) => new Promise<number>((ok, ko) => { srv.once('error', ko); srv.listen(port, '127.0.0.1', () => { srv.off('error', ko); ok((srv.address() as { port: number }).port); }); });
    this.boundPort = await listen(this.proxyPort).catch(() => listen(0));
    this.srv = srv;
  }
  /** En-têtes vers le conteneur: son mot de passe à la place de notre cookie (jamais transmis). */
  private fwd(req: IncomingMessage): IncomingHttpHeaders {
    const h: IncomingHttpHeaders = { ...req.headers, authorization: this.basic() };
    const rest = String(req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s && !s.startsWith(`${COOKIE}=`));
    if (rest.length) h.cookie = rest.join('; '); else delete h.cookie;
    return h;
  }
  private close() { this.srv?.close(); this.srv = null; this.boundPort = 0; }
  stopAll() { this.pull?.child.kill('SIGTERM'); this.close(); }
}
