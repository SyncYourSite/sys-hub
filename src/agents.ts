// Agents = rôles de Brains. Chaque rôle a ses consignes (roles/<rôle>.md, ajoutées au prompt système) et sa config
// (roles/<rôle>.json: skills de la bibliothèque, dépôts en plus qu'il peut lire). Les skills vivent dans
// global/claude/library/<skill>/ : ils ne sont PAS installés pour tous les agents, run.sh ne donne à une session que
// ceux de son rôle (--plugin-dir). Un skill d'Internet passe d'abord en quarantaine: le hub le télécharge, montre son
// contenu, et rien n'est installé tant qu'un humain ne l'a pas lu et validé.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { brainsLock, pushBrains } from './brainsgit.ts';

export const ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const SKILL_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LIMITS = { files: 200, bytes: 2_000_000, file: 512_000 };

export interface RoleConf { role: string; instructions: string; skills: string[]; repos: string[] }
export interface SkillInfo { name: string; description: string; files: number; bytes: number; source: { repo: string; commit: string; path: string } | null }

const rolesDir = (b: string) => join(b, 'global', 'claude', 'roles');
const libDir = (b: string) => join(b, 'global', 'claude', 'library');
const sharedDir = (b: string) => join(b, 'global', 'claude', 'skills');
export const AGENT_PATHS = ['global/claude/roles', 'global/claude/library'];

function readJson(f: string): any { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; } }
const strList = (v: unknown, re: RegExp) => (Array.isArray(v) ? [...new Set(v.map(String))].filter(x => re.test(x)) : []);

export function roleConfigs(b: string): RoleConf[] {
  const d = rolesDir(b); if (!existsSync(d)) return [];
  return readdirSync(d).filter(f => f.endsWith('.md') && ROLE_RE.test(f.slice(0, -3))).sort().map(f => {
    const role = f.slice(0, -3); const c = readJson(join(d, `${role}.json`));
    return { role, instructions: readFileSync(join(d, f), 'utf8'), skills: strList(c.skills, SKILL_RE), repos: strList(c.repos, REPO_RE) };
  });
}

/** description: du front matter d'un SKILL.md (ligne simple, entre guillemets ou bloc « > »). */
export function skillMeta(md: string): { name?: string; description: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md); if (!fm) return { description: '' };
  const lines = fm[1]!.split(/\r?\n/); const get = (k: string) => {
    const i = lines.findIndex(l => l.startsWith(`${k}:`)); if (i < 0) return undefined;
    let v = lines[i]!.slice(k.length + 1).trim();
    if (/^[>|][-+]?$/.test(v)) { const out: string[] = []; for (const l of lines.slice(i + 1)) { if (!/^\s/.test(l)) break; out.push(l.trim()); } v = out.join(' '); }
    return v.replace(/^(["'])(.*)\1$/, '$2');
  };
  return { name: get('name'), description: (get('description') ?? '').slice(0, 600) };
}

function walk(root: string, max = 5000): { rel: string; bytes: number; link: boolean }[] {
  const out: { rel: string; bytes: number; link: boolean }[] = [];
  const go = (d: string, depth: number) => {
    for (const e of readdirSync(d)) {
      if (e === '.git' || out.length >= max) continue;
      const p = join(d, e); const st = lstatSync(p);
      if (st.isSymbolicLink()) { out.push({ rel: relative(root, p), bytes: 0, link: true }); continue; }
      if (st.isDirectory()) { if (depth < 8) go(p, depth + 1); continue; }
      if (st.isFile()) out.push({ rel: relative(root, p), bytes: st.size, link: false });
    }
  };
  go(root, 0); return out;
}

export function listSkills(b: string): SkillInfo[] {
  const d = libDir(b); if (!existsSync(d)) return [];
  return readdirSync(d).filter(n => SKILL_RE.test(n) && existsSync(join(d, n, 'SKILL.md'))).sort().map(name => {
    const files = walk(join(d, name)).filter(f => f.rel !== '.source.json');
    const src = readJson(join(d, name, '.source.json'));
    return { name, description: skillMeta(readFileSync(join(d, name, 'SKILL.md'), 'utf8')).description, files: files.length, bytes: files.reduce((s, f) => s + f.bytes, 0), source: src.repo ? { repo: String(src.repo), commit: String(src.commit ?? ''), path: String(src.path ?? '') } : null };
  });
}
/** Skills installés pour TOUS les agents (global/claude/skills, copiés dans ~/.claude/skills par sync.sh). */
export function sharedSkills(b: string): string[] { const d = sharedDir(b); return existsSync(d) ? readdirSync(d).filter(n => existsSync(join(d, n, 'SKILL.md'))).sort() : []; }

export function saveRole(b: string, role: string, patch: { instructions?: string; skills?: string[]; repos?: string[] }, o: { create?: boolean } = {}): RoleConf {
  if (!ROLE_RE.test(role)) throw new Error('nom d\'agent invalide (minuscules, chiffres, - et _)');
  const d = rolesDir(b); const md = join(d, `${role}.md`);
  if (o.create ? existsSync(md) : !existsSync(md)) throw new Error(o.create ? `l'agent « ${role} » existe déjà` : `agent « ${role} » inconnu`);
  const cur = roleConfigs(b).find(r => r.role === role) ?? { role, instructions: '', skills: [], repos: [] };
  const lib = new Set(listSkills(b).map(s => s.name));
  const skills = patch.skills !== undefined ? strList(patch.skills, /.*/) : cur.skills;
  for (const s of skills) if (!SKILL_RE.test(s) || !lib.has(s)) throw new Error(`skill « ${s} » absent de la bibliothèque`);
  const repos = patch.repos !== undefined ? strList(patch.repos, /.*/) : cur.repos;
  for (const r of repos) if (!REPO_RE.test(r)) throw new Error(`dépôt « ${r} » invalide`);
  let text = patch.instructions !== undefined ? String(patch.instructions).replace(/\r\n/g, '\n') : cur.instructions;
  if (!text.trim()) throw new Error('les consignes de l\'agent ne peuvent pas être vides');
  if (text.length > 40_000) throw new Error('consignes trop longues (40 000 caractères max)');
  if (!text.endsWith('\n')) text += '\n';
  mkdirSync(d, { recursive: true });
  writeFileSync(md, text);
  writeFileSync(join(d, `${role}.json`), JSON.stringify({ skills, repos }, null, 2) + '\n');
  return { role, instructions: text, skills, repos };
}

// ---------- quarantaine: examiner un dépôt de skills avant de l'installer ----------
export interface Found { path: string; name: string; description: string; files: { rel: string; bytes: number }[]; bytes: number; skillMd: string; warnings: string[] }
export interface Quarantine { id: string; repo: string; commit: string; skills: Found[] }

/** « owner/repo », « https://github.com/owner/repo(.git) » ou « …/tree/<ref>/<chemin> ». Seulement GitHub en https. */
export function parseSkillUrl(u: string): { url: string; repo: string; ref?: string; sub?: string } {
  const s = u.trim().replace(/\/+$/, '');
  let m = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(s);
  if (m) return { url: `https://github.com/${m[1]}/${m[2]!.replace(/\.git$/, '')}`, repo: `${m[1]}/${m[2]!.replace(/\.git$/, '')}` };
  m = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:\/tree\/([A-Za-z0-9._\/-]{1,200}))?$/.exec(s);
  if (!m) throw new Error('adresse attendue : https://github.com/propriétaire/dépôt (ou propriétaire/dépôt)');
  const out: { url: string; repo: string; ref?: string; sub?: string } = { url: `https://github.com/${m[1]}/${m[2]}`, repo: `${m[1]}/${m[2]}` };
  if (m[3]) { const [ref, ...rest] = m[3].split('/'); out.ref = ref; if (rest.length) out.sub = rest.join('/'); }
  if (out.sub && out.sub.split('/').includes('..')) throw new Error('chemin invalide');
  return out;
}

/** La ligne utile d'une erreur git (« Permission denied… », « fatal: … »), pas la dernière ligne d'un paragraphe. */
const gitErr = (e: string) => { const ls = e.trim().split('\n').map(l => l.trim()).filter(Boolean); return (ls.find(l => /denied|fatal|error|rejected|not found|could not/i.test(l)) ?? ls.pop() ?? 'erreur git').slice(0, 240); };
function run(cmd: string, args: string[], o: { cwd?: string; timeoutMs?: number } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((res) => {
    const c = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), o.timeoutMs ?? 60_000);
    c.on('close', code => { clearTimeout(t); res({ code: code ?? 1, out, err }); });
    c.on('error', e => { clearTimeout(t); res({ code: 1, out, err: e.message }); });
  });
}

/** Télécharge le dépôt (clone superficiel, liens symboliques désactivés) et liste les skills qu'il contient. */
export async function fetchSkills(dataDir: string, input: string, o: { cloneUrl?: string } = {}): Promise<Quarantine> {
  const p = parseSkillUrl(input);
  const qroot = join(dataDir, 'quarantine'); mkdirSync(qroot, { recursive: true });
  for (const e of readdirSync(qroot)) { try { if (Date.now() - statSync(join(qroot, e)).mtimeMs > 86_400_000) rmSync(join(qroot, e), { recursive: true, force: true }); } catch { /* déjà parti */ } }
  const dir = mkdtempSync(join(qroot, 'q-')); const src = join(dir, 'src');
  const args = ['-c', 'core.symlinks=false', '-c', 'protocol.file.allow=user', 'clone', '--depth', '1', '--no-tags', '--single-branch', ...(p.ref ? ['--branch', p.ref] : []), o.cloneUrl ?? p.url, src];
  const r = await run('git', args, { timeoutMs: 90_000 });
  if (r.code !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`téléchargement impossible : ${gitErr(r.err)}`); }
  const commit = (await run('git', ['-C', src, 'rev-parse', '--short=12', 'HEAD'])).out.trim();
  const base = p.sub ? join(src, p.sub) : src;
  if (!base.startsWith(src) || !existsSync(base)) { rmSync(dir, { recursive: true, force: true }); throw new Error('chemin introuvable dans le dépôt'); }
  const all = walk(base);
  const skillDirs = all.filter(f => !f.link && (f.rel === 'SKILL.md' || f.rel.endsWith(`${sep}SKILL.md`))).map(f => f.rel.slice(0, -'SKILL.md'.length).replace(/[\\/]$/, ''));
  const skills: Found[] = skillDirs.slice(0, 30).map((rel) => {
    const d = join(base, rel); const md = readFileSync(join(d, 'SKILL.md'), 'utf8'); const meta = skillMeta(md);
    const files = walk(d).filter(f => !f.link); const links = walk(d).filter(f => f.link);
    const warnings: string[] = [];
    const scripts = files.filter(f => /\.(sh|bash|zsh|py|js|cjs|mjs|ts|cts|mts|rb|pl|php|ps1|bat|cmd|exe|bin|so|dylib)$/i.test(f.rel));
    if (scripts.length) warnings.push(`${scripts.length} fichier(s) exécutable(s) ou script(s) : ${scripts.slice(0, 6).map(f => f.rel).join(', ')}${scripts.length > 6 ? '…' : ''} — lis-les avant d'installer`);
    if (links.length) warnings.push(`${links.length} lien(s) symbolique(s) ignoré(s)`);
    const bytes = files.reduce((s, f) => s + f.bytes, 0);
    if (files.length > LIMITS.files || bytes > LIMITS.bytes || files.some(f => f.bytes > LIMITS.file)) warnings.push('trop gros pour la bibliothèque (200 fichiers, 2 Mo, 512 Ko par fichier au plus)');
    if (/curl\s[^\n]*\|\s*(ba)?sh|wget\s[^\n]*\|\s*(ba)?sh/i.test(md)) warnings.push('le SKILL.md demande de télécharger et exécuter un script (curl | sh)');
    const name = (meta.name && SKILL_RE.test(meta.name) ? meta.name : (rel.split(/[\\/]/).pop() || p.repo.split('/')[1]!).toLowerCase().replace(/[^a-z0-9_-]+/g, '-')).slice(0, 64);
    return { path: rel.split(sep).join('/'), name, description: meta.description, files: files.map(f => ({ rel: f.rel.split(sep).join('/'), bytes: f.bytes })), bytes, skillMd: md.slice(0, 60_000), warnings };
  });
  if (!skills.length) { rmSync(dir, { recursive: true, force: true }); throw new Error('aucun SKILL.md dans ce dépôt'); }
  const q: Quarantine = { id: dir.split(sep).pop()!, repo: p.repo, commit, skills };
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ...q, base: relative(dir, base) }));
  return q;
}

/** Copie un skill examiné dans la bibliothèque (fichiers ordinaires seulement, limites de taille). */
export function installSkill(b: string, dataDir: string, qid: string, path: string, name: string, o: { overwrite?: boolean } = {}): SkillInfo {
  if (!/^q-[A-Za-z0-9]{4,}$/.test(qid)) throw new Error('quarantaine inconnue');
  if (!SKILL_RE.test(name)) throw new Error('nom de skill invalide (minuscules, chiffres, - et _)');
  const dir = join(dataDir, 'quarantine', qid); const meta = readJson(join(dir, 'meta.json'));
  if (!meta.repo) throw new Error('quarantaine expirée : examine le dépôt à nouveau');
  const found = (meta.skills as Found[]).find(s => s.path === path); if (!found) throw new Error('skill introuvable dans cette quarantaine');
  const srcDir = join(dir, String(meta.base), path); if (!srcDir.startsWith(join(dir, 'src'))) throw new Error('chemin invalide');
  const files = walk(srcDir).filter(f => !f.link);
  const bytes = files.reduce((s, f) => s + f.bytes, 0);
  if (files.length > LIMITS.files || bytes > LIMITS.bytes || files.some(f => f.bytes > LIMITS.file)) throw new Error('skill trop gros pour la bibliothèque');
  const dest = join(libDir(b), name);
  if (existsSync(dest)) { if (!o.overwrite) throw new Error(`le skill « ${name} » existe déjà dans la bibliothèque`); rmSync(dest, { recursive: true, force: true }); }
  for (const f of files) { const to = join(dest, f.rel); mkdirSync(join(to, '..'), { recursive: true }); cpSync(join(srcDir, f.rel), to); }
  writeFileSync(join(dest, '.source.json'), JSON.stringify({ repo: meta.repo, commit: meta.commit, path, installed_at: new Date().toISOString(), reviewed_by: 'humain (interface du hub)' }, null, 2) + '\n');
  return listSkills(b).find(s => s.name === name)!;
}

export function removeSkill(b: string, name: string): void {
  if (!SKILL_RE.test(name)) throw new Error('nom de skill invalide');
  const users = roleConfigs(b).filter(r => r.skills.includes(name)).map(r => r.role);
  if (users.length) throw new Error(`encore utilisé par : ${users.join(', ')}`);
  const d = join(libDir(b), name); if (!existsSync(join(d, 'SKILL.md'))) throw new Error('skill inconnu');
  rmSync(d, { recursive: true, force: true });
}

/** Publie les changements d'agents: commit des seuls chemins des agents dans Brains, puis push (les machines synchronisent ensuite). */
export const publishAgents = (b: string, message: string): Promise<{ commit: string | null; pushed: boolean; error?: string }> => brainsLock(b, () => publishNow(b, message));
async function publishNow(b: string, message: string): Promise<{ commit: string | null; pushed: boolean; error?: string }> {
  if (!existsSync(join(b, '.git'))) return { commit: null, pushed: false, error: 'Brains n\'est pas un dépôt Git : change enregistré localement seulement' };
  const g = (...a: string[]) => run('git', ['-C', b, ...a], { timeoutMs: 45_000 });
  const paths = AGENT_PATHS.filter(p => existsSync(join(b, p)));
  await g('add', '-A', '--', ...paths);
  if ((await g('diff', '--cached', '--quiet', '--', ...paths)).code === 0) return { commit: null, pushed: true };
  const ident = (await g('config', 'user.email')).out.trim() ? [] : ['-c', 'user.name=sys-hub', '-c', 'user.email=sys-hub@localhost'];
  const c = await run('git', ['-C', b, ...ident, 'commit', '-q', '-m', message.slice(0, 200), '--', ...paths], { timeoutMs: 45_000 });
  if (c.code !== 0) return { commit: null, pushed: false, error: `commit : ${gitErr(c.err)}` };
  const commit = (await g('rev-parse', '--short', 'HEAD')).out.trim();
  const p = await pushBrains(b);
  return p.ok ? { commit, pushed: true } : { commit, pushed: false, error: `push vers Brains impossible (${p.error}) : les machines ne verront le changement qu'après un push` };
}
