// VS Code dans le navigateur. Le serveur (openvscode-server) tourne sur une machine et n'écoute que son 127.0.0.1; le hub
// ouvre un port de relais (src/relay.ts: 127.0.0.1, ou la plage publiée quand le hub tourne en conteneur) et relaie chaque
// connexion du navigateur par la commande « vscode-pipe » de entry.sh: la clé du hub reste restreinte (aucune redirection
// de port ssh) et ne peut joindre que ce port-là. VS Code garde sa propre adresse (son port), jamais celle du hub, et son
// propre jeton (?tkn=).
import { createServer, type Server, type Socket } from 'node:net';
import { Relays } from './relay.ts';
import type { NodeConf } from './types.ts';
import type { Transport } from './transport.ts';

export interface VsStatus {
  node: string; installed: boolean; running: boolean; installing: boolean;
  version?: string; work?: string; repos?: string[]; claude?: boolean; url?: string; error?: string;
  focus?: VsFocus | null; skips?: Record<string, string[]>;
}
/** L'agent auquel parle le chat Claude de VS Code: une session d'agent de la machine (run), sinon l'agent du rôle donné. */
/** mode « workflow »: chaque message du chat lance le workflow wf (hook vscode-prompt.sh); « chat »: le chat parle à l'agent. */
export interface VsFocus { run?: string; role?: string; step?: string; pipeline?: string; task?: string; mode?: 'workflow' | 'chat'; wf?: string; repo?: string }
/** Demande déposée par le chat Claude (outil lancer_workflow du serveur MCP « hub »). */
/** repo: le projet choisi pour un workflow commun (tous les projets), sinon celui du workflow. */
export interface VsRequest { kind: 'launch'; pipeline: string; task: string; skip?: string[]; repo?: string }
export interface VsOptions {
  transport: Transport; node: (id: string) => NodeConf | undefined; nodeIds: () => string[]; log: (m: string) => void; basePort?: number; relays?: Relays;
  onRequest?: (node: string, r: VsRequest) => Promise<void> | void; pollMs?: number;
}
interface Tunnel { server: Server; port: number; socks: Set<Socket> }

export class VsCodes {
  private o: VsOptions;
  private tunnels = new Map<string, Tunnel>();
  private installing = new Set<string>();
  private errors = new Map<string, string>();
  private focuses = new Map<string, VsFocus>();
  private skips = new Map<string, string[]>();
  private live = new Set<string>(); private poller: NodeJS.Timeout | null = null; private polling = false;
  private relays: Relays;
  constructor(o: VsOptions) { this.o = o; this.relays = o.relays ?? new Relays({ range: null, host: '127.0.0.1' }); }

  /** Étapes à sauter au prochain lancement d'un workflow depuis le chat Claude (choisies en haut de l'onglet VS Code). */
  setSkip(pipeline: string, skip: string[]): void {
    if (!/^[\w.-]+\/[\w.-]+\.ya?ml$/.test(pipeline)) throw new Error('workflow invalide');
    const list = [...new Set(skip.map(String))].filter(s => /^[\w-]{1,64}$/.test(s)).slice(0, 50);
    if (list.length) this.skips.set(pipeline, list); else this.skips.delete(pipeline);
  }
  skipOf(pipeline: string): string[] { return this.skips.get(pipeline) ?? []; }

  /** Choisit l'agent auquel parle le chat Claude de VS Code sur cette machine (pris en compte à la prochaine conversation). */
  async focus(id: string, f: VsFocus): Promise<VsFocus> {
    const r = await this.o.transport.exec(this.need(id), 'vscode-focus', JSON.stringify(f));
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'agent visé refusé');
    let saved: VsFocus = f; try { saved = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}'); } catch { /* écho illisible: on garde la demande */ }
    this.focuses.set(id, saved); return saved;
  }

  /** Relève les demandes déposées par le chat Claude sur les machines où VS Code tourne. */
  private watch(id: string, on: boolean) {
    if (on) this.live.add(id); else this.live.delete(id);
    if (this.live.size && !this.poller && this.o.onRequest) this.poller = setInterval(() => { void this.poll(); }, this.o.pollMs ?? 3000);
    if (!this.live.size && this.poller) { clearInterval(this.poller); this.poller = null; }
  }
  async poll(): Promise<void> {
    if (this.polling) return; this.polling = true;
    try {
      for (const id of [...this.live]) {
        const n = this.o.node(id); if (!n) continue;
        const r = await this.o.transport.exec(n, 'vscode-requests').catch(() => null);
        if (!r || r.code !== 0) continue;
        let list: unknown; try { list = JSON.parse(r.stdout); } catch { continue; }
        for (const q of Array.isArray(list) ? list.slice(0, 20) : []) {
          if (!q || q.kind !== 'launch' || typeof q.pipeline !== 'string' || typeof q.task !== 'string') continue;
          const req: VsRequest = { kind: 'launch', pipeline: q.pipeline, task: q.task.slice(0, 8000), skip: Array.isArray(q.skip) ? q.skip.map(String).slice(0, 50) : undefined,
            ...(typeof q.repo === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(q.repo) && !q.repo.includes('..') ? { repo: q.repo } : {}) };
          try { await this.o.onRequest?.(id, req); } catch (e) { this.o.log(`VS Code sur ${id}: demande du chat Claude refusée (${(e as Error).message})`); }
        }
      }
    } finally { this.polling = false; }
  }

  private need(id: string): NodeConf { const n = this.o.node(id); if (!n) throw new Error('machine inconnue'); return n; }

  /** reqHost: l'en-tête Host de la page du hub (le lien prend la même adresse quand les relais sont publiés). */
  async status(id: string, reqHost?: string): Promise<VsStatus> {
    const n = this.need(id); const base = { node: id, installing: this.installing.has(id), error: this.errors.get(id) };
    const r = await this.o.transport.exec(n, 'vscode-status').catch((e: Error) => ({ code: -1, stdout: '', stderr: e.message }));
    let j: { installed?: boolean; running?: boolean; version?: string; token?: string; work?: string; repos?: unknown; claude?: boolean } = {};
    try { if (r.code === 0) j = JSON.parse(r.stdout); } catch { /* état illisible */ }
    if (r.code !== 0) return { ...base, installed: false, running: false, error: base.error ?? (r.stderr.trim().split('\n').pop() || 'machine injoignable') };
    let url: string | undefined;
    if (j.running && j.token && /^[a-f0-9]{16,128}$/.test(j.token)) url = `${this.relays.url((await this.tunnel(id)).port, reqHost)}/?tkn=${j.token}`;
    else this.close(id);
    this.watch(id, !!url);
    const repos = Array.isArray(j.repos) ? j.repos.filter((x): x is string => typeof x === 'string' && /^[\w.-]+$/.test(x)) : [];
    return { ...base, installed: !!j.installed, running: !!j.running, version: j.version, work: j.work, repos, claude: !!j.claude, url, focus: this.focuses.get(id) ?? null, skips: Object.fromEntries(this.skips) };
  }

  /** Téléchargement de VS Code sur la machine (en arrière-plan: plusieurs dizaines de Mo). */
  install(id: string): void {
    const n = this.need(id); if (this.installing.has(id)) return;
    if (!this.o.transport.spawn) throw new Error('ce transport ne permet pas l\'installation');
    this.installing.add(id); this.errors.delete(id); this.o.log(`VS Code sur ${id}: installation…`);
    const child = this.o.transport.spawn(n, 'vscode-install'); let out = '';
    const keep = (d: Buffer) => { out = (out + d.toString('utf8')).slice(-4000); };
    child.stdout?.on('data', keep); child.stderr?.on('data', keep); child.stdin?.end();
    const timer = setTimeout(() => child.kill('SIGTERM'), 20 * 60_000);
    child.on('close', (code) => {
      clearTimeout(timer); this.installing.delete(id);
      const last = out.trim().split('\n').pop() ?? '';
      if (code === 0) this.o.log(`VS Code sur ${id}: ${last || 'installé'}`);
      else { this.errors.set(id, last || `installation échouée (code ${code})`); this.o.log(`VS Code sur ${id}: échec de l'installation (${last})`); }
    });
  }

  async start(id: string, reqHost?: string): Promise<VsStatus> {
    const r = await this.o.transport.exec(this.need(id), 'vscode-start');
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'VS Code n\'a pas démarré');
    this.errors.delete(id); this.o.log(`VS Code sur ${id}: lancé`);
    return this.status(id, reqHost);
  }

  async stop(id: string): Promise<void> {
    this.close(id); this.watch(id, false);
    await this.o.transport.exec(this.need(id), 'vscode-stop');
    this.o.log(`VS Code sur ${id}: arrêté`);
  }

  /** Port stable par machine (port du hub + 1, + 2…, ou sa place dans la plage des relais) pour que VS Code retrouve ses
   *  onglets d'une fois sur l'autre (ils sont gardés par adresse). */
  private async tunnel(id: string): Promise<Tunnel> {
    const cur = this.tunnels.get(id); if (cur) return cur;
    const socks = new Set<Socket>();
    const server = createServer((sock) => {
      const n = this.o.node(id); if (!n || !this.o.transport.spawn) { sock.destroy(); return; }
      socks.add(sock);
      const child = this.o.transport.spawn(n, 'vscode-pipe');
      sock.pipe(child.stdin!); child.stdout!.pipe(sock);
      const end = () => { socks.delete(sock); sock.destroy(); if (child.exitCode === null) child.kill('SIGTERM'); };
      child.on('close', end); child.on('error', end); sock.on('close', end); sock.on('error', end);
      child.stdin!.on('error', () => {}); child.stderr?.resume();
    });
    const idx = Math.max(0, this.o.nodeIds().indexOf(id));
    const port = await this.relays.listen(server, { index: idx, port: this.o.basePort ? this.o.basePort + 1 + idx : undefined });
    const t = { server, port, socks }; this.tunnels.set(id, t);
    return t;
  }
  private close(id: string) {
    const t = this.tunnels.get(id); if (!t) return;
    this.tunnels.delete(id); for (const s of t.socks) s.destroy(); t.server.close();
  }
  stopAll() { for (const id of [...this.tunnels.keys()]) this.close(id); this.live.clear(); if (this.poller) { clearInterval(this.poller); this.poller = null; } }
}
