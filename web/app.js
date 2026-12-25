// Coque de l'interface: onglets, colonne des machines, flux en direct, actualisation. Les pages vivent dans pages.js / canvas.js / drawer.js.
import { S, $, h, fill, api, toast, token, tint } from './core.js';
import { feedOf, loadFeed, pushActivity, loadActivity } from './blocks.js';
import { buildCanvasPage, updateCanvas, canvasKey, onRunFeed } from './canvas.js';
import { notifyFromState, notifyFromItems, browserAlertsButton } from './notify.js';
import { openDrawer, closeDrawer, renderDrawer, loadSetup } from './drawer.js';
import { renderInfraPage, healthOf, machineLine, machineShort, machineIcon, loadVscode } from './infra.js';
import { onDockerLive, loadSideStacks, runningContainers } from './docker.js';
import { appsTick, onAppsLive } from './apps.js';
import { renderAgentsPage, loadAgents } from './agents.js';
import { renderProjectsPage, renderWorkflowsPage, projOf } from './projects.js';
import { renderWorkflowsEditor } from './workflows.js';
import { renderCodePage } from './vsweb.js';
import { renderBrainsPage } from './brains.js';
import { icon } from './flow.js';
import { renderActivityPage, appendLive, renderLivePanel, renderSessionsPage, updateTerms, renderNodesPage, updateMcp } from './pages.js';
import { TAB_IDS, renderNav, renderProjectSwitch, renderTeamSide, ensureProject, setNav } from './shell.js';
import { renderCockpit, onCockpitFeed, cockpitLoad, focusAgent } from './cockpit.js';
import { renderTasksPage, loadTasks } from './tasks.js';
import { renderSettingsPage, loadProjectConf, saveContextOf } from './settings.js';
import { onObserver } from './observer.js';
import { renderDebugPage, onDebug } from './debug.js';

// l'adresse garde la page ouverte (#cockpit, #tasks…): un rechargement revient au même endroit; le cockpit par défaut
const tabFromHash = () => { const t = location.hash.replace(/^#/, ''); return TAB_IDS.includes(t) ? t : 'cockpit'; };
S.tab = tabFromHash();

// ---------- thème ----------
function applyTheme(t) { document.documentElement.setAttribute('data-theme', t); }
function initTheme() {
  let t = 'dark';
  try { t = localStorage.getItem('hubTheme') || 'dark'; } catch { /* stockage indisponible: on garde le sombre */ }
  applyTheme(t === 'light' ? 'light' : 'dark');
  $('#theme-btn').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    applyTheme(next);
    try { localStorage.setItem('hubTheme', next); } catch { /* ignoré */ }
  });
}

// ---------- coque ----------
function renderChrome() {
  const tasksOpen = S.tasks && S.tasks.project === S.project ? S.tasks.items.filter((t) => !t.parentId && t.status !== 'done').length : 0;
  const review = S.tasks && S.tasks.project === S.project ? S.tasks.items.filter((t) => !t.parentId && t.status === 'review').length : 0;
  renderNav({ tasks: { n: review || tasksOpen, attn: review > 0, title: review ? `${review} tâche(s) à relire` : 'tâches ouvertes' } });
  renderProjectSwitch();
  const n = S.state ? S.state.inbox.length : 0;
  $('#inbox-count').textContent = String(n); $('#inbox-btn').classList.toggle('has', n > 0);
  const c = $('#conn'); c.classList.toggle('on', S.connected); c.textContent = S.connected ? 'en direct' : 'hors ligne';
  const live = $('#live-count'); if (live) live.textContent = S.connected ? 'en direct' : 'reconnexion…';
  // la colonne de droite n'a pas de sens sur la page Activité (même flux en double) ni en édition d'un workflow (le graphe a besoin de la largeur)
  document.getElementById('app').dataset.tab = S.tab === 'canvas' && !S.pipelineId ? 'canvas-list' : S.tab === 'canvas' && !S.runId ? 'canvas-edit' : S.tab;
  if (!renderChrome.alerts) { renderChrome.alerts = true; const b = browserAlertsButton(); if (b) $('.foot-row').prepend(b); }
  renderSide();
}
function goTab(id) {
  // re-cliquer « Projets » quand on y est déjà: retour à la liste des projets (étape ①)
  if (id === 'canvas' && S.tab === 'canvas') { S.proj = ''; S.pipelineId = ''; S.runId = null; S.snap = null; S.defn = null; }
  S.tab = id; S.cvKey = ''; setNav(false);
  if (location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
  renderChrome(); render(); refresh();
}
S.hooks.goTab = goTab;
window.addEventListener('hashchange', () => { const t = tabFromHash(); if (t !== S.tab) goTab(t); });

/** Changer de projet: le hub enregistre d'abord le contexte du projet quitté dans les Brains (sans bloquer l'interface). */
async function switchProject(name) {
  const prev = S.project; if (!name || name === prev) { renderChrome(); return; }
  if (prev) saveContextOf(prev).catch(() => {});
  S.project = name; S.slots = {}; S.ck = null; S.tasks = null; S.tasksErr = null; S.setErr = null; S.tkq = ''; setNav(false);
  try { localStorage.setItem('hubProject', name); } catch { /* stockage indisponible */ }
  if (S.tab === 'canvas') { S.proj = name; S.pipelineId = ''; S.runId = null; S.snap = null; S.defn = null; }
  renderChrome(); render(); refresh();
}
S.hooks.switchProject = switchProject;
S.hooks.focusAgent = (a) => { if (S.tab !== 'cockpit') goTab('cockpit'); focusAgent(a); };

function renderSide() {
  renderTeamSide();
  appsTick(renderTeamSide);                                          // HÉBERGEMENT: état des applications en direct
  const el = $('#side-nodes'); if (!el || !S.state) return;
  const runs = S.state.runs;
  const busy = new Set(runs.filter((r) => ['running', 'starting'].includes(r.state)).map((r) => r.nodeId));
  const needs = new Set(runs.filter((r) => r.state === 'waiting_human').map((r) => r.nodeId));
  // à droite du nom: seulement ce qui mérite d'être lu (ta réponse attendue, session en cours, machine hors service)
  const say = (n) => (n.paused ? ['en pause', ''] : needs.has(n.id) ? ['à traiter', 'attn'] : busy.has(n.id) ? ['session en cours', 'busy'] : n.state === 'down' ? ['injoignable', 'bad'] : n.state === 'degraded' ? ['dégradée', 'attn'] : n.state === 'ok' ? ['', ''] : ['à vérifier', '']);
  // arbre des machines: système, sessions en cours (étape · projet), espaces de travail sur le disque
  const RI = { build: 'code', qa: 'test', test: 'test', architect: 'design', review: 'eye', docs: 'doc' };
  fill(el, S.state.nodes.map((n) => { const [txt, cls] = say(n); const hl = healthOf(n);
    const act1 = runs.filter((r) => r.nodeId === n.id && ['running', 'starting', 'waiting_human'].includes(r.state));
    const ctrs = (n.caps || []).includes('docker') ? runningContainers(n.id) : null;
    return h('div', { class: 'ngroup' },
      h('button', { class: `nrow ${cls}`, 'data-node': n.id, onclick: () => goTab('nodes') }, tint(h('span', { class: 't', text: n.id }), n.id), h('span', { class: 's', text: txt })),
      machineShort(n) ? h('div', { class: 'nsub', title: machineLine(n) }, icon(machineIcon(n), 'xs'), machineShort(n)) : null,
      // les sessions des AUTRES projets restent visibles ici (celles du projet actif sont dans l'équipe, au-dessus)
      act1.filter((r) => r.repo !== S.project).map((r) => h('button', { class: 'nkid', 'data-key': `nkid:${r.id}`, title: 'Ouvrir la console', onclick: () => openDrawer({ type: 'run', id: r.id }) }, icon(r.preview ? 'play' : RI[r.role] || 'agent', 'xs'), h('span', { class: 'nk-t', text: `${r.preview ? 'application de test' : r.stepId || r.role || 'session'}${r.repo ? ` · ${r.repo}` : ''}` }), h('span', { class: `nk-d ${r.state === 'waiting_human' ? 'attn' : 'run'}` }))),
      // VM Docker: ses conteneurs en marche (service · tâche), un clic ouvre la page Infrastructure
      ctrs ? (ctrs.length ? ctrs.slice(0, 8).map((c) => h('button', { class: 'nkid', 'data-key': `nctr:${n.id}:${c.name}`, title: `${c.stack.label}${c.ports && c.ports.length ? ` · ${c.ports.slice(0, 3).join(' ')}` : ''} · ouvrir Infrastructure`, onclick: () => goTab('infra') },
        icon(c.browser ? 'globe' : 'box', 'xs'), h('span', { class: 'nk-t', text: `${c.browser ? 'navigateur de test' : c.service || c.name}${ctrTag(c.stack)}` }), h('span', { class: 'nk-d run' })))
        : h('div', { class: 'nsub', text: 'aucun conteneur en marche' })) : null,
      ctrs && ctrs.length > 8 ? h('button', { class: 'nkid muted', onclick: () => goTab('infra'), text: `+ ${ctrs.length - 8} autres conteneurs` }) : null); }));
  if (!S.state.nodes.length) fill(el, h('div', { class: 'hint pad', text: 'Aucune machine.' }));
  sideStacks();
}
/** « · REME-1 » pour un conteneur de workflow (la tâche, sans son titre), « · gardé » pour un conteneur gardé. */
const ctrTag = (st) => (st.kind === 'pipeline' ? (/^[A-Z][A-Z0-9]*-\d+/.exec((st.label.split(' · ')[1] || '').trim()) || [''])[0].replace(/^./, (x) => ` · ${x}`) : st.kind === 'keep' ? ' · gardé' : '');
let sideSig = '';
/** Recharge la liste des conteneurs (30 s au plus) et repeint la colonne si elle a changé. */
function sideStacks() {
  loadSideStacks().then((fresh) => {
    if (!fresh) return;
    const sig = JSON.stringify((S.state.nodes || []).map((n) => (runningContainers(n.id) || []).map((c) => c.name)));
    if (sig !== sideSig) { sideSig = sig; renderSide(); }
  }).catch(() => {});
}
setInterval(() => { if (S.state) sideStacks(); }, 30000);

function render() {
  if (!S.state) return;
  // rôles (skills) et accès VS Code: chargés une fois, puis rafraîchis de temps en temps; les fenêtres se mettent à jour ensuite
  if (!S.extrasAt || Date.now() - S.extrasAt > 20000) { S.extrasAt = Date.now(); Promise.all([loadAgents(), loadVscode()]).then(() => { if (S.tab === 'canvas' && S.cv) updateCanvas(); }); }
  ensureProject();
  renderChrome();
  if (S.tab === 'cockpit') renderCockpit();
  else if (S.tab === 'tasks') renderTasksPage();
  else if (S.tab === 'settings') renderSettingsPage();
  else if (S.tab === 'debug') renderDebugPage();
  else if (S.tab === 'activity') renderActivityPage();
  else if (S.tab === 'sessions') renderSessionsPage();
  else if (S.tab === 'infra') renderInfraPage();
  else if (S.tab === 'agents') { if (!$('#main .page.agents')) renderAgentsPage(); }
  else if (S.tab === 'code') renderCodePage();
  else if (S.tab === 'workflows') renderWorkflowsEditor().catch((e) => toast(`Workflows : ${e.message}`));   // redessinée après chaque action, pas à chaque événement
  else if (S.tab === 'canvas') {
    if (!S.pipelineId) { if (projOf()) renderWorkflowsPage(); else renderProjectsPage(); return; }   // étapes ① et ②
    // en arrivant sur un workflow qui tourne, on montre directement ses consoles (le choix « Édition » reste possible)
    if (S.runId === null && S.defn && S.defn.id === S.pipelineId && S.defn.pipeline) {
      const live = S.state.pipelineRuns.find((r) => r.pipeline === S.defn.pipeline.name && ['running', 'waiting', 'stuck'].includes(r.state));
      S.runId = live ? live.id : ''; if (live) { S.snap = null; refresh(); return; }
    }
    if (S.cvKey !== canvasKey() || !S.cv || !$('#cv-bar')) buildCanvasPage();
    updateCanvas();
  } else if (S.tab === 'nodes') renderNodesPage();
  else if (S.tab === 'mcp') { if (S.mcp) updateMcp(); else fill($('#main'), h('div', { class: 'page' }, h('div', { class: 'hint', text: 'Chargement…' }))); }
  else renderBrainsPage();   // construite une fois (Obsidian n'est pas rechargé), puis mise à jour
  renderLivePanelIfEmpty();
  if (S.drawer && (S.drawer.type === 'inbox' || S.drawer.type === 'proposals')) renderDrawer();
  if (S.drawer && S.drawer.ui && S.drawer.ui.update) S.drawer.ui.update().catch(() => {});
  if (S.drawer && S.drawer.type === 'gate' && S.drawer.pending && !S.state.inbox.some((i) => i.gateId === S.drawer.id)) { S.drawer.pending = false; renderDrawer(); }
}
function renderLivePanelIfEmpty() { const el = $('#live-feed'); if (el && !el.children.length) renderLivePanel(); }
S.hooks.render = render;
S.hooks.refresh = refresh;
S.hooks.openDrawer = openDrawer;
S.hooks.closeDrawer = closeDrawer;
S.hooks.renderDrawer = renderDrawer;

// ---------- actualisation ----------
let busy = false; let again = false;
async function refresh() {
  if (busy) { again = true; return; }
  busy = true;
  try {
    do {
      again = false;
      S.state = await api('/api/state');
      ensureProject();
      if (!S.act.loaded) await loadActivity().catch(() => {});
      // le projet actif: ses réglages (équipe, serveurs) et ses tâches servent à la barre latérale sur toutes les pages
      if (S.project) await Promise.all([loadProjectConf(S.project).catch(() => {}), loadTasks(S.project).then(() => { S.tasksErr = null; }, (e) => { S.tasksErr = e.message; })]);
      if (S.tab === 'cockpit') await cockpitLoad().catch(() => {});
      if (S.tab === 'canvas' && S.pipelineId && (!S.defn || S.defn.id !== S.pipelineId)) S.defn = await api(`/api/pipelines/${S.pipelineId}`);
      if (S.tab === 'canvas' && S.runId) {
        S.snap = await api(`/api/pipeline-runs/${S.runId}`);
        // toute la session de chaque étape (passages, reprises, discussions), pour la console
        await Promise.all(S.snap.steps.flatMap((s) => (s.chain && s.chain.length ? s.chain.slice(-12).map((x) => x.id) : s.runId ? [s.runId] : [])).map((id) => loadFeed(id).catch(() => {})));
      }
      if (S.tab === 'nodes') S.setupInfo = await api('/api/setup').catch(() => S.setupInfo);
      if (S.tab === 'mcp') S.mcp = await api('/api/mcp').catch(() => S.mcp);
      if (S.tab === 'sessions') await Promise.all(S.state.runs.filter((r) => ['running', 'starting', 'waiting_human', 'pending'].includes(r.state)).map((r) => loadFeed(r.id).catch(() => {})));
      S.proposals = await api('/api/proposals').catch(() => S.proposals);
      notifyFromState(S.state);
      render();
      if (S.tab === 'sessions') updateTerms();
    } while (again);
  } catch (e) { if (e.message !== 'jeton requis') toast(`Erreur: ${e.message}`); }
  finally { busy = false; }
}
let timer = null; const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 250); };

// ---------- flux en direct (SSE) ----------
const nodeOfRun = (id) => { const r = S.state && S.state.runs.find((x) => x.id === id); return r ? r.nodeId || null : null; };

function onRunEvent(p) {
  const f = feedOf(p.runId);
  if (p.seq > f.seq) { f.items.push(...p.items); f.seq = p.seq; }
  const node = p.nodeId || nodeOfRun(p.runId);
  p.items.forEach((it, i) => {
    const row = { key: `e${p.runId}:${p.seq}:${i}`, ts: p.ts || Date.now(), source: 'session', node, run: p.runId, level: it.kind === 'error' || it.kind === 'denied' ? 'warn' : 'info', kind: it.kind, text: it.text };
    if (pushActivity(row)) appendLive(row);
  });
  onRunFeed(p.runId);
  onCockpitFeed(p.runId, p.items);
  if (S.drawer && S.drawer.ui && S.drawer.ui.has && S.drawer.ui.has(p.runId)) S.drawer.ui.redraw();
  notifyFromItems(p.runId, p.items);
  if (S.tab === 'sessions') updateTerms();
}
function onLog(e) {
  const row = { key: `l${e.id}`, ts: e.ts, source: e.source, node: e.node_id, run: e.run_id, level: e.level, kind: e.kind, text: e.text };
  if (pushActivity(row)) appendLive(row);
}
// l'application de test d'une relecture vient de changer d'état: panneau à jour, et ouvert tout seul quand elle est prête
// (sans prendre le focus: tu écris peut-être ailleurs; l'annonce passe par le message en bas de l'écran)
async function onPreview(gateId) {
  if (S.drawer && S.drawer.type === 'gate' && S.drawer.id === gateId) { renderDrawer(); return; }
  if (S.drawer) return;
  try {
    const g = await api(`/api/gates/${gateId}`);
    if (g.state === 'pending' && g.preview && g.preview.state === 'ready' && !S.drawer) {
      if (S.tab === 'debug') { toast('Une application est prête à relire : ouvre « À traiter » quand tu as fini ton test.'); return; }      // le panneau couvrirait ton test
      openDrawer({ type: 'gate', id: gateId }, { focus: false }); toast('Application de test prête : la relecture est ouverte à droite.');
    }
  } catch { /* porte disparue */ }
}
async function onSetup(id) {
  try { await loadSetup(id); } catch { /* la machine a pu disparaître */ }
  if (S.drawer && S.drawer.type === 'setup' && S.drawer.node === id) renderDrawer();
  if (S.tab === 'nodes') soon();
}
function onPayload(type, payload) {
  if (type === 'run:event' && payload) onRunEvent(payload);
  else if (type === 'log' && payload) onLog(payload);
  else if (type === 'setup') onSetup(String(payload));
  else if (type === 'preview' && payload) onPreview(String(payload));
  // l'observateur de la relecture a vu du nouveau: seul son bloc du tiroir se redessine (focus et brouillon restent)
  else if (type === 'observer' && payload) void onObserver(String(payload));
  else if (type === 'debug' && payload) onDebug(String(payload));      // mode debug: seule sa page se met à jour
  else if (type === 'docker-live') { onDockerLive(payload); onAppsLive(payload); }   // direct de la VM Docker: pas de rechargement général
  else if (type === 'proposal') { soon(); if (S.drawer && (S.drawer.type === 'proposal' || S.drawer.type === 'proposals')) setTimeout(renderDrawer, 300); }
  // la tâche ouverte dans le tiroir suit toute seule (tasks.js: agents, statut, branche, sous-tâches), sauf pendant que tu y écris
  else if (type === 'tasks') soon();
  else if (type === 'project') { if (payload === S.project) loadProjectConf(S.project, true).then(soon, soon); else soon(); }
  else soon();
}
async function listen() {
  for (;;) {
    try {
      const headers = {}; if (token()) headers['x-hub-token'] = token();
      const r = await fetch('/api/events', { headers }); if (!r.ok) throw new Error(String(r.status));
      S.connected = true; renderChrome();
      const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await rd.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(chunk); const data = /^data: (.*)$/m.exec(chunk);
          if (!ev) continue; let payload = null; try { payload = data ? JSON.parse(data[1]) : null; } catch { /* ignoré */ }
          try { onPayload(ev[1], payload); } catch (e) { console.warn('événement ignoré:', e.message); }
        }
      }
    } catch { /* reconnexion */ }
    S.connected = false; renderChrome(); await new Promise((res) => setTimeout(res, 1200));
  }
}

// ---------- démarrage ----------
initTheme();
$('#inbox-btn').addEventListener('click', () => openDrawer({ type: 'inbox' }));
// Échap ferme une seule couche: la fenêtre modale d'abord (core.js), puis le menu des projets ou la navigation ouverte
// (shell.js, qui marque la touche comme traitée), et seulement ensuite le tiroir
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented) closeDrawer(); });
window.__hub = S;
renderChrome();
refresh(); listen(); setInterval(refresh, 6000);
