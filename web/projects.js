// Parcours en trois étapes: ① la liste des projets, ② les workflows du projet choisi, ③ le workflow lui-même
// (consoles des agents ou graphe). Un fil d'Ariane permet de remonter à tout moment.
// Chaque carte a son menu « ⋯ » (Ouvrir, Réglages, Supprimer…); la fenêtre « Supprimer le projet » est en bas de ce fichier.
import { S, $, h, fill, api, ago, toast, showModal } from './core.js';
import { icon, iconOf, projects, projectLinks, linkedTo, isCommon, pipesOf, runsOfPipe } from './flow.js';
import { claudeBanner, loggedOut } from './claude.js';

const ACTIVE = { running: 'en cours', waiting: 'attend ta décision', stuck: 'bloqué' };
const RUN_STATE = { ...ACTIVE, done: 'terminé', cancelled: 'annulé' };
// un workflow commun n'a pas de projet dans son identifiant: c'est celui choisi à l'étape ① (S.proj)
export const projOf = () => (S.pipelineId && !isCommon(S.pipelineId) ? S.pipelineId.split('/')[0] : S.proj || '');

// projets supprimés depuis cet onglet → jusqu'à quand les cacher: un état lu juste avant la fin de la suppression les montrerait encore
const gone = new Map();
/** Projets = dépôts clonés sur les machines + dossiers de projets de Brains (qui portent les workflows). Un dépôt lié à
 *  un autre projet (le front d'un back…) est montré sur la carte de ce projet, pas à part (sauf s'il a ses workflows). */
export function allProjects() {
  const m = new Map(); const now = Date.now(); const links = projectLinks();
  for (const p of projects()) m.set(p.name, { name: p.name, nodes: p.nodes, pipes: [], links: [] });
  for (const p of S.state.pipelines) { if (p.common) continue; if (!m.has(p.project)) m.set(p.project, { name: p.project, nodes: [], pipes: [], links: [] }); m.get(p.project).pipes.push(p); }
  for (const [name, ls] of Object.entries(links)) if (m.has(name)) m.get(name).links = ls;
  return [...m.values()].filter((p) => !(gone.get(p.name) > now) && !(linkedTo(p.name) && !p.pipes.length)).sort((a, b) => a.name.localeCompare(b.name));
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
  await loadDefs([...list.flatMap((p) => p.pipes), ...S.state.pipelines.filter((p) => p.common)]);
  if (S.tab !== 'canvas' || S.pipelineId || projOf()) return;
  const sig = JSON.stringify([list, S.state.pipelineRuns.map((r) => r.id + r.state), loggedOut(), Math.floor(Date.now() / 60000)]);
  if (guard('proj-page', sig)) return;
  const cards = list.map((p) => {
    const ids = new Set(p.pipes.map(nameOf)); const runs = runsOfProject(p.name, ids); const last = runs[0];
    // la carte est un bouton (ouvrir); le bouton « ⋯ » est posé dessus, à côté (un bouton ne peut pas en contenir un autre)
    return h('div', { class: `pcard-w${cardMenu === p.name ? ' menu-open' : ''}`, 'data-project': p.name },
      h('button', { class: 'pcard', 'data-project': p.name, onclick: () => openProject(p.name) },
        h('div', { class: 'pc-h' }, h('span', { class: 'pc-ic' }, icon('repo')), h('b', { text: p.name }), h('span', { class: 'grow' }), chips(runs)),
        h('div', { class: 'muted sm', text: p.nodes.length ? `Cloné sur ${p.nodes.map((x) => x.node).join(', ')}` : 'Pas encore cloné sur une machine' }),
        p.links.length ? h('div', { class: 'pc-links', title: 'Dépôts liés : chaque agent les a aussi, sur la même branche' }, icon('repo', 'xs'), h('span', { class: 'muted sm', text: `+ ${p.links.map((l) => l.name).join(', ')}` })) : null,
        h('div', { class: 'pc-f' }, h('span', { text: ((n) => `${n} workflow${n > 1 ? 's' : ''}`)(pipesOf(p.name).length) }), h('span', { class: 'muted', text: last ? `dernier lancement il y a ${ago(last.created_at)}` : 'jamais lancé' }), h('span', { class: 'go', text: 'Ouvrir →' }))),
      cardActions(p.name));
  });
  cards.push(h('button', { class: 'pcard add', id: 'proj-add', onclick: () => S.hooks.openDrawer({ type: 'addrepo' }) }, h('div', { class: 'pc-h' }, h('span', { class: 'pc-ic' }, icon('repo')), h('b', { text: 'Ajouter un projet GitHub' })), h('div', { class: 'muted sm', text: 'Chaque machine le clone avec ses propres accès Git.' })));
  fill($('#main'), h('div', { class: 'page', id: 'proj-page', 'data-sig': sig },
    h('div', { class: 'page-head' }, h('h2', { text: 'Projets' }), h('span', { class: 'sub', text: 'Sur quel projet veux-tu travailler ?' })),
    claudeBanner(), stepper(1), h('div', { class: 'pgrid' }, cards)));
}

export async function renderWorkflowsPage() {
  const proj = projOf(); const P = allProjects().find((p) => p.name === proj) || { name: proj, nodes: [], pipes: [] };
  const pipes = pipesOf(proj);                                  // les siens, puis les workflows communs à tous les projets
  await loadDefs(pipes);
  if (S.tab !== 'canvas' || S.pipelineId || projOf() !== proj) return;
  const sig = JSON.stringify([P, pipes, S.state.pipelineRuns.map((r) => r.id + r.state), Object.keys(S.pipeDefs || {}).length, (S.proposals || []).map((p) => p.id + p.state), loggedOut(), Math.floor(Date.now() / 60000)]);
  if (guard('wf-page', sig)) return;
  const cards = pipes.map((p) => {
    const d = S.pipeDefs[p.id] && S.pipeDefs[p.id].def; const name = nameOf(p);
    const runs = runsOfPipe(S.state.pipelineRuns, p, name, proj);
    const steps = d && d.pipeline ? d.pipeline.steps : [];
    return h('button', { class: 'wcard', 'data-pipeline': p.id, onclick: () => go('workflow', { proj, id: p.id }) },
      h('div', { class: 'pc-h' }, h('span', { class: 'pc-ic' }, icon('gear')), h('div', { class: 'wc-t' }, h('b', { text: name }), h('span', { class: 'muted sm mono', text: p.file })), p.common ? h('span', { class: 'wc-common', title: 'Workflow commun à tous les projets : il travaille ici sur ce projet', text: 'commun' }) : null, h('span', { class: 'grow' }), chips(runs)),
      descOf(p) ? h('div', { class: 'wc-d', text: descOf(p) }) : null,
      steps.length ? h('div', { class: 'wc-steps' }, steps.map((s, i) => [i ? h('span', { class: 'arr', text: '→' }) : null, h('span', { class: 'wst', title: `${s.id} (${s.type}${s.role ? ` · ${s.role}` : ''})` }, icon(iconOf(s), 'xs'), s.id)])) : (d && d.errors && d.errors.length ? h('div', { class: 'q-warn', text: `⚠ ${d.errors[0]}` }) : null),
      runs.length ? h('div', { class: 'wc-runs' }, runs.slice(0, 3).map((r) => h('div', { class: 'wc-run' }, h('span', { class: `rst ${r.state}`, text: RUN_STATE[r.state] || r.state }), h('span', { class: 'tx', text: r.task.slice(0, 70) }), h('span', { class: 'muted', text: `il y a ${ago(r.created_at)}` })))) : h('div', { class: 'muted sm', text: 'Jamais lancé.' }),
      h('div', { class: 'pc-f' }, h('span', { class: 'grow' }), h('span', { class: 'go', text: 'Ouvrir →' })));
  });
  cards.push(h('button', { class: 'wcard add', id: 'new-wf', onclick: () => S.hooks.openDrawer({ type: 'newwf' }) }, h('div', { class: 'pc-h' }, h('span', { class: 'pc-ic' }, icon('gear')), h('b', { text: 'Nouveau workflow' })), h('div', { class: 'muted sm', text: 'Un modèle standard, ou proposé par une session Claude Code. Tu relis avant qu\'il soit écrit.' })));
  fill($('#main'), h('div', { class: 'page', id: 'wf-page', 'data-sig': sig },
    h('div', { class: 'page-head' }, crumbs()),
    h('div', { class: 'page-head' }, h('h2', { text: proj }), h('span', { class: 'sub', text: P.nodes.length ? `Cloné sur ${P.nodes.map((x) => x.node).join(', ')} · quel workflow veux-tu lancer ou suivre ?` : 'Ce projet n\'est cloné sur aucune machine : ajoute-le depuis « Projets ».' }), h('span', { class: 'grow' }), h('button', { id: 'edit-wfs', text: 'Modifier les workflows', title: 'Onglet Workflows : étapes, flèches, missions, outils', onclick: () => S.hooks.openWorkflow(pipes[0] ? pipes[0].id : '') }), propsBtn()),
    claudeBanner(), stepper(2), h('div', { class: 'wgrid' }, cards)));
}

// ───────────── menu « ⋯ » d'une carte: Ouvrir, Réglages, Supprimer… ─────────────
// Un bouton qui déplie une petite liste (comme le sélecteur de projet): flèches pour choisir, Échap referme et rend le focus.
let cardMenu = '';     // projet dont le menu est ouvert (gardé quand la page se redessine)
function openProject(name) {
  const p = allProjects().find((x) => x.name === name);
  if (p && p.nodes.length) S.repo = name;
  go('workflows', { proj: name });
}
function cardMenuEl(name) {
  const item = (key, ic, text, fn, cls) => h('button', { class: cls || null, 'data-key': key, onclick: fn }, icon(ic, 'xs'), h('span', { class: 'mi-t', text }));
  return h('div', { class: 'menu pc-menu', id: 'pcard-menu', onkeydown: cardMenuKeys },
    item('pm-open', 'right', 'Ouvrir', () => { setCardMenu(''); openProject(name); }),
    // Réglages du projet: il devient le projet actif (la page Projets, elle, reste sur la liste)
    item('pm-settings', 'gear', 'Réglages', () => { setCardMenu(''); S.hooks.switchProject(name); S.proj = ''; S.pipelineId = ''; S.hooks.goTab('settings'); }),
    h('hr'),
    item('pm-delete', 'trash', 'Supprimer…', () => { setCardMenu('', true); openDeleteProject(name); }, 'pdel-danger'));
}
function cardActions(name) {
  const open = cardMenu === name;
  return [h('button', { class: 'ghost pc-more', 'data-key': `pmore:${name}`, title: 'Ouvrir, réglages, supprimer', 'aria-label': `Actions du projet ${name}`,
    'aria-expanded': open ? 'true' : 'false', 'aria-controls': open ? 'pcard-menu' : null, onclick: (e) => { e.stopPropagation(); setCardMenu(cardMenu === name ? '' : name); } }, icon('dots')),
  open ? cardMenuEl(name) : null];
}
function setCardMenu(name, focusBtn = false) {
  const was = cardMenu; cardMenu = name;
  for (const w of document.querySelectorAll('.pcard-w')) {
    const on = !!name && w.dataset.project === name; const b = w.querySelector('.pc-more'); const m = w.querySelector('.pc-menu');
    w.classList.toggle('menu-open', on);
    if (b) { b.setAttribute('aria-expanded', on ? 'true' : 'false'); if (on) b.setAttribute('aria-controls', 'pcard-menu'); else b.removeAttribute('aria-controls'); }
    if (m && !on) m.remove();
    if (on && !m) w.append(cardMenuEl(name));
  }
  if (name) { const f = $('#pcard-menu button'); if (f) f.focus(); }
  else if (focusBtn && was) { const b = [...document.querySelectorAll('.pc-more')].find((x) => x.dataset.key === `pmore:${was}`); if (b) b.focus(); }
}
function cardMenuKeys(e) {
  const list = [...document.querySelectorAll('#pcard-menu button')]; const i = list.indexOf(document.activeElement);
  const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: list.length - 1 }[e.key];
  if (to === undefined || !list.length) return;
  e.preventDefault(); list[(to + list.length) % list.length].focus();
}
const inOpenCard = (t) => !!(t && t.closest && t.closest('.pcard-w.menu-open'));
document.addEventListener('click', (e) => { if (cardMenu && !inOpenCard(e.target)) setCardMenu(''); });
document.addEventListener('focusin', (e) => { if (cardMenu && !inOpenCard(e.target)) setCardMenu(''); });
// Échap: une couche à la fois (le menu, pas le tiroir ouvert derrière: la touche est marquée)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented && cardMenu) { e.preventDefault(); setCardMenu('', true); } });

// ───────────── supprimer un projet ─────────────
// La fenêtre lit d'abord ce qui serait supprimé et perdu (GET /api/projects/<p>/delete-check: tâches, workflows, Brains,
// applications, branches pas poussées et fichiers pas commités sur chaque serveur), bloque tant qu'une session ou un workflow
// du projet travaille (« Tout arrêter »), demande de taper le nom, puis suit les étapes (delete-progress) jusqu'au résultat.
// Le dépôt GitHub n'est jamais touché. Fermer la fenêtre pendant la suppression ne l'arrête pas: un message dit comment elle finit.
const enc = encodeURIComponent;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;
const few = (xs, max = 3) => (xs.length > max ? `${xs.slice(0, max).join(', ')} et ${plural(xs.length - max, 'autre')}` : xs.join(', '));
const wfName = (id) => String(id).split('/').pop().replace(/\.ya?ml$/, '');
const KIND_ICON = { workflow: 'merge', run: 'term', chat: 'comment', preview: 'globe', proposal: 'doc' };
const STEP_ICON = { done: 'check', warn: 'flag', error: 'x' };
const STEP_FR = { todo: 'à faire', running: 'en cours', done: 'fait', warn: 'fait, avec une remarque', error: 'échec' };
const line = (ic, main, sub) => h('li', {}, icon(ic, 'xs'), h('span', { class: 'pdel-li' }, h('span', { text: main }), sub ? h('span', { class: 'pdel-sub', text: sub }) : null));

function whatGoes(p, c) {
  const out = []; const t = c.tasks; const s = c.subtasks;
  if (t || s) out.push(line('task', `${plural(t, 'tâche')}${s ? ` et ${plural(s, 'sous-tâche')}` : ''}`, 'avec leurs discussions et leurs images'));
  if (c.workflows.length) out.push(line('merge', plural(c.workflows.length, 'workflow'), few(c.workflows.map(wfName))));
  if (c.brains.team) out.push(line('gear', 'Réglages de l\'équipe', 'agents, serveurs, outils et MCP du projet'));
  const mem = [c.brains.context && 'contexte', c.brains.notes && 'notes', c.brains.journal && plural(c.brains.journal, 'journal de session', 'journaux de session')].filter(Boolean);
  if (mem.length) out.push(line('brain', 'Mémoire du projet', mem.join(', ')));
  if (c.roles.length) out.push(line('agent', `Retiré ${c.roles.length > 1 ? 'des rôles' : 'du rôle'} ${few(c.roles)}`, 'le projet n\'est plus dans leur liste de dépôts'));
  if (c.apps.length) out.push(line('box', `${plural(c.apps.length, 'application hébergée', 'applications hébergées')} (arrêtée${c.apps.length > 1 ? 's' : ''})`, few(c.apps.map((a) => `${a.name} sur ${a.server}`))));
  const copies = c.nodes.filter((x) => x.hasRepo);
  if (copies.length) {
    const wt = copies.reduce((n, x) => n + Math.max(0, (x.worktrees || 0) - (x.others || 0)), 0);
    out.push(line('server', `${copies.length > 1 ? 'Copies' : 'Copie'} sur ${copies.length > 1 ? 'les serveurs' : 'le serveur'} ${few(copies.map((x) => x.node), 6)}`,
      wt ? `le dossier du dépôt et ${plural(wt, 'espace de travail', 'espaces de travail')} des agents` : `le dossier du dépôt sur ${copies.length > 1 ? 'chaque' : 'le'} serveur`));
  }
  if (!out.length) out.push(line('check', 'Rien d\'autre que son nom dans la liste des projets'));
  return out;
}
function whatStays(p, c) {
  return [line('repo', 'Le dépôt GitHub n\'est pas touché', 'ni ses branches déjà poussées : le hub ne supprime rien sur GitHub'),
    // seulement si la suppression change les Brains: le dossier du projet, ou la liste de dépôts d'un rôle
    c.brains.git && (c.brainsFiles || c.roles.length) ? line('brain', `Les Brains gardent l'historique${c.brains.head ? ` (commit ${c.brains.head})` : ''}`,
      c.brainsFiles ? `projects/${p}/ reste lisible dans l'historique Git` : 'l\'ancienne liste de dépôts des rôles reste lisible dans l\'historique Git') : null,
    // même nom à une majuscule près (macOS ne les distingue pas): ce dossier-là est celui d'un autre projet
    c.brains.alias ? line('brain', `Le dossier ${c.brains.alias} des Brains n'est pas touché`, `c'est celui du projet ${c.brains.alias.split('/').pop()} (même nom, à une majuscule près)`) : null,
    line('pulse', 'L\'historique des sessions et leurs coûts restent dans Activité')];
}
/** Ce qui serait perdu pour de bon, ou pas fait tout de suite: une phrase par serveur et par problème. */
function warningsOf(p, c) {
  const w = [];
  for (const x of c.nodes) {
    const k = x.unpushed.length;
    if (k) w.push(`${x.node} : ${plural(k, 'branche')} pas ${k > 1 ? 'poussées' : 'poussée'} sur GitHub (${few(x.unpushed.map((u) => `${u.branch} ↑${u.ahead}`))}) ${k > 1 ? 'seront perdues' : 'sera perdue'}`);
    const f = x.dirty.reduce((n, d) => n + d.files, 0);
    if (f) w.push(`${x.node} : ${plural(f, 'fichier')} pas ${f > 1 ? 'commités' : 'commité'} (${few(x.dirty.map((d) => (d.name === p ? 'copie principale' : d.branch || d.name)))}) ${f > 1 ? 'seront perdus' : 'sera perdu'}`);
    if (x.others) w.push(`${x.node} : ${plural(x.others, 'espace de travail', 'espaces de travail')} hors du dossier du hub ${x.others > 1 ? 'restent' : 'reste'} en place, sans son dépôt`);
    // un dossier du même nom qui n'est pas une copie du projet (worktree d'un autre dépôt, lien…): jamais touché
    if (x.kept) w.push(`${x.node} : ${x.kept}`);
    // ce que la copie ferait perdre n'a pas pu être lu: elle n'est supprimée que si rien n'y serait perdu (sinon gardée)
    const copy = x.hasRepo ? 'la copie' : 'sa copie, s\'il en a une,';
    if (!x.online) w.push(`${x.node} : serveur hors ligne, ${copy} sera supprimée à son retour, sauf si du travail qui n'est pas sur GitHub y est trouvé (elle est alors gardée)`);
    else if (x.incomplete) w.push(`${x.node} : vérification incomplète (${x.error || 'erreur'}) : on ne sait pas si des branches pas poussées ou des fichiers pas commités seraient perdus. ${copy[0].toUpperCase()}${copy.slice(1)} ne sera supprimée que si rien n'y serait perdu`);
    else if (x.error) w.push(`${x.node} : copie pas vérifiée (${x.error})`);
  }
  // rôles qui ont d'autres modifications pas encore relues: le retrait du projet attend avec elles (rien publié sans ton clic)
  for (const r of c.rolesHeld || []) w.push(`Rôle ${r} : il a des modifications pas encore publiées (Brains → Modifications). Le projet sera retiré de sa liste de dépôts sur le hub ; ce changement partira avec elles, quand tu les publieras`);
  for (const a of c.apps) {
    if (a.kept) w.push(`${a.name} (${a.server}) : ${plural(a.kept, 'conteneur gardé', 'conteneurs gardés')} à la main, pas ${a.kept > 1 ? 'arrêtés' : 'arrêté'}`);
    if (a.error) w.push(`${a.name} (${a.server}) : ${a.error}`);
  }
  if (c.appsError) w.push(`Applications hébergées : état inconnu (${c.appsError})`);
  const u = c.brains.unpublished;
  if (u) w.push(`Brains : ${plural(u, 'fichier')} du projet jamais ${u > 1 ? 'publiés' : 'publié'} (absent${u > 1 ? 's' : ''} de l'historique) ${u > 1 ? 'seront perdus' : 'sera perdu'}`);
  if (!c.brains.git && c.brainsFiles) w.push('Brains sans Git : le dossier du projet sera supprimé sans historique');
  return w;
}
function drawSteps(ol, steps) {
  fill(ol, steps.map((s) => h('li', { class: `pdel-st s-${s.state}` },
    h('span', { class: 'pdel-sti', 'aria-hidden': 'true' }, s.state === 'running' ? h('span', { class: 'pdel-spin' }) : STEP_ICON[s.state] ? icon(STEP_ICON[s.state], 'xs') : null),
    h('span', { class: 'pdel-stl' }, s.label, h('span', { class: 'sr-only', text: ` : ${STEP_FR[s.state] || s.state}` })),
    s.detail ? h('span', { class: 'pdel-std', text: s.detail }) : null)));
}
/** Supprimé: caché tout de suite ici (les autres onglets suivent par l'événement « project »), un autre projet devient actif
 *  (shell.js, ensureProject), et si la page montrait ses workflows, retour à la liste des projets. */
function afterDelete(p) {
  gone.set(p, Date.now() + 20000);
  if (cardMenu === p) cardMenu = '';
  if (projOf() === p) { S.proj = ''; S.pipelineId = ''; S.runId = null; S.snap = null; S.defn = null; S.cvKey = ''; }
  toast(`Projet ${p} supprimé`);
  S.hooks.render(); S.hooks.refresh();
}

/** La fenêtre « Supprimer le projet <p> ? » (menu « ⋯ » d'une carte, menu du projet, Réglages du projet → Zone dangereuse). */
export function openDeleteProject(p) {
  const st = { closed: false, check: null, typed: '', stopErr: '', busy: false, timer: 0 };
  const a0 = document.activeElement; const fromMain = !!(a0 && a0.closest && a0.closest('#main'));
  const base = `/api/projects/${enc(p)}`;
  const body = h('div', { class: 'pdel-body' });
  const foot = h('div', { class: 'row end pdel-foot' });
  const live = h('div', { class: 'sr-only', 'aria-live': 'polite' });
  const close = showModal(h('div', { class: 'modal-card pdel' },
    h('h3', {}, h('span', { class: 'pdel-ic', 'aria-hidden': 'true' }, icon('trash', 'xs')), h('span', {}, 'Supprimer le projet ', h('b', { class: 'pdel-name', text: p }), ' ?')),
    body, live, foot), () => { st.closed = true; clearTimeout(st.timer); });
  const say = (t) => { live.textContent = t; };
  const closeBtn = (text = 'Annuler') => h('button', { 'data-key': 'pdel-cancel', onclick: () => close() }, text);

  async function load() {
    fill(body, h('div', { class: 'pdel-load' }, h('span', { class: 'pdel-spin', 'aria-hidden': 'true' }), 'Lecture de ce qui serait supprimé : tâches, Brains, copies sur les serveurs…'));
    const c0 = closeBtn(); fill(foot, c0); c0.focus();
    say('Lecture de ce qui serait supprimé');
    let c;
    try { c = await api(`${base}/delete-check`); } catch (e) { if (!st.closed) failed(e.message); return; }
    if (st.closed) return;
    st.check = c;
    if (c.deleting) progress(null); else show();
  }
  function failed(msg) {
    fill(body, h('div', { class: 'pdel-err' }, h('b', { text: 'Lecture impossible : ' }), msg));
    const again = h('button', { 'data-key': 'pdel-retry', onclick: () => load() }, icon('refresh', 'xs'), 'Réessayer');
    fill(foot, closeBtn(), again); again.focus(); say(`Lecture impossible : ${msg}`);
  }
  function show() {
    const c = st.check;
    if (c.removed && !c.exists) {
      const pend = c.removed.pending || [];
      fill(body, h('div', { class: 'pdel-ok' }, icon('check', 'xs'), h('span', {}, h('b', { text: `Le projet ${p} est déjà supprimé.` }), pend.length ? ` Copie encore en attente sur : ${pend.join(', ')} (hors ligne, ou gardée : Activité en donne la raison).` : '')));
      const ok = closeBtn('Fermer'); fill(foot, ok); ok.focus(); say(`Le projet ${p} est déjà supprimé`); return;
    }
    const blocked = c.active.length > 0; const warns = warningsOf(p, c);
    const input = h('input', { id: 'pdel-confirm', class: 'mono', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', 'aria-describedby': warns.length ? 'pdel-warns' : null });
    input.value = st.typed;
    const go = h('button', { class: 'primary danger solid', id: 'pdel-go', disabled: blocked || st.typed !== p, title: blocked ? 'Arrête d\'abord ce qui travaille sur ce projet' : null, onclick: () => remove() }, icon('trash', 'xs'), 'Supprimer définitivement');
    input.addEventListener('input', () => { st.typed = input.value; go.disabled = input.value !== p; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); remove(); } });
    fill(body,
      blocked ? blockBox(c) : null,
      h('p', { class: 'pdel-lead', text: 'Le projet disparaît du hub et des serveurs. Ce qui est supprimé ne revient pas.' }),
      h('section', { class: 'pdel-sec gone' }, h('h4', { text: 'Ce qui sera supprimé' }), h('ul', { class: 'pdel-list' }, whatGoes(p, c))),
      h('section', { class: 'pdel-sec keep' }, h('h4', { text: 'Ce qui ne bouge pas' }), h('ul', { class: 'pdel-list' }, whatStays(p, c))),
      warns.length ? h('div', { class: 'pdel-warn', id: 'pdel-warns' }, h('b', {}, icon('flag', 'xs'), 'À savoir avant de supprimer'), h('ul', {}, warns.map((t) => h('li', { text: t })))) : null,
      blocked ? null : h('div', { class: 'field pdel-field' }, h('label', { for: 'pdel-confirm' }, 'Tape ', h('b', { class: 'mono', text: p }), ' pour confirmer'), input));
    fill(foot, closeBtn(), go);
    if (blocked) { const b = body.querySelector('[data-key="pdel-stop"]'); if (b) b.focus(); say(`Suppression bloquée : ${plural(c.active.length, 'chose travaille', 'choses travaillent')} encore sur ce projet`); }
    else input.focus();
  }
  function blockBox(c) {
    const stop = h('button', { 'data-key': 'pdel-stop', 'aria-describedby': 'pdel-active', onclick: () => stopAll(stop) }, icon('stop', 'xs'), 'Tout arrêter');
    return h('div', { class: 'pdel-block' },
      h('b', {}, 'Arrête d\'abord ce qui travaille sur ce projet :'),
      h('ul', { id: 'pdel-active' }, c.active.map((a) => h('li', {}, icon(KIND_ICON[a.kind] || 'term', 'xs'), h('span', { text: a.label })))),
      st.stopErr ? h('div', { class: 'pdel-err', text: st.stopErr }) : null,
      h('div', { class: 'pdel-brow' }, stop, h('span', { class: 'hint', text: 'Les sessions sont arrêtées et les workflows annulés. Rien n\'est supprimé avant ta confirmation.' })));
  }
  async function stopAll(btn) {
    if (st.busy) return; st.busy = true; st.stopErr = '';
    const list = st.check.active; const errs = [];
    btn.disabled = true; fill(btn, h('span', { class: 'pdel-spin', 'aria-hidden': 'true' }), 'Arrêt en cours…'); say('Arrêt en cours');
    await Promise.all(list.map((a) => api(a.kind === 'workflow' ? `/api/pipeline-runs/${enc(a.id)}/cancel` : `/api/runs/${enc(a.id)}/cancel`, 'POST').catch((e) => { errs.push(`${a.label} : ${e.message}`); })));
    // une session s'arrête en quelques secondes: on attend qu'il ne reste rien (20 s au plus), sans interroger les serveurs
    let left = list; const until = Date.now() + 20000;
    while (!st.closed && Date.now() < until) {
      try { left = (await api(`${base}/delete-check?only=active`)).active; } catch { /* on réessaie */ }
      if (!left.length) break;
      await wait(600);
    }
    st.busy = false;
    if (st.closed) return;
    if (left.length) st.stopErr = errs.length ? errs.join(' ; ') : 'Toujours en cours après 20 secondes : réessaie, ou arrête-les depuis leur page.';
    S.hooks.refresh();
    load();             // tout est relu: ce qui a pu changer sur les serveurs pendant l'arrêt
  }
  function remove() {
    if (st.busy) return; st.busy = true;
    progress(api(base, 'DELETE', { confirm: p }));
  }
  /** Les étapes, lues pendant la suppression; req: la requête de suppression (null: lancée ailleurs, on la suit). */
  function progress(req) {
    const ol = h('ol', { class: 'pdel-steps' });
    fill(body, h('p', { class: 'pdel-lead', text: req ? 'Suppression en cours. Tu peux fermer cette fenêtre : elle continue sur le hub.' : 'Suppression déjà en cours (lancée ailleurs) : en voici les étapes.' }), ol);
    const c0 = closeBtn('Fermer'); fill(foot, c0); c0.focus();
    say(`Suppression du projet ${p} en cours`);
    let done = false; let cur = '';
    const poll = async () => {
      if (done || st.closed) return;
      try {
        const g = await api(`${base}/delete-progress`);
        if (done) return;
        if (g.steps && g.steps.length) { drawSteps(ol, g.steps); const r = g.steps.find((s) => s.state === 'running'); if (r && r.id !== cur) { cur = r.id; say(`${r.label}…`); } }
        if (!req && !g.running) { done = true; finish(null, null, g.steps || []); return; }
      } catch { /* on réessaie */ }
      if (!done && !st.closed) st.timer = setTimeout(poll, 400);
    };
    st.timer = setTimeout(poll, req ? 250 : 0);     // la suppression d'abord (sinon: les étapes d'une suppression d'avant)
    if (req) req.then((res) => { done = true; clearTimeout(st.timer); finish(res, null); }, (e) => { done = true; clearTimeout(st.timer); finish(null, e); });
  }
  function finish(res, err, steps) {
    st.busy = false;
    const list = (res && res.steps) || steps || [];
    const ok = res ? !!res.ok : !err && list.length > 0 && list.every((s) => s.state === 'done' || s.state === 'warn');
    // la cause: l'erreur du hub, sinon l'étape en échec (suppression suivie depuis une autre fenêtre)
    const bad = list.find((s) => s.state === 'error');
    const why = err ? err.message : (res && res.error) || (bad ? `${bad.label} : ${bad.detail || 'échec'}` : 'erreur inconnue');
    if (ok) afterDelete(p);
    if (st.closed) { if (!ok) toast(`Suppression de ${p} arrêtée : ${why}`); return; }
    // refusée avant de commencer: une session vient de démarrer (la liste suit), ou une autre fenêtre supprime déjà
    if (err && err.status === 409 && err.body && err.body.active) { st.check = { ...st.check, active: err.body.active }; show(); return; }
    if (err && err.status === 409) { progress(null); return; }
    const notes = [];
    if (res) {
      for (const x of res.nodes || []) {
        // en attente: hors ligne, vérification incomplète, ou gardée parce que du travail y serait perdu (la raison suit)
        if (x.state === 'pending') notes.push(`${x.node} : ${x.error || 'hors ligne, la copie sera supprimée à son retour'}`);
        else if (x.state === 'error') notes.push(`${x.node} : copie pas supprimée (${x.error || 'erreur'}), nouvel essai au prochain relevé du serveur`);
        if (x.kept) notes.push(`${x.node} : ${x.kept}`);
      }
      if (res.brains && res.brains.error) notes.push(`Brains : ${res.brains.error}`);
      for (const r of (res.brains && res.brains.held) || []) notes.push(`Rôle ${r} : retiré de sa liste de dépôts sur le hub. Pas encore publié : ce changement partira avec ses autres modifications en attente, quand tu les publieras (Brains → Modifications)`);
      for (const k of (res.apps && res.apps.kept) || []) notes.push(`Gardé à la main, pas arrêté : ${k}`);
      for (const e of (res.apps && res.apps.errors) || []) notes.push(`Applications : ${e}`);
    }
    const b = res && res.brains && res.brains.commit ? ` Brains : commit ${res.brains.commit}${res.brains.pushed ? ', publié' : ', pas encore publié'}.` : '';
    const ol = h('ol', { class: 'pdel-steps' }); drawSteps(ol, list);
    fill(body,
      ok ? h('div', { class: 'pdel-ok' }, icon('check', 'xs'), h('span', {}, h('b', { text: `Projet ${p} supprimé.` }), b))
        : h('div', { class: 'pdel-err' }, h('b', { text: 'Suppression arrêtée : ' }), why,
          h('div', { class: 'hint', text: 'Ce qui est fait reste fait. Corrige la cause, puis relis : la fenêtre dira ce qui reste.' })),
      list.length ? ol : null,
      notes.length ? h('div', { class: 'pdel-warn' }, h('ul', {}, notes.map((t) => h('li', { text: t })))) : null,
      ok ? h('div', { class: 'hint', text: 'Le dépôt GitHub n\'a pas été touché : tu peux ajouter ce projet de nouveau quand tu veux.' }) : null);
    const end = h('button', { class: 'primary', 'data-key': 'pdel-done', onclick: () => { close(); if (ok && fromMain) { const t = $('#main h2'); if (t) { t.setAttribute('tabindex', '-1'); t.focus({ preventScroll: true }); } } } }, 'Fermer');
    fill(foot, ok ? null : h('button', { 'data-key': 'pdel-retry', onclick: () => { st.typed = ''; load(); } }, icon('refresh', 'xs'), 'Relire'), end);
    end.focus();
    say(ok ? `Projet ${p} supprimé` : 'Suppression arrêtée');
  }
  load();
}
