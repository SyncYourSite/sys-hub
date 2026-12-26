import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml, stringify as yamlStringify } from 'yaml';
import type { Db } from './db.ts';
import type { RunManager } from './runs.ts';
import type { NodeConf, RunRow } from './types.ts';
import { parsePipelineText, type ValidationCtx } from './pipeline.ts';
import { indexBrains, writePipeline, readPipeline } from './brains.ts';
import { redact } from './redactor.ts';
import { PROJECT_RE } from './projectconf.ts';

// ─────────────────────────────────────────────────────────────────────────────
// Mise en place automatique d'un workflow.
//  • « claude »: une session Claude Code (rôle `architect`) tourne sur une machine du hub, avec le login de CETTE machine
//    (le hub ne stocke aucun compte). Elle ÉCRIT une proposition dans `.hub/proposal-*` — rien d'autre.
//  • « template »: un workflow standard, instantané, sans IA.
// Dans les deux cas: le hub valide, un humain relit et approuve, SEUL le hub écrit dans les Brains.
// Les « skills d'Internet » restent une liste à lire (quarantaine): rien n'est téléchargé ni installé.
// ─────────────────────────────────────────────────────────────────────────────

export type ProposalState = 'drafting' | 'ready' | 'invalid' | 'failed' | 'approved' | 'rejected';
export interface Proposal {
  id: string; kind: 'claude' | 'template'; state: ProposalState; project: string; repo: string; node_id: string | null; run_id: string | null;
  goal: string; yaml: string; rationale: string; skills: string; errors: string[]; warnings: string[]; note: string; pipeline_id: string | null;
  created_at: number; decided_at: number | null;
}
export interface NewProposal { project: string; repo: string; goal: string; mode?: 'claude' | 'template'; nodeId?: string; research?: boolean }

const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const PIPELINE_SCHEMA_DOC = `Format d'un pipeline (YAML):
name: <nom>            repo: <dépôt par défaut>
steps:                 # chaque étape a un id [a-z0-9_-]
  - { id: task,   type: input }                                  # point d'entrée (la tâche donnée par l'humain)
  - { id: build,  type: agent, role: build, node_cap: build, push: true, tools: ["Edit","Write","Bash(git *)"], mcp: [brains] }
  - { id: test,   type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, tools: ["Read","Bash(npm test)"] }
  - { id: scan,   type: script, script: scan, node_cap: qa, detach: true }
  - { id: review, type: gate }                                   # relecture humaine
  - { id: ship,   type: command, command: ship }
edges:                 # les flèches portent la mission donnée à l'agent suivant
  - { id: e_start, from: task, to: build, label: "Implémente la tâche.", handoff: { task: true } }
  - { id: e_fix, from: test, to: build, when: fail, label: "Les tests échouent: {{from.test.summary}}", max: 3, then: stuck }
  when: always|pass|fail|ok|fix   handoff: { task, branch, summary, files: [...] }   max/then: limite de boucle puis « stuck »
Règles: chaque agent a un rôle qui existe dans Brains; node_cap doit exister sur au moins une machine; limite les tools au strict nécessaire
(jamais Bash sans motif précis); une boucle (flèche qui revient en arrière) a toujours un max; une relecture humaine (gate) avant ship.
Champ optionnel mcp: liste de serveurs MCP (ou "none"); par défaut les serveurs « default » du hub sont déjà attachés.`;

/** Workflow standard sans IA: build → tests → scan → relecture humaine → livraison, adapté aux machines et rôles disponibles. */
export function templatePipeline(o: { project: string; repo: string; nodes: NodeConf[]; roles: Set<string>; scripts: Set<string>; stack?: string }): { yaml: string; rationale: string; error?: string } {
  const caps = new Set(o.nodes.flatMap(n => n.caps)); const php = o.stack === 'laravel' || o.stack === 'php';
  if (!o.roles.has('build')) return { yaml: '', rationale: '', error: 'le rôle « build » n\'existe pas dans Brains (global/claude/roles/build.md)' };
  const buildCap = caps.has('build') ? 'build' : [...caps][0];
  if (!buildCap) return { yaml: '', rationale: '', error: 'aucune machine n\'a de capacité: ajoute une machine d\'abord' };
  const qaCap = caps.has('qa') ? 'qa' : buildCap;
  const withTest = o.roles.has('qa'); const withScan = withTest && o.scripts.has('scan');
  const steps: Record<string, unknown>[] = [{ id: 'task', type: 'input', ui: { x: 30, y: 170 } }];
  const edges: Record<string, unknown>[] = [];
  steps.push({ id: 'build', type: 'agent', role: 'build', node_cap: buildCap, push: true, tools: ['Edit', 'Write', 'Bash(git *)', ...(php ? ['Bash(composer *)', 'Bash(php artisan *)', 'Bash(npm *)'] : [])], ui: { x: 370, y: 170 } });
  edges.push({ id: 'e_start', from: 'task', to: 'build', label: 'Implémente la tâche.', handoff: { task: true } });
  let last = 'build'; let x = 710;
  if (withTest) {
    steps.push({ id: 'test', type: 'agent', role: 'qa', node_cap: qaCap, detach: true, verdict: '.hub/verdict.json', tools: ['Read', ...(php ? ['Bash(composer install*)', 'Bash(php artisan *)'] : ['Bash(npm test)'])], ui: { x, y: withScan ? 60 : 170 } });
    edges.push({ id: 'e_build', from: 'build', to: 'test', label: 'Teste le parcours modifié. Écris .hub/verdict.json.', handoff: { summary: true } });
    edges.push({ id: 'e_fix', from: 'test', to: 'build', when: 'fail', label: 'Les tests échouent: {{from.test.summary}}', max: 3, then: 'stuck' });
    last = 'test'; x += 340;
  }
  if (withScan) {
    steps.push({ id: 'scan', type: 'script', script: 'scan', node_cap: qaCap, detach: true, ui: { x: 710, y: 290 } });
    edges.push({ id: 'e_scan', from: 'test', to: 'scan', when: 'pass', label: 'Cherche des secrets dans le diff.' });
    edges.push({ id: 'e_leak', from: 'scan', to: 'build', when: 'fail', label: 'Le scan a trouvé un problème: {{from.scan.summary}}', max: 2, then: 'stuck' });
    last = 'scan';
  }
  steps.push({ id: 'review', type: 'gate', ui: { x, y: 170 } }); steps.push({ id: 'ship', type: 'command', command: 'ship', ui: { x: x + 340, y: 170 } });
  edges.push(last === 'build' ? { id: 'e_review', from: 'build', to: 'review', label: 'Relecture humaine avant livraison.' } : { id: 'e_review', from: last, to: 'review', when: 'pass', label: 'Relecture humaine avant livraison.' });
  edges.push({ id: 'e_ship', from: 'review', to: 'ship', when: 'ok' });
  edges.push({ id: 'e_rework', from: 'review', to: 'build', when: 'fix', label: 'Correction demandée: {{human.comment}}', max: 2, then: 'stuck' });
  const yaml = `# Workflow standard généré pour ${o.project} (aucune IA): à relire et ajuster.\n` + yamlStringify({ name: `${o.project.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '') || 'projet'}-standard`, repo: o.repo, steps, edges });
  const rationale = `Workflow standard pour **${o.project}** (dépôt \`${o.repo}\`).\n\n- Le code est écrit par un agent « build » sur une machine de capacité \`${buildCap}\`.\n${withTest ? `- Les tests sont lancés par un agent « qa » sur \`${qaCap}\`, sur la branche exacte du build (detach). S'ils échouent, le build reprend (3 essais maximum, puis le pipeline est bloqué et te le signale).\n` : '- Pas de rôle « qa » dans Brains: aucune étape de test (à ajouter).\n'}${withScan ? '- Un script de scan cherche des secrets dans le diff.\n' : ''}- Une relecture humaine est obligatoire avant la livraison; tu peux demander une correction (2 essais maximum).\n- Les outils de chaque agent sont limités au strict nécessaire.`;
  return { yaml, rationale };
}

export function architectPrompt(o: { project: string; repo: string; goal: string; roles: string[]; nodes: NodeConf[]; scripts: string[]; mcp: string[]; research: boolean; previous?: { yaml: string; errors: string[]; note?: string } }): string {
  const caps = o.nodes.map(n => `- ${n.id}: ${n.caps.join(', ')}`).join('\n');
  return `Tu es l'architecte du workflow du projet « ${o.project} » (dépôt ${o.repo}). Conçois le pipeline qui mène une tâche de l'idée à la livraison.

## Objectif donné par l'humain
${o.goal}

## Ce qui existe (ne propose que ça)
Rôles disponibles dans Brains: ${o.roles.join(', ') || '(aucun)'}
Scripts disponibles: ${o.scripts.join(', ') || '(aucun)'}
Machines et capacités:
${caps || '(aucune)'}
Serveurs MCP configurés sur le hub: ${o.mcp.join(', ') || '(aucun)'}

${PIPELINE_SCHEMA_DOC}

## Ce que tu dois faire
1. Lis le dépôt (README, package.json ou composer.json, tests, CI, structure) pour comprendre comment il se construit, se teste et se livre.${o.research ? '\n2. Si une compétence externe (skill, serveur MCP) apporterait vraiment quelque chose, cherche-la sur le web. Tu NE l\'installes PAS et tu ne télécharges rien: tu notes seulement le lien, ce que c\'est, pourquoi, et les risques. L\'humain décide.' : ''}
3. Écris ces fichiers dans \`.hub/\` et nulle part ailleurs:
   - \`.hub/proposal-pipeline.yml\`: le pipeline (YAML valide au format ci-dessus, tools minimaux, boucles bornées, relecture humaine avant ship).
   - \`.hub/proposal-rationale.md\`: en 10 lignes max, pourquoi ces étapes et ces droits, et ce qui reste à décider.${o.research ? '\n   - `.hub/proposal-skills.md` (optionnel): les skills/MCP externes envisagés: lien, rôle, risque.' : ''}
4. Si une décision humaine bloque, écris \`.hub/question.json\` et termine.
Tu ne t'attribues aucun droit: l'humain relit tout. Tu n'écris ni dans Brains ni dans le code du dépôt.${o.previous ? `

## Ta proposition précédente a été refusée par la validation
Erreurs à corriger:
${o.previous.errors.map(e => `- ${e}`).join('\n')}${o.previous.note ? `\nRemarque de l'humain: ${o.previous.note}` : ''}
Version précédente:
\`\`\`yaml
${o.previous.yaml.slice(0, 6000)}
\`\`\`` : ''}`;
}

interface Row { id: string; kind: string; state: ProposalState; project: string; repo: string; node_id: string | null; run_id: string | null; goal: string; payload: string | null; errors: string | null; warnings: string | null; created_at: number; decided_at: number | null }

export class ProposalService extends EventEmitter {
  private d: { db: Db; brains: string; runs: RunManager; nodes: () => NodeConf[]; ctx: () => ValidationCtx; log: (m: string) => void; mcpNames: () => string[]; stackOf?: (repo: string) => string };
  constructor(d: ProposalService['d']) { super(); this.d = d; }

  private view(r: Row): Proposal {
    const p = (() => { try { return JSON.parse(r.payload ?? '{}'); } catch { return {}; } })();
    const arr = (s: string | null) => { try { return JSON.parse(s ?? '[]') as string[]; } catch { return []; } };
    return { id: r.id, kind: r.kind as 'claude' | 'template', state: r.state, project: r.project, repo: r.repo, node_id: r.node_id, run_id: r.run_id, goal: r.goal, yaml: p.yaml ?? '', rationale: p.rationale ?? '', skills: p.skills ?? '', errors: arr(r.errors), warnings: arr(r.warnings), note: p.note ?? '', pipeline_id: p.pipeline_id ?? null, created_at: r.created_at, decided_at: r.decided_at };
  }
  get(id: string): Proposal | null { const r = this.d.db.get<Row>('SELECT * FROM proposals WHERE id=?', id); return r ? this.view(r) : null; }
  list(): Proposal[] { return this.d.db.all<Row>('SELECT * FROM proposals ORDER BY created_at DESC LIMIT 100').map(r => ({ ...this.view(r), yaml: '', rationale: '', skills: '' })); }
  pendingCount() { return this.d.db.get<{ n: number }>(`SELECT COUNT(*) n FROM proposals WHERE state IN ('ready','invalid','failed')`)!.n; }

  private save(id: string, patch: { state?: ProposalState; run_id?: string | null; payload?: Record<string, unknown>; errors?: string[]; warnings?: string[]; decided?: boolean }) {
    const cur = this.get(id)!;
    const payload = { yaml: cur.yaml, rationale: cur.rationale, skills: cur.skills, note: cur.note, pipeline_id: cur.pipeline_id, ...(patch.payload ?? {}) };
    this.d.db.run('UPDATE proposals SET state=?, run_id=?, payload=?, errors=?, warnings=?, decided_at=? WHERE id=?',
      patch.state ?? cur.state, patch.run_id === undefined ? cur.run_id : patch.run_id, JSON.stringify(payload),
      JSON.stringify(patch.errors ?? cur.errors), JSON.stringify(patch.warnings ?? cur.warnings), patch.decided ? Date.now() : cur.decided_at, id);
    this.emit('change', id);
  }

  private validate(yaml: string) { const v = parsePipelineText(yaml, this.d.ctx()); return { ok: !!v.pipeline, errors: v.errors, warnings: v.warnings }; }

  create(i: NewProposal): Proposal {
    if (!PROJECT_RE.test(i.project ?? '')) throw new Error('projet invalide (lettres, chiffres, ., _ ou -, 100 max)');
    if (!REPO.test(i.repo ?? '')) throw new Error('dépôt invalide');
    const goal = String(i.goal ?? '').trim();
    if (goal.length < 5 || goal.length > 4000) throw new Error('objectif: entre 5 et 4000 caractères');
    if (i.nodeId && !this.d.nodes().some(n => n.id === i.nodeId)) throw new Error('machine inconnue');
    const mode = i.mode ?? 'claude'; const id = `p_${randomBytes(5).toString('hex')}`;
    this.d.db.run(`INSERT INTO proposals(id,kind,state,project,repo,node_id,run_id,goal,payload,errors,warnings,created_at) VALUES(?,?,?,?,?,?,NULL,?,?,?,?,?)`,
      id, mode, 'drafting', i.project, i.repo, i.nodeId ?? null, goal, '{}', '[]', '[]', Date.now());
    if (mode === 'template') {
      const t = templatePipeline({ project: i.project, repo: i.repo, nodes: this.d.nodes(), roles: this.d.ctx().roles ?? new Set(), scripts: this.d.ctx().scripts ?? new Set(), stack: this.d.stackOf?.(i.repo) });
      if (t.error) { this.save(id, { state: 'failed', errors: [t.error] }); return this.get(id)!; }
      const v = this.validate(t.yaml);
      this.save(id, { state: v.ok ? 'ready' : 'invalid', payload: { yaml: t.yaml, rationale: t.rationale }, errors: v.errors, warnings: v.warnings });
      return this.get(id)!;
    }
    this.launch(id, { goal, research: i.research !== false });
    return this.get(id)!;
  }

  /** Machine qui fait tourner l'architecte: une machine « architect » si elle existe, sinon « build », sinon n'importe laquelle. */
  private capFor(): string {
    const all = this.d.nodes().flatMap(n => n.caps);
    if (all.includes('architect')) return 'architect';
    if (all.includes('build')) return 'build';
    if (!all[0]) throw new Error('aucune machine: ajoute une machine avant de demander un workflow à Claude');
    return all[0];
  }

  private launch(id: string, o: { goal: string; research: boolean; previous?: { yaml: string; errors: string[]; note?: string } }) {
    const p = this.get(id)!; const ctx = this.d.ctx();
    const prompt = architectPrompt({ project: p.project, repo: p.repo, goal: o.goal, roles: [...(ctx.roles ?? [])], nodes: this.d.nodes(), scripts: [...(ctx.scripts ?? [])], mcp: this.d.mcpNames(), research: o.research, previous: o.previous });
    const tools = ['Read', 'Glob', 'Grep', 'Write', ...(o.research ? ['WebSearch', 'WebFetch'] : [])];
    const runId = this.d.runs.launch({
      nodeId: p.node_id ?? undefined, cap: p.node_id ? undefined : this.capFor(), purpose: 'proposal', onDenied: 'ignore',
      task: { kind: 'agent', role: 'architect', repo: p.repo, branch: `proposal/${id}-${randomBytes(2).toString('hex')}`, prompt, allowedTools: tools },
    });
    this.save(id, { state: 'drafting', run_id: runId, errors: [], warnings: [] });
  }

  /** À appeler quand un run se termine: si c'est (la suite de) la session d'une proposition, lire et valider ce qu'elle a écrit. */
  async onRunFinished(run: RunRow): Promise<void> {
    if (run.purpose !== 'proposal' && !run.parent_run_id) return;
    const chain: RunRow[] = []; let cur: RunRow | undefined = run; let found: Proposal | null = null;
    for (let i = 0; i < 6 && cur && !found; i++) {
      chain.push(cur);
      const r = this.d.db.get<Row>('SELECT * FROM proposals WHERE run_id=?', cur.id); if (r) found = this.view(r);
      cur = cur.parent_run_id ? this.d.runs.get(cur.parent_run_id) : undefined;
    }
    if (!found || found.state !== 'drafting') return;
    if (run.state === 'waiting_human') return;                       // l'architecte pose une question: la proposition attend la réponse (boîte de réception)
    const root = chain[chain.length - 1]!;
    const tidy = () => { void this.d.runs.cleanup(root.id).catch(() => {}); };      // le dossier de travail n'est plus utile (la branche reste, non poussée)
    if (run.state !== 'done') { this.save(found.id, { state: 'failed', run_id: run.id, errors: [`la session de l'architecte s'est terminée en « ${run.state} »${run.note ? `: ${run.note}` : ''}`] }); tidy(); return; }
    const art = async (n: string) => { try { return await this.d.runs.artifact(run.id, n); } catch { return null; } };
    const yaml = await art('proposal-pipeline.yml');
    if (!yaml) { this.save(found.id, { state: 'failed', run_id: run.id, payload: { note: redact(run.result_text ?? '').slice(0, 1500) }, errors: ['l\'architecte n\'a pas écrit .hub/proposal-pipeline.yml'] }); tidy(); return; }
    const rationale = (await art('proposal-rationale.md')) ?? ''; const skills = (await art('proposal-skills.md')) ?? '';
    const v = this.validate(yaml);
    this.save(found.id, { state: v.ok ? 'ready' : 'invalid', run_id: run.id, payload: { yaml: redact(yaml), rationale: redact(rationale), skills: redact(skills), note: '' }, errors: v.errors, warnings: v.warnings });
    tidy();
  }

  /** L'humain corrige le YAML avant d'approuver: il est revalidé. */
  update(id: string, yaml: string): Proposal {
    const p = this.get(id); if (!p) throw new Error('proposition inconnue');
    if (!['ready', 'invalid', 'failed'].includes(p.state)) throw new Error(`proposition ${p.state}: non modifiable`);
    if (yaml.length > 200_000) throw new Error('YAML trop gros');
    const v = this.validate(yaml); this.save(id, { state: v.ok ? 'ready' : 'invalid', payload: { yaml }, errors: v.errors, warnings: v.warnings }); return this.get(id)!;
  }

  /** Redemande à l'architecte, en lui donnant les erreurs de validation (et une remarque éventuelle). */
  retry(id: string, note = ''): Proposal {
    const p = this.get(id); if (!p) throw new Error('proposition inconnue');
    if (p.kind !== 'claude') throw new Error('seules les propositions de Claude se relancent');
    if (!['invalid', 'failed', 'ready'].includes(p.state)) throw new Error(`proposition ${p.state}: rien à relancer`);
    this.launch(id, { goal: p.goal, research: true, previous: { yaml: p.yaml, errors: p.errors, note: note.slice(0, 1000) } });
    return this.get(id)!;
  }

  reject(id: string): Proposal {
    const p = this.get(id); if (!p) throw new Error('proposition inconnue');
    if (p.state === 'approved') throw new Error('déjà approuvée');
    this.save(id, { state: 'rejected', decided: true }); return this.get(id)!;
  }

  /** Écrit le workflow dans les Brains (le hub est le seul à le faire) après revalidation. Rien n'est jamais écrasé sans accord. */
  approve(id: string, o: { file?: string; overwrite?: boolean } = {}): Proposal {
    const p = this.get(id); if (!p) throw new Error('proposition inconnue');
    if (p.state !== 'ready') throw new Error(`proposition ${p.state}: seule une proposition valide (« ready ») s'approuve`);
    const v = this.validate(p.yaml); if (!v.ok) { this.save(id, { state: 'invalid', errors: v.errors, warnings: v.warnings }); throw new Error(`la validation échoue maintenant: ${v.errors[0]}`); }
    const parsed = parseYaml(p.yaml) as { name?: string };
    const slug = String(o.file ?? String(parsed.name ?? 'workflow').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')).replace(/\.ya?ml$/, '') || 'workflow';
    if (!/^[a-z0-9][a-z0-9_-]{0,60}$/.test(slug)) throw new Error('nom de fichier invalide');
    const pipelineId = `${p.project}/${slug}.yml`;
    let exists = false; try { readPipeline(this.d.brains, pipelineId); exists = true; } catch { /* absent */ }
    if (exists && !o.overwrite) throw new Error(`${pipelineId} existe déjà (confirme l'écrasement ou choisis un autre nom)`);
    writePipeline(this.d.brains, pipelineId, p.yaml.endsWith('\n') ? p.yaml : p.yaml + '\n');
    const dir = join(this.d.brains, 'projects', p.project, 'proposals'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${p.id}.md`), `# Workflow ${slug} — pourquoi\n\nObjectif: ${p.goal}\n\n${p.rationale || '(pas de justification fournie)'}\n\n_Approuvé par un humain le ${new Date().toISOString().slice(0, 10)}; proposé par ${p.kind === 'claude' ? 'une session Claude Code (rôle architect)' : 'le modèle standard du hub'}._\n`);
    if (p.skills.trim()) writeFileSync(join(dir, `${p.id}-skills.md`), `# Skills et MCP externes envisagés — QUARANTAINE\n\nRien n'a été téléchargé ni installé. À lire et valider à la main avant tout usage; ajouter un serveur MCP passe ensuite par infra/mcp.yml.\n\n${p.skills}\n`);
    indexBrains(this.d.db, this.d.brains);
    this.save(id, { state: 'approved', payload: { pipeline_id: pipelineId }, decided: true });
    this.d.log(`workflow ${pipelineId} écrit dans les Brains (proposition ${id})`);
    return this.get(id)!;
  }
}
void existsSync;
