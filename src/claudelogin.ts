// Connexion du compte Claude d'une machine, depuis l'interface: le hub lance `claude auth login` sur la machine (commande
// claude-login de entry.sh), montre le lien à l'humain, puis lui transmet le code que claude.ai affiche. Les jetons restent
// sur la machine (~/.claude de l'agent): le hub ne voit passer que ce code à usage unique, sans le garder ni l'écrire au journal.
import type { ChildProcess } from 'node:child_process';
import type { NodeConf } from './types.ts';
import type { Transport } from './transport.ts';

export type LoginPhase = 'starting' | 'url' | 'checking' | 'done' | 'failed' | 'cancelled';
export interface LoginState { node: string; phase: LoginPhase; url?: string; error?: string; startedAt: number }

const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g;
const URL_RE = /https:\/\/[^\s"'<>\x00-\x1f]+/g;
const CODE_RE = /^[A-Za-z0-9._~#=+/-]{8,4096}$/;
const MAX_BUF = 64 * 1024;

export const stripAnsi = (s: string) => s.replace(ANSI, '').replace(/\r/g, '');
/** Le lien de connexion: le premier https qui ressemble à une autorisation OAuth (sinon le premier https). */
export function loginUrl(out: string): string | undefined {
  const all = [...out.replace(/\x1b\]8;;/g, ' ').replace(ANSI, ' ').matchAll(URL_RE)].map(m => m[0].replace(/[).,;]+$/, ''));
  return all.find(u => /oauth|authorize/i.test(u)) ?? all[0];
}

export interface LoginOptions { transport: Transport; node: (id: string) => NodeConf | undefined; refresh: (id: string) => Promise<unknown>; log: (m: string) => void; onLoggedIn?: (id: string) => void; urlTimeoutMs?: number; codeTimeoutMs?: number }
interface Session { st: LoginState; child: ChildProcess; buf: string; code?: string; kill: NodeJS.Timeout; exited: Promise<number> }

export class ClaudeLogins {
  private m = new Map<string, Session>();
  private o: LoginOptions;
  constructor(o: LoginOptions) { this.o = o; }

  status(id: string): LoginState | null { return this.m.get(id)?.st ?? null; }

  /** Démarre (ou redémarre) la connexion et attend le lien. */
  async start(id: string): Promise<LoginState> {
    const node = this.o.node(id); if (!node) throw new Error('machine inconnue');
    if (!this.o.transport.spawn) throw new Error('ce transport ne permet pas la connexion interactive');
    this.cancel(id, false);
    const child = this.o.transport.spawn(node, 'claude-login');
    const st: LoginState = { node: id, phase: 'starting', startedAt: Date.now() };
    const exited = new Promise<number>(r => child.on('close', c => r(c ?? -1)));
    const s: Session = { st, child, buf: '', exited, kill: setTimeout(() => this.cancel(id, false), 10 * 60_000) };
    this.m.set(id, s);
    const onData = (d: Buffer) => { s.buf = (s.buf + d.toString('utf8')).slice(-MAX_BUF); if (st.phase === 'starting') { const u = loginUrl(s.buf); if (u) { st.url = u; st.phase = 'url'; } } };
    child.stdout?.on('data', onData); child.stderr?.on('data', onData);
    child.on('error', e => { if (st.phase === 'starting') { st.phase = 'failed'; st.error = e.message; } });
    void exited.then(code => {
      clearTimeout(s.kill);
      if (st.phase === 'starting' || st.phase === 'url') { st.phase = 'failed'; st.error = this.why(s, code) || 'la connexion s\'est arrêtée avant la fin'; }
    });
    const t0 = Date.now();
    while (st.phase === 'starting' && Date.now() - t0 < (this.o.urlTimeoutMs ?? 30_000)) await new Promise(r => setTimeout(r, 100));
    if (st.phase === 'starting') { this.cancel(id, false); st.phase = 'failed'; st.error = 'claude n\'a pas affiché de lien de connexion (délai dépassé)'; }
    this.o.log(`connexion Claude sur ${id}: ${st.phase === 'url' ? 'lien prêt' : `échec (${st.error})`}`);
    return { ...st };
  }

  /** Transmet le code affiché par claude.ai, attend la fin de `claude auth login`, puis relit l'état de la machine. */
  async code(id: string, raw: string): Promise<LoginState> {
    const s = this.m.get(id); if (!s || s.st.phase !== 'url') throw new Error('aucune connexion en attente de code sur cette machine: redemande un lien');
    const code = raw.trim();
    if (!CODE_RE.test(code) || !code.includes('#')) { s.st.error = 'Ce n\'est pas le code complet : copie-le en entier depuis la page Claude, avec le # au milieu.'; return { ...s.st }; }   // on peut recoller
    s.code = code; s.st.phase = 'checking'; delete s.st.error;
    const mark = s.buf.length;
    s.child.stdin?.write(`${code}\r`);
    // claude quitte (connexion faite ou refusée) ou redemande le code (format refusé): on attend l'un ou l'autre
    const fresh = () => { let t = stripAnsi(s.buf.slice(mark)); if (s.code) t = t.split(s.code).join(''); return t; };
    let watch: NodeJS.Timeout | undefined; let late: NodeJS.Timeout | undefined;
    const reprompt = new Promise<number>(r => {
      watch = setInterval(() => { if (s.child.exitCode !== null) clearInterval(watch); else if (/Paste code here/i.test(fresh())) { clearInterval(watch); r(-3); } }, 150);
    });
    const timeout = new Promise<number>(r => { late = setTimeout(() => r(-2), this.o.codeTimeoutMs ?? 90_000); });
    let code_: number;
    // la réponse arrivée, le délai et la surveillance s'arrêtent: sinon ils gardaient le hub (ou un test) en vie jusqu'à 90 s
    try { code_ = await Promise.race([s.exited, reprompt, timeout]); } finally { clearInterval(watch); clearTimeout(late); }
    if (code_ === -3) {
      const msg = this.why({ ...s, buf: s.buf.slice(mark) }, 0);
      s.st.phase = 'url'; s.st.error = /full code|including the #/i.test(msg) ? 'Claude dit que ce n\'est pas le code complet : copie-le en entier, avec le # au milieu, puis recolle-le.' : `Claude a refusé ce code${msg ? ` : ${msg}` : ''}. Recolle-le ou demande un nouveau lien.`;
      delete s.code; return { ...s.st };
    }
    if (code_ === -2) { this.cancel(id, false); s.st.phase = 'failed'; s.st.error = 'pas de réponse de claude après le code (délai dépassé)'; return { ...s.st }; }
    let health: any = null; try { health = await this.o.refresh(id); } catch { /* état relu au prochain contrôle */ }
    const ok = code_ === 0 && (!health || health.claude_auth?.loggedIn !== false);
    if (ok) { s.st.phase = 'done'; delete s.st.error; try { this.o.onLoggedIn?.(id); } catch { /* la suite de l'installation se relance à la main */ } } else { s.st.phase = 'failed'; const w = this.why(s, code_); s.st.error = /wasn't accepted|expired|already used/i.test(w) ? 'Claude n\'a pas accepté ce code (incomplet, expiré, déjà utilisé ou venant d\'une tentative précédente). Demande un nouveau lien et recommence.' : w.replace(/^Signing in…\s*·\s*/, '') || `claude a refusé le code (code ${code_})`; }
    delete s.code; s.buf = '';
    this.o.log(`connexion Claude sur ${id}: ${s.st.phase === 'done' ? 'connecté' : 'échec'}`);
    return { ...s.st };
  }

  cancel(id: string, mark = true): void {
    const s = this.m.get(id); if (!s) return;
    clearTimeout(s.kill);
    if (s.child.exitCode === null) { try { s.child.kill('SIGTERM'); } catch { /* déjà fini */ } }
    if (mark && !['done', 'failed'].includes(s.st.phase)) s.st.phase = 'cancelled';
    delete s.code; s.buf = '';
    if (mark) this.m.delete(id);
  }

  stop(): void { for (const id of [...this.m.keys()]) this.cancel(id); }

  /** Dernières lignes utiles de la sortie, sans le lien ni le code collé (jamais renvoyé ni journalisé). */
  private why(s: Session, code: number): string {
    let t = stripAnsi(s.buf); if (s.code) t = t.split(s.code).join('[code]');
    const lines = t.split('\n').map(l => l.replace(URL_RE, '[lien]').trim()).filter(l => l && !/^Paste code here|^Opening browser|browser didn't open|^\[lien\]$/i.test(l));
    const last = lines.slice(-3).join(' · ').slice(0, 300);
    return last || (code > 0 ? `code ${code}` : '');
  }
}
