// Blocs réutilisés partout: actions sur un agent (question, autorisation, porte, interruption), fils conducteurs, lignes de journal.
import { S, api, act, h, fill, toast, draft, WIDE, clock, confirmDialog, tint, splitRule } from './core.js';

export function questionUI(runId, q, key) {
  const input = draft(key, h('input', { placeholder: 'Ta réponse…' }));
  const send = (text) => act(() => api(`/api/runs/${runId}/answer`, 'POST', { text }), 'Réponse envoyée, l\'agent reprend.').then(() => { delete S.drafts[key]; });
  return h('div', { class: 'act-q' },
    h('div', { class: 'q', text: q.question }), q.context ? h('div', { class: 'hint', text: q.context }) : null,
    q.options && q.options.length ? h('div', { class: 'row' }, q.options.map((o) => h('button', { text: o, onclick: () => send(o) }))) : null,
    h('div', { class: 'row' }, input, h('button', { class: 'primary', text: 'Envoyer', onclick: () => input.value.trim() && send(input.value.trim()) })));
}
const TOOL_FR = { Bash: 'commande', Edit: 'modification de fichier', MultiEdit: 'modification de fichier', Write: 'écriture de fichier', Read: 'lecture de fichier', WebFetch: 'accès à une page web', WebSearch: 'recherche web' };
// La commande refusée, repliée sur quelques lignes (elle peut être très longue: script entier) avec « voir tout ».
function ruleBox(rule) {
  const { tool, arg } = splitRule(rule);
  const code = h('pre', { class: 'apr-cmd', text: arg || 'toutes les utilisations de cet outil' });
  const long = arg.length > 240 || arg.split('\n').length > 4;
  const tog = long ? h('button', { class: 'btn-link apr-more', text: 'voir toute la commande', onclick: () => { const o = code.classList.toggle('open'); tog.textContent = o ? 'réduire' : 'voir toute la commande'; } }) : null;
  return h('div', { class: 'apr-item' }, h('div', { class: 'apr-h' }, h('span', { class: 'apr-tool', text: tool }), h('span', { class: 'muted', text: TOOL_FR[tool] || 'outil' }), tog), code);
}
export function approvalUI(runId, approvals, key) {
  const wide = approvals.some((a) => WIDE.test(a.rule));
  let armed = false;
  const go = h('button', { class: 'primary', text: 'Autoriser et reprendre', title: 'Ajoute cette permission à la session : l\'agent reprend là où il s\'était arrêté', onclick: () => {
    if (wide && !armed) { armed = true; go.textContent = 'Règle très large: confirmer'; return; }
    act(() => api(`/api/runs/${runId}/approve`, 'POST', { rules: approvals.map((a) => a.rule) }), 'Autorisé, l\'agent reprend.');
  } });
  const n = approvals.length;
  return h('div', { class: 'act-a' },
    h('div', { class: 'q', text: n > 1 ? `${n} actions refusées : elles ne font pas partie des outils autorisés de cet agent` : 'Action refusée : elle ne fait pas partie des outils autorisés de cet agent' }),
    h('div', { class: 'hint', text: 'Sa session est finie. Lis la fin de sa console : s\'il a trouvé un autre moyen, « Continuer sans » suffit (étape suivante du workflow). Sinon, autorise-le et il reprend avec cette permission.' }),
    h('div', { class: 'apr-list' }, approvals.map((a) => ruleBox(a.rule))),
    h('div', { class: 'row apr-btns' }, go, h('button', { text: 'Continuer sans', title: 'Garde son travail tel quel et passe à l\'étape suivante', onclick: () => act(() => api(`/api/runs/${runId}/skip`, 'POST', {}), 'Poursuite sans autorisation.') })));
}
export function gateUI(gateId, key) {
  const c = draft(key, h('textarea', { rows: 2, placeholder: 'Commentaire pour l\'agent si tu demandes une correction…' }));
  return h('div', { class: 'act-g' }, h('div', { class: 'q', text: 'Relecture humaine' }), c,
    h('div', { class: 'row' },
      h('button', { class: 'primary', text: 'Valider', onclick: () => act(() => api(`/api/gates/${gateId}`, 'POST', { decision: 'ok', comment: c.value }), 'Validé.') }),
      h('button', { text: 'Demander une correction', onclick: () => c.value.trim() ? act(() => api(`/api/gates/${gateId}`, 'POST', { decision: 'fix', comment: c.value }), 'Correction demandée.') : toast('Écris ce qu\'il faut corriger.') })));
}
export function interruptUI(runId, key) {
  const m = draft(key, h('input', { placeholder: 'Message à l\'agent…' }));
  return h('div', { class: 'row' }, m,
    h('button', { text: 'Interrompre et envoyer', title: 'Arrête son tour en cours (proprement), puis reprend la même session avec ton message', onclick: () => m.value.trim() && act(() => api(`/api/runs/${runId}/interrupt`, 'POST', { message: m.value.trim() }), 'Message envoyé.').then(() => { delete S.drafts[key]; }) }),
    h('button', { class: 'danger', text: 'Annuler', onclick: async () => { if (await confirmDialog({ title: 'Annuler ce run ?', text: 'La session Claude Code est arrêtée; son travail non commité est perdu.', ok: 'Annuler le run', danger: true })) act(() => api(`/api/runs/${runId}/cancel`, 'POST', {}), 'Run annulé.'); } }));
}
export const retryUI = (runId) => h('div', { class: 'row' }, h('button', { class: 'primary', text: 'Relancer', onclick: () => act(() => api(`/api/runs/${runId}/retry`, 'POST', {}), 'Relancé.') }));

// ---------- fils conducteurs des sessions ----------
export function feedOf(runId) { return (S.feeds[runId] ||= { items: [], seq: 0 }); }
export async function loadFeed(runId) {
  const f = feedOf(runId); const ev = await api(`/api/runs/${runId}/feed?after=${f.seq}`);
  for (const e of ev) { f.items.push(...e.items); f.seq = e.seq; }
  return f;
}
const PREFIX = { tool: '› ', denied: 'refusé: ' };
export function renderFeed(el, runId) {
  const f = feedOf(runId);
  if (el.dataset.run !== runId) { fill(el); el.dataset.n = '0'; el.dataset.run = runId; }
  const start = Number(el.dataset.n || 0);
  const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
  for (let i = start; i < f.items.length; i++) { const it = f.items[i]; el.append(h('div', { class: `it ${it.kind}`, text: (PREFIX[it.kind] || '') + it.text })); }
  el.dataset.n = String(f.items.length); if (stick) el.scrollTop = el.scrollHeight;
}

// ---------- journal unifié ----------
export function logLine(it, { withNode = true } = {}) {
  const lvl = it.level === 'error' || it.kind === 'error' ? 'error' : it.kind === 'denied' ? 'denied' : it.level === 'warn' ? 'warn' : ['tool', 'tool_result', 'system'].includes(it.kind) ? it.kind : '';
  // pas d'étiquette MACHINE / CLAUDE / HUB: l'origine se lit à la forme (texte courant = Claude, chasse fixe = commandes et machines, gris = hub)
  const nd = withNode && it.node ? tint(h('span', { class: 'nd', title: 'Filtrer sur cette machine', onclick: () => { S.act.filter.node = it.node; S.tab = 'activity'; S.hooks.render(); }, text: it.node }), it.node) : null;
  return h('div', { class: `ll ${lvl}`, 'data-src': it.source }, h('span', { class: 't', text: clock(it.ts) }), h('span', { class: 'm' }, nd, h('span', { class: 'tx', text: (PREFIX[it.kind] || '') + it.text })));
}
export const matches = (it, f) => (!f.source || it.source === f.source) && (!f.node || it.node === f.node) && (!f.level || (f.level === 'warn' ? it.level !== 'info' : it.level === 'error')) && (!f.q || it.text.toLowerCase().includes(f.q.toLowerCase()));
export function pushActivity(it) {
  if (S.act.keys.has(it.key)) return false;
  S.act.keys.add(it.key); S.act.items.push(it);
  if (S.act.items.length > 1500) { const gone = S.act.items.splice(0, 300); for (const g of gone) S.act.keys.delete(g.key); }
  return true;
}
export async function loadActivity() {
  const rows = await api('/api/activity?limit=400');
  for (const r of rows) pushActivity(r);
  S.act.items.sort((a, b) => a.ts - b.ts || a.key.localeCompare(b.key)); S.act.loaded = true;
}
