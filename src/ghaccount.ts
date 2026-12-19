// Compte GitHub du HUB (page Connexions → « Compte GitHub du hub »): un jeton à lecture seule, pour lister tes dépôts
// dans « Ajouter un projet » sans machine connectée. C'est le seul jeton GitHub que le hub garde: dans ses données
// (fichier 600), jamais renvoyé à la page ni écrit dans les journaux. Les machines clonent et poussent toujours avec
// LEUR propre accès (compte connecté sur la machine ou clé de déploiement): ce jeton ne quitte jamais le hub.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GhRepo } from './github.ts';

const TOKEN_RE = /^(gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})$/;
interface Stored { token: string; login: string; name: string | null; kind: 'fine-grained' | 'classic' | 'autre'; scopes: string | null; expires: string | null; at: number }
export interface GhAccountStatus { connected: boolean; login?: string; name?: string | null; kind?: Stored['kind']; scopes?: string | null; expires?: string | null; at?: number; warning?: string; error?: string }

export class GitHubAccount {
  private file: string; private api: string; private log: (m: string) => void;
  private cache: { at: number; repos: GhRepo[] } | null = null; private lastError = '';
  constructor(o: { data: string; log: (m: string) => void; api?: string }) {
    this.file = join(o.data, 'github', 'hub.json'); this.log = o.log;
    this.api = (o.api ?? process.env.HUB_GITHUB_API ?? 'https://api.github.com').replace(/\/+$/, '');
  }
  private read(): Stored | null { try { const j = JSON.parse(readFileSync(this.file, 'utf8')); return TOKEN_RE.test(j.token) ? j : null; } catch { return null; } }
  private kindOf(t: string): Stored['kind'] { return t.startsWith('github_pat_') ? 'fine-grained' : t.startsWith('ghp_') ? 'classic' : 'autre'; }
  /** Un jeton qui peut écrire (classique avec « repo », « delete_repo »…): on le dit, sans le refuser. */
  private warningOf(s: Pick<Stored, 'kind' | 'scopes'>) {
    if (s.kind !== 'classic' || !s.scopes) return undefined;
    const w = s.scopes.split(',').map(x => x.trim()).filter(x => /^(repo|public_repo|delete_repo|admin:|write:|workflow)/.test(x));
    return w.length ? `Ce jeton classique peut écrire (${w.join(', ')}) : le hub n'en a besoin que pour lire. Préfère un jeton fine-grained sans droit en plus.` : undefined;
  }
  private async gh(token: string, path: string) {
    const r = await fetch(`${this.api}${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'sys-hub' }, signal: AbortSignal.timeout(15_000) })
      .catch((e: Error) => { throw new Error(`GitHub injoignable depuis le hub (${e.name === 'TimeoutError' ? 'délai dépassé' : e.message})`); });
    if (r.status === 401) throw new Error('GitHub refuse ce jeton (expiré, révoqué ou mal copié)');
    if (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0') throw new Error('limite d\'appels GitHub atteinte : réessaie dans quelques minutes');
    if (!r.ok) throw new Error(`GitHub a répondu ${r.status}`);
    return r;
  }

  status(): GhAccountStatus {
    const s = this.read(); if (!s) return { connected: false, ...(this.lastError ? { error: this.lastError } : {}) };
    return { connected: true, login: s.login, name: s.name, kind: s.kind, scopes: s.scopes, expires: s.expires, at: s.at, warning: this.warningOf(s), ...(this.lastError ? { error: this.lastError } : {}) };
  }
  /** Vérifie le jeton auprès de GitHub (son compte), puis le garde. Rien n'est gardé s'il est refusé. */
  async connect(token: string): Promise<GhAccountStatus> {
    const t = token.trim();
    if (!TOKEN_RE.test(t)) throw new Error('jeton invalide : colle un jeton GitHub (github_pat_… ou ghp_…)');
    const r = await this.gh(t, '/user'); const u = await r.json() as { login?: string; name?: string | null };
    if (!u.login) throw new Error('réponse de GitHub illisible');
    const s: Stored = { token: t, login: u.login, name: u.name ?? null, kind: this.kindOf(t), scopes: r.headers.get('x-oauth-scopes'), expires: r.headers.get('github-authentication-token-expiration'), at: Date.now() };
    mkdirSync(join(this.file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify(s), { mode: 0o600 });
    this.cache = null; this.lastError = '';
    this.log(`GitHub : compte ${s.login} connecté au hub (jeton ${s.kind})`);
    return this.status();
  }
  disconnect() {
    const s = this.read(); if (existsSync(this.file)) rmSync(this.file, { force: true });
    this.cache = null; this.lastError = '';
    if (s) this.log(`GitHub : compte ${s.login} déconnecté du hub (pense à révoquer le jeton sur github.com)`);
  }
  /** Tes dépôts (les plus récents d'abord, 500 au plus), gardés une minute. */
  async repos(refresh = false): Promise<GhRepo[]> {
    const s = this.read(); if (!s) throw new Error('aucun compte GitHub connecté au hub');
    if (!refresh && this.cache && Date.now() - this.cache.at < 60_000) return this.cache.repos;
    const out: GhRepo[] = [];
    try {
      for (let page = 1; page <= 5; page++) {
        const r = await this.gh(s.token, `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`);
        const list = await r.json() as { full_name: string; description: string | null; private: boolean; pushed_at?: string; updated_at?: string; archived?: boolean }[];
        for (const x of list) if (x && typeof x.full_name === 'string' && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(x.full_name))
          out.push({ nameWithOwner: x.full_name, description: x.description ?? undefined, isPrivate: !!x.private, updatedAt: x.pushed_at ?? x.updated_at, ...(x.archived ? { archived: true } : {}) } as GhRepo);
        if (list.length < 100) break;
      }
      this.lastError = '';
    } catch (e) { this.lastError = (e as Error).message; throw e; }
    this.cache = { at: Date.now(), repos: out };
    return out;
  }
}
