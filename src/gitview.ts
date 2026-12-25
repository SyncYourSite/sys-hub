// Git d'un projet pour l'interface: arbre des branches et commits, diff d'une branche, nouvelle branche pour une tâche,
// push, pull request, commit dans l'espace d'un agent. Tout passe par les commandes fixes des serveurs (node/git.sh,
// run.sh commit): le hub ne garde aucun dépôt ni identifiant Git. Chaque branche est reliée à sa tâche et à l'agent qui
// y travaille, pour que l'arbre dise « Dev 1 travaille ici sur MS-4 ».
import type { Transport } from './transport.ts';
import type { NodeConf, RunRow } from './types.ts';
import type { Db } from './db.ts';
import { PROJECT_RE } from './projectconf.ts';

/** Copie locale d'une branche sur un serveur (les agents committent sur le serveur où ils tournent). */
export interface GitCopy { node: string; sha: string; at: number; ahead: number; behind: number }
/** Une branche, locale et/ou sur origin. sha / at / subject: la copie locale quand il y en a une, sinon celle d'origin.
 *  ahead / behind: la copie locale par rapport à origin/<même nom>, sinon (pas sur origin) ses commits sur aucune branche
 *  d'origin. remoteSha: sa position sur origin. node: le serveur de la copie locale montrée. copies: plusieurs serveurs
 *  l'ont en local (chaque copie, la montrée comprise). */
export interface GitBranch { name: string; local: boolean; remote: boolean; sha: string; at: number; subject: string; ahead: number; behind: number; base: boolean;
  remoteSha?: string; node?: string; copies?: GitCopy[] }
/** pushed: le commit est sur origin. nodes: pas encore poussé, les serveurs qui l'ont. */
export interface GitCommit { sha: string; parents: string[]; author: string; at: number; subject: string; pushed: boolean; nodes?: string[] }
/** node: le serveur de référence; nodes: les serveurs lus (leurs arbres fusionnés). */
export interface GitGraph { node: string; nodes: string[]; base: string; warn: string | null; branches: GitBranch[]; commits: GitCommit[]; at: number;
  /** La branche par défaut du dépôt sur origin (« origin/dev »), quand git.sh la dit. */
  default?: string }
/** Les branches d'origin d'un dépôt et sa branche par défaut (choix de la branche de base). */
export interface BranchList { repo: string; node: string; default: string | null; branches: string[]; warn: string | null }

/** Une branche que la suppression de sa tâche emporterait, dans un dépôt (git.sh drop-check, toutes les machines réunies).
 *  local: les machines qui en ont une copie; commits: son travail absent de la branche de base; dirty: fichiers pas commités
 *  dans ses espaces de travail; pr: open (la sienne est ouverte), target (une autre la vise), merged (tout est fusionné),
 *  unknown (GitHub ne répond pas); why: ce qui empêche de la supprimer sur une machine. */
export interface DropInfo { branch: string; remote: boolean; local: string[]; commits: number; dirty: number; pr: 'none' | 'open' | 'target' | 'merged' | 'unknown'; url: string | null; why: string | null }
/** nodes: les machines qui ont répondu, dans l'ordre où leur demander la suppression; missed: celles dont la copie restera. */
export interface DropCheck { list: DropInfo[]; nodes: string[]; missed: string[] }
/** left: machines où une copie reste (injoignable, encore utilisée). sha: son dernier commit, pour la retrouver. */
export interface DropDone { branch: string; deleted: boolean; sha: string | null; why: string | null; left: string[] }

const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;
/** Un nom de branche que Git accepte (et sans option ni remontée de dossier), qui ne masque aucune référence: pas de
 *  « origin/… », « refs/… », « remotes/… » ni de « HEAD » (une branche locale origin/main cacherait la vraie). */
export const okBranch = (b: string) => BRANCH_RE.test(b) && !b.includes('..') && !b.includes('//') && !b.endsWith('/') && !b.endsWith('.lock') && !b.includes('/.') && !b.endsWith('.')
  && !/^(origin|refs|remotes)\//.test(b) && !b.split('/').includes('HEAD');
const lastLine = (s: string) => s.trim().split('\n').filter(Boolean).pop() ?? '';
/** Au plus n caractères, comptés en points de code: jamais la moitié d'un emoji (même compte que jq côté serveur). */
const cut = (s: string, n: number) => Array.from(s).slice(0, n).join('');
// limites de node/git.sh: patch coupé à 600 000 octets, liste coupée à 400 fichiers (git.sh en envoie 401 pour le dire)
const PATCH_MAX = 600_000, FILES_MAX = 400;

interface Tip { sha: string; at: number; subject: string }
interface LocalTip extends Tip { ahead: number; behind: number }
/** Ce qu'un serveur a répondu. unpushed: « #unpushed » de git.sh tel quel (null avec un ancien git.sh); origin: « #origin »,
 *  les commits de l'arbre où pointe une branche d'origin, toutes (null avec un ancien git.sh); un: les commits de l'arbre
 *  pas encore poussés (unpushedOf), d'où vient aussi l'avance d'une branche absente d'origin (aheadIn). */
interface RawGraph { base: string; def?: string; warn: string | null; fetched: number | null; names: string[]; locals: Map<string, LocalTip>; remotes: Map<string, Tip>; commits: Omit<GitCommit, 'pushed'>[];
  unpushed: Set<string> | null; origin: Set<string> | null; un: Set<string> }
// au plus ce nombre de commits dans l'arbre, comme git.sh (git log -n 160): plusieurs serveurs fusionnés n'en font pas plus
const COMMITS_MAX = 160;
// « #unpushed » de git.sh: 500 commits au plus (git rev-list --max-count=500). Plein: la liste est peut-être coupée
const UNPUSHED_MAX = 500;
// un serveur parmi plusieurs qui ne répond pas dans ce délai est signalé; les autres sont montrés sans l'attendre
const GRAPH_WAIT_MS = 40_000;

function parseRaw(out: string): RawGraph {
  let section = ''; let base = 'origin/main'; let def: string | undefined; let warn: string | null = null; let fetched: number | null = null;
  const names: string[] = []; const locals = new Map<string, LocalTip>(); const remotes = new Map<string, Tip>();
  const commits: RawGraph['commits'] = []; let unpushed: Set<string> | null = null; let origin: Set<string> | null = null;
  for (const line of out.split('\n')) {
    if (!line) continue;
    if (line.startsWith('#base ')) { base = line.slice(6).trim(); continue; }
    if (line.startsWith('#default ')) { def = line.slice(9).trim(); continue; }
    if (line.startsWith('#warn ')) { warn = line.slice(6).trim(); continue; }
    if (line.startsWith('#fetched ')) { const t = Number(line.slice(9)); if (Number.isFinite(t) && t > 0) fetched = t * 1000; continue; }
    if (line === '#branches' || line === '#commits' || line === '#unpushed' || line === '#origin') {
      section = line.slice(1); if (section === 'unpushed') unpushed ??= new Set(); if (section === 'origin') origin ??= new Set(); continue;
    }
    if (section === 'unpushed' || section === 'origin') { if (/^[0-9a-f]{40,64}$/.test(line)) (section === 'origin' ? origin : unpushed)!.add(line); continue; }
    const f = line.split('\t');
    if (section === 'branches' && f.length >= 5) {
      const [ref, sha, at, track] = f; const subject = f.slice(4).join('\t');
      const local = ref!.startsWith('refs/heads/'); const name = ref!.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\/origin\//, '');
      if (!local && !ref!.startsWith('refs/remotes/origin/')) continue;
      if (name === 'HEAD') continue;
      if (!locals.has(name) && !remotes.has(name)) names.push(name);
      const tip = { sha: sha!, at: Number(at) * 1000, subject };
      // « [ahead 2, behind 1] »: git.sh le calcule sur origin/<même nom> (un ancien git.sh donnait le suivi réglé)
      if (local) { const a = /ahead (\d+)/.exec(track ?? ''); const b = /behind (\d+)/.exec(track ?? ''); locals.set(name, { ...tip, ahead: a ? Number(a[1]) : 0, behind: b ? Number(b[1]) : 0 }); }
      else remotes.set(name, tip);
    } else if (section === 'commits' && f.length >= 5) {
      commits.push({ sha: f[0]!, parents: f[1] ? f[1].split(' ').filter(Boolean) : [], author: f[2]!, at: Number(f[3]) * 1000, subject: f.slice(4).join('\t') });
    }
  }
  const r: RawGraph = { base, ...(def ? { def } : {}), warn, fetched, names, locals, remotes, commits, unpushed, origin, un: new Set() };
  r.un = unpushedOf(r);
  // ↑n / ↓n de git.sh (git rev-list): comptés en trop quand les dates des commits ne suivent pas l'histoire (git s'arrête
  // avant d'atteindre un vieux commit daté plus tard, comme pour #unpushed). Recomptés dans l'arbre quand il contient
  // tout ce qu'il faut, jamais à la hausse: une branche absente d'origin, ses commits pas encore poussés (aheadIn); une
  // branche sur origin, ses commits que sa copie d'origin n'a pas, et inversement (onlyFrom). Un git.sh récent seulement
  // (« #unpushed »): un ancien comptait sur le suivi réglé, pas sur origin/<même nom>
  if (unpushed) {
    const parents = new Map(commits.map(c => [c.sha, c.parents]));
    const lower = (t: LocalTip, k: 'ahead' | 'behind', n: number | null) => { if (n !== null && n < t[k]) t[k] = n; };
    for (const [name, t] of locals) {
      const o = remotes.get(name);
      if (!o) { if (t.ahead > 0) lower(t, 'ahead', aheadIn(r, parents, t.sha)); continue; }
      if (t.ahead > 0) lower(t, 'ahead', onlyFrom(parents, t.sha, o.sha));
      if (t.behind > 0) lower(t, 'behind', onlyFrom(parents, o.sha, t.sha));
    }
  }
  return r;
}

/** Les commits qu'atteint a et pas b, comptés dans l'arbre lu, ou null quand a en atteint au-delà (160 commits): on ne
 *  sait pas alors si b les atteint aussi. a et b sont des branches que lit « git log »: en ordre topologique, elles
 *  n'atteignent un commit de l'arbre que par des commits de l'arbre (une branche hors de l'arbre n'en atteint aucun). */
function onlyFrom(parents: Map<string, string[]>, a: string, b: string): number | null {
  const fromB = new Set<string>(); const st = [b];
  while (st.length) { const s = st.pop()!; const ps = parents.get(s); if (!ps || fromB.has(s)) continue; fromB.add(s); st.push(...ps); }
  const seen = new Set<string>(); st.push(a);
  while (st.length) {
    const s = st.pop()!; if (seen.has(s) || fromB.has(s)) continue;
    const ps = parents.get(s); if (!ps) return null;
    seen.add(s); st.push(...ps);
  }
  return seen.size;
}

/** Les commits pas encore poussés (un) qu'atteint tip, ou null quand l'arbre lu (160 commits) ne permet pas de le dire.
 *  Un commit poussé arrête la marche (ses ancêtres le sont aussi); hors de l'arbre, un commit que git ne dit pas « pas
 *  encore poussé » l'est (git ne se trompe qu'en trop), sauf quand sa liste est coupée (500). */
function aheadIn(r: RawGraph, parents: Map<string, string[]>, tip: string): number | null {
  const seen = new Set<string>(); const st = [tip]; const all = !!r.unpushed && r.unpushed.size < UNPUSHED_MAX;
  while (st.length) {
    const s = st.pop()!; if (seen.has(s)) continue;
    const ps = parents.get(s);
    if (!ps) { if (all && !r.unpushed!.has(s)) continue; return null; }
    if (!r.un.has(s)) continue;
    seen.add(s); st.push(...ps);
  }
  return seen.size;
}

/** Les commits pas encore poussés d'un serveur, ceux de l'arbre: aucune branche d'origin ne les atteint. Dans l'ordre
 *  topologique, tous les descendants d'un commit lu sont lus aussi: partie de chaque branche d'origin de l'arbre
 *  (« #origin »), la marche est exacte. Un git.sh sans « #origin » ne donne que les 60 branches listées: une branche
 *  d'origin au-delà ferait croire ses commits pas encore poussés; « #unpushed » corrige alors (on garde le commun),
 *  seulement quand la liste est complète: « git rev-list --not » ne se trompe qu'en trop (dates des commits qui ne
 *  suivent pas l'histoire), mais coupée à 500 (les plus récents par date), il y manque des commits de l'arbre pas encore
 *  poussés, qu'elle ferait passer pour poussés. Ancien git.sh (sans « #unpushed »): la fenêtre seule. */
function unpushedOf(r: RawGraph): Set<string> {
  const parents = new Map(r.commits.map(c => [c.sha, c.parents])); const seen = new Set<string>();
  const stack = [...r.remotes.values()].map(t => t.sha).concat([...(r.origin ?? [])]);
  while (stack.length) { const s = stack.pop()!; const ps = parents.get(s); if (!ps || seen.has(s)) continue; seen.add(s); stack.push(...ps); }
  const list = !r.origin && r.unpushed && r.unpushed.size < UNPUSHED_MAX ? r.unpushed : null;
  return new Set(r.commits.filter(c => !seen.has(c.sha) && (!list || list.has(c.sha))).map(c => c.sha));
}

/** L'ordre de « git log --topo-order » pour des commits venus de plusieurs serveurs: jamais un parent avant ses enfants,
 *  une ligne d'histoire à la fois (pointes par date, puis une pile: après une fusion, la branche fusionnée d'abord). */
function topoOrder<T extends { sha: string; parents: string[]; at: number }>(commits: T[]): T[] {
  const by = new Map(commits.map(c => [c.sha, c])); const indeg = new Map(commits.map(c => [c.sha, 1]));
  for (const c of commits) for (const p of c.parents) { const n = indeg.get(p); if (n) indeg.set(p, n + 1); }
  const stack = [...commits].sort((a, b) => b.at - a.at).filter(c => indeg.get(c.sha) === 1).reverse();
  const out: T[] = [];
  while (stack.length) {
    const c = stack.pop()!; out.push(c);
    for (const p of c.parents) { const n = indeg.get(p); if (!n) continue; indeg.set(p, n - 1); if (n - 1 === 1) stack.push(by.get(p)!); }
  }
  return out;
}

/** Les réponses d'un ou plusieurs serveurs (la référence d'abord) → un seul arbre.
 *  - origin: chez les serveurs dont le fetch vient de réussir (le plus récent prime), sinon chez le premier;
 *  - une branche locale: la copie qui a du travail pas encore poussé (la plus récente), sinon celle qui est où est origin,
 *    sinon la plus récente; node = son serveur, copies = toutes quand plusieurs serveurs l'ont;
 *  - commits: l'union (ordre topologique refait); pas encore poussé quand un serveur l'a sur une branche locale et
 *    qu'aucun serveur à jour ne le voit sur origin. */
function combine(parts: { node: string; raw: RawGraph }[], extra: string[] = []): Omit<GitGraph, 'at'> {
  const first = parts[0]!; const multi = parts.length > 1 || extra.length > 0;
  const fresh = parts.filter(p => !p.raw.warn);
  const originOf = (fresh.length ? fresh : [first]).map((p, i) => ({ p, i })).sort((a, b) => (b.p.raw.fetched ?? 0) - (a.p.raw.fetched ?? 0) || a.i - b.i).map(x => x.p);
  const remotes = new Map<string, Tip>();
  for (const p of originOf) for (const [n, t] of p.raw.remotes) if (!remotes.has(n)) remotes.set(n, t);
  const copies = new Map<string, (LocalTip & { node: string })[]>();
  for (const p of parts) for (const [n, t] of p.raw.locals) copies.set(n, [...(copies.get(n) ?? []), { ...t, node: p.node }]);
  const names: string[] = [];
  for (const p of parts) for (const n of p.raw.names) if ((copies.has(n) || remotes.has(n)) && !names.includes(n)) names.push(n);
  const baseName = first.raw.base.replace(/^origin\//, '');
  const branches: GitBranch[] = names.map(name => {
    const cs = copies.get(name) ?? []; const r = remotes.get(name);
    const score = (c: LocalTip) => (c.ahead > 0 ? 2 : 0) + (r && c.sha === r.sha ? 1 : 0);
    const l = [...cs].sort((a, b) => score(b) - score(a) || b.at - a.at)[0]; const top = (l ?? r)!;
    const b: GitBranch = { name, local: !!l, remote: !!r, sha: top.sha, at: top.at, subject: top.subject, ahead: l?.ahead ?? 0, behind: l?.behind ?? 0, base: name === baseName };
    if (r) b.remoteSha = r.sha;
    if (l) b.node = l.node;
    if (cs.length > 1) b.copies = cs.map(c => ({ node: c.node, sha: c.sha, at: c.at, ahead: c.ahead, behind: c.behind }));
    return b;
  }).sort((a, b) => (a.base ? -1 : b.base ? 1 : b.at - a.at));
  // commits: « sur une branche locale » (local) ou « sur origin » (vu par un serveur dont le fetch vient de réussir)
  const by = new Map<string, Omit<GitCommit, 'pushed'>>(); const localOn = new Map<string, string[]>(); const onOrigin = new Set<string>();
  for (const p of parts) {
    const un = p.raw.un;
    for (const c of p.raw.commits) { if (!by.has(c.sha)) by.set(c.sha, c); if (!un.has(c.sha) && !p.raw.warn) onOrigin.add(c.sha); }
    for (const s of un) localOn.set(s, [...(localOn.get(s) ?? []), p.node]);
  }
  const list = parts.length > 1 ? topoOrder([...by.values()]).slice(0, COMMITS_MAX) : [...by.values()];
  const commits: GitCommit[] = list.map(c => {
    const on = onOrigin.has(c.sha) ? undefined : localOn.get(c.sha);
    return on ? { ...c, pushed: false, nodes: on } : { ...c, pushed: true };
  });
  const warns = [...parts.filter(p => p.raw.warn).map(p => (multi ? `${p.node} : ${p.raw.warn}` : p.raw.warn!)), ...extra];
  const def = parts.find(p => p.raw.def)?.raw.def;
  return { node: first.node, nodes: parts.map(p => p.node), base: first.raw.base, ...(def ? { default: def } : {}), warn: warns.length ? warns.join('\n') : null, branches, commits };
}

/** Sortie de « git.sh graph » d'un serveur → branches (locales et origin fusionnées par nom) et commits (poussés ou non). */
export function parseGraph(out: string): Omit<GitGraph, 'node' | 'nodes' | 'at'> {
  const { base, warn, branches, commits } = combine([{ node: '', raw: parseRaw(out) }]);
  // sans serveur connu ici: ni node sur les branches ni nodes sur les commits (GitView les met)
  return { base, warn, branches: branches.map(({ node: _n, ...b }) => b), commits: commits.map(({ nodes: _n, ...c }) => c) };
}

/** Sortie de « git.sh diff » → fichiers (+/−) et patch unifié. */
export function parseDiff(out: string) {
  const i = out.indexOf('\n#patch\n'); const head = i >= 0 ? out.slice(0, i) : out; const patch = i >= 0 ? out.slice(i + 8) : '';
  const [meta = '', list] = head.split('#files\n');
  const range = /^#range (.+)$/m.exec(meta)?.[1] ?? '';
  const all = list?.split('\n').filter(Boolean).map(l => { const [a, d, ...p] = l.split('\t'); return { path: p.join('\t'), add: a === '-' ? null : Number(a), del: d === '-' ? null : Number(d) }; }) ?? [];
  // git.sh dit lui-même si le patch est coupé (« #cut 1 »: il en a lu plus de 600 000 octets). Sans ce mot (ancien git.sh),
  // repli sur les octets du texte décodé: un patch accentué coupé fait moins de 600 000 caractères
  const cut = /^#cut ([01])$/m.exec(meta);
  return { range, files: all.slice(0, FILES_MAX), patch, truncated: all.length > FILES_MAX || (cut ? cut[1] === '1' : Buffer.byteLength(patch) >= PATCH_MAX) };
}

/** waitMs: délai d'un serveur parmi plusieurs pour son arbre (GRAPH_WAIT_MS; plus court dans les tests) */
/** baseOf: la branche de base réglée pour un dépôt du projet (le sien ou un dépôt lié); '' : sa branche par défaut (la
 *  machine la prend: origin/HEAD). */
interface Opts { transport: Transport; nodes: () => NodeConf[]; db: Db; log: (m: string) => void; devServers: (project: string) => string[]; waitMs?: number;
  baseOf?: (project: string, repo: string) => string }
/** git.sh: la branche de base demandée n'est pas sur origin pour ce dépôt */
const NO_BASE = /branche de base .* absente d'origin/;

// « branche X absente de ce serveur » (push), « dépôt X absent de ce serveur »: essayer le serveur suivant qui peut l'avoir
const ABSENT = /absente? de ce serveur|sans commit à elle sur ce serveur/;
/** Rien à pousser de ce dépôt: aucun serveur n'a la branche (un dépôt lié que la tâche n'a pas touché). */
const NOTHING = /absente? de ce serveur|absente des serveurs|rien à pousser/;
/** Pas de pull request possible: rien sur cette branche dans ce dépôt (gh: « No commits between », branche absente…). */
const NO_PR = /No commits between|could not find any commits|Head sha can't be blank|Head ref must be a branch|must first push|head branch .* (does not exist|not found)/i;
/** Une machine dont les scripts datent d'avant git-drop. */
const OLD_SCRIPTS = /commande refusée/;
/** Ce qu'une action Git a donné dans chaque dépôt d'un projet à plusieurs dépôts (le sien, puis ses dépôts liés). */
export interface RepoOutcome { repo: string; node?: string; pushed?: true; upToDate?: true; url?: string | null; exists?: true; skipped?: true; reason?: string; error?: string }

export class GitView {
  private o: Opts; private cache = new Map<string, GitGraph>(); private inflight = new Map<string, Promise<GitGraph>>();
  /** Génération de l'arbre par projet: une lecture partie avant un changement (branche, push, commit) n'est pas gardée. */
  private gen = new Map<string, number>();
  /** Dernier arbre lu par projet, même vidé du cache: qui a quelle branche en local (push et diff d'une branche) */
  private last = new Map<string, GitGraph>();
  constructor(o: Opts) { this.o = o; }
  private invalidate(project: string) { this.cache.delete(project); this.inflight.delete(project); this.gen.set(project, (this.gen.get(project) ?? 0) + 1); }
  private agents() { return this.o.nodes().filter(n => !(n.caps.length && n.caps.every(c => c === 'docker'))); }
  /** Dernière santé de chaque serveur: dépôts clonés (repos) et état (state: down = hors ligne au dernier contrôle). */
  private health() {
    return new Map(this.o.db.all<{ id: string; state: string | null; last_health: string | null }>('SELECT id, state, last_health FROM nodes').map(r => {
      let j: any = {}; try { j = JSON.parse(r.last_health ?? '{}'); } catch { /* illisible */ } return [r.id, { repos: (j?.repos ?? {}) as Record<string, string>, state: r.state }];
    }));
  }

  /** Le serveur qui sert de référence Git pour le projet: un serveur DEV qui a le dépôt, sinon n'importe lequel qui l'a. */
  nodeFor(project: string): NodeConf {
    if (!PROJECT_RE.test(project)) throw new Error('projet invalide');
    const health = this.health();
    const hasRepo = (n: NodeConf) => health.get(n.id)?.repos[project] === 'ok';
    const agents = this.agents();
    const pref = this.o.devServers(project);
    const pick = agents.find(n => pref.includes(n.id) && hasRepo(n)) ?? agents.find(hasRepo) ?? agents.find(n => pref.includes(n.id)) ?? agents[0];
    if (!pick) throw new Error('aucun serveur d\'agents');
    return pick;
  }
  /** Les serveurs dont l'arbre est lu: la référence, puis chaque autre serveur d'agents qui a cloné le dépôt (dernière
   *  santé: « ok », ou « ko » quand origin n'y répond pas): une branche jamais poussée n'existe que sur le serveur de
   *  l'agent qui l'a travaillée. down: ceux que la dernière santé dit hors ligne (pas attendus, signalés). */
  sources(project: string): { read: NodeConf[]; down: NodeConf[] } {
    const ref = this.nodeFor(project); const health = this.health();
    const cloned = (n: NodeConf) => ['ok', 'ko'].includes(health.get(n.id)?.repos[project] ?? '');
    const all = [ref, ...this.agents().filter(n => n.id !== ref.id && cloned(n))];
    const down = all.length > 1 ? all.filter(n => health.get(n.id)?.state === 'down') : [];
    const read = all.filter(n => !down.includes(n));
    return read.length ? { read, down } : { read: all, down: [] };
  }
  private async exec(n: NodeConf, cmd: string, stdin?: string) {
    const r = await this.o.transport.exec(n, cmd, stdin);
    // la raison, pas un conseil de git (« hint: See the 'Note about fast-forwards'… »: un ancien git.sh le laissait en dernier)
    const why = (s: string) => lastLine(s.split('\n').filter(l => !/^hint:/.test(l)).join('\n'));
    if (r.code !== 0) throw new Error(why(r.stderr) || why(r.stdout) || `${cmd.split(' ')[0]} : échec`);
    return r.stdout;
  }
  /** L'arbre d'un serveur. wait: au-delà, « ne répond pas » (plusieurs serveurs: les autres ne l'attendent pas). */
  /** « dépôt branche [base] »: la branche de base réglée s'ajoute en dernier (un ancien git.sh l'ignore). */
  private base(project: string, repo = project): string { const b = this.o.baseOf?.(project, repo) ?? ''; return b && okBranch(b) ? b : ''; }
  private async read(n: NodeConf, project: string, wait = 0): Promise<RawGraph> {
    const b = this.base(project);
    const p = this.exec(n, `git-graph ${project}${b ? ` ${b}` : ''}`).then(parseRaw);
    if (!wait) return p;
    let t: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`pas de réponse en ${wait / 1000} s`)), wait); t.unref?.(); });
    try { return await Promise.race([p, late]); } finally { clearTimeout(t); }
  }

  /** L'arbre Git du projet. Plusieurs serveurs d'agents ont le dépôt: tous lus en même temps et fusionnés (combine); un
   *  serveur qui ne répond pas est signalé (warn), les autres sont montrés. */
  async graph(project: string, force = false): Promise<GitGraph> {
    const hit = this.cache.get(project);
    if (!force && hit && Date.now() - hit.at < 15_000) return hit;
    const run = this.inflight.get(project); if (run) return run;   // lecture déjà en route depuis le dernier changement: partagée
    const g0 = this.gen.get(project) ?? 0;
    const p: Promise<GitGraph> = (async () => {
      const { read, down } = this.sources(project); const multi = read.length > 1;
      const res = await Promise.all(read.map(n => this.read(n, project, multi ? this.o.waitMs ?? GRAPH_WAIT_MS : 0).then(raw => ({ n, raw, e: null }), (e: Error) => ({ n, raw: null, e }))));
      const ok = res.filter(x => x.raw).map(x => ({ node: x.n.id, raw: x.raw! }));
      if (!ok.length) throw res[0]!.e!;
      const extra = [...res.filter(x => x.e).map(x => `${x.n.id} ne répond pas (${x.e!.message}) : ses branches locales ne sont pas montrées`),
        ...down.map(n => `${n.id} hors ligne : ses branches locales ne sont pas montrées`)];
      const g: GitGraph = { at: Date.now(), ...combine(ok, extra) };
      // périmée avant d'arriver (branche, push, commit entre-temps): ni gardée, ni prise pour savoir qui a quelle branche
      const fresh = (this.gen.get(project) ?? 0) === g0;
      if (fresh || !this.last.has(project)) this.last.set(project, g);
      if (fresh) this.cache.set(project, g);
      return g;
    })().finally(() => { if (this.inflight.get(project) === p) this.inflight.delete(project); });
    this.inflight.set(project, p); return p;
  }
  /** Les serveurs à essayer pour une branche (push, diff), chacun une fois:
   *  1. nodeId, le serveur demandé (la copie choisie dans l'interface, ou l'espace de travail de la tâche): toujours le
   *     premier, même quand le dernier arbre lu (peut-être périmé: un agent a commité depuis) dit qu'il n'a rien à pousser;
   *  2. les copies qui ont des commits pas encore poussés d'après le dernier arbre (celle qu'il montre d'abord);
   *  3. les autres copies locales, puis la référence et les autres serveurs qui ont le dépôt.
   *  asked: nodeId quand c'est un serveur d'agents connu; ahead: les serveurs du 2. */
  private candidates(project: string, branch: string, nodeId?: string | null): { list: NodeConf[]; asked: string | null; ahead: Set<string> } {
    const agents = this.agents(); const list: NodeConf[] = [];
    const add = (id?: string | null) => { const n = id ? agents.find(x => x.id === id) : undefined; if (n && !list.includes(n)) list.push(n); };
    const b = this.last.get(project)?.branches.find(x => x.name === branch);
    const cs = !b?.local ? [] : b.copies ?? (b.node ? [{ node: b.node, ahead: b.ahead }] : []);
    const ahead = cs.filter(c => c.ahead > 0).sort((x, y) => Number(y.node === b!.node) - Number(x.node === b!.node) || y.ahead - x.ahead).map(c => c.node);
    add(nodeId); const asked = list[0]?.id ?? null;
    ahead.forEach(add); add(b?.local ? b.node : null); cs.forEach(c => add(c.node));
    for (const n of this.sources(project).read) add(n.id);
    return { list, asked, ahead: new Set(ahead) };
  }
  /** Les branches d'origin d'un dépôt (le projet ou un de ses dépôts liés) et sa branche par défaut, lues sur un serveur
   *  qui l'a (après un fetch): le choix de la branche de base. */
  async branches(repo: string): Promise<BranchList> {
    const n = this.nodeFor(repo);
    const out = await this.exec(n, `git-branches ${repo}`);
    let def: string | null = null; let warn: string | null = null; const list: string[] = [];
    for (const l of out.split('\n')) {
      if (l.startsWith('#default ')) { const b = l.slice(9).trim(); if (okBranch(b)) def = b; continue; }
      if (l.startsWith('#warn ')) { warn = l.slice(6).trim(); continue; }
      const b = l.trim(); if (b && okBranch(b) && !list.includes(b)) list.push(b);
    }
    return { repo, node: n.id, default: def, branches: list.slice(0, 1000), warn };
  }
  /** Changements d'une branche. nodeId: le serveur de la copie demandée (sa copie locale peut être en avance sur origin);
   *  s'il ne l'a pas ou ne répond pas, un serveur qui l'a en local, puis la référence (qui lit aussi origin). */
  private args(base: string) { return base && okBranch(base) ? ` ${base}` : ''; }
  /** base: comparée à cette branche (celle de la tâche); sinon la branche de base du projet. */
  async diff(project: string, branch: string, nodeId?: string | null, base?: string | null) {
    if (!okBranch(branch)) throw new Error('branche invalide');
    const ref = this.nodeFor(project); const errs = new Map<string, Error>();
    for (const n of this.candidates(project, branch, nodeId).list) {
      try { return { node: n.id, branch, ...parseDiff(await this.exec(n, `git-diff ${project} ${branch}${this.args(base ?? this.base(project))}`)) }; } catch (e) { errs.set(n.id, e as Error); }
    }
    throw errs.get(ref.id) ?? [...errs.values()][0] ?? new Error('aucun serveur d\'agents');
  }
  /** base: créée depuis cette branche (celle de la tâche); sinon depuis la branche de base du projet. */
  async createBranch(project: string, branch: string, base?: string | null) {
    if (!okBranch(branch) || /^(main|master|HEAD)$/.test(branch)) throw new Error('nom de branche invalide');
    const from = base || this.base(project);
    if (from && branch === from) throw new Error('c\'est la branche de base : choisis un autre nom');
    const n = this.nodeFor(project); await this.exec(n, `git-branch ${project} ${branch}${this.args(from)}`);
    this.invalidate(project); this.o.log(`branche ${branch} créée sur ${n.id} (${project})`);
    return { node: n.id, branch };
  }
  /** Pousse une branche depuis le serveur qui l'a: nodeId (la copie choisie dans l'interface, ou l'espace de travail de la
   *  tâche) d'abord, toujours; sinon les copies que le dernier arbre dit en avance, les autres copies, la référence.
   *  - branche absente de ce serveur: le suivant (jamais après un push refusé);
   *  - rien à pousser d'ici (git.sh: « changed »: false, déjà sur origin): le serveur demandé le dit (upToDate), sans
   *    pousser la copie d'un autre; sans serveur demandé, la copie suivante que l'arbre dit en avance (arbre périmé);
   *  - ancien git.sh (sans « changed »): le premier push réussi fait foi. */
  async push(project: string, branch: string, nodeId?: string | null, owner = project): Promise<{ node: string; branch: string; pushed: true; upToDate?: true }> {
    if (/^(main|master)$/.test(branch)) throw new Error('pas de push direct sur main : ouvre une pull request');
    if (!okBranch(branch)) throw new Error('nom de branche refusé par le hub (lettres, chiffres et « . _ / - », ni origin/…, ni HEAD) : pousse-la depuis le serveur');
    const { list, asked, ahead } = this.candidates(project, branch, nodeId);
    const tried: string[] = []; let first: Error | null = null; let same: string | null = null;
    for (const n of list) {
      if (same && !ahead.has(n.id)) continue;
      let out: string;
      try { out = await this.exec(n, `git-push ${project} ${branch}${this.args(this.base(owner, project))}`); } catch (e) {
        const err = e as Error;
        if (ABSENT.test(err.message)) { first ??= err; tried.push(n.id); continue; }
        // une copie déjà sur origin, puis celle d'un autre serveur qui ne passe pas: les deux sont dites
        if (same) { this.invalidate(project); throw new Error(`rien à pousser depuis ${same} (déjà sur origin) ; depuis ${n.id} : ${err.message}`); }
        throw err;
      }
      let j: { changed?: unknown } = {}; try { j = JSON.parse(lastLine(out)); } catch { /* ancien git.sh: pas de « changed » */ }
      if (j.changed === false) { same ??= n.id; if (n.id === asked) break; continue; }
      this.invalidate(project); this.o.log(`branche ${branch} poussée depuis ${n.id} (${project})`);
      return { node: n.id, branch, pushed: true };
    }
    if (same) { this.invalidate(project); this.o.log(`branche ${branch} déjà à jour sur origin depuis ${same} (${project})`); return { node: same, branch, pushed: true, upToDate: true }; }
    throw tried.length > 1 ? new Error(`branche ${branch} absente des serveurs ${tried.join(', ')} : rien à pousser`) : (first ?? new Error('aucun serveur d\'agents'));
  }
  /** La pull request vise la branche de base: base (celle de la tâche), sinon celle réglée pour ce dépôt (owner: le projet
   *  dont c'est un dépôt lié), sinon la branche par défaut du dépôt. */
  async pr(project: string, branch: string, title: string, body: string, base?: string | null, owner = project) {
    if (!okBranch(branch)) throw new Error('branche invalide');
    const t = cut(String(title ?? '').replace(/\s+/g, ' ').trim(), 240); if (!t) throw new Error('titre requis');
    const n = this.nodeFor(project);
    const out = await this.exec(n, `git-pr ${project} ${branch}${this.args(base || this.base(owner, project))}`, JSON.stringify({ title: t, body: cut(String(body ?? ''), 16_000) }));
    const url = /https?:\/\/\S+\/pull\/\d+/.exec(out)?.[0] ?? null;
    this.o.log(`pull request ${url ?? ''} ouverte pour ${branch} (${project})`.replace('  ', ' '));
    return { node: n.id, branch, url };
  }
  /** Push d'une branche dans le dépôt du projet PUIS dans chacun de ses dépôts liés (front, back…). Un dépôt qui n'a pas
   *  la branche (la tâche n'y a rien changé) est passé (skipped); l'échec d'un dépôt est dit sans arrêter les autres.
   *  Rien n'est parti nulle part: l'erreur du dépôt du projet. */
  async pushAll(project: string, links: string[], branch: string, nodeId?: string | null) {
    const res: RepoOutcome[] = [];
    let main: Awaited<ReturnType<GitView['push']>> | null = null; let mainErr: Error | null = null;
    for (const repo of [project, ...links]) {
      try { const r = await this.push(repo, branch, nodeId, project); if (repo === project) main = r; res.push({ repo, pushed: true, node: r.node, ...(r.upToDate ? { upToDate: true } : {}) }); }
      catch (e) { const m = (e as Error).message; if (repo === project) mainErr = e as Error; res.push(NOTHING.test(m) ? { repo, skipped: true, reason: m } : { repo, error: m }); }
    }
    if (!links.length) { if (mainErr) throw mainErr; return main!; }
    if (!res.some(x => x.pushed)) throw mainErr ?? new Error(res.map(x => `${x.repo} : ${x.error ?? x.reason}`).join(' ; '));
    return { ...(main ?? { node: res.find(x => x.pushed)!.node!, branch, pushed: true as const }), repos: res };
  }
  /** Pull request de la branche dans le dépôt du projet et dans chaque dépôt lié qui a la branche. Une pull request déjà
   *  ouverte est donnée avec son adresse; un dépôt sans changement sur cette branche est passé. */
  async prAll(project: string, links: string[], branch: string, title: string, body: string, base?: string | null) {
    if (!links.length) return this.pr(project, branch, title, body, base);
    const res = await this.prEach(project, links, branch, title, body, base);
    // aucune pull request nulle part: la raison du premier dépôt
    if (!res.some(x => x.url)) { const f = res[0]!; throw new Error(f.error ?? f.reason ?? 'aucune pull request'); }
    const main = res[0]!;
    return { node: main.node ?? res.find(x => x.node)?.node ?? null, branch, url: main.url ?? res.find(x => x.url)!.url!, repos: res };
  }
  /** La même chose sans jamais s'arrêter (livraison d'un workflow): pour chaque dépôt, son adresse (exists: déjà ouverte),
   *  passé (skipped: rien de changé sur cette branche) ou l'erreur. */
  async prEach(project: string, links: string[], branch: string, title: string, body: string, base?: string | null): Promise<RepoOutcome[]> {
    const res: RepoOutcome[] = [];
    for (const repo of [project, ...links]) {
      // la base de la tâche vaut pour chaque dépôt qui a cette branche; un dépôt lié qui ne l'a pas: sa propre base
      const pr = (b?: string | null) => this.pr(repo, branch, title, body, b, project);
      try { const r = await pr(base).catch(e => (repo !== project && base && NO_BASE.test((e as Error).message) ? pr(null) : Promise.reject(e))); res.push({ repo, url: r.url, node: r.node }); }
      catch (e) {
        const m = (e as Error).message; const url = /https?:\/\/\S+\/pull\/\d+/.exec(m)?.[0];
        res.push(url ? { repo, url, exists: true } : NO_PR.test(m) ? { repo, skipped: true, reason: m } : { repo, error: m });
      }
    }
    return res;
  }
  /** Les lignes JSON d'une commande git-drop, une par branche (une ligne illisible est ignorée). */
  private async dropRun(n: NodeConf, cmd: 'git-drop-check' | 'git-drop', repo: string, branches: string[], base: string): Promise<Record<string, unknown>[]> {
    let out: string;
    try { out = await this.exec(n, `${cmd} ${repo}${this.args(base)}`, `${branches.join('\n')}\n`); }
    catch (e) {
      if (OLD_SCRIPTS.test((e as Error).message)) throw new Error(`les scripts de ${n.id} ne savent pas encore supprimer une branche : relance « Scripts du moteur sur la machine » (Serveurs)`);
      throw e;
    }
    return out.split('\n').flatMap(l => { try { const j = JSON.parse(l); return j && branches.includes(j.branch) ? [j] : []; } catch { return []; } });
  }
  /** Ce que la suppression de ces branches emporterait dans un dépôt, lu sur chaque machine qui l'a. base: la branche de base
   *  de la tâche (sinon celle réglée pour ce dépôt); owner: le projet (repo peut être un de ses dépôts liés). */
  async dropCheck(repo: string, branches: string[], base: string | null, owner = repo): Promise<DropCheck> {
    const names = branches.filter(okBranch); const { read, down } = this.sources(repo);
    const missed = down.map(n => n.id); const errs: Error[] = []; const got: { node: string; rows: Record<string, unknown>[] }[] = [];
    if (!names.length) return { list: [], nodes: [], missed };
    await Promise.all(read.map(async n => {
      try { got.push({ node: n.id, rows: await this.dropRun(n, 'git-drop-check', repo, names, base || this.base(owner, repo)) }); }
      catch (e) { if (!ABSENT.test((e as Error).message)) { errs.push(e as Error); missed.push(n.id); } }
    }));
    if (!got.length && errs.length) throw errs[0]!;
    const PR = ['open', 'target', 'merged', 'none', 'unknown'];                       // ce qui empêche d'abord, « on ne sait pas » en dernier
    const list = names.flatMap((branch): DropInfo[] => {
      const xs = got.flatMap(g => g.rows.filter(r => r.branch === branch && r.exists === true).map(r => ({ node: g.node, r })));
      if (!xs.length) return [];
      const onOrigin = xs.filter(x => x.r.remote === true); const commits = Math.max(...xs.map(x => Number(x.r.commits) || 0));
      const best = [...onOrigin].sort((x, y) => PR.indexOf(String(x.r.pr)) - PR.indexOf(String(y.r.pr)))[0]?.r;
      const pr = (PR.includes(String(best?.pr)) ? best!.pr : 'none') as DropInfo['pr'];
      const url = /^https:\/\/\S+$/.test(String(best?.url ?? '')) ? String(best!.url) : null;
      return [{ branch, remote: onOrigin.length > 0, local: xs.filter(x => x.r.local === true).map(x => x.node).sort(), commits, dirty: xs.reduce((s, x) => s + (Number(x.r.dirty) || 0), 0),
        pr: pr === 'merged' && commits ? 'none' : pr, url, why: (w => w ? `${w.r.why} (${w.node})` : null)(xs.find(x => x.r.why)) }];
    });
    // d'abord une machine qui sait lire les pull requests: c'est elle qui supprime la branche d'origin
    const blind = (g: typeof got[number]) => Number(g.rows.some(r => r.pr === 'unknown'));
    return { list, nodes: got.sort((x, y) => blind(x) - blind(y) || x.node.localeCompare(y.node)).map(g => g.node), missed: missed.sort() };
  }
  /** Supprime ces branches dans un dépôt: la première machine le fait aussi sur origin, puis chacune efface sa copie et ses
   *  espaces de travail. Un refus sur origin (pull request ouverte entre-temps, branche protégée…) laisse tout en place. */
  async drop(repo: string, branches: string[], base: string | null, nodes: string[], owner = repo): Promise<DropDone[]> {
    const res = new Map(branches.map(b => [b, { branch: b, deleted: false, sha: null, why: null, left: [] } as DropDone])); let err: string | null = null;
    for (const id of nodes) {
      const n = this.agents().find(x => x.id === id); const todo = [...res.values()].filter(r => !r.why); if (!n || !todo.length) continue;
      let rows: Record<string, unknown>[];
      try { rows = await this.dropRun(n, 'git-drop', repo, todo.map(r => r.branch), base || this.base(owner, repo)); }
      catch (e) { err ??= (e as Error).message; for (const r of todo) r.left.push(id); continue; }
      for (const x of rows) {
        const r = res.get(String(x.branch))!; if (x.exists !== true) continue;
        const why = String(x.why ?? '').slice(0, 300);
        if (x.deleted === true) { r.deleted = true; r.sha ??= String(x.sha ?? '') || null; if (x.left) r.left.push(id); }
        else if (r.deleted) r.left.push(id); else r.why = why || 'pas supprimée';
      }
    }
    this.invalidate(repo);
    for (const r of res.values()) {
      if (r.deleted) this.o.log(`branche ${r.branch} supprimée (${repo}, dernier commit ${r.sha ?? '?'})${r.left.length ? ` ; une copie reste sur ${r.left.join(', ')}` : ''}`);
      else if (!r.why && err) r.why = err;
    }
    return [...res.values()];
  }
  /** Commit de tout l'espace de travail d'une session (refusé tant que l'agent y travaille). */
  async commit(run: RunRow, message: string) {
    // une session du même espace (reprise après une réponse, discussion, relance) tourne: elle écrit peut-être encore
    const g = run.wt_owner ?? run.id;
    if (['pending', 'starting', 'running'].includes(run.state) || this.o.db.get(`SELECT 1 FROM runs WHERE (id=? OR wt_owner=?) AND state IN ('pending','starting','running')`, g, g))
      throw new Error('l\'agent travaille encore dans cet espace : attends qu\'il ait fini');
    const n = this.o.nodes().find(x => x.id === run.node_id); if (!n) throw new Error('serveur de la session inconnu');
    const msg = cut(String(message ?? '').trim(), 2000); if (!msg) throw new Error('message requis');
    const out = await this.exec(n, `commit ${run.id}`, msg);
    let j: { committed?: boolean; sha?: string; reason?: string; repos?: { repo: string; committed: boolean; sha: string | null }[] } = {}; try { j = JSON.parse(lastLine(out)); } catch { /* sortie illisible */ }
    this.invalidate(run.repo);
    // dépôts liés de l'espace (le même message dans chacun): chacun son arbre à relire, son commit au journal
    const repos = Array.isArray(j.repos) ? j.repos.filter(x => x && typeof x.repo === 'string' && PROJECT_RE.test(x.repo)) : [];
    for (const x of repos) if (x.repo !== run.repo) this.invalidate(x.repo);
    if (repos.length) { for (const x of repos) if (x.committed) this.o.log(`commit ${x.sha} dans la branche ${run.branch} (${x.repo})`); }
    else if (j.committed) this.o.log(`commit ${j.sha} dans la branche ${run.branch} (${run.repo})`);
    return { committed: !!j.committed, sha: j.sha ?? null, reason: j.reason ?? null, branch: run.branch, ...(repos.length ? { repos } : {}) };
  }
}
