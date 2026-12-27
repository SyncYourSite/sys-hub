// Tâches du projet, façon ClickUp / Plane: À faire → En cours → En test → À relire → Terminé.
// Une carte montre sa couverture (première image jointe), son titre, puis une ligne de repères: description, pièces jointes,
// commentaires, priorité, et l'agent qui y travaille (point vivant). On la glisse à la souris ou au doigt (appui long), ou
// Alt + flèches au clavier. Une tâche dont le workflow tourne suit ce workflow: la déplacer vers « En cours » ou « À vérifier »
// est refusé, vers « Terminé » ou « À faire » arrête le workflow après confirmation; la déposer sur « En cours » sans workflow
// propose de la lancer. Le panneau d'une tâche se lit de haut en bas: ce qui se passe et ce que TU dois faire, ses propriétés,
// sa description, l'avancement du workflow, ses sous-tâches, ses pièces jointes, sa branche; à droite l'activité: commentaires,
// réponses des agents, événements, et l'envoi d'un message à l'agent qui y travaille.
import { S, $, h, fill, api, toast, act, confirmDialog, showModal, typing, token, imagePicker, uploadImage, thumbs, openLightbox } from './core.js';
import { icon, order, explainStuck, pipesOf, isCommon, FAST_TIP, EFFORTS, tuneName } from './flow.js';
import { modelItems, modelLabel, modelName, nowText, tooOld, usedModels } from './models.js';
import { teamModel, activityOf, GROUPS, confOf, knownRuns } from './team.js';
import { openDiff, newBranchDialog, prDialog, commitDialog, loadGit, reposText, loadBranches, baseSelect, lossText } from './gitview.js';
import { quickTitle } from './blocks.js';
import { shotButton, shotImg } from './observer.js';

export const COLS = [
  { id: 'todo', label: 'À faire', empty: 'Rien à faire', hint: 'Personne n\'y travaille encore.' },
  { id: 'doing', label: 'En cours', empty: 'Aucune tâche en cours', hint: 'Une tâche lancée arrive ici quand le manager ou un dev la prend.' },
  { id: 'test', label: 'En test', empty: 'Rien en test', hint: 'Les testeurs et la sécurité vérifient ici.' },
  { id: 'review', label: 'À relire', empty: 'Rien à relire', hint: 'Une tâche testée t\'attend ici pour la relecture.' },
  { id: 'done', label: 'Terminé', empty: 'Rien de terminé', hint: 'Les tâches livrées.' },
];
const ORDER = COLS.map((c) => c.id);
/** Aide clavier des cartes (lue par les lecteurs d'écran, invisible à l'écran). */
const kbdHelp = () => h('p', { id: 'tk-kbd-help', class: 'sr-only', text: 'Entrée ou Espace : ouvrir la tâche. Alt + flèche gauche ou droite : changer de colonne. Alt + flèche haut ou bas : monter ou descendre. Suppr : supprimer la tâche. À la souris ou au doigt (appui long) : glisser la carte.' });
const STATUS_FR = Object.fromEntries(COLS.map((c) => [c.id, c.label]));
const PRIO = { urgent: 'Urgente', high: 'Haute', medium: 'Moyenne', low: 'Basse', none: 'Aucune' };
const LIVE_ST = ['running', 'starting', 'pending', 'waiting_human'];
const PIPE_FR = { running: 'en cours', waiting: 'attend ta relecture', stuck: 'bloqué', done: 'fini', cancelled: 'annulé' };
const MAX_ATT = 20;                     // pièces jointes par tâche (le hub refuse au-delà)

export async function loadTasks(project) {
  const r = await api(`/api/tasks?project=${encodeURIComponent(project)}`);
  if (project === S.project) S.tasks = { project, items: r.items, at: Date.now() };
  return r.items;
}
const items = () => (S.tasks && S.tasks.project === S.project ? S.tasks.items : []);
const byPos = (a, b) => (a.position - b.position) || ((b.createdAt || 0) - (a.createdAt || 0));
/** Après un déplacement fait ici: l'ordre du hub (position, puis la plus récente), sans attendre sa réponse. */
const resort = () => { if (S.tasks && Array.isArray(S.tasks.items)) S.tasks.items.sort(byPos); };
const pipelinesOf = (p) => pipesOf(p);                  // les siens, puis les workflows communs à tous les projets
const wfName = (id) => `${String(id || '').split('/').pop().replace(/\.ya?ml$/, '')}${isCommon(id) ? ' (commun)' : ''}`;
/** L'identifiant Brains du workflow d'une tâche (« demo/vite.yml »); les vieilles cartes n'ont que son nom. */
const pipeIdOf = (t) => (String(t.pipeline || '').includes('/') ? t.pipeline
  : (pipelinesOf(t.project).find((x) => x.name === t.pipeline || x.file.replace(/\.ya?ml$/, '') === t.pipeline) || {}).id || '');
/** Le workflow proposé pour lancer une tâche du projet: celui des réglages du projet, sinon le premier. */
function defaultWf(project) {
  const pipes = pipelinesOf(project); const w = confOf(project).workflow;
  return (w && pipes.some((p) => p.id === w) ? w : pipes[0] && pipes[0].id) || '';
}
/** Le workflow choisi dans le panneau de la tâche (ligne « Workflow »), sinon celui du projet. */
const wfFor = (t) => { const c = (S.tkWf || {})[t.id]; return c && pipelinesOf(t.project).some((p) => p.id === c) ? c : defaultWf(t.project); };
const wfActive = (t) => !!(t.live && ['running', 'waiting'].includes(t.live.pipelineState));
/** Sous-tâche d'une équipe: son statut suit le workflow (le hub le recalcule). */
const follows = (t) => !!(t.parentId && t.teamRef);

// ---------- dates, tailles ----------
const tsOf = (v) => {
  if (typeof v === 'number') return v;
  const s = String(v ?? ''); if (/^\d+$/.test(s)) return Number(s) * (s.length <= 10 ? 1000 : 1);
  const n = Date.parse(s); return Number.isFinite(n) ? n : 0;
};
function when(v) {
  const n = tsOf(v); if (!n) return '';
  const s = (Date.now() - n) / 1000;
  if (s < 45) return 'à l\'instant';
  if (s < 3600) return `il y a ${Math.max(1, Math.round(s / 60))} min`;
  const d = new Date(n); const hm = d.toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
  const today = new Date(); const yday = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return `aujourd'hui ${hm}`;
  if (d.toDateString() === yday.toDateString()) return `hier ${hm}`;
  return `${d.toLocaleDateString('fr-CH', { day: 'numeric', month: 'short' })} ${hm}`;
}
const fullDate = (v) => { const n = tsOf(v); return n ? new Date(n).toLocaleString('fr-CH', { dateStyle: 'long', timeStyle: 'short' }) : ''; };
const dayFr = (v) => new Date(tsOf(v)).toLocaleDateString('fr-CH', { day: 'numeric', month: 'long', year: 'numeric' });
const timeEl = (v) => { const n = tsOf(v); return n ? h('time', { datetime: new Date(n).toISOString(), title: fullDate(n), text: when(n) }) : null; };
/** Les heures relatives d'un bloc déjà affiché avancent avec le temps (« à l'instant » → « il y a 3 min »), sans le redessiner. */
function retime(root) { for (const el of root.querySelectorAll('time[datetime]')) { const s = when(el.getAttribute('datetime')); if (s && el.textContent !== s) el.textContent = s; } }
const sizeFr = (n) => (!n ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1).replace('.', ',')} Mo` : `${Math.max(1, Math.round(n / 1024))} Ko`);
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const pasteKey = () => (/Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '') ? 'Cmd' : 'Ctrl');
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
/** Un point final, sauf si la phrase finit déjà par une ponctuation (« réfléchit… »). */
const dot = (s) => { const x = String(s).trim(); return /[.!?…:;]$/.test(x) ? x : `${x}.`; };
/** « le manager » → « au manager », « Dev 2 » → « à Dev 2 » (comme le hub). */
const toWho = (who) => (who.startsWith('le ') ? `au ${who.slice(3)}` : who.startsWith('les ') ? `aux ${who.slice(4)}` : `à ${who}`);
/** Où est parti un commentaire: le hub garde le libellé du bouton (« Envoyer au manager », « Répondre à Dev 1 »), dit ici avec
 *  le nom que le panneau donne à cet agent (sendLabel). */
function sentText(s, slotOf) {
  const l = sendLabel(s, slotOf).replace(/\s*\([^)]*\)\s*$/, '').trim();
  const m = /^(Envoyer|Répondre)\s+(.+)$/.exec(l);
  if (m) return m[1] === 'Répondre' ? `réponse ${m[2]}` : `envoyé ${m[2]}`;
  return l ? `envoyé ${toWho(l)}` : 'envoyé à l\'agent';
}

/** Un bouton qui ne sert à rien maintenant le dit: grisé, la raison en info-bulle; un clic l'explique (reste au clavier). */
function setWhy(b, why) {
  if (why) { b.setAttribute('aria-disabled', 'true'); b.dataset.why = why; b.title = why; b.classList.add('is-off'); }
  else if (b.dataset.why) { b.removeAttribute('aria-disabled'); delete b.dataset.why; b.removeAttribute('title'); b.classList.remove('is-off'); }
  return b;
}
const offClick = (b, fn) => b.addEventListener('click', (e) => { if (b.dataset.why) { e.preventDefault(); toast(b.dataset.why); return; } fn(e); });

// ---------- qui travaille ----------
// Un agent a UN nom, le même partout dans les tâches (carte, phrase, Assigné, lignes d'agents, sous-tâches, activité, bouton
// « Envoyer à … »): la place qu'il occupe dans l'équipe du projet, celle que montrent la barre latérale et le cockpit
// (« Dev 4 »). Le hub, lui, numérote les devs dans leur équipe (le « Dev 2 » de send.label et d'assignee): ce numéro-là
// désigne souvent une autre place, il n'est jamais montré. Fini depuis plus de 3 minutes, un agent n'a plus de place (elle a pu
// être donnée à un autre): il est nommé par son rôle, sans numéro.
const ROLE_LABEL = [[/^(manager|lead|plan|architect)/, 'Manager', 'dev'], [/^(qa|test)/, 'Testeur', 'test'], [/^(secu|scan|audit)/, 'Sécurité', 'sec'], [/^review/, 'Relecteur', 'dev']];
/** Le nom d'un agent d'après son rôle, sans numéro (il n'a pas, ou plus, de place dans l'équipe). */
function roleName(role) {
  const r = String(role || '').toLowerCase(); const m = ROLE_LABEL.find(([re]) => re.test(r));
  return m ? { label: m[1], group: m[2] } : { label: r ? 'Dev' : 'Agent', group: 'dev' };
}
/** Les places de l'équipe du projet (teamModel, calculé une fois): runId → la place de sa session, ou de sa chaîne (ses reprises
 *  gardent la place de la session d'origine); null quand elle n'en a plus. */
function slots(project) {
  const agents = teamModel(project).agents.filter((a) => a.chain); let byId = null;
  return (runId) => {
    if (!runId) return null;
    const a = agents.find((x) => x.run.id === runId || x.chain.root.id === runId); if (a) return a;
    byId ||= new Map(knownRuns().map((r) => [r.id, r]));
    let x = byId.get(runId);
    for (let i = 0; x && x.parentRunId && byId.has(x.parentRunId) && i < 100; i++) x = byId.get(x.parentRunId);
    return x ? agents.find((y) => y.chain.root.id === x.id) || null : null;
  };
}
/** « au manager », « à Dev 4 »: à qui part un message, nommé par sa place. */
const toSlot = (label) => (label === 'Manager' ? 'au manager' : label === 'Sécurité' ? 'à l\'agent sécurité' : `à ${label}`);
/** Le libellé du hub (« Envoyer à Dev 2 », « Répondre au manager », « … (le workflow reprend) »). Un dev d'équipe y porte le
 *  numéro du hub: remplacé par le nom de l'agent visé (s.runId), sa place (« Envoyer à Dev 4 »), sinon « au dev ». Les rôles
 *  (« au manager », « au dev ») ne désignent personne d'autre: gardés tels quels. */
function sendLabel(s, slotOf) {
  const hub = String((s && s.label) || '');
  const m = /^(Envoyer|Répondre)\s+(à Dev \d+)(\s*\([^)]*\))?$/.exec(hub); if (!m) return hub;
  const a = slotOf ? slotOf(s.runId) : null;
  return `${m[1]} ${a ? toSlot(a.label) : 'au dev'}${m[3] || ''}`;
}
/** La fusion des branches d'une équipe: le hub la fait (un script), ce n'est pas un agent (pas de place, pas de console). */
function isMerge(l) {
  const r = l && l.runId ? ((S.state && S.state.runs) || []).find((x) => x.id === l.runId) : null;
  return r ? !!r.merge : !!l && l.role === 'merge';
}
/** Qui travaille sur la tâche: la place de l'équipe (Dev 1, Testeur 1…), son serveur et ce qu'il fait. */
export function workerOf(t) {
  const l = t.live; if (!l || !l.runId || isMerge(l)) return null;
  const a = slots(t.project)(l.runId); const n = a ? null : roleName(l.role);
  const run = a ? a.run : ((S.state && S.state.runs) || []).find((r) => r.id === l.runId);
  return { label: a ? a.label : n.label, group: a ? a.group : n.group, node: l.nodeId, wait: l.runState === 'waiting_human', act: run ? activityOf(run) : null, runId: l.runId, slot: a };
}
/** Toute l'équipe d'une tâche: les places dont la session en cours sert son workflow (manager, devs, testeur…). Une discussion
 *  avec un agent (sa console) n'est pas le travail de la tâche, comme pour le hub; l'application de test non plus (elle
 *  tourne pour toi: le panneau la montre à part, « Application prête à tester »). */
export function workersOf(t) {
  // le hub compte les sessions qui travaillent pour son workflow: aucune (relecture, fini…), la liste du navigateur, parfois en
  // retard d'un rafraîchissement, ne fait pas revenir un agent qui a déjà fini
  if (!t.parentId && t.live && t.live.active === 0) return [];
  if (!t.parentId && t.pipelineRunId) {
    const out = teamModel(t.project).agents.filter((a) => a.run && !a.run.chat && !a.run.preview && a.run.pipelineRunId === t.pipelineRunId && LIVE_ST.includes(a.run.state))
      .map((a) => ({ label: a.label, group: a.group, node: a.run.nodeId, wait: a.run.state === 'waiting_human', act: activityOf(a.run), runId: a.run.id, slot: a }));
    if (out.length) return out;
  }
  const w = workerOf(t); return w ? [w] : [];
}
/** L'application de test de la relecture (session « preview » du workflow de la tâche), si elle tourne. */
function previewOf(t) {
  if (!t.pipelineRunId) return null;
  const a = teamModel(t.project).agents.find((x) => x.run && x.run.preview && x.run.pipelineRunId === t.pipelineRunId && LIVE_ST.includes(x.run.state));
  return a ? { run: a.run, slot: a } : null;
}
const avIcon = (w) => icon(w.slot && w.slot.key.startsWith('mgr') ? 'person' : (GROUPS[w.group] || GROUPS.dev).icon, 'xs');
const avatar = (w) => h('span', { class: `tk-av tc-${w.group}`, 'aria-hidden': 'true' }, avIcon(w));
const namesOf = (ws) => (ws.length > 2 ? `${ws[0].label} +${ws.length - 1}` : ws.map((x) => x.label).join(', '));

// ---------- texte mis en forme (description, commentaires): jamais de HTML, seulement des nœuds ----------
const link = (href, text) => h('a', { href, text, target: '_blank', rel: 'noopener noreferrer' });
const INLINE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`)\]]*[^\s<>"'`)\].,;:!?])|(^|[\s(])[*_]([^*_\n]+)[*_](?=$|[\s).,;:!?])/g;
function inline(text) {
  const s = String(text); const out = []; let last = 0; let m;
  INLINE.lastIndex = 0;
  while ((m = INLINE.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    if (m[1] !== undefined) out.push(h('code', { text: m[1] }));
    else if (m[2] !== undefined) out.push(h('strong', { text: m[2] }));
    else if (m[3] !== undefined) out.push(link(m[4], m[3]));
    else if (m[5] !== undefined) out.push(link(m[5], m[5]));
    else { if (m[6]) out.push(m[6]); out.push(h('em', { text: m[7] })); }
    last = INLINE.lastIndex;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}
/** Markdown simple: paragraphes (retours à la ligne gardés), listes, titres, citations, blocs de code, `code`, gras, liens. */
function mdView(src) {
  const out = []; let para = null; let list = null; let quote = null; let code = null;
  for (const raw of String(src || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (code) { if (/^\s*```/.test(raw)) { out.push(h('pre', {}, h('code', { text: code.join('\n') }))); code = null; } else code.push(raw); continue; }
    if (/^\s*```/.test(raw)) { para = list = quote = null; code = []; continue; }
    const line = raw.trimEnd(); let m;
    if (!line.trim()) { para = list = quote = null; continue; }
    if ((m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line))) { para = list = quote = null; out.push(h(m[1].length <= 2 ? 'h4' : 'h5', {}, inline(m[2]))); continue; }
    if ((m = /^\s*([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line))) {
      const ordered = /\d/.test(m[1]); para = quote = null;
      if (!list || list.ordered !== ordered) {
        list = { ordered, el: h(ordered ? 'ol' : 'ul', {}) };
        if (ordered && parseInt(m[1], 10) > 1) list.el.setAttribute('start', String(parseInt(m[1], 10)));
        out.push(list.el);
      }
      list.el.append(h('li', {}, inline(m[2]))); continue;
    }
    if (list && /^\s{2,}\S/.test(raw)) { list.el.lastElementChild.append(' ', ...inline(line.trim())); continue; }
    if ((m = /^\s*>\s?(.*)$/.exec(line))) {
      para = list = null;
      if (!quote) { quote = h('blockquote', {}); out.push(quote); } else quote.append(h('br'));
      quote.append(...inline(m[1])); continue;
    }
    list = quote = null;
    if (!para) { para = h('p', {}); out.push(para); } else para.append(h('br'));
    para.append(...inline(line));
  }
  if (code) out.push(h('pre', {}, h('code', { text: code.join('\n') })));
  return out;
}

// ---------- menus (statut, priorité, « ⋯ »): un bouton et une liste, au clavier comme à la souris ----------
let menuOpen = null;            // { el, btn, close }
let menuUid = 0;
const menuAfter = new Map();    // ce qui attend qu'un menu se ferme: une partie du panneau qui ne s'est pas redessinée sous lui
function closeMenu() { if (menuOpen) menuOpen.close(false); }
/** fn juste après la fermeture du menu ouvert (une par clé: la dernière demandée). */
const whenMenuClosed = (key, fn) => { menuAfter.set(key, fn); };
/** items: { label, icon, hint, radio, on, danger, why, run } | '-' (séparateur) | { head } (titre d'un groupe) | null (sauté). */
function openMenu(btn0, list, label) {
  closeMenu();
  let btn = btn0;                 // son bouton: le même tant que rien ne le redessine (rebind: son remplaçant)
  const clean = []; for (const it of list) { if (!it) continue; if (it === '-' && (!clean.length || clean[clean.length - 1] === '-')) continue; clean.push(it); }
  while (clean[clean.length - 1] === '-') clean.pop();
  const el = h('div', { class: 'tm', role: 'menu', id: `tm-${++menuUid}`, 'aria-label': label || null });
  const entries = [];
  for (const it of clean) {
    if (it === '-') { el.append(h('div', { class: 'tm-sep', role: 'separator' })); continue; }
    if (it.head) { el.append(h('div', { class: 'tm-h', role: 'presentation', text: it.head })); continue; }
    const b = h('button', { type: 'button', role: it.radio ? 'menuitemradio' : 'menuitem', tabindex: '-1', class: `tm-i${it.danger ? ' danger' : ''}${it.on ? ' on' : ''}`,
      'aria-checked': it.radio ? String(!!it.on) : null, 'aria-disabled': it.why ? 'true' : null, title: it.why || it.title || null },
    it.icon || null, h('span', { class: 'tm-t', text: it.label }), it.hint ? h('span', { class: 'tm-k', text: it.hint }) : null, it.radio && it.on ? icon('check', 'xs tm-on') : null);
    b.addEventListener('click', (e) => { e.preventDefault(); if (it.why) { toast(it.why); return; } close(true); if (it.run) it.run(); });
    entries.push(b); el.append(b);
  }
  const onKey = (e) => {
    const i = entries.indexOf(document.activeElement); const n = entries.length;
    if (e.key === 'ArrowDown') { e.preventDefault(); entries[(i + 1) % n].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); entries[(i - 1 + n) % n].focus(); }
    else if (e.key === 'Home') { e.preventDefault(); entries[0].focus(); }
    else if (e.key === 'End') { e.preventDefault(); entries[n - 1].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }   // Échap ferme le menu, pas le tiroir
    else if (e.key === 'Tab') { e.preventDefault(); close(true); }
    else if (e.key.length === 1 && /\S/.test(e.key)) {
      const k = e.key.toLowerCase(); const j = [...entries.slice(i + 1), ...entries.slice(0, i + 1)].find((x) => x.textContent.trim().toLowerCase().startsWith(k));
      if (j) j.focus();
    }
  };
  const onDown = (e) => { if (!el.contains(e.target) && !btn.contains(e.target)) close(false); };
  // Ce qui défile sans emporter le bouton (l'activité qui descend jusqu'au dernier message, le tableau redessiné derrière le
  // tiroir qui remet ses colonnes en place…) ne touche pas au menu: un rafraîchissement en direct ne le ferme jamais. Quand le
  // bouton défile (la molette sur le panneau), le menu le suit, et se ferme en rendant le focus au bouton s'il sort de la vue.
  const onScroll = (e) => { const s = e.target; if (!s || el.contains(s) || typeof s.contains !== 'function' || !s.contains(btn)) return; follow(s); };
  const onResize = () => follow(null);
  // son bouton a quitté la page (le tiroir fermé ou remplacé par un autre panneau, la tâche supprimée ailleurs): le menu part
  // avec lui, il ne reste jamais seul à flotter (un redessin qui garde le menu lui donne d'abord son nouveau bouton: rebind)
  const gone = new MutationObserver(() => { if (!btn.isConnected) close(false); });
  /** Sous le bouton, sinon au-dessus; jamais hors de l'écran. */
  function position() {
    const r = btn.getBoundingClientRect(); const w = el.offsetWidth; const ht = el.offsetHeight;
    let top = r.bottom + 4; if (top + ht > window.innerHeight - 8 && r.top - ht - 4 > 8) top = r.top - ht - 4;
    el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`; el.style.top = `${Math.max(8, top)}px`;
  }
  function follow(scroller) {
    if (!btn.isConnected) { close(false); return; }
    const r = btn.getBoundingClientRect();
    const v = scroller && scroller.nodeType === 1 ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    if (r.bottom <= Math.max(0, v.top) || r.top >= Math.min(window.innerHeight, v.bottom)) { close(true); return; }
    position();
  }
  function close(refocus) {
    if (!menuOpen || menuOpen.el !== el) return;
    menuOpen = null; gone.disconnect(); el.remove(); btn.setAttribute('aria-expanded', 'false'); btn.removeAttribute('aria-controls');
    document.removeEventListener('pointerdown', onDown, true); window.removeEventListener('scroll', onScroll, true); window.removeEventListener('resize', onResize);
    if (refocus && btn.isConnected) btn.focus({ preventScroll: true });
    // ce qui attendait la fermeture (une partie du panneau à redessiner) vient juste après: l'action choisie part d'abord
    if (menuAfter.size) { const fns = [...menuAfter.values()]; menuAfter.clear(); setTimeout(() => { for (const fn of fns) { try { fn(); } catch (err) { console.error(err); } } }, 0); }
  }
  /** La liste autour du bouton s'est redessinée (un nouveau commentaire): le menu, et le focus qui y est, restent; ils passent
   *  au bouton qui remplace le sien (le même commentaire). scroller: ce qui le fait défiler (il doit y rester visible). */
  function rebind(nb, scroller) {
    if (!menuOpen || menuOpen.el !== el || !nb || nb === btn) return;
    btn.setAttribute('aria-expanded', 'false'); btn.removeAttribute('aria-controls');
    btn = nb; btn.setAttribute('aria-expanded', 'true'); btn.setAttribute('aria-controls', el.id);
    follow(scroller || null);
  }
  el.addEventListener('keydown', onKey);
  document.body.append(el);
  position();
  btn.setAttribute('aria-expanded', 'true'); btn.setAttribute('aria-controls', el.id);
  document.addEventListener('pointerdown', onDown, true); window.addEventListener('scroll', onScroll, true); window.addEventListener('resize', onResize);
  gone.observe(document.body, { childList: true, subtree: true });
  menuOpen = { el, get btn() { return btn; }, close, rebind };
  (entries.find((x) => x.classList.contains('on')) || entries[0])?.focus({ preventScroll: true });
}
/** Bouton qui ouvre un menu (items: tableau ou fonction qui le construit à l'ouverture). */
function menuBtn(props, kids, list, label) {
  const b = h('button', { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', ...props }, kids);
  b.addEventListener('click', () => { if (menuOpen && menuOpen.btn === b) { closeMenu(); return; } openMenu(b, typeof list === 'function' ? list() : list, label); });
  b.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!menuOpen || menuOpen.btn !== b) b.click(); } });
  return b;
}

// ---------- cartes ----------
// Couvertures: chargées quand elles approchent de l'écran. Sans jeton, <img loading="lazy"> s'en charge. Avec un jeton (une
// <img src> ne peut pas l'envoyer), shotImg télécharge l'image tout de suite: la carte attend d'approcher de l'écran, ou de la
// partie visible de sa colonne, pour la demander. Une couverture déjà demandée revient tout de suite (shotImg la garde).
const COVERS = { seen: new Set(), wait: new Set(), io: null, sweep: 0 };
function coverReal(url) {
  const img = shotImg(url, '', 'tk-cover-img'); img.setAttribute('draggable', 'false');
  img.addEventListener('error', () => img.classList.add('broken'));      // image partie: la couverture reste grise, sans icône cassée
  return img;
}
function coverImg(url) {
  if (!token() || COVERS.seen.has(url) || typeof IntersectionObserver !== 'function') { COVERS.seen.add(url); return coverReal(url); }
  const img = h('img', { class: 'tk-cover-img', alt: '', loading: 'lazy', draggable: 'false', 'data-cover': url });
  COVERS.io ||= new IntersectionObserver((es) => {
    for (const e of es) {
      if (!e.isIntersecting || !e.target.isConnected) continue;
      COVERS.io.unobserve(e.target); COVERS.wait.delete(e.target);
      const u = e.target.getAttribute('data-cover'); COVERS.seen.add(u); e.target.replaceWith(coverReal(u));
    }
  }, { rootMargin: '300px', scrollMargin: '300px' });                 // scrollMargin: aussi un peu sous le bas visible d'une colonne
  COVERS.io.observe(img); COVERS.wait.add(img);
  // un tableau redessiné remplace ses cartes: celles qui ne sont plus affichées ne sont plus surveillées
  if (!COVERS.sweep) COVERS.sweep = setTimeout(() => { COVERS.sweep = 0; for (const x of COVERS.wait) if (!x.isConnected) { COVERS.io.unobserve(x); COVERS.wait.delete(x); } }, 0);
  return img;
}

/** Une carte de tâche (tableau et cockpit). compact: le petit tableau du cockpit (pas de couverture). */
export function taskCard(t, { compact = false, drag = true } = {}) {
  const ws = workersOf(t); const w = ws[0]; const wait = ws.some((x) => x.wait);
  const nAtt = Array.isArray(t.attachments) ? t.attachments.length : 0; const nCom = Number(t.commentCount) || 0;
  const prio = t.priority && t.priority !== 'none' && PRIO[t.priority] ? t.priority : null;
  const blocked = t.blocked && t.status !== 'done' ? t.blocked : '';
  const cover = !compact && t.cover ? t.cover : '';
  const open = () => { if (justDragged()) return; S.hooks.openDrawer({ type: 'task', id: t.id }); };
  const el = h('article', { class: `tk${w ? ` live tc-${w.group}` : ''}${wait ? ' attn' : ''}${blocked ? ' blocked' : ''}${cover ? ' has-cover' : ''}`, 'data-task': t.id, tabindex: '0',
    role: 'button', 'aria-describedby': 'tk-kbd-help', 'aria-label': `${t.key} ${t.title}${wait ? ' (t\'attend)' : ''}`,
    onclick: open,
    onkeydown: (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.altKey) { e.preventDefault(); S.hooks.openDrawer({ type: 'task', id: t.id }); return; }
      // le clavier fait ce que fait la souris en glissant la carte
      const mv = e.altKey && { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (mv) { e.preventDefault(); moveTask(t, ...mv, !!e.currentTarget.closest('.mb')); return; }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !t.parentId && e.target === e.currentTarget) { e.preventDefault(); deleteTask(t); }
    } },
  cover ? h('div', { class: 'tk-cover', 'aria-hidden': 'true' }, coverImg(cover)) : null,
  h('div', { class: 'tk-top' }, h('span', { class: 'tk-key', text: t.key }), h('span', { class: 'grow' }),
    t.ext ? h('span', { class: 'bdg outline', text: t.ext.source || 'externe', title: 'Tâche venue d\'un outil externe' }) : null,
    t.children ? h('span', { class: 'tk-sub', title: 'Sous-tâches de l\'équipe' }, icon('check', 'xs'), `${t.children.done}/${t.children.total}`) : null,
    compact || t.parentId ? null : trashBtn(t)),
  h('div', { class: 'tk-title', text: t.title }),
  blocked ? h('div', { class: 'tk-blocked' }, icon('x', 'xs'), h('span', { text: blocked })) : null,
  !compact && ws.length === 1 && (w.node || (w.act && w.act.text)) ? h('div', { class: 'tk-act', title: `${w.label}${w.node ? ` sur ${w.node}` : ''}${w.act && w.act.text ? ` — ${w.act.text}` : ''}` },
    [w.node, w.act && w.act.text].filter(Boolean).join(' · ')) : null,
  metaRow(t, ws, { nAtt, nCom, prio, compact }),
  !compact && (t.branch || t.pipeline) ? h('div', { class: 'tk-foot' },
    t.branch ? h('span', { class: 'tk-br', title: t.branch }, icon('branch', 'xs'), h('span', { text: t.branch })) : null,
    t.pipeline ? h('span', { class: 'tk-wf', title: `Workflow ${t.pipeline}` }, icon('merge', 'xs'), h('span', { text: wfName(t.pipeline) })) : null) : null);
  if (drag) dragSource(el, t);
  return el;
}
/** La corbeille d'une carte (au survol; toujours là au doigt): elle n'ouvre pas la tâche et ne prend pas la carte. */
function trashBtn(t) {
  const stop = (e) => e.stopPropagation();
  return h('button', { type: 'button', class: 'ghost tk-del', tabindex: '-1', 'data-key': `tk-del-${t.id}`, title: 'Supprimer la tâche', 'aria-label': `Supprimer ${t.key}`, onpointerdown: stop, onkeydown: stop,
    onclick: (e) => { stop(e); if (!justDragged()) deleteTask(t); } }, icon('trash', 'xs'));
}
/** Repères d'une carte: ≡ description, trombone, bulles, drapeau de priorité, et l'agent au travail (point vivant). */
function metaRow(t, ws, { nAtt, nCom, prio, compact }) {
  const wait = ws.some((x) => x.wait);
  const marks = [
    String(t.description || '').trim() ? h('span', { class: 'tk-m', title: 'Cette tâche a une description' }, icon('lines', 'xs'), h('span', { class: 'sr-only', text: 'avec description' })) : null,
    nAtt ? h('span', { class: 'tk-m', title: plural(nAtt, 'pièce jointe', 'pièces jointes') }, icon('paperclip', 'xs'), h('span', { text: String(nAtt) }), h('span', { class: 'sr-only', text: nAtt > 1 ? ' pièces jointes' : ' pièce jointe' })) : null,
    nCom ? h('span', { class: 'tk-m', title: plural(nCom, 'commentaire', 'commentaires') }, icon('comment', 'xs'), h('span', { text: String(nCom) }), h('span', { class: 'sr-only', text: nCom > 1 ? ' commentaires' : ' commentaire' })) : null,
    prio ? h('span', { class: `tk-m tk-flag p-${prio}`, title: `Priorité ${PRIO[prio].toLowerCase()}` }, icon('flag', 'xs'), compact ? h('span', { class: 'sr-only', text: `priorité ${PRIO[prio].toLowerCase()}` }) : h('span', { text: PRIO[prio] })) : null,
  ].filter(Boolean);
  const who = ws.length ? h('span', { class: 'tk-who', title: ws.map((x) => `${x.label}${x.node ? ` sur ${x.node}` : ''}${x.act && x.act.text ? ` — ${x.act.text}` : ''}`).join('\n') },
    h('span', { class: 'tk-avs' }, ws.slice(0, 3).map((x) => avatar(x))), h('b', { text: namesOf(ws) }), h('span', { class: `tk-dot ${wait ? 'wait' : 'work'}`, 'aria-hidden': 'true' })) : null;
  return marks.length || who ? h('div', { class: 'tk-meta' }, marks, h('span', { class: 'grow' }), who) : null;
}

// ---------- glisser une carte: souris, stylet ou doigt (appui long), même code sur les deux tableaux ----------
// Pas de glisser natif HTML5 (il ne marche pas au doigt): des événements « pointer ». Une ombre de la carte suit le pointeur,
// une ligne montre où elle tombera; pendant ce temps aucun tableau n'est redessiné (S.tkDragging).
const DRAG = { pending: null, cur: null, on: false, endedAt: 0, missed: false };
const justDragged = () => Date.now() - DRAG.endedAt < 400;
function dragSource(card, t) {
  card.addEventListener('pointerdown', (e) => downOn(e, card, t));
  // au doigt, une fois la carte prise, la page ne défile plus sous elle
  card.addEventListener('touchmove', (e) => { if (DRAG.on) e.preventDefault(); }, { passive: false });
  card.addEventListener('contextmenu', (e) => { if (DRAG.on || (DRAG.pending && DRAG.pending.touch)) e.preventDefault(); });
  card.addEventListener('dragstart', (e) => e.preventDefault());
}
function downOn(e, card, t) {
  if (DRAG.pending || DRAG.on) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const board = card.closest('.mb, .kanban'); if (!board) return;
  const P = { id: e.pointerId, x: e.clientX, y: e.clientY, card, t, board, touch: e.pointerType === 'touch', timer: 0, raf: 0,
    origPrev: sib(card, 'previousElementSibling'), origNext: sib(card, 'nextElementSibling') };
  DRAG.pending = P; S.tkDragging = true;
  // au doigt: un appui long (sans bouger) prend la carte; bouger avant, c'est faire défiler la colonne
  if (P.touch) P.timer = setTimeout(() => { if (DRAG.pending === P) start(P, P.x, P.y); }, 260);
  window.addEventListener('pointermove', onMove, true); window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onCancel, true); window.addEventListener('keydown', onKey, true);
}
const sib = (el, dir) => { let x = el && el[dir]; while (x && (x.classList.contains('dragging') || x.classList.contains('tk-drop'))) x = x[dir]; return x && x.classList.contains('tk') ? x.dataset.task : null; };
function onMove(e) {
  const P = DRAG.cur || DRAG.pending; if (!P || e.pointerId !== P.id) return;
  if (DRAG.on) { e.preventDefault(); track(e.clientX, e.clientY); return; }
  const d = Math.hypot(e.clientX - P.x, e.clientY - P.y);
  if (P.touch) { if (d > 10) end(P); return; }
  if (d >= 5) start(P, e.clientX, e.clientY);
}
function onUp(e) {
  const P = DRAG.cur || DRAG.pending; if (!P || e.pointerId !== P.id) return;
  if (DRAG.on) { e.preventDefault(); if (e.clientX || e.clientY) track(e.clientX, e.clientY); drop(P); } else end(P);
}
function onCancel(e) { const P = DRAG.cur || DRAG.pending; if (P && e.pointerId === P.id) end(P); }
function onKey(e) { const P = DRAG.cur; if (P && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end(P); toast('Déplacement annulé.'); } }
function start(P, x, y) {
  clearTimeout(P.timer); DRAG.pending = null; DRAG.cur = P; DRAG.on = true; S.tkDragging = true;
  const r = P.card.getBoundingClientRect();
  P.dx = Math.min(Math.max(P.x - r.left, 0), r.width); P.dy = Math.min(Math.max(P.y - r.top, 0), r.height);
  const g = P.card.cloneNode(true);
  g.classList.add('tk-ghost'); g.classList.toggle('mini', P.board.classList.contains('mb')); g.classList.remove('dragging');
  for (const a of ['data-task', 'tabindex', 'id', 'role', 'aria-describedby', 'aria-label']) g.removeAttribute(a);
  g.setAttribute('aria-hidden', 'true'); g.style.width = `${r.width}px`;
  document.body.append(g); P.ghost = g;
  P.card.classList.add('dragging'); document.body.classList.add('tk-dragging');
  P.line = h('div', { class: 'tk-drop', 'aria-hidden': 'true' });
  P.hs = hScroller(P.board);
  try { P.card.setPointerCapture(P.id); } catch { /* pointeur simulé: rien à capturer */ }
  if (P.touch && navigator.vibrate) try { navigator.vibrate(8); } catch { /* pas de vibreur */ }
  track(x, y);
}
function track(x, y) {
  const P = DRAG.cur; if (!P) return;
  P.lx = x; P.ly = y;
  P.ghost.style.left = `${x - P.dx}px`; P.ghost.style.top = `${y - P.dy}px`;
  place(P, x, y);
  // près du bord d'une colonne (ou du tableau qui défile de côté): on la fait défiler
  const list = P.tgt && !P.tgt.fold ? P.tgt.el : null; let vy = 0; let vx = 0;
  if (list) { const r = list.getBoundingClientRect(); if (y < r.top + 36) vy = -Math.ceil((r.top + 36 - y) / 4); else if (y > r.bottom - 36) vy = Math.ceil((y - r.bottom + 36) / 4); }
  if (P.hs) { const r = P.hs.getBoundingClientRect(); if (x < r.left + 40) vx = -Math.ceil((r.left + 40 - x) / 4); else if (x > r.right - 40) vx = Math.ceil((x - r.right + 40) / 4); }
  P.vx = vx; P.vy = vy; P.scrollEl = list;
  if ((vx || vy) && !P.raf) {
    const step = () => {
      P.raf = 0; if (DRAG.cur !== P || (!P.vx && !P.vy)) return;
      if (P.vy && P.scrollEl) P.scrollEl.scrollTop += P.vy;
      if (P.vx && P.hs) P.hs.scrollLeft += P.vx;
      place(P, P.lx, P.ly); P.raf = requestAnimationFrame(step);
    };
    P.raf = requestAnimationFrame(step);
  }
}
/** Ce qui fait défiler le tableau de côté: le grand tableau lui-même, ou le panneau du cockpit autour du petit. */
function hScroller(board) {
  for (let el = board; el && el !== document.body; el = el.parentElement) {
    const ox = getComputedStyle(el).overflowX;
    if ((ox === 'auto' || ox === 'scroll') && el.scrollWidth > el.clientWidth + 1) return el;
  }
  return null;
}
/** La colonne sous le pointeur, et la ligne de dépôt avant la première carte dont le milieu est plus bas que lui. */
function place(P, x, y) {
  // ce qui est sous le pointeur, sans ce qui flotte par-dessus un moment (message, alertes) ni l'ombre de la carte
  const hit = document.elementsFromPoint(x, y).find((el) => !el.closest('#toast, #notifs, .tk-ghost'));
  let tgt = null;
  if (hit && P.board.contains(hit)) {
    const fold = hit.closest('.kb-fold, button.mb-col.done');
    if (fold) tgt = { status: 'done', el: fold, fold: true };
    else { const col = hit.closest('.kb-col, .mb-col'); const list = col && col.querySelector('.kb-list, .mb-list'); if (list) tgt = { status: col.dataset.status, el: list }; }
  }
  if (P.tgt && (!tgt || tgt.el !== P.tgt.el)) P.tgt.el.classList.remove('over');
  P.tgt = tgt;
  if (!tgt) { P.line.remove(); return; }
  tgt.el.classList.add('over');
  if (tgt.fold) { P.line.remove(); return; }
  const cards = [...tgt.el.children].filter((c) => c.classList.contains('tk') && !c.classList.contains('dragging'));
  const next = cards.find((c) => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
  if (next) { if (P.line.nextElementSibling !== next) tgt.el.insertBefore(P.line, next); return; }
  const last = cards[cards.length - 1] || tgt.el.querySelector(':scope > .tk-new-in');
  if (last) { if (last.nextElementSibling !== P.line) last.after(P.line); } else if (tgt.el.firstElementChild !== P.line) tgt.el.prepend(P.line);
}
/** Fin du geste: tout redevient comme avant (le tableau se redessine ensuite s'il a manqué quelque chose). */
function end(P) {
  clearTimeout(P.timer); if (P.raf) cancelAnimationFrame(P.raf);
  window.removeEventListener('pointermove', onMove, true); window.removeEventListener('pointerup', onUp, true);
  window.removeEventListener('pointercancel', onCancel, true); window.removeEventListener('keydown', onKey, true);
  const was = DRAG.on;
  DRAG.pending = null; DRAG.cur = null; DRAG.on = false; S.tkDragging = false;
  if (P.ghost) P.ghost.remove(); if (P.line) P.line.remove(); if (P.tgt) P.tgt.el.classList.remove('over');
  P.card.classList.remove('dragging'); document.body.classList.remove('tk-dragging');
  try { P.card.releasePointerCapture(P.id); } catch { /* déjà relâché */ }
  if (was) DRAG.endedAt = Date.now();
  // redessin manqué pendant le geste: après le clic (un simple clic ouvre la tâche, sa carte doit encore être là)
  if (was || DRAG.missed) { DRAG.missed = false; setTimeout(() => S.hooks.render(), 0); }
}
function drop(P) {
  const tgt = P.tgt; const prev = P.line.isConnected ? sib(P.line, 'previousElementSibling') : null; const next = P.line.isConnected ? sib(P.line, 'nextElementSibling') : null;
  end(P);
  if (!tgt) return;
  const t = items().find((x) => x.id === P.t.id) || P.t;
  const mini = P.board.classList.contains('mb');
  const sts = tgt.fold ? ['done'] : mini ? (MINI.find((c) => c.id === tgt.status) || { st: [tgt.status] }).st : [tgt.status];
  const status = sts.includes(t.status) ? t.status : sts[0];
  // posée à sa place d'origine: rien à faire
  if (status === t.status && (tgt.fold || (prev === P.origPrev && next === P.origNext))) return;
  const col = items().filter((x) => !x.parentId && x.id !== t.id && sts.includes(x.status)).sort(byPos);
  let position;
  if (tgt.fold) position = col.length ? col[0].position - 1 : 0;
  else {
    let a = prev ? col.find((x) => x.id === prev) || null : null; let b;
    if (a) b = col[col.indexOf(a) + 1] || null;
    else { b = next ? col.find((x) => x.id === next) || null : col[0] || null; a = b ? col[col.indexOf(b) - 1] || null : null; }
    position = a && b ? (a.position + b.position) / 2 : a ? a.position + 1 : b ? b.position - 1 : 0;
  }
  requestMove(t, status, position, { via: 'drag' });
}

// ---------- supprimer une tâche: la fenêtre dit ce qui part (workflow, branches, travail pas fusionné) avant de supprimer ----------
/** Un clic sur la corbeille (fiche, menu « ⋯ », carte) ou la touche Suppr sur une carte. */
export function deleteTask(t) {
  if (follows(t)) { toast('Sous-tâche d\'une équipe : elle suit le workflow de sa tâche.'); return; }
  const st = { closed: false, busy: false, plan: null, err: '', branches: true };
  const body = h('div', { class: 'pdel-body' }); const foot = h('div', { class: 'row end pdel-foot' }); const live = h('div', { class: 'sr-only', 'aria-live': 'polite' });
  const close = showModal(h('div', { class: 'modal-card pdel tdel' },
    h('h3', {}, h('span', { class: 'pdel-ic', 'aria-hidden': 'true' }, icon('trash', 'xs')), h('span', {}, 'Supprimer ', h('b', { class: 'pdel-name', text: t.key }), ' ?')), body, live, foot), () => { st.closed = true; });
  const cancel = h('button', { id: 'confirm-cancel', text: 'Annuler', onclick: () => close() });
  const go = h('button', { id: 'confirm-ok', class: 'primary danger solid', onclick: () => remove() });
  const subs = () => items().filter((x) => x.parentId === t.id);
  const active = () => (st.plan ? ['running', 'waiting', 'stuck'].includes(st.plan.state) || st.plan.working > 0 : wfActive(t));
  const label = () => fill(go, icon('trash', 'xs'), st.busy ? 'Suppression…' : active() ? 'Arrêter et supprimer' : 'Supprimer');
  const sum = (b, k) => b.repos.reduce((n, r) => n + (Number(r[k]) || 0), 0);
  /** Ce qu'une branche emporte: son travail pas encore fusionné, ou rien. */
  const loss = (b) => lossText(sum(b, 'commits'), sum(b, 'dirty'), b.repos.some((r) => r.pr === 'merged'));
  const row = (ic, b, sub, bad) => h('li', {}, icon(ic, 'xs'), h('div', { class: 'pdel-li' }, h('span', { class: 'tdel-br', text: b.branch }), h('span', { class: `pdel-sub${bad ? ' bad' : ''}` }, sub)));
  function branchPart() {
    if (!st.plan && !st.err) return h('div', { class: 'pdel-load' }, h('span', { class: 'pdel-spin', 'aria-hidden': 'true' }), 'Je regarde ce que contient sa branche…');
    if (st.err) return h('div', { class: 'pdel-err' }, h('b', { text: 'Branche pas vérifiée : ' }), `${st.err}. Si tu supprimes la tâche, sa branche reste.`);
    const goes = st.plan.branches.filter((b) => !b.why); const stays = st.plan.branches.filter((b) => b.why);
    const box = h('input', { type: 'checkbox', id: 'tdel-branches', checked: st.branches || null, onchange: (e) => { st.branches = e.target.checked; } });
    const linkOf = (b) => { const r = b.repos.find((x) => x.url && ['open', 'target'].includes(x.pr)); return r ? h('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer', text: 'Voir la pull request' }) : null; };
    return [
      goes.length ? h('section', { class: 'pdel-sec gone' },
        h('label', { class: 'tdel-check', for: 'tdel-branches' }, box, h('b', { text: goes.length > 1 ? `Supprimer aussi ses ${goes.length} branches` : 'Supprimer aussi sa branche' })),
        h('ul', { class: 'pdel-list' }, goes.map((b) => { const l = loss(b); return row('branch', b, l.text, l.bad); }))) : null,
      stays.length ? h('section', { class: 'pdel-sec keep' }, h('h4', { text: stays.length > 1 ? 'Branches gardées' : 'Branche gardée' }),
        h('ul', { class: 'pdel-list' }, stays.map((b) => { const a = linkOf(b); return row('branch', b, [cap(b.why), '. ', a]); }))) : null,
      goes.length && st.plan.missed.length ? h('p', { class: 'pdel-lead', text: `${st.plan.missed.join(', ')} ne répond pas : une copie de la branche peut y rester.` }) : null,
    ];
  }
  function paint() {
    if (st.closed) return;
    const n = subs().length;
    fill(body, h('p', { class: 'tdel-title', text: t.title }),
      h('p', { class: 'pdel-lead', text: `La tâche${n > 1 ? `, ses ${n} sous-tâches` : n ? ', sa sous-tâche' : ''}, ses commentaires et ses pièces jointes disparaissent pour de bon.${active() ? ' Son workflow s\'arrête, et ses agents aussi.' : ''}` }),
      branchPart());
    label(); go.disabled = st.busy || (!st.plan && !st.err);
  }
  async function remove() {
    if (st.busy) return; st.busy = true; paint(); live.textContent = 'Suppression en cours';
    const box = $('#tdel-branches'); if (box) box.disabled = true;
    const want = !st.err && st.branches && !!st.plan;
    try {
      // sa fiche se ferme d'abord: le tableau perd la tâche avant la fin (ses branches partent ensuite), elle relirait une tâche partie
      const d = S.drawer; if (d && d.type === 'task' && [t.id, ...subs().map((k) => k.id)].includes(d.id)) S.hooks.closeDrawer();
      const r = await api(`/api/tasks/${t.id}?stop=1${want ? '&branches=1' : ''}`, 'DELETE');
      const kept = r.branches.filter((b) => !b.deleted); const gone = r.branches.length - kept.length; const left = [...new Set(r.branches.flatMap((b) => (b.deleted ? b.left : [])))];
      toast([`${t.key} supprimée${gone ? (gone > 1 ? `, ses ${gone} branches aussi` : ', sa branche aussi') : ''}.`, kept.length ? `Branche gardée : ${kept[0].why}.` : '', left.length ? `Une copie peut rester sur ${left.join(', ')}.` : ''].filter(Boolean).join(' '));
      close();
      await loadTasks(t.project).catch(() => {}); S.hooks.render(); S.hooks.refresh();
    } catch (e) {
      st.busy = false; if (st.closed) { toast(`${t.key} pas supprimée : ${e.message}`); return; }
      paint(); body.append(h('div', { class: 'pdel-err' }, h('b', { text: 'Pas supprimée : ' }), e.message)); live.textContent = `Pas supprimée : ${e.message}`;
    }
  }
  fill(foot, cancel, go); paint(); cancel.focus();
  api(`/api/tasks/${t.id}/removal`).then((p) => { st.plan = p; }, (e) => { st.err = e.message; }).then(() => { const was = document.activeElement === cancel; paint(); if (was && !st.closed) go.focus(); });
}

// ---------- déplacer une tâche: les mêmes règles partout (glisser, clavier, menu du statut) ----------
/** Déplace une carte au clavier: dCol = colonne voisine (la carte arrive en haut), dPos = une place plus haut ou plus bas.
 *  mini: le petit tableau du cockpit, dont « À vérifier » réunit « En test » et « À relire »: ses voisines (et ses colonnes)
 *  sont celles qu'on y voit, comme à la souris. */
async function moveTask(t, dCol, dPos, mini = false) {
  const cols = mini ? [...MINI.map((c) => c.st), ['done']] : ORDER.map((s) => [s]);
  const ci = cols.findIndex((c) => c.includes(t.status)); if (ci < 0) return;
  const col = (sts) => items().filter((x) => !x.parentId && sts.includes(x.status)).sort(byPos);
  let status = t.status; let position = t.position;
  if (dCol) {
    const i = ci + dCol; if (i < 0 || i >= cols.length) return;
    status = cols[i][0]; const c = col(cols[i]); position = c.length ? c[0].position - 1 : 0;
  } else {
    const c = col(cols[ci]); const i = c.findIndex((x) => x.id === t.id); const j = i + dPos; if (i < 0 || j < 0 || j >= c.length) return;
    const k = j + dPos; position = k < 0 ? c[j].position - 1 : k >= c.length ? c[j].position + 1 : (c[j].position + c[k].position) / 2;
  }
  await requestMove(t, status, position, { via: 'kbd', msg: `${t.key} : ${STATUS_FR[status]}${dPos ? (dPos < 0 ? ', monte d\'une place' : ', descend d\'une place') : ''}.` });
}
/** Un déplacement demandé (via: drag | kbd | menu). Le statut d'une tâche suit son workflow tant qu'il tourne: vers « Terminé »
 *  ou « À faire », on l'arrête d'abord (confirmation); vers une autre colonne, c'est refusé. Déposée sur « En cours » sans
 *  workflow (glisser seulement): on propose de la lancer. Renvoie true si le déplacement a eu lieu. */
async function requestMove(t, status, position, { via = 'drag', msg } = {}) {
  if (status === t.status) return applyMove(t, status, position, { via, msg: via === 'kbd' ? msg : false });
  if (follows(t)) { toast('Sous-tâche d\'une équipe : son statut suit le workflow.'); S.hooks.render(); return false; }
  const pst = t.live && t.live.pipelineState;
  if (['running', 'waiting', 'stuck'].includes(pst)) {
    if (status === 'done' || status === 'todo') {
      const stuck = pst === 'stuck';
      const ok = await confirmDialog({ title: status === 'done' ? `Arrêter le workflow et terminer ${t.key} ?` : `Arrêter le workflow et remettre ${t.key} à faire ?`,
        text: `Le workflow ${wfName(t.pipeline)} ${stuck ? 'est bloqué sur' : 'travaille encore sur'} cette tâche : il s'arrête${stuck ? '' : ', ses agents aussi'}. Ce qui est déjà commité reste dans la branche.`,
        ok: status === 'done' ? 'Arrêter et terminer' : 'Arrêter et remettre à faire', danger: true });
      if (!ok) { S.hooks.render(); return false; }
      try { await api(`/api/pipeline-runs/${t.pipelineRunId}/cancel`, 'POST', {}); }
      catch (e) { toast(`Erreur : ${e.message}`); S.hooks.render(); return false; }
      return applyMove(t, status, position, { via, msg: `${t.key} : workflow arrêté, ${STATUS_FR[status].toLowerCase()}.` });
    }
    if (!stuckOk(pst)) { toast('Le statut suit le workflow en cours.'); S.hooks.render(); return false; }
  }
  if (status === 'doing' && via === 'drag' && !t.parentId && pst !== 'stuck') {
    const wf = defaultWf(t.project);
    if (wf) {
      const c = await launchChoice(t, wf);
      if (!c) { S.hooks.render(); return false; }
      if (c === 'launch' || c === 'fast') return launchMove(t, wf, position, c === 'fast');
    }
  }
  return applyMove(t, status, position, { via, msg });
}
const stuckOk = (pst) => pst === 'stuck';          // bloqué: le hub ne recalcule plus le statut, le déplacer a un sens
async function applyMove(t, status, position, { via, msg } = {}) {
  const old = { status: t.status, position: t.position };
  t.status = status; t.position = position; resort();
  if (via === 'kbd' && status === 'done') S.tkDone = true;           // le focus suit la carte: la colonne se déplie
  S.hooks.render();
  if (msg !== false) toast(msg || `${t.key} : ${STATUS_FR[status]}.`);
  try { await api(`/api/tasks/${t.id}`, 'PATCH', status === old.status ? { position } : { status, position }); return true; }
  catch (err) { Object.assign(t, old); resort(); toast(`Erreur : ${err.message}`); return false; }
  finally { await loadTasks(t.project).catch(() => {}); S.hooks.render(); }
}
async function launchMove(t, wf, position, fast = false) {
  const old = { status: t.status, position: t.position };
  t.status = 'doing'; t.position = position; resort(); S.hooks.render();
  try {
    await api(`/api/tasks/${t.id}/launch`, 'POST', { pipeline: wf, ...(fast ? { fast } : {}) });
    await api(`/api/tasks/${t.id}`, 'PATCH', { position }).catch(() => {});
    toast(fast ? `${t.key} lancée en rapide : un seul dev, puis ta relecture.` : `${t.key} lancée avec le workflow ${wfName(wf)} : l'équipe la prend.`);
    return true;
  } catch (e) { Object.assign(t, old); resort(); toast(`Erreur : ${e.message}`); return false; }
  finally { await loadTasks(t.project).catch(() => {}); S.hooks.refresh(); }
}
/** Les étapes d'un workflow dans l'ordre (Manager, Devs, Test, Relecture…), d'après sa définition; lues une fois par minute au plus. */
const WF_STEPS = new Map();
async function wfSteps(id) {
  const c = WF_STEPS.get(id); if (c && Date.now() - c.at < 60_000) return c.names;
  let names = [];
  try {
    const p = (await api(`/api/pipelines/${id}`)).pipeline;
    const w = p && Array.isArray(p.steps) ? { steps: p.steps, spec: { edges: p.edges || [] } } : null;
    if (w) names = stepsOf(w).map((s) => stepLabel(s, w)).filter((n, i, a) => n && n !== a[i - 1]);
  } catch { /* définition illisible: la phrase générale suffit */ }
  WF_STEPS.set(id, { at: Date.now(), names });
  return names;
}
/** Carte déposée sur « En cours » sans workflow: la lancer (Claude), juste la déplacer, ou annuler. */
function launchChoice(t, wf) {
  return new Promise((resolve) => {
    let v = null;
    const go = h('button', { type: 'button', class: 'primary', id: 'tk-launch-go', onclick: () => { v = 'launch'; close(); } }, icon('play', 'xs'), `Lancer avec le workflow ${wfName(wf)}`);
    // ce que fera ce workflow-là (ses vraies étapes), dès que sa définition est lue
    const steps = h('ol', { class: 'tk-choice-steps', 'aria-label': `Étapes du workflow ${wfName(wf)}`, hidden: true });
    wfSteps(wf).then((names) => { if (names.length && steps.isConnected) { fill(steps, names.map((n) => h('li', {}, h('span', { text: n })))); steps.hidden = false; } });
    const close = showModal(h('div', { class: 'modal-card tk-choice' },
      h('h3', { text: `Mettre ${t.key} en cours` }),
      h('p', { text: `Lancer avec le workflow ${wfName(wf)} confie la tâche à ses agents, étape par étape. Cela utilise Claude sur tes serveurs.` }),
      steps,
      h('p', { class: 'muted', text: 'Rapide, pour une petite tâche : un seul dev, puis ta relecture. Juste déplacer : la carte change de colonne, personne n\'y travaille tant que tu ne la lances pas.' }),
      h('div', { class: 'row end' },
        h('button', { type: 'button', class: 'ghost', id: 'tk-launch-cancel', onclick: () => close() }, 'Annuler'),
        h('button', { type: 'button', id: 'tk-launch-move', onclick: () => { v = 'move'; close(); } }, 'Juste déplacer'),
        h('button', { type: 'button', id: 'tk-launch-fast', title: FAST_TIP, onclick: () => { v = 'fast'; close(); } }, icon('bolt', 'xs'), 'Rapide'), go)), () => resolve(v));
    go.focus();
  });
}

/** Ajout rapide: un titre, Entrée. */
function quickAdd(status = 'todo', { onDone } = {}) {
  const inp = h('input', { class: 'tk-new-in', placeholder: '+ Nouvelle tâche… (Entrée)', 'aria-label': 'Nouvelle tâche' });
  inp.value = S.drafts[`tk:new:${status}`] || '';
  inp.addEventListener('input', () => { S.drafts[`tk:new:${status}`] = inp.value; });
  inp.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter' || !inp.value.trim()) return;
    const title = inp.value.trim(); inp.disabled = true;
    try { await api('/api/tasks', 'POST', { project: S.project, title, status }); inp.value = ''; delete S.drafts[`tk:new:${status}`]; await loadTasks(S.project); if (onDone) onDone(); S.hooks.render(); }
    catch (err) { toast(`Erreur : ${err.message}`); }
    finally { inp.disabled = false; setTimeout(() => { const again = document.querySelector(`.tk-new-in[data-s="${status}"]`); if (again) again.focus(); }, 30); }
  });
  inp.dataset.s = status;
  return inp;
}

let saidErr = '';            // l'erreur déjà annoncée (role=alert): le bandeau redessiné ne la répète pas à chaque rafraîchissement
export function renderTasksPage() {
  const main = $('#main'); const p = S.project;
  if (!p) { fill(main, h('div', { class: 'page' }, h('div', { class: 'empty', text: 'Ajoute d\'abord un projet (en haut à gauche).' }))); return; }
  if (S.tkDragging && $('.tasks-page')) { DRAG.missed = true; return; }   // pas de redessin pendant qu'une carte est glissée
  // ce que tu regardais reste en place: défilement du tableau, de chaque colonne et de la page
  const oldPage = $('#main .tasks-page'); const keepX = oldPage ? (oldPage.querySelector('.kanban') || {}).scrollLeft || 0 : 0;
  const keepY = oldPage ? oldPage.scrollTop : 0;
  const keepCol = new Map(oldPage ? [...oldPage.querySelectorAll('.kb-col')].map((c) => [c.dataset.status, (c.querySelector('.kb-list') || {}).scrollTop || 0]) : []);
  const q = (S.tkq || '').toLowerCase();
  const all = items().filter((t) => !t.parentId && (!q || t.title.toLowerCase().includes(q) || t.key.toLowerCase().includes(q)));
  const keep = document.activeElement && document.activeElement.classList.contains('tk-new-in') ? document.activeElement.dataset.s : null;
  const search = h('input', { class: 'tk-search', id: 'tk-search', type: 'search', placeholder: 'Filtrer…', value: S.tkq || '', 'aria-label': 'Filtrer les tâches' });
  search.addEventListener('input', () => { S.tkq = search.value; renderTasksPage(); });
  const cols = COLS.map((c) => {
    const list = all.filter((t) => t.status === c.id);
    const collapsed = c.id === 'done' && !S.tkDone;
    if (collapsed) return h('section', { class: 'kb-col done collapsed', 'data-status': c.id },
      h('button', { class: 'kb-fold', 'data-key': 'kb-fold', title: 'Afficher les tâches terminées (dépose une carte ici pour la terminer)', 'aria-label': `Afficher les tâches terminées (${list.length})`, onclick: () => { if (justDragged()) return; S.tkDone = true; renderTasksPage(); } },h('span', { class: 'kb-n', text: String(list.length) }), h('span', { class: 'kb-vt', text: c.label })));
    const body = h('div', { class: 'kb-list' }, c.id === 'todo' ? quickAdd('todo') : null, list.map((t) => taskCard(t)),
      !list.length && c.id !== 'todo' ? h('div', { class: 'kb-empty' }, h('b', { text: q ? 'Aucune tâche ne correspond au filtre' : c.empty }), h('div', { class: 'muted', text: q ? '' : c.hint })) : null);
    return h('section', { class: `kb-col ${c.id}`, 'data-status': c.id },
      h('header', { class: 'kb-h' }, h('span', { class: `kb-pill ${c.id}` }), h('b', { text: c.label }), h('span', { class: 'kb-n', text: String(list.length) }), h('span', { class: 'grow' }),
        c.id === 'done' ? h('button', { class: 'ghost sm', 'data-key': 'kb-unfold', title: 'Replier', 'aria-label': 'Replier les tâches terminées', onclick: () => { S.tkDone = false; renderTasksPage(); } }, icon('chevron', 'xs')) : null),
      body);
  });
  const err = S.tasksErr || ''; const say = !!err && err !== saidErr; saidErr = err;
  fill(main, h('div', { class: 'page tasks-page' },
    h('div', { class: 'page-head' }, h('div', {}, h('h2', { text: 'Tâches' }), h('div', { class: 'sub', text: `${p} · une tâche lancée avec un workflow avance toute seule avec ses agents` })), h('span', { class: 'grow' }), search,
      h('button', { class: 'primary', 'data-key': 'tk-new', onclick: () => { const i = $('.tk-new-in[data-s="todo"]'); if (i) i.focus(); } }, icon('plus', 'xs'), 'Nouvelle tâche')),
    err ? h('div', { class: 'banner bad', role: say ? 'alert' : null }, h('b', { text: 'Tâches illisibles : ' }), err, ' ', h('button', { class: 'sm', 'data-key': 'tasks-retry', onclick: () => { saidErr = ''; S.hooks.refresh(); } }, 'Réessayer')) : null,
    kbdHelp(), h('div', { class: 'kanban' }, cols)));
  if (keep) { const i = $(`.tk-new-in[data-s="${keep}"]`); if (i) i.focus(); }
  const page = $('#main .tasks-page'); if (page) page.scrollTop = keepY;
  const kb = $('#main .tasks-page .kanban'); if (kb) kb.scrollLeft = keepX;
  for (const c of document.querySelectorAll('#main .tasks-page .kb-col')) { const l = c.querySelector('.kb-list'); if (l && keepCol.has(c.dataset.status)) l.scrollTop = keepCol.get(c.dataset.status); }
}

/** Petit tableau du cockpit: les colonnes, les cartes en court; on y glisse les cartes comme sur le grand. */
const MINI = [
  { id: 'todo', label: 'À faire', st: ['todo'] },
  { id: 'doing', label: 'En cours', st: ['doing'] },
  { id: 'test', label: 'À vérifier', title: 'En test ou à relire', st: ['test', 'review'] },
];
export function miniBoard(el) {
  if (S.tkDragging && el.querySelector('.mb')) { DRAG.missed = true; return; }
  const all = items().filter((t) => !t.parentId);
  const done = all.filter((t) => t.status === 'done');
  const a = document.activeElement; const followed = a && el.contains(a) ? a.dataset.task : null;
  // chaque colonne garde où tu l'avais défilée (la carte suivie au clavier reste visible)
  const keep = new Map([...el.querySelectorAll('.mb-col')].map((c) => [c.dataset.status, (c.querySelector('.mb-list') || {}).scrollTop || 0]));
  fill(el, kbdHelp(), h('div', { class: 'mb' }, MINI.map((c) => {
    const list = all.filter((t) => c.st.includes(t.status));
    return h('div', { class: `mb-col ${c.id}`, 'data-status': c.id }, h('div', { class: 'mb-h', title: c.title || null }, h('span', { class: `kb-pill ${c.id}` }), h('span', { text: c.label }), h('span', { class: 'kb-n', text: String(list.length) })),
      h('div', { class: 'mb-list' }, c.id === 'todo' ? quickAdd('todo') : null,
        list.slice(0, 6).map((t) => { const card = taskCard(t, { compact: true }); if (t.status === 'review' && !workersOf(t).length) card.append(h('div', { class: 'tk-rev' }, icon('eye', 'xs'), h('span', { text: 'À relire par toi' }))); return card; }),
        list.length > 6 ? h('button', { class: 'ghost sm', 'data-key': `mb-more:${c.id}`, text: `+ ${list.length - 6}`, onclick: () => S.hooks.goTab('tasks') }) : null,
        !list.length && c.id !== 'todo' ? h('div', { class: 'kb-empty', text: c.id === 'doing' ? 'Aucune tâche en cours' : 'Rien à vérifier' }) : null));
  }), h('button', { class: 'mb-col done', 'data-key': 'mb-done', title: 'Tâches terminées (dépose une carte ici pour la terminer)', 'aria-label': `Tâches terminées (${done.length})`, onclick: () => { if (justDragged()) return; S.tkDone = true; S.hooks.goTab('tasks'); } }, h('span', { class: 'kb-n', text: String(done.length) }), h('span', { class: 'kb-vt', text: 'Terminé' }))));
  for (const c of el.querySelectorAll('.mb-col')) { const l = c.querySelector('.mb-list'); if (l && keep.get(c.dataset.status)) l.scrollTop = keep.get(c.dataset.status); }
  // la carte suivie au clavier n'est plus affichée ici (terminée, ou après les 6 premières): le focus va sur ce qui la montre
  if (followed && !el.contains(document.activeElement)) {
    const t = all.find((x) => x.id === followed); const c = t && MINI.find((m) => m.st.includes(t.status));
    const f = !t ? null : t.status === 'done' ? el.querySelector('[data-key="mb-done"]') : c ? el.querySelector(`[data-key="mb-more:${c.id}"]`) : null;
    if (f) f.focus({ preventScroll: true });
  }
}

// ---------- un clic ne se perd pas ----------
// Le panneau d'une tâche se redessine quand elle change, par exemple quand tu quittes son titre ou sa description (enregistrés à
// ce moment-là). Redessiné entre l'appui et le relâchement, le bouton visé serait remplacé (ou décalé) et le clic perdu: ce qui
// arrive pendant un appui attend la fin du clic.
const PRESS = { down: false, at: 0, after: [] };
function pressEnd() { PRESS.down = false; for (const fn of PRESS.after.splice(0)) { try { fn(); } catch (e) { console.error(e); } } }
document.addEventListener('pointerdown', () => { PRESS.down = true; PRESS.at = Date.now(); }, true);
// le clic part (sa cible est choisie): ce qu'il déclenche se dessine tout de suite, ce qui attendait vient juste après lui
document.addEventListener('click', () => { if (PRESS.down) { PRESS.down = false; setTimeout(pressEnd, 0); } }, true);
for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, () => { if (PRESS.down) setTimeout(() => { if (PRESS.down) pressEnd(); }, 0); }, true);
const pressing = () => PRESS.down && Date.now() - PRESS.at < 5000;     // un relâchement jamais reçu ne bloque rien longtemps
/** fn maintenant, ou juste après le clic en cours. */
function afterPress(fn) {
  if (!pressing()) { fn(); return; }
  if (!PRESS.after.length) setTimeout(() => { if (PRESS.after.length && !pressing()) pressEnd(); }, 5100);
  PRESS.after.push(fn);
}

// ---------- panneau d'une tâche (tiroir) ----------
// Construit une fois par ouverture; ensuite seules ses parties changent: le détail (à gauche) se redessine quand la tâche,
// son workflow ou ses agents changent, sauf pendant que tu y écris ou qu'un de ses menus est ouvert; l'activité (à droite)
// quand elle change, en gardant ta place si tu étais remonté lire; ce que tu écris dans le commentaire et les images en
// attente ne bougent jamais (et survivent à la fermeture du panneau).
const OPEN_REPLY = new Set();        // réponses d'agent dépliées (« Lire la suite »)
const SUB_RUN = new Map();           // sous-tâche d'une équipe → la session de son dev, vue en direct (son nom, une fois finie)
const STEP_CLS = { done: 'done', skip: 'skip', running: 'run', starting: 'run', pending: 'run', merging: 'run', queued: 'run', waiting_human: 'wait', waiting_gate: 'wait', failed: 'bad', lost: 'bad', cancelled: 'off', idle: 'idle' };
const STEP_WORDS = { done: 'fait', skip: 'sautée', running: 'en cours', starting: 'démarre', pending: 'attend un serveur', merging: 'fusion des branches', queued: 'en file', waiting_human: 'attend ta réponse', waiting_gate: 'attend ta décision', failed: 'échec', lost: 'ne répond plus', cancelled: 'annulée', idle: 'à venir' };
/** La première étape d'agent après from, sans suivre les retours « correction » (snap: { steps, spec: { edges } }). Une porte
 *  suivie d'agents est une validation au milieu du workflow (« le plan te va ? »): la suite n'a pas encore travaillé. */
function nextAgent(snap, from) {
  const steps = (snap && snap.steps) || []; const edges = (snap && snap.spec && snap.spec.edges) || [];
  const seen = new Set([from]); let q = [from];
  while (q.length) {
    const nq = [];
    for (const id of q) {
      for (const e of edges) {
        if (e.from !== id || e.when === 'fix' || seen.has(e.to)) continue;
        seen.add(e.to); const s = steps.find((x) => x.id === e.to); if (!s) continue;
        if (s.type === 'agent' || s.type === 'team') return s;
        nq.push(e.to);
      }
    }
    q = nq;
  }
  return null;
}
/** Le nom court d'une étape (Manager, Devs, Test…). snap (le workflow): une porte suivie d'agents est une « Validation ». */
function stepLabel(s, snap) {
  if (s.type === 'gate') return snap && nextAgent(snap, s.id) ? 'Validation' : 'Relecture';
  if (s.type === 'team') return 'Devs';
  if (s.type === 'command') return s.command === 'ship' ? 'Livraison' : s.command;
  if (s.type === 'script') return s.script === 'scan' ? 'Scan' : s.script === 'preview' ? 'Application' : s.script;
  const r = String(s.role || '').toLowerCase();
  return /^(manager|lead|plan)/.test(r) ? 'Manager' : /^(qa|test)/.test(r) ? 'Test' : /^(secu|audit)/.test(r) ? 'Sécurité' : /^(build|fix|dev)/.test(r) ? 'Dev'
    : /^review/.test(r) ? 'Revue' : /^architect/.test(r) ? 'Architecte' : /^docs?/.test(r) ? 'Docs' : s.id;
}
/** L'équipe a fini et le hub fusionne les branches de ses devs (l'étape reste « en cours » pendant ce temps). */
const merging = (s) => !!(s && s.type === 'team' && s.team && s.team.state === 'merging' && STEP_CLS[s.state] === 'run');
function stepWords(s) {
  let w = merging(s) ? STEP_WORDS.merging : STEP_WORDS[s.state] || s.state || '';
  const tk = s.type === 'team' && s.team && Array.isArray(s.team.tasks) ? s.team.tasks : [];
  if (tk.length && s.state !== 'idle') { const d = tk.filter((x) => x.state === 'done').length; w += ` · ${d} sur ${plural(tk.length, 'tâche faite', 'tâches faites')}`; }
  return w;
}
const stepsOf = (snap) => {
  if (!snap || !Array.isArray(snap.steps)) return [];
  try { return order({ steps: snap.steps, edges: (snap.spec && snap.spec.edges) || [] }).steps.filter((s) => s.type !== 'input'); } catch { return snap.steps.filter((s) => s.type !== 'input'); }
};
function currentStep(snap) {
  if (!snap) return null;
  const all = stepsOf(snap);
  if (snap.state === 'stuck' && snap.stuckStep) { const s = all.find((x) => x.id === snap.stuckStep); if (s) return s; }
  return all.find((s) => ['wait'].includes(STEP_CLS[s.state])) || all.find((s) => STEP_CLS[s.state] === 'run') || (snap.state === 'stuck' ? all.find((s) => STEP_CLS[s.state] === 'bad') : null) || null;
}
const EV_KIND = { status: 'pulse', launched: 'play', review: 'eye', fix: 'refresh', validated: 'check', done: 'check', cancelled: 'stop', stuck: 'x', pr: 'pr', sync: 'merge', model: 'cpu', effort: 'brain', branch: 'branch' };
const EV_ICON = [[/^statut/i, 'pulse'], [/correction/i, 'refresh'], [/valid/i, 'check'], [/bloqu|échec|erreur/i, 'x'], [/annul|arrêt/i, 'stop'], [/relanc|lanc/i, 'play'], [/relecture/i, 'eye'], [/termin|fini|livr/i, 'check'], [/pièce|image/i, 'paperclip']];

export async function taskPanel(el, d, head) {
  // le même panneau, encore affiché (branche créée, « Relancer »…): il se met à jour, sans rien reconstruire
  if (d.td && el.contains(d.td.root)) { await d.td.refresh(true); return; }
  const t = await api(`/api/tasks/${d.id}`);
  if (S.drawer !== d) return;                       // un autre panneau (« À traiter »…) a été ouvert pendant le chargement
  closeMenu();
  const P = panel(d, t);
  d.td = P;
  fill(el, head(`${t.key} · ${t.title}`, 'x'), P.root);
  // le tiroir s'ouvre le focus sur son titre: une capture collée tout de suite (Cmd+V) devient aussi une pièce jointe
  const ttl = el.querySelector('#drawer-title'); if (ttl) ttl.addEventListener('paste', P.paste);
  P.mounted();
  d.ui = { update: () => P.refresh(false), has: (id) => P.has(id), redraw: () => P.soon() };
}

function panel(d, t0) {
  const id = t0.id;
  const st = { t: t0, snap: null, gate: null, act: null, actErr: '', editDesc: false, uploads: [], dataSig: '', viewSig: '', actSig: '', actFor: null,
    fetchedAt: Date.now(), actAt: 0, dirty: false, stick: true, dragFiles: false };
  // le nom des agents (leur place dans l'équipe): ce qui se dessine d'un coup lit le même teamModel
  let slotsNow = null;
  const slotOf = (runId) => { if (!slotsNow) { slotsNow = slots(st.t.project); queueMicrotask(() => { slotsNow = null; }); } return slotsNow(runId); };
  const main = h('div', { class: 'td-main', tabindex: '-1' });
  const actHead = h('header', { class: 'ta-head' });
  const list = h('div', { class: 'ta-list' });
  // l'activité qui était en bas y reste quand sa hauteur change ensuite (le tiroir remonte pour laisser voir une alerte, le
  // champ du commentaire gagne une ligne, la fenêtre rapetisse): le dernier message reste en entier à l'écran. Remontée à la
  // main, elle ne bouge pas; un menu ouvert dans la liste non plus. « En bas » se juge à la hauteur d'avant le changement.
  let listH = 0;
  new ResizeObserver(() => {
    const was = listH; listH = list.clientHeight;
    if (was && list.scrollHeight - list.scrollTop - was < 40 && !(menuOpen && list.contains(menuOpen.btn))) list.scrollTop = list.scrollHeight;
  }).observe(list);
  const cmp = composer();
  const side = h('aside', { class: 'td-side', 'aria-label': 'Activité de la tâche' }, actHead, list, cmp.el);
  const root = h('div', { class: 'td', 'data-tp': id }, main, side);
  const kidsOf = (t) => (Array.isArray(t.subtasks) ? t.subtasks : items().filter((x) => x.parentId === t.id)).slice().sort(byPos);
  const dataSig = () => JSON.stringify(items().filter((x) => x.id === id || x.parentId === id).map((x) => [x.updatedAt, x.status, x.title, x.priority, x.live, x.blocked, x.commentCount, x.cover, (x.attachments || []).length, x.children, x.branch]));
  const gitBranch = (t) => { const g = (S.git || {})[t.project]; const bs = g && g.data && g.data.branches; return Array.isArray(bs) ? bs.find((x) => x.name === t.branch) || null : null; };
  /** La session du dev d'une sous-tâche: en direct; sinon celle que le workflow de la tâche parente lui a donnée (son instantané,
   *  manche en cours); dans le panneau de la sous-tâche, celle de son activité; sinon la dernière vue en direct dans cette page. */
  function devRunOf(x) {
    if (x.live && x.live.runId) { SUB_RUN.set(x.id, x.live.runId); return x.live.runId; }
    const [prId, stepId, round, key] = String(x.teamRef || '').split(':');
    const s = st.snap && st.snap.id === prId && Array.isArray(st.snap.steps) ? st.snap.steps.find((y) => y.id === stepId) : null;
    const k = s && s.team && String(s.team.round) === round && Array.isArray(s.team.tasks) ? s.team.tasks.find((y) => y.key === key) : null;
    if (k && k.runId) return k.runId;
    if (x.id === id && st.act && Array.isArray(st.act.items)) {
      const a = st.act.items.filter((y) => y.kind === 'agent' && y.runId).pop();
      if (a) return a.runId;
      if (st.act.send && st.act.send.runId) return st.act.send.runId;
    }
    return SUB_RUN.get(x.id) || null;
  }
  /** Le dev d'une sous-tâche, nommé par sa place dans l'équipe (« Dev 4 »), ou null: jamais le numéro du hub (assignee). */
  const devName = (x) => (x.teamRef ? (slotOf(devRunOf(x)) || {}).label || null : null);
  // Ce qui se voit dans le détail. Pas l'heure (« il y a 3 min » avance sur place: retime), ni ce que font les agents (mis à jour
  // sur place: liveTexts), ni le nombre de commentaires (à droite): le détail n'est pas redessiné pour si peu, une sélection de
  // texte (une adresse à copier dans la description) reste.
  const viewSig = () => {
    const t = st.t; const pv = previewOf(t);
    return JSON.stringify([{ ...t, commentCount: 0 }, st.snap ? [st.snap.state, st.snap.stuckReason, st.snap.steps.map((s) => [s.id, s.state, s.team ? [s.team.state, Array.isArray(s.team.tasks) ? s.team.tasks.map((x) => x.state) : null] : null])] : null,
      st.gate && st.gate.preview, workersOf(t).map((w) => [w.runId, w.label, w.node, w.wait]), pv && pv.run.state,
      t.parentId ? devName(t) : kidsOf(t).map(devName),               // une place se libère 3 minutes après la fin du dev
      t.branch ? gitBranch(t) : null, st.uploads.map((u) => [u.uid, u.state]), st.editDesc, wfFor(t), pipelinesOf(t.project).length]);
  };
  st.dataSig = dataSig();

  // ---- chargements ----
  let busy = false; let again = false; let forceNext = false;
  async function refresh(force) {
    if (S.drawer !== d) return;
    if (busy) { again = true; forceNext = forceNext || !!force; return; }
    busy = true;
    try {
      do {
        again = false; const f = !!force || forceNext; force = false; forceNext = false;
        const ds = dataSig();
        if (f || ds !== st.dataSig || Date.now() - st.fetchedAt > 20000) { st.dataSig = ds; if (!(await load())) return; }
        if (S.drawer !== d) return;
        // l'activité: quand la tâche change, sinon toutes les 12 s (une erreur n'est pas redemandée à chaque rafraîchissement)
        if (f || st.actFor !== st.dataSig || Date.now() - st.actAt > 12000 || (!st.act && !st.actErr)) await loadAct();
        if (S.drawer !== d) return;
        paint(f);
      } while (again);
    } finally { busy = false; }
  }
  async function load() {
    st.fetchedAt = Date.now();
    try { st.t = await api(`/api/tasks/${id}`); }
    catch (e) {
      if (e.status === 404) { toast('Cette tâche a été supprimée.'); if (S.drawer === d) S.hooks.closeDrawer(); return false; }
      return true;                                    // hub momentanément injoignable: on garde ce qu'on a
    }
    await extras();
    return true;
  }
  async function extras() {
    const t = st.t; const l = t.live || {}; const jobs = [];
    if (t.pipelineRunId) jobs.push(api(`/api/pipeline-runs/${t.pipelineRunId}`).then((s) => { st.snap = s; }, () => { st.snap = null; })); else st.snap = null;
    if (l.gateId) jobs.push(api(`/api/gates/${l.gateId}`).then((g) => { st.gate = g; }, () => { st.gate = null; })); else st.gate = null;
    if (t.branch) loadGit(t.project).then(() => soon(), () => {});
    await Promise.all(jobs);
  }
  async function loadAct() {
    st.actAt = Date.now(); st.actFor = st.dataSig;
    try { st.act = await api(`/api/tasks/${id}/activity`); st.actErr = ''; }
    catch (e) { st.actErr = e.status === 404 && !/tâche/i.test(e.message || '') ? 'La discussion n\'est pas disponible sur ce hub : mets-le à jour.' : e.message || 'activité illisible'; }
  }
  let soonT = 0;
  const soon = () => { if (soonT) return; soonT = setTimeout(() => { soonT = 0; if (S.drawer === d) paint(false); }, 800); };

  // ---- dessin ----
  // un clic en cours (bouton enfoncé): le panneau se redessine juste après lui, sinon il tomberait sur un bouton remplacé
  const held = { paint: false, act: false, att: false };
  const hold = (k, fn) => { if (held[k]) return; held[k] = true; afterPress(() => { held[k] = false; if (S.drawer === d) fn(); }); };
  function paint(force) {
    if (pressing()) { if (force) st.dirty = true; hold('paint', () => paint(false)); return; }
    if (menuOpen && !menuOpen.btn.isConnected) closeMenu();
    const vs = viewSig();
    if (force || st.dirty || vs !== st.viewSig) {
      const menuIn = !!menuOpen && main.contains(menuOpen.btn);
      const can = !typing(main) && !menuIn && !st.dragFiles;
      if (can) { st.viewSig = vs; st.dirty = false; paintMain(); }
      else { st.dirty = true; if (menuIn) whenMenuClosed(`main:${id}`, () => { if (S.drawer === d) paint(false); }); }   // juste après le menu
    }
    retime(main); liveTexts();
    paintAct(); cmp.sync();
  }
  function paintNow() { st.viewSig = viewSig(); st.dirty = false; paintMain(); }
  /** Ce que font les agents (« modifie index.ts », « réfléchit… »): mis à jour sur place, comme les heures. */
  function liveTexts() {
    const els = main.querySelectorAll('[data-act]'); if (!els.length) return;
    const ws = workersOf(st.t);
    for (const el of els) {
      const w = ws.find((x) => x.runId === el.dataset.act); if (!w) continue;        // il a fini: le détail se redessine (viewSig)
      const a = w.act && w.act.text ? w.act.text : '';
      if (el.dataset.actAs === 'title') { const v = a ? `${w.label} : ${a}` : w.label; if (el.title !== v) el.title = v; }
      else { const v = el.dataset.actAs === 'dot' ? (a ? dot(a) : 'en cours.') : a; if (el.textContent !== v) el.textContent = v; }
    }
  }
  function paintMain() {
    const t = st.t; const y1 = main.scrollTop; const y2 = root.scrollTop;
    // ce qui se passe d'abord (avancement, sous-tâches), puis les pièces jointes et la branche
    fill(main, header(t), props(t), descSec(t), wfSec(t), subsSec(t), attSec(t), branchSec(t));
    main.scrollTop = y1; root.scrollTop = y2;
    const ti = main.querySelector('.tp-title'); if (ti) grow(ti);
    const wt = $('#drawer-title .wt'); if (wt && root.isConnected) { wt.textContent = `${t.key} · ${t.title}`; wt.title = wt.textContent; }
  }
  // pas de redessin pendant que tu écris: dès que tu quittes le champ, ce qui avait changé s'affiche
  main.addEventListener('focusout', () => setTimeout(() => { if (st.dirty && S.drawer === d) paint(false); }, 0));

  const save = (patch, ok) => act(async () => { await api(`/api/tasks/${id}`, 'PATCH', patch); await loadTasks(st.t.project); }, ok);
  const grow = (ta) => { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight + 2}px`; };
  const muted = (text) => h('span', { class: 'muted', text });
  const sec = (key, title, ic, { count = null, actions = null } = {}, ...body) => h('section', { class: `td-sec sec-${key}`, 'data-sec': key, 'aria-label': title },
    h('header', { class: 'td-sec-h' }, icon(ic, 'xs'), h('h3', { text: title }), count ? h('span', { class: 'kb-n', text: String(count) }) : null, h('span', { class: 'grow' }), actions), body);
  const openWorkflow = (t) => {
    S.hooks.closeDrawer(); S.proj = t.project; S.pipelineId = pipeIdOf(t); S.runId = t.pipelineRunId; S.snap = null; S.defn = null;
    // déjà sur la page Projets: goTab('canvas') la ramènerait à la liste des projets (re-clic sur l'onglet)
    if (S.tab === 'canvas') { S.cvKey = ''; S.hooks.render(); S.hooks.refresh(); } else S.hooks.goTab('canvas');
  };
  const openConsole = (w) => { S.hooks.closeDrawer(); if (w.slot && S.hooks.focusAgent) S.hooks.focusAgent(w.slot); else S.hooks.openDrawer({ type: 'run', id: w.runId }); };
  const launch = (t, wf, fast = false) => act(async () => { await api(`/api/tasks/${t.id}/launch`, 'POST', { pipeline: wf, ...(fast ? { fast } : {}) }); await loadTasks(t.project); },
    fast ? `${t.key} lancée en rapide : un seul dev, puis ta relecture.` : `Workflow ${wfName(wf)} lancé : l'équipe prend ${t.key}.`);
  const setStatus = async (t, s) => {
    if (s === t.status) return;
    const it = items().find((x) => x.id === t.id) || t;
    const c = items().filter((x) => !x.parentId && x.status === s && x.id !== t.id).sort(byPos);
    if (await requestMove(it, s, c.length ? c[0].position - 1 : 0, { via: 'menu' })) refresh(true);
  };
  async function stopWorkflow(t) {
    if (!await confirmDialog({ title: `Arrêter le workflow de ${t.key} ?`, text: `Le workflow ${wfName(t.pipeline)} s'arrête, ses agents aussi. Ce qui est déjà commité reste dans la branche ; tu pourras relancer la tâche.`, ok: 'Arrêter le workflow', danger: true })) return;
    await act(() => api(`/api/pipeline-runs/${t.pipelineRunId}/cancel`, 'POST', {}), 'Workflow arrêté.');
    refresh(true);
  }

  // ---- en-tête: clé, titre, statut, priorité, « ⋯ », et la phrase qui dit ce qui se passe ----
  function statusBtn(t, key) {
    const lockWhy = (c) => (c === t.status ? '' : follows(t) ? 'Sous-tâche d\'une équipe : son statut suit le workflow.' : wfActive(t) && !['done', 'todo'].includes(c) ? 'Le statut suit le workflow en cours.' : '');
    return menuBtn({ class: `ghost td-pill s-${t.status}`, 'data-key': key, 'aria-label': `Statut : ${STATUS_FR[t.status]}. Changer le statut` },
      [h('span', { class: 'td-pill-dot', 'aria-hidden': 'true' }), h('span', { text: STATUS_FR[t.status] }), icon('chevron', 'xs')],
      () => COLS.map((c) => ({ label: c.label, radio: true, on: c.id === t.status, icon: h('span', { class: `kb-pill ${c.id}`, 'aria-hidden': 'true' }), why: lockWhy(c.id), run: () => setStatus(t, c.id) })), 'Statut');
  }
  function prioBtn(t, key) {
    const p = PRIO[t.priority] ? t.priority : 'none';
    return menuBtn({ class: `ghost td-flagbtn p-${p}`, 'data-key': key, 'aria-label': `Priorité : ${PRIO[p].toLowerCase()}. Changer la priorité` },
      [icon('flag', 'xs'), h('span', { text: p === 'none' ? 'Priorité' : PRIO[p] }), icon('chevron', 'xs')],
      () => Object.keys(PRIO).map((k) => ({ label: PRIO[k], radio: true, on: k === p, icon: h('span', { class: `td-flag p-${k}`, 'aria-hidden': 'true' }, icon('flag', 'xs')), run: () => { if (k !== p) save({ priority: k }, `Priorité : ${PRIO[k].toLowerCase()}.`); } })), 'Priorité');
  }
  function moreBtn(t) {
    const delWhy = follows(t) ? 'Sous-tâche d\'une équipe : elle suit le workflow.' : '';
    const open = t.live && ['running', 'waiting', 'stuck'].includes(t.live.pipelineState);
    return menuBtn({ class: 'ghost sm td-more', 'data-key': 'tp-more', 'aria-label': 'Plus d\'actions sur la tâche', title: 'Plus d\'actions' }, [icon('dots')], () => [
      t.pipelineRunId ? { label: 'Voir le workflow', icon: icon('merge', 'xs'), run: () => openWorkflow(t) } : null,
      open ? { label: 'Arrêter le workflow…', icon: icon('stop', 'xs'), run: () => stopWorkflow(t) } : null,
      '-',
      { label: 'Supprimer la tâche…', icon: icon('trash', 'xs'), danger: true, why: delWhy, run: () => deleteTask(t) },
    ], 'Actions de la tâche');
  }
  function titleEl(t) {
    const ta = h('textarea', { class: 'tp-title', 'data-key': 'tp-title', rows: 1, maxlength: 200, 'aria-label': 'Titre de la tâche' });
    ta.value = t.title;
    ta.addEventListener('input', () => grow(ta));
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); ta.blur(); }
      else if (e.key === 'Escape') { e.preventDefault(); ta.value = st.t.title; grow(ta); ta.blur(); }
    });
    ta.addEventListener('change', () => {
      const v = ta.value.replace(/\s+/g, ' ').trim();
      if (!v) { ta.value = st.t.title; grow(ta); return; }
      if (v !== st.t.title) { st.t = { ...st.t, title: v }; save({ title: v }, 'Titre enregistré.'); }
    });
    return ta;
  }
  function header(t) {
    const parent = t.parentId ? items().find((x) => x.id === t.parentId) : null;
    return h('header', { class: 'td-head' },
      h('div', { class: 'td-crumbs' }, h('span', { class: 'td-key', text: t.key }),
        t.parentId ? h('button', { type: 'button', class: 'ghost sm td-parent', 'data-key': 'tp-parent', onclick: () => S.hooks.openDrawer({ type: 'task', id: t.parentId }) }, icon('right', 'xs'), parent ? `Sous-tâche de ${parent.key}` : 'Tâche parente') : null,
        t.ext ? (t.ext.url ? h('a', { class: 'bdg outline', href: t.ext.url, target: '_blank', rel: 'noopener noreferrer', text: `${t.ext.source || 'externe'} ↗` }) : h('span', { class: 'bdg outline', text: t.ext.source || 'externe' })) : null,
        h('span', { class: 'grow' }),
        follows(t) ? null : h('button', { type: 'button', class: 'ghost sm td-del', 'data-key': 'tp-del', onclick: () => deleteTask(t) }, icon('trash', 'xs'), 'Supprimer'), moreBtn(t)),
      h('div', { class: 'td-title-row' }, titleEl(t), h('div', { class: 'td-chips' }, statusBtn(t, 'tp-status'), prioBtn(t, 'tp-prio'))),
      stateLine(t));
  }
  function stateLine(t) {
    const x = sentence(t);
    const btn = (a) => { const b = h('button', { type: 'button', class: a.primary ? 'primary' : '', 'data-key': a.key, id: a.key === 'tp-launch' ? 'tp-launch' : null, title: a.title || null }, icon(a.icon, 'xs'), a.label); offClick(b, a.run); return b; };
    return h('div', { class: `td-state tone-${x.tone}` },
      h('span', { class: 'td-state-ic', 'aria-hidden': 'true' }, x.spin ? h('span', { class: 'td-spin' }) : icon(x.icon, 'xs')),
      // ce que fait l'agent (x.act: sa session) change souvent: mis à jour sur place (liveTexts)
      h('p', { class: 'td-state-t' }, h('b', { text: x.lead }), x.text ? ' ' : null, x.text && x.act ? h('span', { 'data-act': x.act, 'data-act-as': 'dot', text: x.text }) : x.text || null),
      x.acts && x.acts.length ? h('div', { class: 'td-state-a' }, x.acts.map(btn)) : null);
  }
  /** L'équipe a fini et le hub fusionne les branches de ses devs (sa session « merge », un script): aucun agent ne travaille. */
  const mergeNow = (t) => !t.parentId && wfActive(t) && !workersOf(t).length && (isMerge(t.live) || stepsOf(st.snap).some(merging));
  /** La porte où le workflow t'attend, et la première étape d'agent après elle (next null: c'est la relecture finale).
   *  known: le workflow est lu (sinon on ne sait pas encore laquelle des deux). */
  function gateAt(t) {
    const l = t.live || {}; const snap = st.snap;
    if (!l.gateId || !snap || !Array.isArray(snap.steps)) return { known: false, step: null, next: null };
    const sid = (st.gate && st.gate.id === l.gateId && st.gate.stepId) || (snap.steps.find((s) => s.state === 'waiting_gate') || {}).id;
    const step = snap.steps.find((s) => s.id === sid) || null;
    return { known: !!step, step, next: step ? nextAgent(snap, step.id) : null };
  }
  /** « Passer cette étape »: l'étape agent ou script en cours s'arrête (ou celle où le workflow est arrêté), et le workflow
   *  continue comme si elle avait réussi. Après ta confirmation. */
  async function passStep(t, s, stuck) {
    const name = stepLabel(s, st.snap);
    const yes = await confirmDialog({ title: `Passer l'étape « ${name} » ?`, ok: 'Passer l\'étape',
      text: stuck ? `Le workflow repart après « ${name} », comme si elle avait réussi.`
        : `L'agent de « ${name} » s'arrête (ce qu'il a déjà commité reste) et le workflow continue comme si l'étape avait réussi.` });
    if (!yes) return;
    await act(() => api(`/api/pipeline-runs/${t.pipelineRunId}/skip-step`, 'POST', { step: s.id }),
      stuck ? `« ${name} » passée : le workflow repart.` : `« ${name} » passée : l'agent s'arrête, puis le workflow continue.`);
    refresh(true);
  }
  /** Des actions refusées attendent-elles ta décision avec la question de cet agent ? */
  const refusedTo = (w) => S.state.inbox.some((i) => i.type === 'question' && i.runId === w.runId && (i.approvals || []).length);
  /** Ce qui se passe, et ce que TU dois faire, en une phrase (et le bouton qui va avec). */
  function sentence(t) {
    const l = t.live || {}; const ws = workersOf(t);
    const A = (label, ic, key, run, primary = true) => ({ label, icon: ic, key, run, primary });
    // une étape agent ou script se passe pendant qu'elle tourne; arrêtée, une équipe aussi
    const passable = (s, stuck) => !!s && !!t.pipelineRunId && (s.type === 'agent' || s.type === 'script' || (stuck && s.type === 'team'));
    const pass = (s, stuck = false) => (passable(s, stuck) ? [A('Passer cette étape', 'chevrons', 'tp-pass', () => passStep(t, s, stuck), false)] : []);
    // confier la tâche aux agents: tout le workflow, ou « Rapide » pour une petite tâche
    const start = (label, icon, wf) => [A(label, icon, 'tp-launch', () => launch(t, wf)), { ...A('Rapide', 'bolt', 'tp-fast', () => launch(t, wf, true), false), title: FAST_TIP }];
    const cur = st.snap ? currentStep(st.snap) : null;
    if (t.status === 'done') { const by = t.parentId ? devName(t) : null; return { tone: 'ok', icon: 'check', lead: t.doneAt ? `Terminé le ${dayFr(t.doneAt)}.` : 'Terminé.', text: by ? `Fait par ${by}.` : '' }; }
    if (l.pipelineState === 'stuck') {
      const x = explainStuck(l.stuck, st.snap && st.snap.stuckStep);
      const ss = st.snap && Array.isArray(st.snap.steps) ? st.snap.steps.find((q) => q.id === (st.snap.stuckStep || x.step)) : null;
      return { tone: 'bad', icon: 'x', lead: 'Bloqué :', text: x.text,
        acts: [...(x.retry && x.step ? [A('Relancer', 'refresh', 'tp-retry', () => act(() => api(`/api/pipeline-runs/${t.pipelineRunId}/retry-step`, 'POST', { step: x.step }), 'Étape relancée.'))] : [A('Voir le workflow', 'merge', 'tp-wf-stuck', () => openWorkflow(t), false)]), ...pass(ss, true)] };
    }
    if (l.gateId) {
      const g = gateAt(t); const go = [A('Relire', 'eye', 'tp-gate', () => S.hooks.openDrawer({ type: 'gate', id: l.gateId }))];
      // une validation au milieu du workflow: des agents travaillent après elle, l'équipe n'a donc pas fini
      if (g.next) {
        const edges = (st.snap.spec && st.snap.spec.edges) || [];
        const pv = st.snap.steps.find((s) => (s.type === 'agent' || s.type === 'team') && edges.some((e) => e.from === s.id && e.to === g.step.id && e.when !== 'fix'));
        return { tone: 'wait', icon: 'eye', lead: 'À toi de valider :', acts: go,
          text: `${pv ? `l'étape « ${stepLabel(pv, st.snap)} » est finie, ` : ''}« ${stepLabel(g.next, st.snap)} » attend ton accord pour commencer.` };
      }
      if (!g.known) return { tone: 'wait', icon: 'eye', lead: 'À toi de relire :', text: 'le workflow attend ta décision.', acts: go };   // workflow pas encore lu
      const ps = st.gate && st.gate.preview && st.gate.preview.state;
      const text = ps === 'ready' ? 'l\'équipe a fini, l\'application de test est prête.' : ps === 'starting' ? 'l\'équipe a fini, l\'application de test démarre…'
        : ps === 'failed' ? 'l\'équipe a fini, mais l\'application de test n\'a pas démarré.' : 'l\'équipe a fini.';
      return { tone: 'wait', icon: 'eye', lead: 'À toi de relire :', text, acts: go };
    }
    const waiting = ws.find((w) => w.wait);
    if (waiting) {
      const q = (waiting.slot && waiting.slot.run && waiting.slot.run.waitingFor) || l.waitingFor;
      return q === 'question'
        // des actions lui ont été refusées: sa console montre lesquelles, et les deux réponses (en les autorisant, ou sans)
        ? refusedTo(waiting) ? { tone: 'wait', icon: 'shield', lead: `${waiting.label} te pose une question.`, text: 'Il bute sur une action refusée : réponds-lui en l\'autorisant, ou sans.', acts: [A('Répondre', 'comment', 'tp-answer', () => openConsole(waiting)), ...pass(cur)] }
        : { tone: 'wait', icon: 'comment', lead: `${waiting.label} te pose une question.`, text: 'Réponds-lui dans l\'activité.', acts: [A('Répondre', 'comment', 'tp-answer', () => cmp.focus()), ...pass(cur)] }
        : { tone: 'wait', icon: 'shield', lead: `${waiting.label} attend ton autorisation.`, text: '', acts: [A('Voir la demande', 'eye', 'tp-approve', () => openConsole(waiting)), ...pass(cur)] };
    }
    if (ws.length) {
      const subs = kidsOf(t);
      const on = ws.map((w) => { const s = subs.find((x) => x.live && x.live.runId === w.runId); return s ? `${w.label} sur « ${s.title} »` : null; });
      if (on.some(Boolean)) return { tone: 'work', spin: true, lead: 'L\'équipe travaille :', text: `${ws.slice(0, 3).map((w, i) => on[i] || w.label).join(', ')}${ws.length > 3 ? ` et ${ws.length - 3} de plus` : ''}.` };
      if (ws.length === 1) { const w = ws[0]; return { tone: 'work', spin: true, lead: `${w.label} travaille${w.node ? ` sur ${w.node}` : ''} :`, text: w.act && w.act.text ? dot(w.act.text) : 'en cours.', act: w.runId, acts: pass(cur) }; }
      return { tone: 'work', spin: true, lead: 'L\'équipe travaille :', text: `${namesOf(ws)}.` };
    }
    if (mergeNow(t)) return { tone: 'work', spin: true, lead: 'L\'équipe a fini :', text: 'le hub fusionne les branches des devs.' };
    if (wfActive(t)) return { tone: 'work', spin: true, lead: 'Le workflow avance :', text: cur ? `étape « ${stepLabel(cur, st.snap)} » (${stepWords(cur)}).` : 'il prépare l\'étape suivante.', acts: cur && STEP_CLS[cur.state] === 'run' ? pass(cur) : [] };
    // workflow arrêté (la carte remise à faire, ou laissée dans sa colonne): personne n'y travaille, on peut la relancer
    if (!t.parentId && (t.blocked === 'workflow annulé' || (!t.blocked && l.pipelineState === 'cancelled'))) {
      const wf = wfFor(t);
      return { tone: 'idle', icon: 'stop', lead: 'Workflow arrêté.', text: wf ? `Personne n'y travaille. Relance-la avec le workflow ${wfName(wf)} : l'équipe la reprend (utilise Claude).` : 'Personne n\'y travaille.',
        acts: wf ? start('Relancer', 'play', wf) : [] };
    }
    if (t.blocked && !t.parentId) return { tone: 'bad', icon: 'x', lead: 'Bloqué :', text: t.blocked };
    // le dev d'avant (assignee: le numéro du hub) n'y travaille plus: le prochain dev libre la prend
    if (t.parentId) return t.blocked ? { tone: 'bad', icon: 'x', lead: 'Bloquée :', text: t.blocked } : { tone: 'idle', icon: 'clock', lead: 'En attente d\'un dev de l\'équipe.', text: '' };
    const wf = wfFor(t);
    if (!wf) return { tone: 'idle', icon: 'person', lead: 'Personne n\'y travaille.', text: 'Ce projet n\'a pas encore de workflow : crée-le dans Workflows pour confier la tâche aux agents.' };
    const was = l.pipelineState === 'done';
    return { tone: 'idle', icon: 'play', lead: was ? 'Le workflow a fini.' : 'Pas encore confiée aux agents.', text: `${was ? 'Relance-la' : 'Lance-la'} avec le workflow ${wfName(wf)} : l'équipe la prend (utilise Claude). Petite tâche : « Rapide » la donne à un seul dev, puis à toi.`,
      acts: start(was ? 'Relancer' : 'Lancer', 'play', wf) };
  }

  // ---- propriétés, comme une fiche: icône, libellé, valeur ----
  function props(t) {
    const ws = workersOf(t); const l = t.live || {};
    const row = (ic, label, value) => h('div', { class: 'td-prop' }, h('dt', {}, icon(ic, 'xs'), h('span', { text: label })), h('dd', {}, value));
    const b = t.branch ? gitBranch(t) : null;
    const push = !b ? null : b.ahead > 0 ? h('span', { class: 'td-push wait', title: 'Ces commits ne sont que sur un serveur : pousse la branche pour les envoyer sur origin.' }, `↑ ${plural(b.ahead, 'commit pas poussé', 'commits pas poussés')}`)
      : b.remote ? h('span', { class: 'td-push ok', title: 'La branche est à jour sur origin.' }, icon('cloud', 'xs'), 'sur origin') : h('span', { class: 'td-push', text: 'pas encore sur origin' });
    let wf;
    if (t.pipelineRunId && t.pipeline && (wfActive(t) || l.pipelineState === 'stuck' || t.parentId)) {
      // son nom, et dessous l'étape en cours (une ligne chacun: rien ne se coupe au milieu)
      const cur = currentStep(st.snap); const now = cur ? `${stepLabel(cur, st.snap)} : ${stepWords(cur)}` : l.pipelineState ? cap(PIPE_FR[l.pipelineState] || l.pipelineState) : '';
      wf = h('span', { class: 'td-wf td-wf2' }, h('b', { text: wfName(t.pipeline) }), now ? h('span', { class: 'td-wf-now', text: now }) : null);
    } else if (t.parentId) wf = muted('celui de la tâche parente');
    else {
      const pipes = pipelinesOf(t.project); const cur = wfFor(t);
      wf = !pipes.length ? muted('Aucun : crée-le dans Workflows')
        : h('span', { class: 'td-wf' }, menuBtn({ class: 'ghost td-val', 'data-key': 'tp-wf-pick', 'aria-label': `Workflow pour lancer la tâche : ${wfName(cur)}. Changer` }, [h('span', { text: wfName(cur) }), icon('chevron', 'xs')],
          () => pipes.map((p) => ({ label: wfName(p.id), radio: true, on: p.id === cur, run: () => { (S.tkWf ||= {})[t.id] = p.id; paintNow(); } })), 'Workflow'),
        t.pipelineRunId && l.pipelineState ? muted(`dernier lancement : ${PIPE_FR[l.pipelineState] || l.pipelineState}`) : null);
    }
    // une sous-tâche finie: le dev qui l'a faite, nommé par sa place (jamais le numéro du hub, assignee)
    const by = t.parentId && t.status === 'done' ? devName(t) : null;
    const skipEl = skipPick(t);
    return h('dl', { class: 'td-props' },
      row('pulse', 'Statut', h('span', { class: 'td-val-row' }, statusBtn(t, 'tp-status-p'), wfActive(t) || follows(t) ? muted('suit le workflow') : null)),
      row('flag', 'Priorité', prioBtn(t, 'tp-prio-p')),
      row('person', 'Assigné', ws.length ? h('span', { class: 'td-people' }, ws.map((w) => h('span', { class: 'td-person', title: w.act && w.act.text ? `${w.label} : ${w.act.text}` : w.label, 'data-act': w.runId, 'data-act-as': 'title' },
        avatar(w), h('span', { text: w.label }), h('span', { class: `tk-dot ${w.wait ? 'wait' : 'work'}`, 'aria-hidden': 'true' }))))
        // l'équipe a fini, la relecture t'attend (ou, au milieu du workflow, ta validation): c'est toi qui as la main
        : l.gateId && !t.parentId ? (gateAt(t).next
          ? h('span', { class: 'td-person', title: 'Le workflow attend ta validation pour continuer' }, h('span', { class: 'tk-av me', 'aria-hidden': 'true' }, icon('person', 'xs')), h('span', { text: 'Toi' }), muted('· à valider'))
          : h('span', { class: 'td-person', title: 'Le workflow attend ta relecture' }, h('span', { class: 'tk-av me', 'aria-hidden': 'true' }, icon('person', 'xs')), h('span', { text: 'Toi' }), muted('· à relire')))
          // l'équipe a fini, le hub fusionne leurs branches: pas un agent (ni place, ni console)
          : mergeNow(t) ? h('span', { class: 'td-person', title: 'Le hub fusionne les branches des devs de l\'équipe' }, h('span', { class: 'tk-av tc-host', 'aria-hidden': 'true' }, icon('merge', 'xs')), h('span', { text: 'Le hub' }), muted('· fusionne les branches'))
            : by ? h('span', { class: 'td-person' }, avatar({ group: 'dev' }), h('span', { text: by }), muted('· a fini'))
              : muted(t.parentId && t.status === 'done' ? 'Un dev de l\'équipe' : 'Personne')),
      row('merge', 'Workflow', wf),
      skipEl ? row('check', 'Étapes', skipEl) : null,
      t.parentId ? null : row('cpu', 'Modèle', modelPick(t)),
      t.parentId ? null : row('brain', 'Effort', tunePick(t, 'effort', 'Effort', EFFORTS)),
      row('branch', 'Branche', t.branch ? h('span', { class: 'td-val-row' }, h('span', { class: 'td-br', title: t.branch }, icon('branch', 'xs'), h('span', { text: t.branch })), push) : muted('Pas encore de branche')),
      row('clock', 'Créée', h('span', {}, timeEl(t.createdAt), t.origin && t.origin !== 'hub' ? muted(` · ${{ auto: 'par un workflow', team: 'par le manager', observer: 'par l\'observateur' }[t.origin] || t.origin}`) : null)),
      row('pencil', 'Modifiée', timeEl(t.updatedAt)));
  }

  // ---- description: le texte mis en forme; un clic (ou « Modifier ») pour l'écrire ----
  function descSec(t) {
    const text = String(t.description || ''); const dk = `td:desc:${id}`;
    if (st.editDesc) {
      const v = S.drafts[dk] ?? text;
      const ta = h('textarea', { class: 'tp-desc', 'data-key': 'tp-desc', 'aria-label': 'Description', rows: Math.min(18, Math.max(6, v.split('\n').length + 1)),
        placeholder: 'Ce qu\'il faut faire, comment vérifier… Listes (- ou 1.), `code` et liens sont mis en forme.' });
      ta.value = v;
      ta.addEventListener('input', () => { S.drafts[dk] = ta.value; });
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelDesc(); }
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commitDesc(ta.value, true); }
      });
      // les boutons ne prennent pas le focus (Safari): le champ ne se ferme pas avant leur clic
      const keepFocus = { onpointerdown: (e) => e.preventDefault() };
      const box = h('div', { class: 'td-desc-edit' }, ta, h('div', { class: 'td-desc-btns' }, h('span', { class: 'hint grow', text: `${pasteKey()}+Entrée pour enregistrer, Échap pour annuler.` }),
        h('button', { type: 'button', class: 'ghost sm', 'data-key': 'tp-desc-cancel', ...keepFocus, onclick: () => cancelDesc() }, 'Annuler'),
        h('button', { type: 'button', class: 'primary sm', 'data-key': 'tp-desc-save', ...keepFocus, onclick: () => commitDesc(ta.value, true) }, 'Enregistrer')));
      // tu cliques ailleurs: c'est enregistré (comme dans ClickUp), juste après ton clic (fait pendant l'appui, la section qui
      // se referme décalerait ou remplacerait ce que tu vises)
      box.addEventListener('focusout', (e) => {
        if (box.contains(e.relatedTarget)) return;
        setTimeout(() => afterPress(() => { if (st.editDesc && !box.contains(document.activeElement)) commitDesc(ta.value, false); }), 0);
      });
      return sec('desc', 'Description', 'lines', {}, box);
    }
    const edit = () => {
      st.editDesc = true; delete S.drafts[dk]; paintDesc();
      const ta = main.querySelector('.tp-desc'); if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    };
    if (!text.trim()) return sec('desc', 'Description', 'lines', {}, h('button', { type: 'button', class: 'td-desc-empty', 'data-key': 'tp-desc-add', onclick: edit }, icon('pencil', 'xs'), 'Ajoute une description…'));
    const view = h('div', { class: 'td-desc-view td-md', title: 'Clique pour modifier' }, mdView(text));
    view.addEventListener('click', (e) => { if (e.target.closest('a') || String(window.getSelection ? window.getSelection() : '')) return; edit(); });
    return sec('desc', 'Description', 'lines', { actions: h('button', { type: 'button', class: 'ghost sm', 'data-key': 'tp-desc-edit', onclick: edit }, icon('pencil', 'xs'), 'Modifier') }, view);
  }
  function commitDesc(v, refocus) {
    if (!st.editDesc) return;
    st.editDesc = false; delete S.drafts[`td:desc:${id}`];
    const changed = v !== String(st.t.description || '');
    if (changed) st.t = { ...st.t, description: v };                  // tout de suite à l'écran, le hub confirme ensuite
    paintDesc();                                                      // seule la description change: le reste ne bouge pas
    if (refocus) { const b = main.querySelector('[data-key="tp-desc-edit"], [data-key="tp-desc-add"]'); if (b) b.focus({ preventScroll: true }); }
    if (changed) save({ description: v }, 'Description enregistrée.');
  }
  function cancelDesc() {
    st.editDesc = false; delete S.drafts[`td:desc:${id}`]; paintDesc();
    const b = main.querySelector('[data-key="tp-desc-edit"], [data-key="tp-desc-add"]'); if (b) b.focus({ preventScroll: true });
  }
  /** Remplace une section du détail sans toucher au reste; le focus qui y était revient sur le même bouton (ou sur fallback). */
  function swapSec(key, n, fallback) {
    const old = main.querySelector(`[data-sec="${key}"]`); if (!old) { paintNow(); return; }
    const a = document.activeElement; const had = old.contains(a) ? a.getAttribute('data-key') : null;
    old.replaceWith(n);
    if (had) { const b = n.querySelector(`[data-key="${CSS.escape(had)}"]`) || (fallback ? n.querySelector(fallback) : null); if (b) b.focus({ preventScroll: true }); }
  }
  const paintDesc = () => swapSec('desc', descSec(st.t));

  // ---- pièces jointes: déposer, parcourir ou coller (Cmd+V) des images; une grille de vignettes ----
  function attSec(t) {
    const atts = Array.isArray(t.attachments) ? t.attachments : [];
    const names = new Set(atts.map((a) => a.name));
    // captures de l'observateur pas reprises en pièce jointe (plus de place, hub plus ancien): à part. Reprise (attached), elle
    // est dans la grille, ou a été retirée par toi: jamais une deuxième fois ici (hub plus ancien: comparée par son nom)
    const legacy = (t.files || []).filter((f) => (f.attached === undefined ? !names.has(f.name) : !f.attached));
    const full = atts.length + st.uploads.filter((u) => u.state === 'up').length >= MAX_ATT;
    const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', multiple: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true',
      onchange: () => { addFiles([...input.files]); input.value = ''; } });
    const zone = h('button', { type: 'button', class: `td-drop${full ? ' full' : ''}`, 'data-key': 'tp-att-add',
      onclick: () => (full ? toast(`${MAX_ATT} pièces jointes au plus par tâche : retires-en une d'abord.`) : input.click()) },
    icon('image'), h('span', { class: 'td-drop-t' }, 'Dépose des images ici ou ', h('u', { text: 'parcourir' })),
    h('span', { class: 'td-drop-k', text: full ? `${MAX_ATT} pièces jointes au plus` : `PNG, JPEG, GIF ou WEBP, 5 Mo au plus · ou ${pasteKey()}+V pour coller une capture` }));
    const tile = (a, i) => h('figure', { class: 'td-att' },
      h('button', { type: 'button', class: 'td-att-view', 'data-key': `att:${a.id}`, 'aria-label': `Voir en grand : ${a.name}`, onclick: () => openLightbox(atts, i) }, shotImg(a.url, '', 'td-att-img')),
      h('figcaption', {}, h('span', { class: 'td-att-n', text: a.name, title: a.name }), h('span', { class: 'td-att-s', text: sizeFr(a.size) })),
      h('button', { type: 'button', class: 'td-att-x', 'data-key': `att-x:${a.id}`, 'aria-label': `Retirer la pièce jointe ${a.name}`, title: 'Retirer', onclick: () => removeAtt(a) }, icon('trash', 'xs')));
    const upTile = (u) => h('figure', { class: `td-att up ${u.state}` },
      h('div', { class: 'td-att-view' }, h('img', { src: u.preview, alt: '' }), u.state === 'up' ? h('span', { class: 'td-spin', 'aria-hidden': 'true' }) : null),
      h('figcaption', {}, h('span', { class: 'td-att-n', text: u.name }), h('span', { class: 'td-att-s', text: u.state === 'err' ? 'échec' : 'envoi…' })));
    return sec('att', 'Pièces jointes', 'paperclip', { count: atts.length || null },
      atts.length || st.uploads.length ? h('div', { class: 'td-atts', role: 'list' }, atts.map(tile), st.uploads.map(upTile)) : null,
      zone, input,
      legacy.length ? h('div', { class: 'td-legacy' }, h('div', { class: 'hint', text: legacy.length > 1 ? `Captures de l'observateur (${legacy.length})` : 'Capture de l\'observateur' }),
        h('div', { class: 'tp-shots' }, legacy.map((f, i) => shotButton(f.url, `Voir la capture ${i + 1} en grand : ${f.name}`, 'obs-shot tp-shot')))) : null);
  }
  function paintAtt() {
    if (pressing()) { hold('att', paintAtt); return; }
    swapSec('att', attSec(st.t), '[data-key="tp-att-add"]');
  }
  let upUid = 0;
  async function addFiles(files) {
    const list = [...(files || [])].filter(Boolean); if (!list.length) return;
    const room = MAX_ATT - (st.t.attachments || []).length - st.uploads.filter((u) => u.state === 'up').length;
    if (room <= 0) { toast(`${MAX_ATT} pièces jointes au plus par tâche : retires-en une d'abord.`); return; }
    if (list.length > room) toast(`${MAX_ATT} pièces jointes au plus par tâche : ${room > 1 ? `seules les ${room} premières partent` : 'seule la première part'}.`);
    const go = list.slice(0, room).map((f) => ({ uid: ++upUid, file: f, name: f.name || 'capture.png', size: f.size, preview: URL.createObjectURL(f), state: 'up', id: null }));
    st.uploads.push(...go); paintAtt();
    await Promise.all(go.map(async (u) => { try { u.id = (await uploadImage(u.file)).id; u.state = 'ok'; } catch (e) { u.state = 'err'; toast(e.message); } }));
    const ids = go.filter((u) => u.id).map((u) => u.id);
    if (ids.length) {
      try {
        const r = await api(`/api/tasks/${id}/attachments`, 'POST', { images: ids });
        st.t = { ...st.t, ...(r && r.id === id ? r : {}) };
        toast(ids.length > 1 ? `${ids.length} images jointes à ${st.t.key}.` : `Image jointe à ${st.t.key}.`);
      } catch (e) { toast(`Erreur : ${e.message}`); }
    }
    setTimeout(() => { for (const u of go) URL.revokeObjectURL(u.preview); }, 1500);
    st.uploads = st.uploads.filter((u) => !go.includes(u)); paintAtt();
    await loadTasks(st.t.project).catch(() => {}); S.hooks.refresh();
  }
  async function removeAtt(a) {
    if (!await confirmDialog({ title: 'Retirer cette pièce jointe ?', text: `« ${a.name} » ne sera plus jointe à ${st.t.key}.`, ok: 'Retirer', danger: true })) return;
    try {
      const r = await api(`/api/tasks/${id}/attachments/${encodeURIComponent(a.id)}`, 'DELETE');
      st.t = r && r.id === id ? { ...st.t, ...r } : { ...st.t, attachments: (st.t.attachments || []).filter((x) => x.id !== a.id) };
      toast('Pièce jointe retirée.'); paintAtt();
      await loadTasks(st.t.project).catch(() => {}); S.hooks.refresh();
    } catch (e) { toast(`Erreur : ${e.message}`); }
  }

  // ---- avancement du workflow: les étapes, qui travaille, l'application à tester ----
  function wfSec(t) {
    if (!t.pipelineRunId) return null;
    const snap = st.snap; const steps = stepsOf(snap); const cur = currentStep(snap); const ws = workersOf(t);
    const stepper = steps.length ? h('ol', { class: 'td-steps', 'aria-label': `Étapes du workflow ${wfName(t.pipeline)}` }, steps.map((s) => {
      const c = STEP_CLS[s.state] || 'idle';
      const name = stepLabel(s, snap);
      return h('li', { class: `td-step s-${c}${s === cur ? ' cur' : ''}`, 'aria-current': s === cur ? 'step' : null, title: `${name} : ${stepWords(s)}` },
        h('span', { class: 'td-step-d', 'aria-hidden': 'true' }, c === 'done' ? icon('check', 'xs') : c === 'bad' ? '!' : c === 'run' ? h('span', { class: 'td-spin' }) : null),
        h('span', { class: 'td-step-l', text: name }), h('span', { class: 'sr-only', text: ` : ${stepWords(s)}` }));
    })) : null;
    const now = cur ? h('p', { class: 'td-step-now' }, h('b', { text: `${stepLabel(cur, snap)} : ` }), stepWords(cur))
      : snap && PIPE_FR[snap.state] ? h('p', { class: 'td-step-now muted', text: `Workflow ${PIPE_FR[snap.state]}.` }) : null;
    const agents = ws.map((w) => h('div', { class: `tp-agent tc-${w.group}${w.wait ? ' attn' : ''}`, 'data-run': w.runId }, avatar(w),
      h('div', { class: 'grow' }, h('b', { text: `${w.label}${w.node ? ` · ${w.node}` : ''}` }), h('div', { class: 'muted', 'data-act': w.runId, text: w.act ? w.act.text : '' })),
      h('button', { type: 'button', class: 'sm', 'data-key': `tp-term:${w.runId}`, 'aria-label': `Voir la console de ${w.label}`, onclick: () => openConsole(w) }, icon('term', 'xs'), 'Voir la console')));
    const app = appRow(t);
    return sec('wf', `Workflow ${wfName(t.pipeline)}`, 'merge', { actions: h('button', { type: 'button', class: 'ghost sm', 'data-key': 'tp-wf', onclick: () => openWorkflow(t) }, 'Voir le workflow') },
      stepper, now, agents.length || app ? h('div', { class: 'td-agents' }, agents, app) : null);
  }
  function appRow(t) {
    const pv = previewOf(t); const p = st.gate && st.gate.preview;
    const s = p && p.state && p.state !== 'none' ? p.state : pv ? 'starting' : '';
    if (!s) return null;
    const url = s === 'ready' && p.url ? p.url + (p.open || '/') : '';
    const label = s === 'ready' ? 'Application prête à tester' : s === 'starting' ? 'L\'application de test démarre…' : s === 'failed' ? 'L\'application de test n\'a pas démarré' : 'Application de test arrêtée';
    const sub = s === 'ready' ? url : s === 'failed' ? (p && p.note) || '' : (p && p.step) || (pv && pv.run.nodeId ? `sur ${pv.run.nodeId}` : '');
    return h('div', { class: `td-app s-${s}` }, h('span', { class: 'tk-av tc-host', 'aria-hidden': 'true' }, icon('box', 'xs')),
      h('div', { class: 'grow' }, h('b', { text: label }), sub ? h('div', { class: 'muted', text: sub }) : null),
      url ? h('a', { class: 'btn primary', href: url, target: '_blank', rel: 'noopener noreferrer', 'data-key': 'tp-app-open' }, 'Ouvrir ↗') : null);
  }

  // ---- sous-tâches: une liste à cocher qu'on lit d'un coup d'œil ----
  function subsSec(t) {
    const subs = kidsOf(t); if (!subs.length) return null;
    const n = subs.filter((x) => x.status === 'done').length;
    return sec('subs', `Sous-tâches (${n}/${subs.length})`, 'team', {}, h('ul', { class: 'td-checks' }, subs.map((x) => {
      const live = x.live && LIVE_ST.includes(x.live.runState); const sw = live ? workerOf(x) : null; const done = x.status === 'done';
      const ic = done ? h('span', { class: 'td-ck ok' }, icon('check', 'xs')) : sw ? h('span', { class: `td-ck run${sw.wait ? ' wait' : ''}` }, h('span', { class: 'td-spin' })) : x.blocked ? h('span', { class: 'td-ck bad', text: '!' }) : h('span', { class: 'td-ck' });
      // le dev, nommé comme partout (sa place): le même nom pendant qu'il y travaille et une fois la sous-tâche faite
      const by = done && !sw ? devName(x) : null;
      const who = sw ? `${sw.label}${sw.node ? ` · ${sw.node}` : ''}${sw.wait ? ' · t\'attend' : ''}` : by ? `fait par ${by}` : '';
      return h('li', {}, h('button', { type: 'button', class: `td-sub s-${x.status}${done ? ' done' : ''}`, 'data-key': `sub:${x.id}`, title: x.blocked || null,
        'aria-label': `${x.key} ${x.title} : ${done ? 'faite' : sw ? `${sw.label} y travaille` : x.blocked ? `bloquée (${x.blocked})` : STATUS_FR[x.status]}`,
        onclick: () => S.hooks.openDrawer({ type: 'task', id: x.id }) },
      h('span', { 'aria-hidden': 'true' }, ic), h('span', { class: 'tk-key', text: x.key }), h('span', { class: 'td-sub-t', text: x.title }),
      who ? h('span', { class: 'td-sub-w', text: who }) : null, x.blocked && !done ? h('span', { class: 'bdg bad', text: 'bloquée' }) : null));
    })));
  }

  // ---- modèle Claude et niveau d'effort de tous les agents de cette tâche: ceux du workflow, ou les tiens. Gardés pour les
  // prochains lancements; pendant un lancement, pour les agents qui n'ont pas démarré ----
  function modelPick(t) {
    const v = t.model || ''; const steps = st.snap && t.pipelineRunId && st.snap.id === t.pipelineRunId ? st.snap.steps : null;
    // ce que ses agents ont vraiment eu; sinon ce que donne le nom court choisi, sur tes serveurs
    const used = usedModels(steps); const now = v ? nowText(v) : '';
    const note = used.length ? h('span', { class: 'muted td-real', title: `Dit par Claude Code : ${used.join(', ')}`, text: `A tourné avec ${used.map(modelName).join(', ')}` })
      : now ? h('span', { class: 'muted td-real', title: 'La version que connaît le Claude Code de tes serveurs', text: `${now} en ce moment` }) : null;
    return h('span', { class: 'td-val-row' }, tunePick(t, 'model', 'Modèle', modelItems(v), modelLabel, tooOld), note);
  }
  function tunePick(t, key, label, list, nameOf = (x) => tuneName(list, x), warn = () => '') {
    const v = t[key] || ''; const busy = wfActive(t);
    const items = [{ v: '', label: 'Comme le workflow' }, ...list.map((x) => (Array.isArray(x) ? { v: x[0], label: x[1] } : x))];
    const set = (x) => { if (x === v) return; act(async () => { const r = await api(`/api/tasks/${t.id}`, 'PATCH', { [key]: x }); t[key] = r[key]; refresh(true); },
      `${label} : ${x ? nameOf(x) : 'comme le workflow'}${busy ? ', pour les agents qui n\'ont pas encore démarré' : ''}.${warn(x) ? ` Attention : ${warn(x)}` : ''}`); };
    const name = v ? nameOf(v) : 'Comme le workflow';
    return menuBtn({ class: `ghost td-val${v ? '' : ' soft'}`, 'data-key': `tp-${key}`, 'aria-label': `${label} des agents de ${t.key} : ${name}. Changer` }, [h('span', { text: name }), icon('chevron', 'xs')],
      () => items.map((x) => (x.head ? x : { label: x.label, hint: x.hint, title: x.title, radio: true, on: x.v === v, run: () => set(x.v) })), label);
  }
  // ---- étapes du workflow pour cette tâche: décochée, une étape est sautée (ex. Test et Sécurité, pour tester toi-même
  // l'application à la relecture). Gardé pour les prochains lancements; pendant un lancement, celles qui n'ont pas commencé ----
  function skipPick(t) {
    if (t.parentId) return null;                           // une sous-tâche suit sa tâche
    const snap = st.snap && t.pipelineRunId && Array.isArray(st.snap.steps) && !['done', 'cancelled'].includes(st.snap.state) ? st.snap : null;
    let flow = snap;
    if (!flow) {
      const wf = wfFor(t); if (!wf) return null;
      const defs = (S.wfDefs ||= {});
      if (!(wf in defs)) { defs[wf] = null; api(`/api/pipelines/${wf}`).then((d) => { defs[wf] = d; refresh(true); }, () => { defs[wf] = false; }); }
      const d = defs[wf]; if (!d || !d.pipeline) return null;
      flow = { steps: d.pipeline.steps, spec: { edges: d.pipeline.edges || [] } };
    }
    const steps = stepsOf(flow); if (!steps.length) return null;
    const skip = new Set(snap ? snap.skip || [] : t.skip || []);
    const started = (s) => !!snap && !['idle', 'skip'].includes(s.state);
    const names = steps.map((s) => stepLabel(s, flow));
    const toggle = (s, name) => {
      const next = new Set(skip); if (skip.has(s.id)) next.delete(s.id); else next.add(s.id);
      act(async () => { const r = await api(`/api/tasks/${t.id}`, 'PATCH', { skip: [...next] }); t.skip = r.skip; refresh(true); },
        skip.has(s.id) ? `${name} sera lancée.` : `${name} sera sautée.`);
    };
    return h('span', { class: 'vs-chips td-skip', role: 'group', 'aria-label': `Étapes du workflow pour ${t.key} : décoche celles à sauter` }, steps.map((s, i) => {
      const name = names.filter((n) => n === names[i]).length > 1 ? `${names[i]} (${s.id})` : names[i];
      const done = started(s); const off = skip.has(s.id) && !done;
      return h('label', { class: `vs-chip${off ? ' off' : ''}${done ? ' done' : ''}`,
        title: done ? `${name} : déjà commencée` : off ? `${name} sera sautée : coche pour la lancer` : `Décoche pour sauter ${name}` },
      h('input', { type: 'checkbox', checked: !off, disabled: done, 'data-key': `tp-skip:${s.id}`, onchange: () => toggle(s, name) }), h('span', { text: name }));
    }), snap && snap.fast ? muted('lancement rapide') : skip.size ? null : muted('décoche une étape pour la sauter'));
  }
  // ---- branche de base de la tâche: celle du projet, ou une autre pour elle seule (ses branches en partent, sa pull
  // request la vise; un lancement en cours garde la sienne) ----
  function baseRow(t) {
    if (t.parentId) return null;                           // une sous-tâche suit sa tâche
    const p = t.project; const stb = (S.pbranches && S.pbranches[p]) || null;
    if (!stb) loadBranches(p).then(() => refresh(true));
    const info = stb && (stb.list || []).find((x) => x.repo === p) || null;
    const proj = (confOf(p) && confOf(p).base) || (info && info.default) || '';
    const set = (v) => act(async () => { await api(`/api/tasks/${t.id}`, 'PATCH', { base: v }); t.base = v || null; refresh(true); },
      v ? `${t.key} partira de ${v}.` : `${t.key} reprend la branche de base du projet.`);
    return h('div', { class: 'td-row td-base' }, h('span', { class: 'muted sm', text: 'Base' }),
      baseSelect(info, t.base || '', set, `Branche de base de ${t.key}`, proj ? `Celle du projet (${proj})` : 'Celle du projet', proj),
      t.base ? h('span', { class: 'hint', text: 'pour cette tâche seulement' }) : null);
  }
  // ---- branche: où en est-elle, et LA bonne action d'abord ----
  function branchSec(t) {
    if (!t.branch) return sec('git', 'Branche', 'branch', {}, baseRow(t), h('div', { class: 'td-row' }, h('span', { class: 'hint grow', text: 'Pas encore de branche. Le workflow en crée une ; tu peux aussi la créer toi-même.' }),
      h('button', { type: 'button', class: 'sm', 'data-key': 'tp-branch', onclick: () => newBranchDialog(t.project, () => refresh(true), t) }, icon('plus', 'xs'), 'Créer la branche')));
    const b = gitBranch(t); const bref = { ...(b || {}), name: t.branch, task: { key: t.key, title: t.title } };
    const working = workersOf(t).length > 0;
    const A = {
      diff: { key: 'tp-diff', label: 'Changements', ic: 'eye', run: () => openDiff(t.project, bref) },
      push: { key: 'tp-push', label: b && b.ahead ? `Push (↑${b.ahead})` : 'Push', ic: 'upload',
        why: b && !b.local && b.remote ? 'Rien à pousser : la branche n\'existe que sur origin.' : b && b.remote && !b.ahead ? 'Déjà à jour sur origin : rien à pousser.' : '',
        // le hub dit s'il a vraiment poussé (upToDate: rien n'était à pousser, la branche était déjà sur origin)
        run: () => act(async () => {
          const r = await api(`/api/tasks/${t.id}/push`, 'POST', {}); await loadGit(t.project, true);
          const all = reposText(r, 'poussée');
          toast(all ? `Push de ${t.branch} : ${all}` : r && r.upToDate ? `Rien à pousser : ${t.branch} est déjà à jour sur origin${r.node ? ` (${r.node})` : ''}.` : `Branche poussée sur origin${r && r.node ? ` depuis ${r.node}` : ''}.`);
        }) },
      pr: { key: 'tp-pr', label: 'Pull request', ic: 'pr', run: () => prDialog(t.project, bref, t) },
      commit: { key: 'tp-commit', label: 'Commit', ic: 'commit',
        why: !t.pipelineRunId ? 'Aucun agent n\'a travaillé sur cette tâche : rien à commiter depuis le hub.' : working ? 'Un agent travaille encore dans cet espace : attends qu\'il ait fini.' : '',
        run: async () => { await commitDialog(t); loadGit(t.project, true); } },
    };
    const first = b && (b.ahead > 0 || (b.local && !b.remote)) ? 'push' : b && b.remote ? 'pr' : 'diff';
    const second = first === 'diff' ? 'pr' : 'diff';
    const rest = ['diff', 'commit', 'push', 'pr'].filter((k) => k !== first && k !== second);
    const mk = (a, cls) => { const el = h('button', { type: 'button', class: cls, 'data-key': a.key }, icon(a.ic, 'xs'), a.label); offClick(el, a.run); return setWhy(el, a.why || ''); };
    const state = !b ? h('span', { class: 'hint', text: 'État sur origin inconnu (serveurs pas encore lus).' })
      : b.ahead > 0 ? h('span', { class: 'td-push wait' }, `↑ ${plural(b.ahead, 'commit pas poussé', 'commits pas poussés')}`)
        : b.remote ? h('span', { class: 'td-push ok' }, icon('cloud', 'xs'), 'à jour sur origin') : h('span', { class: 'td-push' }, 'pas encore sur origin');
    return sec('git', 'Branche', 'branch', {}, baseRow(t),
      h('div', { class: 'td-row' }, h('span', { class: 'td-br', title: t.branch }, icon('branch', 'xs'), h('span', { text: t.branch })), state),
      h('div', { class: 'td-git', role: 'group', 'aria-label': 'Actions Git' }, mk(A[first], 'primary sm'), mk(A[second], 'sm'),
        menuBtn({ class: 'ghost sm', 'data-key': 'tp-git-more', 'aria-label': 'Autres actions Git', title: 'Autres actions Git' }, [icon('dots', 'xs')],
          () => rest.map((k) => ({ label: A[k].label, icon: icon(A[k].ic, 'xs'), why: A[k].why, run: A[k].run })), 'Git')));
  }

  // ---- activité: commentaires, réponses des agents, événements ----
  function paintAct() {
    if (pressing()) { hold('act', paintAct); return; }
    const a = st.act; const n = a && Array.isArray(a.items) ? a.items.length : 0;
    const hs = `${n}`; if (actHead.dataset.s !== hs) { actHead.dataset.s = hs; fill(actHead, icon('comment', 'xs'), h('h3', { text: 'Activité' }), n ? h('span', { class: 'kb-n', text: String(n) }) : null); }
    // les noms des agents (leur place se libère 3 minutes après leur fin) font partie de ce qui se voit
    const names = a && Array.isArray(a.items) ? a.items.map((it) => (it.kind === 'agent' ? agentOf(it).label : it.kind === 'comment' && it.sent ? sentText(it.sent, slotOf) : 0)) : null;
    const sig = JSON.stringify([a ? a.items : null, a ? null : st.actErr, [...OPEN_REPLY], names]);
    if (sig === st.actSig) { retime(list); return; }                // rien de neuf: seules les heures (« il y a 3 min ») avancent
    st.actSig = sig;
    // un menu ouvert dans l'activité (« ⋯ » d'un commentaire): il reste ouvert, avec le focus, sur le bouton redessiné du même
    // commentaire; la liste ne défile pas sous lui (le nouveau message arrive en bas, à sa place)
    const om = menuOpen && list.contains(menuOpen.btn) ? menuOpen : null; const omKey = om ? om.btn.getAttribute('data-key') : null;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40; const keepY = list.scrollTop;
    fill(list, !a ? (st.actErr ? h('div', { class: 'ta-empty' }, h('b', { text: 'Activité indisponible' }), h('div', { class: 'muted', text: st.actErr })) : h('div', { class: 'ta-empty muted', text: 'Chargement…' }))
      : !n ? h('div', { class: 'ta-empty' }, h('b', { text: 'Pas encore d\'activité' }), h('div', { class: 'muted', text: 'Écris un commentaire ci-dessous : il reste avec la tâche, et tu peux l\'envoyer à l\'agent qui y travaille. Les changements de statut et les réponses des agents arrivent ici.' }))
        : a.items.map((it, i) => actItem(it, i)));
    if (om && menuOpen === om) {
      list.scrollTop = keepY;
      const nb = omKey ? list.querySelector(`[data-key="${CSS.escape(omKey)}"]`) : null;
      if (nb) om.rebind(nb, list);
      else { om.close(false); cmp.focus(); }                         // son commentaire a disparu (supprimé ailleurs)
      return;
    }
    if (st.stick || atBottom) list.scrollTop = list.scrollHeight; else list.scrollTop = keepY;
    st.stick = false;
  }
  function actItem(it, i) {
    const imgs = Array.isArray(it.images) ? it.images.filter((x) => x && x.url) : [];
    if (it.kind === 'comment') {
      const more = menuBtn({ class: 'ghost sm ta-more', 'data-key': `c-more:${it.id}`, 'aria-label': 'Actions du commentaire', title: 'Actions du commentaire' }, [icon('dots', 'xs')],
        () => [{ label: 'Supprimer le commentaire…', icon: icon('trash', 'xs'), danger: true, run: () => delComment(it) }], 'Commentaire');
      return h('article', { class: 'ta-c', 'data-c': it.id },
        h('span', { class: 'ta-av me', 'aria-hidden': 'true' }, icon('person', 'xs')),
        h('div', { class: 'ta-body' },
          h('div', { class: 'ta-meta' }, h('b', { text: 'toi' }), timeEl(it.ts), it.sent ? h('span', { class: 'bdg info ta-sent', title: it.sent.mode === 'answer' ? 'Envoyé comme réponse à sa question' : 'Envoyé à l\'agent' }, icon('send', 'xs'), sentText(it.sent, slotOf)) : null, h('span', { class: 'grow' }), more),
          it.text ? h('div', { class: 'ta-text td-md' }, mdView(it.text)) : null,
          imgs.length ? thumbs(imgs, { size: 72 }) : null));
    }
    if (it.kind === 'agent') {
      const who = agentOf(it); const k = `${id}:${it.runId}:${it.ts}`; const long = String(it.text || '').length > 420 || String(it.text || '').split('\n').length > 7; const open = OPEN_REPLY.has(k);
      return h('article', { class: `ta-a tc-${who.group}` },
        h('span', { class: `ta-av tc-${who.group}`, 'aria-hidden': 'true' }, icon((GROUPS[who.group] || GROUPS.dev).icon, 'xs')),
        h('div', { class: 'ta-body' },
          h('div', { class: 'ta-meta' }, h('b', { text: who.label }), it.node ? muted(`· ${it.node}`) : null, timeEl(it.ts)),
          h('div', { class: `ta-text td-md${long && !open ? ' clamp' : ''}` }, mdView(it.text)),
          h('div', { class: 'ta-links' },
            long ? h('button', { type: 'button', class: 'ta-link', 'data-key': `more:${k}`, 'aria-expanded': String(open), onclick: () => { if (open) OPEN_REPLY.delete(k); else OPEN_REPLY.add(k); paintAct(); } }, open ? 'Réduire' : 'Lire la suite') : null,
            it.runId ? h('button', { type: 'button', class: 'ta-link', 'data-key': `con:${it.runId}:${i}`, onclick: () => S.hooks.openDrawer({ type: 'run', id: it.runId }) }, icon('term', 'xs'), 'voir la console') : null)));
    }
    const ic = EV_KIND[it.event] || (EV_ICON.find(([re]) => re.test(it.text || '')) || [null, 'dots'])[1];
    return h('div', { class: `ta-e ev-${String(it.event || 'misc').replace(/[^a-z]/g, '')}${imgs.length ? ' has-img' : ''}` }, icon(ic, 'xs'),
      // pull requests: leurs adresses, en liens
      h('div', { class: 'ta-e-b' }, h('span', { class: 'ta-e-t' }, it.event === 'pr' ? inline(it.text || '') : it.text || '', it.by ? muted(` · ${it.by}`) : null), imgs.length ? thumbs(imgs, { size: 56 }) : null), timeEl(it.ts));
  }
  /** Le nom de l'agent d'une réponse: sa place (comme partout dans le panneau), sinon son rôle, sans numéro. */
  function agentOf(it) {
    const a = slotOf(it.runId);
    if (a) return { label: a.label, group: a.group };
    const role = String(it.role || '').toLowerCase(); const m = ROLE_LABEL.find(([re]) => re.test(role));
    let label = m ? m[1] : role ? 'Dev' : it.stepId || 'Agent'; const group = m ? m[2] : 'dev';
    if (it.teamKey) { const sub = kidsOf(st.t).find((x) => String(x.teamRef || '').endsWith(`:${it.teamKey}`)); label += ` · ${sub ? sub.title : it.teamKey}`; }
    else if (it.stepId && m === undefined && role) label += ` (${it.stepId})`;
    return { label, group };
  }
  async function delComment(c) {
    if (!await confirmDialog({ title: 'Supprimer ce commentaire ?', text: c.text ? `« ${c.text.length > 140 ? `${c.text.slice(0, 140)}…` : c.text} » disparaît de la tâche${(c.images || []).length ? ', avec ses images' : ''}.` : 'Le commentaire et ses images disparaissent de la tâche.', ok: 'Supprimer', danger: true })) return;
    try { await api(`/api/tasks/${id}/comments/${encodeURIComponent(c.id)}`, 'DELETE'); toast('Commentaire supprimé.'); await loadAct(); paintAct(); cmp.sync(); S.hooks.refresh(); }
    catch (e) { toast(`Erreur : ${e.message}`); }
  }

  // ---- le champ du commentaire, en bas de l'activité ----
  function composer() {
    const key = `td:c:${id}`;
    const ta = h('textarea', { class: 'ta-in', 'data-key': key, rows: 2, placeholder: 'Écris un commentaire…', 'aria-label': 'Commentaire sur la tâche' });
    ta.value = S.drafts[key] || '';
    const pk = imagePicker({ key, compact: true, onChange: () => sync() }).bind(ta);
    const sendTxt = h('span', { text: 'Envoyer à l\'agent' });
    const bOk = h('button', { type: 'button', class: 'primary', 'data-key': `${key}:ok`, title: `Commenter (${pasteKey()}+Entrée)` }, icon('comment', 'xs'), h('span', { text: 'Commenter' }));
    const bSend = h('button', { type: 'button', 'data-key': `${key}:send` }, icon('send', 'xs'), sendTxt);
    const bFix = h('button', { type: 'button', class: 'ta-fix', 'data-key': `${key}:fix`, hidden: true }, icon('refresh', 'xs'), h('span', { text: 'Demander une correction' }));
    const bQuick = h('button', { type: 'button', class: 'ta-fix', 'data-key': `${key}:quick`, hidden: true }, icon('bolt', 'xs'), h('span', { text: 'Correction rapide' }));
    const fixRow = h('div', { class: 'ta-btns', hidden: true }, bFix, bQuick);      // les deux corrections, sur leur ligne
    const el = h('div', { class: 'ta-cmp' }, ta, pk.el, fixRow, h('div', { class: 'ta-btns' }, pk.btn || null, h('span', { class: 'grow' }), bSend, bOk));
    const fit = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(220, Math.max(58, ta.scrollHeight + 2))}px`; };
    ta.addEventListener('input', () => { S.drafts[key] = ta.value; fit(); });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); post(false, bOk); } });
    let sending = false;
    async function imagesReady(btn) {
      if (pk.busy()) {
        btn.setAttribute('aria-busy', 'true'); toast('Envoi des images en cours…');
        try { if (pk.settled) await pk.settled(); else while (pk.busy()) await new Promise((r) => setTimeout(r, 120)); } finally { btn.removeAttribute('aria-busy'); }
      }
      if (pk.failed && pk.failed()) { toast('Une image n\'est pas partie : retire-la (×) ou clique dessus pour réessayer.'); return false; }
      return true;
    }
    const clear = () => { ta.value = ''; delete S.drafts[key]; pk.clear(); fit(); };
    async function post(send, btn) {
      if (sending) return;
      if (!(await imagesReady(btn))) return;
      const text = ta.value.trim(); const ids = pk.ids();
      if (!text && !ids.length) { toast('Écris un commentaire ou joins une image.'); ta.focus(); return; }
      sending = true; sync();
      try {
        const r = await api(`/api/tasks/${id}/comments`, 'POST', { text, images: ids, send: !!send });
        clear(); st.stick = true;
        if (send) toast(r && r.sent ? `${cap(sentText(r.sent, slotOf))}.` : `Commentaire gardé, mais pas envoyé : ${(r && r.why) || 'aucun agent ne peut le recevoir'}.`);
        else toast('Commentaire ajouté.');
        await loadAct(); paintAct(); S.hooks.refresh();
      } catch (e) { toast(`Erreur : ${e.message}`); }
      finally { sending = false; sync(); }
    }
    async function fix(direct) {
      const rv = st.act && st.act.review; if (!rv || sending) return;
      const text = ta.value.trim();
      if (!text) { toast(pk.ids().length ? 'Écris aussi ce qu\'il faut corriger : les images accompagnent ton texte.' : 'Écris ce qu\'il faut corriger.'); ta.focus(); return; }
      if (!(await imagesReady(direct ? bQuick : bFix))) return;
      const ids = pk.ids(); sending = true; sync();
      try {
        await api(`/api/gates/${rv.gateId}`, 'POST', { decision: 'fix', comment: text, ...(ids.length ? { images: ids } : {}), ...(direct ? { direct: true } : {}) });
        clear(); st.stick = true;
        toast(`Correction ${direct ? 'rapide ' : ''}envoyée${direct && rv.direct ? ` ${toWho(rv.direct.label)}` : rv.fixTarget && rv.fixTarget.label ? ` ${toWho(rv.fixTarget.label)}` : ''} : ${st.t.key} repasse En cours.`);
        await loadTasks(st.t.project).catch(() => {}); await refresh(true); S.hooks.refresh();
      } catch (e) { toast(`Erreur : ${e.message}`); }
      finally { sending = false; sync(); }
    }
    offClick(bOk, () => post(false, bOk)); offClick(bSend, () => post(true, bSend)); offClick(bFix, () => fix()); offClick(bQuick, () => fix(true));
    function sync() {
      const a = st.act; const s = a && a.send; const rv = a && a.review; const ok = !!(s && s.mode);
      // l'agent visé, nommé comme dans le reste du panneau (sa place: « Envoyer à Dev 4 »), pas avec le numéro du hub
      const label = ok && s.label ? sendLabel(s, slotOf) : 'Envoyer à l\'agent';
      if (sendTxt.textContent !== label) sendTxt.textContent = label;
      setWhy(bSend, !a ? st.actErr || 'Chargement de l\'activité…' : !ok ? cap((s && s.why) || 'aucun agent ne peut recevoir de message pour cette tâche.') : '');
      if (ok) bSend.title = `${label} : ton commentaire (texte et images) part à l'agent, et reste dans l'activité.`;
      const answer = !!(s && s.mode === 'answer');
      bSend.classList.toggle('primary', answer); bOk.classList.toggle('primary', !answer);
      fixRow.hidden = bFix.hidden = !rv; bQuick.hidden = !(rv && rv.direct);
      if (rv && rv.direct) bQuick.title = quickTitle(rv.direct);
      if (rv) {
        setWhy(bFix, rv.fixTarget === null ? rv.fixWhy || 'Aucune étape d\'agent ne mène à cette relecture : personne ne peut recevoir une correction. Valide, ou corrige le workflow.' : '');
        if (rv.fixTarget) bFix.title = `Ton commentaire part ${toWho(rv.fixTarget.label || rv.fixTarget.stepId)} comme correction, et la tâche repasse En cours.`;
        else if (rv.fixTarget === undefined) bFix.title = 'La correction repart vers l\'agent, et la tâche repasse En cours.';
      }
      // pendant l'envoi: occupé, pas désactivé (un bouton désactivé perdrait le focus); « sending » empêche un double envoi
      for (const b of [bOk, bSend, bFix, bQuick]) { if (sending) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy'); }
    }
    requestAnimationFrame(fit);
    return { el, sync, focus: () => { ta.focus(); ta.scrollIntoView({ block: 'nearest' }); }, add: (files) => pk.add(files) };
  }

  // ---- images: déposées sur le détail ou collées (le panneau a le focus) → pièces jointes; sur l'activité → le commentaire ----
  const isFiles = (e) => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  const over = (on) => { st.dragFiles = on; root.classList.toggle('drop-on', on); };
  main.addEventListener('dragover', (e) => { if (!isFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; over(true); });
  main.addEventListener('dragleave', (e) => { if (!main.contains(e.relatedTarget)) over(false); });
  main.addEventListener('drop', (e) => { if (!isFiles(e)) return; e.preventDefault(); over(false); addFiles([...e.dataTransfer.files]); });
  side.addEventListener('dragover', (e) => { if (!isFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  side.addEventListener('drop', (e) => { if (!isFiles(e) || e.defaultPrevented) return; e.preventDefault(); cmp.add([...e.dataTransfer.files]); });
  function onPaste(e) {
    if (cmp.el.contains(e.target)) return;                          // le champ du commentaire a son propre sélecteur d'images
    const dt = e.clipboardData; if (!dt) return;
    let files = [...(dt.files || [])];
    if (!files.length && dt.items) files = [...dt.items].filter((x) => x.kind === 'file').map((x) => x.getAsFile()).filter(Boolean);
    const imgs = files.filter((f) => /^image\//.test(f.type)); if (!imgs.length) return;
    const field = e.target && e.target.closest && e.target.closest('input, textarea'); const text = (dt.getData('text/plain') || '').trim();
    // dans un champ, un texte accompagné de son aperçu (Word, Excel…) se colle comme du texte
    if (field && text && !/^(https?:|file:|blob:|data:)\S*$/i.test(text) && !/^[^\n]*\.(png|jpe?g|gif|webp)$/i.test(text)) return;
    e.preventDefault(); addFiles(imgs);
  }
  root.addEventListener('paste', onPaste);

  function mounted() {
    paintNow(); paintAct(); cmp.sync();
    Promise.all([extras(), loadAct()]).then(() => { if (S.drawer === d) paint(true); });
  }
  return { root, refresh, mounted, soon, paste: onPaste, has: (runId) => workersOf(st.t).some((w) => w.runId === runId) };
}
