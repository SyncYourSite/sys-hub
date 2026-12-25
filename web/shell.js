// Coque de l'interface (barre latérale): sélecteur de projet, navigation groupée, équipe du projet, serveurs.
// Le projet choisi est le contexte de tout le reste (cockpit, tâches, équipe, Git). Il est gardé dans le navigateur, et chaque
// changement de projet demande au hub d'enregistrer le contexte du projet quitté dans les Brains (voir app.js, switchProject).
import { S, $, h, fill, hueOf } from './core.js';
import { icon, pipesOf } from './flow.js';
import { allProjects, openDeleteProject, projOf } from './projects.js';
import { teamModel, teamTree } from './team.js';

export const NAV = [
  { label: 'Projet', items: [['cockpit', 'Cockpit', 'layout'], ['tasks', 'Tâches', 'kanban'], ['canvas', 'Projets', 'repo'], ['workflows', 'Workflows', 'merge'], ['debug', 'Mode debug', 'test'], ['code', 'VS Code', 'code'], ['activity', 'Activité', 'pulse'], ['sessions', 'Sessions', 'term']] },
  { label: 'Administration', items: [['settings', 'Réglages du projet', 'gear'], ['nodes', 'Serveurs', 'server'], ['infra', 'Infrastructure', 'box'], ['mcp', 'Connexions', 'plug'], ['agents', 'Agents & skills', 'agent'], ['search', 'Brains', 'brain']] },
];
export const TAB_IDS = NAV.flatMap((g) => g.items.map((i) => i[0]));

const avatar = (name) => { const el = h('span', { class: 'ps-av', 'aria-hidden': 'true', text: (name || '?').replace(/[^a-z0-9]/gi, '').slice(0, 1) || '?' }); el.style.setProperty('--h', String(hueOf(name || '?'))); return el; };

/** Les projets connus (dépôts clonés sur les serveurs + dossiers de projets des Brains). */
export const projectNames = () => (S.state ? allProjects().map((p) => p.name) : []);

/** Garde un projet valide sélectionné: le dernier choisi, sinon le premier. Le projet actif disparu (supprimé, ici ou dans
 *  un autre onglet): plus rien de lui à l'écran (cockpit, tâches…), comme après un changement de projet, sans enregistrer
 *  son contexte (il n'existe plus); plus aucun projet: aucun projet actif. La page Projets ouverte sur un projet disparu
 *  (ses workflows, ou l'un d'eux): retour à la liste des projets, sans ses boutons (lancer, nouveau workflow…). */
export function ensureProject() {
  const names = projectNames();
  if (S.project && S.state && !names.includes(S.project)) { S.project = ''; S.slots = {}; S.ck = null; S.tasks = null; S.tasksErr = null; S.setErr = null; S.tkq = ''; }
  const here = projOf();
  if (here && S.state && !names.includes(here)) { S.proj = ''; S.pipelineId = ''; S.runId = null; S.snap = null; S.defn = null; S.selectedEdge = null; S.cvTarget = null; S.cvKey = ''; }
  if (!names.length) return '';
  if (!S.project) {
    let saved = ''; try { saved = localStorage.getItem('hubProject') || ''; } catch { /* stockage indisponible */ }
    S.project = names.includes(saved) ? saved : names[0];
  }
  return S.project;
}

let lastCounts = {};
/** Navigation: « Projet » toujours ouvert; « Administration » repliée (sauf si tu y es), pour laisser l'équipe visible. */
export function renderNav(counts = lastCounts) {
  lastCounts = counts;
  const item = ([id, t, ic]) => { const c = counts[id];
    return h('button', { class: `nav-i${S.tab === id ? ' active' : ''}`, 'data-tab': id, id: `tab-${id}`, 'aria-current': S.tab === id ? 'page' : null, onclick: () => S.hooks.goTab(id) },
      icon(ic), h('span', { text: t }), c && c.n ? h('span', { class: `cnt${c.attn ? ' attn' : ''}`, text: String(c.n), title: c.title || '' }) : null); };
  fill($('#tabs'), NAV.map((g, gi) => {
    if (gi === 0) return h('div', { class: 'nav-g' }, h('div', { class: 'nav-l', text: g.label }), g.items.map(item));
    const here = g.items.some((i) => i[0] === S.tab); const open = here || !!S.navAdmin;
    const attn = g.items.some((i) => counts[i[0]] && counts[i[0]].attn);
    return h('div', { class: 'nav-g' },
      h('button', { class: 'nav-l nav-fold', 'data-key': 'nav-admin', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': 'nav-admin-list', disabled: here,
        title: here ? '' : open ? 'Replier' : 'Afficher les réglages, serveurs, connexions…', onclick: () => { S.navAdmin = !open; renderNav(); } },
      h('span', { text: g.label }), !open && attn ? h('span', { class: 'cnt attn', text: '!' }) : null, h('span', { class: 'grow' }), icon(open ? 'chevron' : 'chevrons', 'xs')),
      // toujours dans la page (aria-controls doit viser un élément qui existe), caché quand le groupe est replié
      h('div', { class: 'nav-items', id: 'nav-admin-list', hidden: !open }, g.items.map(item)));
  }));
}

/** Petits écrans: la barre latérale est un tiroir, ouvert par le bouton « Menu ». */
export function setNav(open, focusBack = false) {
  const app = $('#app'); const btn = $('#nav-toggle'); if (!app) return;
  const was = app.classList.contains('nav-open'); app.classList.toggle('nav-open', open);
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open && !was) { const f = $('#tabs .nav-i.active') || $('#proj-btn'); if (f) setTimeout(() => f.focus(), 30); }
  if (!open && was && focusBack && btn) btn.focus();
}
document.addEventListener('click', (e) => {
  const app = $('#app'); if (!app || !e.target.closest) return;
  if (e.target.closest('#nav-toggle')) { setNav(!app.classList.contains('nav-open')); return; }
  if (app.classList.contains('nav-open') && !e.target.closest('#side')) setNav(false);
});
// Échap ferme une couche à la fois: la touche traitée ici est marquée (preventDefault), le tiroir ouvert reste (app.js)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented && $('#app')?.classList.contains('nav-open') && !S.projMenu) { e.preventDefault(); setNav(false, true); } });

export function renderProjectSwitch() {
  const el = $('#proj-switch'); if (!el) return;
  const names = projectNames(); const cur = S.project;
  const pipes = S.state ? pipesOf(cur).length : 0;
  const open = !!S.projMenu;
  // rien n'a changé: on ne reconstruit pas (le menu ouvert et le focus clavier restent où ils sont)
  const sig = JSON.stringify([names, cur, pipes, open]); if (el.dataset.sig === sig && el.childElementCount) return; el.dataset.sig = sig;
  // un bouton qui déplie une liste de projets (pas un « menu » ARIA): Entrée ouvre, flèches pour choisir, Échap referme
  const btn = h('button', { class: 'ps-btn', id: 'proj-btn', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': 'proj-menu', title: 'Changer de projet',
    'aria-label': cur ? `Projet : ${cur}. Changer de projet` : 'Choisir un projet',
    onclick: (e) => { e.stopPropagation(); setProjMenu(!S.projMenu); } },
  avatar(cur || '?'), h('span', { class: 'ps-t', 'aria-hidden': 'true' }, h('b', { text: cur || 'Aucun projet' }), h('span', { text: cur ? `${pipes} workflow${pipes > 1 ? 's' : ''} · projet actif` : 'ajoute un dépôt' })), icon('chevrons'));
  const menu = open ? h('div', { class: 'menu', id: 'proj-menu', onkeydown: menuKeys }, h('div', { class: 'ml', id: 'proj-menu-l', text: 'Projets' }),
    h('ul', { class: 'menu-list', 'aria-labelledby': 'proj-menu-l' }, names.map((n) => h('li', {}, h('button', { 'aria-current': n === cur ? 'true' : null, class: n === cur ? 'on' : '', 'data-project': n,
      onclick: () => { setProjMenu(false, true); S.hooks.switchProject(n); } }, avatar(n), h('span', { class: 'mi-t', text: n }), n === cur ? icon('check', 'xs') : null)))),
    // le focus revient d'abord sur le bouton du projet: c'est lui que le tiroir retrouve à sa fermeture
    h('hr'), h('button', { 'data-key': 'proj-add', title: 'Ajouter un dépôt GitHub', onclick: () => { setProjMenu(false, true); S.hooks.openDrawer({ type: 'addrepo' }); } }, icon('plus', 'xs'), h('span', { class: 'mi-t', text: 'Ajouter un projet' })),
    // le projet actif: ses réglages, et sa suppression (une fenêtre dit d'abord ce qui serait supprimé et perdu). Petit écran:
    // le tiroir de navigation se referme d'abord (la fenêtre passe dessous sinon), le focus revient ensuite au bouton « Menu »
    cur ? [h('hr'), h('div', { class: 'ml', text: `Projet ${cur}` }),
      h('button', { 'data-key': 'proj-settings', onclick: () => { setProjMenu(false, true); S.hooks.goTab('settings'); } }, icon('gear', 'xs'), h('span', { class: 'mi-t', text: 'Réglages du projet' })),
      h('button', { 'data-key': 'proj-delete', class: 'pdel-danger', onclick: () => { setProjMenu(false, true); if ($('#app')?.classList.contains('nav-open')) setNav(false, true); openDeleteProject(cur); } },
        icon('trash', 'xs'), h('span', { class: 'mi-t', text: 'Supprimer le projet…' }))] : null) : null;
  fill(el, btn, menu);
}
function setProjMenu(open, focusBtn = false) {
  S.projMenu = open; renderProjectSwitch();
  if (open) { const f = $('#proj-menu button.on') || $('#proj-menu button'); if (f) f.focus(); }
  else if (focusBtn) { const b = $('#proj-btn'); if (b) b.focus(); }
}
function menuKeys(e) {
  const list = [...document.querySelectorAll('#proj-menu button')]; const i = list.indexOf(document.activeElement);
  const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: list.length - 1 }[e.key];
  if (to === undefined || !list.length) return;
  e.preventDefault(); list[(to + list.length) % list.length].focus();
}
document.addEventListener('click', (e) => { if (S.projMenu && !e.target.closest('#proj-switch')) setProjMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented && S.projMenu) { e.preventDefault(); setProjMenu(false, true); } });
document.addEventListener('focusin', (e) => { if (S.projMenu && !e.target.closest('#proj-switch')) setProjMenu(false); });

/** L'équipe du projet (croquis: colonne de gauche). Un clic ouvre le terminal de l'agent dans le cockpit. */
export function renderTeamSide() {
  const el = $('#side-team'); if (!el || !S.state) return;
  if (!S.project) { fill(el); return; }
  const model = teamModel(S.project);
  fill(el, h('div', { class: 'side-title' }, 'Équipe', h('span', { class: 'grow' }),
    h('button', { class: 'ghost tt-more', 'data-key': 'side-settings', title: 'Nombre d\'agents, serveurs, outils et MCP', onclick: () => S.hooks.goTab('settings') }, icon('gear', 'xs'))),
  teamTree(model, { selected: S.ck && S.ck.focus, onPick: (a) => S.hooks.focusAgent(a) }));
}
