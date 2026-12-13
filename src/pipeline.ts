import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { parse as parseYaml, parseDocument, isMap, isSeq } from 'yaml';
import type { Db } from './db.ts';
import type { RunManager } from './runs.ts';
import type { NodeConf, RunRow, TaskSpec } from './types.ts';
import { extBlock, type ExtItem } from './plane.ts';

// ───────────────────────────── schéma ─────────────────────────────
export type StepType = 'input' | 'agent' | 'script' | 'gate' | 'command' | 'team';
export interface Step {
  id: string; type: StepType; repo?: string; node_cap?: string; role?: string; script?: string;
  tools?: string[]; prompt?: string; push?: boolean; detach?: boolean; branch_from?: string;
  verdict?: string; command?: string; join?: 'any' | 'all'; on_denied?: 'pause' | 'ignore';
  mcp?: string[] | 'none'; resume_on_loop?: boolean; model?: string;
  /** Navigateur de test (Chromium sur la VM Docker, piloté par Playwright MCP, visible en direct dans le hub). */
  browser?: boolean;
  /** Agent d'analyse: il écrit .hub/plan.json (taille de la tâche, modèle par étape); les étapes « model: auto » suivent son choix. */
  plan?: boolean; ui?: { x: number; y: number }; ui_live?: { x: number; y: number };
  /** Porte humaine: application de test démarrée sur une machine (script de la liste blanche) et relayée vers le navigateur. */
  preview?: { node_cap: string; script?: string; repo?: string; open?: string };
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
export interface ValidationCtx { nodes?: NodeConf[]; roles?: Set<string>; scripts?: Set<string>; mcp?: Set<string> }
export interface Validation { pipeline?: Pipeline; errors: string[]; warnings: string[] }

const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const FILE_RE = /^[a-z0-9][a-z0-9._-]*$/;
export const MODEL_RE = /^[a-z0-9][a-z0-9.\[\]-]{0,63}$/;
const WHENS = ['always', 'pass', 'fail', 'ok', 'fix'];
const TYPES: StepType[] = ['input', 'agent', 'script', 'gate', 'command', 'team'];
export const TEAM_MAX_TASKS = 20;
const COMMANDS = ['ship'];
const TPL = /\{\{\s*([^}]+?)\s*\}\}/g;

export function verdictName(step: Step): string | null {
  const v = step.verdict ?? (step.type === 'script' ? '.hub/verdict.json' : undefined);
  return v ? v.replace(/^\.hub\//, '') : null;
}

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
      if (!(st.repo ?? r.repo)) err(`${s.id}: repo requis (sur l'étape ou le pipeline)`);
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
    if (st.plan !== undefined && (type !== 'agent' || typeof st.plan !== 'boolean')) err(`${s.id}.plan: réservé aux agents (true ou false)`);
    if (st.model === 'auto' && !r.steps.some((x: any) => x && x.plan === true && (x.type ?? 'agent') === 'agent')) err(`${s.id}.model: « auto » demande une étape d'analyse (plan: true) qui choisit le modèle`);
    if (st.verdict !== undefined && !/^\.hub\/[a-z0-9][a-z0-9._-]*$/.test(st.verdict)) err(`${s.id}.verdict: attendu .hub/<fichier>`);
    if (s.preview !== undefined) {
      const pv = s.preview;
      if (type !== 'gate') err(`${s.id}.preview: réservé aux portes humaines`);
      else if (!pv || typeof pv !== 'object') err(`${s.id}.preview: objet attendu (node_cap, script, open)`);
      else {
        if (typeof pv.node_cap !== 'string' || !pv.node_cap) err(`${s.id}.preview.node_cap: requis (machine qui fait tourner l'application)`);
        else if (ctx.nodes && !ctx.nodes.some(n => n.caps.includes(pv.node_cap))) err(`${s.id}.preview: aucun nœud n'a la capacité "${pv.node_cap}"`);
        const sc = pv.script ?? 'preview';
        if (!/^[a-z0-9_-]+$/.test(String(sc))) err(`${s.id}.preview.script: nom invalide`);
        else if (ctx.scripts && !ctx.scripts.has(sc)) err(`${s.id}.preview: script "${sc}" absent de la liste blanche (hub.yml: scripts)`);
        if (pv.open !== undefined && !/^\/(?!\/)[^\s]*$/.test(String(pv.open))) err(`${s.id}.preview.open: chemin commençant par /`);
        if (!(pv.repo ?? r.repo)) err(`${s.id}.preview: repo requis (sur l'aperçu ou le pipeline)`);
      }
    }
    if (st.join !== undefined && !['any', 'all'].includes(st.join)) err(`${s.id}.join: any ou all`);
    if (st.on_denied !== undefined && !['pause', 'ignore'].includes(st.on_denied)) err(`${s.id}.on_denied: pause ou ignore`);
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
      if (v === 'task' || v === 'human.comment') continue;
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
  stuck_reason: string | null; stuck_step: string | null; skip: string | null; iterations: string; fired: string; worktrees: string; step_runs: string;
  created_at: number; finished_at: number | null;
}
const FILE_CAP = 50_000;

export interface TeamTask {
  pipeline_run_id: string; step_id: string; round: number; key: string; position: number; title: string; details: string | null; ref: string | null;
  state: 'todo' | 'running' | 'done' | 'failed' | 'cancelled'; agent: number | null; run_id: string | null; branch: string;
  ext_source: string | null; ext_id: string | null; ext_url: string | null; note: string | null; created_at: number; updated_at: number;
}
interface TeamRound { pipeline_run_id: string; step_id: string; round: number; mission: string | null; state: 'running' | 'merging' | 'done' | 'conflict'; merge_run: string | null; created_at: number }
interface ParsedTask { key: string; title: string; details: string; ref?: string }
const TASK_STATE: Record<string, string> = { todo: 'à faire', running: 'en cours', done: 'faite', failed: 'en échec', cancelled: 'annulée' };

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
    const ref = t.ref ?? t.external_id; const details = t.details ?? t.description ?? '';
    return { key, title, details: String(details).slice(0, 8000), ...(ref !== undefined && ref !== null && String(ref).trim() ? { ref: String(ref).trim().slice(0, 120) } : {}) };
  });
}

const ACTIVE_RUN = ['pending', 'starting', 'running'];
const TERMINAL = ['done', 'failed', 'lost', 'cancelled'];

export interface EngineOptions { db: Db; runs: RunManager; nodes: () => NodeConf[]; ctx: () => ValidationCtx; log?: (m: string) => void }

/** Une entrée de la session d'une étape, pour la console: ce qui a lancé le run (prompt plafonné) et où il en est. */
const modelOf = (x: RunRow): string | null => { try { return (JSON.parse(x.task) as TaskSpec).model ?? null; } catch { return null; } };
export function chainEntry(x: RunRow) {
  let t: Partial<TaskSpec> = {}; try { t = JSON.parse(x.task); } catch { /* tâche illisible */ }
  return { id: x.id, state: x.state, parent: x.parent_run_id, chat: x.purpose === 'chat' || undefined, at: x.created_at, node: x.node_id, kind: t.kind ?? 'agent', prompt: String(t.prompt ?? '').slice(0, 1500) };
}

export class PipelineEngine extends EventEmitter {
  private db: Db; private runs: RunManager; private getNodes: () => NodeConf[]; private ctx: () => ValidationCtx;
  private q: Promise<unknown> = Promise.resolve(); log: (m: string) => void;
  constructor(o: EngineOptions) {
    super(); this.db = o.db; this.runs = o.runs; this.getNodes = o.nodes; this.ctx = o.ctx; this.log = o.log ?? (() => {});
    this.runs.on('run:finished', (r: RunRow) => this.enqueue(() => this.onFinished(r)));
    this.runs.on('run:resolved', ({ parent, child }: { parent: RunRow; child?: RunRow }) => this.enqueue(async () => {
      if (parent.pipeline_run_id && child?.purpose !== 'chat') { this.db.run('UPDATE pipeline_runs SET stuck_reason=NULL, stuck_step=NULL WHERE id=?', parent.pipeline_run_id); this.refresh(parent.pipeline_run_id); }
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
  async start(yamlText: string, task: string, opts: { repo?: string; skip?: string[]; external?: ExtItem[] } = {}): Promise<string> {
    const v = parsePipelineText(yamlText, this.ctx());
    if (!v.pipeline) throw new Error(`pipeline invalide: ${v.errors.join(' ; ')}`);
    const ext = opts.external ?? [];
    // tâches d'un outil externe (Plane…) choisies au lancement: elles rejoignent la demande, citées comme des données
    if (ext.length) task = `${task.trim() || 'Réalise les tâches ci-dessous.'}\n\n${extBlock(ext)}`;
    if (!task.trim()) throw new Error('tâche vide');
    if (opts.repo !== undefined && opts.repo !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(opts.repo))) throw new Error('projet: nom invalide');
    const p = v.pipeline; if (opts.repo) p.repo = String(opts.repo);
    const skip = this.checkSkip(p, opts.skip);
    const id = `p_${randomBytes(6).toString('hex')}`;
    const repo = p.repo ?? '';
    this.db.run(`INSERT INTO pipeline_runs(id,pipeline,spec,task,repo,branch,state,created_at,skip) VALUES(?,?,?,?,?,?,?,?,?)`,
      id, p.name, JSON.stringify(p), task.trim().slice(0, 20_000), repo, `hub/${id.slice(2, 10)}`, 'running', Date.now(), JSON.stringify(skip));
    for (const e of ext) this.db.run('INSERT OR IGNORE INTO pipeline_ext(pipeline_run_id,source,ext_id,ext_key,ext_url,title) VALUES(?,?,?,?,?,?)', id, e.source, e.id, e.key, e.url, e.title);
    await this.enqueue(async () => {
      for (const s of p.steps.filter(x => x.type === 'input')) await this.fire(id, s.id, 'always', null);
      this.refresh(id);
    });
    return id;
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
      for (const r of this.db.all<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND handled=0 AND state IN ('done','failed','lost','cancelled') ORDER BY created_at`, pr.id)) {
        this.enqueue(() => this.onFinished(r));
      }
      for (const m of this.db.all<TeamRound>(`SELECT * FROM team_rounds WHERE pipeline_run_id=? AND state='running'`, pr.id)) {
        this.enqueue(async () => { const st = this.spec(this.row(pr.id)!).steps.find(s => s.id === m.step_id); if (st) await this.dispatchTeam(pr.id, st, m.round); });
      }
      this.enqueue(async () => this.refresh(pr.id));
    }
  }

  private async onFinishedInner(r: RunRow) {
    if (r.purpose === 'chat' || r.purpose === 'preview') return;   // discussion depuis la console, aperçu de relecture: hors du déroulé
    const pr = this.row(r.pipeline_run_id!); if (!pr || ['cancelled', 'done'].includes(pr.state)) return;
    const step = this.spec(pr).steps.find(s => s.id === r.step_id); if (!step) return;
    if (step.type === 'team') { await this.onTeamRun(pr.id, step, r); return; }
    if (r.state === 'waiting_human') { this.refresh(pr.id); return; }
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
    await this.fire(pr.id, step.id, outcome, r.id);
    this.refresh(pr.id);
  }

  // ---- flèches ----
  private async fire(prId: string, fromStep: string, outcome: string, fromRun: string | null, human?: string) {
    const pr = this.row(prId)!; const p = this.spec(pr);
    const out = p.edges.filter(e => e.from === fromStep);
    const match = out.filter(e => (e.when ?? 'always') === 'always' || e.when === outcome);
    if (out.length === 0) return;                                  // étape terminale
    if (match.length === 0) { this.stuck(prId, `aucune flèche pour le résultat "${outcome}" depuis ${fromStep}`, fromStep); return; }
    for (const e of match) {
      if (fromRun && this.db.get('SELECT 1 FROM edge_events WHERE pipeline_run_id=? AND edge_id=? AND from_run=?', prId, e.id, fromRun)) continue;   // déjà tirée (reprise)
      const it = JSON.parse(pr.iterations) as Record<string, number>;
      if (e.max !== undefined) {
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
      await this.enter(prId, target, e, fromRun, human);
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
  private humanComment(prId: string) {
    return this.db.get<{ comment: string }>(`SELECT comment FROM gates WHERE pipeline_run_id=? AND decision='fix' ORDER BY decided_at DESC LIMIT 1`, prId)?.comment ?? '';
  }

  private chooseNode(prId: string, step: Step, repo: string): { nodeId: string; wtOf?: string } {
    const pr = this.row(prId)!; const wts = JSON.parse(pr.worktrees) as Record<string, string>;
    const cands = this.getNodes().filter(n => n.caps.includes(step.node_cap!));
    if (!step.detach) for (const n of cands) if (wts[`${repo}@${n.id}`]) return { nodeId: n.id, wtOf: wts[`${repo}@${n.id}`] };
    const load = (n: NodeConf) => this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM runs WHERE node_id=? AND state IN ('pending','starting','running')`, n.id)!.c;
    cands.sort((a, b) => load(a) - load(b));
    return { nodeId: cands[0]!.id };
  }

  private async enter(prId: string, step: Step, via: Edge, fromRun: string | null, human?: string) {
    const pr = this.row(prId)!; const p = this.spec(pr);
    if ((JSON.parse(pr.skip ?? '[]') as string[]).includes(step.id)) {
      this.db.run('INSERT INTO edge_events(pipeline_run_id,edge_id,ts,from_run,to_run,prompt) VALUES(?,?,?,?,?,?)', prId, via.id, Date.now(), fromRun, null, '(étape sautée à ta demande)');
      this.addVisit(prId, step.id, 'skip'); this.log(`${step.id} sautée (choix de l'utilisateur)`);
      await this.fire(prId, step.id, step.type === 'gate' ? 'ok' : 'pass', fromRun, human);
      return;
    }
    if (step.type === 'gate' || step.type === 'command') {          // la flèche s'allume aussi vers une porte ou une commande
      this.db.run('INSERT INTO edge_events(pipeline_run_id,edge_id,ts,from_run,to_run,prompt) VALUES(?,?,?,?,?,?)', prId, via.id, Date.now(), fromRun, null, via.label ?? '');
    }
    if (step.type === 'gate') {
      const open = this.db.get(`SELECT id FROM gates WHERE pipeline_run_id=? AND step_id=? AND state='pending'`, prId, step.id);
      if (!open) {
        const id = `g_${randomBytes(5).toString('hex')}`;
        this.db.run('INSERT INTO gates(id,pipeline_run_id,step_id,state,created_at) VALUES(?,?,?,?,?)', id, prId, step.id, 'pending', Date.now());
        this.addVisit(prId, step.id, id);
        if (step.preview) { try { this.launchPreview(prId, step, id); } catch (e) { this.log(`aperçu ${step.id}: ${(e as Error).message}`); } }
        this.emit('gate:opened', { prId, gateId: id });
      }
      return;
    }
    if (step.type === 'command') {
      this.addVisit(prId, step.id, 'cmd');
      const pushed = p.steps.filter(s => s.push).map(s => this.lastRunOf(prId, s.id)).filter((r): r is RunRow => !!r);
      for (const r of pushed) { try { await this.runs.push(r.id); } catch (e) { this.stuck(prId, `ship: push impossible: ${(e as Error).message}`, step.id); return; } }
      return;
    }
    if (step.type === 'team') { await this.enterTeam(prId, step, via, fromRun, human); return; }
    // agent | script
    const repo = step.repo ?? p.repo ?? pr.repo;
    let nodeId: string; let wtOf: string | undefined; let resume: string | undefined;
    const prior = this.lastRunOf(prId, step.id);
    if (prior && prior.node_id && step.type === 'agent' && !step.detach && step.resume_on_loop !== false && prior.session_id) {
      nodeId = prior.node_id; wtOf = prior.wt_owner ?? prior.id; resume = prior.session_id;
    } else ({ nodeId, wtOf } = this.chooseNode(prId, step, repo));
    const mission = [via.label, step.prompt].filter((x): x is string => !!x).join('\n\n');
    let prompt = await this.render(prId, mission || 'Exécute ton rôle sur la tâche ci-dessous.', human);
    const h = via.handoff ?? {};
    if (h.task || step.type === 'agent' && !mission) prompt += `\n\n## Tâche\n${pr.task}`;
    if (h.summary && fromRun) { const fr = this.runs.get(fromRun); const src = p.steps.find(x => x.id === via.from); prompt += `\n\n## Résumé de l'étape précédente (${via.from})\n${src?.type === 'team' ? this.teamReport(prId, src.id) : fr?.result_text ?? '(aucun)'}`; }
    if (step.type === 'agent') prompt += this.teamBrief(p, step);
    for (const f of h.files ?? []) {
      const src = fromRun ? await this.runs.artifact(fromRun, f) : null;
      prompt += `\n\n## Fichier ${f} (étape ${via.from})\n${src === null ? '(absent)' : src.slice(0, FILE_CAP)}`;
    }
    const model = step.model === 'auto' ? await this.autoModel(prId, step) : step.model;
    const task: TaskSpec = step.type === 'script'
      ? { kind: 'script', script: step.script, repo, branch: pr.branch, base: 'main', wt_of: wtOf, detach: !!step.detach, prompt: '' }
      : { kind: 'agent', role: step.role, repo, branch: pr.branch, base: 'main', prompt, allowedTools: step.tools ?? [], resume, wt_of: wtOf, detach: !!step.detach, ...(model ? { model } : {}), ...(step.mcp !== undefined ? { mcp: step.mcp === 'none' ? [] : step.mcp } : {}), ...(step.browser ? { browser: true } : {}) };
    const runId = this.runs.launch({ task, nodeId, pipelineRunId: prId, stepId: step.id, onDenied: step.on_denied ?? 'pause' });
    this.addVisit(prId, step.id, runId);
    if (!wtOf && !step.detach) { const cur = this.row(prId)!; const w = JSON.parse(cur.worktrees); w[`${repo}@${nodeId}`] = runId; this.save(prId, { worktrees: w }); }
    this.db.run('INSERT INTO edge_events(pipeline_run_id,edge_id,ts,from_run,to_run,prompt) VALUES(?,?,?,?,?,?)', prId, via.id, Date.now(), fromRun, runId, prompt.slice(0, 100_000));
  }

  // ───────────── équipe: un manager découpe, plusieurs agents dev en parallèle, le hub fusionne ─────────────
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
  /** Les devs partent de la branche du workflow si une étape l'a déjà poussée (le manager a pu y préparer le terrain), sinon de main. */
  private teamBase(prId: string, p: Pipeline): string {
    const pr = this.row(prId)!;
    return p.steps.some(s => s.push && this.lastRunOf(prId, s.id)?.state === 'done') ? pr.branch : 'main';
  }

  /** Ce que le manager doit savoir quand la suite est une équipe: combien de devs, et le format du fichier des tâches. */
  private teamBrief(p: Pipeline, step: Step): string {
    const team = p.edges.filter(e => e.from === step.id).map(e => p.steps.find(s => s.id === e.to)).find(s => s?.type === 'team');
    if (!team) return '';
    const n = team.agents ?? 3; const file = team.tasks ?? '.hub/tasks.json';
    return `\n\n## Ton équipe\nL'étape suivante (« ${team.id} ») confie chaque tâche à un agent dev (rôle « ${team.role} »), jusqu'à ${n} en même temps, chacun dans sa propre branche ; le hub fusionne ensuite leurs branches.\n` +
      `Découpe le travail et écris ce découpage dans ${file} (jamais commité), au format :\n` +
      `{"tasks":[{"id":"t1","title":"titre court","details":"ce qu'il faut faire, fichiers concernés, critère de fin"}]}\n` +
      `Règles : 1 à ${TEAM_MAX_TASKS} tâches, idéalement ${n} ou moins ; des tâches indépendantes qui touchent des fichiers différents (sinon conflits de fusion) ; ` +
      `chaque « details » se suffit à lui-même (un dev ne voit que sa tâche et le titre des autres). Si une tâche vient d'un outil externe (Plane…), recopie son identifiant dans "ref".`;
  }

  private async enterTeam(prId: string, step: Step, via: Edge, fromRun: string | null, human?: string) {
    const pr = this.row(prId)!;
    const file = (step.tasks ?? '.hub/tasks.json').replace(/^\.hub\//, '');
    const txt = fromRun ? await this.runs.artifact(fromRun, file) : null;
    if (txt === null) { this.stuck(prId, `${via.from} n'a pas écrit .hub/${file} (la liste des tâches de l'équipe ${step.id})`, via.from); return; }
    let tasks: ParsedTask[];
    try { tasks = parseTeamTasks(txt); } catch (e) { this.stuck(prId, `liste des tâches illisible (.hub/${file}) : ${(e as Error).message}`, via.from); return; }
    const round = (this.teamMeta(prId, step.id)?.round ?? 0) + 1; const now = Date.now();
    const mission = [via.label, step.prompt].filter((x): x is string => !!x).join('\n\n');
    const rendered = mission ? await this.render(prId, mission, human) : '';
    const suffix = round > 1 ? `-r${round}` : '';
    this.db.tx(() => {
      this.db.run('INSERT INTO team_rounds(pipeline_run_id,step_id,round,mission,state,created_at) VALUES(?,?,?,?,?,?)', prId, step.id, round, rendered, 'running', now);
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
    this.log(`${step.id}: ${tasks.length} tâche(s) reçues de ${via.from}, jusqu'à ${step.agents ?? 3} dev(s) en parallèle`);
    this.emit('team:round', { prId, stepId: step.id, round, tasks: this.teamTasks(prId, step.id, round) });
    await this.dispatchTeam(prId, step, round);
  }

  private teamPrompt(pr: PRow, step: Step, t: TeamTask, all: TeamTask[], mission: string, slot: number): string {
    const others = all.filter(x => x.key !== t.key);
    return [mission || null,
      `## Ta tâche (${t.key}, tu es le dev ${slot} d'une équipe de ${Math.min(step.agents ?? 3, all.length)})\n**${t.title}**${t.details ? `\n\n${t.details}` : ''}${t.ref ? `\n\nRéférence externe : ${t.ref}` : ''}`,
      `## Contexte\nDemande d'origine :\n${pr.task.slice(0, 4000)}` + (others.length ? `\n\nLes autres devs travaillent en même temps sur :\n${others.map(x => `- ${x.key} : ${x.title}`).join('\n')}` : ''),
      `Ne fais que ta tâche. Tu es dans ta propre branche (${t.branch}) : commit ton travail, le hub pousse ta branche puis fusionne celles de l'équipe. Termine par un court résumé de ce que tu as changé.`,
    ].filter(Boolean).join('\n\n');
  }

  /** Lance les tâches en attente tant qu'il reste des places, et termine la manche quand tout est fait. */
  private async dispatchTeam(prId: string, step: Step, round: number) {
    const pr = this.row(prId); if (!pr || ['cancelled', 'done'].includes(pr.state)) return;
    const meta = this.teamMeta(prId, step.id, round); if (!meta || meta.state !== 'running') return;
    const p = this.spec(pr); const repo = step.repo ?? p.repo ?? pr.repo; const max = step.agents ?? 3;
    let tasks = this.teamTasks(prId, step.id, round);
    const used = new Set(tasks.filter(t => t.state === 'running').map(t => t.agent));
    const base = this.teamBase(prId, p);
    for (const t of tasks.filter(x => x.state === 'todo')) {
      if (used.size >= max) break;
      let slot = 1; while (used.has(slot)) slot++; used.add(slot);
      const model = step.model === 'auto' ? await this.autoModel(prId, step) : step.model;
      const task: TaskSpec = { kind: 'agent', role: step.role, repo, branch: t.branch, base, prompt: this.teamPrompt(pr, step, t, tasks, meta.mission ?? '', slot),
        allowedTools: step.tools ?? [], detach: false, ...(model ? { model } : {}), ...(step.mcp !== undefined ? { mcp: step.mcp === 'none' ? [] : step.mcp } : {}), ...(step.browser ? { browser: true } : {}) };
      const { nodeId } = this.chooseNode(prId, { ...step, detach: true }, repo);     // une branche par dev: jamais le worktree d'un autre
      const runId = this.runs.launch({ task, nodeId, pipelineRunId: prId, stepId: step.id, onDenied: step.on_denied ?? 'pause' });
      this.setTask(t, { state: 'running', agent: slot, run_id: runId, note: null });
      this.addVisit(prId, step.id, runId);
    }
    tasks = this.teamTasks(prId, step.id, round);
    if (!tasks.every(t => t.state === 'done')) return;
    if (step.merge === false) {
      this.db.run(`UPDATE team_rounds SET state='done' WHERE pipeline_run_id=? AND step_id=? AND round=?`, prId, step.id, round);
      await this.fire(prId, step.id, 'pass', tasks.at(-1)?.run_id ?? null);
      return;
    }
    // fusion: dans le worktree de la branche du workflow s'il existe sur la machine choisie (celui du manager), sinon un neuf
    const { nodeId, wtOf } = this.chooseNode(prId, { ...step, detach: false }, repo);
    const task: TaskSpec = { kind: 'script', script: 'merge', repo, branch: pr.branch, base: 'main', wt_of: wtOf, detach: false, prompt: '', args: tasks.map(t => t.branch) };
    const runId = this.runs.launch({ task, nodeId, pipelineRunId: prId, stepId: step.id, purpose: 'merge', onDenied: 'ignore' });
    this.db.run(`UPDATE team_rounds SET state='merging', merge_run=? WHERE pipeline_run_id=? AND step_id=? AND round=?`, runId, prId, step.id, round);
    if (!wtOf) { const w = JSON.parse(this.row(prId)!.worktrees); w[`${repo}@${nodeId}`] = runId; this.save(prId, { worktrees: w }); }
    this.addVisit(prId, step.id, runId);
    this.log(`${step.id}: les ${tasks.length} tâche(s) sont faites, fusion des branches dans ${pr.branch}`);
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

  /** Relance d'une équipe bloquée: chaque tâche en échec repart dans son worktree (même branche), un push raté est refait,
   *  une fusion en échec est rejouée. Les tâches déjà faites ne bougent pas. */
  private retryTeam(prId: string, step: Step): string {
    const meta = this.teamMeta(prId, step.id); if (!meta) throw new Error(`l'équipe « ${step.id} » n'a pas encore reçu de tâches`);
    const failed = this.teamTasks(prId, step.id, meta.round).filter(t => t.state === 'failed' || t.state === 'cancelled');
    if (!failed.length && meta.state !== 'merging' && meta.state !== 'conflict') throw new Error('rien à relancer dans cette équipe');
    this.db.run('UPDATE pipeline_runs SET stuck_reason=NULL, stuck_step=NULL WHERE id=?', prId);
    if (meta.state !== 'running') this.db.run(`UPDATE team_rounds SET state='running', merge_run=NULL WHERE pipeline_run_id=? AND step_id=? AND round=?`, prId, step.id, meta.round);
    let first = '';
    for (const t of failed) {
      const last = this.latestRun(t.run_id);
      if (last && ['failed', 'lost', 'cancelled'].includes(last.state)) { const nid = this.runs.retry(last.id); first ||= nid; this.setTask(t, { state: 'running', note: null }); }
      else if (last?.state === 'done') { this.setTask(t, { state: 'running', note: null }); void this.enqueue(() => this.onTeamRun(prId, step, last)); }   // push raté: refait
      else this.setTask(t, { state: 'todo', run_id: null, agent: null, note: null });
    }
    void this.enqueue(async () => { await this.dispatchTeam(prId, step, meta.round); this.refresh(prId); });
    return first || `team:${meta.round}`;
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
    const meta = this.teamMeta(prId, step.id); if (!meta) return { round: 0, agents: step.agents ?? 3, state: 'idle', tasks: [], mergeRun: null };
    const tasks = this.teamTasks(prId, step.id, meta.round).map(t => {
      const r = this.latestRun(t.run_id);
      return { key: t.key, title: t.title, details: (t.details ?? '').slice(0, 800), ref: t.ref, state: r?.state === 'waiting_human' ? 'waiting_human' : t.state === 'running' && r?.state === 'pending' ? 'queued' : t.state,
        agent: t.agent, runId: r?.id ?? null, branch: t.branch, node: r?.node_id ?? null, cost: r?.cost_usd ?? null, note: t.note,
        waitingFor: r?.state === 'waiting_human' ? r.waiting_for ?? null : null, question: r?.question ? JSON.parse(r.question) : null, ext: t.ext_id ? { source: t.ext_source, id: t.ext_id, url: t.ext_url, key: this.db.get<{ ext_key: string }>('SELECT ext_key FROM pipeline_ext WHERE pipeline_run_id=? AND source=? AND ext_id=?', prId, t.ext_source, t.ext_id)?.ext_key ?? null } : null };
    });
    const m = meta.merge_run ? this.runs.get(meta.merge_run) : undefined;
    return { round: meta.round, agents: step.agents ?? 3, state: meta.state, tasks, mergeRun: m ? { id: m.id, state: m.state, result: m.result_text } : null };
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

  /** L'application de la branche, démarrée pour la relecture humaine: un run « preview » hors du déroulé du workflow. */
  private launchPreview(prId: string, step: Step, gateId: string) {
    const pr = this.row(prId)!; const p = this.spec(pr); const pv = step.preview!;
    const task: TaskSpec = { kind: 'script', script: pv.script ?? 'preview', repo: pv.repo ?? p.repo ?? pr.repo, branch: pr.branch, base: 'main', detach: true, prompt: '' };
    const runId = this.runs.launch({ task, cap: pv.node_cap, pipelineRunId: prId, stepId: step.id, purpose: 'preview', onDenied: 'ignore' });
    this.db.run('UPDATE gates SET preview_run=? WHERE id=?', runId, gateId);
  }

  /** Workflow bloqué: relance l'étape où il s'est arrêté. Run en échec/perdu/annulé → relancé tel quel; agent terminé sans
   *  ce qu'on attendait (verdict…) → même session reprise avec la raison du blocage (et ta consigne). La suite du workflow repart. */
  retryStep(prId: string, stepId: string, note = ''): string {
    const pr = this.row(prId); if (!pr) throw new Error('lancement inconnu');
    if (!pr.stuck_reason) throw new Error('ce workflow n\'est pas bloqué');
    const tstep = this.spec(pr).steps.find(s => s.id === stepId); if (tstep?.type === 'team') return this.retryTeam(prId, tstep);
    const r = this.lastRunOf(prId, stepId); if (!r) throw new Error(`l'étape « ${stepId} » n'a pas encore tourné`);
    if (['failed', 'lost', 'cancelled'].includes(r.state)) return this.runs.retry(r.id);
    if (r.state !== 'done') throw new Error(`l'étape « ${stepId} » n'est pas terminée`);
    if (((JSON.parse(r.task) as TaskSpec).kind ?? 'agent') !== 'agent' || !r.session_id) throw new Error('seule une étape agent terminée peut être reprise');
    const extra = note.trim() ? `\n\nConsigne de l'utilisateur:\n${note.trim().slice(0, 4000)}` : '';
    return this.runs.resumeRun(r.id, { purpose: null, prompt: `Le workflow s'est arrêté après ton passage: ${pr.stuck_reason}.\nCorrige ce point (par exemple en écrivant le fichier attendu), puis termine.${extra}` });
  }

  /** Ton message à l'agent de l'étape où le workflow est bloqué: au lieu d'une simple discussion (qui ne relance rien), l'étape
   *  reprend avec ta consigne et, quand elle se termine, la suite du workflow repart (verdict relu, flèches, ta relecture…). */
  messageIfStuck(runId: string, text: string): { id: string; mode: 'resume' } | null {
    const r = this.runs.get(runId); if (!r?.pipeline_run_id || !r.step_id) return null;
    const pr = this.row(r.pipeline_run_id); if (!pr || !pr.stuck_reason || pr.stuck_step !== r.step_id || ['done', 'cancelled'].includes(pr.state)) return null;
    const last = this.lastRunOf(pr.id, r.step_id); if (!last || last.state !== 'done' || !last.session_id) return null;
    if (((JSON.parse(last.task) as TaskSpec).kind ?? 'agent') !== 'agent') return null;
    const t = String(text ?? '').trim(); if (!t) return null;
    return { id: this.retryStep(pr.id, r.step_id, t), mode: 'resume' };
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

  /** Relance l'application de test d'une relecture encore ouverte (après un échec, ou pour repartir de zéro). */
  async restartPreview(gateId: string): Promise<string> {
    const g = this.db.get<{ pipeline_run_id: string; step_id: string; state: string; preview_run: string | null }>('SELECT * FROM gates WHERE id=?', gateId);
    if (!g) throw new Error('porte inconnue'); if (g.state !== 'pending') throw new Error('relecture déjà décidée');
    const pr = this.row(g.pipeline_run_id)!; const step = this.spec(pr).steps.find(s => s.id === g.step_id);
    if (!step?.preview) throw new Error('cette relecture n\'a pas d\'application de test (preview)');
    if (g.preview_run) await this.runs.cancel(g.preview_run).catch(() => {});
    this.launchPreview(g.pipeline_run_id, step, gateId);
    return this.db.get<{ preview_run: string }>('SELECT preview_run FROM gates WHERE id=?', gateId)!.preview_run;
  }

  // ---- portes, état, annulation ----
  async decideGate(gateId: string, decision: string, comment = ''): Promise<void> {
    if (decision !== 'ok' && decision !== 'fix') throw new Error('décision: ok ou fix');
    const g = this.db.get<{ id: string; pipeline_run_id: string; step_id: string; state: string }>('SELECT * FROM gates WHERE id=?', gateId);
    if (!g) throw new Error('porte inconnue'); if (g.state !== 'pending') throw new Error('porte déjà décidée');
    this.db.run(`UPDATE gates SET state='decided', decision=?, comment=?, decided_at=? WHERE id=?`, decision, comment.slice(0, 20_000), Date.now(), gateId);
    const pv = this.db.get<{ preview_run: string | null }>('SELECT preview_run FROM gates WHERE id=?', gateId)?.preview_run;
    if (pv) void this.runs.cancel(pv).catch(() => {});      // l'aperçu n'a plus de raison de tourner
    await this.enqueue(async () => {
      this.db.run('UPDATE pipeline_runs SET stuck_reason=NULL, stuck_step=NULL WHERE id=?', g.pipeline_run_id);
      await this.fire(g.pipeline_run_id, g.step_id, decision, null, comment);
      this.refresh(g.pipeline_run_id);
    });
  }

  private stuck(prId: string, reason: string, stepId?: string) {
    this.db.run('UPDATE pipeline_runs SET stuck_reason=?, stuck_step=? WHERE id=? AND stuck_reason IS NULL', reason, stepId ?? null, prId);
    this.refresh(prId);
  }

  refresh(prId: string) {
    const pr = this.row(prId); if (!pr || pr.state === 'cancelled') return;
    const runs = this.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND (purpose IS NULL OR purpose NOT IN (?, ?))', prId, 'chat', 'preview');
    const gatesOpen = this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId)!.c;
    let state: string;
    if (pr.stuck_reason) state = 'stuck';
    else if (runs.some(r => ACTIVE_RUN.includes(r.state) || (TERMINAL.includes(r.state) && !r.handled))) state = 'running';
    else if (gatesOpen || runs.some(r => r.state === 'waiting_human')) state = 'waiting';
    else state = 'done';
    if (state !== pr.state) {
      this.db.run('UPDATE pipeline_runs SET state=?, finished_at=? WHERE id=?', state, state === 'done' ? Date.now() : null, prId);
      this.emit('pipeline:state', { prId, state });
    }
  }

  async cancel(prId: string) {
    const pr = this.row(prId); if (!pr) throw new Error('pipeline inconnu');
    this.db.run(`UPDATE pipeline_runs SET state='cancelled', finished_at=? WHERE id=?`, Date.now(), prId);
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
        approvals: last ? this.runs.pendingApprovals(last.id) : [], cost: last?.cost_usd ?? null, modelUsed: last ? modelOf(last) : null,
        ...(s.type === 'team' ? { team: this.teamView(prId, s) } : {}) };
    });
    return {
      id: pr.id, pipeline: pr.pipeline, task: pr.task, repo: pr.repo, branch: pr.branch, state: pr.state,
      stuckReason: pr.stuck_reason, stuckStep: pr.stuck_step ?? null, skip: JSON.parse(pr.skip ?? '[]'), iterations: JSON.parse(pr.iterations), created_at: pr.created_at,
      spec: { ...p, steps: undefined, edges: p.edges }, steps,
      edgeEvents: this.db.all('SELECT edge_id, ts, from_run, to_run FROM edge_events WHERE pipeline_run_id=? ORDER BY ts', prId),
    };
  }
  list(limit = 50) { return this.db.all<PRow>('SELECT id, pipeline, task, repo, branch, state, stuck_reason, created_at FROM pipeline_runs ORDER BY created_at DESC LIMIT ?', limit); }
  edgePrompt(prId: string, edgeId: string) {
    return this.db.get<{ prompt: string; ts: number; from_run: string; to_run: string }>(
      'SELECT prompt, ts, from_run, to_run FROM edge_events WHERE pipeline_run_id=? AND edge_id=? ORDER BY ts DESC LIMIT 1', prId, edgeId);
  }
}
