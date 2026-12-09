// Notifications de tes agents: une carte en haut à droite pour chaque chose qui mérite ton attention (question, autorisation,
// relecture, fin, échec, sous-agent terminé), avec le bouton qui t'amène au bon endroit. Les cartes « à traiter » restent tant que
// la chose attend; les autres s'effacent seules. Onglet en arrière-plan: notification du navigateur si tu l'as autorisée.
import { S, $, h, fill, splitRule } from './core.js';

const ACTIVE = ['running', 'starting', 'pending'];
const seen = { runs: null, gates: new Set(), prs: new Map() };
const cards = new Map();
const who = (r) => `${r.stepId || r.role || r.id}${r.nodeId ? ` · ${r.nodeId}` : ''}`;

function box() {
  let el = $('#notifs');
  if (!el) { el = h('div', { id: 'notifs', class: 'notifs', 'aria-live': 'polite' }); document.body.append(el); }
  return el;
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
  while (box().children.length > 5) { const old = box().firstElementChild; const c = cards.get(old.dataset.key); if (c) clearTimeout(c.t); cards.delete(old.dataset.key); old.remove(); }
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { const d = new Notification(n.title, { body: n.text || '', tag: n.key }); d.onclick = () => { window.focus(); if (n.action) n.action.go(); d.close(); }; } catch { /* notifications indisponibles */ }
  }
}
const drop = (key) => { const c = cards.get(key); if (c) { c.el.remove(); clearTimeout(c.t); cards.delete(key); } };

const openRun = (id) => () => S.hooks.openDrawer({ type: 'run', id });
const openGate = (id) => () => S.hooks.openDrawer({ type: 'gate', id });

/** Compare l'état précédent au nouveau et notifie ce qui vient de changer. Le premier appel ne fait que mémoriser. */
export function notifyFromState(st) {
  const inbox = st.inbox || [];
  const byRun = new Map(inbox.filter((i) => i.runId).map((i) => [i.runId, i]));
  const first = seen.runs === null; const prev = seen.runs || new Map(); const next = new Map();
  for (const r of st.runs) {
    const was = prev.get(r.id);
    if (!first && was !== r.state && r.preview) {
      if (['failed', 'lost'].includes(r.state)) notify({ key: `f:${r.id}`, level: 'bad', title: `Application de test de ${r.stepId || 'la relecture'} : échec`, text: r.note || 'Ouvre la relecture pour la relancer.', action: { label: 'Voir', go: openRun(r.id) } });
    } else if (!first && was !== r.state) {
      if (r.state === 'waiting_human') {
        const i = byRun.get(r.id);
        const text = i && i.type === 'question' ? i.question && i.question.question : i && i.approvals ? `Action refusée : ${i.approvals.map((a) => { const { tool, arg } = splitRule(a.rule); const l = arg.split('\n')[0]; return arg ? `${tool} « ${l.length > 70 ? `${l.slice(0, 69)}…` : l}${arg.includes('\n') && l.length <= 70 ? ' …' : ''} »` : tool; }).join(', ')}` : '';
        notify({ key: `w:${r.id}`, level: 'attn', title: `${who(r)} ${i && i.type === 'question' ? 'te pose une question' : 'attend ton autorisation'}`, text, action: { label: i && i.type === 'question' ? 'Répondre' : 'Voir', go: openRun(r.id) } });
      } else if (r.state === 'done' && (was === undefined || ACTIVE.includes(was))) {
        notify({ key: `d:${r.id}`, level: 'ok', title: `${who(r)} a terminé`, text: r.cost ? `Coût ${r.cost.toFixed(2)} $` : '', action: { label: 'Voir la console', go: openRun(r.id) } });
      } else if (['failed', 'lost'].includes(r.state)) {
        notify({ key: `f:${r.id}`, level: 'bad', title: `${who(r)} ${r.state === 'lost' ? 'ne répond plus' : 'a échoué'}`, text: r.note || '', action: { label: 'Voir', go: openRun(r.id) } });
      }
    }
    next.set(r.id, r.state);
  }
  seen.runs = next;
  for (const g of inbox.filter((i) => i.type === 'gate')) {
    if (!seen.gates.has(g.gateId) && !first) notify({ key: `g:${g.gateId}`, level: 'attn', title: `${g.stepId} attend ta relecture`, text: 'Teste le résultat puis valide ou demande une correction.', action: { label: 'Relire', go: openGate(g.gateId) } });
    seen.gates.add(g.gateId);
  }
  for (const p of st.pipelineRuns || []) {
    const was = seen.prs.get(p.id);
    if (was && was !== p.state) {
      if (p.state === 'done') notify({ key: `pd:${p.id}`, level: 'ok', title: `Workflow ${p.pipeline} terminé`, text: p.task.slice(0, 140) });
      else if (p.state === 'stuck') notify({ key: `ps:${p.id}`, level: 'bad', title: `Workflow ${p.pipeline} bloqué`, text: p.stuck_reason || '' });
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
    notify({ key: `a:${m.id}`, level: /fail|error|kill/i.test(m.status || '') ? 'bad' : 'info', title: `Sous-agent terminé${r ? ` · ${who(r)}` : ''}`, text: m.summary || it.text, action: { label: 'Voir', go: openRun(runId) } });
  }
}

/** Bouton « Alertes du navigateur »: visible seulement tant que tu n'as ni accepté ni refusé. */
export function browserAlertsButton() {
  if (!('Notification' in window) || Notification.permission !== 'default') return null;
  const b = h('button', { class: 'ghost', id: 'notif-btn', text: 'Activer les alertes', title: 'Être prévenu même quand cet onglet est en arrière-plan', onclick: async () => { try { await Notification.requestPermission(); } catch { /* refusé */ } b.remove(); } });
  return b;
}
export function clearNotifs() { fill(box()); cards.clear(); }
