// Réglages d'un projet: son équipe et où elle travaille. Gardés dans les Brains (projects/<projet>/team.yml), écrits par
// le hub depuis « Réglages du projet », jamais par un agent.
//
//   workflow: mon-site/feature.yml            # workflow proposé pour les nouvelles tâches
//   dev:      { servers: [dev-1, dev-2], manager: true, manager_role: manager, workers: 3, role: build, tools: [], mcp: [] }
//   test:     { servers: [qa-1], testers: 2, role: qa, tools: [], mcp: [] }
//   security: { enabled: true, servers: [qa-1], role: security, tools: [], mcp: [] }
//   hosts:    [{ node: docker-vm, mode: test-host }]   # test-host: tests + conteneurs · host: conteneurs seulement
//   apps:     [{ name: web, server: docker-vm }]       # chaque application (conteneur) sur son serveur
//   sessions: { reuse: true }                          # un agent continue (en copie) sa session précédente du projet
//   permissions: auto                                  # auto: l'agent lance ses commandes seul · list: seulement ses outils
//   links:    [acme/mon-app-front]                     # dépôts liés (front d'un back…): chaque agent les a aussi, sur sa branche
//   base:     v3                                       # branche de base du dépôt du projet (absente: sa branche par défaut)
//   links:    [{ repo: acme/api, base: develop }]      # un dépôt lié avec sa propre branche de base
//
// Branche de base: les branches de travail en partent, la pull request de livraison la vise. Sans réglage: la branche
// par défaut du dépôt sur GitHub (origin/HEAD sur les machines). Une tâche peut en choisir une autre, pour elle seule.
// Effet sur les workflows du projet (moteur): une étape ne part que sur les serveurs de son équipe (si l'un d'eux a la
// capacité demandée), une étape « équipe » prend le nombre de devs réglé ici, et les outils/MCP de l'équipe s'ajoutent à
// ceux de l'étape (un MCP n'est ajouté que s'il est réellement installé sur le serveur choisi).
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml, parseDocument, stringify } from 'yaml';
import type { NodeConf } from './types.ts';

/** Le chemin projects/<projet> des Brains ouvre-t-il le dossier d'un AUTRE projet ? Sur un disque qui ignore la casse
 *  (macOS par défaut), projects/Demo est projects/demo: pour Demo, rien n'y est lu ni écrit (notes, contexte, réglages,
 *  workflows, journal), sinon il écraserait demo. Le nom de ce dossier-là; null: le sien (nom exact), ou aucun. */
export function brainsAlias(brains: string, project: string): string | null {
  const root = join(brains, 'projects'); let names: string[];
  try { names = readdirSync(root); } catch { return null; }
  if (names.includes(project)) return null;
  try { lstatSync(join(root, project)); } catch { return null; }                // rien à ce nom, même à la casse près
  return names.find(n => n.toLowerCase() === project.toLowerCase()) ?? project;
}
/** Pourquoi rien n'est enregistré pour ce projet dans les Brains (brainsAlias). */
export const aliasError = (project: string, other: string) =>
  `les Brains ne distinguent pas ${project} de ${other} (même nom, à une majuscule près) : rien n'est enregistré pour ${project}, pour ne pas écraser le dossier du projet ${other}`;

export interface GroupConf { servers: string[]; role: string; tools: string[]; mcp: string[] }
export interface ProjectConf {
  project: string; exists: boolean; workflow: string;
  dev: GroupConf & { manager: boolean; managerRole: string; workers: number };
  test: GroupConf & { testers: number };
  security: GroupConf & { enabled: boolean };
  hosts: { node: string; mode: 'test-host' | 'host' }[];
  apps: { name: string; server: string }[];
  /** reuse: une nouvelle session d'agent continue (en copie) la session récente du même rôle sur la même machine, pour
   *  garder ce qu'il sait déjà du code (oui par défaut). Jamais la session d'un autre projet. */
  sessions: { reuse: boolean };
  /** auto: les agents lancent leurs commandes eux-mêmes, Claude Code bloque ce qui est dangereux (par défaut). list:
   *  seulement les commandes données à l'étape et à l'équipe. */
  permissions: 'auto' | 'list';
  /** Dépôts liés (ex. le front d'un projet back): clonés sur les machines comme le dépôt du projet; chaque agent les reçoit
   *  à côté du sien, sur la même branche de tâche (commit, push, fusion d'équipe et pull request sur chacun). name: le
   *  dossier sur les machines (le nom du dépôt), slug: propriétaire/nom sur GitHub. */
  links: ProjectLink[];
  /** Branche de base du dépôt du projet ('' : sa branche par défaut sur GitHub). */
  base: string;
}
/** base: la branche de base de ce dépôt lié (absente: sa branche par défaut). */
export interface ProjectLink { name: string; slug: string; base?: string }
/** Un nom de branche de base valide (comme okBranch de gitview: ni « origin/… », ni « refs/… », ni HEAD, ni « .. »). */
export const okBase = (b: string) => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(b) && !b.includes('..') && !b.includes('//') && !b.endsWith('/')
  && !b.endsWith('.lock') && !b.includes('/.') && !b.endsWith('.') && !/^(origin|refs|remotes)\//.test(b) && !b.split('/').includes('HEAD');
/** La branche de base réglée pour un dépôt du projet (le sien ou un dépôt lié); '' : sa branche par défaut. */
export const baseOfRepo = (c: Pick<ProjectConf, 'project' | 'base' | 'links'> | null | undefined, repo: string) =>
  !c ? '' : repo === c.project ? c.base : c.links.find(l => l.name === repo)?.base ?? '';
/** propriétaire/nom d'un dépôt GitHub (le nom devient un dossier sur les machines: jamais « .. ») */
export const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const MAX_LINKS = 5;
export type Team = 'dev' | 'test' | 'security';

// des points permis (acme.github.io), jamais au début: « . » et « .. » ne peuvent pas être un nom; pas de « / »
export const PROJECT_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;   // points permis (acme.github.io), jamais « .. »
const TOOL_RE = /^[A-Za-z_][\w-]*(\([^\n\r]{1,200}\))?$/;
const MCP_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const APP_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// identifiant Brains d'un workflow « <projet>/<fichier>.yml »: le projet comme PROJECT_RE (points, majuscules), jamais « .. »,
// ni point au début, ni « / » en plus (le chemin reste dans projects/<projet>/pipelines/). Un workflow commun à tous les
// projets: « _global/<fichier>.yml », dans global/pipelines/ (« _ » ne commence jamais un nom de projet: aucun projet ne
// peut porter ce nom).
export const COMMON = '_global';
export const PIPE_RE = /^(?!.*\.\.)(?:_global|[A-Za-z0-9][A-Za-z0-9._-]{0,99})\/[a-z0-9][a-z0-9._-]*\.ya?ml$/;
/** Workflow commun (tous les projets): il travaille sur le projet choisi au lancement, jamais sur un dépôt écrit dans son fichier. */
export const isCommonPipe = (id: string) => id.startsWith(`${COMMON}/`);
const MAX_AGENTS = 12;

const fileOf = (brains: string, project: string) => {
  if (!PROJECT_RE.test(project)) throw new Error('nom de projet invalide');
  return join(brains, 'projects', project, 'team.yml');
};
const isDockerOnly = (n: NodeConf) => n.caps.length > 0 && n.caps.every(c => c === 'docker');

/** Sans réglages: déduits des capacités des serveurs (build → DEV, qa → TEST et sécurité, docker → hébergement).
 *  Avec la liste des rôles des Brains, un rôle absent est remplacé par le plus proche qui existe. */
export function defaultConf(project: string, nodes: NodeConf[], roles?: Set<string>): ProjectConf {
  const has = (c: string) => nodes.filter(n => n.caps.includes(c)).map(n => n.id);
  const dev = has('build'); const qa = has('qa'); const agents = nodes.filter(n => !isDockerOnly(n)).map(n => n.id);
  const devServers = dev.length ? dev : agents; const testServers = qa.length ? qa : devServers;
  const pick = (...names: string[]) => (roles ? names.find(r => roles.has(r)) : undefined) ?? names[0]!;
  return {
    project, exists: false, workflow: '',
    dev: { servers: devServers, manager: true, managerRole: pick('manager', 'architect', 'build'), workers: 2, role: pick('build', 'fix'), tools: [], mcp: [] },
    test: { servers: testServers, testers: 1, role: pick('qa', 'reviewer'), tools: [], mcp: [] },
    security: { enabled: true, servers: testServers, role: pick('security', 'reviewer', 'qa'), tools: [], mcp: [] },
    hosts: has('docker').map(node => ({ node, mode: 'test-host' as const })), apps: [],
    sessions: { reuse: true }, permissions: 'auto', links: [], base: '',
  };
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(x => String(x ?? '').trim()).filter(Boolean) : []);
const int = (v: unknown, d: number) => { const n = Number(v); return Number.isInteger(n) ? n : d; };
/** Un « non » écrit à la main dans team.yml: false, no, off, non, "false" ou 0 (toute casse). YAML 1.2 lit no/off comme du texte. */
const isOff = (v: unknown) => v === false || v === 0 || (typeof v === 'string' && /^(false|no|off|non|0)$/i.test(v.trim()));

/** Lit les réglages (ou ceux par défaut). Un fichier abîmé ne bloque rien: on retombe sur les valeurs par défaut. */
export function readProjectConf(brains: string, project: string, nodes: NodeConf[], roles?: Set<string>): ProjectConf {
  const d = defaultConf(project, nodes, roles); const f = fileOf(brains, project);
  if (!existsSync(f) || brainsAlias(brains, project)) return d;          // le team.yml d'un autre projet n'est pas le sien
  let y: any; try { y = parseYaml(readFileSync(f, 'utf8')) ?? {}; } catch { return d; }
  if (!y || typeof y !== 'object' || Array.isArray(y)) return d;          // une liste n'est pas des réglages
  const links = linksOf(y.links, project);
  const base = typeof y.base === 'string' && okBase(y.base.trim()) ? y.base.trim() : '';
  // seulement des dépôts liés et la branche de base (ajoutés avec le projet): l'équipe n'est pas réglée, ses valeurs par
  // défaut restent en vigueur
  if (Object.keys(y).every(k => k === 'links' || k === 'base')) return { ...d, links, base };
  const g = (k: string) => (y[k] && typeof y[k] === 'object' ? y[k] : {});
  const dv = g('dev'), ts = g('test'), sc = g('security');
  return {
    project, exists: true, workflow: typeof y.workflow === 'string' ? y.workflow : '',
    dev: { servers: dv.servers ? strs(dv.servers) : d.dev.servers, manager: dv.manager !== false, managerRole: String(dv.manager_role ?? d.dev.managerRole), workers: int(dv.workers, d.dev.workers), role: String(dv.role ?? d.dev.role), tools: strs(dv.tools), mcp: strs(dv.mcp) },
    test: { servers: ts.servers ? strs(ts.servers) : d.test.servers, testers: int(ts.testers, d.test.testers), role: String(ts.role ?? d.test.role), tools: strs(ts.tools), mcp: strs(ts.mcp) },
    security: { enabled: sc.enabled !== false, servers: sc.servers ? strs(sc.servers) : d.security.servers, role: String(sc.role ?? d.security.role), tools: strs(sc.tools), mcp: strs(sc.mcp) },
    hosts: Array.isArray(y.hosts) ? y.hosts.filter((x: any) => x && x.node).map((x: any) => ({ node: String(x.node), mode: x.mode === 'host' ? 'host' as const : 'test-host' as const })) : d.hosts,
    apps: Array.isArray(y.apps) ? y.apps.filter((x: any) => x && x.name).map((x: any) => ({ name: String(x.name), server: String(x.server ?? '') })) : [],
    // absent (ancien fichier): oui; « sessions: false » ou un « non » écrit à la main (reuse: no, off, non, "false", 0): non
    sessions: { reuse: !isOff(y.sessions) && !isOff(g('sessions').reuse) },
    // absent (ancien fichier): auto; tout autre mot écrit à la main: la liste, le plus prudent
    permissions: y.permissions === undefined || y.permissions === null || String(y.permissions).trim().toLowerCase() === 'auto' ? 'auto' : 'list',
    links, base,
  };
}
/** Les dépôts liés écrits dans team.yml (« propriétaire/nom », ou { repo: … }): les valides, sans doublon, jamais le projet. */
function linksOf(v: unknown, project: string): ProjectLink[] {
  const out: ProjectLink[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    const slug = String((x && typeof x === 'object' ? (x as any).repo ?? (x as any).slug : x) ?? '').trim();
    const l = linkOf(slug); if (!l || l.name.toLowerCase() === project.toLowerCase() || out.some(o => o.name.toLowerCase() === l.name.toLowerCase())) continue;
    const b = x && typeof x === 'object' && typeof (x as any).base === 'string' ? (x as any).base.trim() : '';
    out.push(b && okBase(b) ? { ...l, base: b } : l); if (out.length >= MAX_LINKS) break;
  }
  return out;
}
const linkOf = (slug: string): ProjectLink | null => SLUG_RE.test(slug) && PROJECT_RE.test(slug.split('/')[1]!) ? { name: slug.split('/')[1]!, slug } : null;
/** Vérifie une liste de dépôts liés venue de l'interface: la version propre, ou les erreurs (même règles que la lecture). */
export function validateLinks(v: unknown, project: string): { links: ProjectLink[]; errors: string[] } {
  const errors: string[] = []; const links: ProjectLink[] = [];
  if (v !== undefined && v !== null && !Array.isArray(v)) return { links, errors: ['Dépôts liés : une liste de « propriétaire/nom »'] };
  for (const x of (v as unknown[] | undefined) ?? []) {
    const slug = String((x && typeof x === 'object' ? (x as any).slug ?? (x as any).repo : x) ?? '').trim(); if (!slug) continue;
    const l = linkOf(slug);
    if (!l) { errors.push(`Dépôt lié « ${slug.slice(0, 80)} » : attendu propriétaire/nom (ex. acme/mon-app-front)`); continue; }
    if (l.name.toLowerCase() === project.toLowerCase()) { errors.push(`Dépôt lié « ${slug} » : c'est le dépôt du projet lui-même`); continue; }
    if (links.some(o => o.name.toLowerCase() === l.name.toLowerCase())) { errors.push(`Dépôt lié « ${slug} » : un autre dépôt lié porte déjà le nom ${l.name} (même dossier sur les machines)`); continue; }
    const b = String((x && typeof x === 'object' ? (x as any).base : '') ?? '').trim();
    if (b && !okBase(b)) { errors.push(`Dépôt lié « ${slug} » : branche de base invalide « ${b.slice(0, 60)} »`); continue; }
    links.push(b ? { ...l, base: b } : l);
  }
  if (links.length > MAX_LINKS) errors.push(`${MAX_LINKS} dépôts liés au plus`);
  return { links, errors };
}
/** Écrit seulement les dépôts liés dans team.yml (le reste du fichier, commentaires compris, est gardé tel quel). Sans
 *  team.yml, le fichier ne contient qu'eux: l'équipe reste celle par défaut. Renvoie le chemin dans les Brains. */
export function writeProjectLinks(brains: string, project: string, links: ProjectLink[]): string {
  const f = fileOf(brains, project);
  const other = brainsAlias(brains, project); if (other) throw new Error(aliasError(project, other));
  mkdirSync(join(f, '..'), { recursive: true });
  const doc = existsSync(f) ? parseDocument(readFileSync(f, 'utf8')) : parseDocument(`# Réglages du projet ${project}. Écrit par le hub.\n# links: dépôts liés (front, back…) que chaque agent reçoit à côté du dépôt du projet\n`);
  if (doc.errors.length || (doc.contents && !(doc.contents as any).items)) throw new Error(`projects/${project}/team.yml illisible : corrige-le d'abord`);
  if (links.length) doc.set('links', linksYaml(links)); else doc.delete('links');
  writeFileSync(`${f}.tmp`, String(doc)); renameSync(`${f}.tmp`, f);
  return `projects/${project}/team.yml`;
}

/** Les dépôts liés dans team.yml: « propriétaire/nom », ou { repo, base } quand une branche de base est réglée. */
const linksYaml = (links: ProjectLink[]) => links.map(l => (l.base ? { repo: l.slug, base: l.base } : l.slug));

/** Vérifie des réglages venus de l'interface. Renvoie la version propre, ou la liste des erreurs. */
export function validateProjectConf(input: any, project: string, ctx: { nodes: NodeConf[]; roles: Set<string>; mcp: Set<string>; pipelines: string[] }): { conf?: ProjectConf; errors: string[] } {
  const errors: string[] = []; const ids = new Set(ctx.nodes.map(n => n.id));
  const agentNodes = new Set(ctx.nodes.filter(n => !isDockerOnly(n)).map(n => n.id));
  const base = defaultConf(project, ctx.nodes, ctx.roles); const i = input && typeof input === 'object' ? input : {};
  const group = <T extends object>(key: Team, label: string, def: GroupConf & T, extra: (raw: any) => T): GroupConf & T => {
    const raw = i[key] && typeof i[key] === 'object' ? i[key] : {};
    const servers = [...new Set(raw.servers === undefined ? def.servers : strs(raw.servers))];
    for (const s of servers) { if (!ids.has(s)) errors.push(`${label} : serveur inconnu « ${s} »`); else if (!agentNodes.has(s)) errors.push(`${label} : « ${s} » n'héberge que des conteneurs (pas d'agent)`); }
    const role = String(raw.role ?? def.role).trim();
    if (!ctx.roles.has(role)) errors.push(`${label} : rôle inconnu « ${role} » (page Agents & skills)`);
    const tools = [...new Set(strs(raw.tools))]; for (const t of tools) if (!TOOL_RE.test(t)) errors.push(`${label} : outil invalide « ${t.slice(0, 60)} » (ex. Bash(npm test), Edit)`);
    if (tools.length > 30) errors.push(`${label} : 30 outils au plus`);
    const mcp = [...new Set(strs(raw.mcp))]; for (const m of mcp) { if (!MCP_RE.test(m)) errors.push(`${label} : nom de MCP invalide « ${m} »`); else if (!ctx.mcp.has(m)) errors.push(`${label} : MCP « ${m} » absent de la config MCP (Connexions)`); }
    return { servers, role, tools, mcp, ...extra(raw) } as GroupConf & T;
  };
  const count = (v: unknown, d: number, label: string) => { const n = v === undefined ? d : Number(v); if (!Number.isInteger(n) || n < 0 || n > MAX_AGENTS) { errors.push(`${label} : entre 0 et ${MAX_AGENTS}`); return d; } return n; };
  const dev = group('dev', 'DEV', base.dev, raw => ({ manager: raw.manager === undefined ? true : raw.manager !== false, managerRole: String(raw.managerRole ?? raw.manager_role ?? base.dev.managerRole).trim(), workers: count(raw.workers, base.dev.workers, 'DEV : nombre de devs') }));
  if (dev.manager && !ctx.roles.has(dev.managerRole)) errors.push(`DEV : rôle du manager inconnu « ${dev.managerRole} »`);
  if (!dev.servers.length && (dev.workers > 0 || dev.manager)) errors.push('DEV : choisis au moins un serveur');
  const test = group('test', 'TEST', base.test, raw => ({ testers: count(raw.testers, base.test.testers, 'TEST : nombre de testeurs') }));
  if (!test.servers.length && test.testers > 0) errors.push('TEST : choisis au moins un serveur');
  const security = group('security', 'SÉCURITÉ', base.security, raw => ({ enabled: raw.enabled !== false }));
  if (security.enabled && !security.servers.length) errors.push('SÉCURITÉ : choisis au moins un serveur');
  const hosts: ProjectConf['hosts'] = []; const seen = new Set<string>();
  for (const x of Array.isArray(i.hosts) ? i.hosts : base.hosts) {
    const node = String(x?.node ?? ''); if (!node || seen.has(node)) continue; seen.add(node);
    if (!ids.has(node)) { errors.push(`Hébergement : serveur inconnu « ${node} »`); continue; }
    const n = ctx.nodes.find(y => y.id === node)!;
    if (!n.caps.includes('docker')) errors.push(`Hébergement : « ${node} » n'a pas Docker (capacité docker, page Serveurs)`);
    hosts.push({ node, mode: x?.mode === 'host' ? 'host' : 'test-host' });
  }
  const apps: ProjectConf['apps'] = []; const names = new Set<string>();
  for (const a of Array.isArray(i.apps) ? i.apps : []) {
    const name = String(a?.name ?? '').trim().toLowerCase(); const server = String(a?.server ?? '').trim();
    if (!APP_RE.test(name)) { errors.push(`Application « ${name || '?'} » : nom invalide (minuscules, chiffres, - et _)`); continue; }
    if (names.has(name)) { errors.push(`Application « ${name} » en double`); continue; } names.add(name);
    if (!hosts.some(hh => hh.node === server)) errors.push(`Application « ${name} » : choisis un de tes serveurs d'hébergement`);
    apps.push({ name, server });
  }
  if (apps.length > 30) errors.push('30 applications au plus');
  const workflow = String(i.workflow ?? '').trim();
  if (workflow && (!PIPE_RE.test(workflow) || !ctx.pipelines.includes(workflow))) errors.push(`workflow par défaut inconnu « ${workflow} »`);
  // reprise des sessions: oui ou non, rien d'autre (une chaîne « false » ne doit pas valoir oui en silence)
  const sessions = { ...base.sessions };
  if (i.sessions !== undefined && i.sessions !== null) {
    if (typeof i.sessions !== 'object' || Array.isArray(i.sessions)) errors.push('Sessions : réglages invalides');
    else if (i.sessions.reuse !== undefined) {
      if (typeof i.sessions.reuse === 'boolean') sessions.reuse = i.sessions.reuse;
      else errors.push('Sessions : « reprendre la session précédente » doit valoir oui ou non (true ou false)');
    }
  }
  if (i.permissions !== undefined && i.permissions !== null && i.permissions !== 'auto' && i.permissions !== 'list') errors.push('Permissions des agents : « auto » ou « list »');
  const permissions = i.permissions === 'list' ? 'list' as const : i.permissions === 'auto' ? 'auto' as const : base.permissions;
  const lk = validateLinks(i.links, project); errors.push(...lk.errors);
  const baseBr = String(i.base ?? '').trim();
  if (baseBr && !okBase(baseBr)) errors.push(`Branche de base : nom invalide « ${baseBr.slice(0, 60)} »`);
  if (errors.length) return { errors };
  return { conf: { project, exists: true, workflow, dev, test, security, hosts, apps, sessions, permissions, links: lk.links, base: baseBr }, errors };
}

export function writeProjectConf(brains: string, c: ProjectConf): string {
  const f = fileOf(brains, c.project);
  const other = brainsAlias(brains, c.project); if (other) throw new Error(aliasError(c.project, other));
  mkdirSync(join(f, '..'), { recursive: true });
  const g = (x: GroupConf) => ({ servers: x.servers, role: x.role, ...(x.tools.length ? { tools: x.tools } : {}), ...(x.mcp.length ? { mcp: x.mcp } : {}) });
  const body = {
    ...(c.workflow ? { workflow: c.workflow } : {}),
    dev: { ...g(c.dev), manager: c.dev.manager, manager_role: c.dev.managerRole, workers: c.dev.workers },
    test: { ...g(c.test), testers: c.test.testers },
    security: { enabled: c.security.enabled, ...g(c.security) },
    hosts: c.hosts, apps: c.apps,
    sessions: { reuse: c.sessions?.reuse !== false }, permissions: c.permissions === 'list' ? 'list' : 'auto',
    ...(c.base ? { base: c.base } : {}),
    ...(c.links?.length ? { links: linksYaml(c.links) } : {}),
  };
  const text = `# Réglages du projet ${c.project} : son équipe et ses serveurs. Écrit par le hub (page « Réglages du projet »).\n# dev/test/security: serveurs, nombre d'agents, rôle, outils et MCP en plus · hosts: test-host (tests + conteneurs) ou host (conteneurs seulement)\n# sessions.reuse: un agent continue sa session précédente du projet (même machine, même rôle) au lieu de repartir de zéro\n# permissions: auto (les agents lancent leurs commandes seuls, ce qui est dangereux est bloqué) ou list (seulement leurs outils)\n# links: dépôts liés (front, back…) que chaque agent reçoit à côté du dépôt du projet, sur la même branche\n# base: branche de base (les branches de travail en partent, la pull request la vise); absente: la branche par défaut du dépôt\n${stringify(body)}`;
  writeFileSync(`${f}.tmp`, text); renameSync(`${f}.tmp`, f);
  return `projects/${c.project}/team.yml`;
}

/** L'équipe d'une étape de workflow, d'après son rôle (ou son script). */
export function teamOfStep(step: { type: string; role?: string; script?: string; id: string }, c: ProjectConf): Team | 'manager' | null {
  const role = String(step.role ?? '').toLowerCase();
  if (step.type === 'script') return step.script === 'scan' ? (c.security.enabled ? 'security' : 'test') : step.script === 'preview' ? 'test' : null;
  if (step.type !== 'agent' && step.type !== 'team') return null;
  // une équipe (type team) n'est jamais le manager, même avec le rôle choisi pour lui: c'est lui qui la nourrit
  if (step.type === 'agent' && role && role === c.dev.managerRole.toLowerCase()) return 'manager';
  if (step.type === 'agent' && /^(manager|architect|analy|plan|lead)/.test(role)) return 'manager';
  if (role === c.test.role.toLowerCase() || /^(qa|test)/.test(role)) return 'test';
  if (role === c.security.role.toLowerCase() || /^(secu|audit|scan)/.test(role)) return c.security.enabled ? 'security' : 'test';
  return 'dev';
}

/** Les serveurs où une étape de ce projet a le droit de partir (null = pas de restriction). */
export function serversFor(step: { type: string; role?: string; script?: string; id: string }, c: ProjectConf | null): string[] | null {
  if (!c || !c.exists) return null;
  const t = teamOfStep(step, c); if (!t) return null;
  const list = t === 'manager' || t === 'dev' ? c.dev.servers : t === 'test' ? c.test.servers : c.security.servers;
  return list.length ? list : null;
}

/** Outils et MCP que l'équipe ajoute à une session d'agent. Seulement pour les rôles réglés tels quels (les devs, le
 *  manager, les testeurs, la sécurité): un relecteur, un rôle maison ou un architecte ne reçoit jamais les droits des devs. */
export function extrasFor(role: string | undefined, c: ProjectConf | null): { tools: string[]; mcp: string[] } {
  const none = { tools: [], mcp: [] };
  if (!c || !c.exists || !role) return none;
  // rôles exacts seulement; sécurité coupée: son rôle travaille avec TEST (comme teamOfStep), donc avec ses outils
  const g = role === c.dev.role || (c.dev.manager && role === c.dev.managerRole) ? c.dev
    : role === c.test.role ? c.test : role === c.security.role ? (c.security.enabled ? c.security : c.test) : null;
  return g ? { tools: g.tools, mcp: g.mcp } : none;
}

// ───────────── recette de relecture: l'application complète que le hub lance pour chaque relecture ─────────────
/** projects/<projet>/review.compose.yaml: un fichier compose (front, API des dépôts liés, base, données de démo) que le
 *  script de relecture (node/scripts/preview.sh) lance sur la VM Docker, ses services publiés sur l'adresse de la VM. */
export const reviewRecipeFile = (brains: string, project: string) => join(brains, 'projects', project, 'review.compose.yaml');
export const RECIPE_MAX = 64 * 1024;

/** Ce qui ne va pas dans une recette (null: bonne, ou vide pour la retirer). Le reste (images, variables…) est l'affaire de
 *  docker compose, qui le dit au moment de la relecture. */
export function checkReviewRecipe(text: string): string | null {
  if (!text.trim()) return null;
  if (Buffer.byteLength(text) > RECIPE_MAX) return 'recette trop longue (64 Ko au plus)';
  let y: any; try { y = parseYaml(text); } catch (e) { return `YAML illisible : ${(e as Error).message.split('\n')[0]}`; }
  const services = y && typeof y === 'object' && !Array.isArray(y) ? y.services : undefined;
  if (!services || typeof services !== 'object' || Array.isArray(services) || !Object.keys(services).length) return 'il faut un bloc « services » (le front, l\'API, la base…)';
  const pub = Object.entries(services).filter(([, v]: [string, any]) => Array.isArray(v?.ports) && v.ports.length).map(([k]) => k);
  if (!pub.length) return 'aucun service publié : ajoute « ports » au front et à l\'API (par exemple ports: ["3000"])';
  const open = y['x-hub-open'];
  if (open !== undefined && !pub.includes(String(open))) return `x-hub-open : « ${String(open).slice(0, 40)} » n'est pas un service avec « ports »`;
  return null;
}

/** Ce qui ralentit chaque relecture sans être une erreur: HUB_SECRET dans les « args » de construction d'un service. Il
 *  change à chaque relecture, et Docker reconstruit alors l'image entière (pour une API, plusieurs minutes à chaque fois). */
export function reviewRecipeWarnings(text: string): string[] {
  let y: any; try { y = parseYaml(text); } catch { return []; }
  const services = y && typeof y === 'object' && !Array.isArray(y) && y.services && typeof y.services === 'object' ? y.services : {};
  const out: string[] = [];
  for (const [name, s] of Object.entries(services) as [string, any][]) {
    const args = s?.build && typeof s.build === 'object' ? s.build.args : undefined;
    const values = Array.isArray(args) ? args.map(String) : args && typeof args === 'object' ? Object.values(args).map(String) : [];
    if (values.some(v => /\$\{?HUB_SECRET\b/.test(v))) {
      out.push(`« ${name.slice(0, 40)} » : HUB_SECRET dans « args » change à chaque relecture, et Docker reconstruit toute son image à chaque fois. Mets une valeur fixe dans « args » (par exemple pour prisma generate), la vraie dans « environment ».`);
    }
  }
  return out;
}

/** Enregistre la recette (vide: la retire). Son chemin dans les Brains (projects/<projet>/…), pour leur publication. */
export function writeReviewRecipe(brains: string, project: string, text: string): string {
  const other = brainsAlias(brains, project); if (other) throw new Error(aliasError(project, other));
  const f = reviewRecipeFile(brains, project);
  if (!text.trim()) rmSync(f, { force: true });
  else { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, text.replace(/\r\n/g, '\n').replace(/\n*$/, '\n')); }
  return `projects/${project}/review.compose.yaml`;
}
