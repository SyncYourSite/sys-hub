// Tiroir de droite: boîte « À traiter », lancement, flèche, session, nouveau workflow, propositions, installation d'une machine, journal d'une machine.
import { S, $, h, fill, api, act, toast, ago, fmtCost, stateChip, confirmDialog, copyBlock, copyText, draft, focusKey, refocus, typing, pill, section, subhead, emptyState, thumbs } from './core.js';
import { questionUI, approvalUI, gateUI, interruptUI, retryUI, loadFeed, renderFeed, logLine, gateInfo, askGate, rememberGate,
  WHO, cap, stuckText, specKnown, specOf, lastEventAt, lastEventKnown } from './blocks.js';
import { taskInfo } from './team.js';
import { taskPanel } from './tasks.js';
import { appPanel } from './apps.js';
import { containersPanel } from './containers.js';
import { current, drawEdges } from './canvas.js';
import { renderConsole, agentList, composer } from './console.js';
import { icon, projects, projectLinks, linkedTo, isCommon } from './flow.js';
import { modelName } from './models.js';
import { loginPanel, loggedOut, loginButton } from './claude.js';
import { connectedRepos } from './github.js';
import { planePicker } from './plane.js';
import { openBrowserView } from './docker.js';
import { previewBlock } from './preview.js';
import { observerBlock } from './observer.js';

// à l'ouverture le focus entre dans le tiroir (sur son titre, ou sur le champ que le panneau a choisi); à la fermeture il revient
// sur ce qui l'avait ouvert, retrouvé par sa clé s'il a été redessiné entre-temps. Une ouverture automatique (application de test
// prête) ne prend pas le focus: opts.focus = false.
let opener = null; let openerKey = null;
export function openDrawer(d, { focus = true } = {}) {
  const was = S.drawer; S.drawer = d;
  if (!was) { opener = document.activeElement; openerKey = focusKey(opener); }
  const fresh = !was || was.type !== d.type || was.id !== d.id;
  Promise.resolve(renderDrawer()).then(() => {
    if (!fresh || !focus || S.drawer !== d || $('#drawer').contains(document.activeElement)) return;
    const t = $('#drawer-title'); if (t) t.focus({ preventScroll: true });
  });
}
export function closeDrawer() {
  // tu écris dans un champ hors du tiroir (il s'était ouvert tout seul pendant que tu tapais): le focus y reste
  const was = S.drawer; const stay = typing() && !$('#drawer').contains(document.activeElement);
  document.body.classList.remove('has-drawer'); S.drawer = null; S.selectedEdge = null; renderDrawer(); if (S.cv) drawEdges();
  const o = opener; const k = openerKey; opener = null; openerKey = null;
  if (was && !stay) refocus(o, k);
}
const head = (t, wide) => {
  $('#drawer').classList.toggle('wide', !!wide); $('#drawer').classList.toggle('xwide', wide === 'x'); document.body.classList.toggle('has-drawer', true);
  // fenêtre macOS: le point rouge ferme vraiment; le jaune et le vert sont grisés (cette fenêtre ne se réduit ni ne s'agrandit)
  return h('h2', { id: 'drawer-title', tabindex: '-1' }, h('span', { class: 'lights' }, h('button', { class: 'lt r', id: 'drawer-x', 'aria-label': 'Fermer', title: 'Fermer', onclick: closeDrawer }), h('i', { class: 'lt y off', 'aria-hidden': 'true' }), h('i', { class: 'lt g off', 'aria-hidden': 'true' })), h('span', { class: 'wt', text: t, title: t }));
};

export async function renderDrawer() {
  const el = $('#drawer'); const d = S.drawer;
  if (!d) { el.classList.add('hidden'); fill(el); return; }
  el.classList.remove('hidden');
  try {
    if (d.type === 'inbox') {
      // rien n'a changé dans « À traiter »: pas de reconstruction (ce que tu tapes, le curseur et les blocs dépliés restent)
      const items = S.state.inbox;
      const sig = JSON.stringify([items, S.inboxFilter || 'all', items.map((i) => { const t = itemTask(i); return t ? [t.key, t.title, t.color] : 0; })]);
      // (seulement s'il est toujours affiché: un autre panneau chargé en retard a pu le remplacer)
      if (d.sig === sig && d.root && el.contains(d.root)) return; d.sig = sig;
      const had = el.contains(document.activeElement);
      fill(el, head('À traiter'), inboxBody(items));
      d.root = el.firstElementChild; inboxTick(d);
      // l'élément traité est parti (réponse envoyée, relecture validée): le focus reste dans le tiroir, sur son titre
      if (had && !el.contains(document.activeElement)) { const t = $('#drawer-title'); if (t) t.focus({ preventScroll: true }); }
    } else if (d.type === 'launch') launchPanel(el);
    else if (d.type === 'addrepo') await addRepoPanel(el);
    else if (d.type === 'edge') await edgePanel(el, d);
    else if (d.type === 'run') await runPanel(el, d);
    else if (d.type === 'gate') await gatePanel(el, d);
    else if (d.type === 'newwf') newWorkflowPanel(el);
    else if (d.type === 'proposals') proposalsList(el);
    else if (d.type === 'proposal') await proposalPanel(el, d);
    else if (d.type === 'setup') await setupPanel(el, d);
    else if (d.type === 'audit') await auditPanel(el, d);
    else if (d.type === 'containers') await containersPanel(el, d, head);
    else if (d.type === 'clone') clonePanel(el, d);
    else if (d.type === 'claude') loginPanel(el, d, head);
    else if (d.type === 'task') await taskPanel(el, d, head);
    else if (d.type === 'app') await appPanel(el, d, head);
  } catch (e) { fill(el, head('Erreur'), h('div', { class: 'banner', text: e.message })); }
}

// ---------- boîte « À traiter »: une carte par chose à faire, regroupées par tâche ----------
// Chaque carte dit de quelle tâche il s'agit (pastille de sa couleur), depuis quand elle attend, ce qui s'est passé en une
// phrase, et propose l'action principale. Jamais d'identifiant d'étape en guise d'explication.
const KIND = {
  gate: { f: 'review', label: 'Relecture', icon: 'eye', tone: 'info' },
  proposal: { f: 'review', label: 'Relecture', icon: 'eye', tone: 'info' },
  question: { f: 'ask', label: 'Question', icon: 'comment', tone: 'wait' },
  approval: { f: 'ask', label: 'Autorisation', icon: 'shield', tone: 'wait' },
  stuck: { f: 'stuck', label: 'Bloqué', icon: 'stop', tone: 'bad' },
  run_problem: { f: 'stuck', label: 'Bloqué', icon: 'stop', tone: 'bad' },
};
const kindOf = (i) => KIND[i.type] || KIND.run_problem;
const IBX_F = [['all', 'Tout'], ['review', 'Relectures'], ['ask', 'Questions'], ['stuck', 'Bloqués']];
const runOf = (id) => ((S.state && S.state.runs) || []).find((r) => r.id === id) || null;
const agentOf = (i) => { const r = i.runId ? runOf(i.runId) : null; return WHO[(r && r.role) || ''] || WHO[i.stepId || ''] || 'l\'agent'; };
/** La tâche d'un lancement (clé, titre, couleur: les mêmes que le cockpit), null pour ce qui n'appartient à aucun workflow. */
function taskOfPr(prId, pipeline = '') {
  if (!prId) return null;
  const pr = ((S.state && S.state.pipelineRuns) || []).find((x) => x.id === prId) || null;
  const project = pr ? pr.repo : '';
  const t = { ...taskInfo(project, prId), project, prId };
  if (!t.card && !t.pr) { t.key = pipeline || 'Workflow'; t.title = pipeline ? `Workflow « ${pipeline} »` : 'Workflow'; }
  return t;
}
function itemTask(i) {
  const r = !i.pipelineRunId && i.runId ? runOf(i.runId) : null;
  return taskOfPr(i.pipelineRunId || (r && r.pipelineRunId), i.pipeline);
}
const hasKey = (t) => !!t && (!!t.card || /^[A-Z0-9]{1,5}-\d+$/.test(t.key));
export const taskChip = (t) => h('span', { class: `tg-chip tg${t.color || 0}`, title: `${t.key} — ${t.title}${t.wf ? ` (workflow ${t.wf})` : ''}` }, h('i', { 'aria-hidden': 'true' }), h('span', { text: t.key }));
/** Depuis quand ça attend: horodatage du hub s'il le donne, sinon la relecture (ouverte à…); une question ou une autorisation:
 *  la fin du tour de l'agent (son dernier événement; le début de sa session dirait depuis quand il travaille, pas depuis quand il
 *  t'attend); sinon la fin de sa session. null: pas encore connu (demandé, puis affiché). */
function waitSince(i) {
  const own = i.since || i.waitingSince || i.ts || i.createdAt; if (own) return Number(own);
  if (i.type === 'gate') { const g = gateInfo(i.gateId); return g ? Number(g.createdAt) || null : null; }
  if ((i.type === 'question' || i.type === 'approval') && i.runId) return lastEventKnown(i.runId);
  const r = i.runId ? runOf(i.runId) : null; if (r) return Number(r.finishedAt || r.createdAt) || null;
  if (i.type === 'stuck') { const last = ((S.state && S.state.runs) || []).filter((x) => x.pipelineRunId === i.pipelineRunId).map((x) => Number(x.finishedAt || x.createdAt) || 0); return last.length ? Math.max(...last) : null; }
  return null;
}
function waitEl(i) {
  const ts = waitSince(i);
  const el = h('span', { class: 'ibx-ago', 'data-ts': ts || null, text: ts ? `depuis ${ago(ts)}` : '' });
  const show = (at) => { if (at) { el.dataset.ts = String(at); el.textContent = `depuis ${ago(at)}`; } };
  if (!ts && i.type === 'gate') askGate(i.gateId).then((g) => show(g && Number(g.createdAt)), () => {});
  else if (!ts && (i.type === 'question' || i.type === 'approval') && i.runId) lastEventAt(i.runId).then(show, () => {});
  return el;
}
// « depuis 12 min » avance tout seul tant que la boîte est ouverte (sans la redessiner)
function inboxTick(d) {
  if (d.tick) return;
  d.tick = setInterval(() => {
    if (S.drawer !== d) { clearInterval(d.tick); return; }
    for (const s of document.querySelectorAll('#drawer .ibx-ago[data-ts]')) s.textContent = `depuis ${ago(Number(s.dataset.ts))}`;
  }, 20_000);
}
/** La phrase qui dit ce qui s'est passé et ce que tu as à faire. */
function sayOf(i, t) {
  const on = t && hasKey(t) ? t.key : '';
  if (i.type === 'question') return `${cap(agentOf(i))} te pose une question${on ? ` sur ${on}` : ''} : réponds, il reprend aussitôt.`;
  if (i.type === 'approval') return `${cap(agentOf(i))} attend ton autorisation pour continuer${on ? ` ${on}` : ''} : lis ce qu'il veut lancer, puis autorise-le.`;
  if (i.type === 'gate') return on ? `L'équipe a fini ${on} : vérifie l'application, puis valide ou demande une correction.`
    : `Le workflow${t && t.wf ? ` « ${t.wf} »` : ''} attend ta relecture : vérifie le travail, puis valide ou demande une correction.`;
  // qui s'est arrêté, nommé (« le dev », « la relecture »), jamais par l'identifiant de son étape
  if (i.type === 'stuck') return stuckText(i.reason, i.pipelineRunId).text;
  if (i.type === 'proposal') return i.state === 'ready' ? `Claude a proposé un workflow pour « ${i.project} » : relis-le avant qu'il soit écrit dans Brains.`
    : `La proposition de workflow pour « ${i.project} » n'a pas abouti${i.state === 'invalid' ? ' : elle n\'est pas valide' : ''}. Relis-la pour la corriger ou la rejeter.`;
  const how = i.state === 'lost' ? 'ne répond plus' : i.state === 'cancelled' ? 'a été annulée' : 's\'est arrêtée en erreur';
  return `La session ${agentOf(i).replace(/^le /, 'du ').replace(/^l'/, 'de l\'').replace(/^un /, 'd\'un ')} ${how}${i.note ? ` : ${i.note}` : '.'}`;
}
const openWorkflow = (prId) => { S.tab = 'canvas'; S.runId = prId; S.snap = null; closeDrawer(); S.hooks.refresh(); };
const consoleBtn = (runId) => h('button', { class: 'ghost sm', 'data-key': `run:${runId}`, text: 'Voir la console', onclick: () => openDrawer({ type: 'run', id: runId }) });
/** Ce qu'on peut faire depuis la carte: l'action principale d'abord. */
function actsOf(i) {
  if (i.type === 'question') return [questionUI(i.runId, i.question, `${i.runId}:q`, i.approvals), h('div', { class: 'ibx-more' }, consoleBtn(i.runId))];
  if (i.type === 'approval') return [approvalUI(i.runId, i.approvals, `${i.runId}:a`), h('div', { class: 'ibx-more' }, consoleBtn(i.runId))];
  if (i.type === 'gate') {
    const relire = h('button', { class: 'primary', 'data-key': `open:${i.gateId}`, text: 'Relire', title: 'L\'application de test, le guide laissé par l\'agent, ta décision', onclick: () => openDrawer({ type: 'gate', id: i.gateId }) });
    return gateUI(i.gateId, `${i.gateId}:gate`, { fold: true, lead: relire, prId: i.pipelineRunId });
  }
  if (i.type === 'stuck') return h('div', { class: 'row' }, h('button', { class: 'primary', 'data-key': `open:${i.pipelineRunId}`, text: 'Ouvrir le workflow', onclick: () => openWorkflow(i.pipelineRunId) }));
  if (i.type === 'proposal') return [h('div', { class: 'hint ibx-quote', text: String(i.goal || '').slice(0, 160) }), i.errors && i.errors.length ? h('div', { class: 'hint', text: i.errors.join('. ') }) : null,
    h('div', { class: 'row' }, h('button', { class: 'primary', 'data-key': `open:${i.proposalId}`, text: 'Relire', onclick: () => openDrawer({ type: 'proposal', id: i.proposalId }) }))];
  return [retryUI(i.runId), h('div', { class: 'ibx-more' }, consoleBtn(i.runId))];
}
/** Une carte. grouped: déjà sous l'en-tête de sa tâche (la pastille n'est pas répétée). */
function inboxCard(i, t, grouped) {
  const k = kindOf(i); const kind = i.type === 'run_problem' ? 'problem' : i.type;       // data-kind: inchangé (raccourcis, tests)
  const badge = h('span', { class: `bdg ibx-k ${k.tone}` }, icon(k.icon, 'xs'), k.label);
  const title = t ? t.title : i.type === 'proposal' ? `Nouveau workflow pour ${i.project}` : 'Session hors workflow';
  const where = t ? t.project : i.project || '';
  const top = grouped ? h('header', { class: 'ibx-h' }, badge, h('span', { class: 'ibx-meta' }, waitEl(i)))
    : h('header', { class: 'ibx-h' }, t ? taskChip(t) : null, h('b', { class: 'ibx-t', text: title, title }), badge);
  const say = h('p', { class: 'ibx-say', text: sayOf(i, t) });
  // un arrêt: les étapes du lancement (demandées une fois) nomment exactement qui s'est arrêté; la phrase est mise à jour sur place
  if (i.type === 'stuck' && i.pipelineRunId && !specKnown(i.pipelineRunId)) specOf(i.pipelineRunId).then((st) => { if (st) { const x = sayOf(i, t); if (say.textContent !== x) say.textContent = x; } }, () => {});
  return h('article', { class: `item ibx-card k-${kind}`, 'data-kind': kind },
    top, grouped ? null : h('div', { class: 'ibx-meta' }, where ? h('span', { text: where }) : null, waitEl(i)), say, actsOf(i));
}
/** Compatibilité: la carte seule d'un élément de « À traiter ». */
export function inboxItem(i) { return inboxCard(i, itemTask(i), false); }
function inboxBody(items) {
  const f = IBX_F.some(([id]) => id === S.inboxFilter) ? S.inboxFilter : 'all';
  if (!items.length) return emptyState('Rien à traiter : les agents travaillent.', 'Une question d\'un agent, une relecture ou un workflow bloqué arrive ici, avec ce qu\'il faut faire.');
  const n = (id) => items.filter((i) => id === 'all' || kindOf(i).f === id).length;
  const bar = h('div', { class: 'ibx-bar' },
    h('span', { class: 'ibx-count', text: `${items.length} ${items.length > 1 ? 'choses t\'attendent' : 'chose t\'attend'}` }),
    h('div', { class: 'seg ibx-f', role: 'group', 'aria-label': 'Filtrer' }, IBX_F.map(([id, label]) => h('button', { type: 'button', class: f === id ? 'on' : null, 'aria-pressed': f === id ? 'true' : 'false', 'data-key': `ibx-f:${id}`,
      onclick: () => { S.inboxFilter = id; renderDrawer(); } }, label, h('span', { class: 'ibx-fn', text: String(n(id)) })))));
  const shown = items.filter((i) => f === 'all' || kindOf(i).f === f);
  if (!shown.length) return [bar, emptyState('Rien dans ce filtre.', 'Les autres éléments sont dans « Tout ».')];
  // regroupées par tâche, dans l'ordre où elles sont arrivées
  const groups = new Map();
  shown.forEach((i, k) => { const t = itemTask(i); const g = t ? t.prId : `solo:${k}`; if (!groups.has(g)) groups.set(g, { t, items: [] }); groups.get(g).items.push(i); });
  return [bar, h('div', { class: 'ibx-list' }, [...groups.values()].map(({ t, items: its }) => (its.length > 1 && t
    ? h('section', { class: 'ibx-grp', 'aria-label': `${t.key} — ${t.title}` },
      h('header', { class: 'ibx-gh' }, taskChip(t), h('b', { class: 'ibx-t', text: t.title, title: t.title }), h('span', { class: 'ibx-meta', text: [t.project, `${its.length} à traiter`].filter(Boolean).join(' · ') })),
      its.map((i) => inboxCard(i, t, true)))
    : its.map((i) => inboxCard(i, t, false)))))];
}

// ---------- lancer / flèche / session ----------
function launchPanel(el) {
  const task = draft('launch-task', h('textarea', { id: 'launch-task', rows: 5, placeholder: 'Décris la tâche pour le workflow…' }));
  const projs = projects().filter((p) => !linkedTo(p.name));
  const repo = h('select', { id: 'launch-repo' }, projs.map((p) => h('option', { value: p.name, selected: p.name === S.repo, text: `${p.name} (${p.nodes.map((x) => x.node).join(', ')})` })));
  const out = loggedOut();
  const pp = planePicker();
  fill(el, head(isCommon(S.pipelineId) ? `Lancer ${S.pipelineId.split('/').pop().replace(/\.ya?ml$/, '')} (commun)` : `Lancer ${S.pipelineId}`),
    out.length ? h('div', { class: 'banner login', id: 'launch-login' }, h('div', { text: `Claude n'est pas connecté sur ${out.join(' et ')} : les étapes envoyées là-bas échoueront.` }), h('div', { class: 'row' }, out.map((id) => loginButton(id)))) : null,
    h('div', { class: 'field' }, h('label', { text: 'Projet GitHub' }), projs.length ? repo : h('div', { class: 'hint', text: 'Aucun projet cloné sur les machines.' }), h('button', { class: 'ghost', text: '+ Ajouter un projet GitHub', onclick: () => openDrawer({ type: 'addrepo' }) })),
    h('div', { class: 'field' }, h('label', { text: 'Tâche' }), task),
    pp.el,
    h('button', { class: 'primary', id: 'launch-go', text: 'Lancer', onclick: async () => { const r = await act(() => api('/api/pipeline-runs', 'POST', { pipeline: S.pipelineId, task: task.value, repo: projs.length ? repo.value : undefined, plane: pp.ids() }), 'Workflow lancé.'); if (r) { delete S.drafts['launch-task']; S.runId = r.id; S.snap = null; closeDrawer(); S.hooks.refresh(); } } }));
}
// ajouter un projet GitHub: tes dépôts listés par le compte GitHub du hub (lecture seule) ou d'une machine; chaque
// machine clone ensuite avec SES accès Git (le jeton du hub ne quitte jamais le hub)
async function addRepoPanel(el) {
  const d = S.drawer; let owners = []; try { owners = (await api('/api/setup')).owners || []; } catch { /* sans assistant */ }
  const slug = h('input', { id: 'repo-slug', placeholder: owners[0] ? `${owners[0]}/mon-projet` : 'proprietaire/projet', autocomplete: 'off', spellcheck: 'false' });
  const have = new Set(projects().map((p) => p.name));
  const pick = { q: '', src: null, err: '' };
  // dépôts liés (front d'un back…): chaque agent les aura aussi, sur la même branche; clonés avec le projet
  const linked = [];
  const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
  const addLink = (v) => {
    v = v.trim(); if (!SLUG.test(v) || v.includes('..')) { toast('Dépôt lié : format attendu propriétaire/nom'); return false; }
    const name = v.split('/')[1].toLowerCase();
    if (slug.value.trim().split('/')[1]?.toLowerCase() === name) { toast('C\'est déjà le dépôt du projet.'); return false; }
    if (linked.some((x) => x.split('/')[1].toLowerCase() === name)) { toast(`Un dépôt lié s'appelle déjà ${v.split('/')[1]}.`); return false; }
    if (linked.length >= 5) { toast('5 dépôts liés au plus.'); return false; }
    linked.push(v); drawLinks(); drawList(); return true;
  };
  const dropLink = (v) => { const i = linked.indexOf(v); if (i >= 0) linked.splice(i, 1); drawLinks(); drawList(); };
  const linkIn = h('input', { id: 'repo-link', placeholder: owners[0] ? `${owners[0]}/mon-projet-front` : 'proprietaire/projet-front', autocomplete: 'off', spellcheck: 'false',
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); if (addLink(linkIn.value)) linkIn.value = ''; } } });
  const linksBox = h('div', { class: 'rp-links', id: 'repo-links' });
  const drawLinks = () => fill(linksBox, linked.length ? linked.map((v) => h('span', { class: 'chip rp-link', 'data-link': v }, icon('repo', 'xs'), v,
    h('button', { class: 'ghost xs', type: 'button', title: `Retirer ${v}`, 'aria-label': `Retirer ${v}`, text: '✕', onclick: () => dropLink(v) }))) : h('span', { class: 'muted sm', text: 'Aucun : le projet n\'a qu\'un dépôt.' }));
  // tes dépôts: le compte GitHub du hub d'abord, sinon celui d'une machine connectée
  const load = async (refresh = false) => {
    pick.err = '';
    try {
      const st = await api('/api/github-hub');
      if (st.connected) { pick.src = { who: st.login, from: 'hub', repos: await api(`/api/github-hub/repos${refresh ? '?refresh=1' : ''}`) }; return; }
    } catch (e) { pick.err = e.message; }
    const gh = await connectedRepos().catch(() => null);
    pick.src = gh ? { who: gh.login, from: gh.node, repos: gh.repos } : null;
  };
  await load();
  if (S.drawer !== d) return;                       // un autre panneau a été ouvert pendant le chargement
  const list = h('div', { class: 'rp-list', id: 'repo-picks', role: 'listbox', 'aria-label': 'Tes dépôts GitHub' });
  const search = h('input', { id: 'repo-q', type: 'search', placeholder: 'Chercher un dépôt…', autocomplete: 'off', oninput: () => { pick.q = search.value.trim().toLowerCase(); drawList(); } });
  const choose = (name) => { slug.value = name; dropLink(name); drawList(); go.focus(); };
  const drawList = () => {
    const all = pick.src ? pick.src.repos : [];
    const shown = all.filter((r) => !pick.q || r.nameWithOwner.toLowerCase().includes(pick.q) || (r.description || '').toLowerCase().includes(pick.q)).slice(0, 60);
    fill(list, shown.length ? shown.map((r) => {
      const name = r.nameWithOwner.split('/')[1]; const added = have.has(name); const sel = slug.value === r.nameWithOwner;
      const isLink = linked.includes(r.nameWithOwner);
      // un dépôt du projet choisi: « + Lier » l'ajoute comme dépôt lié (le front du back choisi…)
      const linkBtn = slug.value.trim() && !sel ? h('button', { class: `ghost xs rp-linkbtn${isLink ? ' on' : ''}`, type: 'button', 'data-link-repo': r.nameWithOwner,
        title: isLink ? 'Retirer des dépôts liés' : `Lier à ${slug.value.trim()} : les agents auront les deux dépôts`, text: isLink ? 'Lié ✓' : '+ Lier',
        onclick: () => (isLink ? dropLink(r.nameWithOwner) : addLink(r.nameWithOwner)) }) : null;
      return h('div', { class: 'rpi-w' }, h('button', { class: `rpi${sel ? ' on' : ''}`, type: 'button', role: 'option', 'aria-selected': String(sel), 'data-repo': r.nameWithOwner, onclick: () => choose(r.nameWithOwner) },
        icon('repo', 'xs'),
        h('span', { class: 'rp-main' }, h('span', { class: 'rp-name' }, h('span', { class: 'muted', text: `${r.nameWithOwner.split('/')[0]} / ` }), h('b', { text: name })),
          r.description ? h('span', { class: 'rp-desc muted', text: r.description }) : null),
        h('span', { class: 'rp-tags' }, added ? h('span', { class: 'chip ok', text: 'déjà ajouté' }) : null, r.isPrivate ? h('span', { class: 'chip', text: 'privé' }) : null,
          r.archived ? h('span', { class: 'chip', text: 'archivé' }) : null, r.updatedAt ? h('span', { class: 'muted rp-when', text: ago(r.updatedAt) }) : null)), linkBtn);
    }) : h('div', { class: 'muted rp-empty', text: all.length ? 'Aucun dépôt ne correspond.' : 'Aucun dépôt sur ce compte.' }),
    all.length > shown.length && !pick.q ? h('div', { class: 'muted rp-more', text: `${all.length - shown.length} autres : cherche-les par leur nom.` }) : null);
  };
  // pas de compte: on peut en connecter un ici, sans quitter le panneau
  const tok = h('input', { id: 'repo-gh-token', type: 'password', placeholder: 'github_pat_…', autocomplete: 'off', spellcheck: 'false' });
  const connect = h('button', { class: 'primary', id: 'repo-gh-connect', text: 'Connecter', onclick: async () => {
    const v = tok.value.trim(); if (!v) { toast('Colle d\'abord le jeton.'); return; }
    connect.disabled = true;
    try { const r = await api('/api/github-hub', 'POST', { token: v }); tok.value = ''; toast(`Compte GitHub ${r.login} connecté au hub.`); await load(); if (S.drawer === d) draw(); }
    catch (e) { toast(`GitHub : ${e.message}`); } finally { connect.disabled = false; }
  } });
  const picker = () => pick.src
    ? h('section', { class: 'rp-box' },
      h('div', { class: 'rp-head' }, h('b', { text: 'Tes dépôts' }), h('span', { class: 'muted', text: `${pick.src.who} · ${pick.src.from === 'hub' ? 'compte du hub' : `via ${pick.src.from}`} · ${pick.src.repos.length}` }),
        h('span', { class: 'grow' }), h('button', { class: 'ghost', id: 'repo-refresh', text: 'Actualiser', onclick: async () => { await load(true); if (S.drawer === d) draw(); } })),
      search, list)
    : h('section', { class: 'rp-box rp-connect', id: 'repo-connect' },
      h('b', { text: 'Choisis parmi tes dépôts GitHub' }),
      h('p', { class: 'hint', text: 'Connecte un compte GitHub au hub avec un jeton à lecture seule : il sert seulement à lister tes dépôts ici. Les machines clonent toujours avec leurs propres accès.' }),
      pick.err ? h('div', { class: 'bad', text: pick.err }) : null,
      h('div', { class: 'row' }, tok, connect),
      h('p', { class: 'hint', text: 'Jeton « fine-grained » : GitHub → Settings → Developer settings → Fine-grained tokens, accès aux dépôts voulus, permission Metadata en lecture seule. Tu peux aussi le gérer dans Connexions.' }));
  const out = h('div', { class: 'repo-res' });
  const go = h('button', { class: 'primary', id: 'repo-clone', text: 'Cloner sur toutes les machines', onclick: async () => {
    const v = slug.value.trim(); if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(v)) { toast('Format attendu : propriétaire/projet'); return; }
    const pending = linkIn.value.trim(); if (pending && !addLink(pending)) return; linkIn.value = '';
    const name = v.split('/')[1]; const repos = [v, ...linked.filter((x) => x.split('/')[1].toLowerCase() !== name.toLowerCase())];
    go.disabled = true; fill(out);
    // les dépôts liés d'abord dans les réglages du projet (avec ceux qu'il avait déjà): les agents les recevront
    if (repos.length > 1) {
      const before = (projectLinks()[name] || []).map((l) => l.slug);
      try { await api(`/api/projects/${encodeURIComponent(name)}/links`, 'PUT', { links: [...new Set([...before, ...repos.slice(1)])] }); }
      catch (e) { out.append(h('div', { class: 'bad', text: `Dépôts liés pas enregistrés : ${e.message}` })); go.disabled = false; return; }
    }
    for (const n of S.state.nodes) {
      const row = h('div', { class: 'repo-row' }, h('b', { text: n.id }), h('span', { class: 'muted', text: ' clonage…' })); out.append(row);
      const parts = [];
      for (const r of repos) {
        const label = repos.length > 1 ? `${r.split('/')[1]} ` : '';
        try { const x = await api(`/api/nodes/${n.id}/clone`, 'POST', { name: r.split('/')[1], slug: r }); parts.push(h('span', { class: 'ok', text: ` ${label}${x.state === 'exists' ? 'déjà là' : 'cloné'}` })); }
        catch (e) { parts.push(h('span', { class: 'bad', text: ` ${label}échec : ${e.message}` })); }
        fill(row, h('b', { text: n.id }), parts.flatMap((p, i) => (i ? [h('span', { class: 'muted', text: ' ·' }), p] : [p])));
      }
      api(`/api/nodes/${n.id}/health`, 'POST', {}).catch(() => {});
    }
    go.disabled = false; S.repo = name; setTimeout(() => S.hooks.refresh(), 800);
  } });
  slug.addEventListener('input', () => drawList());
  const draw = () => {
    fill(el, head('Ajouter un projet GitHub'),
      h('p', { class: 'hint', text: `Chaque machine clone le projet avec ses propres accès Git (compte GitHub connecté sur la machine, ou clé de déploiement).${owners.length ? ` Propriétaires autorisés : ${owners.join(', ')}.` : ''}` }),
      picker(), h('div', { class: 'field' }, h('label', { for: 'repo-slug', text: 'Projet (propriétaire/nom)' }), slug),
      h('div', { class: 'field' }, h('label', { for: 'repo-link', text: 'Dépôts liés (optionnel) : ex. le front si le projet est le back' }), linksBox,
        h('div', { class: 'row' }, linkIn, h('button', { class: 'sm', type: 'button', id: 'repo-link-add', onclick: () => { if (addLink(linkIn.value)) linkIn.value = ''; } }, icon('plus', 'xs'), 'Lier')),
        h('div', { class: 'hint', text: 'Chaque agent reçoit le dépôt du projet et ses dépôts liés, sur la même branche de tâche. Le hub pousse et ouvre la pull request dans chacun. Dans la liste, « + Lier » en ajoute un.' })),
      go, out);
    drawLinks(); drawList();
  };
  draw();
  (pick.src ? search : tok).focus();
}
async function edgePanel(el, d) {
  const P = current(); const e = P && P.edges.find((x) => x.id === d.id); if (!e) { fill(el, head('Flèche')); return; }
  const when = h('select', { id: 'edge-when' }, ['always', 'pass', 'fail', 'ok', 'fix'].map((w) => h('option', { value: w, text: w, selected: (e.when || 'always') === w })));
  const label = h('textarea', { id: 'edge-label', rows: 4, value: e.label || '' }); const max = h('input', { id: 'edge-max', type: 'number', min: 1, max: 50, value: e.max ?? '' });
  const save = h('button', { class: 'primary', id: 'edge-save', text: 'Enregistrer', onclick: () => act(() => api(`/api/pipelines/${S.pipelineId}/edge`, 'PATCH', { id: e.id, label: label.value, when: when.value, max: max.value }).then((r) => { S.defn = { ...(S.defn || {}), id: S.pipelineId, pipeline: r.pipeline }; }), 'Flèche enregistrée (prochains lancements).') });
  const box = h('div', { class: 'item' }, h('div', { class: 'field' }, h('label', { text: 'Condition' }), when), h('div', { class: 'field' }, h('label', { text: 'Mission donnée à l\'agent suivant ({{task}}, {{from.<étape>.summary}}, {{human.comment}}, {{base}})' }), label),
    h('div', { class: 'field' }, h('label', { text: 'Boucles max (obligatoire pour une flèche de retour)' }), max), save);
  fill(el, head(`Flèche ${e.from} → ${e.to}`), box);
  if (S.runId) { try { const ev = await api(`/api/pipeline-runs/${S.runId}/edges/${e.id}`); if (S.drawer !== d) return; if (ev) el.append(h('div', { class: 'item' }, h('b', { text: `Dernier envoi (${ago(ev.ts)})` }), h('pre', { class: 'prompt', text: ev.prompt }))); else el.append(h('div', { class: 'hint', text: 'Cette flèche n\'a pas encore été utilisée dans ce lancement.' })); } catch { /* indisponible */ } }
}
// ---------- console complète d'une session: fil façon Claude Code, sous-agents, actions, invite ----------
// Construite une fois; ensuite seules les parties qui changent sont redessinées (l'invite garde le focus et ce que tu tapes).
async function runPanel(el, d) {
  const chainOf = async () => {
    if (d.step && S.snap) { const st = S.snap.steps.find((q) => q.id === d.step); if (st && st.chain && st.chain.length) return st.chain; }
    return api(`/api/runs/${d.id}/chain`);
  };
  let chain = await chainOf(); await Promise.all(chain.map((c) => loadFeed(c.id).catch(() => {})));
  let r = await api(`/api/runs/${chain[chain.length - 1].id}`);
  if (S.drawer !== d) return;                       // un autre panneau a été ouvert pendant le chargement
  const title = h('span'); const meta = h('div', { class: 'cc-meta' });
  const feed = h('div', { class: 'feed cc full', id: 'run-feed' });
  const side = h('aside', { class: 'cc-side' }); const acts = h('div', { class: 'cc-acts' });
  const cmp = composer(`run:${d.step || chain[0].id}`, { onSent: async () => { await S.hooks.refresh(); await update(); } });
  let actSig = '';
  const pickAgent = (id) => { d.focus = d.focus === id ? null : id; draw(); };
  function draw() {
    const tree = renderConsole(feed, chain, { focus: d.focus, onAgent: pickAgent }) || feed.__cc.tree;
    const ags = tree ? tree.agents : [];
    fill(side, h('h3', { text: ags.length ? `Sous-agents (${ags.length})` : 'Sous-agents' }),
      d.focus ? h('button', { class: 'ghost back', text: '← Toute la session', onclick: () => pickAgent(d.focus) }) : null,
      agentList(ags, { onPick: pickAgent, focus: d.focus }),
      h('div', { class: 'hint', text: 'Chaque sous-agent lancé par Claude Code (outil Agent) a son propre fil : clique pour le suivre seul.' }));
  }
  async function update() {
    chain = await chainOf().catch(() => chain);
    await Promise.all(chain.map((c) => loadFeed(c.id).catch(() => {})));
    r = await api(`/api/runs/${chain[chain.length - 1].id}`).catch(() => r);
    title.textContent = `${d.step || r.role || r.id}${r.nodeId ? ` · ${r.nodeId}` : ''}`;
    const wt = el.querySelector('h2 .wt'); if (wt) { wt.textContent = `Console · ${title.textContent}`; wt.title = wt.textContent; }
    // sous le titre: la tâche (pastille de sa couleur), l'état, le projet et la branche, les tours et le coût; le navigateur à droite
    const t = taskOfPr(r.pipelineRunId);
    fill(meta, t ? taskChip(t) : null, t && hasKey(t) ? h('span', { class: 'dw-sub-t', text: t.title, title: t.title }) : null, pill(r.state),
      h('span', { class: 'muted', text: [`${r.repo}@${r.branch}`, chain.length > 1 ? `${chain.length} tours` : '', fmtCost(r.cost)].filter(Boolean).join(' · ') }), r.model ? h('span', { class: 'muted', title: `Modèle de cette session : ${r.model}`, text: modelName(r.model) }) : null, r.note ? h('span', { class: 'hint', text: r.note }) : null,
      r.browser && r.state !== 'pending' ? h('button', { class: 'ghost sm bwr', id: 'run-browser', title: 'Le navigateur de test de cet agent, en direct', onclick: () => openBrowserView(r.id, title.textContent) }, icon('globe', 'xs'), 'Navigateur') : null);
    draw();
    const sig = JSON.stringify([r.id, r.state, r.waitingFor, (r.approvals || []).length]);
    if (sig !== actSig) {
      actSig = sig; let a = null;
      if (r.state === 'waiting_human' && r.waitingFor === 'question') a = questionUI(r.id, r.question, `${r.id}:q`, r.approvals);
      else if (r.state === 'waiting_human') a = approvalUI(r.id, r.approvals, `${r.id}:a`);
      else if (['running', 'starting'].includes(r.state)) a = h('div', { class: 'row' }, h('button', { class: 'danger', text: 'Arrêter l\'agent', onclick: async () => { if (await confirmDialog({ title: 'Arrêter cet agent ?', text: 'La session Claude Code est arrêtée; son travail non commité est perdu.', ok: 'Arrêter', danger: true })) act(() => api(`/api/runs/${r.id}/cancel`, 'POST', {}), 'Agent arrêté.'); } }));
      else if (['failed', 'lost', 'cancelled'].includes(r.state)) a = retryUI(r.id);
      fill(acts, a); acts.classList.toggle('hidden', !a);
    }
    const isScript = chain[chain.length - 1].kind === 'script';
    cmp.set({ kind: 'run', runId: r.id, state: r.state, waitingFor: r.waitingFor, label: title.textContent, canChat: !isScript && !!r.sessionId, why: isScript ? 'Un script ne se discute pas : relance-le.' : 'Pas de session Claude Code à reprendre.' });
  }
  const top = subhead(meta); top.classList.add('cc-top');
  fill(el, head('', 'x'), top, h('div', { class: 'cc-wrap' }, feed, side), acts, cmp.el);
  await update();
  d.ui = { update: () => update(), has: (id) => chain.some((c) => c.id === id), redraw: draw };
  if (d.focusInput) cmp.focus();
}

// ---------- relecture humaine: l'application de test, le guide laissé par l'agent, la décision ----------
async function gatePanel(el, d) {
  const g = rememberGate(await api(`/api/gates/${d.id}`)); if (S.drawer !== d) return; const gd = g.guide; d.pending = g.state === 'pending';
  const chk = (S.drafts[`chk:${g.id}`] ||= {});
  const t = taskOfPr(g.pipelineRunId, g.pipeline);
  const preview = previewBlock(g, () => renderDrawer());
  const guide = section({ icon: icon('doc', 'xs'), title: 'Guide de test', count: gd && gd.checklist.length ? gd.checklist.length : null, cls: 'guide' }, !gd
    ? h('div', { class: 'hint', text: 'L\'agent n\'a pas laissé de guide de test (.hub/review.json). Son rôle dans Brains peut le lui demander : résumé, page à ouvrir, comptes de démo, points à vérifier.' })
    : [gd.from ? h('div', { class: 'muted', text: `Écrit par ${gd.from}` }) : null,
      gd.summary ? h('div', { class: 'gsum', text: gd.summary }) : null,
      gd.checklist.length ? h('div', { class: 'gl' }, h('b', { text: 'À vérifier' }), gd.checklist.map((t, i) => h('label', { class: 'check' }, h('input', { type: 'checkbox', 'data-key': `chk:${i}`, checked: !!chk[i], onchange: (e) => { chk[i] = e.target.checked; } }), h('span', { text: t })))) : null,
      gd.accounts.length ? h('div', { class: 'gl' }, h('b', { text: 'Comptes de démo' }), h('table', { class: 'accts' }, gd.accounts.map((a, i) => h('tr', {}, h('td', { class: 'mono', text: a.login }), h('td', { class: 'mono', text: a.password || '' }), h('td', { class: 'muted', text: a.role || '' }),
        h('td', {}, h('button', { class: 'ghost', 'data-key': `acct:${i}`, text: 'Copier', onclick: () => copyText(a.password ? `${a.login}\t${a.password}` : a.login) })))))) : null,
      gd.data ? h('div', { class: 'gl' }, h('b', { text: 'Données de démo' }), h('div', { class: 'gsum', text: gd.data })) : null,
      gd.notes ? h('div', { class: 'gl' }, h('b', { text: 'Notes' }), h('div', { class: 'gsum', text: gd.notes })) : null]);
  let decision = null; let fillBtn = null;
  if (g.state === 'pending') {
    // la correction part vers l'étape que le hub indique (fixTarget), avec ton commentaire et tes captures
    decision = gateUI(g.id, `${g.id}:gate`, { prId: g.pipelineRunId, ...('fixTarget' in g ? { fixTarget: g.fixTarget } : {}) });
    if (gd && gd.checklist.length) fillBtn = h('button', { class: 'ghost sm', 'data-key': 'chk-fill', text: 'Ajouter les points non cochés', title: 'Mettre les points non cochés dans le commentaire', onclick: () => {
      const ta = decision.querySelector('textarea'); const miss = gd.checklist.filter((_, i) => !chk[i]);
      if (!miss.length) return toast('Tous les points sont cochés.');
      ta.value = `${ta.value ? `${ta.value}\n` : ''}Points non validés :\n${miss.map((m) => `- ${m}`).join('\n')}`; S.drafts[`${g.id}:gate`] = ta.value;
      ta.dispatchEvent(new Event('input')); ta.focus();
    } });
  } else {
    const att = g.attachments || g.images || [];
    decision = h('div', { class: 'note' }, h('b', { text: g.decision === 'ok' ? 'Validé. ' : 'Correction demandée. ' }), g.comment || '', Array.isArray(att) && att.length && att[0].url ? thumbs(att, { size: 56 }) : null);
  }
  const state = g.state === 'pending' ? pill('waiting_gate', 'attend ta décision') : g.decision === 'ok' ? pill('done', 'validée') : pill('waiting', 'correction demandée');
  const named = hasKey(t);
  // titre: la tâche relue (jamais l'identifiant de l'étape); dessous: sa pastille, son titre, le projet et la branche, l'état
  fill(el, head(named ? `Relecture · ${t.key}` : `Relecture${g.pipeline ? ` · ${g.pipeline}` : ''}`, true),
    subhead(t ? taskChip(t) : null, h('span', { class: 'dw-sub-t', text: named ? t.title : String(g.task || '').split('\n')[0].slice(0, 120) }), state,
      h('span', { class: 'muted', text: [t && t.project, g.branch].filter(Boolean).join(' · ') })),
    preview, observerBlock(g, () => renderDrawer()), guide,
    section({ icon: icon('check', 'xs'), title: 'Ta décision', actions: fillBtn, cls: 'dw-decide' }, decision));
}

// ---------- audit d'une machine et clonage ----------
async function auditPanel(el, d) {
  fill(el, head(`Journal de ${d.node}`), h('div', { class: 'hint', text: 'Chargement…' }));
  const r = await api(`/api/nodes/${d.node}/audit`); if (S.drawer !== d) return;
  fill(el, head(`Journal de ${d.node}`, true), h('div', { class: 'hint', text: 'Ce que la machine a enregistré de chaque commande reçue du hub (audit.log sur la machine). Chaque ligne = une commande autorisée ou refusée.' }),
    r.lines.length ? h('pre', { class: 'code', id: 'audit-lines', text: r.lines.join('\n') }) : h('div', { class: 'empty', text: r.code === 0 ? 'Aucune commande enregistrée pour l\'instant.' : 'La machine ne répond pas (voir Activité).' }),
    h('button', { text: 'Actualiser', onclick: () => renderDrawer() }));
}
function clonePanel(el, d) {
  const name = h('input', { id: 'clone-name', placeholder: 'nom du dossier (ex: site-client)' }); const slug = h('input', { id: 'clone-slug', placeholder: 'propriétaire/dépôt (ex: acme/site-client)' });
  fill(el, head(`Cloner un dépôt sur ${d.node}`), h('div', { class: 'note', text: 'La machine clone avec SES accès Git; le hub n\'a aucun jeton GitHub. Le propriétaire doit figurer dans les propriétaires autorisés de la machine.' }),
    h('div', { class: 'field' }, h('label', { text: 'Dossier' }), name), h('div', { class: 'field' }, h('label', { text: 'Dépôt' }), slug),
    h('button', { class: 'primary', id: 'clone-go', text: 'Cloner', onclick: () => act(async () => { const r = await api(`/api/nodes/${d.node}/clone`, 'POST', { name: name.value.trim(), slug: slug.value.trim() }); if (r.error) throw new Error(r.error); toast(r.state === 'exists' ? 'Déjà présent.' : 'Cloné.'); }) }));
}

// ---------- nouveau workflow / propositions ----------
function newWorkflowPanel(el) {
  const st = (S.drafts['wf-mode'] ||= 'claude');
  const mode = (m) => { S.drafts['wf-mode'] = m; renderDrawer(); };
  const project = draft('wf-project', h('input', { id: 'wf-project', placeholder: 'projet (ex: pizzalocanda)' })); const repo = draft('wf-repo', h('input', { id: 'wf-repo', placeholder: 'dépôt (par défaut: le projet)' }));
  const goal = draft('wf-goal', h('textarea', { id: 'wf-goal', rows: 5, placeholder: 'Ce que ce projet doit pouvoir faire de bout en bout (création, tests, mise en prod…)' }));
  const node = h('select', { id: 'wf-node' }, h('option', { value: '', text: 'Choisie par le hub (machine « architect », sinon « build »)' }), S.state.nodes.map((n) => h('option', { value: n.id, text: n.id, selected: S.drafts['wf-node'] === n.id })));
  node.addEventListener('change', () => { S.drafts['wf-node'] = node.value; });
  const research = h('input', { type: 'checkbox', id: 'wf-research', checked: S.drafts['wf-research'] !== '0', onchange: (e) => { S.drafts['wf-research'] = e.target.checked ? '1' : '0'; } });
  const go = h('button', { class: 'primary', id: 'wf-go', text: st === 'claude' ? 'Demander à Claude' : 'Créer le workflow standard', onclick: async () => {
    const p = await act(() => api('/api/proposals', 'POST', { project: project.value.trim(), repo: (repo.value || project.value).trim(), goal: goal.value, mode: st, nodeId: node.value || undefined, research: research.checked }), null);
    if (p) { for (const k of ['wf-project', 'wf-repo', 'wf-goal']) delete S.drafts[k]; openDrawer({ type: 'proposal', id: p.id }); }
  } });
  fill(el, head('Nouveau workflow'),
    h('div', { class: 'seg', role: 'tablist' }, h('button', { class: st === 'claude' ? 'on' : '', id: 'wf-m-claude', text: 'Demander à Claude', onclick: () => mode('claude') }), h('button', { class: st === 'template' ? 'on' : '', id: 'wf-m-template', text: 'Modèle standard', onclick: () => mode('template') })),
    h('div', { class: 'note' }, st === 'claude'
      ? [h('b', { text: 'Une session Claude Code du hub conçoit le workflow. ' }), 'Elle tourne sur l\'une de tes machines avec le login de cette machine (le hub ne stocke aucun compte), lit le dépôt et écrit une proposition. Elle ne touche ni à Brains ni au code. Tu relis, tu corriges, tu approuves: seul le hub écrit ensuite dans Brains.']
      : [h('b', { text: 'Workflow standard, sans IA. ' }), 'Build → tests → scan → relecture humaine → livraison, adapté aux rôles et machines qui existent. Instantané, tu peux l\'ajuster avant d\'approuver.']),
    h('div', { class: 'field' }, h('label', { text: 'Projet' }), project), h('div', { class: 'field' }, h('label', { text: 'Dépôt' }), repo),
    h('div', { class: 'field' }, h('label', { text: 'Objectif' }), goal),
    st === 'claude' ? h('div', { class: 'field' }, h('label', { text: 'Machine qui fait tourner l\'architecte' }), node) : null,
    st === 'claude' ? h('label', { class: 'check' }, research, h('span', {}, 'Autoriser la recherche web de compétences (skills, MCP). ', h('span', { class: 'muted', text: 'Rien n\'est téléchargé ni installé: Claude liste ce qu\'il trouve, en quarantaine, avec le risque.' }))) : null,
    go);
}
function proposalsList(el) {
  api('/api/proposals').then((list) => { S.proposals = list; fill(el, head('Workflows proposés'), h('button', { class: 'primary', text: 'Nouveau workflow', onclick: () => openDrawer({ type: 'newwf' }) }),
    list.length ? list.map((p) => h('div', { class: 'item', 'data-proposal': p.id }, h('div', { class: 'row' }, h('b', { text: p.project }), stateChip(p.state), h('span', { class: 'chip', text: p.kind === 'claude' ? 'Claude' : 'standard' }), h('span', { class: 'grow' }), h('span', { class: 'hint', text: ago(p.created_at) })),
      h('div', { class: 'hint', text: p.goal.slice(0, 140) }), h('button', { text: p.state === 'approved' ? 'Voir' : 'Ouvrir', onclick: () => openDrawer({ type: 'proposal', id: p.id }) }))) : h('div', { class: 'empty', text: 'Aucune proposition pour l\'instant.' })); });
  fill(el, head('Workflows proposés'), h('div', { class: 'hint', text: 'Chargement…' }));
}
async function proposalPanel(el, d) {
  const p = await api(`/api/proposals/${d.id}`); if (S.drawer !== d) return;
  const title = head(`Workflow ${p.project}`, true);
  const meta = h('div', { class: 'row' }, stateChip(p.state), h('span', { class: 'chip', text: p.kind === 'claude' ? 'proposé par Claude' : 'modèle standard' }), h('span', { class: 'hint', text: p.goal.slice(0, 200) }));
  if (p.state === 'drafting') {
    fill(el, title, meta, h('div', { class: 'item' }, h('div', { class: 'row' }, h('span', { class: 'dot busy' }), h('b', { text: 'Claude conçoit le workflow…' })),
      h('div', { class: 'hint', text: 'Sa session tourne sur une de tes machines. Si elle pose une question, elle apparaît dans « À traiter ». Cette page se met à jour toute seule.' }),
      p.run_id ? h('button', { text: 'Voir la session en direct', onclick: () => openDrawer({ type: 'run', id: p.run_id }) }) : null));
    return;
  }
  const errs = p.errors.length ? h('div', { class: 'item' }, h('b', { text: p.state === 'approved' ? 'Remarques' : 'À corriger avant d\'approuver' }), p.errors.map((e) => h('div', { class: 'hint', text: `• ${e}` }))) : null;
  const warns = p.warnings.length ? h('div', { class: 'item' }, h('b', { text: 'Avertissements' }), p.warnings.map((e) => h('div', { class: 'hint', text: `• ${e}` }))) : null;
  if (p.state === 'approved' || p.state === 'rejected') {
    fill(el, title, meta, p.state === 'approved' ? h('div', { class: 'note' }, h('b', { text: 'Écrit dans Brains: ' }), h('span', { class: 'mono', text: p.pipeline_id })) : h('div', { class: 'note', text: 'Proposition rejetée: rien n\'a été écrit.' }),
      p.rationale ? h('div', { class: 'item' }, h('b', { text: 'Pourquoi' }), h('pre', { class: 'prompt', text: p.rationale })) : null,
      p.state === 'approved' ? h('button', { class: 'primary', text: 'Ouvrir ce workflow', onclick: () => { S.tab = 'canvas'; S.pipelineId = p.pipeline_id; S.defn = null; S.runId = null; S.snap = null; closeDrawer(); S.hooks.refresh(); } }) : null);
    return;
  }
  const yaml = h('textarea', { id: 'prop-yaml', class: 'code', spellcheck: 'false', value: p.yaml }); yaml.value = S.drafts[`py:${p.id}`] ?? p.yaml; yaml.addEventListener('input', () => { S.drafts[`py:${p.id}`] = yaml.value; });
  const file = h('input', { id: 'prop-file', placeholder: 'nom du fichier (sans .yml)', value: S.drafts[`pf:${p.id}`] || '' }); file.addEventListener('input', () => { S.drafts[`pf:${p.id}`] = file.value; });
  const over = h('input', { type: 'checkbox', id: 'prop-over' });
  const note = h('input', { id: 'prop-note', placeholder: 'Précision pour Claude (optionnel)' });
  const save = h('button', { id: 'prop-save', text: 'Revalider mes modifications', onclick: async () => { const r = await act(() => api(`/api/proposals/${p.id}`, 'PUT', { yaml: yaml.value }), null); if (r) { delete S.drafts[`py:${p.id}`]; toast(r.state === 'ready' ? 'Valide.' : 'Encore des erreurs à corriger.'); renderDrawer(); } } });
  const approve = h('button', { class: 'primary', id: 'prop-approve', text: 'Approuver et écrire dans Brains', disabled: p.state !== 'ready', onclick: async () => {
    if (yaml.value !== p.yaml) { toast('Revalide d\'abord tes modifications.'); return; }
    const name = (file.value.trim() || '').replace(/\.ya?ml$/, '');
    const ok = await confirmDialog({ title: 'Écrire ce workflow dans Brains ?', text: `Le hub va écrire projects/${p.project}/pipelines/${name || '<nom du pipeline>'}.yml${over.checked ? ' (en écrasant l\'existant)' : ''} et la justification à côté. Aucune compétence n'est installée, aucune machine n'est modifiée.`, ok: 'Écrire dans Brains' });
    if (!ok) return;
    const r = await act(() => api(`/api/proposals/${p.id}/approve`, 'POST', { file: name || undefined, overwrite: over.checked }), 'Workflow écrit dans Brains.'); if (r) renderDrawer();
  } });
  fill(el, title, meta, errs, warns,
    p.rationale ? h('div', { class: 'item' }, h('b', { text: 'Pourquoi ces étapes' }), h('pre', { class: 'prompt', id: 'prop-rationale', text: p.rationale })) : null,
    p.skills ? h('div', { class: 'item', id: 'prop-skills' }, h('b', { text: 'Compétences externes envisagées — quarantaine' }), h('div', { class: 'hint', text: 'Rien n\'a été téléchargé ni installé. À lire toi-même; un serveur MCP s\'ajoute ensuite dans Connexions.' }), h('pre', { class: 'prompt', text: p.skills })) : null,
    h('div', { class: 'field' }, h('label', { text: 'Workflow (YAML) — tu peux le modifier' }), yaml), save,
    h('div', { class: 'field' }, h('label', { text: 'Nom du fichier' }), file), h('label', { class: 'check' }, over, h('span', { text: 'Écraser si un workflow de ce nom existe déjà' })),
    h('div', { class: 'row' }, approve, h('button', { class: 'danger', id: 'prop-reject', text: 'Rejeter', onclick: async () => { if (await confirmDialog({ title: 'Rejeter cette proposition ?', text: 'Rien n\'est écrit dans Brains.', ok: 'Rejeter', danger: true })) act(() => api(`/api/proposals/${p.id}/reject`, 'POST', {}), 'Rejetée.').then(() => renderDrawer()); } })),
    p.kind === 'claude' ? h('div', { class: 'item' }, h('b', { text: 'Pas convaincu ?' }), note, h('button', { id: 'prop-retry', text: 'Redemander à Claude (avec les erreurs ci-dessus)', onclick: () => act(() => api(`/api/proposals/${p.id}/retry`, 'POST', { note: note.value }), 'Claude retravaille la proposition.').then(() => renderDrawer()) })) : null);
}

// ---------- installation d'une machine ----------
export async function loadSetup(id) { const s = await api(`/api/setup/${id}`); S.setup[id] = s; return s; }
// Accès admin tapé dans l'assistant: seulement dans la mémoire de cette page (pas S.drafts), effacé dès qu'il est envoyé.
const ADMIN_SECRETS = new Map();
const adminForm = (node) => { if (!ADMIN_SECRETS.has(node)) ADMIN_SECRETS.set(node, { method: '', user: '', password: '', key: '', passphrase: '', sudo: '' }); return ADMIN_SECRETS.get(node); };
async function setupPanel(el, d) {
  if (!S.setupInfo) S.setupInfo = await api('/api/setup');
  const info = S.setupInfo;
  if (!d.node) return newNodeForm(el, info);
  const snap = S.setup[d.node] || await loadSetup(d.node);
  const draftKey = (k) => `su:${d.node}:${k}`;
  // accès à la VM Docker: proposé à une machine qui n'en est pas une, quand le hub en a une
  const all = S.state?.nodes || []; const me = all.find((n) => n.id === d.node);
  const dockAsk = !!me && !(me.caps || []).includes('docker') && all.some((n) => (n.caps || []).includes('docker'));
  const input = (k, ph, value = '') => { const i = h('input', { id: `su-${k}`, placeholder: ph }); i.value = S.drafts[draftKey(k)] ?? value; i.addEventListener('input', () => { S.drafts[draftKey(k)] = i.value; }); return i; };
  const brainsRepo = input('brains', 'git@github.com:toi/brains.git', info.brainsRepo || ''); const owners = input('owners', 'acme, alice', (info.owners || []).join(', '));
  const repos = h('textarea', { id: 'su-repos', rows: 2, placeholder: 'acme/site-client (un par ligne)' }); repos.value = S.drafts[draftKey('repos')] ?? ''; repos.addEventListener('input', () => { S.drafts[draftKey('repos')] = repos.value; });
  const chk = (k, label, hint) => { const c = h('input', { type: 'checkbox', id: `su-${k}`, checked: S.drafts[draftKey(k)] === '1', onchange: (e) => { S.drafts[draftKey(k)] = e.target.checked ? '1' : '0'; } }); return h('label', { class: 'check' }, c, h('span', {}, label, ' ', h('span', { class: 'muted', text: hint }))); };
  const list = (t) => t.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  const options = (extra = {}) => { const o = { wait: false, ...extra }; if (brainsRepo.value.trim()) o.brainsRepo = brainsRepo.value.trim(); const ow = list(owners.value); if (ow.length) o.owners = ow; const rp = list(repos.value); if (rp.length) o.repos = rp;
    o.installPackages = S.drafts[draftKey('pkgs')] === '1'; o.installClaude = S.drafts[draftKey('claude')] === '1';
    if (dockAsk) o.installDocker = S.drafts[draftKey('docker')] === '1';
    return o; };
  // ---- accès administrateur: ssh-agent du hub, ou mot de passe / clé privée donnés ici (gardés en mémoire par le hub) ----
  const nodeConf = (S.state.nodes || []).find((n) => n.id === d.node) || {};
  const reach = snap.steps.find((s) => s.id === 'reach'); const needsAdmin = snap.steps.some((s) => s.state === 'failed' && s.data && s.data.needs === 'admin');
  // machine déjà installée: le hub y travaille avec sa clé, l'accès administrateur n'est proposé que sur demande
  const own = !!snap.own && !needsAdmin && !snap.admin; const oldScripts = nodeConf.scripts?.state === 'old';
  const af = adminForm(d.node); if (own && !af.asked) af.method = 'agent'; else if (!af.method) af.method = snap.admin ? snap.admin.method : needsAdmin || oldScripts ? 'password' : 'agent';
  const secret = (k, attrs) => { const i = h(attrs.rows ? 'textarea' : 'input', { id: `su-adm-${k}`, autocomplete: 'off', spellcheck: 'false', ...attrs }); i.value = af[k] || ''; i.addEventListener('input', () => { af[k] = i.value; }); return i; };
  const adminBody = () => {
    if (af.method === 'agent') return null;
    const user = (af.user || '').trim(); const sudo = af.sudo || '';
    if (af.method === 'password') return af.password ? { method: 'password', ...(user ? { user } : {}), password: af.password, ...(sudo ? { sudo } : {}) } : null;
    return af.key.trim() ? { method: 'key', ...(user ? { user } : {}), key: af.key, ...(af.passphrase ? { passphrase: af.passphrase } : {}), ...(sudo ? { sudo } : {}) } : null;
  };
  const run = async (extra) => {
    const o = options(extra);
    const adm = adminBody();
    if (af.method !== 'agent' && !adm && !snap.admin) { toast(af.method === 'password' ? 'Mot de passe administrateur manquant.' : 'Clé privée manquante.'); $('#su-adm-' + (af.method === 'password' ? 'password' : 'key'))?.focus(); return; }
    if (adm) o.admin = adm;
    if (o.installPackages || o.installClaude || o.installDocker) {
      const ok = await confirmDialog({ title: 'Installer des logiciels sur la machine ?', text: `${o.installPackages ? 'git, jq et curl seront installés avec sudo (apt-get). ' : ''}${o.installClaude ? 'Claude Code sera téléchargé depuis claude.ai/install.sh et installé pour l\'utilisateur de la machine. ' : ''}${o.installDocker ? 'Le client docker et compose seront installés avec sudo (apt-get) s\'ils manquent, sans démon local, et la machine recevra l\'accès à la VM Docker (clé réduite à docker). ' : ''}Le hub ne fait que lancer ces commandes; tu peux les lire dans le journal.`, ok: 'Installer' });
      if (!ok) return;
    }
    const r = await act(() => api(`/api/setup/${d.node}/run`, 'POST', o), null);
    if (r) {
      if (adm) Object.assign(af, { password: '', key: '', passphrase: '', sudo: '' });
      // la réponse date du lancement: l'installation a pu avancer (ou finir) depuis, et la mise à jour en direct arriver
      // avant elle. On relit l'état actuel au lieu d'écraser le plus récent par cet instantané.
      try { await loadSetup(d.node); } catch { S.setup[d.node] = r; }
      if (S.drawer === d) renderDrawer();
    }
  };
  const adminBox = () => {
    if (snap.done) return null;
    const pick = (m, label) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(af.method === m), class: af.method === m ? 'on' : '', 'data-adm': m, text: label, onclick: () => { af.method = m; af.asked = m !== 'agent'; renderDrawer(); } });
    if (own && af.method === 'agent') return h('div', { class: 'item adm', id: 'su-admin' }, h('b', { text: 'Aucun mot de passe nécessaire' }),
      h('div', { class: 'hint', text: 'Cette machine accepte déjà la clé SSH du hub : il y installe et met à jour ses scripts tout seul. Un accès administrateur ne sert plus que pour installer un logiciel manquant.' }),
      h('div', { class: 'row' }, h('button', { id: 'su-adm-open', text: 'Donner un accès administrateur', onclick: () => { af.method = 'password'; af.asked = true; renderDrawer(); } })));
    const kept = snap.admin ? h('div', { class: 'adm-kept', id: 'su-adm-kept' },
      h('span', { class: 'chip ok', text: snap.admin.method === 'password' ? 'Mot de passe en mémoire' : 'Clé en mémoire' }),
      h('span', { class: 'muted', text: ` ${snap.admin.user || nodeConf.admin_user || 'admin'}@${nodeConf.host || '?'}${snap.admin.sudo ? ', avec mot de passe sudo' : ''} · oublié dans ${Math.max(1, Math.round((snap.admin.until - Date.now()) / 60000))} min ou à la fin de l'installation` }),
      h('button', { class: 'ghost', id: 'su-adm-forget', text: 'Oublier', onclick: () => act(() => api(`/api/setup/${d.node}/admin`, 'DELETE'), 'Accès administrateur oublié.').then((r) => { if (r) { S.setup[d.node] = r; renderDrawer(); } }) })) : null;
    const userField = h('div', { class: 'field' }, h('label', { for: 'su-adm-user', text: 'Compte administrateur' }), secret('user', { placeholder: nodeConf.admin_user || 'root' }));
    const fields = af.method === 'password' ? [userField,
      h('div', { class: 'field' }, h('label', { for: 'su-adm-password', text: 'Mot de passe SSH' }), secret('password', { type: 'password', placeholder: snap.admin ? 'déjà en mémoire (laisse vide pour le garder)' : '' })),
      h('div', { class: 'field' }, h('label', { for: 'su-adm-sudo', text: 'Mot de passe sudo (si différent)' }), secret('sudo', { type: 'password', placeholder: 'le même par défaut' }))]
      : af.method === 'key' ? [userField,
        h('div', { class: 'field' }, h('label', { for: 'su-adm-key', text: 'Clé privée (tout le fichier, ex. ~/.ssh/id_ed25519)' }), secret('key', { rows: 4, class: 'mono', placeholder: snap.admin ? 'déjà en mémoire (laisse vide pour la garder)' : '-----BEGIN OPENSSH PRIVATE KEY-----' })),
        h('div', { class: 'field' }, h('label', { for: 'su-adm-passphrase', text: 'Phrase de passe de la clé (si elle en a une)' }), secret('passphrase', { type: 'password' })),
        h('div', { class: 'field' }, h('label', { for: 'su-adm-sudo', text: 'Mot de passe sudo (si sudo en demande un)' }), secret('sudo', { type: 'password' }))]
      : [h('div', { class: 'hint', text: `Le hub se connecte avec les clés de son ssh-agent. Vérifie depuis la machine du hub : ssh ${nodeConf.admin_user || 'admin'}@${nodeConf.host || '…'} true` })];
    return h('div', { class: `item adm${needsAdmin ? ' attention' : ''}`, id: 'su-admin' },
      h('b', { text: 'Accès administrateur' }),
      h('div', { class: 'hint', text: 'Pour installer, le hub a besoin d\'un compte administrateur une seule fois. Un mot de passe ou une clé donnés ici restent dans la mémoire du hub : jamais enregistrés ni écrits dans les journaux, oubliés à la fin de l\'installation, après 30 min sans servir, ou au redémarrage.' }),
      kept,
      h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Méthode d\'accès administrateur' }, pick('agent', own ? 'Clé du hub' : 'ssh-agent du hub'), pick('password', 'Mot de passe'), pick('key', 'Clé privée')),
      fields);
  };
  const stepEl = (s) => {
    const dt = s.data || {}; const extra = [];
    if (dt.fingerprints) {
      if (dt.changed) extra.push(h('div', { class: 'banner', text: 'ATTENTION : une autre empreinte est déjà enregistrée pour cette machine. Ne confirme que si tu sais pourquoi elle a changé (machine réinstallée).' }));
      extra.push(h('div', { class: 'fp-how' }, h('span', { class: 'gnum', text: '1' }), h('span', { text: 'Lance cette commande sur la machine elle-même (console, ou une session SSH que tu as déjà) :' })));
      if (dt.check) extra.push(copyBlock(dt.check));
      extra.push(h('div', { class: 'fp-how' }, h('span', { class: 'gnum', text: '2' }), h('span', { text: 'Si elle affiche la même empreinte que ci-dessous, clique « Elle correspond ». L\'installation continue toute seule : accès admin, utilisateur des agents, puis clé SSH du hub.' })));
      const main = (dt.check || '').includes('ed25519') ? 'ED25519' : null;
      const fps = [...dt.fingerprints].sort((a, b) => (b.type === main) - (a.type === main));
      fps.forEach((f, i) => { if (i === 1) extra.push(h('div', { class: 'muted fp-other', text: 'Autres types de clé de la machine (seulement si tu as vérifié l\'un d\'eux) :' }));
        extra.push(h('div', { class: `row fp-row${i === 0 ? ' fp-main' : ''}` }, h('span', { class: 'mono grow', text: `${f.type} ${f.fp}` }),
        h('button', { class: i === 0 ? 'primary' : 'ghost', 'data-fp': f.fp, text: 'Elle correspond', onclick: async () => { if (await confirmDialog({ title: 'Faire confiance à cette machine ?', text: `Tu confirmes avoir vérifié sur la machine que l'empreinte est ${f.fp}. Sans cette vérification, une machine interposée pourrait se faire passer pour elle.`, ok: 'Je l\'ai vérifiée', danger: !!dt.changed })) run({ confirmFingerprint: f.fp }); } }))); });
    }
    if (dt.instructions) extra.push(copyBlock(dt.instructions));
    if (dt.public_key) extra.push(h('div', { class: 'hint', text: dt.needs === 'deploy_key' ? 'Clé publique de la machine: ajoute-la comme « deploy key » en lecture seule sur le dépôt.' : 'Clé publique:' }), copyBlock(dt.public_key));
    if (dt.test_cmd) extra.push(h('div', { class: 'hint', text: 'Pour tester la clé depuis la machine (réponse attendue : « Hi <dépôt>! You\'ve successfully authenticated ») :' }), copyBlock(dt.test_cmd));
    if (dt.git_host_fingerprints) extra.push(h('div', { class: 'hint', text: `Empreinte du serveur Git vue par la machine: ${dt.git_host_fingerprints}` }));
    const again = ['manual', 'failed'].includes(s.state) && !(s.id === 'hostkey' && dt.fingerprints) ? h('button', { text: s.id === 'login' ? 'J\'ai connecté claude: revérifier' : 'Réessayer', onclick: () => run() }) : null;
    const redo = s.state === 'ok' ? h('button', { class: 'ghost', title: 'Rejouer cette étape', text: 'Rejouer', onclick: () => act(() => api(`/api/setup/${d.node}/reset`, 'POST', { from: s.id }), 'Étape remise à faire.').then(() => loadSetup(d.node).then(renderDrawer)) }) : null;
    return h('div', { class: `step ${s.state}`, 'data-step-id': s.id },
      h('span', { class: 'ic', 'aria-hidden': 'true' }), h('b', { text: s.title }), h('span', {}, again, redo),
      s.detail ? h('div', { class: 'd', text: s.detail }) : null, extra.length ? h('div', { class: 'extra' }, extra) : null);
  };
  const hasManual = snap.steps.some((s) => ['manual', 'failed'].includes(s.state));
  const hk = snap.steps.find((s) => s.id === 'hostkey'); const fpWait = !snap.done && hk && hk.state !== 'ok' && hk.data && hk.data.fingerprints;
  fill(el, head(`Installation de ${d.node}`, true),
    snap.done ? h('div', { class: 'banner ok', id: 'setup-done', text: 'Machine installée et activée. Les connexions MCP du hub y sont déjà appliquées.' }) : null,
    h('div', { class: 'note' }, h('b', { text: 'Le hub n\'enregistre aucun compte. ' }), 'L\'administrateur passe par le ssh-agent du hub ou par un accès donné ici (en mémoire seulement), claude se connecte avec ton compte sur la machine, les Brains arrivent par les accès Git de la machine. Le hub ne garde qu\'une clé SSH restreinte à ses commandes fixes : une fois la machine installée, elle lui suffit pour y mettre ses scripts à jour, sans mot de passe.'),
    fpWait ? h('div', { class: 'banner wait next-act', id: 'setup-next' }, h('b', { text: 'À faire maintenant : ' }),
      'vérifie l\'empreinte SSH de la machine, puis clique « Elle correspond ». Tant qu\'elle n\'est pas confirmée, le hub ne se connecte pas et ne crée pas sa clé SSH.',
      h('button', { class: 'primary', text: 'Voir l\'empreinte', onclick: () => el.querySelector('[data-step-id=hostkey]')?.scrollIntoView({ block: 'start', behavior: 'smooth' }) })) : null,
    // tant que l'accès admin n'a pas réussi, c'est la prochaine chose à faire: en haut, avant la liste des étapes
    reach && reach.state === 'ok' ? null : adminBox(),
    h('div', { class: 'steps', id: 'setup-steps' }, snap.steps.map(stepEl)),
    reach && reach.state === 'ok' ? adminBox() : null,
    snap.done ? null : h('div', { class: 'item' }, h('b', { text: 'Options' }),
      h('div', { class: 'field' }, h('label', { text: 'URL Git des Brains (cloné par la machine elle-même)' }), brainsRepo),
      h('div', { class: 'field' }, h('label', { text: 'Propriétaires GitHub autorisés à cloner' }), owners),
      h('div', { class: 'field' }, h('label', { text: 'Dépôts du projet à cloner' }), repos),
      chk('pkgs', 'Installer git, jq, curl si absents (Debian/Ubuntu, sudo).', 'Sinon je te donne la commande.'), chk('claude', 'Installer Claude Code si absent.', 'Sinon je te donne la commande.'),
      dockAsk ? chk('docker', 'Donner l\'accès à la VM Docker (client docker installé avec sudo s\'il manque).', 'Pour les tests et les applications des relectures : ton mot de passe sert une seule fois.') : null),
    snap.done ? h('div', { class: 'row' }, h('button', { class: 'primary', text: 'Créer un workflow pour cette machine', onclick: () => openDrawer({ type: 'newwf' }) }), h('button', { text: 'Cloner un dépôt', onclick: () => openDrawer({ type: 'clone', node: d.node }) })) :
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'setup-run', disabled: snap.running, text: snap.running ? 'Installation en cours…' : hasManual ? 'Reprendre' : 'Installer', onclick: () => run() })));
}
function newNodeForm(el, info) {
  const f = (k, label, ph, v = '') => { const i = h('input', { id: `nn-${k}`, placeholder: ph }); i.value = S.drafts[`nn:${k}`] ?? v; i.addEventListener('input', () => { S.drafts[`nn:${k}`] = i.value; }); return h('div', { class: 'field' }, h('label', { text: label }), i); };
  const local = info.localMode ? h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'nn-local', checked: true }), h('span', { text: 'Machine locale (démo / tests): aucun SSH, un dossier sur cette machine.' })) : null;
  const val = (k) => $(`#nn-${k}`).value.trim();
  fill(el, head('Ajouter une machine'),
    h('div', { class: 'note', text: 'Il te faut un compte administrateur sur la machine, joignable en SSH depuis le hub (clé dans le ssh-agent du hub, ou mot de passe / clé privée donnés à l\'étape suivante, gardés en mémoire seulement). Le hub y crée un utilisateur sans droits, installe ses scripts et une clé restreinte, puis te guide pour le reste.' }),
    f('id', 'Nom (ex: mac-build, pc-qa)', 'mac-build'), local,
    f('host', 'Adresse (nom ou IP)', 'mac-build.local'), f('admin_user', 'Ton compte administrateur sur la machine', 'alice'), f('user', 'Utilisateur sans droits à créer', 'agent', 'agent'),
    f('ssh_port', 'Port SSH', '22', '22'), f('caps', 'Capacités (séparées par des virgules)', 'build, qa'), f('max_parallel', 'Runs en parallèle', '2', '2'),
    h('button', { class: 'primary', id: 'nn-go', text: 'Ajouter et préparer', onclick: async () => {
      const isLocal = !!(local && $('#nn-local').checked);
      const body = { id: val('id'), caps: val('caps').split(',').map((x) => x.trim()).filter(Boolean), max_parallel: Number(val('max_parallel') || 2), local: isLocal };
      if (!isLocal) Object.assign(body, { host: val('host'), admin_user: val('admin_user'), user: val('user') || 'agent', ssh_port: Number(val('ssh_port') || 22) });
      const r = await act(() => api('/api/setup/nodes', 'POST', body), 'Machine ajoutée (en pause jusqu\'à la fin de l\'installation).');
      if (r) { for (const k of Object.keys(S.drafts)) if (k.startsWith('nn:')) delete S.drafts[k]; S.setup[body.id] = r; openDrawer({ type: 'setup', node: body.id }); }
    } }));
}
export { logLine };
