import { EventEmitter } from 'node:events';
import { okBranch } from './gitview.ts';
import { okBase } from './projectconf.ts';
import { randomBytes } from 'node:crypto';
import { parse as parseYaml, parseDocument, isMap, isSeq } from 'yaml';
import type { Db } from './db.ts';
import { COMMITS, cutArtifact, neverStarted, type OnDenied, type RunManager } from './runs.ts';
import type { NodeConf, RunRow, TaskSpec } from './types.ts';
import { extBlock, type ExtItem } from './plane.ts';
import { IMAGES_ONLY, RUN_IMAGES, runAttachments, type UploadRow } from './uploads.ts';
import { redact } from './redactor.ts';
import { changedAfter, codeChangers } from './preview.ts';

// ───────────────────────────── schéma ─────────────────────────────
export type StepType = 'input' | 'agent' | 'script' | 'gate' | 'command' | 'team';
export interface Step {
  id: string; type: StepType; repo?: string; node_cap?: string; role?: string; script?: string;
  tools?: string[]; prompt?: string; push?: boolean; detach?: boolean; branch_from?: string;
  verdict?: string; command?: string; join?: 'any' | 'all';
  /** Des actions ont été refusées à l'agent. Absent (« auto »): le workflow ne s'arrête que si le travail attendu manque
   *  (verdict, tâches de l'équipe, commits). « pause »: il demande toujours. « ignore »: jamais. */
  on_denied?: OnDenied;
  mcp?: string[] | 'none'; resume_on_loop?: boolean; model?: string;
  /** Niveau d'effort de l'agent (ou de chaque dev d'une équipe): low, medium, high, xhigh, max. Absent: celui du compte. */
  effort?: string;
  /** Navigateur de test (Chromium sur la VM Docker, piloté par Playwright MCP, visible en direct dans le hub). */
  browser?: boolean;
  /** Agent d'analyse: il écrit .hub/plan.json (taille de la tâche, modèle par étape); les étapes « model: auto » suivent son choix. */
  plan?: boolean;
  /** Connaissance du projet: en plus de sa mission, l'agent réécrit .hub/knowledge.md (architecture, où est quoi, commandes,
   *  pièges…). Le hub la garde en attente et l'enregistre dans les Brains (projects/<projet>/knowledge.md) quand tu valides
   *  la relecture humaine qui suit: une relecture doit venir après cette étape. */
  knowledge?: boolean; ui?: { x: number; y: number }; ui_live?: { x: number; y: number };
  /** Porte humaine: application de test relayée vers le navigateur. Absent (ou true): l'application de la branche tourne sur le
   *  serveur « Test et hébergement » du projet (conteneur de la VM Docker). Un objet: sur une machine de cette capacité
   *  (script de la liste blanche), comme avant. false: aucune application pour cette porte. */
  preview?: { node_cap: string; script?: string; repo?: string; open?: string } | boolean;
  /** Équipe: nombre d'agents dev en parallèle (1 à 10, 3 par défaut). Chacun reçoit une tâche du fichier écrit par le manager. */
  agents?: number;
  /** Équipe: fichier des tâches écrit par l'étape (manager) qui mène ici (défaut .hub/tasks.json). */
  tasks?: string;
  /** Équipe: fusionner les branches des devs dans la branche du workflow à la fin (défaut true). */
  merge?: boolean;
}
export interface Edge {
  id: string; from: string; to: string; when?: string; label?: string; max?: number; then?: string;
  handoff?: { task?: boolean; branch?: boolean; summary?: boolean; files?: string[] };
}
export interface Pipeline { name: string; repo?: string; steps: Step[]; edges: Edge[] }
/** repoAtLaunch: le dépôt vient du lancement (workflow commun à tous les projets, lancement qui nomme son projet): une
 *  étape sans « repo » n'est pas une erreur. */
export interface ValidationCtx { nodes?: NodeConf[]; roles?: Set<string>; scripts?: Set<string>; mcp?: Set<string>; repoAtLaunch?: boolean }
export interface Validation { pipeline?: Pipeline; errors: string[]; warnings: string[] }

const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const FILE_RE = /^[a-z0-9][a-z0-9._-]*$/;
export const MODEL_RE = /^[a-z0-9][a-z0-9.\[\]-]{0,63}$/;
/** Niveaux d'effort de claude (--effort), du plus léger au plus poussé. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** Modèle et effort choisis pour une tâche ou un lancement: vide (null), ceux du workflow. « auto » n'est pas un modèle: il
 *  appartient aux étapes d'un workflow qui a une analyse. */
export function okModel(v: unknown): string | null {
  const m = v === undefined || v === null ? '' : String(v).trim(); if (!m) return null;
  if (m === 'auto' || !MODEL_RE.test(m)) throw new Error('modèle invalide');
  return m;
}
export function okEffort(v: unknown): string | null {
  const e = v === undefined || v === null ? '' : String(v).trim(); if (!e) return null;
  if (!(EFFORTS as readonly string[]).includes(e)) throw new Error(`effort inconnu : ${EFFORTS.join(', ')}`);
  return e;
}
const WHENS = ['always', 'pass', 'fail', 'ok', 'fix'];
const TYPES: StepType[] = ['input', 'agent', 'script', 'gate', 'command', 'team'];
export const TEAM_MAX_TASKS = 20;
/** Ce qu'un lancement garde de sa demande (pipeline_runs.task, la section « ## Tâche » des agents): au-delà, coupée. */
export const TASK_MAX = 20_000;
const COMMANDS = ['ship'];
const TPL = /\{\{\s*([^}]+?)\s*\}\}/g;

export function verdictName(step: Step): string | null {
  const v = step.verdict ?? (step.type === 'script' ? '.hub/verdict.json' : undefined);
  return v ? v.replace(/^\.hub\//, '') : null;
}

const tasksFile = (team: Step) => (team.tasks ?? '.hub/tasks.json').replace(/^\.hub\//, '');

/** « Rapide », pour une petite tâche: les étapes que ce lancement saute. Restent celles qui font le changement et tes
 *  relectures. Sautés: l'agent qui découpe le travail d'une équipe (un seul dev prend toute la demande), celui qui analyse
 *  (plan) ou écrit la connaissance du projet, et ceux qui vérifient (verdict), seulement si une relecture humaine vient après
 *  eux: un workflow sans relecture garde ses vérifications. */
export function fastSkips(p: { steps: Step[]; edges: Edge[] }): string[] {
  const changes = new Set(codeChangers(p.steps)); const step = (id: string) => p.steps.find(s => s.id === id);
  const next = (id: string) => p.edges.filter(e => e.from === id && ['always', 'pass'].includes(e.when ?? 'always')).map(e => e.to);
  const readByYou = (id: string) => {
    const seen = new Set<string>([id]); const todo = [id];
    while (todo.length) for (const n of next(todo.pop()!)) { if (seen.has(n)) continue; seen.add(n); if (step(n)?.type === 'gate') return true; todo.push(n); }
    return false;
  };
  return p.steps.filter(s => s.type === 'agent' && (p.edges.some(e => e.from === s.id && step(e.to)?.type === 'team')
    || (!changes.has(s.id) && (s.plan || s.knowledge || (verdictName(s) !== null && readByYou(s.id)))))).map(s => s.id);
}
/** La consigne d'un lancement rapide, pour l'agent qui fait le changement. */
const FAST_BRIEF = `## Petite tâche : va droit au but
L'utilisateur a choisi le mode rapide : il relit et teste lui-même juste après toi.
- Cherche tout de suite les fichiers concernés (Grep), ne lis que ceux-là, et fais le plus petit changement qui répond à la demande.
- Vérifie seulement ce que tu as touché (le test de ces fichiers, les types), pas toute la suite de tests ni un build complet.
- Pas de plan, pas de documentation, pas de nettoyage à côté.
- Commite, puis termine en deux ou trois phrases : ce qui change, et où le voir.`;

export function validatePipeline(raw: unknown, ctx: ValidationCtx = {}): Validation {
  const errors: string[] = []; const warnings: string[] = [];
  const err = (m: string) => errors.push(m);
  if (!raw || typeof raw !== 'object') return { errors: ['le YAML doit être un objet'], warnings };
  const r = raw as any;
  if (typeof r.name !== 'string' || !ID_RE.test(r.name)) err('name: requis, minuscules/chiffres/-/_');
  if (r.repo !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(r.repo))) err('repo: nom invalide');
  if (!Array.isArray(r.steps) || r.steps.length === 0) return { errors: [...errors, 'steps: au moins une étape'], warnings };
  const steps: Step[] = []; const ids = new Set<string>();
  for (const [i, s] of r.steps.entries()) {
    const w = `steps[${i}]`;
    if (!s || typeof s !== 'object') { err(`${w}: objet attendu`); continue; }
    if (typeof s.id !== 'string' || !ID_RE.test(s.id)) { err(`${w}.id: invalide`); continue; }
    if (ids.has(s.id)) { err(`${s.id}: id en double`); continue; }
    ids.add(s.id);
    const type: StepType = s.type ?? 'agent';
    if (!TYPES.includes(type)) { err(`${s.id}: type "${s.type}" inconnu`); continue; }
    const st: Step = { ...s, id: s.id, type };
    if (s.tools !== undefined && (!Array.isArray(s.tools) || s.tools.some((t: unknown) => typeof t !== 'string'))) err(`${s.id}.tools: liste de textes attendue`);
    if (s.browser !== undefined && typeof s.browser !== 'boolean') err(`${s.id}.browser: true ou false`);
    else if (s.browser && type !== 'agent' && type !== 'team') err(`${s.id}.browser: réservé aux étapes agent et équipe`);
    else if (s.browser && ctx.nodes && !ctx.nodes.some(n => n.caps.includes('docker'))) err(`${s.id}.browser: aucune VM Docker (machine avec la capacité « docker »)`);
    if (s.mcp !== undefined) {
      const list = s.mcp === 'none' ? [] : s.mcp;
      if (!Array.isArray(list) || list.some((n: unknown) => typeof n !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(n))) err(`${s.id}.mcp: "none" ou liste de noms de serveurs MCP`);
      else if (type !== 'agent' && type !== 'team' && list.length) err(`${s.id}.mcp: réservé aux étapes agent et équipe`);
      else if (ctx.mcp) for (const n of list as string[]) if (!ctx.mcp.has(n)) err(`${s.id}: serveur MCP "${n}" absent de infra/mcp.yml`);
    }
    if (type === 'agent' || type === 'script' || type === 'team') {
      if (!st.node_cap) err(`${s.id}: node_cap requis`);
      else if (ctx.nodes && !ctx.nodes.some(n => n.caps.includes(st.node_cap!))) err(`${s.id}: aucun nœud n'a la capacité "${st.node_cap}"`);
      if (!(st.repo ?? r.repo) && !ctx.repoAtLaunch) err(`${s.id}: repo requis (sur l'étape ou le pipeline)`);
    }
    if (type === 'agent' || type === 'team') {
      if (!st.role || !/^[a-z0-9_-]+$/.test(st.role)) err(`${s.id}: role requis`);
      else if (ctx.roles && !ctx.roles.has(st.role)) err(`${s.id}: rôle "${st.role}" introuvable dans Brains`);
      for (const t of st.tools ?? []) if (/^Bash(\(\*\))?$/.test(t)) warnings.push(`${s.id}: outil "${t}" très large (à isoler dans un conteneur jetable)`);
    }
    if (type === 'team') {
      if (s.agents !== undefined && (!Number.isInteger(s.agents) || s.agents < 1 || s.agents > 10)) err(`${s.id}.agents: nombre d'agents dev entre 1 et 10`);
      if (s.merge !== undefined && typeof s.merge !== 'boolean') err(`${s.id}.merge: true ou false`);
      if (s.tasks !== undefined && !/^\.hub\/[a-z0-9][a-z0-9._-]*$/.test(String(s.tasks))) err(`${s.id}.tasks: attendu .hub/<fichier>`);
      for (const k of ['verdict', 'detach', 'plan', 'push', 'script', 'preview'] as const) if (s[k] !== undefined) err(`${s.id}.${k}: pas pour une équipe (chaque dev pousse sa branche, le hub fusionne)`);
    } else if (s.agents !== undefined || s.merge !== undefined || s.tasks !== undefined) err(`${s.id}: agents, tasks et merge sont réservés aux étapes équipe (type: team)`);
    if (type === 'script') {
      if (!st.script || !/^[a-z0-9_-]+$/.test(st.script)) err(`${s.id}: script requis`);
      else if (ctx.scripts && !ctx.scripts.has(st.script)) err(`${s.id}: script "${st.script}" absent de la liste blanche`);
    }
    if (type === 'command' && !COMMANDS.includes(String(st.command))) err(`${s.id}: command doit être parmi ${COMMANDS.join(', ')}`);
    if (st.model !== undefined && ((type !== 'agent' && type !== 'team') || typeof st.model !== 'string' || !MODEL_RE.test(st.model))) err(`${s.id}.model: réservé aux agents, alias (sonnet, opus, haiku) ou nom de modèle`);
    if (st.effort !== undefined && ((type !== 'agent' && type !== 'team') || !(EFFORTS as readonly unknown[]).includes(st.effort))) err(`${s.id}.effort: réservé aux agents et aux équipes : ${EFFORTS.join(', ')}`);
    if (st.plan !== undefined && (type !== 'agent' || typeof st.plan !== 'boolean')) err(`${s.id}.plan: réservé aux agents (true ou false)`);
    if (st.knowledge !== undefined && (type !== 'agent' || typeof st.knowledge !== 'boolean')) err(`${s.id}.knowledge: réservé aux étapes agent (true ou false)`);
    if (st.model === 'auto' && !r.steps.some((x: any) => x && x.plan === true && (x.type ?? 'agent') === 'agent')) err(`${s.id}.model: « auto » demande une étape d'analyse (plan: true) qui choisit le modèle`);
    if (st.verdict !== undefined && !/^\.hub\/[a-z0-9][a-z0-9._-]*$/.test(st.verdict)) err(`${s.id}.verdict: attendu .hub/<fichier>`);
    if (s.preview !== undefined) {
      const pv = s.preview;
      if (type !== 'gate') err(`${s.id}.preview: réservé aux portes humaines`);
      else if (typeof pv === 'boolean') { /* true: par défaut (serveur de test du projet) · false: aucune application */ }
      else if (!pv || typeof pv !== 'object') err(`${s.id}.preview: objet attendu (node_cap, script, open), ou false pour aucune application`);
      else {
        if (typeof pv.node_cap !== 'string' || !pv.node_cap) err(`${s.id}.preview.node_cap: requis (machine qui fait tourner l'application)`);
        else if (ctx.nodes && !ctx.nodes.some(n => n.caps.includes(pv.node_cap))) err(`${s.id}.preview: aucun nœud n'a la capacité "${pv.node_cap}"`);
        const sc = pv.script ?? 'preview';
        if (!/^[a-z0-9_-]+$/.test(String(sc))) err(`${s.id}.preview.script: nom invalide`);
        else if (ctx.scripts && !ctx.scripts.has(sc)) err(`${s.id}.preview: script "${sc}" absent de la liste blanche (hub.yml: scripts)`);
        if (pv.open !== undefined && !/^\/(?!\/)[^\s]*$/.test(String(pv.open))) err(`${s.id}.preview.open: chemin commençant par /`);
        if (!(pv.repo ?? r.repo) && !ctx.repoAtLaunch) err(`${s.id}.preview: repo requis (sur l'aperçu ou le pipeline)`);
      }
    }
    if (st.join !== undefined && !['any', 'all'].includes(st.join)) err(`${s.id}.join: any ou all`);
    if (st.on_denied !== undefined && !['auto', 'pause', 'ignore'].includes(st.on_denied)) err(`${s.id}.on_denied: auto, pause ou ignore`);
    steps.push(st);
  }
  const byId = new Map(steps.map(s => [s.id, s]));
  const edges: Edge[] = []; const eids = new Set<string>();
  if (r.edges !== undefined && !Array.isArray(r.edges)) err('edges: liste attendue');
  for (const [i, e] of (Array.isArray(r.edges) ? r.edges : []).entries()) {
    const id = typeof e?.id === 'string' ? e.id : `e${i + 1}`;
    if (!ID_RE.test(id)) { err(`edges[${i}].id: invalide`); continue; }
    if (eids.has(id)) { err(`${id}: flèche en double`); continue; }
    eids.add(id);
    const ed: Edge = { ...e, id };
    if (!byId.has(ed.from)) err(`${id}: from "${ed.from}" inconnu`);
    if (!byId.has(ed.to)) err(`${id}: to "${ed.to}" inconnu`);
    if (ed.when !== undefined && !WHENS.includes(ed.when)) err(`${id}: when "${ed.when}" invalide (${WHENS.join(', ')})`);
    if (ed.max !== undefined && (!Number.isInteger(ed.max) || ed.max < 1 || ed.max > 50)) err(`${id}: max entre 1 et 50`);
    if (ed.then !== undefined && ed.then !== 'stuck') err(`${id}: then ne peut être que "stuck"`);
    for (const f of ed.handoff?.files ?? []) if (!FILE_RE.test(String(f))) err(`${id}: handoff.files "${f}" invalide`);
    const src = byId.get(ed.from); const w = ed.when ?? 'always';
    if (src) {
      if (src.type === 'gate' && !['ok', 'fix', 'always'].includes(w)) err(`${id}: depuis une porte, when doit être ok ou fix`);
      if (src.type !== 'gate' && (w === 'ok' || w === 'fix')) err(`${id}: ok/fix réservés aux portes`);
      if (src.type === 'input' && w !== 'always') err(`${id}: depuis une entrée, when doit être always`);
      if ((w === 'pass' || w === 'fail') && !['agent', 'script', 'team'].includes(src.type)) err(`${id}: pass/fail réservés aux agents, scripts et équipes`);
      if ((w === 'pass' || w === 'fail') && src.type === 'agent' && !src.verdict) warnings.push(`${id}: ${ed.from} sans verdict, pass/fail suivra le code de sortie`);
    }
    if (byId.get(ed.to)?.type === 'input') err(`${id}: une entrée ne peut pas être une destination`);
    for (const m of String(ed.label ?? '').matchAll(TPL)) {
      const v = m[1]!;
      if (v === 'task' || v === 'human.comment' || v === 'base') continue;
      const mm = v.match(/^from\.([a-z0-9_-]+)\.(summary|file\.([a-z0-9][a-z0-9._-]*))$/);
      if (!mm) err(`${id}: variable {{${v}}} inconnue`);
      else if (!byId.has(mm[1]!)) err(`${id}: {{${v}}} référence une étape inconnue`);
    }
    edges.push(ed);
  }
  if (errors.length) return { errors, warnings };
  // au moins une entrée, atteignabilité, boucles bornées, detach => un push en amont
  const inputs = steps.filter(s => s.type === 'input');
  if (inputs.length === 0) err('au moins une étape de type input');
  const seen = new Set<string>(); const stack = inputs.map(s => s.id);
  while (stack.length) { const x = stack.pop()!; if (seen.has(x)) continue; seen.add(x); for (const e of edges) if (e.from === x) stack.push(e.to); }
  for (const s of steps) if (!seen.has(s.id)) err(`${s.id}: inatteignable depuis une entrée`);
  const free = edges.filter(e => e.max === undefined);
  const color = new Map<string, number>();
  const visit = (n: string, path: string[]): boolean => {
    color.set(n, 1);
    for (const e of free.filter(x => x.from === n)) {
      const c = color.get(e.to) ?? 0;
      if (c === 1) { err(`boucle sans max: ${[...path, n, e.to].join(' → ')} (ajoute max sur la flèche de retour)`); return true; }
      if (c === 0 && visit(e.to, [...path, n])) return true;
    }
    color.set(n, 2); return false;
  };
  for (const s of steps) if (!color.get(s.id)) visit(s.id, []);
  for (const s of steps.filter(x => x.type === 'team')) {
    const ins = edges.filter(e => e.to === s.id);
    if (ins.some(e => byId.get(e.from)?.type !== 'agent')) err(`${s.id}: une équipe reçoit sa liste de tâches d'une étape agent (le manager), pas de « ${ins.find(e => byId.get(e.from)?.type !== 'agent')!.from} »`);
  }
  // connaissance du projet: écrite par un agent, elle atteindra les autres agents du projet. Elle n'est enregistrée qu'à
  // l'approbation d'une relecture humaine qui la suit: sans relecture après l'étape, elle ne le serait jamais
  for (const s of steps.filter(x => x.knowledge)) {
    const after = new Set<string>(); const st = edges.filter(e => e.from === s.id).map(e => e.to);
    while (st.length) { const x = st.pop()!; if (after.has(x)) continue; after.add(x); for (const e of edges) if (e.from === x) st.push(e.to); }
    if (![...after].some(x => byId.get(x)?.type === 'gate')) err(`${s.id}.knowledge: une relecture humaine (type: gate) doit venir après cette étape : la connaissance du projet n'est enregistrée qu'à ton approbation`);
  }
  for (const s of steps.filter(x => x.detach)) {
    const repo = s.repo ?? r.repo;
    if (!steps.some(p => (p.push || p.type === 'team') && (p.repo ?? r.repo) === repo)) err(`${s.id}: detach exige une étape en amont avec push: true (ou une équipe) sur le repo "${repo}"`);
  }
  if (errors.length) return { errors, warnings };
  return { pipeline: { name: r.name, repo: r.repo, steps, edges }, errors, warnings };
}

export function parsePipelineText(text: string, ctx: ValidationCtx = {}): Validation {
  let raw: unknown;
  try { raw = parseYaml(text); } catch (e) { return { errors: [`YAML invalide: ${(e as Error).message}`], warnings: [] }; }
  return validatePipeline(raw, ctx);
}

/** Modifie une flèche ou des positions en gardant les commentaires du YAML. */
export function patchYaml(text: string, patch: { edge?: { id: string; set: Record<string, unknown> }; positions?: Record<string, { x: number; y: number }>; field?: 'ui' | 'ui_live' }): string {
  const doc = parseDocument(text);
  if (patch.edge) {
    const edges = doc.get('edges', true);
    let hit = false;
    if (isSeq(edges)) for (const it of edges.items) if (isMap(it) && it.get('id') === patch.edge.id) {
      hit = true;
      for (const [k, v] of Object.entries(patch.edge.set)) { if (v === undefined || v === '' || v === null) it.delete(k); else it.set(k, v); }
    }
    if (!hit) throw new Error(`flèche "${patch.edge.id}" introuvable`);
  }
  if (patch.positions) {
    const steps = doc.get('steps', true);
    if (isSeq(steps)) for (const it of steps.items) if (isMap(it)) {
      const p = patch.positions[String(it.get('id'))];
      if (p) it.set(patch.field ?? 'ui', doc.createNode({ x: Math.round(p.x), y: Math.round(p.y) }, { flow: true } as any));
    }
  }
  return doc.toString();
}

// ───────────────────────────── moteur ─────────────────────────────
interface PRow {
  id: string; pipeline: string; spec: string; task: string; repo: string; branch: string; state: string;
  stuck_reason: string | null; stuck_step: string | null; stuck_entry: string | null; skip: string | null; iterations: string; fired: string; worktrees: string; step_runs: string;
  created_at: number; finished_at: number | null;
  /** Images qui attendent à une étape sans agent (script, relecture), par étape: JSON { étape: [identifiants d'uploads] }. */
  carry: string | null;
  /** Connaissance du projet proposée par une étape « knowledge: true », en attente de la relecture humaine qui la suit
   *  (knowledge_at: quand elle a été proposée). Enregistrée dans les Brains à l'approbation, puis effacée d'ici. */
  knowledge: string | null; knowledge_at: number | null; knowledge_step: string | null;
  /** Branche de base choisie pour ce lancement (une tâche peut en choisir une autre); null: celle du projet. */
  base: string | null;
  /** Application de la prochaine relecture, lancée dès l'étape d'avant (test): un run « preview » sans relecture encore. */
  app_run: string | null;
  /** Lancement rapide (« Rapide »): voir fastSkips. */
  fast: number | null;
  /** Modèle et effort choisis pour la tâche: ils passent avant ceux des étapes, pour tous ses agents. null: ceux du workflow. */
  model: string | null; effort: string | null;
  /** Correction rapide: l'étape qui corrige rend la main à cette relecture, sans repasser par le test. JSON { step, gate }. */
  direct: string | null;
  /** Synchronisation avec la branche de base: la dernière (JSON SyncState), et les étapes qui attendent sa fin (JSON Entry[]). */
  sync: string | null; sync_wait: string | null;
  /** Livré: les bases déjà prises par ses pull requests encore ouvertes (JSON { dépôt: commit }); null: plus rien à suivre. */
  delivered: string | null;
}
interface SyncState { state: 'ok' | 'conflict'; at: number; tries: number }
interface SyncVerdict { verdict?: string; merged?: { repo: string; branch: string }[]; conflicts?: { repo: string; branch: string; files: string }[]; open?: number; closed?: number }
/** Conflits de suite confiés à un agent avant de s'arrêter et de te le dire. */
const SYNC_TRIES = 3;
/** Une pull request ouverte est gardée à jour pendant 30 jours. */
const DELIVERED_MS = 30 * 86_400_000;
/** Entrée d'une étape qui n'a pas pu partir (aucun agent, aucun serveur): gardée avec l'arrêt, « Relancer » repart d'elle.
 *  images: celles de l'humain (décision de relecture, lancement) qui devaient partir avec elle. */
interface Entry { step: string; edge: string; fromRun: string | null; human?: string; images?: string[] }
const FILE_CAP = 50_000;
/** Connaissance du projet: réécrite à chaque fois, jamais allongée sans fin. */
export const KNOWLEDGE_MAX = 8000;
/** Le texte d'un agent pour la connaissance du projet: sans caractères de contrôle ni secrets (redact), coupé à 8 000
 *  caractères sur une fin de ligne. Vide: rien à garder. */
export function cleanKnowledge(txt: string): string {
  let t = redact(String(txt ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')).trim();
  // le titre que le hub met lui-même au fichier, recopié par l'agent: pas deux fois
  t = t.replace(/^# Connaissance du projet[^\n]*\n+(> [^\n]*\n+)*/, '').trim();
  if (t.length > KNOWLEDGE_MAX) { const cut = t.slice(0, KNOWLEDGE_MAX); const nl = cut.lastIndexOf('\n'); t = `${(nl > KNOWLEDGE_MAX / 2 ? cut.slice(0, nl) : cut).trimEnd()}\n\n_(coupée à ${KNOWLEDGE_MAX} caractères)_`; }
  return t;
}

// ───────────── correction demandée à une relecture ─────────────
/** Route implicite d'une correction: une relecture sans flèche « fix » renvoie la correction au premier agent du workflow qui
 *  mène à elle. Flèche synthétique, jamais dans le YAML ni dans la carte (spec.edges); ses passages comptent comme les autres. */
export const FIX_PREFIX = '__fix:';
const WHO: Record<string, string> = { build: 'le dev', dev: 'le dev', fix: 'le dev', manager: 'le manager', test: 'le testeur', qa: 'le testeur',
  review: 'le relecteur', reviewer: 'le relecteur', architect: 'l\'architecte', security: 'l\'agent sécurité', docs: 'le rédacteur', design: 'le designer' };
/** Qui est une étape, en mots simples (« le manager », « l'équipe de devs »): jamais l'identifiant seul. */
export function whoOf(s: Pick<Step, 'id' | 'type' | 'role'>): string {
  if (s.type === 'team') return 'l\'équipe de devs';
  return WHO[s.role ?? ''] ?? WHO[s.id] ?? (s.role ? `l'agent « ${s.role} »` : `l'étape « ${s.id} »`);
}
/** « au manager », « à l'équipe de devs », « à Dev 2 ». */
export const toWho = (who: string) => who.startsWith('le ') ? `au ${who.slice(3)}` : who.startsWith('les ') ? `aux ${who.slice(4)}` : `à ${who}`;

/** Où repart une correction demandée à cette relecture: la flèche « fix » du workflow, sinon le premier agent (hors agents à
 *  part, detach) d'où l'on arrive à la relecture (le plus proche du départ, puis l'ordre du workflow); à défaut une équipe.
 *  null: personne ne peut la recevoir. */
export function fixRoute(p: Pipeline, gateId: string): { edge: Edge; explicit: boolean } | null {
  const own = p.edges.find(e => e.from === gateId && e.when === 'fix');
  if (own) return { edge: own, explicit: true };
  const dist = new Map<string, number>(); const todo = p.steps.filter(s => s.type === 'input').map(s => s.id);
  for (const id of todo) dist.set(id, 0);
  while (todo.length) { const id = todo.shift()!; for (const e of p.edges.filter(x => x.from === id)) if (!dist.has(e.to)) { dist.set(e.to, dist.get(id)! + 1); todo.push(e.to); } }
  const reaches = (from: string) => { const seen = new Set([from]); const q = [from]; while (q.length) { const id = q.shift()!; for (const e of p.edges.filter(x => x.from === id)) { if (e.to === gateId) return true; if (!seen.has(e.to)) { seen.add(e.to); q.push(e.to); } } } return false; };
  const order = (list: Step[]) => list.filter(s => !s.detach && reaches(s.id)).sort((a, b) => (dist.get(a.id) ?? 1e9) - (dist.get(b.id) ?? 1e9) || p.steps.indexOf(a) - p.steps.indexOf(b));
  const to = order(p.steps.filter(s => s.type === 'agent'))[0] ?? order(p.steps.filter(s => s.type === 'team'))[0];
  if (!to) return null;
  return { explicit: false, edge: { id: `${FIX_PREFIX}${gateId}`, from: gateId, to: to.id, when: 'fix', label: 'Correction demandée à la relecture : {{human.comment}}' } };
}
/** Pourquoi personne ne peut recevoir une correction de cette relecture (fixTarget null): le refus de la décision, et pour
 *  l'interface l'infobulle de « Demander une correction » (fixWhy). Les mots de l'éditeur, jamais « fix » ni un identifiant. */
export const NO_FIX_WHY = 'Personne ne peut recevoir une correction : ce workflow n\'a pas d\'agent avant cette relecture. Valide-la, ou ajoute dans l\'éditeur du workflow une flèche « si tu demandes une correction » qui part de la relecture.';
/** Pour l'interface (relecture, tâche): l'étape qui recevra la correction, en mots simples; null si aucune. */
export function fixTargetOf(p: Pipeline, gateId: string): { stepId: string; label: string } | null {
  const r = fixRoute(p, gateId); const s = r && p.steps.find(x => x.id === r.edge.to);
  return s ? { stepId: s.id, label: whoOf(s) } : null;
}
// Flèches du hub, jamais dans la carte: correction confiée à une seule étape (rapide), retour direct à la relecture, conflit
// de branches confié à un agent. L'identifiant porte l'étape visée: « Relancer » les retrouve.
export const DIRECT_PREFIX = '__direct:'; const BACK_PREFIX = '__back:'; const SYNC_PREFIX = '__sync:';
const HUB_EDGE: Record<string, string> = { [DIRECT_PREFIX]: 'Correction demandée à la relecture : {{human.comment}}', [BACK_PREFIX]: '', [SYNC_PREFIX]: '{{human.comment}}' };
const hubEdge = (prefix: string, to: string): Edge => ({ id: `${prefix}${to}`, from: to, to, when: 'always', ...(HUB_EDGE[prefix] ? { label: HUB_EDGE[prefix] } : {}) });
/** Une correction ou un conflit donné tout droit à une étape: une équipe n'y met qu'un dev, sans redécoupage. */
const isSolo = (id: string) => id.startsWith(DIRECT_PREFIX) || id.startsWith(SYNC_PREFIX);

/** Correction rapide: l'étape qui corrige (le dev; l'équipe plutôt que le manager qui la nourrit), et ce qui ne repasse pas
 *  avant la relecture. null: rien à sauter (la correction revient déjà tout droit), ou personne pour corriger. */
export function directFix(p: Pipeline, gateId: string): { edge: Edge; stepId: string; label: string; skips: string[] } | null {
  const r = fixRoute(p, gateId); const first = r && p.steps.find(s => s.id === r.edge.to); if (!r || !first) return null;
  const team = first.type === 'agent' ? p.edges.filter(e => e.from === first.id).map(e => p.steps.find(s => s.id === e.to)).find(s => s?.type === 'team') : undefined;
  const to = team ?? first; if (to.type !== 'agent' && to.type !== 'team') return null;
  const walk = (from: string, back: boolean) => { const seen = new Set<string>(); const q = [from];
    while (q.length) { const id = q.shift()!; for (const e of p.edges) { if (e.when === 'fix' || e.when === 'fail' || (back ? e.to : e.from) !== id) continue; const n = back ? e.from : e.to; if (n !== gateId && !seen.has(n)) { seen.add(n); q.push(n); } } } return seen; };
  const after = walk(to.id, false); const before = walk(gateId, true);
  const skips = p.steps.filter(s => s.id !== to.id && s.type !== 'input' && s.type !== 'gate' && after.has(s.id) && before.has(s.id)).map(whoOf);
  if (!skips.length) return null;
  return { edge: team ? hubEdge(DIRECT_PREFIX, to.id) : r.edge, stepId: to.id, label: to.type === 'team' ? 'un dev' : whoOf(to), skips: [...new Set(skips)] };
}
export interface DirectInfo { stepId: string; label: string; skips: string[] }
const directInfo = (p: Pipeline, gateId: string): DirectInfo | null => { const d = directFix(p, gateId); return d && { stepId: d.stepId, label: d.label, skips: d.skips }; };
/** Une flèche du workflow, ou une du hub (route implicite d'une correction __fix:<relecture>, correction rapide, conflit). */
function edgeById(p: Pipeline, id: string): Edge | undefined {
  for (const k of [DIRECT_PREFIX, BACK_PREFIX, SYNC_PREFIX]) if (id.startsWith(k)) { const to = id.slice(k.length); return p.steps.some(s => s.id === to) ? hubEdge(k, to) : undefined; }
  if (id.startsWith(FIX_PREFIX)) { const r = fixRoute(p, id.slice(FIX_PREFIX.length)); return r && !r.explicit ? r.edge : undefined; }
  return p.edges.find(e => e.id === id);
}

export interface TeamTask {
  pipeline_run_id: string; step_id: string; round: number; key: string; position: number; title: string; details: string | null; ref: string | null;
  state: 'todo' | 'running' | 'done' | 'failed' | 'cancelled'; agent: number | null; run_id: string | null; branch: string;
  ext_source: string | null; ext_id: string | null; ext_url: string | null; note: string | null; created_at: number; updated_at: number;
}
interface TeamRound { pipeline_run_id: string; step_id: string; round: number; mission: string | null; state: 'running' | 'merging' | 'done' | 'conflict'; merge_run: string | null; created_at: number;
  /** Images de l'humain (correction envoyée à l'équipe): jointes à chaque dev de la manche. JSON d'identifiants d'uploads. */
  images?: string | null }
interface ParsedTask { key: string; title: string; details: string; ref?: string }
const TASK_STATE: Record<string, string> = { todo: 'à faire', running: 'en cours', done: 'faite', failed: 'en échec', cancelled: 'annulée' };

/** Ce qu'un dev reçoit de sa tâche, au plus (en octets): la consigne part en un seul argument de commande (128 Ko sous
 *  Linux), avec la mission commune et la demande d'origine. */
const DETAILS_MAX = 80_000;
const DETAILS_CUT = '\n\n[…] (détail coupé par le hub : trop long)';
const LIST_BAD = 'liste des tâches illisible';
/** Pourquoi une liste ne se lit pas: coupée en route plutôt que mal écrite, si c'est le cas. */
const listWhy = (txt: string, e: unknown) => {
  const cut = cutArtifact(txt);
  return cut === 'old' ? OLD_SCRIPTS : cut === 'big' ? 'fichier trop gros (plus de 2 Mo)' : (e as Error).message;
};
const OLD_SCRIPTS = 'coupée à 200 Ko à la lecture, les scripts du hub ne sont pas encore à jour sur cette machine (page Serveurs)';

/** Le découpage écrit par le manager: {"tasks":[{"id","title","details","ref"}]} (1 à 20 tâches). */
export function parseTeamTasks(txt: string): ParsedTask[] {
  let j: any; try { j = JSON.parse(txt); } catch { throw new Error('JSON invalide'); }
  const list = Array.isArray(j) ? j : j?.tasks ?? j?.taches;
  if (!Array.isArray(list) || !list.length) throw new Error('attendu {"tasks":[…]} avec au moins une tâche');
  if (list.length > TEAM_MAX_TASKS) throw new Error(`${list.length} tâches : ${TEAM_MAX_TASKS} au plus`);
  const seen = new Set<string>();
  return list.map((t: any, i: number) => {
    if (!t || typeof t !== 'object') throw new Error(`tâche ${i + 1} : objet attendu`);
    const title = String(t.title ?? t.titre ?? '').trim().slice(0, 200);
    if (!title) throw new Error(`tâche ${i + 1} : title manquant`);
    let key = String(t.id ?? '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(key) || seen.has(key)) key = `t${i + 1}`;
    while (seen.has(key)) key = `${key}-${i + 1}`;
    seen.add(key);
    const ref = t.ref ?? t.external_id; const all = String(t.details ?? t.description ?? '');
    const details = Buffer.byteLength(all) > DETAILS_MAX ? Buffer.from(all).subarray(0, DETAILS_MAX).toString('utf8').replace(/\uFFFD+$/, '') + DETAILS_CUT : all;
    return { key, title, details, ...(ref !== undefined && ref !== null && String(ref).trim() ? { ref: String(ref).trim().slice(0, 120) } : {}) };
  });
}

const ACTIVE_RUN = ['pending', 'starting', 'running'];
const TERMINAL = ['done', 'failed', 'lost', 'cancelled'];

/** Réglages du projet (page « Réglages du projet ») que le moteur respecte: serveurs d'une équipe, taille de l'équipe de devs,
 *  contexte du projet (Brains) ajouté aux missions. Absent: comportement d'avant (capacités seules, agents: N de l'étape). */
export interface EngineHooks {
  servers?: (repo: string, step: Step) => string[] | null;
  teamSize?: (repo: string, step: Step) => number | null;
  context?: (repo: string) => string;
  /** Où lancer l'application d'une relecture (porte sans bloc « preview »): la VM Docker « Test et hébergement » du projet,
   *  la machine qui a le code et l'accès à cette VM, le nom de l'application. Sinon ce qui manque dans les réglages du projet. */
  previewTarget?: (repo: string) => PreviewTarget | 'no-host' | 'no-node' | 'no-access';
  /** La VM Docker où les agents d'une machine lancent (et voient) leurs conteneurs. */
  dockerVmOf?: (nodeId: string) => string | undefined;
  /** La branche de base d'un dépôt du projet ({{base}}): celle des réglages, sinon sa branche par défaut vue par les
   *  machines; null si personne ne la connaît encore. */
  baseOf?: (project: string, repo: string) => string | null;
  /** La relecture s'ouvre: l'application laissée en marche par le test, si un agent en a donné une. null: aucune, le moteur
   *  prend tout de suite celle préparée pendant le test, sinon lance celle de la branche; sinon la vérification (true:
   *  réutilisée; false: la préparée ou celle de la branche). prepared: l'application préparée, si l'adresse du testeur est
   *  la sienne, ce n'en est pas une autre (false). */
  reusePreview?: (gateId: string, prepared?: string | null) => Promise<boolean> | null;
  /** La relecture reprend l'application préparée pendant l'étape d'avant: le hub la suit dès maintenant. */
  trackPreview?: (runId: string) => void;
  /** Connaissance du projet (Brains: projects/<projet>/knowledge.md): la version actuelle, donnée à l'étape qui la réécrit. */
  knowledge?: (project: string) => string;
  /** Enregistre (et publie) la connaissance du projet approuvée à une relecture. */
  saveKnowledge?: (project: string, text: string, why: string) => Promise<unknown>;
  /** Livraison (ship): la pull request de la branche dans son dépôt et dans chacun des dépôts liés au projet (front, back…).
   *  title: la 1re ligne de la tâche. Par dépôt: son adresse (exists: déjà ouverte), passé (rien de changé) ou l'erreur. */
  /** Le commit actuel, sur origin, de la branche de base du projet et de chacun de ses dépôts liés (null: illisible
   *  maintenant); base: celle choisie pour la tâche. */
  baseShas?: (project: string, base: string | null) => Promise<Record<string, string> | null>;
  openPrs?: (o: { prId: string; project: string; branch: string; base: string | null; title: string; pipeline: string }) => Promise<PrOutcome[]>;
}
export interface PrOutcome { repo: string; url?: string | null; exists?: true; skipped?: true; reason?: string; error?: string }
export interface PreviewTarget { host: string; node: string; app: string }
/** Pour l'agent qui teste dans le navigateur: l'application de la branche que le hub construit déjà, celle que la personne
 *  relira ensuite (pile Docker « hub-<run> » de la VM, même accès Docker que l'agent). */
export function appBrief(runId: string): string {
  const k = `hub-${runId}`;
  return `\n\n## Application de la branche : déjà lancée par le hub
Le hub construit et lance lui-même l'application de la branche : c'est la pile Docker « ${k} » de la VM Docker, celle que la personne relira ensuite. Teste-la au lieu d'en lancer une autre : pas de \`docker compose up\` de l'application (une 2e construction, longue, pour rien).
- Où elle en est : \`docker compose -p ${k} ps\`. Vide ou en démarrage : elle se construit encore (plusieurs minutes possibles). En attendant, fais ce qui n'a pas besoin d'elle (lecture du code, tests unitaires), puis revérifie (\`sleep 30\` entre deux essais).
- Son adresse, la même que pour la personne : \`docker compose -p ${k} port <service> <port>\` donne le port publié sur la VM ($HUB_DOCKER_ADDR). Ou relie ton navigateur au réseau de la pile (\`docker network connect ${k}_default <ton navigateur>\`) et ouvre \`http://<service>:<port>\`.
- Ne l'arrête pas, ne la reconstruis pas, ne la modifie pas : le hub l'arrête quand la relecture est décidée.
- Ne mets pas son adresse dans « app » de \`.hub/review.json\` : le hub la connaît déjà (« summary » et « open » restent utiles).
- Une autre pile de l'application qui tourne encore (celle d'un test précédent, par exemple) n'a pas le dernier code : ne la répare pas et n'y applique pas de correctif à la main (de longues minutes pour rien), teste celle du hub.
- Si elle ne démarre pas, dis-le dans ton résultat avec la fin de \`docker compose -p ${k} logs\` : c'est un défaut à corriger.`;
}
const PREVIEW_WHY = {
  disabled: 'cette relecture n\'a pas d\'application de test (preview: false dans le workflow)',
  'no-repo': 'ce workflow n\'a pas de projet : pas d\'application à lancer',
  'no-host': 'aucun serveur « Test et hébergement » dans les réglages du projet',
  'no-node': 'aucun serveur de test ou de dev dans les réglages du projet pour lancer l\'application',
  'no-access': 'aucune machine du projet n\'a accès à son serveur « Test et hébergement » (Infrastructure → VM Docker)',
  'no-script': 'le script « preview » n\'est pas autorisé par le hub (hub.yml : scripts)',
};
/** Ce que fait une relecture pour son application: bloc « preview » du workflow, serveur de test du projet, ou rien (et pourquoi). */
export type PreviewPlan =
  | { mode: 'explicit'; project: string }
  | { mode: 'auto'; project: string; target: PreviewTarget }
  | { mode: 'none'; project: string; reason: 'disabled' | 'no-repo' | 'no-host' | 'no-node' | 'no-access' | 'no-script' };
export interface EngineOptions { db: Db; runs: RunManager; nodes: () => NodeConf[]; ctx: () => ValidationCtx; log?: (m: string) => void; hooks?: EngineHooks }

/** Une entrée de la session d'une étape, pour la console: ce qui a lancé le run (prompt plafonné) et où il en est. */
const modelOf = (x: RunRow): string | null => { try { return (JSON.parse(x.task) as TaskSpec).model ?? null; } catch { return null; } };
export function chainEntry(x: RunRow) {
  let t: Partial<TaskSpec> = {}; try { t = JSON.parse(x.task); } catch { /* tâche illisible */ }
  return { id: x.id, state: x.state, parent: x.parent_run_id, chat: x.purpose === 'chat' || undefined, at: x.created_at, node: x.node_id, kind: t.kind ?? 'agent', prompt: String(t.prompt ?? '').slice(0, 1500),
    attachments: runAttachments(t) };   // les images du message humain qui a lancé ce run
}

/** Nom lisible de la branche d'un lancement : « hub/<début de la tâche>-<6 caractères du lancement> », par exemple
 *  hub/reme-1-change-the-ui-with-the-same-design-as-the-0f8f5b. Le suffixe garde chaque lancement sur sa propre branche
 *  (une tâche relancée n'écrit jamais dans la branche d'un passage précédent). Sans lettre latine : hub/<8 caractères>. */
export function taskBranch(task: string, id: string): string {
  const first = (task.split('\n').find(l => l.trim()) ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let slug = first.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length > 48) { const cut = slug.lastIndexOf('-', 48); slug = slug.slice(0, cut >= 20 ? cut : 48).replace(/-+$/, ''); }
  return slug ? `hub/${slug}-${id.slice(2, 8)}` : `hub/${id.slice(2, 10)}`;
}

export class PipelineEngine extends EventEmitter {
  private db: Db; private runs: RunManager; private getNodes: () => NodeConf[]; private ctx: () => ValidationCtx;
  private q: Promise<unknown> = Promise.resolve(); log: (m: string) => void; hooks: EngineHooks;
  /** Runs arrêtés par « Passer cette étape »: leur annulation fait continuer le workflow au lieu de l'arrêter. */
  private skipping = new Set<string>();
  constructor(o: EngineOptions) {
    super(); this.db = o.db; this.runs = o.runs; this.getNodes = o.nodes; this.ctx = o.ctx; this.log = o.log ?? (() => {}); this.hooks = o.hooks ?? {};
    this.runs.retune = (r, t) => this.retune(r, t);
    this.runs.on('run:finished', (r: RunRow) => this.enqueue(() => this.onFinished(r)));
    this.runs.on('run:resolved', ({ parent, child }: { parent: RunRow; child?: RunRow }) => this.enqueue(async () => {
      if (!parent.pipeline_run_id || child?.purpose === 'chat') return;
      const pr = this.row(parent.pipeline_run_id); if (!pr) return;
      // ne lève que l'arrêt de cette étape; pour une tâche d'équipe, seulement si aucune autre tâche de sa manche n'est en échec
      const t = this.taskOfRun(parent);
      // tâche d'équipe relancée depuis sa console (en échec, ou qui attendait une place): elle tourne, elle prend une place
      const c = child ? this.runs.get(child.id) : undefined;
      if (t && c && !TERMINAL.includes(c.state) && ['failed', 'cancelled', 'todo'].includes(t.state)) this.adopt(t);
      const others = !!t && this.teamTasks(t.pipeline_run_id, t.step_id, t.round).some(x => x.key !== t.key && (x.state === 'failed' || x.state === 'cancelled'));
      if ((!pr.stuck_step || pr.stuck_step === parent.step_id) && !others) this.unstick(pr.id);
      this.refresh(pr.id);
    }));
    this.runs.on('run:interrupted', (r: RunRow) => this.enqueue(async () => { if (r.pipeline_run_id) this.refresh(r.pipeline_run_id); }));
    this.runs.on('run:state', (r: RunRow) => { if (r?.pipeline_run_id) this.enqueue(async () => this.refresh(r.pipeline_run_id!)); });
  }

  private enqueue(fn: () => Promise<void>) {
    this.q = this.q.then(fn).catch(e => this.log(`moteur: ${(e as Error).stack ?? e}`));
    return this.q;
  }
  async idle() { let p; do { p = this.q; await p; } while (p !== this.q); }

  private row(id: string) { return this.db.get<PRow>('SELECT * FROM pipeline_runs WHERE id=?', id); }
  private spec(pr: PRow): Pipeline { return JSON.parse(pr.spec) as Pipeline; }
  private save(id: string, cols: Record<string, unknown>) {
    const keys = Object.keys(cols);
    this.db.run(`UPDATE pipeline_runs SET ${keys.map(k => `${k}=?`).join(',')} WHERE id=?`, ...keys.map(k => (typeof cols[k] === 'object' && cols[k] !== null ? JSON.stringify(cols[k]) : cols[k]) as any), id);
  }

  // ---- démarrage ----
  /** opts.branch: travailler dans une branche qui existe déjà (créée pour la tâche depuis le hub), au lieu de hub/<id>. */
  /** opts.images: identifiants d'uploads (pièces jointes et images des commentaires d'une tâche), donnés aux premiers agents. */
  /** base: la branche de base de ce lancement seulement (une tâche peut en choisir une autre que celle du projet).
   *  fast: lancement rapide d'une petite tâche (fastSkips en plus des étapes à sauter, consigne courte, effort moyen au plus). */
  async start(yamlText: string, task: string, opts: { repo?: string; skip?: string[]; external?: ExtItem[]; branch?: string; images?: string[]; base?: string; fast?: boolean; model?: string | null; effort?: string | null } = {}): Promise<string> {
    const images = this.imageIds(opts.images, RUN_IMAGES); const model = okModel(opts.model); const effort = okEffort(opts.effort);
    // le projet choisi au lancement donne le dépôt (workflow commun): une étape sans « repo » le prend
    const v = parsePipelineText(yamlText, { ...this.ctx(), ...(opts.repo ? { repoAtLaunch: true } : {}) });
    if (!v.pipeline) throw new Error(`pipeline invalide: ${v.errors.join(' ; ')}`);
    const ext = opts.external ?? [];
    // tâches d'un outil externe (Plane…) choisies au lancement: elles rejoignent la demande, citées comme des données
    if (ext.length) task = `${task.trim() || 'Réalise les tâches ci-dessous.'}\n\n${extBlock(ext)}`;
    if (!task.trim()) throw new Error('tâche vide');
    if (opts.repo !== undefined && opts.repo !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(opts.repo))) throw new Error('projet: nom invalide');
    if (opts.branch !== undefined && (!okBranch(String(opts.branch)) || /^(main|master|HEAD)$/.test(String(opts.branch)))) throw new Error('branche invalide');
    const base = opts.base === undefined || opts.base === '' ? null : String(opts.base);
    if (base !== null && !okBase(base)) throw new Error('branche de base invalide');
    if (base !== null && base === opts.branch) throw new Error('la branche de travail ne peut pas être la branche de base');
    const p = v.pipeline; if (opts.repo) p.repo = String(opts.repo);
    const skip = [...new Set([...this.checkSkip(p, opts.skip), ...(opts.fast ? fastSkips(p) : [])])];
    const id = `p_${randomBytes(6).toString('hex')}`;
    const repo = p.repo ?? '';
    this.db.run(`INSERT INTO pipeline_runs(id,pipeline,spec,task,repo,branch,state,created_at,skip,base,fast,model,effort) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, p.name, JSON.stringify(p), task.trim().slice(0, TASK_MAX), repo, opts.branch ?? taskBranch(task, id), 'running', Date.now(), JSON.stringify(skip), base, opts.fast ? 1 : null, model, effort);
    for (const e of ext) this.db.run('INSERT OR IGNORE INTO pipeline_ext(pipeline_run_id,source,ext_id,ext_key,ext_url,title) VALUES(?,?,?,?,?,?)', id, e.source, e.id, e.key, e.url, e.title);
    await this.enqueue(async () => {
      for (const s of p.steps.filter(x => x.type === 'input')) await this.fire(id, s.id, 'always', null, undefined, images);
      this.refresh(id);
    });
    return id;
  }

  /** Images d'une requête (identifiants d'uploads): vérifiées (connues, `max` au plus), erreur en français sinon. */
  private imageIds(v: unknown, max?: number): string[] {
    if (v === undefined || v === null || (Array.isArray(v) && !v.length)) return [];
    return this.runs.attachmentsOf(v, max).map(a => a.id);
  }
  /** Les pièces jointes d'un run à partir d'images déjà vérifiées: une image disparue depuis est ignorée, jamais une erreur. */
  private attachmentsFor(ids?: string[]): TaskSpec['attachments'] {
    const u = this.runs.uploads; if (!u || !ids?.length) return undefined;
    const rows = ids.map(id => u.get(id)).filter((r): r is UploadRow => !!r && !!u.file(r.id));
    return rows.length ? u.attachments(rows) : undefined;
  }
  /** Images arrivées à une étape qui ne les regarde pas (script, relecture): elles attendent sa fin ou ta décision
   *  (pipeline_runs.carry), puis partent avec les flèches qu'elle tire, jusqu'au premier agent. Sans cela, celles d'un
   *  lancement dont la 1re étape est un script ou une relecture n'arrivaient jamais. ref: ce qui les garde sur le disque d'ici là. */
  private carryIn(prId: string, stepId: string, images: string[] | undefined, ref: { kind: 'gate' | 'run'; id: string }) {
    if (!images?.length) return;
    const c = this.carried(prId); c[stepId] = [...new Set([...(c[stepId] ?? []), ...images])].slice(0, RUN_IMAGES);
    this.save(prId, { carry: c });
    this.runs.uploads?.link(images, ref.kind, ref.id);
  }
  private carried(prId: string): Record<string, string[]> {
    try { const c = JSON.parse(this.row(prId)?.carry ?? '{}'); return c && typeof c === 'object' && !Array.isArray(c) ? c : {}; } catch { return {}; }
  }
  /** Les images qui attendent à cette étape. Lues sans les retirer: carryDone, une fois les flèches tirées (une reprise après
   *  un redémarrage les retrouve, et les flèches déjà tirées ne repartent pas). */
  private carryOf(prId: string, stepId: string): string[] | undefined {
    const v = this.carried(prId)[stepId]; return Array.isArray(v) && v.length ? v.map(String) : undefined;
  }
  private carryDone(prId: string, stepId: string) {
    const c = this.carried(prId); if (!(stepId in c)) return;
    delete c[stepId]; this.save(prId, { carry: c });
  }

  // ---- réaction à la fin d'un run ----
  private async onFinished(r: RunRow) {
    if (!r.pipeline_run_id || !r.step_id) return;
    try { await this.onFinishedInner(r); }
    finally {                                              // « traité »: tant que ce n'est pas fait, le pipeline n'est jamais déclaré terminé
      const cur = this.runs.get(r.id);
      if (cur && TERMINAL.includes(cur.state)) this.db.run('UPDATE runs SET handled=1 WHERE id=?', r.id);
      this.refresh(r.pipeline_run_id);
    }
  }

  /** Après un redémarrage: rejoue la réaction aux runs terminés pas encore traités (les flèches déjà tirées sont ignorées). */
  recover() {
    for (const pr of this.db.all<{ id: string }>(`SELECT id FROM pipeline_runs WHERE state NOT IN ('done','cancelled')`)) {
      this.healValidated(pr.id);
      // interrompues par un message avant que resumeRun ne les marque (version d'avant): leur reprise finit l'étape, pas elles
      this.db.run(`UPDATE runs SET handled=1 WHERE pipeline_run_id=? AND handled=0 AND interrupting=1 AND resolved_by IS NOT NULL`, pr.id);
      for (const r of this.db.all<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND handled=0 AND state IN ('done','failed','lost','cancelled') ORDER BY created_at`, pr.id)) {
        this.enqueue(() => this.onFinished(r));
      }
      for (const m of this.db.all<TeamRound>(`SELECT * FROM team_rounds WHERE pipeline_run_id=? AND state='running'`, pr.id)) {
        this.enqueue(async () => { const st = this.spec(this.row(pr.id)!).steps.find(s => s.id === m.step_id); if (st) await this.dispatchTeam(pr.id, st, m.round); });
      }
      this.enqueue(async () => this.refresh(pr.id));
    }
  }
  /** Arrêté par un moteur d'avant le correctif de fire(): « Valider » une relecture dont les seules flèches sont des corrections
   *  disait « aucune flèche pour le résultat "ok" ». Une relecture sautée à ta demande (au lancement, ou en cours de route)
   *  valait aussi « ok » et s'arrêtait pareil, sans porte en base: son dernier passage est « skip ». Ta validation (ou ton
   *  choix de la sauter) est notée: l'arrêt est levé, et le workflow se termine (refresh) s'il n'a plus rien en cours. Rien
   *  d'autre n'est touché. */
  private healValidated(prId: string) {
    const pr = this.row(prId); if (!pr?.stuck_step || pr.stuck_reason !== `aucune flèche pour le résultat "ok" depuis ${pr.stuck_step}`) return;
    const p = this.spec(pr); const out = p.edges.filter(e => e.from === pr.stuck_step);
    if (p.steps.find(s => s.id === pr.stuck_step)?.type !== 'gate' || !out.length || !out.every(e => e.when === 'fix')) return;
    const skipped = (JSON.parse(pr.step_runs) as Record<string, string[]>)[pr.stuck_step]?.at(-1) === 'skip';
    const g = this.db.get<{ decision: string | null }>('SELECT decision FROM gates WHERE pipeline_run_id=? AND step_id=? ORDER BY created_at DESC LIMIT 1', prId, pr.stuck_step);
    if (!skipped && g?.decision !== 'ok') return;
    this.unstick(prId); this.log(`${prId} : relecture ${pr.stuck_step} ${skipped ? 'sautée' : 'validée'}, le workflow se termine (arrêt d'un moteur précédent levé)`);
  }

  private async onFinishedInner(r: RunRow) {
    if (r.purpose === 'chat') { await this.afterChat(r); return; }   // discussion depuis la console: hors du déroulé
    if (r.purpose === 'sync') { await this.onSync(r); return; }
    if (r.purpose === 'sync-pr') { await this.onSyncPr(r); return; }
    if (r.purpose === 'preview') return;                              // aperçu de relecture: hors du déroulé
    const pr = this.row(r.pipeline_run_id!); if (!pr || ['cancelled', 'done'].includes(pr.state)) return;
    const step = this.spec(pr).steps.find(s => s.id === r.step_id); if (!step) return;
    if (step.type === 'team') { await this.onTeamRun(pr.id, step, r); return; }
    if (r.state === 'waiting_human') { this.refresh(pr.id); return; }
    if (r.state === 'cancelled' && this.skipping.delete(r.id)) { await this.passOn(pr.id, step, r.id); this.refresh(pr.id); return; }
    if (r.state === 'cancelled') { this.stuck(pr.id, `run annulé (${step.id})`, step.id); return; }
    if (r.state === 'failed' || r.state === 'lost') { this.stuck(pr.id, `run ${r.state} à l'étape ${step.id}${r.note ? `: ${r.note}` : ''}`, step.id); return; }
    try {
      if (step.push) await this.runs.push(r.id);
    } catch (e) { this.stuck(pr.id, `push impossible à l'étape ${step.id}: ${(e as Error).message}`, step.id); return; }
    let outcome = 'pass';
    const vn = verdictName(step);
    if (vn) {
      const txt = await this.runs.artifact(r.id, vn);
      if (txt === null) { this.stuck(pr.id, `verdict absent (${vn}) à l'étape ${step.id}`, step.id); return; }
      try {
        const j = JSON.parse(txt);
        if (j.verdict !== 'pass' && j.verdict !== 'fail') throw new Error('verdict ni pass ni fail');
        outcome = j.verdict;
      } catch (e) { this.stuck(pr.id, `verdict illisible à l'étape ${step.id}: ${(e as Error).message}`, step.id); return; }
    }
    if (step.knowledge) await this.takeKnowledge(pr.id, step, r);
    // les images qui attendaient la fin du script partent avec ses flèches
    const carry = step.type === 'script' ? this.carryOf(pr.id, step.id) : undefined;
    await this.fire(pr.id, step.id, outcome, r.id, undefined, carry);
    if (carry) this.carryDone(pr.id, step.id);
    this.refresh(pr.id);
  }

  /** La connaissance du projet écrite par une étape « knowledge: true »: nettoyée, gardée en attente sur le lancement jusqu'à
   *  la relecture humaine qui suit. Absente ou vide: rien ne change (l'étape a quand même fait sa mission). */
  private async takeKnowledge(prId: string, step: Step, r: RunRow) {
    const txt = await this.runs.artifact(r.id, 'knowledge.md').catch(() => null);
    const t = txt === null ? '' : cleanKnowledge(txt);
    if (!t) { this.log(`${step.id} : pas de .hub/knowledge.md, la connaissance du projet ne change pas`); return; }
    this.save(prId, { knowledge: t, knowledge_at: Date.now(), knowledge_step: step.id });
  }
  /** La connaissance du projet en attente d'une relecture de ce lancement (null: aucune). */
  pendingKnowledge(prId: string): { text: string; at: number; step: string | null; project: string } | null {
    const pr = this.row(prId); if (!pr?.knowledge) return null;
    const st = this.spec(pr).steps.find(s => s.id === pr.knowledge_step);
    return { text: pr.knowledge, at: pr.knowledge_at ?? 0, step: pr.knowledge_step, project: st ? this.repoOf(st, pr) : this.spec(pr).repo ?? pr.repo };
  }

  // ---- flèches ----
  /** images: celles de l'humain (décision de relecture, lancement), données aux agents que ces flèches lancent. */
  private async fire(prId: string, fromStep: string, outcome: string, fromRun: string | null, human?: string, images?: string[]) {
    const pr = this.row(prId)!; const p = this.spec(pr);
    // correction rapide: le dev a fini, retour tout droit à ta relecture (un échec suit les flèches habituelles)
    const direct = pr.direct ? JSON.parse(pr.direct) as { step: string; gate: string } : null;
    if (direct?.step === fromStep) {
      this.save(prId, { direct: null });
      const gate = outcome === 'fail' ? undefined : p.steps.find(s => s.id === direct.gate);
      if (gate) { this.log(`${fromStep} : correction rapide faite, retour à ${gate.id}`); await this.enter(prId, gate, hubEdge(BACK_PREFIX, gate.id), fromRun, human, undefined, images); return; }
    }
    let out = p.edges.filter(e => e.from === fromStep);
    let match = out.filter(e => (e.when ?? 'always') === 'always' || e.when === outcome);
    // correction demandée à une relecture sans flèche « fix » (relecture finale comprise): elle repart toujours vers un agent
    const step = p.steps.find(s => s.id === fromStep);
    if (outcome === 'fix' && step?.type === 'gate' && !out.some(e => e.when === 'fix')) {
      const r = fixRoute(p, fromStep);
      if (!r) { this.stuck(prId, `relecture ${fromStep} : aucune étape ne peut recevoir la correction (aucun agent avant elle)`, fromStep); return; }
      out = match = [r.edge];
    }
    // étape terminale. Une relecture dont les seules flèches sont des corrections (« fix »: des retours en arrière, comme la
    // démo d'équipe) est aussi la dernière étape une fois validée: « Valider » termine le workflow, jamais un arrêt
    if (out.length === 0 || (outcome === 'ok' && step?.type === 'gate' && out.every(e => e.when === 'fix'))) return;
    // fusion d'équipe en conflit et aucune flèche « échec »: un agent règle le conflit, le workflow ne s'arrête pas
    if (match.length === 0 && outcome === 'fail' && step?.type === 'team' && await this.settleTeam(prId, p, step)) return;
    if (match.length === 0) { this.stuck(prId, `aucune flèche pour le résultat "${outcome}" depuis ${fromStep}`, fromStep); return; }
    for (const e of match) {
      if (fromRun && this.db.get('SELECT 1 FROM edge_events WHERE pipeline_run_id=? AND edge_id=? AND from_run=?', prId, e.id, fromRun)) continue;   // déjà tirée (reprise)
      const it = JSON.parse(this.row(prId)!.iterations) as Record<string, number>;
      // « max » ne borne que les boucles entre agents (test échoué → correction → test…), qui tourneraient seules. Une
      // correction demandée à une relecture, c'est toi qui la décides à chaque fois: jamais de limite
      if (e.max !== undefined && step?.type !== 'gate') {
        it[e.id] = (it[e.id] ?? 0) + 1; this.save(prId, { iterations: it });
        if (it[e.id]! > e.max) { this.stuck(prId, `flèche ${e.id} (${e.from} → ${e.to}) bloquée: ${e.max} tentative(s) épuisée(s)`, e.from); continue; }
      }
      const target = p.steps.find(s => s.id === e.to)!;
      if (target.join === 'all') {
        const cur = this.row(prId)!; const fired = JSON.parse(cur.fired) as Record<string, string[]>;
        const set = new Set(fired[target.id] ?? []); set.add(e.id); fired[target.id] = [...set]; this.save(prId, { fired });
        const need = p.edges.filter(x => x.to === target.id && x.max === undefined).map(x => x.id);
        if (!need.every(n => set.has(n))) continue;
        fired[target.id] = []; this.save(prId, { fired });
      }
      this.emit('edge:fired', { prId, edge: e.id });
      await this.enter(prId, target, e, fromRun, human, undefined, images);
    }
  }

  private lastRunOf(prId: string, stepId: string): RunRow | undefined {
    const pr = this.row(prId)!; const ids = (JSON.parse(pr.step_runs) as Record<string, string[]>)[stepId] ?? [];
    for (let i = ids.length - 1; i >= 0; i--) {
      let r = this.runs.get(ids[i]!); if (!r) continue;
      // une réponse ou une autorisation reprend la session dans un run enfant: c'est lui, la suite de l'étape
      for (let k = 0; k < 100 && r.resolved_by; k++) { const n = this.runs.get(r.resolved_by); if (!n) break; r = n; }
      return r;
    }
    return undefined;
  }
  private addVisit(prId: string, stepId: string, v: string) {
    const pr = this.row(prId)!; const m = JSON.parse(pr.step_runs) as Record<string, string[]>;
    (m[stepId] ??= []).push(v); this.save(prId, { step_runs: m });
  }

  private async render(prId: string, tpl: string, human?: string): Promise<string> {
    const pr = this.row(prId)!; let out = ''; let last = 0; const parts: Promise<string>[] = []; const idx: [number, number][] = [];
    for (const m of tpl.matchAll(TPL)) {
      const v = m[1]!; idx.push([m.index!, m.index! + m[0].length]);
      parts.push((async () => {
        if (v === 'task') return pr.task;
        if (v === 'human.comment') return human ?? this.humanComment(prId);
        if (v === 'base') return this.baseName(pr);
        const mm = v.match(/^from\.([a-z0-9_-]+)\.(?:summary|file\.([a-z0-9][a-z0-9._-]*))$/)!;
        if (!mm[2] && this.spec(pr).steps.find(x => x.id === mm[1])?.type === 'team') return this.teamReport(prId, mm[1]!);
        const run = this.lastRunOf(prId, mm[1]!);
        if (!run) return '(étape pas encore exécutée)';
        if (mm[2]) { const t = await this.runs.artifact(run.id, mm[2]); return t === null ? `(fichier ${mm[2]} absent)` : t.slice(0, FILE_CAP); }
        return run.result_text ?? '(pas de résumé)';
      })());
    }
    const vals = await Promise.all(parts);
    idx.forEach(([s, e], i) => { out += tpl.slice(last, s) + vals[i]; last = e; });
    return out + tpl.slice(last);
  }
  /** {{base}}: la branche de base du dépôt du projet pour ce lancement (celle de la tâche, des réglages, sinon sa branche
   *  par défaut). Inconnue (machines pas encore lues): HEAD, qui désigne la branche par défaut (origin/HEAD). */
  baseName(pr: Pick<PRow, 'repo' | 'base'>): string {
    if (pr.base) return pr.base;
    let b: string | null = null; try { b = pr.repo ? this.hooks.baseOf?.(pr.repo, pr.repo) ?? null : null; } catch { /* réglages illisibles */ }
    return b || 'HEAD';
  }
  /** La base d'un run: d'où part sa branche (base: la branche de la tâche si elle en a choisi une, sinon rien: la machine
   *  prend celle du dépôt), et la base de la tâche imposée au dépôt du projet (bases). start: une autre branche de départ
   *  (celle du workflow, pour les devs d'une équipe). */
  private baseSpec(pr: PRow, start?: string): Pick<TaskSpec, 'base' | 'bases'> {
    const from = start ?? pr.base ?? undefined;
    return { ...(from ? { base: from } : {}), ...(pr.base && pr.repo ? { bases: { [pr.repo]: pr.base } } : {}) };
  }
  private humanComment(prId: string) {
    return this.db.get<{ comment: string }>(`SELECT comment FROM gates WHERE pipeline_run_id=? AND decision='fix' ORDER BY decided_at DESC LIMIT 1`, prId)?.comment ?? '';
  }

  private chooseNode(prId: string, step: Step, repo: string): { nodeId: string; wtOf?: string } {
    const pr = this.row(prId)!; const wts = JSON.parse(pr.worktrees) as Record<string, string>;
    let cands = this.getNodes().filter(n => n.caps.includes(step.node_cap!));
    // réglages du projet: l'équipe de l'étape ne travaille que sur ses serveurs (si l'un d'eux a la capacité demandée)
    // réglages du projet: l'équipe de l'étape ne travaille que sur ses serveurs. Aucun n'a la capacité: l'étape s'arrête
    // (pas de repli sur d'autres serveurs, où le code et la session tourneraient avec d'autres accès)
    const allowed = this.hooks.servers?.(repo, step);
    if (allowed && allowed.length) {
      cands = cands.filter(n => allowed.includes(n.id));
      if (!cands.length) throw Object.assign(new Error(`aucun serveur de l'équipe (${allowed.join(', ')}) n'a la capacité « ${step.node_cap} » : ajoute-en un dans Réglages du projet`), { noNode: true });
    }
    if (!cands.length) throw Object.assign(new Error(`aucun serveur n'a la capacité « ${step.node_cap} »`), { noNode: true });
    if (!step.detach) for (const n of cands) {
      const k = `${repo}@${n.id}`; const own = wts[k]; if (!own) continue;
      // le run noté là a été refusé au démarrage (rien de créé): le worktree est celui de sa relance, sinon il est à créer
      const w = this.runs.worktreeOf(own);
      if (w !== own) { if (w) wts[k] = w; else delete wts[k]; this.save(prId, { worktrees: wts }); }
      return { nodeId: n.id, ...(w ? { wtOf: w } : {}) };
    }
    const load = (n: NodeConf) => this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM runs WHERE node_id=? AND state IN ('pending','starting','running')`, n.id)!.c;
    cands.sort((a, b) => load(a) - load(b));
    return { nodeId: cands[0]!.id };
  }

  /** note: consigne de l'utilisateur ajoutée à la mission d'un agent (relance d'une entrée gardée, depuis sa console).
   *  images: celles de l'humain, jointes au run de l'agent (déposées dans son worktree, citées à la fin de sa consigne). */
  private async enter(prId: string, step: Step, via: Edge, fromRun: string | null, human?: string, note?: string, images?: string[], synced = false) {
    const pr = this.row(prId)!; const p = this.spec(pr);
    if ((JSON.parse(pr.skip ?? '[]') as string[]).includes(step.id)) {
      this.db.run('INSERT INTO edge_events(pipeline_run_id,edge_id,ts,from_run,to_run,prompt) VALUES(?,?,?,?,?,?)', prId, via.id, Date.now(), fromRun, null, '(étape sautée à ta demande)');
      this.addVisit(prId, step.id, 'skip'); this.log(`${step.id} sautée (choix de l'utilisateur)`);
      await this.fire(prId, step.id, step.type === 'gate' ? 'ok' : 'pass', fromRun, human, images);   // les images vont à l'étape suivante
      return;
    }
    // d'abord la branche à jour avec sa base: le test, ta relecture et la livraison portent sur ce qui sera vraiment fusionné
    if (!synced && this.syncFirst(prId, p, pr, step, { step: step.id, edge: via.id, fromRun, ...(human !== undefined ? { human } : {}), ...(images?.length ? { images } : {}) })) return;
    // le code va changer (équipe de devs, correction, fusion…): l'application préparée pour la relecture n'est plus la bonne
    const changes = !['gate', 'command', 'input'].includes(step.type) && codeChangers(p.steps).includes(step.id);
    if (changes) this.dropApp(prId, `${step.id} va changer le code`);
    if (step.type === 'gate' || step.type === 'command') {          // la flèche s'allume aussi vers une porte ou une commande
      this.db.run('INSERT INTO edge_events(pipeline_run_id,edge_id,ts,from_run,to_run,prompt) VALUES(?,?,?,?,?,?)', prId, via.id, Date.now(), fromRun, null, via.label ?? '');
    }
    if (step.type === 'gate') {
      const open = this.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND step_id=? AND state='pending'`, prId, step.id);
      const id = open?.id ?? `g_${randomBytes(5).toString('hex')}`;
      // images qu'aucun agent n'a encore vues (lancement d'une tâche, décision d'une relecture d'avant): elles attendent ta
      // décision, puis partent avec elle vers l'étape suivante
      this.carryIn(prId, step.id, images, { kind: 'gate', id });
      if (!open) {
        this.db.run('INSERT INTO gates(id,pipeline_run_id,step_id,state,created_at) VALUES(?,?,?,?,?)', id, prId, step.id, 'pending', Date.now());
        this.addVisit(prId, step.id, id);
        // l'application de la branche, pour toute relecture (sauf preview: false): celle que le hub a lancée dès le test (rien à
        // attendre si elle tourne déjà), sinon celle que le test a laissée en marche si elle convient, sinon lancée maintenant
        const launch = () => { try { this.launchPreview(prId, step, id); } catch (e) { this.log(`aperçu ${step.id}: ${(e as Error).message}`); } };
        // l'application lancée par le hub pendant le test (une même construction pour le testeur et la relecture)
        const take = (): boolean => {
          const ready = this.takeApp(prId, step); if (!ready) return false;
          this.db.run('UPDATE gates SET preview_run=? WHERE id=?', ready, id);
          try { this.hooks.trackPreview?.(ready); } catch (e) { this.log(`aperçu ${step.id}: ${(e as Error).message}`); }
          return true;
        };
        const prep = step.preview === false ? (this.dropApp(prId, 'relecture sans application'), null) : this.peekApp(prId, step);
        const check = step.preview === false ? null : this.hooks.reusePreview?.(id, prep) ?? null;
        if (!check) { if (!take()) launch(); }
        else void check.catch(() => false).then(ok => {
          try {
            const g = this.db.get<{ state: string; preview_run: string | null }>('SELECT state, preview_run FROM gates WHERE id=?', id);
            if (g?.state !== 'pending' || g.preview_run) { if (prep) this.dropApp(prId, 'relecture décidée pendant la vérification', prep); return; }
            // celle du testeur, reprise: la préparée ne sert plus
            if (ok) { if (prep) this.dropApp(prId, 'la relecture reprend l\'application laissée par le test', prep); return; }
            if (!take()) launch();
          } catch { /* hub arrêté pendant la vérification */ }
        });
        this.emit('gate:opened', { prId, gateId: id });
      }
      return;
    }
    if (step.type === 'command') {
      this.addVisit(prId, step.id, 'cmd');
      // arrêtée: « Relancer » refait la livraison depuis son entrée (push, puis pull requests: celles déjà ouvertes sont reprises)
      const entry: Entry = { step: step.id, edge: via.id, fromRun, ...(human !== undefined ? { human } : {}) };
      const pushed = p.steps.filter(s => s.push).map(s => this.lastRunOf(prId, s.id)).filter((r): r is RunRow => !!r);
      for (const r of pushed) { try { await this.runs.push(r.id); } catch (e) { this.stuck(prId, `ship: push impossible: ${(e as Error).message}`, step.id, entry); return; } }
      await this.openPrs(prId, step, pushed, entry);
      return;
    }
    if (step.type === 'team') { await this.enterTeam(prId, step, via, fromRun, human, images); return; }
    // agent | script
    const repo = step.repo ?? p.repo ?? pr.repo;
    // l'équipe qui suit n'a aucun agent dans les réglages: s'arrêter avant de faire travailler (et payer) le manager.
    // L'entrée est gardée avec l'arrêt: une fois les réglages corrigés, « Relancer » repart d'elle.
    const entry: Entry = { step: step.id, edge: via.id, fromRun, ...(human !== undefined ? { human } : {}), ...(images?.length ? { images } : {}) };
    const next = step.type === 'agent' ? this.nextTeam(p, step) : undefined;
    if (next && this.agentsOf(next, this.repoOf(next, pr)) === 0) { this.stuck(prId, this.noAgents(next), step.id, entry); return; }
    let nodeId: string; let wtOf: string | undefined; let resume: string | undefined;
    const prior = this.lastRunOf(prId, step.id);
    if (prior && prior.node_id && step.type === 'agent' && !step.detach && step.resume_on_loop !== false && prior.session_id) {
      nodeId = prior.node_id; wtOf = prior.wt_owner ?? prior.id; resume = prior.session_id;
    } else {
      try { ({ nodeId, wtOf } = this.chooseNode(prId, step, repo)); }
      catch (e) { if (!(e as { noNode?: boolean }).noNode) throw e; this.stuck(prId, `${step.id} : ${(e as Error).message}`, step.id, entry); return; }
    }
    const mission = [via.label, step.prompt].filter((x): x is string => !!x).join('\n\n');
    let prompt = await this.render(prId, mission || 'Exécute ton rôle sur la tâche ci-dessous.', human);
    const h = via.handoff ?? {};
    // correction par la route implicite vers une session neuve: la demande d'origine, sinon l'agent ne saurait pas de quoi il s'agit
    if (h.task || step.type === 'agent' && (!mission || ((via.id.startsWith(FIX_PREFIX) || isSolo(via.id)) && !resume))) prompt += `\n\n## Tâche\n${pr.task}`;
    if (h.summary && fromRun) { const fr = this.runs.get(fromRun); const src = p.steps.find(x => x.id === via.from); prompt += `\n\n## Résumé de l'étape précédente (${via.from})\n${src?.type === 'team' ? this.teamReport(prId, src.id) : fr?.result_text ?? '(aucun)'}`; }
    if (step.type === 'agent') prompt += this.teamBrief(p, step, pr) + this.contextBlock(repo) + (step.knowledge ? this.knowledgeBrief(repo) : '');
    for (const f of h.files ?? []) {
      const src = fromRun ? await this.runs.artifact(fromRun, f) : null;
      prompt += `\n\n## Fichier ${f} (étape ${via.from})\n${src === null ? '(absent)' : src.slice(0, FILE_CAP)}`;
    }
    if (step.type === 'agent' && note?.trim()) prompt += `\n\nConsigne de l'utilisateur:\n${note.trim().slice(0, 4000)}`;
    // l'application de la relecture qui suit: lancée dès maintenant (pendant le test), plus à l'ouverture de la relecture
    const app = changes ? null : this.prepareApp(prId, step);
    if (app && step.type === 'agent' && step.browser && this.seesApp(app, nodeId)) prompt += appBrief(app);
    if (pr.fast && changes && step.type === 'agent' && !resume) prompt += `\n\n${FAST_BRIEF}`;
    const model = await this.modelFor(pr, step); const effort = this.effortOf(pr, step);
    const attachments = step.type === 'agent' ? this.attachmentsFor(images) : undefined; const expects = this.expectsOf(p, step);
    const task: TaskSpec = step.type === 'script'
      ? { kind: 'script', script: step.script, repo, branch: pr.branch, ...this.baseSpec(pr), wt_of: wtOf, detach: !!step.detach, prompt: '' }
      : { kind: 'agent', role: step.role, repo, branch: pr.branch, ...this.baseSpec(pr), prompt, allowedTools: step.tools ?? [], resume, wt_of: wtOf, detach: !!step.detach, ...(expects.length ? { expects } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(step.mcp !== undefined ? { mcp: step.mcp === 'none' ? [] : step.mcp } : {}), ...(step.browser ? { browser: true } : {}), ...(attachments ? { attachments } : {}) };
    // le run est noté à son étape (et son worktree au workflow) AVANT que son « run:state » parte: le suivi des tâches voit
    // tout de suite l'étape qui repart (une correction remet la carte « En cours » sans attendre le démarrage de l'agent)
    const runId = this.runs.launch({ task, nodeId, pipelineRunId: prId, stepId: step.id, onDenied: step.on_denied ?? 'auto' }, id => {
      this.addVisit(prId, step.id, id);
      if (!wtOf && !step.detach) { const cur = this.row(prId)!; const w = JSON.parse(cur.worktrees); w[`${repo}@${nodeId}`] = id; this.save(prId, { worktrees: w }); }
      // un script ne regarde pas les images: elles attendent sa fin, puis partent avec ses flèches (onFinishedInner)
      if (step.type === 'script') this.carryIn(prId, step.id, images, { kind: 'run', id });
    });
    this.db.run('INSERT INTO edge_events(pipeline_run_id,edge_id,ts,from_run,to_run,prompt) VALUES(?,?,?,?,?,?)', prId, via.id, Date.now(), fromRun, runId, prompt.slice(0, 100_000));
  }

  /** Ce qu'une étape agent doit avoir rendu pour être finie (task.expects): son verdict, les tâches de l'équipe qu'elle
   *  nourrit, son analyse, ses commits; à défaut, les fichiers que ses flèches transmettent. Vide: rien qui se vérifie. */
  private expectsOf(p: Pipeline, step: Step): string[] {
    if (step.type !== 'agent') return [];
    const vn = verdictName(step); const team = this.nextTeam(p, step);
    const out = [...(vn ? [vn] : []), ...(team ? [tasksFile(team)] : []), ...(step.plan ? ['plan.json'] : []), ...(step.push ? [COMMITS] : [])];
    return [...new Set(out.length ? out : p.edges.filter(e => e.from === step.id).flatMap(e => e.handoff?.files ?? []))];
  }
  /** L'effort d'une étape: celui choisi pour la tâche, sinon le sien (moyen au plus pour un lancement rapide). */
  private effortOf(pr: PRow, step: Step): string | undefined { return pr.effort ?? (pr.fast && step.effort !== 'low' ? 'medium' : step.effort); }
  /** Le modèle d'une étape: celui choisi pour la tâche, sinon le sien (« auto »: celui de l'analyse). */
  private async modelFor(pr: PRow, step: Step): Promise<string | undefined> { return pr.model ?? (step.model === 'auto' ? await this.autoModel(pr.id, step) : step.model); }
  /** Change le modèle et l'effort d'un lancement: pour les agents qui n'ont pas encore démarré (et ceux qu'on relance). */
  setTuning(prId: string, t: { model?: unknown; effort?: unknown }) {
    const pr = this.row(prId); if (!pr) throw new Error('lancement inconnu');
    if (['done', 'cancelled'].includes(pr.state)) throw new Error('ce lancement est terminé');
    this.db.run('UPDATE pipeline_runs SET model=?, effort=? WHERE id=?', t.model === undefined ? pr.model : okModel(t.model), t.effort === undefined ? pr.effort : okEffort(t.effort), prId);
    this.emit('pipeline:state', { prId, state: pr.state });
  }
  /** Un agent relancé prend le choix actuel de la tâche, pas celui de son premier départ. Rien de choisi: ceux de son étape
   *  (« auto »: il garde le modèle qu'il avait, son analyse n'est pas relue). */
  private retune(r: RunRow, t: TaskSpec): TaskSpec {
    const pr = r.pipeline_run_id && !r.purpose && (t.kind ?? 'agent') === 'agent' ? this.row(r.pipeline_run_id) : undefined;
    const step = pr && this.spec(pr).steps.find(s => s.id === r.step_id); if (!pr || !step) return t;
    const { model: was, effort: _e, ...rest } = t; const model = pr.model ?? (step.model === 'auto' ? was : step.model); const effort = this.effortOf(pr, step);
    return { ...rest, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }

  // ───────────── équipe: un manager découpe, plusieurs agents dev en parallèle, le hub fusionne ─────────────
  /** Nombre de devs d'une équipe: celui des réglages du projet, sinon celui de l'étape (3 par défaut). */
  agentsOf(step: Step, repo: string): number { const n = this.hooks.teamSize?.(repo, step); return typeof n === 'number' && n >= 0 ? n : step.agents ?? 3; }
  private noAgents(step: Step) { return `${step.id} : les réglages du projet ne prévoient aucun agent pour cette équipe (0) : mets-en au moins un dans Réglages du projet`; }
  /** Le dépôt d'une étape: le sien, sinon celui du workflow, sinon celui du lancement (partout le même calcul). */
  private repoOf(step: Step, pr: PRow): string { return step.repo ?? this.spec(pr).repo ?? pr.repo; }
  /** Contexte du projet (Brains: tes notes, les tâches en cours), ajouté à la fin de la mission de chaque agent. */
  private contextBlock(repo: string): string {
    let c = ''; try { c = this.hooks.context?.(repo) ?? ''; } catch { /* contexte illisible: la mission part sans */ }
    return c.trim() ? `\n\n## Contexte du projet (Brains, tenu à jour par le hub)\n${c.trim().slice(0, 16_000)}` : '';
  }
  /** La consigne d'une étape « knowledge: true »: réécrire .hub/knowledge.md (le hub la lit à la fin de l'étape). */
  private knowledgeBrief(repo: string): string {
    let cur = ''; try { cur = this.hooks.knowledge?.(repo) ?? ''; } catch { /* illisible: comme s'il n'y en avait pas */ }
    return `\n\n## Connaissance du projet (.hub/knowledge.md)
En plus de ta mission, écris le fichier .hub/knowledge.md : ce qu'un agent qui arrive sur ce projet doit savoir pour y travailler vite et bien.
- Architecture et dossiers : où est quoi, et les dépôts liés s'il y en a.
- Commandes : installer, lancer, tester, construire, migrer.
- Conventions du code, décisions à respecter, pièges rencontrés.
Seulement ce qui reste vrai après cette tâche : pas son historique, aucun secret (mot de passe, jeton, clé). En Markdown, ${KNOWLEDGE_MAX} caractères au plus.
${cur.trim() ? 'Pars de la version actuelle (« Connaissance du projet » dans le contexte ci-dessus) : garde ce qui est toujours vrai, corrige ce qui ne l\'est plus, ajoute ce que tu as appris, et réécris le fichier en entier.' : 'Il n\'y en a pas encore : écris la première version.'}
Ne le commite pas : le hub le lit dans .hub/, le montre à l'humain à la relecture et ne l'enregistre dans les Brains que s'il valide.`;
  }

  private teamMeta(prId: string, stepId: string, round?: number) {
    return round === undefined
      ? this.db.get<TeamRound>('SELECT * FROM team_rounds WHERE pipeline_run_id=? AND step_id=? ORDER BY round DESC LIMIT 1', prId, stepId)
      : this.db.get<TeamRound>('SELECT * FROM team_rounds WHERE pipeline_run_id=? AND step_id=? AND round=?', prId, stepId, round);
  }
  teamTasks(prId: string, stepId: string, round: number) {
    return this.db.all<TeamTask>('SELECT * FROM team_tasks WHERE pipeline_run_id=? AND step_id=? AND round=? ORDER BY position', prId, stepId, round);
  }
  private setTask(t: TeamTask, cols: Partial<TeamTask>) {
    const keys = Object.keys(cols) as (keyof TeamTask)[];
    this.db.run(`UPDATE team_tasks SET ${keys.map(k => `${k}=?`).join(',')}, updated_at=? WHERE pipeline_run_id=? AND step_id=? AND round=? AND key=?`,
      ...keys.map(k => cols[k] as any), Date.now(), t.pipeline_run_id, t.step_id, t.round, t.key);
    const cur = this.db.get<TeamTask>('SELECT * FROM team_tasks WHERE pipeline_run_id=? AND step_id=? AND round=? AND key=?', t.pipeline_run_id, t.step_id, t.round, t.key)!;
    this.emit('team:task', cur);
    return cur;
  }
  /** La tâche d'un run de dev (une réponse, une autorisation ou une relance crée un run enfant: on remonte la chaîne). */
  taskOfRun(r: RunRow): TeamTask | undefined {
    let cur: RunRow | undefined = r;
    for (let k = 0; cur && k < 100; k++) {
      const t = this.db.get<TeamTask>('SELECT * FROM team_tasks WHERE run_id=?', cur.id); if (t) return t;
      cur = cur.parent_run_id ? this.runs.get(cur.parent_run_id) : undefined;
    }
    return undefined;
  }
  private latestRun(id: string | null): RunRow | undefined {
    let r = id ? this.runs.get(id) : undefined;
    for (let k = 0; r && r.resolved_by && k < 100; k++) { const n = this.runs.get(r.resolved_by); if (!n) break; r = n; }
    return r;
  }
  /** Dernière reprise du déroulé d'une tâche: les discussions depuis sa console n'en font pas partie. */
  private flowRun(id: string | null): RunRow | undefined {
    let r = id ? this.runs.get(id) : undefined;
    for (let k = 0; r && r.resolved_by && k < 100; k++) { const n = this.runs.get(r.resolved_by); if (!n || n.purpose === 'chat') break; r = n; }
    return r;
  }
  /** Tâche d'équipe relancée depuis sa console (hors file d'attente): elle tourne, sous le premier numéro de dev libre. */
  private adopt(t: TeamTask, used = new Set(this.teamTasks(t.pipeline_run_id, t.step_id, t.round).filter(x => x.state === 'running' && x.key !== t.key).map(x => x.agent))) {
    let slot = 1; while (used.has(slot)) slot++; used.add(slot);
    this.setTask(t, { state: 'running', agent: slot, note: null });
  }
  /** Fin d'une discussion avec un dev qui attendait sa relance: il peut repartir. */
  private async afterChat(r: RunRow) {
    const pr = this.row(r.pipeline_run_id!); if (!pr || ['cancelled', 'done'].includes(pr.state)) return;
    const step = this.spec(pr).steps.find(s => s.id === r.step_id); if (step?.type !== 'team') return;
    const t = this.taskOfRun(r); if (t?.state === 'todo') await this.dispatchTeam(pr.id, step, t.round);
  }
  /** Les devs partent de la branche du workflow si elle est déjà sur origin: la branche de la tâche (le workflow a été lancé
   *  dessus, elle peut porter du travail), ou une branche qu'une étape a poussée (le manager a pu y préparer le terrain); sinon
   *  de la branche de base (undefined: celle du dépôt, choisie sur la machine). */
  private teamBase(prId: string, p: Pipeline, repo: string): string | undefined {
    const pr = this.row(prId)!;
    const own = !pr.branch.startsWith('hub/') && repo === pr.repo;      // branche de la tâche: elle n'existe que dans son projet
    // une manche déjà fusionnée (le hub a poussé la branche): la suivante part d'elle, pas d'une base sans ce travail
    const mergedBefore = !!this.db.get(`SELECT 1 FROM team_rounds WHERE pipeline_run_id=? AND state='done' AND merge_run IS NOT NULL`, prId);
    return own || mergedBefore || p.steps.some(s => s.push && this.lastRunOf(prId, s.id)?.state === 'done') ? pr.branch : undefined;
  }

  /** Ce que le manager doit savoir quand la suite est une équipe: combien de devs, et le format du fichier des tâches. */
  private nextTeam(p: Pipeline, step: Step): Step | undefined {
    return p.edges.filter(e => e.from === step.id).map(e => p.steps.find(s => s.id === e.to)).find((s): s is Step => s?.type === 'team');
  }
  private teamBrief(p: Pipeline, step: Step, pr: PRow): string {
    const team = this.nextTeam(p, step);
    if (!team) return '';
    const n = this.agentsOf(team, this.repoOf(team, pr)); const file = `.hub/${tasksFile(team)}`;
    return `\n\n## Ton équipe\nL'étape suivante (« ${team.id} ») confie chaque tâche à un agent dev (rôle « ${team.role} »), jusqu'à ${n} en même temps, chacun dans sa propre branche ; le hub fusionne ensuite leurs branches.\n` +
      `Découpe le travail et écris ce découpage dans ${file} (jamais commité), au format :\n` +
      `{"tasks":[{"id":"invoices-page","title":"titre court","details":"ce qu'il faut faire, fichiers concernés, critère de fin"}]}\n` +
      `Règles : « id » est le nom court de la tâche, en minuscules avec des tirets (24 caractères au plus, ex. « invoices-page ») : il finit le nom de la branche du dev ; ` +
      `petite demande (un seul changement, ou des fichiers qui vont ensemble) : UNE seule tâche, écrite tout de suite, sans explorer tout le dépôt (le dev le fera) ; ` +
      `sinon 1 à ${TEAM_MAX_TASKS} tâches, idéalement ${n} ou moins ; des tâches indépendantes qui touchent des fichiers différents (sinon conflits de fusion) ; ` +
      `chaque « details » se suffit à lui-même (un dev ne voit que sa tâche et le titre des autres). Si une tâche vient d'un outil externe (Plane…), recopie son identifiant dans "ref".`;
  }

  private async enterTeam(prId: string, step: Step, via: Edge, fromRun: string | null, human?: string, images?: string[]) {
    const pr = this.row(prId)!;
    // aucun agent dans les réglages: l'équipe attend (le travail du manager est gardé), « Relancer » repart de cette entrée
    if (this.agentsOf(step, this.repoOf(step, pr)) === 0) { this.stuck(prId, this.noAgents(step), step.id, { step: step.id, edge: via.id, fromRun, ...(human !== undefined ? { human } : {}), ...(images?.length ? { images } : {}) }); return; }
    const file = tasksFile(step);
    // correction envoyée tout droit à l'équipe (depuis une relecture): le découpage de l'agent qui l'a nourrie la dernière fois,
    // sinon les tâches de sa dernière manche (chaque dev reprend la sienne, avec la correction en mission commune)
    const sp = this.spec(pr);
    const solo = isSolo(via.id);                             // correction rapide, conflit: un seul dev, sans redécoupage
    let txt: string | null = fromRun && !solo ? await this.runs.artifact(fromRun, file) : null;
    if (txt === null && !solo && !fromRun && sp.steps.find(s => s.id === via.from)?.type === 'gate') {
      const feeder = sp.edges.filter(e => e.to === step.id).map(e => sp.steps.find(s => s.id === e.from)).find((s): s is Step => s?.type === 'agent');
      const fr = feeder ? this.lastRunOf(prId, feeder.id) : undefined;
      txt = fr ? await this.runs.artifact(fr.id, file) : null;
      const prev = txt === null ? this.teamMeta(prId, step.id) : undefined;
      if (prev) txt = JSON.stringify({ tasks: this.teamTasks(prId, step.id, prev.round).map(t => ({ id: t.key, title: t.title, details: t.details ?? '', ...(t.ref ? { ref: t.ref } : {}) })) });
    }
    let tasks: ParsedTask[];
    if (txt === null) {
      // celui qui découpe a été sauté (lancement rapide, étape décochée ou passée): un seul dev prend toute la demande, ou
      // la correction que tu as demandée à la relecture
      if (!solo && (JSON.parse(pr.step_runs) as Record<string, string[]>)[via.from]?.at(-1) !== 'skip') { this.stuck(prId, `${via.from} n'a pas écrit .hub/${file} (la liste des tâches de l'équipe ${step.id})`, via.from); return; }
      const fix = human?.trim();
      tasks = [{ key: 'dev', title: via.id.startsWith(SYNC_PREFIX) ? 'Conflits de branches à régler' : fix ? 'Correction demandée à la relecture' : (pr.task.trim().split('\n')[0] ?? '').slice(0, 200), details: fix || pr.task }];
    } else {
      try { tasks = parseTeamTasks(txt); } catch (e) { this.stuck(prId, `${LIST_BAD} (.hub/${file}) : ${listWhy(txt, e)}`, via.from); return; }
    }
    const round = (this.teamMeta(prId, step.id)?.round ?? 0) + 1; const now = Date.now();
    const mission = [via.label, step.prompt].filter((x): x is string => !!x).join('\n\n');
    const rendered = solo ? step.prompt ? await this.render(prId, step.prompt, human) : '' : mission ? await this.render(prId, mission, human) : '';   // solo: la demande est déjà la tâche
    const suffix = round > 1 ? `-r${round}` : '';
    this.db.tx(() => {
      this.db.run('INSERT INTO team_rounds(pipeline_run_id,step_id,round,mission,state,created_at,images) VALUES(?,?,?,?,?,?,?)', prId, step.id, round, rendered, 'running', now, images?.length ? JSON.stringify(images) : null);
      tasks.forEach((t, i) => this.db.run(`INSERT INTO team_tasks(pipeline_run_id,step_id,round,key,position,title,details,ref,state,branch,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, prId, step.id, round, t.key, i, t.title, t.details, t.ref ?? null, 'todo', `${pr.branch}${suffix}-${t.key}`, now, now));
      // une tâche qui cite une tâche externe choisie au lancement (« ref »: WEB-12 ou son identifiant) y est reliée
      const ext = this.db.all<{ source: string; ext_id: string; ext_key: string; ext_url: string }>('SELECT * FROM pipeline_ext WHERE pipeline_run_id=?', prId);
      for (const t of tasks) {
        const e = t.ref && ext.find(x => x.ext_key.toLowerCase() === t.ref!.toLowerCase() || x.ext_id === t.ref); if (!e) continue;
        this.db.run('UPDATE team_tasks SET ext_source=?, ext_id=?, ext_url=? WHERE pipeline_run_id=? AND step_id=? AND round=? AND key=?', e.source, e.ext_id, e.ext_url, prId, step.id, round, t.key);
      }
    });
    this.addVisit(prId, step.id, `team:${round}`);
    this.db.run('INSERT INTO edge_events(pipeline_run_id,edge_id,ts,from_run,to_run,prompt) VALUES(?,?,?,?,?,?)', prId, via.id, now, fromRun, null,
      `${tasks.length} tâche(s) pour l'équipe ${step.id} :\n${tasks.map(t => `- ${t.key} : ${t.title}`).join('\n')}${rendered ? `\n\nMission commune :\n${rendered}` : ''}`);
    this.log(`${step.id}: ${tasks.length} tâche(s) reçues de ${via.from}, jusqu'à ${this.agentsOf(step, this.repoOf(step, pr))} agent(s) en parallèle`);
    this.emit('team:round', { prId, stepId: step.id, round, tasks: this.teamTasks(prId, step.id, round) });
    await this.dispatchTeam(prId, step, round);
  }

  private teamPrompt(pr: PRow, step: Step, t: TeamTask, all: TeamTask[], mission: string, slot: number): string {
    const others = all.filter(x => x.key !== t.key);
    return [mission || null,
      `## Ta tâche${others.length ? ` (${t.key}, tu es le dev ${slot} d'une équipe de ${Math.min(this.agentsOf(step, this.repoOf(step, pr)), all.length)})` : ''}\n**${t.title}**${t.details ? `\n\n${t.details}` : ''}${t.ref ? `\n\nRéférence externe : ${t.ref}` : ''}`,
      // un seul dev qui a toute la demande: elle est déjà au-dessus
      t.details === pr.task ? null : `## Contexte\nDemande d'origine :\n${pr.task.slice(0, 4000)}` + (others.length ? `\n\nLes autres devs travaillent en même temps sur :\n${others.map(x => `- ${x.key} : ${x.title}`).join('\n')}` : ''),
      pr.fast ? FAST_BRIEF : null,
      `Ne fais que ta tâche. Tu es dans ta propre branche (${t.branch}) : commit ton travail, le hub pousse ta branche puis fusionne celles de l'équipe. Termine par un court résumé de ce que tu as changé.`,
    ].filter(Boolean).join('\n\n');
  }

  /** Lance les tâches en attente tant qu'il reste des places, et termine la manche quand tout est fait. */
  private async dispatchTeam(prId: string, step: Step, round: number) {
    const pr = this.row(prId); if (!pr || ['cancelled', 'done'].includes(pr.state)) return;
    const meta = this.teamMeta(prId, step.id, round); if (!meta || meta.state !== 'running') return;
    const p = this.spec(pr); const repo = this.repoOf(step, pr); const max = this.agentsOf(step, repo);
    let tasks = this.teamTasks(prId, step.id, round);
    // aucun agent dans les réglages: la manche attend, arrêtée sur l'équipe (« Relancer » la reprend une fois corrigé)
    if (max === 0 && tasks.some(t => t.state === 'todo')) { if (!tasks.some(t => t.state === 'running')) this.stuck(prId, this.noAgents(step), step.id); return; }
    const used = new Set(tasks.filter(t => t.state === 'running').map(t => t.agent));
    const base = this.teamBase(prId, p, repo); let launched = false;
    for (const t of tasks.filter(x => x.state === 'todo')) {
      const last = this.latestRun(t.run_id); const prev = this.flowRun(t.run_id);
      // relancée, ou en discussion, depuis sa console pendant qu'elle attendait sa place
      if (last && !TERMINAL.includes(last.state)) {
        if (last.purpose !== 'chat') { this.adopt(t, used); launched = true; }   // elle tourne déjà: elle prend une place, onTeamRun la finira
        continue;                                                                 // discussion en cours: elle repart à sa fin (afterChat)
      }
      if (prev?.state === 'done') {
        if (prev.handled) { this.setTask(t, { state: 'running', note: null }); void this.enqueue(() => this.onTeamRun(prId, step, prev)); }   // push refait
        continue;                                                                 // finie depuis sa console: onTeamRun (en file) la termine
      }
      if (used.size >= max) continue;
      let slot = 1; while (used.has(slot)) slot++; used.add(slot); launched = true;
      // tâche déjà commencée (relancée, en attente d'une place): elle reprend son worktree et sa branche
      if (prev && ['failed', 'lost', 'cancelled'].includes(prev.state)) {
        let again = '';
        try { again = this.runs.retry(prev.id); } catch (e) { this.log(`${step.id}: reprise de la tâche ${t.key} impossible (${(e as Error).message}), elle repart de zéro`); }
        if (again) { this.setTask(t, { state: 'running', agent: slot, note: null }); continue; }
      }
      const model = await this.modelFor(pr, step); const effort = this.effortOf(pr, step);
      let ids: string[] = []; try { ids = JSON.parse(meta.images ?? '[]'); } catch { /* images illisibles: la manche part sans */ }
      const attachments = this.attachmentsFor(Array.isArray(ids) ? ids.map(String) : []);
      const task: TaskSpec = { kind: 'agent', role: step.role, repo, branch: t.branch, ...this.baseSpec(pr, base), prompt: this.teamPrompt(pr, step, t, tasks, meta.mission ?? '', slot) + this.contextBlock(repo),
        allowedTools: step.tools ?? [], detach: false, expects: [COMMITS], ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(step.mcp !== undefined ? { mcp: step.mcp === 'none' ? [] : step.mcp } : {}), ...(step.browser ? { browser: true } : {}), ...(attachments ? { attachments } : {}) };
      let nodeId: string;
      try { ({ nodeId } = this.chooseNode(prId, { ...step, detach: true }, repo)); }     // une branche par dev: jamais le worktree d'un autre
      catch (e) { if (!(e as { noNode?: boolean }).noNode) throw e; this.stuck(prId, `${step.id} : ${(e as Error).message}`, step.id); return; }
      // la tâche et l'étape connaissent le run avant son « run:state » (suivi des tâches, carte « En cours »)
      this.runs.launch({ task, nodeId, pipelineRunId: prId, stepId: step.id, onDenied: step.on_denied ?? 'auto' }, id => {
        this.setTask(t, { state: 'running', agent: slot, run_id: id, note: null });
        this.addVisit(prId, step.id, id);
      });
    }
    if (launched) this.resumed(prId, step, round);
    tasks = this.teamTasks(prId, step.id, round);
    if (!tasks.every(t => t.state === 'done')) return;
    if (step.merge === false) {
      this.db.run(`UPDATE team_rounds SET state='done' WHERE pipeline_run_id=? AND step_id=? AND round=?`, prId, step.id, round);
      this.resumed(prId, step, round);
      await this.fire(prId, step.id, 'pass', tasks.at(-1)?.run_id ?? null);
      return;
    }
    // fusion: dans le worktree de la branche du workflow s'il existe sur la machine choisie (celui du manager), sinon un neuf
    let nodeId: string; let wtOf: string | undefined;
    try { ({ nodeId, wtOf } = this.chooseNode(prId, { ...step, detach: false }, repo)); }
    catch (e) { if (!(e as { noNode?: boolean }).noNode) throw e; this.stuck(prId, `${step.id} : ${(e as Error).message}`, step.id); return; }
    const task: TaskSpec = { kind: 'script', script: 'merge', repo, branch: pr.branch, ...this.baseSpec(pr), wt_of: wtOf, detach: false, prompt: '', args: tasks.map(t => t.branch) };
    const runId = this.runs.launch({ task, nodeId, pipelineRunId: prId, stepId: step.id, purpose: 'merge', onDenied: 'ignore' });
    this.db.run(`UPDATE team_rounds SET state='merging', merge_run=? WHERE pipeline_run_id=? AND step_id=? AND round=?`, runId, prId, step.id, round);
    if (!wtOf) { const w = JSON.parse(this.row(prId)!.worktrees); w[`${repo}@${nodeId}`] = runId; this.save(prId, { worktrees: w }); }
    this.addVisit(prId, step.id, runId);
    this.resumed(prId, step, round);
    this.log(`${step.id}: les ${tasks.length} tâche(s) sont faites, fusion des branches dans ${pr.branch}`);
  }

  /** Livraison: la pull request de chaque branche livrée (celle où l'équipe a fusionné ses branches, celles des étapes
   *  « push »), dans son dépôt et dans chaque dépôt lié qui a la branche. Un dépôt en échec arrête le workflow ici. */
  private async openPrs(prId: string, step: Step, pushed: RunRow[], entry: Entry) {
    const open = this.hooks.openPrs; if (!open) return;
    const pr = this.row(prId)!; const p = this.spec(pr);
    const want = new Map<string, { repo: string; branch: string }>();
    for (const s of p.steps) if (s.type === 'team' && s.merge !== false) { const repo = this.repoOf(s, pr); want.set(`${repo} ${pr.branch}`, { repo, branch: pr.branch }); }
    for (const r of pushed) if (r.branch) want.set(`${r.repo} ${r.branch}`, { repo: r.repo, branch: r.branch });
    const title = (pr.task.split('\n').map(l => l.trim()).find(Boolean) ?? '').slice(0, 120) || pr.pipeline;
    for (const w of want.values()) {
      let res: PrOutcome[];
      try { res = await open({ prId, project: w.repo, branch: w.branch, base: pr.base, title, pipeline: pr.pipeline }); }
      catch (e) { this.stuck(prId, `ship : pull request de ${w.branch} impossible : ${(e as Error).message}`, step.id, entry); return; }
      const bad = res.filter(x => x.error);
      if (bad.length) { this.stuck(prId, `ship : pull request impossible dans ${bad.map(x => `${x.repo} (${String(x.error).slice(0, 300)})`).join(', ')}`, step.id, entry); return; }
      const urls = res.filter(x => x.url).map(x => `${x.repo} ${x.url}${x.exists ? ' (déjà ouverte)' : ''}`);
      if (urls.length && w.repo === (p.repo ?? pr.repo) && w.branch === pr.branch) this.save(prId, { delivered: '{}' });   // suivie jusqu'à sa fusion
      this.log(`ship : ${urls.length ? `pull request ${urls.join(', ')}` : `pas de pull request pour ${w.branch} (rien de changé)`}`);
    }
  }

  /** La manche repart (une tâche ou la fusion lancée): l'arrêt de cette équipe qui n'a plus lieu d'être (aucun agent, aucun
   *  serveur) est levé, sinon la manche finirait sans que le workflow se termine. Jamais tant qu'une tâche reste en échec. */
  private resumed(prId: string, step: Step, round: number) {
    const pr = this.row(prId)!;
    const mine = pr.stuck_step === step.id || (!pr.stuck_step && pr.stuck_reason === this.noAgents(step));   // arrêt noté sans étape (avant)
    if (!pr.stuck_reason || !mine || this.teamTasks(prId, step.id, round).some(t => t.state === 'failed' || t.state === 'cancelled')) return;
    this.unstick(prId); this.refresh(prId);
  }

  private async onTeamRun(prId: string, step: Step, r: RunRow) {
    if (r.purpose === 'merge') {
      const meta = this.db.get<TeamRound>('SELECT * FROM team_rounds WHERE pipeline_run_id=? AND step_id=? AND merge_run=?', prId, step.id, r.id);
      if (!meta || meta.state !== 'merging') return;
      if (r.state !== 'done') { this.stuck(prId, `fusion des branches de l'équipe ${step.id} : run ${r.state}${r.note ? ` (${r.note})` : ''}`, step.id); return; }
      let outcome = 'fail';
      try { const j = JSON.parse((await this.runs.artifact(r.id, 'verdict.json')) ?? '{}'); if (j.verdict === 'pass') outcome = 'pass'; } catch { /* verdict illisible: échec */ }
      if (outcome === 'pass') {
        try { await this.runs.push(r.id); } catch (e) { this.stuck(prId, `push impossible après la fusion (${step.id}) : ${(e as Error).message}`, step.id); return; }
      }
      this.db.run(`UPDATE team_rounds SET state=? WHERE pipeline_run_id=? AND step_id=? AND round=?`, outcome === 'pass' ? 'done' : 'conflict', prId, step.id, meta.round);
      this.emit('team:merged', { prId, stepId: step.id, round: meta.round, outcome });
      await this.fire(prId, step.id, outcome, r.id);
      return;
    }
    const t = this.taskOfRun(r); if (!t) return;
    if (r.state === 'waiting_human') { this.refresh(prId); return; }
    if (r.state !== 'done') {
      this.setTask(t, { state: r.state === 'cancelled' ? 'cancelled' : 'failed', note: r.note ?? null });
      this.stuck(prId, `tâche ${t.key} (« ${t.title} ») : run ${r.state}${r.note ? ` (${r.note})` : ''}`, step.id);
      await this.dispatchTeam(prId, step, t.round);           // les autres tâches continuent
      return;
    }
    try { await this.runs.push(r.id); }
    catch (e) { this.setTask(t, { state: 'failed', note: `push: ${(e as Error).message}` }); this.stuck(prId, `tâche ${t.key} : push impossible (${(e as Error).message})`, step.id); return; }
    this.setTask(t, { state: 'done', note: null });
    await this.dispatchTeam(prId, step, t.round);
  }

  /** Relance d'une équipe bloquée: les tâches en échec repartent chacune dans son worktree (même branche), dans la limite de
   *  devs des réglages (les autres attendent leur tour); les tâches jamais lancées (aucun agent, aucun serveur) partent; un push
   *  raté est refait; une fusion en échec (ou jamais lancée) est rejouée. Les tâches déjà faites ne bougent pas. */
  private retryTeam(prId: string, step: Step): string {
    const meta = this.teamMeta(prId, step.id); if (!meta) throw new Error(`l'équipe « ${step.id} » n'a pas encore reçu de tâches`);
    const pr = this.row(prId)!; const tasks = this.teamTasks(prId, step.id, meta.round);
    const failed = tasks.filter(t => t.state === 'failed' || t.state === 'cancelled'); const todo = tasks.some(t => t.state === 'todo');
    const merge = meta.state === 'merging' || meta.state === 'conflict' || (meta.state === 'running' && tasks.every(t => t.state === 'done'));
    if (!failed.length && !todo && !merge) throw new Error('rien à relancer dans cette équipe');
    // aucun agent dans les réglages: aucun dev ne repart (un push ou une fusion, sans agent, peuvent être refaits)
    if (this.agentsOf(step, this.repoOf(step, pr)) === 0 && (todo || failed.some(t => this.flowRun(t.run_id)?.state !== 'done'))) throw new Error(this.noAgents(step));
    const reason = pr.stuck_reason;
    // dans la file du moteur: le workflow ne paraît jamais « terminé » entre la levée de l'arrêt et les lancements
    void this.enqueue(async () => {
      const cur = this.row(prId); if (!cur || cur.state === 'cancelled' || cur.stuck_reason !== reason) return;   // annulé, ou déjà relancée (double clic)
      this.unstick(prId);
      if (meta.state !== 'running') this.db.run(`UPDATE team_rounds SET state='running', merge_run=NULL WHERE pipeline_run_id=? AND step_id=? AND round=?`, prId, step.id, meta.round);
      for (const t of this.teamTasks(prId, step.id, meta.round).filter(x => x.state === 'failed' || x.state === 'cancelled')) {
        const last = this.latestRun(t.run_id); const flow = this.flowRun(t.run_id);
        if (last && !TERMINAL.includes(last.state) && last.purpose !== 'chat') this.setTask(t, { state: 'running', note: null });   // déjà relancée depuis sa console
        else if (flow?.state === 'done' && last && TERMINAL.includes(last.state)) { this.setTask(t, { state: 'running', note: null }); void this.enqueue(() => this.onTeamRun(prId, step, flow)); }   // push raté: refait
        else this.setTask(t, { state: 'todo', agent: null, note: null, ...(last ? {} : { run_id: null }) });            // dispatchTeam la relance (après une discussion en cours)
      }
      await this.dispatchTeam(prId, step, meta.round);
      this.refresh(prId);
    });
    return `team:${meta.round}`;
  }

  /** Compte rendu de l'équipe, pour la suite du workflow ({{from.<équipe>.summary}}, handoff.summary). */
  teamReport(prId: string, stepId: string): string {
    const meta = this.teamMeta(prId, stepId); if (!meta) return '(équipe pas encore lancée)';
    const tasks = this.teamTasks(prId, stepId, meta.round);
    const lines = tasks.map(t => {
      const r = this.latestRun(t.run_id);
      return `- ${t.key} « ${t.title} » : ${TASK_STATE[t.state] ?? t.state}${t.agent ? ` (dev ${t.agent}${r?.node_id ? ` sur ${r.node_id}` : ''}, branche ${t.branch})` : ''}${r?.result_text ? `\n  ${r.result_text.slice(0, 1500).replace(/\n/g, '\n  ')}` : ''}`;
    });
    const m = meta.merge_run ? this.runs.get(meta.merge_run) : undefined;
    return `Équipe ${stepId}, manche ${meta.round} : ${tasks.length} tâche(s).\n${lines.join('\n')}${m?.result_text ? `\n\nFusion : ${m.result_text}` : ''}`;
  }

  /** Vue de l'équipe pour l'interface: la manche en cours, ses tâches, qui fait quoi. */
  teamView(prId: string, step: Step) {
    const row = this.row(prId); const repo = row ? this.repoOf(step, row) : '';
    const meta = this.teamMeta(prId, step.id); if (!meta) return { round: 0, agents: this.agentsOf(step, repo), state: 'idle', tasks: [], mergeRun: null };
    const tasks = this.teamTasks(prId, step.id, meta.round).map(t => {
      const r = this.latestRun(t.run_id);
      return { key: t.key, title: t.title, details: (t.details ?? '').slice(0, 800), ref: t.ref, state: r?.state === 'waiting_human' ? 'waiting_human' : t.state === 'running' && r?.state === 'pending' ? 'queued' : t.state,
        agent: t.agent, runId: r?.id ?? null, branch: t.branch, node: r?.node_id ?? null, cost: r?.cost_usd ?? null, model: r?.model ?? null, note: t.note,
        waitingFor: r?.state === 'waiting_human' ? r.waiting_for ?? null : null, question: r?.question ? JSON.parse(r.question) : null, approvals: r?.state === 'waiting_human' ? this.runs.pendingApprovals(r.id) : [], ext: t.ext_id ? { source: t.ext_source, id: t.ext_id, url: t.ext_url, key: this.db.get<{ ext_key: string }>('SELECT ext_key FROM pipeline_ext WHERE pipeline_run_id=? AND source=? AND ext_id=?', prId, t.ext_source, t.ext_id)?.ext_key ?? null } : null };
    });
    const m = meta.merge_run ? this.runs.get(meta.merge_run) : undefined;
    return { round: meta.round, agents: this.agentsOf(step, repo), state: meta.state, tasks, mergeRun: m ? { id: m.id, state: m.state, result: m.result_text } : null };
  }
  private teamState(prId: string, step: Step): string {
    const v = this.teamView(prId, step);
    if (!v.round) return 'idle';
    if (v.state === 'done') return 'done';
    if (v.state === 'conflict') return 'failed';
    if (v.tasks.some(t => t.state === 'waiting_human')) return 'waiting_human';
    if (v.state === 'merging' || v.tasks.some(t => t.state === 'running' || t.state === 'todo')) return 'running';
    return v.tasks.some(t => t.state === 'failed' || t.state === 'cancelled') ? 'failed' : 'running';
  }

  /** Modèle d'une étape « auto »: celui que l'agent d'analyse a écrit dans .hub/plan.json pour cette étape (ou pour toute la
   *  tâche). Sans plan lisible: sonnet, et on le note au journal. */
  private async autoModel(prId: string, step: Step): Promise<string> {
    const p = this.spec(this.row(prId)!);
    for (const s of p.steps.filter(x => x.plan)) {
      const r = this.lastRunOf(prId, s.id); if (!r) continue;
      const txt = await this.runs.artifact(r.id, 'plan.json').catch(() => null); if (txt === null) continue;
      try {
        const j = JSON.parse(txt); const per = j.modeles ?? j.models ?? {};
        const m = String(per[step.id] ?? per[step.role ?? ''] ?? j.modele ?? j.model ?? '').trim().toLowerCase();
        if (m && m !== 'auto' && MODEL_RE.test(m)) { this.log(`${step.id}: modèle ${m} choisi par ${s.id} (tâche ${j.taille ?? j.size ?? '?'})`); return m; }
      } catch { /* plan illisible: modèle par défaut */ }
    }
    this.log(`${step.id}: pas de plan lisible, modèle par défaut sonnet`);
    return 'sonnet';
  }

  /** L'application d'une relecture: bloc « preview » du workflow (comme avant), sinon le serveur « Test et hébergement » du
   *  projet (réglages du projet), sinon rien, avec la raison (affichée dans le tiroir de la relecture). */
  private planOf(pr: PRow, step: Step): PreviewPlan {
    const p = this.spec(pr); const pv = step.preview;
    if (pv && typeof pv === 'object') return { mode: 'explicit', project: pv.repo ?? p.repo ?? pr.repo };
    const project = p.repo ?? pr.repo ?? '';
    if (pv === false) return { mode: 'none', project, reason: 'disabled' };
    if (!project || !pr.branch) return { mode: 'none', project, reason: 'no-repo' };
    const scripts = this.ctx().scripts; if (scripts && !scripts.has('preview')) return { mode: 'none', project, reason: 'no-script' };
    let t: PreviewTarget | 'no-host' | 'no-node' | 'no-access' = 'no-host';
    try { t = this.hooks.previewTarget?.(project) ?? 'no-host'; } catch (e) { this.log(`aperçu ${step.id}: réglages du projet illisibles (${(e as Error).message})`); }
    return typeof t === 'object' ? { mode: 'auto', project, target: t } : { mode: 'none', project, reason: t };
  }
  /** Pour l'interface: ce que la relecture fait (ou ne peut pas faire) de son application. */
  previewPlan(gateId: string): PreviewPlan | null {
    const g = this.db.get<{ pipeline_run_id: string; step_id: string }>('SELECT pipeline_run_id, step_id FROM gates WHERE id=?', gateId); if (!g) return null;
    const pr = this.row(g.pipeline_run_id); const step = pr && this.spec(pr).steps.find(s => s.id === g.step_id);
    return pr && step ? this.planOf(pr, step) : null;
  }

  /** L'application de la branche, démarrée pour la relecture humaine: un run « preview » hors du déroulé du workflow. Par
   *  défaut, sur la machine du projet qui a l'accès à la VM Docker: elle y construit et lance le conteneur (au nom de ce run). */
  private launchPreview(prId: string, step: Step, gateId: string): boolean {
    const runId = this.launchApp(prId, step); if (!runId) return false;
    this.db.run('UPDATE gates SET preview_run=? WHERE id=?', runId, gateId);
    return true;
  }
  /** Lance l'application de la relecture « step » (run « preview »); son id, ou null si la relecture n'en a pas. */
  private launchApp(prId: string, step: Step): string | null {
    const pr = this.row(prId)!; const plan = this.planOf(pr, step); const pv = step.preview;
    const base = { kind: 'script' as const, branch: pr.branch, ...this.baseSpec(pr), detach: true, prompt: '' };
    if (plan.mode === 'explicit' && pv && typeof pv === 'object') {
      return this.runs.launch({ task: { ...base, script: pv.script ?? 'preview', repo: plan.project }, cap: pv.node_cap, pipelineRunId: prId, stepId: step.id, purpose: 'preview', onDenied: 'ignore' });
    }
    if (plan.mode === 'auto') {
      const t = plan.target;
      return this.runs.launch({ task: { ...base, script: 'preview', repo: plan.project, app: t.app, docker_host: t.host }, nodeId: t.node, pipelineRunId: prId, stepId: step.id, purpose: 'preview', onDenied: 'ignore' });
    }
    return null;
  }

  // ───────────── application de la relecture préparée pendant le test ─────────────
  /** La relecture qu'atteint cette étape si tout réussit, sans passer par une étape qui change la branche poussée (d'où
   *  l'application est construite): l'application qu'on y relira peut se construire dès maintenant. Sinon null. */
  private gateAhead(p: Pipeline, from: Step): Step | null {
    const changers = new Set(codeChangers(p.steps)); if (changers.has(from.id)) return null;
    const seen = new Set<string>([from.id]); let todo = [from.id];
    while (todo.length) {
      const next: string[] = [];
      for (const id of todo) for (const e of p.edges) {
        if (e.from !== id || !['always', 'pass'].includes(e.when ?? 'always') || seen.has(e.to)) continue;
        const s = p.steps.find(x => x.id === e.to); if (!s) continue; seen.add(s.id);
        if (s.type === 'gate') return s;
        if (!changers.has(s.id) && (s.type === 'agent' || s.type === 'script')) next.push(s.id);
      }
      todo = next;
    }
    return null;
  }
  /** L'application de la relecture qui suit cette étape (si rien ne change le code d'ici là), lancée maintenant: elle se
   *  construit pendant le test, et le testeur peut s'en servir. Celle déjà en préparation sert telle quelle; celle qui a
   *  échoué sur ce code n'est pas reconstruite (la relecture montre pourquoi, « Relancer » est là). Son run, ou null. */
  private prepareApp(prId: string, step: Step): string | null {
    try {
      const pr = this.row(prId)!; const p = this.spec(pr);
      const cur = pr.app_run ? this.runs.get(pr.app_run) : undefined;
      if (cur && ACTIVE_RUN.includes(cur.state)) return cur.id;                       // test puis sécurité: la même
      if (cur?.state === 'failed' && !changedAfter(this.db, prId, cur.created_at)) return null;
      const gate = this.gateAhead(p, step); if (!gate) return null;
      if ((JSON.parse(pr.skip ?? '[]') as string[]).includes(gate.id)) return null;   // relecture sautée
      if (this.planOf(pr, gate).mode === 'none') return null;
      const runId = this.launchApp(prId, gate); if (!runId) return null;
      this.db.run('UPDATE pipeline_runs SET app_run=? WHERE id=?', runId, prId);
      this.log(`${gate.id}: application lancée dès ${step.id} (${runId})`);
      return runId;
    } catch (e) { this.log(`aperçu préparé (${step.id}): ${(e as Error).message}`); return null; }
  }
  /** Le testeur voit-il les conteneurs de cette application ? Elle doit être sur la VM Docker de sa machine. */
  private seesApp(runId: string, nodeId: string): boolean {
    let on: unknown; try { on = JSON.parse(this.runs.get(runId)?.task ?? '{}').docker_host; } catch { /* tâche illisible */ }
    const vm = this.hooks.dockerVmOf?.(nodeId);
    return typeof on !== 'string' || !vm || vm === on;
  }
  /** L'application préparée n'est plus la bonne (le code change, workflow fini) ou ne sert pas: arrêtée. only: seulement si
   *  c'est encore celle-là (une autre a pu être préparée depuis). */
  private dropApp(prId: string, why: string, only?: string) {
    const id = this.row(prId)?.app_run; if (!id || (only && id !== only)) return;
    this.db.run('UPDATE pipeline_runs SET app_run=NULL WHERE id=?', prId);
    const r = this.runs.get(id);
    if (r && ACTIVE_RUN.includes(r.state)) void this.runs.cancel(id).catch(() => {});
    this.log(`application préparée ${id} arrêtée: ${why}`);
  }
  /** La relecture s'ouvre: l'application préparée pour elle, si le code n'a pas changé depuis son lancement (en marche, ou
   *  en échec: la raison se voit tout de suite, « Relancer » est là). Son run, ou null (rien de préparé, ou plus la bonne). */
  private takeApp(prId: string, gate: Step): string | null {
    const id = this.peekApp(prId, gate); if (!id) return null;
    this.db.run('UPDATE pipeline_runs SET app_run=NULL WHERE id=?', prId);
    this.log(`${gate.id}: reprend l'application lancée pendant le test (${id})`);
    return id;
  }
  /** Comme takeApp, sans la prendre encore (le hub vérifie d'abord celle du testeur); plus la bonne: arrêtée. */
  private peekApp(prId: string, gate: Step): string | null {
    const id = this.row(prId)?.app_run; if (!id) return null;
    const r = this.runs.get(id);
    if (r && r.step_id === gate.id && (ACTIVE_RUN.includes(r.state) || r.state === 'failed') && !changedAfter(this.db, prId, r.created_at)) return id;
    this.dropApp(prId, `plus la bonne pour ${gate.id}`, id);
    return null;
  }

  /** Workflow bloqué: relance l'étape où il s'est arrêté. Run en échec/perdu/annulé → relancé tel quel; agent terminé sans
   *  ce qu'on attendait (verdict…) → même session reprise avec la raison du blocage (et ta consigne); étape qui n'a pas pu
   *  partir (aucun agent, aucun serveur) → elle repart de son entrée gardée. La suite du workflow repart. */
  retryStep(prId: string, stepId: string, note = '', images?: unknown): string {
    const pr = this.row(prId); if (!pr) throw new Error('lancement inconnu');
    if (!pr.stuck_reason) throw new Error('ce workflow n\'est pas bloqué');
    const extraImages = this.imageIds(images);
    const spec = this.spec(pr); const tstep = spec.steps.find(s => s.id === stepId);
    // l'étape n'a pas pu partir (aucun agent, aucun serveur): elle repart de l'entrée gardée avec l'arrêt
    const entry = pr.stuck_entry ? JSON.parse(pr.stuck_entry) as Entry : null;
    const via = entry?.step === stepId ? edgeById(spec, entry.edge) : undefined;
    if (tstep && entry && via) {
      const team = tstep.type === 'team' ? tstep : tstep.type === 'agent' ? this.nextTeam(spec, tstep) : undefined;
      if (team && this.agentsOf(team, this.repoOf(team, pr)) === 0) throw new Error(this.noAgents(team));   // réglages pas encore corrigés
      const raw = pr.stuck_entry;
      void this.enqueue(async () => {
        const cur = this.row(prId); if (!cur || cur.state === 'cancelled' || cur.stuck_entry !== raw) return;   // annulé, ou déjà relancée (double clic)
        this.unstick(prId);
        const imgs = [...new Set([...(entry.images ?? []), ...extraImages])].slice(0, RUN_IMAGES);
        try { await this.enter(prId, tstep, via, entry.fromRun, entry.human, note, imgs); }
        catch (e) { this.stuck(prId, `${stepId} : ${(e as Error).message}`, stepId, entry); }   // reste arrêté, toujours relançable
        this.refresh(prId);
      });
      return `entry:${stepId}`;
    }
    if (tstep?.type === 'team') return this.retryTeam(prId, tstep);
    // liste de tâches que le hub n'a pas su lire: relue d'abord, l'agent n'a peut-être rien à refaire. Une consigne est pour lui
    const again = note.trim() || extraImages.length ? null : this.unreadList(pr, stepId);
    if (again) { void this.enqueue(() => this.reread(prId, stepId, again, pr.stuck_reason!)); return `entry:${stepId}`; }
    return this.redo(prId, stepId, pr.stuck_reason, note, extraImages);
  }
  /** L'étape arrêtée repart avec son agent: relancé s'il a échoué, sinon sa session reprise avec la raison de l'arrêt. */
  private redo(prId: string, stepId: string, reason: string, note = '', images: string[] = []): string {
    const r = this.lastRunOf(prId, stepId); if (!r) throw new Error(`l'étape « ${stepId} » n'a pas encore tourné`);
    if (['failed', 'lost', 'cancelled'].includes(r.state)) return this.runs.retry(r.id);
    if (r.state !== 'done') throw new Error(`l'étape « ${stepId} » n'est pas terminée`);
    if (((JSON.parse(r.task) as TaskSpec).kind ?? 'agent') !== 'agent' || !r.session_id) throw new Error('seule une étape agent terminée peut être reprise');
    const extra = note.trim() ? `\n\nConsigne de l'utilisateur:\n${note.trim().slice(0, 4000)}` : '';
    return this.runs.resumeRun(r.id, { purpose: null, prompt: `Le workflow s'est arrêté après ton passage: ${reason}.\nCorrige ce point (par exemple en écrivant le fichier attendu), puis termine.${extra}`,
      attachments: this.attachmentsFor(images) });
  }

  /** Le workflow est-il arrêté sur une liste de tâches que le hub n'a pas su lire? → la session qui l'a écrite, le fichier, et
   *  les reprises refusées au démarrage depuis (elles n'ont rien fait: la liste est toujours celle de cette session). */
  private unreadList(pr: PRow, stepId: string): { run: string; last: string; file: string; dead: string[] } | null {
    let r = this.lastRunOf(pr.id, stepId); let why = pr.stuck_reason ?? ''; const dead: string[] = [];
    while (r && neverStarted(r) && r.parent_run_id && dead.length < 100) {
      dead.push(r.id); why = (JSON.parse(r.task) as TaskSpec).prompt ?? ''; r = this.runs.get(r.parent_run_id);
    }
    const file = /liste des tâches illisible \(\.hub\/([a-z0-9][a-z0-9._-]*)\)/.exec(why)?.[1];
    if (r?.state !== 'done' || !file) return null;
    let own: RunRow | undefined = r;                        // une discussion depuis: c'est le passage d'avant qui finit l'étape
    while (own?.purpose === 'chat' && own.parent_run_id) own = this.runs.get(own.parent_run_id);
    return own?.state === 'done' && own.purpose !== 'chat' ? { run: own.id, last: r.id, file, dead } : null;
  }
  /** Relit cette liste. Lisible maintenant: l'étape se termine comme si elle l'avait été du premier coup (push, verdict,
   *  flèches), sans refaire travailler l'agent. Encore coupée en route: rien à lui demander, l'arrêt dit quoi attendre. Vraiment
   *  mal écrite: sa session reprend pour la corriger. */
  private async reread(prId: string, stepId: string, l: { run: string; last: string; file: string; dead: string[] }, was: string) {
    const cur = this.row(prId); if (!cur || cur.state === 'cancelled' || cur.stuck_reason !== was) return;   // annulé, ou déjà relancée (double clic)
    const bad = (why: string) => { this.unstick(prId); this.stuck(prId, `${LIST_BAD} (.hub/${l.file}) : ${why}`, stepId); };
    try {
      const txt = await this.runs.artifact(l.run, l.file); let why = '';
      // elle était là: sa machine ne répond pas. Rien à demander à l'agent (une consigne, elle, lui parvient toujours)
      if (txt === null) { bad('fichier introuvable pour le moment sur sa machine, réessaie dans un instant'); return; }
      try { parseTeamTasks(txt); } catch (e) { why = listWhy(txt, e); }
      if (why === OLD_SCRIPTS) { this.runs.forget(l.dead, l.last); bad(why); return; }
      if (why) { this.redo(prId, stepId, was); return; }
      this.runs.forget(l.dead, l.last); this.unstick(prId);
      this.log(`${stepId} : liste des tâches relue, le workflow continue sans refaire l'étape`);
      await this.onFinishedInner(this.runs.get(l.run)!);
    } catch (e) { bad((e as Error).message); }              // machine injoignable…: reste arrêté, toujours relançable
  }

  /** L'étape bloquée qu'un message à ce run ferait reprendre (messageIfStuck), sinon null: le workflow est arrêté sur l'étape
   *  du run, dont le dernier passage est un agent terminé avec sa session. Un dev d'une équipe se discute (« Relancer »
   *  reprend l'équipe); un run en échec, perdu ou annulé aussi (« Relancer » refait l'étape): le workflow reste arrêté. */
  private stuckResume(runId: string): { prId: string; stepId: string } | null {
    const r = this.runs.get(runId); if (!r?.pipeline_run_id || !r.step_id) return null;
    const pr = this.row(r.pipeline_run_id); if (!pr || !pr.stuck_reason || pr.stuck_step !== r.step_id || ['done', 'cancelled'].includes(pr.state)) return null;
    if (this.spec(pr).steps.find(s => s.id === r.step_id)?.type === 'team') return null;
    const last = this.lastRunOf(pr.id, r.step_id); if (!last || last.state !== 'done' || !last.session_id) return null;
    if (((JSON.parse(last.task) as TaskSpec).kind ?? 'agent') !== 'agent') return null;
    return { prId: pr.id, stepId: r.step_id };
  }
  /** Un message à ce run fait-il repartir le workflow arrêté? Le même test que messageIfStuck (libellé du bouton d'envoi). */
  resumesOnMessage(runId: string): boolean { try { return !!this.stuckResume(runId); } catch { return false; } }

  /** Ton message à l'agent de l'étape où le workflow est bloqué: au lieu d'une simple discussion (qui ne relance rien), l'étape
   *  reprend avec ta consigne et, quand elle se termine, la suite du workflow repart (verdict relu, flèches, ta relecture…).
   *  images: identifiants d'uploads (vérifiés), jointes à la reprise. */
  messageIfStuck(runId: string, text: string, images?: unknown): { id: string; mode: 'resume' } | null {
    const s = this.stuckResume(runId); if (!s) return null;
    const ids = this.imageIds(images);
    const t = String(text ?? '').trim() || (ids.length ? IMAGES_ONLY : ''); if (!t) return null;
    return { id: this.retryStep(s.prId, s.stepId, t, ids), mode: 'resume' };
  }

  /** Étapes à sauter: au lancement, ou en cours de route pour celles qui n'ont pas encore démarré. */
  private checkSkip(p: Pipeline, skip: unknown): string[] {
    if (skip === undefined || skip === null) return [];
    if (!Array.isArray(skip) || skip.length > 50) throw new Error('skip: liste d\'étapes attendue');
    const out = [...new Set(skip.map(String))];
    for (const id of out) {
      const s = p.steps.find(x => x.id === id);
      if (!s) throw new Error(`skip: étape inconnue « ${id} »`);
      if (s.type === 'input') throw new Error('skip: la tâche de départ ne peut pas être sautée');
    }
    return out;
  }
  setSkip(prId: string, skip: unknown): string[] {
    const pr = this.row(prId); if (!pr) throw new Error('lancement inconnu');
    if (['done', 'cancelled'].includes(pr.state)) throw new Error('ce lancement est terminé');
    const list = this.checkSkip(this.spec(pr), skip);
    this.save(prId, { skip: list }); this.emit('pipeline:state', { prId, state: pr.state });
    return list;
  }

  /** « Passer cette étape », pendant le lancement: une étape agent ou script en cours (son agent s'arrête, ce qu'il a déjà
   *  commité reste), ou celle où le workflow est arrêté (échec, aucune machine, plus d'essai…). Le workflow continue comme
   *  si elle avait réussi (« pass »), comme une étape décochée avant son départ. Une relecture se valide, elle ne se passe pas.
   *  → 'skipped' (le workflow repart) ou 'stopping' (l'agent s'arrête, le workflow repartira à son arrêt). */
  async skipNow(prId: string, stepId: string): Promise<'skipped' | 'stopping'> {
    const pr = this.row(prId); if (!pr) throw new Error('lancement inconnu');
    if (['done', 'cancelled'].includes(pr.state)) throw new Error('ce lancement est terminé');
    const step = this.spec(pr).steps.find(s => s.id === stepId); if (!step) throw new Error(`étape inconnue : ${stepId}`);
    if (step.type === 'gate') throw new Error('une relecture ne se passe pas : « Valider » fait continuer le workflow');
    if (step.type === 'input' || step.type === 'command') throw new Error(`l'étape « ${stepId} » ne se passe pas`);
    if (pr.stuck_reason && pr.stuck_step === stepId) {
      const raw = pr.stuck_reason;
      await this.enqueue(async () => {
        const cur = this.row(prId); if (!cur || cur.state === 'cancelled' || cur.stuck_reason !== raw) return;   // déjà repartie (double clic)
        const entry = cur.stuck_entry ? JSON.parse(cur.stuck_entry) as Entry : null; const own = entry?.step === stepId ? entry : undefined;
        this.unstick(prId);
        await this.passOn(prId, step, own ? own.fromRun : this.lastRunOf(prId, stepId)?.id ?? null, own);
        this.refresh(prId);
      });
      return 'skipped';
    }
    if (step.type === 'team') throw new Error('une équipe au travail ne se passe pas : attends la fin de ses devs, ou annule le workflow');
    const r = this.lastRunOf(prId, stepId);
    if (!r || ![...ACTIVE_RUN, 'waiting_human'].includes(r.state)) throw new Error(`l'étape « ${stepId} » n'est pas en cours`);
    this.skipping.add(r.id);
    try { await this.runs.cancel(r.id); } catch (e) { this.skipping.delete(r.id); throw e; }
    return 'stopping';
  }
  /** L'étape est passée à ta demande: notée « sautée », ses flèches « réussi » partent (avec ce qui attendait à son entrée). */
  private async passOn(prId: string, step: Step, fromRun: string | null, entry?: Entry) {
    this.addVisit(prId, step.id, 'skip'); this.log(`${step.id} passée (choix de l'utilisateur)`);
    await this.fire(prId, step.id, 'pass', fromRun, entry?.human, entry?.images);
  }

  /** Relance l'application de test d'une relecture encore ouverte (après un échec, ou pour repartir de zéro). */
  async restartPreview(gateId: string): Promise<string> {
    const g = this.db.get<{ pipeline_run_id: string; step_id: string; state: string; preview_run: string | null }>('SELECT * FROM gates WHERE id=?', gateId);
    if (!g) throw new Error('porte inconnue'); if (g.state !== 'pending') throw new Error('relecture déjà décidée');
    const pr = this.row(g.pipeline_run_id)!; const step = this.spec(pr).steps.find(s => s.id === g.step_id);
    if (!step) throw new Error('étape inconnue');
    const plan = this.planOf(pr, step);
    if (plan.mode === 'none') throw new Error(PREVIEW_WHY[plan.reason]);
    // la nouvelle d'abord, liée à la relecture sans attente entre les deux, puis l'ancienne s'arrête: un double clic ou une
    // décision pendant cet arrêt (plusieurs secondes) ne laisse jamais une application lancée que plus rien n'arrêterait
    this.launchPreview(g.pipeline_run_id, step, gateId);
    const now = this.db.get<{ preview_run: string }>('SELECT preview_run FROM gates WHERE id=?', gateId)!.preview_run;
    if (g.preview_run && g.preview_run !== now) await this.runs.cancel(g.preview_run).catch(() => {});
    return now;
  }

  // ---- portes, état, annulation ----
  /** images: identifiants d'uploads (6 au plus), gardés avec la décision et joints aux agents qui reçoivent la correction. */
  /** opts.direct: correction rapide (le dev seul, puis retour à cette relecture); sans effet s'il n'y a rien à sauter. */
  /** opts.knowledge: false: « Valider » sans enregistrer la connaissance du projet en attente (elle est alors oubliée). */
  async decideGate(gateId: string, decision: string, comment = '', images?: unknown, opts: { knowledge?: boolean; direct?: boolean } = {}): Promise<void> {
    if (decision !== 'ok' && decision !== 'fix') throw new Error('décision: ok ou fix');
    const g = this.db.get<{ id: string; pipeline_run_id: string; step_id: string; state: string }>('SELECT * FROM gates WHERE id=?', gateId);
    if (!g) throw new Error('porte inconnue'); if (g.state !== 'pending') throw new Error('porte déjà décidée');
    const ids = this.imageIds(images);
    // une correction que personne ne peut recevoir est refusée tout de suite (la relecture reste ouverte)
    const pr = this.row(g.pipeline_run_id);
    if (decision === 'fix' && pr && !fixRoute(this.spec(pr), g.step_id)) throw new Error(NO_FIX_WHY);
    const r = this.db.run(`UPDATE gates SET state='decided', decision=?, comment=?, decided_at=?, images=? WHERE id=? AND state='pending'`, decision, String(comment ?? '').slice(0, 20_000), Date.now(), ids.length ? JSON.stringify(ids) : null, gateId);
    if (!Number(r.changes)) throw new Error('porte déjà décidée');                                  // double clic
    if (ids.length) this.runs.uploads?.link(ids, 'gate', gateId);
    const quick = decision === 'fix' && opts.direct && pr ? directFix(this.spec(pr), g.step_id) : null;
    if (quick) this.db.run('UPDATE gates SET direct=1 WHERE id=?', gateId);
    const pv = this.db.get<{ preview_run: string | null }>('SELECT preview_run FROM gates WHERE id=?', gateId)?.preview_run;
    if (pv) void this.runs.cancel(pv).catch(() => {});      // l'aperçu n'a plus de raison de tourner
    // connaissance du projet en attente: enregistrée à ta validation (sauf si tu l'as décochée); une correction la garde, l'étape
    // qui l'écrit la réécrira peut-être
    const kn = decision === 'ok' ? this.pendingKnowledge(g.pipeline_run_id) : null;
    if (kn) {
      this.db.run('UPDATE pipeline_runs SET knowledge=NULL, knowledge_at=NULL, knowledge_step=NULL WHERE id=?', g.pipeline_run_id);
      if (opts.knowledge === false) this.log(`relecture ${g.step_id} : connaissance du projet ${kn.project} non enregistrée (décochée)`);
      else if (!this.hooks.saveKnowledge) this.log(`relecture ${g.step_id} : connaissance du projet ${kn.project} perdue (aucun enregistrement possible)`);
      else void this.hooks.saveKnowledge(kn.project, kn.text, `relecture ${g.step_id} validée`).catch(e => this.log(`connaissance du projet ${kn.project} : ${(e as Error).message}`));
    }
    this.emit('gate:decided', { prId: g.pipeline_run_id, gateId, decision });
    await this.enqueue(async () => {
      this.unstick(g.pipeline_run_id);
      // les images de ta décision, puis celles qui attendaient à cette relecture (lancement d'une tâche…): vers l'étape suivante
      const carry = this.carryOf(g.pipeline_run_id, g.step_id);
      const imgs = carry ? [...new Set([...ids, ...carry])].slice(0, RUN_IMAGES) : ids;
      this.save(g.pipeline_run_id, { direct: quick ? { step: quick.stepId, gate: g.step_id } : null });
      if (quick) await this.enter(g.pipeline_run_id, this.spec(pr!).steps.find(s => s.id === quick.stepId)!, quick.edge, null, String(comment ?? ''), undefined, imgs);
      else await this.fire(g.pipeline_run_id, g.step_id, decision, null, String(comment ?? ''), imgs);
      if (carry) this.carryDone(g.pipeline_run_id, g.step_id);
      this.refresh(g.pipeline_run_id);
    });
  }
  /** La correction d'une relecture: vers quelle étape elle repartirait (pour l'interface). */
  fixTarget(gateId: string): { stepId: string; label: string } | null {
    const g = this.db.get<{ pipeline_run_id: string; step_id: string }>('SELECT pipeline_run_id, step_id FROM gates WHERE id=?', gateId); if (!g) return null;
    const pr = this.row(g.pipeline_run_id); return pr ? fixTargetOf(this.spec(pr), g.step_id) : null;
  }
  /** Pour l'interface (relecture, « À traiter », activité d'une tâche): où repartirait une correction et, si personne ne peut
   *  la recevoir, pourquoi (la phrase du refus). */
  fixInfo(gateId: string): { fixTarget: { stepId: string; label: string } | null; fixWhy: string | null; direct: DirectInfo | null } {
    const g = this.db.get<{ pipeline_run_id: string; step_id: string }>('SELECT pipeline_run_id, step_id FROM gates WHERE id=?', gateId); const pr = g && this.row(g.pipeline_run_id);
    const fixTarget = this.fixTarget(gateId); return { fixTarget, fixWhy: fixTarget ? null : NO_FIX_WHY, direct: pr ? directInfo(this.spec(pr), g!.step_id) : null };
  }

  // ───────────── synchronisation avec la branche de base ─────────────
  /** Le dernier run qui a poussé la branche du workflow (étape « push », fusion d'équipe): son espace de travail la porte. */
  private pushedRun(prId: string, p: Pipeline, pr: PRow): RunRow | null {
    const repo = p.repo ?? pr.repo;
    const list = p.steps.map(s => {
      if (s.type === 'team') { const m = this.db.get<{ merge_run: string }>(`SELECT merge_run FROM team_rounds WHERE pipeline_run_id=? AND step_id=? AND state='done' AND merge_run IS NOT NULL ORDER BY round DESC LIMIT 1`, prId, s.id); return m ? this.runs.get(m.merge_run) : undefined; }
      return s.push && !s.detach ? this.lastRunOf(prId, s.id) : undefined;
    }).filter((r): r is RunRow => !!r && r.state === 'done' && !!r.node_id && r.repo === repo && r.branch === pr.branch);
    return list.sort((a, b) => (b.finished_at ?? 0) - (a.finished_at ?? 0))[0] ?? null;
  }
  private syncState(pr: PRow): SyncState | null { try { return pr.sync ? JSON.parse(pr.sync) as SyncState : null; } catch { return null; } }
  private launchSync(prId: string, stepId: string, src: RunRow, purpose: 'sync' | 'sync-pr'): string | null {
    const pr = this.row(prId)!; const repo = src.repo;
    if (!this.getNodes().some(n => n.id === src.node_id)) return null;                  // machine retirée du hub
    if (this.baseName(pr) === pr.branch) return null;                                   // elle travaille sur sa base
    const wt = this.runs.worktreeOf(src.wt_owner ?? src.id) ?? undefined;
    const task: TaskSpec = { kind: 'script', script: 'sync', repo, branch: pr.branch, ...this.baseSpec(pr), wt_of: wt, detach: false, prompt: '', ...(purpose === 'sync-pr' ? { args: ['open'] } : {}) };
    return this.runs.launch({ task, nodeId: src.node_id!, pipelineRunId: prId, stepId, purpose, onDenied: 'ignore' }, id => {
      if (!wt) { const w = JSON.parse(this.row(prId)!.worktrees); w[`${repo}@${src.node_id}`] = id; this.save(prId, { worktrees: w }); }
    });
  }
  /** Avant un test, une relecture ou la livraison: la branche prend d'abord sa base à jour (true: l'étape attend). Une fois par
   *  changement du code; la livraison, toujours (la base a pu avancer pendant ta relecture). */
  private syncFirst(prId: string, p: Pipeline, pr: PRow, step: Step, entry: Entry): boolean {
    const ship = step.type === 'command';
    if (!ship && step.type !== 'gate' && !(['agent', 'script'].includes(step.type) && this.gateAhead(p, step))) return false;
    const wait = (list: Entry[]) => this.save(prId, { sync_wait: list });
    const cur = JSON.parse(pr.sync_wait ?? '[]') as Entry[];
    const running = this.db.get(`SELECT 1 FROM runs WHERE pipeline_run_id=? AND purpose='sync' AND state IN ('pending','starting','running')`, prId);
    if (running) { wait([...cur, entry]); return true; }                               // deux étapes en même temps: la même
    const src = this.pushedRun(prId, p, pr); if (!src) return false;
    const last = this.syncState(pr);
    if (!ship && last?.state === 'ok' && last.at >= (src.finished_at ?? src.created_at)) return false;
    const id = this.launchSync(prId, step.id, src, 'sync'); if (!id) return false;
    wait([...cur, entry]); this.log(`${step.id} : la branche ${pr.branch} se met d'abord à jour avec sa base (${id})`);
    return true;
  }
  private async readSync(r: RunRow): Promise<SyncVerdict | null> {
    try { const j = JSON.parse((await this.runs.artifact(r.id, 'verdict.json')) ?? 'null'); return j && ['pass', 'fail'].includes(j.verdict) ? j : null; } catch { return null; }
  }
  private async onSync(r: RunRow) {
    const prId = r.pipeline_run_id!; const pr = this.row(prId); if (!pr || pr.state === 'cancelled') return;
    const p = this.spec(pr); const wait = JSON.parse(pr.sync_wait ?? '[]') as Entry[]; const first = wait[0]; if (!first) return;
    const go = async () => {
      for (let todo = wait; todo.length;) {
        const e = todo[0]!; const step = p.steps.find(s => s.id === e.step); const via = edgeById(p, e.edge);
        if (step && via) await this.enter(prId, step, via, e.fromRun, e.human, undefined, e.images, true);
        todo = todo.slice(1); this.save(prId, { sync_wait: todo.length ? todo : null });
      }
    };
    const stop = (why: string) => { this.save(prId, { sync_wait: wait.length > 1 ? wait.slice(1) : null }); this.stuck(prId, why, first.step, first); };
    if (r.state !== 'done') {
      // machine dont les scripts datent d'avant la synchronisation: le workflow continue comme avant, le journal dit quoi faire
      if (/script inconnu/.test(r.note ?? '')) { this.log(`synchronisation impossible sur ${r.node_id} : mets à jour les « Scripts du moteur sur la machine »`); await go(); return; }
      stop(`mise à jour de la branche avec sa base : ${r.state === 'cancelled' ? 'annulée' : 'échec'}${r.note ? ` (${r.note})` : ''}`); return;
    }
    const v = await this.readSync(r); if (!v) { stop('mise à jour de la branche avec sa base : résultat illisible'); return; }
    if (v.verdict === 'pass') {
      if (v.merged?.length) {
        try { await this.runs.push(r.id); } catch (e) { stop(`push impossible après la mise à jour de la branche : ${(e as Error).message}`); return; }
        this.emit('sync', { prId, text: this.syncText(v) });
      }
      this.save(prId, { sync: { state: 'ok', at: Date.now(), tries: 0 } }); await go(); return;
    }
    if (await this.settle(prId, p, v)) this.save(prId, { sync_wait: null });       // l'agent règle, puis le workflow repasse par le test
    else stop(`conflit avec la branche de base, pas réglé après ${SYNC_TRIES} essais : ${this.conflictList(v)}`);
  }
  private syncText(v: SyncVerdict) { return `Branche mise à jour avec ${[...new Set((v.merged ?? []).map(m => `${m.branch} (${m.repo})`))].join(', ')}`; }
  private conflictList(v: SyncVerdict) { return (v.conflicts ?? []).map(c => `${c.repo} avec ${c.branch} (${c.files})`).join(' ; '); }
  /** Un conflit que Git ne sait pas régler seul est confié à un agent, qui garde les deux travaux; la suite du workflow (test,
   *  ta relecture) repart après lui. false: plus d'essai, ou aucun agent pour le faire. */
  private async settle(prId: string, p: Pipeline, v: SyncVerdict): Promise<boolean> {
    const list = (v.conflicts ?? []).map(c => `- dépôt ${c.repo} : \`git fetch origin && git merge origin/${c.branch}\` (conflit sur ${c.files})`).join('\n');
    return this.giveConflict(prId, p, this.conflictList(v), `La branche de cette tâche est en conflit avec le travail déjà fusionné par d'autres. Règle-le dans ta branche :\n${list}`);
  }
  /** Fusion d'équipe en conflit sans flèche « échec »: un seul agent fusionne les branches des devs. */
  private async settleTeam(prId: string, p: Pipeline, step: Step): Promise<boolean> {
    const meta = this.teamMeta(prId, step.id); if (meta?.state !== 'conflict') return false;
    const names = this.teamTasks(prId, step.id, meta.round).map(t => t.branch); const m = meta.merge_run ? this.runs.get(meta.merge_run)?.result_text ?? '' : '';
    return this.giveConflict(prId, p, `branches des devs. ${m}`, `Les branches des devs de l'équipe ne se fusionnent pas toutes seules (${m}). Dans chaque dépôt, fais \`git fetch origin\`, puis fusionne une par une dans ta branche celles qui y existent et n'y sont pas encore :\n${names.map(b => `- origin/${b}`).join('\n')}`);
  }
  private async giveConflict(prId: string, p: Pipeline, what: string, ask: string): Promise<boolean> {
    const pr = this.row(prId)!; const tries = (this.syncState(pr)?.tries ?? 0) + 1;
    const gate = p.steps.find(s => s.type === 'gate' && fixRoute(p, s.id)); const r = gate ? fixRoute(p, gate.id) : null;
    const first = p.steps.find(s => s.id === r?.edge.to) ?? p.steps.find(s => s.type === 'agent' && s.push && !s.detach) ?? p.steps.find(s => s.type === 'team');
    const to = (first?.type === 'agent' ? this.nextTeam(p, first) : undefined) ?? first;
    if (!to || tries > SYNC_TRIES || (JSON.parse(pr.skip ?? '[]') as string[]).includes(to.id)) return false;
    this.save(prId, { direct: null, sync: { state: 'conflict', at: Date.now(), tries } });
    this.emit('sync', { prId, text: `Conflit de branches confié ${toWho(whoOf(to))} : ${what}` });
    this.log(`conflit de branches (${what}) confié à ${to.id}, essai ${tries}`);
    await this.enter(prId, to, hubEdge(SYNC_PREFIX, to.id), null, `${ask}\nGarde les deux travaux : celui de la tâche et celui des autres (jamais l'un effacé pour l'autre). Une fusion déjà commencée ici : termine-la. Vérifie que le projet compile et que ses tests passent, puis commit la fusion. Pas de rebase, pas de push forcé.`);
    return true;
  }
  /** Pull requests ouvertes: quand leur base avance (une autre tâche vient d'être fusionnée), leur branche la prend aussi.
   *  Appelé régulièrement par le hub; aucune session Claude tant que Git fusionne seul. */
  async syncDelivered(): Promise<void> {
    const rows = this.db.all<PRow>(`SELECT * FROM pipeline_runs WHERE state='done' AND delivered IS NOT NULL AND finished_at>?`, Date.now() - DELIVERED_MS);
    const read = new Map<string, Promise<Record<string, string> | null>>();
    for (const pr of rows) {
      const p = this.spec(pr); const repo = p.repo ?? pr.repo; const k = `${repo} ${pr.base ?? ''}`;
      if (!read.has(k)) read.set(k, (this.hooks.baseShas?.(repo, pr.base) ?? Promise.resolve(null)).catch(() => null));
      const now = await read.get(k)!; if (!now) continue;
      await this.enqueue(async () => {
        const cur = this.row(pr.id); if (cur?.state !== 'done' || !cur.delivered || cur.delivered === JSON.stringify(now)) return;
        if (this.db.get(`SELECT 1 FROM runs WHERE pipeline_run_id=? AND purpose='sync-pr' AND state IN ('pending','starting','running')`, pr.id)) return;
        const src = this.pushedRun(pr.id, p, cur); const ship = p.steps.find(s => s.type === 'command');
        if (src && ship && this.launchSync(pr.id, ship.id, src, 'sync-pr')) this.save(pr.id, { delivered: now });
      });
    }
  }
  private async onSyncPr(r: RunRow) {
    const prId = r.pipeline_run_id!; const pr = this.row(prId); if (!pr || pr.state !== 'done' || !pr.delivered) return;
    const v = r.state === 'done' ? await this.readSync(r) : null;
    if (/script inconnu/.test(r.note ?? '')) { this.log(`synchronisation impossible sur ${r.node_id} : mets à jour les « Scripts du moteur sur la machine »`); return; }
    // pas pu (machine éteinte, GitHub injoignable): nouvel essai au prochain passage
    if (!v) { this.save(prId, { delivered: '{}' }); return; }
    if (!v.open) { if (v.closed) this.save(prId, { delivered: null }); return; }      // fusionnées ou fermées: plus rien à suivre
    if (v.verdict === 'pass') {
      if (!v.merged?.length) return;
      try { await this.runs.push(r.id); } catch (e) { this.log(`${pr.branch} : push impossible (${(e as Error).message})`); this.save(prId, { delivered: '{}' }); return; }
      this.save(prId, { sync: { state: 'ok', at: Date.now(), tries: 0 } }); this.emit('sync', { prId, text: `Pull request gardée à jour. ${this.syncText(v)}` }); return;
    }
    this.save(prId, { state: 'running', finished_at: null });                        // le workflow terminé repart (refresh le referme sinon)
    if (!await this.settle(prId, this.spec(pr), v)) { this.save(prId, { delivered: null }); this.emit('sync', { prId, text: `Conflit pas réglé tout seul, à regarder : ${this.conflictList(v)}` }); }
  }

  /** entry: l'entrée de l'étape qui n'a pas pu partir, gardée avec l'arrêt (et levée avec lui) pour « Relancer ». */
  private stuck(prId: string, reason: string, stepId?: string, entry?: Entry) {
    this.db.run('UPDATE pipeline_runs SET stuck_reason=?, stuck_step=?, stuck_entry=? WHERE id=? AND stuck_reason IS NULL', reason, stepId ?? null, entry ? JSON.stringify(entry) : null, prId);
    this.refresh(prId);
  }
  private unstick(prId: string) { this.db.run('UPDATE pipeline_runs SET stuck_reason=NULL, stuck_step=NULL, stuck_entry=NULL WHERE id=?', prId); }

  refresh(prId: string) {
    const pr = this.row(prId); if (!pr || pr.state === 'cancelled') return;
    const runs = this.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND (purpose IS NULL OR purpose NOT IN (?, ?, ?))', prId, 'chat', 'preview', 'sync-pr');
    const gatesOpen = this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId)!.c;
    let state: string;
    if (pr.stuck_reason) state = 'stuck';
    else if (runs.some(r => ACTIVE_RUN.includes(r.state) || (TERMINAL.includes(r.state) && !r.handled))) state = 'running';
    else if (gatesOpen || runs.some(r => r.state === 'waiting_human')) state = 'waiting';
    else state = 'done';
    if (state !== pr.state) {
      this.db.run('UPDATE pipeline_runs SET state=?, finished_at=? WHERE id=?', state, state === 'done' ? Date.now() : null, prId);
      if (state === 'done') this.dropApp(prId, 'workflow terminé');
      this.emit('pipeline:state', { prId, state });
    }
  }

  async cancel(prId: string) {
    const pr = this.row(prId); if (!pr) throw new Error('pipeline inconnu');
    this.db.run(`UPDATE pipeline_runs SET state='cancelled', finished_at=?, knowledge=NULL, knowledge_at=NULL, knowledge_step=NULL WHERE id=?`, Date.now(), prId);
    this.db.run(`UPDATE gates SET state='cancelled' WHERE pipeline_run_id=? AND state='pending'`, prId);
    for (const r of this.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=?', prId)) {
      if (ACTIVE_RUN.includes(r.state) || r.state === 'waiting_human') await this.runs.cancel(r.id).catch(() => {});
    }
    this.emit('pipeline:state', { prId, state: 'cancelled' });
  }

  // ---- vue pour l'interface ----
  snapshot(prId: string) {
    const pr = this.row(prId); if (!pr) return null;
    const p = this.spec(pr); const sr = JSON.parse(pr.step_runs) as Record<string, string[]>;
    const steps = p.steps.map(s => {
      const ids = (sr[s.id] ?? []).filter(x => x !== 'cmd' && x !== 'skip' && !x.startsWith('g_') && !x.startsWith('team:'));
      const last = this.lastRunOf(prId, s.id);
      let state = 'idle'; let gate: any;
      if (s.type === 'input') state = 'done';
      else if (s.type === 'gate') {
        gate = this.db.get('SELECT * FROM gates WHERE pipeline_run_id=? AND step_id=? ORDER BY created_at DESC LIMIT 1', prId, s.id);
        state = !gate ? 'idle' : gate.state === 'pending' ? 'waiting_gate' : 'done';
        // où repartirait une correction (null: « Demander une correction » est refusée, fixWhy dit pourquoi), et les images
        // de la décision
        const fixTarget = gate ? fixTargetOf(p, s.id) : null;
        // knowledge: une connaissance du projet attend ta validation (le texte: /api/gates/:id)
        if (gate) gate = { ...gate, fixTarget, fixWhy: fixTarget ? null : NO_FIX_WHY, direct: directInfo(p, s.id), images: this.gateImages(gate.images), knowledge: gate.state === 'pending' && !!pr.knowledge };
      } else if (s.type === 'command') state = (sr[s.id] ?? []).length ? 'done' : 'idle';
      else if (s.type === 'team') state = this.teamState(prId, s);
      else if (last) state = last.state;
      if ((sr[s.id] ?? []).at(-1) === 'skip') state = 'skip';
      // toute la session de l'étape (passages, reprises, discussions), pour la console
      const chain = s.type === 'agent' || s.type === 'script' || s.type === 'team'
        ? this.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? ORDER BY created_at', prId, s.id).map(chainEntry)
        : [];
      return { ...s, state, runId: last?.id ?? null, runs: ids, chain, node: last?.node_id ?? null, gate,
        waitingFor: last?.waiting_for ?? null, question: last?.question ? JSON.parse(last.question) : null,
        approvals: last ? this.runs.pendingApprovals(last.id) : [], cost: last?.cost_usd ?? null, modelUsed: last ? modelOf(last) : null, modelReal: last?.model ?? null,
        ...(s.type === 'team' ? { team: this.teamView(prId, s) } : {}) };
    });
    return {
      id: pr.id, pipeline: pr.pipeline, task: pr.task, repo: pr.repo, branch: pr.branch, state: pr.state,
      stuckReason: pr.stuck_reason, stuckStep: pr.stuck_step ?? null, skip: JSON.parse(pr.skip ?? '[]'), fast: !!pr.fast, model: pr.model ?? null, effort: pr.effort ?? null, iterations: JSON.parse(pr.iterations), created_at: pr.created_at,
      spec: { ...p, steps: undefined, edges: p.edges }, steps,
      edgeEvents: this.db.all('SELECT edge_id, ts, from_run, to_run FROM edge_events WHERE pipeline_run_id=? ORDER BY ts', prId),
    };
  }
  /** Les images d'une décision de relecture (colonne gates.images), pour l'interface: [{id,url,name}]. */
  gateImages(raw: unknown): { id: string; url: string; name: string }[] {
    let ids: unknown = []; try { ids = JSON.parse(String(raw ?? '[]')); } catch { /* illisible: aucune */ }
    return Array.isArray(ids) && this.runs.uploads ? this.runs.uploads.refs(ids.map(String)) : [];
  }
  list(limit = 50) { return this.db.all<PRow>('SELECT id, pipeline, task, repo, branch, state, stuck_reason, created_at FROM pipeline_runs ORDER BY created_at DESC LIMIT ?', limit); }
  edgePrompt(prId: string, edgeId: string) {
    return this.db.get<{ prompt: string; ts: number; from_run: string; to_run: string }>(
      'SELECT prompt, ts, from_run, to_run FROM edge_events WHERE pipeline_run_id=? AND edge_id=? ORDER BY ts DESC LIMIT 1', prId, edgeId);
  }
}
