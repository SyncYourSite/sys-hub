import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, basename } from 'node:path';
import { parse as parseYaml, parseDocument } from 'yaml';
import type { Db } from './db.ts';
import type { NodeConf, RunRow } from './types.ts';
import { redact } from './redactor.ts';
import { PIPE_RE as PIPE_ID, COMMON, aliasError, brainsAlias } from './projectconf.ts';

export function loadNodes(brainsDir: string): NodeConf[] {
  const f = join(brainsDir, 'infra', 'nodes.yml');
  if (!existsSync(f)) return [];
  const y = parseYaml(readFileSync(f, 'utf8')) as any;
  const out: NodeConf[] = [];
  for (const n of y?.nodes ?? []) {
    if (!n?.id || !/^[a-z0-9][a-z0-9_-]*$/.test(String(n.id))) throw new Error(`infra/nodes.yml: id invalide (${n?.id})`);
    out.push({
      id: String(n.id), host: n.host, ssh_port: n.ssh_port, user: n.user, key: n.key, admin_user: n.admin_user,
      caps: Array.isArray(n.caps) ? n.caps.map(String) : [], max_parallel: Number(n.max_parallel ?? 2), local: n.local,
      ...(n.publish_previews === true ? { publish_previews: true } : {}),
    });
  }
  return out;
}

export function listRoles(brainsDir: string): Set<string> {
  const d = join(brainsDir, 'global', 'claude', 'roles');
  if (!existsSync(d)) return new Set();
  return new Set(readdirSync(d).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)));
}

/** Un workflow des Brains. project: son projet, vide pour un workflow commun (common), que tous les projets voient et qui
 *  travaille sur le projet choisi au lancement. name: son nom (« name: » du fichier, sinon le nom du fichier): les
 *  lancements sont rangés par nom. */
export interface PipeEntry { id: string; project: string; file: string; name: string; common?: true }

/** Dossier des workflows d'un projet, ou global/pipelines pour les workflows communs (scope COMMON). */
export function pipelineDir(brainsDir: string, scope: string): string {
  return scope === COMMON ? join(brainsDir, 'global', 'pipelines') : join(brainsDir, 'projects', scope, 'pipelines');
}
// le nom de chaque fichier, relu seulement quand il change (la liste part avec chaque état de l'interface)
const nameCache = new Map<string, { key: string; name: string }>();
function nameOfFile(path: string, file: string): string {
  const base = file.replace(/\.ya?ml$/, ''); let key = '';
  try { const st = statSync(path); key = `${st.mtimeMs}:${st.size}`; } catch { return base; }
  const c = nameCache.get(path); if (c && c.key === key) return c.name;
  let name = base;
  try { const y = parseYaml(readFileSync(path, 'utf8')) as { name?: unknown } | null; if (typeof y?.name === 'string' && y.name.trim()) name = y.name.trim(); } catch { /* YAML cassé: le nom du fichier */ }
  nameCache.set(path, { key, name }); return name;
}
const yamlFiles = (d: string) => { try { return readdirSync(d).filter(f => /^[a-z0-9][a-z0-9._-]*\.ya?ml$/.test(f)).sort(); } catch { return []; } };

/** Tous les workflows: ceux des projets, puis les communs (global/pipelines). */
export function listPipelines(brainsDir: string): PipeEntry[] {
  const root = join(brainsDir, 'projects'); const out: PipeEntry[] = [];
  if (existsSync(root)) {
    for (const project of readdirSync(root)) {
      const d = join(root, project, 'pipelines');
      if (!existsSync(d)) continue;
      for (const file of readdirSync(d)) if (/\.ya?ml$/.test(file)) out.push({ id: `${project}/${file}`, project, file, name: nameOfFile(join(d, file), file) });
    }
  }
  const g = pipelineDir(brainsDir, COMMON);
  for (const file of yamlFiles(g)) out.push({ id: `${COMMON}/${file}`, project: '', file, name: nameOfFile(join(g, file), file), common: true });
  return out;
}
/** Les workflows qu'un projet peut lancer: les siens, puis les communs. Un commun qui porte le nom d'un workflow du projet
 *  ne compte pas pour ce projet: le sien gagne (les lancements y sont rangés par nom). */
export function pipelinesFor(brainsDir: string, project: string, all = listPipelines(brainsDir)): PipeEntry[] {
  const own = all.filter(x => !x.common && x.project === project); const taken = new Set(own.map(x => x.name));
  return [...own, ...all.filter(x => x.common && !taken.has(x.name))];
}
/** L'identifiant du workflow d'un lancement (son nom) dans un projet: le sien d'abord, sinon un commun. */
export function pipelineIdFor(brainsDir: string, project: string, name: string): string | null {
  const l = pipelinesFor(brainsDir, project);
  return (l.find(x => x.name === name) ?? l.find(x => x.file.replace(/\.ya?ml$/, '') === name))?.id ?? null;
}

function pipePath(brainsDir: string, id: string): { path: string; project: string } {
  if (!PIPE_ID.test(id)) throw new Error('identifiant de pipeline invalide');
  const [scope, file] = id.split('/') as [string, string];
  return { path: join(pipelineDir(brainsDir, scope), file), project: scope === COMMON ? '' : scope };
}
// projects/Demo qui serait le dossier d'un autre projet (disque qui ignore la casse, brainsAlias): ses workflows ne sont
// pas ceux de Demo (ni lus, ni écrasés)
export function readPipeline(brainsDir: string, id: string): string {
  const p = pipePath(brainsDir, id);
  if (!existsSync(p.path) || (p.project && brainsAlias(brainsDir, p.project))) throw new Error('pipeline introuvable');
  return readFileSync(p.path, 'utf8');
}
export function writePipeline(brainsDir: string, id: string, text: string): void {
  const p = pipePath(brainsDir, id);
  const other = p.project ? brainsAlias(brainsDir, p.project) : null; if (other) throw new Error(aliasError(p.project, other));
  mkdirSync(join(p.path, '..'), { recursive: true }); writeFileSync(p.path, text);
}

/** Le hub est le seul à écrire le journal dans Brains. */
export function writeJournal(brainsDir: string, run: RunRow): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(run.repo)) return null;
  if (brainsAlias(brainsDir, run.repo)) return null;                     // le dossier d'un autre projet: pas de journal ici
  const dir = join(brainsDir, 'projects', run.repo, 'journal');
  mkdirSync(dir, { recursive: true });
  const day = new Date(run.created_at).toISOString().slice(0, 10);
  const file = join(dir, `${day}-${run.id}.md`);
  const dens = run.denials ? (JSON.parse(run.denials) as { rule: string }[]).map(d => `- ${d.rule}`).join('\n') : '';
  writeFileSync(file, redact([
    `# Run ${run.id}`, '',
    `- étape: ${run.step_id ?? '(hors pipeline)'} · rôle: ${run.role ?? '-'} · nœud: ${run.node_id ?? '-'}`,
    `- branche: ${run.branch} · état: ${run.state} · coût: ${run.cost_usd ?? '?'} $`,
    run.note ? `- note: ${run.note}` : '', '',
    '## Résultat', run.result_text ?? '(aucun résumé)', '',
    dens ? `## Autorisations refusées\n${dens}\n` : '',
  ].filter(x => x !== undefined).join('\n')));
  return file;
}

function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir)) {
    if (e === '.git' || e === 'node_modules') continue;
    const p = join(dir, e); const s = statSync(p);
    if (s.isDirectory()) yield* walk(p); else if (e.endsWith('.md')) yield p;
  }
}

export function indexBrains(db: Db, brainsDir: string): number {
  if (!existsSync(brainsDir)) return 0;
  let n = 0;
  db.tx(() => {
    try { db.run('DELETE FROM brains_fts'); } catch { /* FTS5 absent */ }
    db.run('DELETE FROM brains_links');
    for (const f of walk(brainsDir)) {
      const rel = relative(brainsDir, f); const body = readFileSync(f, 'utf8');
      const title = body.match(/^#\s+(.+)$/m)?.[1] ?? basename(f, '.md');
      try { db.run('INSERT INTO brains_fts(path,title,body) VALUES(?,?,?)', rel, title, body); } catch { /* FTS5 absent */ }
      for (const m of body.matchAll(/\[\[([^\]]+)\]\]/g)) db.run('INSERT INTO brains_links(src,dst) VALUES(?,?)', rel, m[1]!.trim());
      n++;
    }
  });
  return n;
}

export function searchBrains(db: Db, q: string, limit = 20) {
  const terms = q.split(/\s+/).filter(Boolean).slice(0, 8).map(t => `"${t.replace(/"/g, '')}"`).join(' ');
  if (!terms) return [];
  try {
    return db.all<{ path: string; title: string; snippet: string }>(
      `SELECT path, title, snippet(brains_fts, 2, '[', ']', '…', 12) AS snippet FROM brains_fts WHERE brains_fts MATCH ? ORDER BY rank LIMIT ?`, terms, limit);
  } catch { return []; }
}

/** Ajoute une machine à infra/nodes.yml en gardant les commentaires. Refuse un id déjà pris. */
/** Change des champs d'une machine dans infra/nodes.yml (commentaires et ordre gardés). null = retirer le champ. */
export function updateNodeInYaml(brainsDir: string, id: string, fields: Record<string, unknown>): void {
  const f = join(brainsDir, 'infra', 'nodes.yml');
  const doc = parseDocument(readFileSync(f, 'utf8'));
  const ids = (parseYaml(String(doc)) as any)?.nodes?.map((n: any) => String(n?.id)) ?? [];
  const i = ids.indexOf(id); if (i < 0) throw new Error(`machine "${id}" absente de infra/nodes.yml`);
  for (const [k, v] of Object.entries(fields)) {
    if (v === null || v === undefined) doc.deleteIn(['nodes', i, k]); else doc.setIn(['nodes', i, k], doc.createNode(v));
  }
  writeFileSync(`${f}.tmp`, String(doc)); renameSync(`${f}.tmp`, f);
}
/** Retire une machine de infra/nodes.yml (les autres et les commentaires restent). */
export function removeNodeFromYaml(brainsDir: string, id: string): void {
  const f = join(brainsDir, 'infra', 'nodes.yml');
  const doc = parseDocument(readFileSync(f, 'utf8'));
  const ids = (parseYaml(String(doc)) as any)?.nodes?.map((n: any) => String(n?.id)) ?? [];
  const i = ids.indexOf(id); if (i < 0) throw new Error(`machine "${id}" absente de infra/nodes.yml`);
  doc.deleteIn(['nodes', i]);
  writeFileSync(`${f}.tmp`, String(doc)); renameSync(`${f}.tmp`, f);
}
export function addNodeToYaml(brainsDir: string, node: Record<string, unknown> & { id: string }): void {
  const f = join(brainsDir, 'infra', 'nodes.yml');
  mkdirSync(join(brainsDir, 'infra'), { recursive: true });
  const doc = parseDocument(existsSync(f) ? readFileSync(f, 'utf8') : 'nodes: []\n');
  const list = doc.get('nodes');
  const ids = (parseYaml(String(doc)) as any)?.nodes?.map((n: any) => String(n?.id)) ?? [];
  if (ids.includes(node.id)) throw new Error(`la machine "${node.id}" existe déjà`);
  if (list && typeof (list as any).add === 'function') doc.addIn(['nodes'], doc.createNode(node));
  else doc.set('nodes', doc.createNode([node]));
  writeFileSync(`${f}.tmp`, String(doc)); renameSync(`${f}.tmp`, f);
}
