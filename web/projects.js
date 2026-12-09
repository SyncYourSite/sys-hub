// Parcours en trois étapes: ① la liste des projets, ② les workflows du projet choisi, ③ le workflow lui-même
// (consoles des agents ou graphe). Un fil d'Ariane permet de remonter à tout moment.
import { S, $, h, fill, api, ago } from './core.js';
import { icon, iconOf, projects } from './flow.js';
import { claudeBanner, loggedOut } from './claude.js';

const ACTIVE = { running: 'en cours', waiting: 'attend ta décision', stuck: 'bloqué' };
const RUN_STATE = { ...ACTIVE, done: 'terminé', cancelled: 'annulé' };
export const projOf = () => (S.pipelineId ? S.pipelineId.split('/')[0] : S.proj || '');

/** Projets = dépôts clonés sur les machines + dossiers de projets de Brains (qui portent les workflows). */
export function allProjects() {
  const m = new Map();
  for (const p of projects()) m.set(p.name, { name: p.name, nodes: p.nodes, pipes: [] });
  for (const p of S.state.pipelines) { if (!m.has(p.project)) m.set(p.project, { name: p.project, nodes: [], pipes: [] }); m.get(p.project).pipes.push(p); }
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
}
const runsOfProject = (name, ids) => S.state.pipelineRuns.filter((r) => r.repo === name || ids.has(r.pipeline));

async function loadDefs(pipes) {
  S.pipeDefs ||= {};
  const stale = pipes.filter((p) => { const d = S.pipeDefs[p.id]; return !d || Date.now() - d.at > 30000; });
  await Promise.all(stale.map(async (p) => { try { const d = await api(`/api/pipelines/${p.id}`); S.pipeDefs[p.id] = { at: Date.now(), def: d }; } catch { S.pipeDefs[p.id] = { at: Date.now(), def: null }; } }));
}
const nameOf = (p) => { const d = S.pipeDefs && S.pipeDefs[p.id] && S.pipeDefs[p.id].def; return (d && d.pipeline && d.pipeline.name) || p.file.replace(/\.ya?ml$/, ''); };
/** Les commentaires en tête du YAML servent de description. */
function descOf(p) {
  const d = S.pipeDefs && S.pipeDefs[p.id] && S.pipeDefs[p.id].def; if (!d) return '';
  const lines = []; for (const l of d.yaml.split('\n')) { if (!l.startsWith('#')) break; lines.push(l.replace(/^#\s?/, '')); }
  return lines.join(' ').trim();
}

function go(level, o = {}) {
  if (level === 'projects') { S.proj = ''; S.pipelineId = ''; }
  if (level === 'workflows') { S.proj = o.proj ?? projOf(); S.pipelineId = ''; }
  if (level === 'workflow') { S.proj = o.proj ?? projOf(); S.pipelineId = o.id; }
  S.runId = null; S.snap = null; S.defn = null; S.selectedEdge = null; S.cvTarget = null; S.cvKey = '';
  S.hooks.refresh();
}
/** Fil d'Ariane: Projets › demo › feature-standard (chaque niveau est cliquable). */
export function crumbs() {
  const proj = projOf(); const p = S.pipelineId && S.state.pipelines.find((x) => x.id === S.pipelineId);
  const items = [h('button', { class: 'crumb', id: 'crumb-projects', onclick: () => go('projects') }, icon('repo', 'xs'), 'Projets')];
  if (proj) items.push(h('span', { class: 'sep', text: '›' }), S.pipelineId ? h('button', { class: 'crumb', id: 'crumb-project', text: proj, onclick: () => go('workflows', { proj }) }) : h('b', { class: 'crumb cur', text: proj }));
  if (p) items.push(h('span', { class: 'sep', text: '›' }), h('b', { class: 'crumb cur', id: 'crumb-workflow' }, icon('gear', 'xs'), nameOf(p)));
  return h('nav', { class: 'crumbs', 'aria-label': 'Où tu es' }, items);
}
function stepper(n) {
  const st = ['Choisis un projet', 'Choisis un workflow', 'Tes agents travaillent'];
  return h('ol', { class: 'stepper' }, st.map((t, i) => h('li', { class: i + 1 === n ? 'on' : i + 1 < n ? 'done' : '' }, h('span', { class: 'num', text: String(i + 1) }), t)));
}
function chips(runs) {
  const c = {}; for (const r of runs) if (ACTIVE[r.state]) c[r.state] = (c[r.state] || 0) + 1;
  const say = { running: () => 'en cours', waiting: (n) => (n > 1 ? 'attendent ta décision' : 'attend ta décision'), stuck: (n) => (n > 1 ? 'bloqués' : 'bloqué') };
  return Object.entries(c).map(([k, n]) => h('span', { class: `rchip ${k}`, text: `${n} ${say[k](n)}` }));
}
function propsBtn() {
  const n = (S.proposals || []).filter((p) => ['ready', 'invalid', 'failed', 'drafting'].includes(p.state)).length;
  return h('button', { id: 'props-btn', text: n ? `Propositions (${n})` : 'Propositions', title: 'Workflows proposés (modèle ou session Claude Code) à relire', onclick: () => S.hooks.openDrawer({ type: 'proposals' }) });
}
function guard(id, sig) { const el = $(`#${id}`); if (el && el.dataset.sig === sig) return true; return false; }

export async function renderProjectsPage() {
  const list = allProjects();
  await loadDefs(list.flatMap((p) => p.pipes));
  if (S.tab !== 'canvas' || S.pipelineId || projOf()) return;
  const sig = JSON.stringify([list, S.state.pipelineRuns.map((r) => r.id + r.state), loggedOut(), Math.floor(Date.now() / 60000)]);
  if (guard('proj-page', sig)) return;
  const cards = list.map((p) => {
    const ids = new Set(p.pipes.map(nameOf)); const runs = runsOfProject(p.name, ids); const last = runs[0];
    return h('button', { class: 'pcard', 'data-project': p.name, onclick: () => { S.repo = p.nodes.length ? p.name : S.repo; go('workflows', { proj: p.name }); } },
      h('div', { class: 'pc-h' }, h('span', { class: 'pc-ic' }, icon('repo')), h('b', { text: p.name }), h('span', { class: 'grow' }), chips(runs)),
      h('div', { class: 'muted sm', text: p.nodes.length ? `Cloné sur ${p.nodes.map((x) => x.node).join(', ')}` : 'Pas encore cloné sur une machine' }),
      h('div', { class: 'pc-f' }, h('span', { text: `${p.pipes.length} workflow${p.pipes.length > 1 ? 's' : ''}` }), h('span', { class: 'muted', text: last ? `dernier lancement il y a ${ago(last.created_at)}` : 'jamais lancé' }), h('span', { class: 'go', text: 'Ouvrir →' })));
  });
  cards.push(h('button', { class: 'pcard add', id: 'proj-add', onclick: () => S.hooks.openDrawer({ type: 'addrepo' }) }, h('div', { class: 'pc-h' }, h('span', { class: 'pc-ic' }, icon('repo')), h('b', { text: 'Ajouter un projet GitHub' })), h('div', { class: 'muted sm', text: 'Chaque machine le clone avec ses propres accès Git.' })));
  fill($('#main'), h('div', { class: 'page', id: 'proj-page', 'data-sig': sig },
    h('div', { class: 'page-head' }, h('h2', { text: 'Projets' }), h('span', { class: 'sub', text: 'Sur quel projet veux-tu travailler ?' })),
    claudeBanner(), stepper(1), h('div', { class: 'pgrid' }, cards)));
}

export async function renderWorkflowsPage() {
  const proj = projOf(); const P = allProjects().find((p) => p.name === proj) || { name: proj, nodes: [], pipes: [] };
  await loadDefs(P.pipes);
  if (S.tab !== 'canvas' || S.pipelineId || projOf() !== proj) return;
  const sig = JSON.stringify([P, S.state.pipelineRuns.map((r) => r.id + r.state), Object.keys(S.pipeDefs || {}).length, (S.proposals || []).map((p) => p.id + p.state), loggedOut(), Math.floor(Date.now() / 60000)]);
  if (guard('wf-page', sig)) return;
  const cards = P.pipes.map((p) => {
    const d = S.pipeDefs[p.id] && S.pipeDefs[p.id].def; const name = nameOf(p);
    const runs = S.state.pipelineRuns.filter((r) => r.pipeline === name);
    const steps = d && d.pipeline ? d.pipeline.steps : [];
    return h('button', { class: 'wcard', 'data-pipeline': p.id, onclick: () => go('workflow', { proj, id: p.id }) },
      h('div', { class: 'pc-h' }, h('span', { class: 'pc-ic' }, icon('gear')), h('div', { class: 'wc-t' }, h('b', { text: name }), h('span', { class: 'muted sm mono', text: p.file })), h('span', { class: 'grow' }), chips(runs)),
      descOf(p) ? h('div', { class: 'wc-d', text: descOf(p) }) : null,
      steps.length ? h('div', { class: 'wc-steps' }, steps.map((s, i) => [i ? h('span', { class: 'arr', text: '→' }) : null, h('span', { class: 'wst', title: `${s.id} (${s.type}${s.role ? ` · ${s.role}` : ''})` }, icon(iconOf(s), 'xs'), s.id)])) : (d && d.errors && d.errors.length ? h('div', { class: 'q-warn', text: `⚠ ${d.errors[0]}` }) : null),
      runs.length ? h('div', { class: 'wc-runs' }, runs.slice(0, 3).map((r) => h('div', { class: 'wc-run' }, h('span', { class: `rst ${r.state}`, text: RUN_STATE[r.state] || r.state }), h('span', { class: 'tx', text: r.task.slice(0, 70) }), h('span', { class: 'muted', text: `il y a ${ago(r.created_at)}` })))) : h('div', { class: 'muted sm', text: 'Jamais lancé.' }),
      h('div', { class: 'pc-f' }, h('span', { class: 'grow' }), h('span', { class: 'go', text: 'Ouvrir →' })));
  });
  cards.push(h('button', { class: 'wcard add', id: 'new-wf', onclick: () => S.hooks.openDrawer({ type: 'newwf' }) }, h('div', { class: 'pc-h' }, h('span', { class: 'pc-ic' }, icon('gear')), h('b', { text: 'Nouveau workflow' })), h('div', { class: 'muted sm', text: 'Un modèle standard, ou proposé par une session Claude Code. Tu relis avant qu\'il soit écrit.' })));
  fill($('#main'), h('div', { class: 'page', id: 'wf-page', 'data-sig': sig },
    h('div', { class: 'page-head' }, crumbs()),
    h('div', { class: 'page-head' }, h('h2', { text: proj }), h('span', { class: 'sub', text: P.nodes.length ? `Cloné sur ${P.nodes.map((x) => x.node).join(', ')} · quel workflow veux-tu lancer ou suivre ?` : 'Ce projet n\'est cloné sur aucune machine : ajoute-le depuis « Projets ».' }), h('span', { class: 'grow' }), h('button', { id: 'edit-wfs', text: 'Modifier les workflows', title: 'Onglet Workflows : étapes, flèches, missions, outils', onclick: () => S.hooks.openWorkflow(P.pipes[0] ? P.pipes[0].id : '') }), propsBtn()),
    claudeBanner(), stepper(2), h('div', { class: 'wgrid' }, cards)));
}
