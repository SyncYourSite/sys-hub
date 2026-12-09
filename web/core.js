// Socle de l'interface: état, requêtes, petits outils. Aucun contenu venant d'un agent ou d'une machine n'est inséré en HTML:
// tout passe par textContent / createTextNode (voir h()), ce qui est aussi ce que la CSP (pas de script ni style en ligne) garantit.
export const $ = (s) => document.querySelector(s);
export const WIDE = /^(Bash|Bash\(\*\)|Write|Edit)$/;
/** « Bash(python3 - <<'E' …) » → { tool: 'Bash', arg: "python3 - <<'E' …" } (sans parenthèses: l'outil entier). */
export function splitRule(rule) { const m = /^([A-Za-z_][\w-]*)\(([\s\S]*)\)$/.exec(String(rule || '')); return m ? { tool: m[1], arg: m[2] } : { tool: String(rule || ''), arg: '' }; }
export const ZOOM = { edit: 1, live: 0.8 };
export const S = {
  tab: 'activity', state: null, pipelineId: null, defn: null, runId: null, snap: null, feeds: {}, drafts: {}, drawer: null,
  selectedEdge: null, zoom: { ...ZOOM }, fitted: new Set(), cv: null, cvKey: '', connected: false, search: '', searchRes: null,
  // journal unifié (machines, sessions Claude Code, hub): garde les derniers éléments, la page Activité les filtre
  act: { items: [], keys: new Set(), frozen: null, filter: { source: '', level: '', node: '', q: '' }, paused: false, loaded: false },
  setup: {}, proposals: [], mcp: null, setupInfo: null, audit: {}, hooks: { refresh: async () => {}, render: () => {} },
};

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat(Infinity)) if (c !== undefined && c !== null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
// replaceChildren() convertirait null / tableaux en texte ("null", "[object HTMLDivElement]"): on filtre et on aplatit.
export const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
export const svg = (tag, attrs) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, String(v)); return e; };
export const token = () => { try { return sessionStorage.getItem('hubToken') || ''; } catch { return ''; } };
export function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 4500); }

export async function api(path, method = 'GET', body) {
  const headers = {}; if (token()) headers['x-hub-token'] = token();
  if (body === undefined && method !== 'GET') body = {};          // le hub exige du JSON sur tout ce qui modifie (DELETE compris)
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { askToken(); throw new Error('jeton requis'); }
  if (!r.ok) { const e = new Error(j.error || (j.errors && j.errors.join(' ; ')) || `HTTP ${r.status}`); e.status = r.status; e.body = j; throw e; }
  return j;
}
export async function act(fn, ok) { try { const r = await fn(); if (ok) toast(ok); await S.hooks.refresh(); return r; } catch (e) { toast(`Erreur: ${e.message}`); } }
export function askToken() {
  fill($('#main'), h('div', { class: 'page' }, h('div', { class: 'card' },
    h('h3', { text: 'Jeton requis' }), h('input', { id: 'tok', type: 'password', placeholder: 'HUB_TOKEN' }),
    h('button', { class: 'primary', text: 'Entrer', onclick: () => { try { sessionStorage.setItem('hubToken', $('#tok').value); } catch { /* stockage indisponible */ } location.reload(); } }))));
}

export const fmtCost = (c) => (typeof c === 'number' ? `${c.toFixed(2)} $` : '');
export const ago = (ts) => { if (typeof ts === 'string') ts = /^\d+$/.test(ts) ? Number(ts) * (ts.length <= 10 ? 1000 : 1) : Date.parse(ts); if (!Number.isFinite(ts)) return '?'; const s = Math.max(0, Math.round((Date.now() - ts) / 1000)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} j`; };
export const clock = (ts) => new Date(ts).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const STATE_FR = { skip: 'sautée', waiting_human: 'attend ta réponse', waiting_gate: 'attend ta décision', idle: 'en attente', done: 'terminé', running: 'en cours', failed: 'échec', lost: 'perdu', cancelled: 'annulé', pending: 'en file', starting: 'démarre', stuck: 'bloqué', waiting: 'attend', ok: 'ok', manual: 'à faire par toi', skipped: 'sans objet', synced: 'synchronisé', drift: 'à resynchroniser', error: 'erreur', unknown: 'inconnu', down: 'hors ligne', degraded: 'dégradé', drafting: 'Claude rédige', ready: 'à relire', invalid: 'invalide', approved: 'approuvé', rejected: 'rejeté' };
// Les trois points d'une fenêtre macOS. Sur le graphe ils sont décoratifs (aria-hidden); dans le tiroir le rouge ferme vraiment.
export const lights = () => h('span', { class: 'lights', 'aria-hidden': 'true' }, h('i', { class: 'lt r' }), h('i', { class: 'lt y' }), h('i', { class: 'lt g' }));
export const stateChip = (st) => h('span', { class: `state ${st}`, text: STATE_FR[st] || st });

// ---- confirmation avant toute action sensible (jamais de clic « dans le vide ») ----
export function confirmDialog({ title, text, ok = 'Confirmer', danger = false, extra = null }) {
  return new Promise((resolve) => {
    const m = $('#modal'); const prev = document.activeElement;
    const done = (v) => { m.classList.add('hidden'); fill(m); document.removeEventListener('keydown', key, true); if (prev && prev.focus) prev.focus(); resolve(v); };
    const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
    const go = h('button', { class: `primary${danger ? ' danger solid' : ''}`, id: 'confirm-ok', text: ok, onclick: () => done(true) });
    fill(m, h('div', { class: 'box' }, h('h3', { text: title }), h('div', { class: 'muted', text }), extra, h('div', { class: 'btns' }, h('button', { id: 'confirm-cancel', text: 'Annuler', onclick: () => done(false) }), go)));
    m.classList.remove('hidden'); document.addEventListener('keydown', key, true); m.onclick = (e) => { if (e.target === m) done(false); };
    go.focus();
  });
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copié.'); } catch { toast('Copie impossible: sélectionne le texte à la main.'); }
}
export const copyBlock = (text) => h('div', { class: 'copyrow' }, h('pre', { class: 'code', text }), h('button', { text: 'Copier', onclick: () => copyText(text) }));

// brouillons: ce que tu tapes survit au rafraîchissement périodique de la page
export function draft(key, el) { el.value = S.drafts[key] || ''; el.addEventListener('input', () => { S.drafts[key] = el.value; }); return el; }

// Chaque machine garde la même teinte partout (colonne de gauche, journal): c'est ce qui permet de la reconnaître d'un coup d'œil.
export const hueOf = (id) => { let x = 7; for (const c of String(id)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return (x * 137) % 360; };
export function tint(el, id) { el.style.setProperty('--h', String(hueOf(id))); return el; }
export const nodeState = (n) => (n.paused ? 'wait' : n.state === 'ok' ? 'ok' : n.state === 'down' ? 'down' : n.state === 'degraded' ? 'degraded' : 'unknown');
