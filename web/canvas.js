// Page « Workflows »: graphe des étapes (fenêtres) et des flèches (missions). Édition ou live selon qu'un lancement est sélectionné.
import { S, $, h, fill, svg, api, act, toast, ago, fmtCost, stateChip, confirmDialog, lights } from './core.js';
import { questionUI, approvalUI, gateUI, retryUI } from './blocks.js';
import { renderConsole, composer, agentLabel } from './console.js';
import { icon, iconOf, purpose, explain, startsWhen, order, explainStuck, isStub, stubNodes, renderFlow, projects, isCommon } from './flow.js';
import { modelLabel, modelName } from './models.js';
import { roleExtras } from './agents.js';
import { bot } from './bot.js';
import { vscodeHref } from './infra.js';
import { openBrowserView } from './docker.js';
import { crumbs, projOf } from './projects.js';
import { loggedOut, claudeBanner } from './claude.js';

const ACTIVE_W = ['running', 'starting', 'waiting_human', 'waiting_gate'];
// vue d'un lancement: « board » = la frise + une vraie console par étape (par défaut), « graph » = boîtes et flèches
const view = () => S.liveView || (S.liveView = (() => { try { return localStorage.getItem('hubLiveView') || 'board'; } catch { return 'board'; } })());
function setView(v) { S.liveView = v; try { localStorage.setItem('hubLiveView', v); } catch { /* ignoré */ } S.hooks.render(); }

const PX = { edit: { w: 232, h: 88 }, live: { w: 380, h: 340 } };
function defaultPos(steps, edges, dx, dy) {
  const depth = {}; const q = steps.filter((s) => s.type === 'input').map((s) => s.id); q.forEach((id) => (depth[id] = 0));
  for (let i = 0; i < q.length; i++) for (const e of edges.filter((x) => x.from === q[i])) if (depth[e.to] === undefined) { depth[e.to] = depth[q[i]] + 1; q.push(e.to); }
  const cols = {}; for (const s of steps) (cols[depth[s.id] ?? 0] ||= []).push(s);
  const out = {};
  for (const [d, list] of Object.entries(cols)) list.sort((a, b) => ((a.ui && a.ui.y) || 0) - ((b.ui && b.ui.y) || 0)).forEach((s, row) => { out[s.id] = { x: 40 + Number(d) * dx, y: 50 + row * dy }; });
  return out;
}
export const current = () => (S.snap ? { steps: S.snap.steps, edges: S.snap.spec.edges, name: S.snap.pipeline } : S.defn && S.defn.pipeline ? { steps: S.defn.pipeline.steps, edges: S.defn.pipeline.edges, name: S.defn.pipeline.name } : null);

const runLabel = (r) => `${new Date(r.created_at).toLocaleString('fr-CH', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · ${({ running: 'en cours', waiting: 't\'attend', done: 'terminé', stuck: 'bloqué', cancelled: 'annulé' })[r.state] || r.state}${r.repo ? ` · ${r.repo}` : ''} · ${r.task.slice(0, 40)}`;
// le nom du workflow en fait partie: ouvert depuis le cockpit (« Voir »), la définition arrive après le premier dessin,
// et la liste « Lancement » n'est complète qu'avec elle
export const canvasKey = () => `${S.pipelineId}|${S.runId || ''}|${S.tab}|${S.runId ? view() : ''}|${(S.defn && S.defn.pipeline && S.defn.pipeline.name) || ''}`;
export function buildCanvasPage() {
  const main = $('#main'); const board = !!S.runId && view() === 'board';
  const pipes = S.state.pipelines;
  const run = S.runId && S.state.pipelineRuns.find((r) => r.id === S.runId);
  // le projet choisi à l'étape ① est celui sur lequel travaillent les prochains lancements
  const proj = projOf(); const defRepo = (S.defn && S.defn.pipeline && S.defn.pipeline.repo) || '';
  S.repo = projects().some((p) => p.name === proj) ? proj : defRepo || proj;
  // le lancement ouvert est toujours dans la liste, même avant que la définition du workflow soit chargée
  // un workflow commun: seulement ses lancements sur ce projet
  const mine = S.state.pipelineRuns.filter((r) => r.id === S.runId || (S.defn && S.defn.pipeline && r.pipeline === S.defn.pipeline.name && (!isCommon(S.pipelineId) || r.repo === proj)));
  const rSel = h('select', { id: 'run-sel', onchange: (e) => { S.runId = e.target.value || ''; S.snap = null; S.selectedEdge = null; S.cvTarget = null; S.hooks.refresh(); } },
    h('option', { value: '', text: 'aucun : modifier le workflow', selected: !S.runId }),
    mine.map((r) => h('option', { value: r.id, selected: r.id === S.runId, text: runLabel(r) })));
  const pending = S.proposals.filter((p) => ['ready', 'invalid', 'failed', 'drafting'].includes(p.state)).length;
  const seg = S.runId ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Affichage du lancement' },
    h('button', { id: 'view-board', class: board ? 'on' : '', text: 'Consoles', title: 'Une console Claude Code par étape, et le chemin parcouru', onclick: () => setView('board') }),
    h('button', { id: 'view-graph', class: board ? '' : 'on', text: 'Graphe', title: 'Les boîtes et les flèches du workflow', onclick: () => setView('graph') })) : null;
  const bar = h('div', { class: 'bar', id: 'cv-bar' }, crumbs(), h('label', { class: 'pick' }, icon('play', 'sm'), h('span', { class: 'muted', text: 'Lancement' }), rSel),
    h('button', { class: 'primary', id: 'launch-btn', text: 'Lancer ce workflow', onclick: () => S.hooks.openDrawer({ type: 'launch' }) }),
    S.runId ? h('button', { class: 'danger', text: 'Annuler le workflow', onclick: async () => { if (await confirmDialog({ title: 'Annuler ce workflow ?', text: 'Les sessions en cours sont arrêtées.', ok: 'Annuler le workflow', danger: true })) act(() => api(`/api/pipeline-runs/${S.runId}/cancel`, 'POST', {}), 'Workflow annulé.'); } }) : null,
    seg, h('span', { class: 'grow' }),
    h('button', { id: 'edit-wf', title: 'Onglet Workflows : étapes, flèches, missions, outils, modèle', onclick: () => S.hooks.openWorkflow(S.pipelineId) }, icon('gear', 'sm'), 'Modifier'),
    h('button', { id: 'props-btn', text: pending ? `Propositions (${pending})` : 'Propositions', onclick: () => S.hooks.openDrawer({ type: 'proposals' }) }),
    board ? null : h('div', { class: 'zoomgrp' }, h('button', { id: 'zoom-out', text: '−', title: 'Dézoomer', onclick: () => setZoom(-0.1) }), h('span', { id: 'zoom-val', class: 'muted' }), h('button', { id: 'zoom-in', text: '+', title: 'Zoomer', onclick: () => setZoom(0.1) }),
      h('button', { id: 'zoom-fit', text: 'Ajuster', title: 'Tout faire tenir dans la largeur', onclick: () => fitZoom() })),
    board ? null : h('span', { class: 'hint cvhint', text: S.runId ? 'Clique une fenêtre pour écrire à son agent en bas · ⤢ ouvre sa console complète · clique une flèche pour lire la mission envoyée.' : 'Écris une tâche en bas pour lancer ce workflow · glisse les boîtes · clique une flèche pour modifier sa mission.' }));
  const banner = h('div', { id: 'cv-banner', class: 'banner hidden' });
  const demo = h('div', { id: 'cv-demo', class: 'banner demo hidden' });
  const edgesSvg = svg('svg', { class: 'edges' });
  const defs = svg('defs'); for (const [id, col] of [['m-grey', 'var(--muted)'], ['m-ok', 'var(--ok)'], ['m-fire', 'var(--accent)'], ['m-sel', 'var(--wait)']]) {
    const m = svg('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
    m.append(svg('path', { d: 'M0,0 L10,5 L0,10 z', fill: col, stroke: 'none' })); defs.append(m);
  }
  edgesSvg.append(defs);
  const canvas = h('div', { class: 'canvas', id: 'canvas' }, edgesSvg);
  const sizer = h('div', { class: 'sizer', id: 'sizer' }, canvas);
  const stage = h('div', { class: 'stage', id: 'stage' }, sizer);
  // l'invite, comme dans Claude Code: elle vise la fenêtre choisie (clic sur une fenêtre ou liste « À »), ou lance le workflow
  const pick = h('select', { id: 'cmp-target', 'aria-label': 'Destinataire', onchange: (e) => { S.cvTarget = e.target.value || null; updateComposer(); } });
  const cmp = composer(`cv:${S.pipelineId}`, { picker: pick, onSent: async (r, mode) => { if (mode === 'launch') { S.runId = r.id; S.snap = null; S.cvTarget = null; } await S.hooks.refresh(); } });
  cmp.el.id = 'cv-composer';
  if (board) {
    const flow = h('div', { class: 'flow', id: 'flow' }); const grid = h('div', { class: 'board', id: 'board' });
    fill(main, bar, h('div', { class: 'cv-scroll', id: 'cv-scroll' }, demo, banner, flow, grid));
    S.cv = { board: true, flow, grid, wins: {}, pos: {}, labels: {}, paths: {}, banner, demo, cmp: null, pick };
  } else {
    fill(main, bar, demo, banner, stage, cmp.el);
    S.cv = { canvas, sizer, edgesSvg, wins: {}, pos: {}, labels: {}, paths: {}, flows: {}, banner, demo, stage, cmp, pick };
  }
  S.cvKey = canvasKey();
}

function applyZoom() {
  const z = S.zoom[S.snap ? 'live' : 'edit']; const cv = S.cv; if (!cv || cv.board) return;
  cv.canvas.style.transform = `scale(${z})`; cv.canvas.style.transformOrigin = '0 0';
  cv.sizer.style.width = `${3800 * z}px`; cv.sizer.style.height = `${1500 * z}px`;
  const v = $('#zoom-val'); if (v) v.textContent = `${Math.round(z * 100)} %`;
}
export function fitZoom() {
  const cv = S.cv; if (!cv || cv.board) return; const key = S.snap ? 'live' : 'edit';
  let maxX = 0; for (const p of Object.values(cv.pos)) maxX = Math.max(maxX, p.x + p.w);
  const avail = Math.max(300, cv.stage.clientWidth - 24);
  S.zoom[key] = Math.min(1, Math.max(key === 'live' ? 0.7 : 0.4, Math.floor((avail / (maxX + 60)) * 20) / 20));
  applyZoom(); drawEdges();
}
function setZoom(d) { const key = S.snap ? 'live' : 'edit'; S.zoom[key] = Math.min(1.6, Math.max(0.3, Math.round((S.zoom[key] + d) * 10) / 10)); applyZoom(); }

export function updateCanvas() {
  const P = current(); const cv = S.cv; if (!P) return;
  const rs = $('#run-sel'); if (rs) for (const o of rs.options) { const r = o.value && S.state.pipelineRuns.find((x) => x.id === o.value); if (r && o.textContent !== runLabel(r)) o.textContent = runLabel(r); }
  updateBanner(); updateDemo();
  if (cv.board) { if (S.snap) updateBoard(P); return; }
  const live = !!S.snap; const sz = live ? PX.live : PX.edit; const field = live ? 'ui_live' : 'ui';
  const auto = live ? defaultPos(P.steps, P.edges, 520, 390) : defaultPos(P.steps, P.edges, 360, 170);
  applyZoom();
  for (const s of P.steps) {
    let w = cv.wins[s.id];
    const p = s[field] || auto[s.id];
    if (!w) { w = cv.wins[s.id] = makeWindow(s); cv.canvas.append(w.el); }
    if (!w.dragging) { w.el.style.left = `${p.x}px`; w.el.style.top = `${p.y}px`; }
    // fenêtre « active » (points colorés) = elle travaille ou attend quelque chose de toi; sinon points gris, comme une fenêtre en arrière-plan
    const on = ['running', 'starting', 'waiting_human', 'waiting_gate'].includes(s.state);
    w.el.className = `win ${live ? 'live' : 'edit'}${on ? ' on' : ''}${s.state === 'waiting_human' || s.state === 'waiting_gate' ? ' attn' : ''}`;
    cv.pos[s.id] = { x: p.x, y: p.y, w: sz.w, h: sz.h };
    updateWindow(w, s, live);
  }
  for (const id of Object.keys(cv.wins)) if (!P.steps.some((s) => s.id === id)) { cv.wins[id].el.remove(); delete cv.wins[id]; }
  if (!S.fitted.has(canvasKey())) { S.fitted.add(canvasKey()); fitZoom(); }
  drawEdges(); updateComposer();
}

// « Passer cette étape »: une étape agent ou script en cours (son agent s'arrête), ou celle où le workflow est arrêté; le
// workflow continue comme si elle avait réussi. Après ta confirmation.
async function passStep(s, stuck) {
  const yes = await confirmDialog({ title: `Passer l'étape « ${s.id} » ?`, ok: 'Passer l\'étape',
    text: stuck ? `Le workflow repart après « ${s.id} », comme si elle avait réussi.`
      : `L'agent de « ${s.id} » s'arrête (ce qu'il a déjà commité reste) et le workflow continue comme si l'étape avait réussi.` });
  if (!yes) return;
  await act(() => api(`/api/pipeline-runs/${S.runId}/skip-step`, 'POST', { step: s.id }), stuck ? `« ${s.id} » passée : le workflow repart.` : `« ${s.id} » passée : l'agent s'arrête, puis le workflow continue.`);
  S.hooks.refresh();
}
const passBtn = (s, stuck = false) => h('button', { class: stuck ? '' : 'sm', 'data-key': `${s.id}:pass`, id: stuck ? 'pass-step' : null,
  title: stuck ? 'Le workflow continue après cette étape, comme si elle avait réussi' : 'L\'agent s\'arrête (ce qu\'il a déjà commité reste) et le workflow continue comme si l\'étape avait réussi',
  onclick: () => passStep(s, stuck) }, icon('chevrons', 'xs'), stuck ? `Passer « ${s.id} »` : 'Passer cette étape');

// bandeau d'état: un blocage expliqué en mots simples, avec quoi faire
function updateBanner() {
  const b = S.cv.banner; const sn = S.snap;
  const sig = sn ? JSON.stringify([sn.state, sn.stuckReason]) : ''; if (b.dataset.sig === sig) return; b.dataset.sig = sig;
  if (sn && sn.state === 'stuck') {
    const x = explainStuck(sn.stuckReason, sn.stuckStep); const st = x.step && sn.steps.find((q) => q.id === x.step);
    const demo = st && st.type === 'agent' && isStub(st.node) ? ' Ici c\'est normal : cette machine utilise le faux Claude de démo, qui ne fait rien de réel.' : '';
    b.className = 'banner';
    fill(b, h('div', {}, h('b', { text: 'Workflow arrêté. ' }), x.text + demo),
      st ? h('div', { class: 'row bn-act' },
        x.retry ? h('button', { class: 'primary', id: 'retry-step', text: `Relancer « ${x.step} »`, title: 'Reprend la même session avec la raison de l\'arrêt; si elle réussit, le workflow continue', onclick: () => act(() => api(`/api/pipeline-runs/${S.runId}/retry-step`, 'POST', { step: x.step }), `« ${x.step} » relancée.`).then(() => S.hooks.refresh()) }) : null,
        ['agent', 'script', 'team'].includes(st.type) ? passBtn(st, true) : null,
        st.runId ? h('button', { text: 'Voir sa console', onclick: () => openConsole(x.step) }) : null) : null);
  } else if (sn && sn.state === 'waiting') { b.className = 'banner wait'; b.textContent = 'Le workflow attend une action de ta part (cadre entouré en jaune).'; }
  else if (sn && sn.state === 'done') { b.className = 'banner ok'; b.textContent = 'Pipeline terminé.'; }
  else if (sn && sn.state === 'cancelled') { b.className = 'banner'; b.textContent = 'Workflow annulé.'; }
  else b.className = 'banner hidden';
}
// mode démo: une machine avec le faux claude du labo ne fait rien de réel; on le dit clairement
function updateDemo() {
  const el = S.cv.demo; if (!el) return; const ids = stubNodes(); const out = loggedOut();
  const sig = `${ids.join(',')}|${out.join(',')}`; if (el.dataset.sig === sig) return; el.dataset.sig = sig;
  if (!ids.length && out.length) { el.className = 'banner login'; fill(el, [...claudeBanner().childNodes]); return; }   // vrai Claude, compte pas encore connecté
  if (!ids.length) { el.className = 'banner demo hidden'; return; }
  el.className = 'banner demo';
  fill(el, h('div', {}, h('b', { text: 'Mode démo : ' }), `${ids.join(' et ')} ${ids.length > 1 ? 'utilisent' : 'utilise'} un faux Claude Code. Les agents ne font rien de réel, ils répondent seulement « reçu ».`),
    h('button', { text: 'Connecter le vrai Claude', title: 'Page Machines : connexion de ton compte Claude sur chaque machine', onclick: () => { S.tab = 'nodes'; S.hooks.render(); } }));
}
function updateBoard(P) {
  const cv = S.cv;
  renderFlow(cv.flow, S.snap, { onPick: focusStep });
  const { steps, depth } = order(P);
  const shown = steps.filter((s) => ['agent', 'script', 'gate', 'team'].includes(s.type));
  shown.forEach((s, i) => {
    let w = cv.wins[s.id]; if (!w) w = cv.wins[s.id] = makeWindow(s, true);
    if (cv.grid.children[i] !== w.el) cv.grid.insertBefore(w.el, cv.grid.children[i] || null);
    w.num = steps.indexOf(s) + 1; w.when = startsWhen(P, s.id, depth);
    const attn = s.state === 'waiting_human' || s.state === 'waiting_gate';
    w.el.className = `win live board${s.type === 'gate' ? ' gate' : ''}${s.type === 'team' ? ' team' : ''}${ACTIVE_W.includes(s.state) ? ' on' : ''}${attn ? ' attn' : ''}`;
    updateWindow(w, s, true);
  });
  for (const id of Object.keys(cv.wins)) if (!shown.some((s) => s.id === id)) { cv.wins[id].el.remove(); delete cv.wins[id]; }
  // la console qui t'attend (ou qui travaille) vient sous les yeux quand elle change d'état
  const f = shown.find((s) => s.state === 'waiting_human' || s.state === 'waiting_gate') || shown.find((s) => s.state === 'running' || s.state === 'starting');
  const fk = f ? f.id + f.state : ''; if (fk && cv.focusKey !== fk) { cv.focusKey = fk; cv.wins[f.id].el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  updateComposer();
}
function focusStep(id) {
  const w = S.cv && S.cv.wins[id]; if (!w) return;
  w.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  const st = S.snap && S.snap.steps.find((q) => q.id === id); if (st && st.runId && (st.type === 'agent' || st.type === 'script')) target(id);
  w.el.classList.add('flash'); setTimeout(() => w.el.classList.remove('flash'), 900);
}

// à qui parle l'invite: la fenêtre choisie, sinon celle qui attend ta réponse, sinon un nouveau lancement
const LAUNCH = { kind: 'launch' };
/** À qui écrit une barre d'envoi tournée vers l'étape s (sa dernière session). */
function stepTarget(s) {
  const r = S.state.runs.find((x) => x.id === s.runId);
  return { kind: 'run', runId: s.runId, state: s.state === 'waiting_human' ? 'waiting_human' : (r && r.state) || s.state, waitingFor: s.waitingFor, label: [s.id, s.node].filter(Boolean).join(' · '), canChat: s.type === 'agent', stuck: !!(S.snap && S.snap.state === 'stuck' && S.snap.stuckStep === s.id), why: s.type === 'script' ? 'Un script ne se discute pas : relance-le depuis sa fenêtre.' : '' };
}
function updateComposer() {
  const cv = S.cv; if (!cv || !cv.cmp) return;
  const name = (S.defn && S.defn.pipeline && S.defn.pipeline.name) || S.pipelineId;
  const launch = { ...LAUNCH, pipeline: S.pipelineId, repo: S.repo || undefined, label: `nouveau lancement de ${name}${S.repo ? ` sur le projet ${S.repo}` : ''}` };
  const steps = S.snap ? S.snap.steps.filter((s) => s.runId && (s.type === 'agent' || s.type === 'script')) : [];
  let sel = S.cvTarget && steps.find((s) => s.id === S.cvTarget);
  if (!sel && !S.cvTarget) sel = steps.find((s) => s.waitingFor === 'question');
  const t = sel ? stepTarget(sel) : launch;
  const sig = JSON.stringify([steps.map((s) => s.id + s.state), sel && sel.id, S.pipelineId]);
  if (cv.pick.dataset.sig !== sig) {
    cv.pick.dataset.sig = sig;
    fill(cv.pick, h('option', { value: '', text: 'nouveau lancement', selected: !sel }), steps.map((s) => h('option', { value: s.id, text: `${s.id}${s.node ? ` · ${s.node}` : ''}`, selected: sel && sel.id === s.id })));
    cv.pick.classList.toggle('hidden', !steps.length);
  }
  cv.cmp.set(t);
  for (const [id, w] of Object.entries(cv.wins)) w.el.classList.toggle('sel', !!sel && sel.id === id);
}
function target(stepId) {
  if (S.cv && S.cv.board) { const w = S.cv.wins[stepId]; if (w && w.cmp) w.cmp.focus(); return; }
  S.cvTarget = stepId; updateComposer(); if (S.cv && S.cv.cmp) S.cv.cmp.focus();
}

function makeWindow(s, board = false) {
  const el = h('div', { class: 'win', 'data-step': s.id });
  const name = h('b');
  const exp = h('button', { class: 'exp', text: '⤢', title: 'Ouvrir la console complète (sous-agents compris)', 'aria-label': 'Ouvrir la console', onclick: () => openConsole(s.id) });
  const title = h('div', { class: 'title' }, lights(), name, exp);
  const l1 = h('div', { class: 'l1' }), l2 = h('div', { class: 'l2' });
  const vs = h('a', { class: 'vsc hidden', title: 'Ouvre l\'espace de travail de cette session dans VS Code (Remote-SSH) : le code, et hub-console pour la session Claude Code' }, icon('code', 'xs'), 'VS Code');
  const bw = h('button', { class: 'vsc bwr hidden', title: 'Le navigateur de test de cet agent, en direct (tu peux prendre la main)', onclick: () => { const st = S.snap && S.snap.steps.find((q) => q.id === s.id); if (st && st.runId) openBrowserView(st.runId, s.id); } }, icon('globe', 'xs'), 'Navigateur');
  const meta = h('div', { class: 'meta' }, l1, l2, bw, vs);
  const feed = h('div', { class: `feed cc${board ? ' full' : ' compact'}` }); const chips = h('div', { class: 'chips hidden' }); const act1 = h('div', { class: 'act hide' });
  const why = h('div', { class: 'why hidden' });
  el.append(title, meta, why, feed, chips, act1);
  const w = { el, title, name, l1, l2, why, feed, chips, exp, act: act1, vs, bw, sig: '', dragging: false, board };
  if (board && s.type === 'agent') { w.cmp = composer(`win:${S.runId}:${s.id}`); w.cmp.el.classList.add('wcmp'); el.append(w.cmp.el); }
  el.addEventListener('click', (ev) => { if (!S.snap || ev.target.closest('button, input, textarea, select, a, .title')) return; const st = S.snap.steps.find((q) => q.id === s.id); if (st && st.runId && (st.type === 'agent' || st.type === 'script')) target(s.id); });
  feed.addEventListener('dblclick', () => openConsole(s.id));
  title.addEventListener('pointerdown', (ev) => {
    if (board || ev.target.closest('button')) return;
    const live = !!S.snap; const z = S.zoom[live ? 'live' : 'edit']; w.dragging = true; title.setPointerCapture(ev.pointerId);
    const sx = ev.clientX, sy = ev.clientY, ox = parseFloat(el.style.left), oy = parseFloat(el.style.top);
    const move = (e) => { el.style.left = `${Math.max(0, ox + (e.clientX - sx) / z)}px`; el.style.top = `${Math.max(0, oy + (e.clientY - sy) / z)}px`; S.cv.pos[s.id].x = parseFloat(el.style.left); S.cv.pos[s.id].y = parseFloat(el.style.top); drawEdges(); };
    const up = async () => {
      title.removeEventListener('pointermove', move); title.removeEventListener('pointerup', up); w.dragging = false;
      const x = Math.round(parseFloat(el.style.left)), y = Math.round(parseFloat(el.style.top)); const field = live ? 'ui_live' : 'ui';
      try { const r = await api(`/api/pipelines/${S.pipelineId}/layout`, 'PATCH', { positions: { [s.id]: { x, y } }, field }); S.defn = { ...(S.defn || {}), id: S.pipelineId, pipeline: r.pipeline }; if (S.snap) { const st = S.snap.steps.find((q) => q.id === s.id); if (st) st[field] = { x, y }; } } catch (e) { toast(`Position non enregistrée: ${e.message}`); }
    };
    title.addEventListener('pointermove', move); title.addEventListener('pointerup', up);
  });
  return w;
}

export function openConsole(stepId, agent) {
  const st = S.snap && S.snap.steps.find((q) => q.id === stepId); if (!st || !st.runId) return;
  S.hooks.openDrawer({ type: 'run', id: st.runId, step: stepId, focus: agent || null });
}
function updateWindow(w, s, live) {
  const label = ({ input: 'point de départ : ta tâche', team: `équipe ${s.role || ''}`, agent: `agent ${s.role || ''}`, script: `script ${s.script || ''}`, gate: 'ta relecture', command: s.command || 'commande' })[s.type] || s.type;
  const nm = w.board ? `${w.num}. ${s.id} — ${purpose(s)}` : s.id;
  if (w.name.dataset.nm !== nm) { w.name.dataset.nm = nm; fill(w.name, icon(iconOf(s), 'sm'), h('span', { text: nm })); w.name.title = `${s.id} : ${purpose(s)}`; }
  if (w.board) {
    const stub = s.type === 'agent' && isStub(s.node); const extra = s.type === 'agent' ? roleExtras(s.role) : ''; const ws = `${s.node}|${stub}|${extra}`;
    if (w.why.dataset.sig !== ws) { w.why.dataset.sig = ws; w.why.classList.remove('hidden'); fill(w.why, h('span', { text: explain(s) }), extra ? h('div', { class: 'rolex' }, icon('doc', 'xs'), extra) : null, stub ? h('div', { class: 'stubw', text: 'Faux Claude (démo) sur cette machine : la session ne fait rien de réel.' }) : null); }
  }
  fill(w.l1, h('span', { class: 'kind', text: label }), live || s.state ? stateChip(s.state || 'idle') : null);
  if (w.cmp) w.cmp.set(s.runId ? stepTarget(s) : { kind: 'none', label: s.id, why: 'Pas encore lancé : tu pourras écrire à cet agent dès qu\'il démarre.' });
  const run1 = s.runId && S.state.runs.find((x) => x.id === s.runId);
  const href = live && run1 && s.type !== 'gate' ? vscodeHref(run1.nodeId, run1.wtOwner || run1.id) : null;
  w.vs.classList.toggle('hidden', !href); if (href) w.vs.href = href;
  w.bw.classList.toggle('hidden', !(live && s.type === 'agent' && s.browser && s.runId && run1 && run1.state !== 'pending'));
  const det = live
    ? s.type === 'team' ? teamDetail(s) : [s.node, s.type === 'agent' ? (s.modelReal || s.modelUsed ? `${s.modelReal ? modelName(s.modelReal) : modelLabel(s.modelUsed)}${s.model === 'auto' ? ' (choisi par l\'analyse)' : ''}` : s.model === 'auto' ? 'modèle choisi par l\'analyse' : s.model) : '', fmtCost(s.cost), s.runs && s.runs.length > 1 ? `${s.runs.length} passages` : '', s.state === 'skip' ? 'sautée à ta demande' : '']
    : (s.type === 'team' ? [s.node_cap, `${s.agents ?? 3} devs`] : s.type === 'agent' || s.type === 'script' ? [s.node_cap, s.push ? 'push' : '', s.detach ? 'détaché' : ''] : []);
  w.l2.textContent = det.filter(Boolean).join(', '); w.l2.title = w.l2.textContent;
  w.exp.classList.toggle('hidden', !live || !s.runId || s.type === 'team');
  if (!live) { w.feed.classList.add('hidden'); w.chips.classList.add('hidden'); w.act.classList.add('hide'); return; }
  if (s.type === 'team') { updateTeam(w, s); return; }
  w.feed.classList.toggle('hidden', w.board && s.type === 'gate');      // relecture: pas de console, la carte d'action prend la place
  if (s.chain && s.chain.length) {
    const tree = renderConsole(w.feed, s.chain, w.board ? { onAgent: (id) => openConsole(s.id, id) } : { compact: true });
    const ags = tree ? tree.agents : [];
    w.chips.classList.toggle('hidden', !ags.length);
    if (ags.length) fill(w.chips, h('span', { class: 'muted', text: `${ags.length} sous-agent${ags.length > 1 ? 's' : ''}` }), ags.slice(-3).map((a) => h('button', { class: `chip-ag ${a.state}`, title: a.input.description || '', onclick: () => openConsole(s.id, a.id) }, h('span', { class: `cc-dot ${a.state}`, text: '●' }), agentLabel(a))), ags.length > 3 ? h('button', { class: 'chip-ag', text: `+${ags.length - 3}`, onclick: () => openConsole(s.id) }) : null);
  } else { w.feed.__cc = null; fill(w.feed, h('div', { class: 'hint', text: s.type === 'gate' ? (s.gate && s.gate.state === 'pending' ? 'À toi de relire : teste le résultat puis décide.' : `Ta relecture arrivera ici.${w.board && w.when ? ` ${w.when}` : ''}`) : s.type === 'input' ? 'Ta tâche démarre le workflow ici.' : `Pas encore lancée.${w.board && w.when ? ` ${w.when}` : ''}` })); w.chips.classList.add('hidden'); }
  const prev = s.type === 'gate' && s.gate && s.gate.preview_run ? S.state.runs.find((x) => x.id === s.gate.preview_run) : null;
  const sig = JSON.stringify([s.state, s.runId, s.waitingFor, s.question, s.approvals, s.gate && s.gate.id + s.gate.state, prev && prev.state, w.when]);
  if (sig === w.sig) return; w.sig = sig;
  const key = (n) => `${s.runId || s.id}:${n}`;
  let node = null;
  if (w.board && s.type === 'gate') node = gateCard(s, prev, key('gate'), w.when);
  else if (s.type === 'gate' && s.gate && s.gate.state === 'pending') node = h('div', {}, h('button', { class: 'primary', text: 'Ouvrir la relecture', title: 'Application de test, guide de l\'agent, validation', onclick: () => S.hooks.openDrawer({ type: 'gate', id: s.gate.id }) }), gateUI(s.gate.id, key('gate')));
  else if (s.waitingFor === 'question' && s.question) node = questionUI(s.runId, s.question, key('q'), s.approvals);
  else if (s.waitingFor === 'approval' && s.approvals.length) node = approvalUI(s.runId, s.approvals, key('a'));
  else if (['failed', 'lost', 'cancelled'].includes(s.state) && s.runId) node = retryUI(s.runId);
  else if ((s.type === 'agent' || s.type === 'script') && ['pending', 'starting', 'running'].includes(s.state) && S.snap && !['done', 'cancelled'].includes(S.snap.state)) node = passBtn(s);
  if (node) { fill(w.act, node); w.act.classList.remove('hide'); } else w.act.classList.add('hide');
}

// ---------- une équipe: une carte par tâche, un robot par dev ----------
const TASK_FR = { todo: 'à faire', queued: 'attend une machine libre', running: 'en cours', waiting_human: 't\'attend', done: 'faite', failed: 'en échec', cancelled: 'annulée' };
const TASK_CHIP = { todo: 'idle', queued: 'pending', running: 'running', waiting_human: 'waiting_human', done: 'done', failed: 'failed', cancelled: 'cancelled' };
const TASK_BOT = { todo: 'off', queued: 'idle', running: 'work', waiting_human: 'wait', done: 'idle', failed: 'fail', cancelled: 'off' };
const MERGE_FR = { running: 'fusion en cours', merging: 'fusion en cours', done: 'branches fusionnées', conflict: 'fusion en conflit' };
function teamDetail(s) {
  const v = s.team; if (!v || !v.round) return [s.node_cap, `jusqu'à ${s.agents ?? 3} devs`];
  const busy = v.tasks.filter((t) => t.state === 'running' || t.state === 'waiting_human').length;
  const cost = v.tasks.reduce((a, t) => a + (t.cost || 0), 0);
  return [`${v.tasks.filter((t) => t.state === 'done').length}/${v.tasks.length} tâches faites`, busy ? `${busy} dev${busy > 1 ? 's' : ''} au travail` : '', v.round > 1 ? `manche ${v.round}` : '', cost ? fmtCost(cost) : ''];
}
function updateTeam(w, s) {
  w.chips.classList.add('hidden'); w.feed.classList.remove('hidden'); w.feed.__cc = null;
  const v = s.team || { round: 0, tasks: [], agents: s.agents ?? 3, state: 'idle', mergeRun: null };
  const sig = JSON.stringify([v, w.when, w.board]); if (w.sig === sig) return; w.sig = sig;
  w.act.classList.add('hide');
  if (!v.round) { fill(w.feed, h('div', { class: 'hint', text: `Le manager n'a pas encore donné les tâches.${w.board && w.when ? ` ${w.when}` : ''}` })); return; }
  const card = (t) => {
    const st = t.state; const who = t.agent ? `dev ${t.agent}` : `attend qu'un des ${v.agents} devs se libère`;
    const ask = st === 'waiting_human' && t.runId
      ? (t.waitingFor === 'question' && t.question ? questionUI(t.runId, t.question, `${t.runId}:q`, t.approvals) : h('button', { class: 'primary sm', text: 'Voir ce qu\'il demande', onclick: () => S.hooks.openDrawer({ type: 'run', id: t.runId, step: s.id }) }))
      : null;
    return h('div', { class: `tcard ${st}`, 'data-task': t.key },
      h('div', { class: 'tc-top' }, bot(TASK_BOT[st] || 'idle', s.role, 'sm'),
        h('div', { class: 'tc-main' },
          h('div', { class: 'tc-t' }, h('b', { text: t.title }), t.ext && t.ext.url ? h('a', { class: 'tc-ref', href: t.ext.url, target: '_blank', rel: 'noopener noreferrer', title: 'Ouvrir la tâche dans Plane', text: `${t.ext.key || t.ref || 'Plane'} ↗` }) : t.ref ? h('span', { class: 'tc-ref', text: t.ref }) : null),
          h('div', { class: 'tc-m' }, h('span', { class: `state ${TASK_CHIP[st] || st}`, text: TASK_FR[st] || st }), h('span', { text: [who, t.node, t.model ? modelName(t.model) : '', fmtCost(t.cost)].filter(Boolean).join(' · ') }))),
        t.runId && s.browser && ['running', 'waiting_human', 'done', 'failed'].includes(st) ? h('button', { class: 'ghost sm tc-open', title: `Navigateur de test de ce dev, en direct`, onclick: () => openBrowserView(t.runId, `${s.id} · ${t.title}`) }, icon('globe', 'xs'), 'Navigateur') : null,
        t.runId ? h('button', { class: 'ghost sm tc-open', text: 'Console', title: `Console de ce dev (${t.branch})`, onclick: () => S.hooks.openDrawer({ type: 'run', id: t.runId, step: s.id }) }) : null),
      st === 'failed' && t.note ? h('div', { class: 'tc-note', text: t.note }) : null, ask);
  };
  const m = v.mergeRun; const ms = v.state === 'merging' ? 'merging' : v.state;
  const merge = m || v.state !== 'running'
    ? h('div', { class: `tmerge ${ms}` }, icon('merge', 'xs'), h('b', { text: MERGE_FR[ms] || ms }), h('span', { class: 'muted', text: ms === 'done' ? `dans ${(S.snap && S.snap.branch) || 'la branche du workflow'}` : m && m.result ? m.result.replace(/^fusion : /, '') : '' }))
    : h('div', { class: 'tmerge muted' }, icon('merge', 'xs'), h('span', { text: `Quand toutes les tâches sont faites, le hub fusionne les ${v.tasks.length} branches dans celle du workflow.` }));
  fill(w.feed, h('div', { class: 'tboard' }, v.tasks.map(card), s.merge === false ? null : merge));
}

const PREVIEW_FR = { running: ['ok', 'prête'], starting: ['wait', 'démarre…'], pending: ['wait', 'démarre…'], failed: ['bad', 'n\'a pas démarré'], lost: ['bad', 'ne répond plus'], done: ['muted', 'arrêtée'], cancelled: ['muted', 'arrêtée'] };
/** Fenêtre de relecture: les 3 gestes dans l'ordre (ouvrir l'application, suivre le guide, décider), sans console vide. */
function gateCard(s, prev, key, when) {
  const g = s.gate;
  if (!g || g.state !== 'pending') {
    const done = g && g.state !== 'pending';
    return h('div', { class: 'gcard' }, h('div', { class: 'hint', text: done
      ? (g.decision === 'ok' ? 'Tu as validé : le travail part en livraison.' : `Tu as demandé une correction${g.comment ? ` : « ${g.comment} »` : ''}.`)
      : `Ta relecture arrivera ici.${when ? ` ${when}` : ''}` }));
  }
  const [tone, ptxt] = prev ? PREVIEW_FR[prev.state] || ['muted', prev.state] : ['muted', 'pas d\'application de test pour ce workflow'];
  const open = () => S.hooks.openDrawer({ type: 'gate', id: g.id });
  const stepRow = (n, title, extra) => h('div', { class: 'gstep' }, h('span', { class: 'gnum', text: String(n) }), h('div', {}, h('b', { text: title }), extra));
  return h('div', { class: 'gcard' },
    h('div', { class: 'q', text: 'À toi : teste le résultat, puis décide.' }),
    stepRow(1, 'Ouvre l\'application de test', h('div', { class: 'grow' },
      h('span', { class: `gprev ${tone}`, text: prev ? `${prev.previewHost || prev.nodeId || ''} · ${ptxt}` : ptxt }),
      h('button', { class: 'primary', id: `gate-open-${s.id}`, text: 'Ouvrir la relecture', title: 'Application de test, ce que l\'agent a changé, sa liste de vérifications', onclick: open }))),
    stepRow(2, 'Suis le guide de l\'agent', h('div', { class: 'hint', text: 'Dans la relecture : ce qu\'il a changé et quoi vérifier, case par case.' })),
    stepRow(3, 'Décide', gateUI(g.id, key)));
}

/** Nouvelles lignes d'une session: redessiner seulement les fenêtres dont la session contient ce run. */
export function onRunFeed(runId) {
  if (!S.cv || !S.snap) return;
  for (const st of S.snap.steps) if (st.chain && st.chain.some((x) => x.id === runId) && S.cv.wins[st.id]) updateWindow(S.cv.wins[st.id], st, true);
}

export function drawEdges() {
  const P = current(); const cv = S.cv; if (!P || !cv || cv.board) return;
  const live = !!S.snap; const events = live ? S.snap.edgeEvents : [];
  const now = Date.now(); let fire = false;
  const bottom = Math.max(0, ...Object.values(cv.pos).map((p) => p.y + p.h)); let back = 0;
  // chaque flèche a sa propre « prise » sur le bord de la boîte: plusieurs flèches ne partent ni n'arrivent jamais au même point
  const outs = {}, ins = {}; for (const e of P.edges) { (outs[e.from] ||= []).push(e.id); (ins[e.to] ||= []).push(e.id); }
  const port = (list, id, p) => { const n = list.length, i = list.indexOf(id); const gap = Math.min(18, (p.h - 40) / Math.max(1, n)); return p.y + p.h / 2 + (i - (n - 1) / 2) * gap; };
  const R = 10;   // coins arrondis des boucles
  for (const e of P.edges) {
    const a = cv.pos[e.from], b = cv.pos[e.to]; if (!a || !b) continue;
    const sx = a.x + a.w, sy = port(outs[e.from], e.id, a), ex = b.x, ey = port(ins[e.to], e.id, b);
    let d, mx, my;
    if (ex > sx + 20) { const dx = Math.max(60, (ex - sx) / 2); d = `M${sx},${sy} C${sx + dx},${sy} ${ex - dx},${ey} ${ex},${ey}`; mx = (sx + ex) / 2; my = (sy + ey) / 2; }
    else { // boucle (retour en arrière): sous tout le graphe, un couloir et des montants décalés par flèche: rien ne se superpose
      const k = back++; const low = bottom + 44 + k * 34; const x1 = sx + 22 + k * 12, x2 = ex - 22 - k * 12;
      d = `M${sx},${sy} L${x1 - R},${sy} Q${x1},${sy} ${x1},${sy + R} L${x1},${low - R} Q${x1},${low} ${x1 - R},${low} L${x2 + R},${low} Q${x2},${low} ${x2},${low - R} L${x2},${ey + R} Q${x2},${ey} ${x2 + R},${ey} L${ex},${ey}`;
      mx = (x1 + x2) / 2; my = low; }
    const evs = events.filter((x) => x.edge_id === e.id); const last = evs.length ? Math.max(...evs.map((x) => x.ts)) : 0;
    const isFire = now - last < 5000 && last > 0; if (isFire) fire = true;
    const cls = (S.selectedEdge === e.id ? 'selected' : isFire ? 'fired' : evs.length ? 'done' : '');
    let p = cv.paths[e.id]; if (!p) { p = cv.paths[e.id] = svg('path', { 'data-edge': e.id }); p.addEventListener('click', () => selectEdge(e.id)); cv.edgesSvg.append(p); }
    p.setAttribute('d', d); p.setAttribute('class', cls);
    let fl = cv.flows && cv.flows[e.id];
    if (live && (cls === 'fired' || cls === 'done')) { if (!fl) { fl = cv.flows[e.id] = svg('path', {}); cv.edgesSvg.append(fl); } fl.setAttribute('d', d); fl.setAttribute('class', `cur ${cls === 'fired' ? 'live' : 'taken'}`); }
    else if (fl) { fl.remove(); delete cv.flows[e.id]; } p.setAttribute('marker-end', `url(#${cls === 'selected' ? 'm-sel' : cls === 'fired' ? 'm-fire' : cls === 'done' ? 'm-ok' : 'm-grey'})`);
    let l = cv.labels[e.id]; if (!l) { l = cv.labels[e.id] = h('div', { class: 'elabel', 'data-edge': e.id, onclick: () => selectEdge(e.id) }); cv.canvas.append(l); }
    // étiquette courte et lisible: la condition en un mot, ou le début de la mission sans les {{variables}}; le texte complet au survol et au clic
    const w = e.when && e.when !== 'always' ? e.when : '';
    const cond = ({ pass: ['✓', 'si réussi'], fail: ['✕', 'si échec'], ok: ['✓', 'si validé'], fix: ['↻', 'si correction'] })[w];
    const n = live && e.max ? ` · ${(S.snap.iterations[e.id] || 0)}/${e.max}` : e.max ? ` · max ${e.max}` : '';
    fill(l, cond ? h('span', { class: `w ${w}`, text: cond[0] }) : null, (cond ? cond[1] : shortMission(e.label)) + n);
    l.className = `elabel${cond ? '' : ' plain'}${S.selectedEdge === e.id ? ' selected' : ''}`; l.title = `${e.label || ''}\n\nClique pour ${live ? 'voir la mission envoyée' : 'modifier la mission'}.`;
    l.style.left = `${mx}px`; l.style.top = `${my}px`;
  }
  if (fire && !drawEdges.t) drawEdges.t = setTimeout(() => { drawEdges.t = null; drawEdges(); }, 5200);
}
function shortMission(t) {
  const s = String(t || '').replace(/\{\{[^}]*\}\}?/g, '').replace(/\s+/g, ' ').replace(/[\s:,(]+$/, '').trim();
  if (!s) return 'mission';
  const words = s.split(' '); let out = '';
  for (const wd of words) { if ((out + ' ' + wd).trim().length > 26) return `${out.trim()}…`; out += ` ${wd}`; }
  return out.trim();
}
export function selectEdge(id) { S.selectedEdge = id; S.hooks.openDrawer({ type: 'edge', id }); drawEdges(); }
export { ago };
