// Compte GitHub des machines, depuis l'interface du hub. Deux façons de se connecter:
//  - par code (« device flow » de gh, le client officiel): la machine affiche un code, tu l'entres sur github.com/login/device;
//  - par jeton (fine-grained conseillé, limité aux dépôts du projet), collé dans l'interface et transmis à la machine par stdin.
// Dans les deux cas le jeton reste sur la machine (~/.config/gh de l'utilisateur agent): le hub ne le garde pas, ne l'écrit
// pas au journal, et ne voit passer que le code à usage unique (ou le jeton collé, le temps de le transmettre).
import type { ChildProcess } from 'node:child_process';
import type { NodeConf } from './types.ts';
import type { Transport } from './transport.ts';
import { stripAnsi } from './claudelogin.ts';

export interface GhStatus { node: string; installed: boolean; version?: string; logged: boolean; login?: string; scopes?: string; error?: string; flow?: GhFlow | null }
export type GhPhase = 'starting' | 'code' | 'done' | 'failed' | 'cancelled';
export interface GhFlow { phase: GhPhase; code?: string; url?: string; login?: string; error?: string; startedAt: number }
export interface GhRepo { nameWithOwner: string; description?: string; isPrivate?: boolean; updatedAt?: string }
export interface GhOptions { transport: Transport; node: (id: string) => NodeConf | undefined; log: (m: string) => void; onChange?: (id: string) => void; codeTimeoutMs?: number }

const TOKEN_RE = /^(gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})$/;
const DEVICE_CODE = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/;
const lastLine = (s: string) => s.trim().split('\n').filter(Boolean).pop() ?? '';

export class GitHubs {
  private o: GhOptions;
  private flows = new Map<string, { st: GhFlow; child: ChildProcess; kill: NodeJS.Timeout }>();
  constructor(o: GhOptions) { this.o = o; }
  private need(id: string): NodeConf { const n = this.o.node(id); if (!n) throw new Error('machine inconnue'); return n; }

  async status(id: string): Promise<GhStatus> {
    const n = this.need(id); const flow = this.flows.get(id)?.st ?? null;
    const r = await this.o.transport.exec(n, 'github-status').catch((e: Error) => ({ code: -1, stdout: '', stderr: e.message }));
    let j: { installed?: boolean; version?: string; logged?: boolean; login?: string; scopes?: string } = {};
    try { if (r.code === 0) j = JSON.parse(r.stdout); } catch { /* état illisible */ }
    if (r.code !== 0) return { node: id, installed: false, logged: false, error: lastLine(r.stderr) || 'machine injoignable', flow };
    return { node: id, installed: !!j.installed, version: j.version || undefined, logged: !!j.logged, login: j.login || undefined, scopes: j.scopes || undefined, flow: flow ? { ...flow } : null };
  }

  /** Installe gh si besoin (archive officielle, empreinte SHA-256 vérifiée sur la machine). */
  private async ensureGh(n: NodeConf): Promise<void> {
    const r = await this.o.transport.exec(n, 'github-install', undefined);
    if (r.code !== 0) throw new Error(lastLine(r.stderr) || 'installation de gh impossible');
  }

  /** Connexion par code: attend que gh affiche le code, le renvoie; la suite (ton autorisation sur github.com) se fait en fond. */
  async login(id: string): Promise<GhFlow> {
    const n = this.need(id); if (!this.o.transport.spawn) throw new Error('ce transport ne permet pas la connexion par code');
    this.cancel(id, false);
    await this.ensureGh(n);
    const st: GhFlow = { phase: 'starting', startedAt: Date.now() };
    const child = this.o.transport.spawn(n, 'github-login'); child.stdin?.end();
    // le code d'appareil expire au bout de 15 minutes côté GitHub
    const s = { st, child, kill: setTimeout(() => this.cancel(id, false), 16 * 60_000) };
    this.flows.set(id, s);
    let buf = '';
    const onData = (d: Buffer) => {
      buf = (buf + stripAnsi(d.toString('utf8'))).slice(-16_000);
      if (st.phase === 'starting') { const m = DEVICE_CODE.exec(buf); if (m) { st.code = m[1]; st.url = 'https://github.com/login/device'; st.phase = 'code'; this.o.onChange?.(id); } }
    };
    child.stdout?.on('data', onData); child.stderr?.on('data', onData);
    child.on('error', (e) => { if (st.phase === 'starting' || st.phase === 'code') { st.phase = 'failed'; st.error = e.message; } });
    child.on('close', (code) => {
      clearTimeout(s.kill);
      if (st.phase === 'cancelled') return;
      const ok = /"ok":true/.exec(buf); const who = /"login":"([A-Za-z0-9-]*)"/.exec(buf)?.[1];
      if (code === 0 && ok) { st.phase = 'done'; st.login = who || undefined; st.code = undefined; this.o.log(`GitHub sur ${id}: connecté${who ? ` (${who})` : ''}`); }
      else { st.phase = 'failed'; st.error = /expired|expiré/i.test(buf) ? 'le code a expiré: recommence' : (lastLine(buf.replace(/"ok":true.*$/s, '')) || 'connexion GitHub non terminée'); this.o.log(`GitHub sur ${id}: connexion non terminée`); }
      this.o.onChange?.(id);
    });
    const t0 = Date.now();
    while (st.phase === 'starting' && Date.now() - t0 < (this.o.codeTimeoutMs ?? 30_000)) await new Promise(r => setTimeout(r, 100));
    if (st.phase === 'starting') { this.cancel(id, false); st.phase = 'failed'; st.error = 'gh n\'a pas affiché de code (GitHub injoignable depuis la machine ?)'; }
    return { ...st };
  }

  /** Annule une connexion par code: le gh de la machine est arrêté aussi (sinon une autorisation tardive connecterait le compte). */
  cancel(id: string, mark = true): void {
    const s = this.flows.get(id); if (!s) return;
    clearTimeout(s.kill);
    if (s.st.phase === 'starting' || s.st.phase === 'code') {
      s.st.phase = 'cancelled'; if (s.child.exitCode === null) s.child.kill('SIGTERM');
      const n = this.o.node(id);
      if (n) void this.o.transport.exec(n, 'github-cancel').catch(() => { /* machine injoignable: le code expire seul (15 min) */ });
    }
    if (!mark) this.flows.delete(id);
  }

  /** Connexion par jeton collé (transmis par stdin, jamais gardé ni journalisé par le hub). */
  async token(id: string, raw: string): Promise<{ login?: string }> {
    const n = this.need(id); const tok = String(raw ?? '').trim();
    if (!TOKEN_RE.test(tok)) throw new Error('jeton GitHub attendu (commence par github_pat_ ou ghp_)');
    await this.ensureGh(n);
    const r = await this.o.transport.exec(n, 'github-token', `${tok}\n`);
    if (r.code !== 0) throw new Error(lastLine(r.stderr) || 'GitHub a refusé ce jeton');
    const who = /"login":"([A-Za-z0-9-]*)"/.exec(r.stdout)?.[1];
    this.cancel(id, false); this.o.log(`GitHub sur ${id}: connecté par jeton${who ? ` (${who})` : ''}`); this.o.onChange?.(id);
    return { login: who || undefined };
  }

  async logout(id: string): Promise<void> {
    this.cancel(id, false);
    const r = await this.o.transport.exec(this.need(id), 'github-logout');
    if (r.code !== 0) throw new Error(lastLine(r.stderr) || 'déconnexion impossible');
    this.o.log(`GitHub sur ${id}: déconnecté`); this.o.onChange?.(id);
  }

  async repos(id: string): Promise<GhRepo[]> {
    const r = await this.o.transport.exec(this.need(id), 'github-repos');
    if (r.code !== 0) throw new Error(lastLine(r.stderr) || 'liste des dépôts indisponible');
    let list: unknown; try { list = JSON.parse(r.stdout); } catch { throw new Error('réponse de GitHub illisible'); }
    return (Array.isArray(list) ? list : []).filter((x): x is GhRepo => !!x && typeof x.nameWithOwner === 'string' && /^[\w.-]+\/[\w.-]+$/.test(x.nameWithOwner))
      .map(x => ({ nameWithOwner: x.nameWithOwner, description: typeof x.description === 'string' ? x.description.slice(0, 200) : '', isPrivate: !!x.isPrivate, updatedAt: x.updatedAt }));
  }

  stop() { for (const id of [...this.flows.keys()]) this.cancel(id, false); }
}
