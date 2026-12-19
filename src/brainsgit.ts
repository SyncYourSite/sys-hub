// Modifications des Brains faites à la main (Obsidian, éditeur…): les voir, les relire (diff), les publier (commit + push:
// les machines les reçoivent ensuite) ou les annuler. Rien n'est publié sans ton clic: c'est la relecture humaine.
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { execFile } from 'node:child_process';

/** byHub: écrit par le hub lui-même (journal des sessions), pas une modification à relire: proposé non coché. */
export interface BrainsChange { path: string; state: 'modifié' | 'nouveau' | 'supprimé' | 'renommé'; from?: string; byHub?: boolean }
const IGNORED = /^(\.obsidian|\.trash)\//;
const BY_HUB = /^projects\/[^/]+\/journal\//;

const git = (b: string, args: string[], timeoutMs = 45_000) => new Promise<{ code: number; out: string; err: string }>((ok) => {
  execFile('git', ['-C', b, ...args], { timeout: timeoutMs, maxBuffer: 8 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    (e, out, err) => ok({ code: e ? (typeof (e as any).code === 'number' ? (e as any).code : 1) : 0, out: String(out), err: String(err) }));
});
const errOf = (s: string) => s.trim().split('\n').filter(Boolean).pop()?.slice(0, 300) ?? 'erreur git';

export async function brainsChanges(b: string): Promise<BrainsChange[]> {
  if (!existsSync(join(b, '.git'))) return [];
  const r = await git(b, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (r.code !== 0) throw new Error(`git status: ${errOf(r.err)}`);
  const parts = r.out.split('\0'); const out: BrainsChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]; if (!e || e.length < 4) continue;
    const xy = e.slice(0, 2); const path = e.slice(3);
    if (xy[0] === 'R' || xy[1] === 'R') { const from = parts[++i]; if (!IGNORED.test(path)) out.push({ path, state: 'renommé', from }); continue; }
    if (IGNORED.test(path)) continue;
    out.push({ path, state: xy === '??' || xy.includes('A') ? 'nouveau' : xy.includes('D') ? 'supprimé' : 'modifié' });
  }
  for (const c of out) if (BY_HUB.test(c.path)) c.byHub = true;
  return out.sort((a, c) => a.path.localeCompare(c.path));
}

/** Un chemin des modifications en cours (jamais un chemin libre: pas de « .. », pas de .git). Un dossier qui n'existe plus
 *  (projet supprimé: « projects/<p> ») vaut pour tout ce qui a disparu dessous, en un seul chemin. */
function pick(b: string, changes: BrainsChange[], path: string): BrainsChange {
  const p = normalize(String(path ?? '')).replace(/\/+$/, '');
  if (!p || p === '.' || p.startsWith('..') || p.startsWith('/') || p.split('/').includes('.git')) throw new Error('chemin invalide');
  const c = changes.find(x => x.path === p); if (c) return c;
  if (!existsSync(join(b, p)) && changes.some(x => x.path.startsWith(`${p}/`))) return { path: p, state: 'supprimé' };
  throw new Error('ce fichier n\'a pas de modification en cours');
}
async function checked(b: string, path: string): Promise<BrainsChange> { return pick(b, await brainsChanges(b), path); }

export async function brainsDiff(b: string, path: string): Promise<{ path: string; state: string; diff: string }> {
  const c = await checked(b, path);
  if (c.state === 'nouveau') {
    const f = join(b, c.path); const size = statSync(f).size;
    const txt = size > 200_000 ? '(fichier trop gros pour être affiché)' : readFileSync(f, 'utf8');
    return { path: c.path, state: c.state, diff: txt.split('\n').map(l => `+${l}`).join('\n') };
  }
  const r = await git(b, ['diff', '--no-color', 'HEAD', '--', ...(c.from ? [c.from] : []), c.path]);
  if (r.code !== 0) throw new Error(`git diff: ${errOf(r.err)}`);
  return { path: c.path, state: c.state, diff: r.out.length > 200_000 ? `${r.out.slice(0, 200_000)}\n… (coupé)` : r.out };
}

/** Publie les fichiers choisis: commit (seulement eux) puis push vers le dépôt des Brains. */
export async function publishBrains(b: string, paths: string[], message: string): Promise<{ commit: string | null; pushed: boolean; error?: string }> {
  if (!existsSync(join(b, '.git'))) throw new Error('Brains n\'est pas un dépôt Git');
  if (!Array.isArray(paths) || !paths.length) throw new Error('aucun fichier choisi');
  const list: string[] = []; const changes = await brainsChanges(b);   // un seul « git status » pour tous les chemins
  for (const p of paths.slice(0, 500)) { const c = pick(b, changes, p); list.push(c.path); if (c.from) list.push(c.from); }
  const add = await git(b, ['add', '-A', '--', ...list]); if (add.code !== 0) throw new Error(`git add: ${errOf(add.err)}`);
  const ident = (await git(b, ['config', 'user.email'])).out.trim() ? [] : ['-c', 'user.name=sys-hub', '-c', 'user.email=sys-hub@localhost'];
  const msg = String(message ?? '').trim().slice(0, 200) || 'Brains : modifications relues dans le hub';
  const c = await git(b, [...ident, 'commit', '-q', '-m', msg, '--', ...list]);
  if (c.code !== 0) return { commit: null, pushed: false, error: `commit : ${errOf(c.err || c.out)}` };
  const commit = (await git(b, ['rev-parse', '--short', 'HEAD'])).out.trim();
  const remote = (await git(b, ['remote'])).out.trim();
  if (!remote) return { commit, pushed: false, error: 'pas de dépôt distant : enregistré dans les Brains du hub seulement' };
  const p = await git(b, ['push', '-q', 'origin', 'HEAD:main']);
  return p.code === 0 ? { commit, pushed: true } : { commit, pushed: false, error: `push impossible (${errOf(p.err)}) : les machines ne verront le changement qu'après un push` };
}

/** Annule la modification d'un fichier (retour à la version publiée; un nouveau fichier est supprimé). */
export async function revertBrains(b: string, path: string): Promise<void> {
  const c = await checked(b, path);
  if (c.state === 'nouveau') { rmSync(join(b, c.path), { force: true }); await git(b, ['rm', '-q', '--cached', '--ignore-unmatch', '--', c.path]); return; }
  const r = await git(b, ['checkout', 'HEAD', '--', ...(c.from ? [c.from] : []), c.path]);
  if (r.code !== 0) throw new Error(`annulation impossible: ${errOf(r.err)}`);
  if (c.from) { rmSync(join(b, c.path), { force: true }); await git(b, ['rm', '-q', '--cached', '--ignore-unmatch', '--', c.path]); }
}
