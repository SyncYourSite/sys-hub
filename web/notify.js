// Notifications de tes agents: une carte pour chaque chose qui mérite ton attention (question, autorisation, relecture, fin,
// échec, sous-agent terminé), avec le bouton qui t'amène au bon endroit. Les cartes « à traiter » restent tant que la chose
// attend; les autres s'effacent seules. Onglet en arrière-plan: notification du navigateur si tu l'as autorisée.
// Le titre dit qui (« Le dev », « Le testeur ») et pour quelle tâche (« DEMO-2 »): jamais l'identifiant d'une étape ni la machine.
import { S, $, h, fill, splitRule } from './core.js';
import { WHO, cap, stepName, stuckText, specOf } from './blocks.js';
import { taskInfo } from './team.js';

const ACTIVE = ['running', 'starting', 'pending'];
const seen = { runs: null, gates: new Set(), prs: new Map() };
const cards = new Map();
/** Qui c'est, en mots simples: « le dev », « le testeur », « la relecture »… */
const nameOf = (r) => WHO[r.role || ''] || (r.pipelineRunId && r.stepId ? stepName(r.pipelineRunId, r.stepId) : r.role ? `l'agent « ${r.role} »` : 'l\'agent');
const Who = (r) => cap(nameOf(r));
const du = (w) => (w.startsWith('le ') ? `du ${w.slice(3)}` : w.startsWith('les ') ? `des ${w.slice(4)}` : `de ${w}`);
/** La tâche d'un lancement (« DEMO-2 »), '' s'il n'en a pas. */
function keyOf(prId) {
  if (!prId) return '';
  const pr = ((S.state && S.state.pipelineRuns) || []).find((x) => x.id === prId);
  const t = taskInfo(pr ? pr.repo : '', prId);
  return t.card || /^[A-Z0-9]{1,5}-\d+$/.test(t.key) ? t.key : '';
}
const onTask = (prId) => { const k = keyOf(prId); return k ? ` · ${k}` : ''; };
/** Où, en fin de titre: la tâche d'une session de workflow (« · DEMO-2 »), la machine d'une session lancée à la main (« · sur dev-hub »). */
const where = (r) => (r.pipelineRunId ? onTask(r.pipelineRunId) : r.nodeId ? ` · sur ${r.nodeId}` : '');

function box() {
  let el = $('#notifs');
  if (!el) { el = h('div', { id: 'notifs', class: 'notifs', 'aria-live': 'polite' }); document.body.append(el); watch(el); }
  return el;
}

// ---- où se pose la pile: jamais sur un tiroir ouvert ----
// Sans tiroir: en bas à droite (style.css). Un tiroir ouvert: en bas, à droite de la barre latérale, s'il reste la place à côté
// de lui (les cartes rétrécissent jusqu'à 220 px); sinon le tiroir s'arrête au-dessus de la pile (son contenu défile) et la pile
// garde ses cartes les plus récentes: aucune carte ne couvre ses boutons. La console d'une session range la pile dans sa
// colonne « Sous-agents » (style.css).
const MIN_W = 220; const GAP = 14;
let raf = 0;
function place() {
  raf = 0;
  const el = $('#notifs'); const dw = $('#drawer'); const root = document.documentElement; const body = document.body;
  if (!el) return;
  // d'abord sa place d'origine (à droite de la barre latérale, 300 px), pour mesurer s'il tient à côté du tiroir
  body.classList.remove('notifs-under'); root.style.removeProperty('--notifs-w'); root.style.removeProperty('--notifs-h');
  const open = !!dw && body.classList.contains('has-drawer');
  if (!open || !el.children.length || dw.querySelector('.cc-wrap')) return;
  const d = dw.getBoundingClientRect(); const n = el.getBoundingClientRect();
  if (!d.width || !n.width) return;
  const room = Math.floor(d.left - GAP - n.left);
  if (room >= n.width) return;
  if (room >= MIN_W) { root.style.setProperty('--notifs-w', `${room}px`); return; }
  // pas la place: sous le tiroir, qui s'arrête au-dessus de la pile
  body.classList.add('notifs-under');
  root.style.setProperty('--notifs-h', `${Math.ceil(window.innerHeight - el.getBoundingClientRect().top + 10)}px`);
}
/** Replace la pile (après un changement de tiroir, de taille d'écran ou de cartes), à la prochaine image. */
export function placeNotifs() { if (!raf) raf = requestAnimationFrame(place); }
function watch(el) {
  if ('ResizeObserver' in window) new ResizeObserver(placeNotifs).observe(el);
  const dw = $('#drawer');
  if (dw) new MutationObserver(placeNotifs).observe(dw, { attributes: true, attributeFilter: ['class'], childList: true });
  // la barre de page dit si un tiroir est ouvert (has-drawer); la classe que pose place() ne relance rien
  new MutationObserver((ms) => { if (ms.some((m) => /\bhas-drawer\b/.test(m.oldValue || '') !== document.body.classList.contains('has-drawer'))) placeNotifs(); })
    .observe(document.body, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  window.addEventListener('resize', placeNotifs);
}
export function notify(n) {
  if (cards.has(n.key)) return;
  const close = () => { const c = cards.get(n.key); if (c) { c.el.remove(); clearTimeout(c.t); cards.delete(n.key); } };
  const el = h('div', { class: `notif ${n.level || 'info'}`, 'data-key': n.key, role: n.level === 'attn' ? 'alert' : 'status' },
    h('div', { class: 'nt' }, h('b', { text: n.title }), h('button', { class: 'ghost nx', text: '×', 'aria-label': 'Fermer', title: 'Fermer', onclick: close })),
    n.text ? h('div', { class: 'nb', text: n.text }) : null,
    n.action ? h('div', { class: 'na' }, h('button', { class: n.level === 'attn' ? 'primary' : '', text: n.action.label, onclick: () => { close(); n.action.go(); } })) : null);
  box().append(el);
  const t = n.level === 'attn' ? null : setTimeout(close, 9000);
  cards.set(n.key, { el, t, attn: n.level === 'attn' });
  // 5 cartes au plus: les passagères (fin, échec, sous-agent) partent d'abord, la plus ancienne en premier. Une carte « à traiter »
  // (question, autorisation, relecture) reste tant que la chose attend; s'il n'y a plus qu'elles, la plus ancienne part
  while (box().children.length > 5) {
    const all = [...box().children]; const old = all.find((x) => !(cards.get(x.dataset.key) || {}).attn) || all[0];
    const c = cards.get(old.dataset.key); if (c) clearTimeout(c.t); cards.delete(old.dataset.key); old.remove();
  }
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { const d = new Notification(n.title, { body: n.text || '', tag: n.key }); d.onclick = () => { window.focus(); if (n.action) n.action.go(); d.close(); }; } catch { /* notifications indisponibles */ }
  }
}
const drop = (key) => { const c = cards.get(key); if (c) { c.el.remove(); clearTimeout(c.t); cards.delete(key); } };

const openRun = (id) => () => S.hooks.openDrawer({ type: 'run', id });
const openGate = (id) => () => S.hooks.openDrawer({ type: 'gate', id });

/** « Workflow x bloqué »: pourquoi, en mots simples (qui s'est arrêté: « le dev », « la relecture »). La phrase est reprise
 *  sur place quand les étapes du lancement arrivent (elles nomment exactement qui c'est). */
function stuckCard(p) {
  const key = `ps:${p.id}`; const text = () => (p.stuck_reason ? stuckText(p.stuck_reason, p.id).text : '');
  notify({ key, level: 'bad', title: `Workflow ${p.pipeline} bloqué${onTask(p.id)}`, text: text() });
  specOf(p.id).then(() => { const c = cards.get(key); const nb = c && c.el.querySelector('.nb'); const t = text(); if (nb && t && nb.textContent !== t) nb.textContent = t; }, () => {});
}

/** Compare l'état précédent au nouveau et notifie ce qui vient de changer. Le premier appel ne fait que mémoriser. */
export function notifyFromState(st) {
  const inbox = st.inbox || [];
  const byRun = new Map(inbox.filter((i) => i.runId).map((i) => [i.runId, i]));
  const first = seen.runs === null; const prev = seen.runs || new Map(); const next = new Map();
  for (const r of st.runs) {
    const was = prev.get(r.id);
    if (!first && was !== r.state && r.preview) {
      if (['failed', 'lost'].includes(r.state)) { const k = keyOf(r.pipelineRunId); notify({ key: `f:${r.id}`, level: 'bad', title: `Application de test${k ? ` de ${k}` : ''} : échec`, text: r.note || 'Ouvre la relecture pour la relancer.', action: { label: 'Voir', go: openRun(r.id) } }); }
    } else if (!first && was !== r.state) {
      if (r.state === 'waiting_human') {
        const i = byRun.get(r.id);
        const text = i && i.type === 'question' ? i.question && i.question.question : i && i.approvals ? `Action refusée : ${i.approvals.map((a) => { const { tool, arg } = splitRule(a.rule); const l = arg.split('\n')[0]; return arg ? `${tool} « ${l.length > 70 ? `${l.slice(0, 69)}…` : l}${arg.includes('\n') && l.length <= 70 ? ' …' : ''} »` : tool; }).join(', ')}` : '';
        notify({ key: `w:${r.id}`, level: 'attn', title: `${Who(r)} ${i && i.type === 'question' ? 'te pose une question' : 'attend ton autorisation'}${where(r)}`, text, action: { label: i && i.type === 'question' ? 'Répondre' : 'Voir', go: openRun(r.id) } });
      } else if (r.state === 'done' && (was === undefined || ACTIVE.includes(was))) {
        notify({ key: `d:${r.id}`, level: 'ok', title: `${Who(r)} a terminé${where(r)}`, text: r.cost ? `Coût ${r.cost.toFixed(2)} $` : '', action: { label: 'Voir la console', go: openRun(r.id) } });
      } else if (['failed', 'lost'].includes(r.state)) {
        notify({ key: `f:${r.id}`, level: 'bad', title: `${Who(r)} ${r.state === 'lost' ? 'ne répond plus' : 'a échoué'}${where(r)}`, text: r.note || '', action: { label: 'Voir', go: openRun(r.id) } });
      }
    }
    next.set(r.id, r.state);
  }
  seen.runs = next;
  for (const g of inbox.filter((i) => i.type === 'gate')) {
    if (!seen.gates.has(g.gateId) && !first) {
      // la tâche relue (« DEMO-1 attend ta relecture »), sinon son workflow; jamais l'identifiant de l'étape de relecture
      const k = keyOf(g.pipelineRunId); const pr = (st.pipelineRuns || []).find((x) => x.id === g.pipelineRunId);
      notify({ key: `g:${g.gateId}`, level: 'attn', title: k ? `${k} attend ta relecture` : pr ? `Le workflow « ${pr.pipeline} » attend ta relecture` : 'Une relecture t\'attend',
        text: 'Teste le résultat puis valide ou demande une correction.', action: { label: 'Relire', go: openGate(g.gateId) } });
    }
    seen.gates.add(g.gateId);
  }
  for (const p of st.pipelineRuns || []) {
    const was = seen.prs.get(p.id);
    if (was && was !== p.state) {
      if (p.state === 'done') notify({ key: `pd:${p.id}`, level: 'ok', title: `Workflow ${p.pipeline} terminé${onTask(p.id)}`, text: p.task.slice(0, 140) });
      else if (p.state === 'stuck') stuckCard(p);
    }
    seen.prs.set(p.id, p.state);
  }
  // une carte « à traiter » disparaît dès que la chose ne t'attend plus (traitée ici, dans le tiroir ou ailleurs)
  const waiting = new Set([...st.runs.filter((r) => r.state === 'waiting_human').map((r) => `w:${r.id}`), ...inbox.filter((i) => i.type === 'gate').map((g) => `g:${g.gateId}`)]);
  for (const [k, c] of cards) if (c.attn && !waiting.has(k)) drop(k);
  const n = inbox.length; document.title = n ? `(${n}) SyS Hub` : 'SyS Hub';
}

/** Événements du flux en direct: un sous-agent qui finit mérite une petite carte. */
export function notifyFromItems(runId, items) {
  const r = S.state && S.state.runs.find((x) => x.id === runId);
  for (const it of items) {
    if (it.kind !== 'agent_end') continue;
    const m = it.meta || {};
    notify({ key: `a:${m.id}`, level: /fail|error|kill/i.test(m.status || '') ? 'bad' : 'info', title: r ? `Sous-agent ${du(nameOf(r))} terminé${where(r)}` : 'Sous-agent terminé', text: m.summary || it.text, action: { label: 'Voir', go: openRun(runId) } });
  }
}

/** Bouton « Alertes du navigateur »: visible seulement tant que tu n'as ni accepté ni refusé. */
export function browserAlertsButton() {
  if (!('Notification' in window) || Notification.permission !== 'default') return null;
  const b = h('button', { class: 'ghost', id: 'notif-btn', text: 'Activer les alertes', title: 'Être prévenu même quand cet onglet est en arrière-plan', onclick: async () => { try { await Notification.requestPermission(); } catch { /* refusé */ } b.remove(); } });
  return b;
}
export function clearNotifs() { fill(box()); cards.clear(); }
