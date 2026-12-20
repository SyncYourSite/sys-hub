// Écriture d'un workflow édité dans l'onglet « Workflows »: l'objet (étapes, flèches) devient un YAML lisible, avec la
// description en commentaire d'en-tête (c'est elle que l'interface affiche). Les champs inconnus de l'éditeur sont gardés.
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Document, Scalar, isMap, isScalar, isSeq, parse as parseYaml, type YAMLMap, type YAMLSeq } from 'yaml';
import { pipelineDir } from './brains.ts';
import { COMMON } from './projectconf.ts';

const TOP = ['name', 'repo', 'steps', 'edges'];
const STEP_ORDER = ['id', 'type', 'role', 'node_cap', 'model', 'plan', 'script', 'command', 'repo', 'push', 'detach', 'branch_from', 'verdict', 'join', 'on_denied', 'resume_on_loop', 'mcp', 'tools', 'preview', 'prompt', 'ui', 'ui_live'];
const EDGE_ORDER = ['id', 'from', 'to', 'when', 'max', 'then', 'label', 'handoff'];
const FLOW = new Set(['ui', 'ui_live', 'tools', 'preview', 'handoff', 'mcp']);

const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);
function ordered(o: Record<string, unknown>, order: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [...order, ...Object.keys(o).filter(k => !order.includes(k))]) if (k in o && !empty(o[k])) out[k] = o[k];
  return out;
}

/** Le texte d'en-tête du fichier (lignes « # … » avant la première clé). */
export function headerOf(yaml: string): string {
  const out: string[] = []; for (const l of yaml.split('\n')) { if (!l.startsWith('#')) break; out.push(l.replace(/^#\s?/, '')); }
  return out.join('\n').trim();
}

export interface PipelineDraft { name: string; repo?: string; steps: Record<string, unknown>[]; edges?: Record<string, unknown>[] }

export function pipelineToYaml(p: PipelineDraft, description = ''): string {
  const doc = new Document();
  const steps = p.steps.map(s => ordered({ ...s, type: s.type === 'agent' ? undefined : s.type }, STEP_ORDER));
  const edges = (p.edges ?? []).map(e => ordered(e, EDGE_ORDER));
  doc.contents = doc.createNode(ordered({ name: p.name, repo: p.repo, steps, edges }, TOP)) as YAMLMap;
  const style = (m: YAMLMap) => {
    let simple = m.items.length <= 6;
    for (const it of m.items) {
      const k = String(isScalar(it.key) ? it.key.value : it.key); const v = it.value;
      if (FLOW.has(k) && (isMap(v) || isSeq(v))) (v as YAMLMap | YAMLSeq).flow = true;
      if (isScalar(v) && typeof v.value === 'string') {
        if (v.value.includes('\n')) { v.type = Scalar.BLOCK_LITERAL; simple = false; } else if (v.value.length > 70) simple = false;
      }
      if (k === 'tools' || k === 'prompt' || k === 'role') simple = false;
    }
    if (simple) m.flow = true;
  };
  for (const k of ['steps', 'edges']) { const seq = doc.get(k, true); if (isSeq(seq)) for (const it of seq.items) if (isMap(it)) style(it); }
  const d = description.trim();
  if (d) doc.commentBefore = d.split('\n').map(l => ` ${l.trimEnd()}`).join('\n');
  return doc.toString({ lineWidth: 0 });
}

/** Le fichier d'un dossier de workflows qui porte déjà ce nom (sauf exceptFile), ou null. */
function sameName(dir: string, name: string, exceptFile?: string): string | null {
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir)) {
    if (!/\.ya?ml$/.test(f) || f === exceptFile) continue;
    try { if ((parseYaml(readFileSync(join(dir, f), 'utf8')) as { name?: string })?.name === name) return f; } catch { /* fichier illisible: ignoré */ }
  }
  return null;
}
/** Un autre workflow porte-t-il déjà ce nom là où un projet le verrait ? Les lancements sont rangés par nom: un workflow
 *  d'un projet ne prend pas le nom d'un workflow commun, ni un commun celui du workflow d'un projet. scope: le projet, ou
 *  COMMON. Rend « le workflow x.yml du projet » (qui le porte déjà), ou null. */
export function nameTaken(brainsDir: string, scope: string, name: string, exceptFile?: string): string | null {
  const own = sameName(pipelineDir(brainsDir, scope), name, exceptFile);
  if (own) return scope === COMMON ? `le workflow commun ${own}` : `le workflow ${own} du projet`;
  if (scope !== COMMON) { const c = sameName(pipelineDir(brainsDir, COMMON), name); return c ? `le workflow commun ${c}` : null; }
  let projects: string[] = []; try { projects = readdirSync(join(brainsDir, 'projects')).sort(); } catch { /* pas de projet */ }
  for (const p of projects) { const f = sameName(pipelineDir(brainsDir, p), name); if (f) return `le workflow ${f} du projet ${p}`; }
  return null;
}

/** Supprime le fichier d'un workflow (scope: son projet, ou COMMON). */
export function deletePipelineFile(brainsDir: string, scope: string, file: string): void {
  const p = join(pipelineDir(brainsDir, scope), file);
  if (!existsSync(p)) throw new Error('workflow introuvable');
  unlinkSync(p);
}
