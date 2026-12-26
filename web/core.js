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
// Redessiner ne fait pas perdre le focus clavier: l'élément qui l'avait est retrouvé dans le nouveau contenu par ce qui
// l'identifie (id, data-agent, data-task, data-tab…), avec la position du curseur s'il s'agit d'un champ.
const FOCUS_KEYS = ['id', 'data-key', 'data-agent', 'data-task', 'data-tab', 'data-branch', 'data-project', 'data-node', 'data-pr', 'data-s', 'aria-label'];
export function focusKey(a) {
  if (!a || !a.getAttribute) return null;
  for (const k of FOCUS_KEYS) { const v = a.getAttribute(k); if (v) return `${a.tagName.toLowerCase()}[${k}="${CSS.escape(v)}"]`; }
  return null;
}
/** Rend le focus à el (qui avait ouvert un tiroir, une fenêtre…). Redessiné entre-temps: à l'élément qui porte la même clé
 *  (id, data-task…); introuvable: au titre de la page, pour ne pas renvoyer le clavier tout en haut du document. */
export function refocus(el, key) {
  const ok = (x) => x && x.isConnected && x !== document.body && !x.disabled;
  let t = ok(el) ? el : null;
  if (!t && key) { const all = [...document.querySelectorAll(key)].filter(ok); t = all.length === 1 ? all[0] : all.find((x) => x.offsetParent !== null) || null; }
  if (!t) { t = document.querySelector('#main h2'); if (t && !t.hasAttribute('tabindex')) t.setAttribute('tabindex', '-1'); }
  if (t && t.focus) t.focus({ preventScroll: true });
}
/** Tu es en train d'écrire (champ, liste, zone de texte) dans root (ou n'importe où): ne pas redessiner ni voler le focus. */
export function typing(root) {
  const a = document.activeElement;
  return !!a && a !== document.body && (!root || root.contains(a))
    && a.matches('input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]), textarea, select, [contenteditable]:not([contenteditable="false"])');
}
export const fill = (el, ...kids) => {
  const a = document.activeElement;
  const key = a && a !== document.body && el.contains(a) ? focusKey(a) : null;
  const sel = key && /^(INPUT|TEXTAREA)$/.test(a.tagName) ? [a.selectionStart, a.selectionEnd] : null;
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
  if (!key || document.activeElement === a) return;
  const same = el.querySelectorAll(key); const b = a.isConnected && el.contains(a) ? a : same.length === 1 ? same[0] : null;
  if (b && b.focus) { b.focus({ preventScroll: true }); if (sel && b.setSelectionRange) try { b.setSelectionRange(sel[0], sel[1]); } catch { /* champ sans sélection */ } }
};
export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let uid = 0;
/** Un libellé relié à son champ (for/id): le lecteur d'écran nomme le champ par ce texte. */
export function labelFor(text, ctl) {
  const t = ctl && ctl.matches && ctl.matches('input, select, textarea') ? ctl : null;
  if (t && !t.id) t.id = `fld-${++uid}`;
  return h('label', { for: t ? t.id : null, text });
}

// ---- fenêtres modales: une seule à la fois, nommée par son titre, le focus reste dedans (Tab), Échap ou clic à côté ferme ----
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
let modal = null;
/** Ouvre une fenêtre modale; en ouvrir une autre ferme d'abord celle-ci (ex.: la pull request ouverte depuis le diff).
 *  onClose est appelé à la fermeture; le focus revient sur ce qui l'avait avant la première fenêtre. Renvoie close(). */
export function showModal(card, onClose) {
  let prev = document.activeElement; let prevKey = focusKey(prev);
  if (modal) { prev = modal.prev; prevKey = modal.prevKey; modal.close(true); }
  const m = $('#modal');
  const title = card.querySelector('h3, h2'); if (title) { title.id ||= 'modal-title'; m.setAttribute('aria-labelledby', title.id); } else m.removeAttribute('aria-labelledby');
  const key = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
    if (e.key !== 'Tab') return;
    const f = [...m.querySelectorAll(FOCUSABLE)].filter((x) => x.offsetParent !== null); if (!f.length) return;
    const first = f[0]; const last = f[f.length - 1];
    if (!m.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  function close(replaced = false) {
    if (!modal || modal.close !== close) return;
    const a = document.activeElement; const inside = !a || a === document.body || m.contains(a);
    modal = null; m.classList.add('hidden'); fill(m); m.removeAttribute('aria-labelledby'); document.removeEventListener('keydown', key, true);
    if (onClose) onClose();
    // le focus revient sur ce qui a ouvert la fenêtre, même redessiné entre-temps (retrouvé par sa clé)
    if (!replaced && inside) refocus(prev, prevKey);
  }
  // clic à côté: seulement si le bouton a été enfoncé ET relâché sur le fond (une sélection de texte qui déborde ne ferme rien)
  let down = false;
  fill(m, card); m.classList.remove('hidden');
  m.onpointerdown = (e) => { down = e.target === m; };
  m.onclick = (e) => { const both = down && e.target === m; down = false; if (both) close(); };
  document.addEventListener('keydown', key, true); modal = { close, prev, prevKey };
  return close;
}
export const svg = (tag, attrs) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, String(v)); return e; };
export const token = () => { try { return sessionStorage.getItem('hubToken') || ''; } catch { return ''; } };
// un message long (ce qui s'est passé, puis quoi faire) reste le temps d'être lu: 4,5 s au moins, 12 s au plus
export function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), Math.min(12_000, Math.max(4500, String(msg).length * 60))); }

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
    let yes = false;
    const go = h('button', { class: `primary${danger ? ' danger solid' : ''}`, id: 'confirm-ok', text: ok, onclick: () => { yes = true; close(); } });
    const close = showModal(h('div', { class: 'box' }, h('h3', { text: title }), h('div', { class: 'muted', text }), extra,
      h('div', { class: 'btns' }, h('button', { id: 'confirm-cancel', text: 'Annuler', onclick: () => close() }), go)), () => resolve(yes));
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

// ---------- images: coller une capture, la déposer ou la joindre, partout où tu écris à un agent ----------
// Une image part au hub dès qu'elle est collée (POST /api/uploads, octets bruts); le message n'emporte ensuite que les ids.
// Les vignettes viennent du hub avec son jeton s'il y en a un (une <img src> ne peut pas l'envoyer): blob local en mémoire.
export const IMG = { max: 6, bytes: 5 * 1024 * 1024 };
const IMG_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const IMG_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const imgType = (f) => (f && IMG_TYPES[f.type] ? f.type : f && !f.type ? IMG_EXT[String(f.name || '').split('.').pop().toLowerCase()] || '' : '');
/** « 5,1 Mo », « 320 Ko ». up: arrondi au-dessus, pour dire qu'une image dépasse la limite (5 Mo et 1 octet: « 5,1 Mo », jamais « 5,0 Mo »). */
const sizeFr = (n, up = false) => { const r = up ? Math.ceil : Math.round; return n >= 1048576 ? `${(r((n * 10) / 1048576) / 10).toFixed(1).replace('.', ',')} Mo` : `${Math.max(1, r(n / 1024))} Ko`; };
/** « (Cmd+V pour coller une capture) », Ctrl+V hors Mac: à mettre dans l'invite d'un champ qui accepte les images. */
export const pasteHint = () => `(${/Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '') ? 'Cmd' : 'Ctrl'}+V pour coller une capture)`;
/** Pourquoi ce fichier ne peut pas partir (null: il peut). */
export function imageProblem(f) {
  const n = f && f.name ? `« ${f.name} »` : 'Ce fichier';
  if (!f || !imgType(f)) return `${n} n'est pas une image PNG, JPEG, GIF ou WEBP.`;
  if (!f.size) return `${n} est vide.`;
  if (f.size > IMG.bytes) return `${n} pèse ${sizeFr(f.size, true)} : 5 Mo au plus par image.`;
  return null;
}
/** Un refus que réessayer ne changera pas (type, taille, hub trop ancien…): permanent = true. */
const refusal = (msg) => Object.assign(new Error(msg), { permanent: true });
/** Le nom d'origine pour l'en-tête X-File-Name: encodé, 100 caractères au plus (coupé entre deux caractères, jamais au milieu). */
function fileHeader(name) {
  let cps = Array.from(String(name || '').replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, 100);
  while (cps.length && encodeURIComponent(cps.join('')).length > 100) cps = cps.slice(0, -1);
  return encodeURIComponent(cps.join(''));
}
/** Envoie une image au hub (mêmes en-têtes d'accès que api()). → { id, url, type, size, name }; rejette avec un message en français.
 *  L'erreur porte permanent = true quand réessayer ne servirait à rien (type, taille, refus du hub); signal: pour abandonner l'envoi
 *  (image retirée pendant qu'elle part). */
export async function uploadImage(file, { signal } = {}) {
  const bad = imageProblem(file); if (bad) throw refusal(bad);
  const n = file.name ? `« ${file.name} »` : 'L\'image';
  const headers = { 'content-type': imgType(file) }; if (token()) headers['x-hub-token'] = token();
  const fn = fileHeader(file.name); if (fn) headers['x-file-name'] = fn;
  let r;
  try { r = await fetch('/api/uploads', { method: 'POST', headers, body: file, signal }); }
  catch (e) { if (signal && signal.aborted) throw e; throw new Error(`${n} n'est pas partie : le hub ne répond pas.`); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { askToken(); throw new Error('jeton requis'); }
  // hub d'avant les images: pas de route (404), ou elle n'accepte que du JSON (415 « application/json »)
  if ((r.status === 404 && !j.error) || (r.status === 415 && /application\/json/i.test(j.error || ''))) throw refusal('Ce hub ne reçoit pas encore d\'images : mets-le à jour.');
  if (r.status === 413) throw refusal(`${n} est trop lourde : 5 Mo au plus par image.`);
  if (r.status === 415) throw refusal(`${n} est refusée : seules les images PNG, JPEG, GIF et WEBP passent.`);
  if (!r.ok || !j.id) {
    const e = new Error(j.error || `${n} est refusée par le hub (erreur ${r.status}).`);
    // une panne (5xx), un délai ou trop de requêtes d'un coup: réessayer peut marcher; tout autre refus du hub, non
    if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) e.permanent = true;
    throw e;
  }
  return { id: j.id, url: j.url || `/api/uploads/${j.id}`, type: j.type || imgType(file), size: j.size ?? file.size, name: j.name || file.name || 'image' };
}
const BLOBS = new Map();          // adresse du hub → Promise<adresse blob> (chargée une fois, avec le jeton)
/** Une image du hub (ou un aperçu local blob:/data:), chargée avec le jeton si le hub en demande un. */
export function hubImg(url, { alt = '', cls = '' } = {}) {
  const img = h('img', { class: cls || null, alt, decoding: 'async', draggable: 'false', onerror: () => img.classList.add('broken') });
  if (!token() || /^(blob|data):/.test(url)) { img.src = url; return img; }
  let p = BLOBS.get(url);
  if (!p) {
    p = fetch(url, { headers: { 'x-hub-token': token() } }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); }).then((b) => URL.createObjectURL(b));
    p.catch(() => BLOBS.delete(url)); BLOBS.set(url, p);
  }
  p.then((u) => { img.src = u; }, () => img.classList.add('broken'));
  return img;
}
/** Rangée de vignettes cliquables (images = [{ id, url, name }]): un clic ouvre la visionneuse. */
export function thumbs(images, { size = 64 } = {}) {
  const list = (images || []).filter((x) => x && x.url);
  const el = h('div', { class: 'thumbs', role: 'group', 'aria-label': list.length > 1 ? `${list.length} images jointes` : 'Image jointe' }, list.map((im, i) =>
    h('button', { type: 'button', class: 'thumb', 'data-key': `thumb:${im.id || im.url}:${i}`, title: im.name || 'image',
      'aria-label': `Voir en grand : ${im.name || `image ${i + 1}`}`, onclick: (e) => { e.stopPropagation(); openLightbox(list, i); } }, hubImg(im.url))));
  el.style.setProperty('--th', `${size}px`);
  return el;
}

// visionneuse: une seule à la fois, par-dessus tout (tiroir et fenêtres compris); Échap ou un clic à côté la ferme
let lightbox = null;
/** Les images en grand, précédente / suivante (flèches du clavier aussi). Le focus revient à ce qui l'avait ouverte. */
export function openLightbox(images, index = 0) {
  const list = (images || []).filter((x) => x && x.url); if (!list.length) return;
  // une autre visionneuse était ouverte: elle est remplacée, le focus reviendra à ce qui avait ouvert la première
  const prev = lightbox ? lightbox.prev : document.activeElement; const prevKey = lightbox ? lightbox.prevKey : focusKey(prev);
  if (lightbox) lightbox.close(true);
  let i = Math.min(Math.max(0, Number(index) || 0), list.length - 1);
  const fig = h('figure', { class: 'lb-fig' }); const many = list.length > 1;
  const btn = (cls, label, glyph, fn) => h('button', { type: 'button', class: `lb-btn ${cls}`, 'aria-label': label, title: label, onclick: (e) => { e.stopPropagation(); fn(); } }, h('span', { 'aria-hidden': 'true', text: glyph }));
  const x = btn('lb-x', 'Fermer (Échap)', '×', () => close());
  const ov = h('div', { class: 'lightbox', role: 'dialog', 'aria-modal': 'true' }, fig,
    many ? btn('lb-prev', 'Image précédente', '‹', () => show(i - 1)) : null, many ? btn('lb-next', 'Image suivante', '›', () => show(i + 1)) : null, x);
  function show(n) {
    i = (n + list.length) % list.length; const im = list[i]; const name = im.name || `image ${i + 1}`;
    fill(fig, hubImg(im.url, { alt: name, cls: 'lb-img' }), h('figcaption', { class: 'lb-cap' }, h('span', { text: name }), many ? h('span', { class: 'lb-n', text: `${i + 1} / ${list.length}` }) : null));
    ov.setAttribute('aria-label', many ? `${name}, image ${i + 1} sur ${list.length}` : name);
  }
  const key = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); return; }
    if (many && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); e.stopImmediatePropagation(); show(i + (e.key === 'ArrowLeft' ? -1 : 1)); return; }
    if (e.key !== 'Tab') return;
    const f = [...ov.querySelectorAll('button')]; if (!f.length) return;
    const k = f.indexOf(document.activeElement); e.preventDefault(); e.stopImmediatePropagation();
    f[(k < 0 ? 0 : k + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
  };
  function close(replaced = false) {
    if (!lightbox || lightbox.close !== close) return;
    lightbox = null; window.removeEventListener('keydown', key, true); ov.remove();
    if (!replaced) refocus(prev, prevKey);
  }
  // clic à côté de l'image: seulement si le bouton a été enfoncé ET relâché à côté (une sélection qui déborde ne ferme rien)
  let down = false;
  ov.addEventListener('pointerdown', (e) => { down = e.target === ov || e.target === fig; });
  ov.addEventListener('click', (e) => { const out = down && (e.target === ov || e.target === fig); down = false; if (out) close(); });
  show(i); document.body.append(ov);
  window.addEventListener('keydown', key, true);       // avant tout le reste: Échap ferme la visionneuse, pas le tiroir dessous
  lightbox = { close, prev, prevKey }; x.focus({ preventScroll: true });
  return close;
}

// sélecteur d'images: les images en attente vivent sous une clé (celle du brouillon): un panneau redessiné les retrouve
const clipIcon = () => { const e = svg('svg', { class: 'ico', viewBox: '0 0 24 24', 'aria-hidden': 'true' }); e.append(svg('path', { d: 'M20.5 11.5l-8.3 8.3a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9' })); return e; };
const hasFiles = (e) => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
// un texte collé qui n'est qu'une adresse ou un nom de fichier image (« Copier l'image » de Safari, Finder): l'image gagne
const justRef = (t) => /^(https?:|file:|blob:|data:)\S*$/i.test(t) || /^[^\n]*\.(png|jpe?g|gif|webp)$/i.test(t);
let pickUid = 0;
/** Nombre d'images (envoyées, en cours ou en échec) en attente sous cette clé: un brouillon, comme du texte tapé. */
export const pendingImages = (key) => ((S.pics || {})[key] || { list: [] }).list.length;
/** Zone d'images sous un champ: vignettes (× pour retirer, clic pour voir en grand), bouton « Joindre une image ».
 *  { max, onChange(items), key (garde les images si le panneau est redessiné), compact (bouton icône seule),
 *    refuse() → pourquoi ce champ ne prend pas d'images en ce moment (null: il en prend): collées, déposées ou choisies, elles
 *    sont alors refusées en le disant, sans rien envoyer ni garder }
 *  → { el, btn, strip, bind(textarea), add(files), paste(event), ids(), items(), clear(ids?), busy(), failed(), refused(), settled() } */
export function imagePicker({ max = IMG.max, onChange, key = null, compact = false, refuse = null } = {}) {
  const pics = (S.pics ||= {});
  const store = key ? (pics[key] ||= { list: [], subs: new Set() }) : { list: [], subs: new Set() };
  const list = store.list; let bound = null;
  const no = () => (refuse ? refuse() : null);
  const input = h('input', { type: 'file', accept: Object.keys(IMG_TYPES).join(','), multiple: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true',
    onchange: () => { add([...input.files]); input.value = ''; } });
  const btn = h('button', { type: 'button', class: `ghost sm ip-add${compact ? ' ip-ic' : ''}`, 'data-key': key ? `${key}:img` : null, 'aria-label': 'Joindre une image', title: `Joindre une image : PNG, JPEG, GIF ou WEBP, 5 Mo au plus ${pasteHint()}`,
    onclick: () => { const why = no(); if (why) toast(why); else input.click(); } },
    clipIcon(), compact ? null : h('span', { text: 'Joindre une image' }));
  const strip = h('div', { class: 'ip-strip', role: 'group', 'aria-label': 'Images jointes', hidden: true });
  const say = h('span', { class: 'sr-only', 'aria-live': 'polite' });
  const el = h('div', { class: `ip${compact ? ' ip-compact' : ''}` }, strip, compact ? null : h('div', { class: 'ip-bar' }, btn), say, input);
  const ok = () => list.filter((x) => x.state === 'ok');
  const items = () => ok().map((x) => ({ id: x.id, url: x.url, name: x.name }));
  // en échec: un clic réessaie si cela peut marcher (hub injoignable, panne); un refus définitif (type, taille) le redit seulement
  function thumb(it) {
    const err = it.state === 'err'; const final = err && it.permanent;
    const label = final ? `${it.name} refusée : ${it.error}` : err ? `Réessayer l'envoi de ${it.name}` : it.state === 'up' ? `Envoi de ${it.name} en cours` : `Voir en grand : ${it.name}`;
    return h('div', { class: `ip-th ${it.state}${final ? ' final' : ''}`, role: 'group', 'aria-label': it.name },
      h('button', { type: 'button', class: 'ip-view', 'data-key': `ip:${it.uid}`, 'aria-label': label, title: final ? `${it.error} Retire-la (×).` : err ? `${it.error} Clique pour réessayer.` : label, 'aria-busy': it.state === 'up' ? 'true' : null,
        onclick: () => { if (final) toast(`${it.error} Retire-la (×).`); else if (err) upload(it); else { const all = list.filter((x) => x.state !== 'err'); openLightbox(all.map((x) => ({ url: x.preview, name: x.name })), all.indexOf(it)); } } },
        h('img', { src: it.preview, alt: '' }), it.state === 'up' ? h('span', { class: 'ip-spin', 'aria-hidden': 'true' }) : null, it.state === 'err' ? h('span', { class: 'ip-bang', 'aria-hidden': 'true', text: '!' }) : null),
      h('button', { type: 'button', class: 'ip-x', 'data-key': `ip:${it.uid}:x`, 'aria-label': `Retirer l'image ${it.name}`, title: 'Retirer', onclick: () => remove(it) }, h('span', { 'aria-hidden': 'true', text: '×' })));
  }
  function render() {
    fill(strip, list.map(thumb)); strip.hidden = !list.length;
    const full = list.length >= max; btn.disabled = full;
    btn.title = full ? `${max} images au plus par message` : `Joindre une image : PNG, JPEG, GIF ou WEBP, 5 Mo au plus ${pasteHint()}`;
    el.classList.toggle('has', !!list.length);
  }
  const sub = () => { render(); if (onChange) onChange(items()); };
  store.subs.add(sub);
  if (store.subs.size > 8) store.subs.delete(store.subs.values().next().value);   // vieux panneaux redessinés: les plus anciens partent
  // un envoi qui attend les images (settled) revérifie à chaque changement: une image retirée n'est plus attendue
  const waits = (store.waits ||= new Set());
  const changed = () => { for (const s of [...store.subs]) s(); for (const w of [...waits]) w(); };
  // retirée pendant qu'elle part: l'envoi est abandonné, et elle ne se signale plus (ni « prête », ni erreur)
  function upload(it) {
    const ac = new AbortController(); it.ac = ac;
    it.state = 'up'; it.error = ''; it.permanent = false; changed();
    const gone = () => ac.signal.aborted || !list.includes(it);
    it.p = uploadImage(it.file, { signal: ac.signal }).then((r) => { if (gone()) return; Object.assign(it, { state: 'ok', id: r.id, url: r.url, name: r.name || it.name }); say.textContent = `Image prête : ${it.name}`; },
      (e) => { if (gone()) return; Object.assign(it, { state: 'err', error: e.message, permanent: !!e.permanent }); toast(e.message); })
      .then(() => { if (it.ac === ac) it.ac = null; if (list.includes(it)) changed(); });
    return it.p;
  }
  const discard = (x) => { if (x.ac) { x.ac.abort(); x.ac = null; } URL.revokeObjectURL(x.preview); };
  function add(files) {
    const arr = [...(files || [])]; if (!arr.length) return;
    const refused = no(); if (refused) { toast(refused); return; }     // ce champ n'en prend pas maintenant: rien ne part, rien n'est gardé
    const bad = []; let room = max - list.length;
    for (const f of arr) {
      const why = imageProblem(f); if (why) { bad.push(why); continue; }
      if (room <= 0) { bad.push(`${max} images au plus par message.`); break; }
      room--; const it = { uid: ++pickUid, file: f, name: f.name || 'capture.png', size: f.size, preview: URL.createObjectURL(f), state: 'up', id: null, url: null, error: '' };
      list.push(it); upload(it);
    }
    if (bad.length) toast(bad.length > 1 ? `${bad[0]} (et ${bad.length - 1} autre${bad.length > 2 ? 's' : ''})` : bad[0]);
    changed();
  }
  function remove(it) {
    const k = list.indexOf(it); if (k < 0) return;
    const had = el.contains(document.activeElement);
    list.splice(k, 1); discard(it); say.textContent = `Image retirée : ${it.name}`; changed();
    // le focus reste là où tu travailles: la vignette suivante, sinon le champ, sinon le bouton « Joindre »
    if (had) { const nx = list[Math.min(k, list.length - 1)]; const t = nx ? strip.querySelector(`[data-key="ip:${nx.uid}:x"]`) : bound && bound.isConnected ? bound : btn; if (t) t.focus({ preventScroll: true }); }
  }
  /** Retire toutes les images, ou seulement celles de ces ids (celles qui viennent de partir: une image jointe pendant l'envoi reste). */
  function clear(ids) {
    const gone = Array.isArray(ids) ? list.filter((x) => x.id && ids.includes(x.id)) : list.slice();
    for (const x of gone) { list.splice(list.indexOf(x), 1); discard(x); }
    changed();
  }
  const busy = () => list.some((x) => x.state === 'up');
  /** Attend que plus aucune image de la liste ne soit en route (aucun rejet). Revérifié à chaque changement: une image retirée
   *  pendant l'attente n'est plus attendue, l'envoi part aussitôt sans elle. */
  function settled() {
    if (!busy()) return Promise.resolve();
    return new Promise((resolve) => { const w = () => { if (busy()) return; waits.delete(w); resolve(); }; waits.add(w); });
  }
  // un fichier lâché ici n'est jamais ouvert par le navigateur (la page partirait): pris, ou refusé en le disant (add)
  const drop = (on) => (e) => { if (!hasFiles(e)) return; e.preventDefault(); const lit = !no();
    if (on === 'over') { e.dataTransfer.dropEffect = 'copy'; if (lit) { el.classList.add('ip-over'); if (bound) bound.classList.add('ip-over'); } return; }
    el.classList.remove('ip-over'); if (bound) bound.classList.remove('ip-over'); if (on === 'drop') add([...e.dataTransfer.files]); };
  for (const [ev, on] of [['dragover', 'over'], ['dragleave', 'leave'], ['drop', 'drop']]) el.addEventListener(ev, drop(on));
  function paste(e) {
    const dt = e.clipboardData; if (!dt) return;
    let files = [...(dt.files || [])];
    if (!files.length && dt.items) files = [...dt.items].filter((x) => x.kind === 'file').map((x) => x.getAsFile()).filter(Boolean);
    const imgs = files.filter((f) => imgType(f) || /^image\//.test(f.type));
    if (!imgs.length) return;                                  // du texte: collé normalement
    const text = (dt.getData('text/plain') || '').trim();
    if (text && !justRef(text)) return;                          // texte avec son aperçu en image (Word, Excel…): le texte gagne
    e.preventDefault(); add(imgs);
  }
  const pk = { el, btn, strip, add, paste, ids: () => ok().map((x) => x.id), items, clear, busy, settled,
    failed: () => list.filter((x) => x.state === 'err').length,
    /** Celles des images en échec que réessayer ne fera pas passer (type, taille): à retirer. */
    refused: () => list.filter((x) => x.state === 'err' && x.permanent).length,
    /** Coller (images seulement: un texte se colle normalement) et déposer des images sur ce champ. */
    bind(ta) {
      if (!ta) return pk; bound = ta;
      ta.addEventListener('paste', paste);
      for (const [ev, on] of [['dragover', 'over'], ['dragleave', 'leave'], ['drop', 'drop']]) ta.addEventListener(ev, drop(on));
      if (!/\+V pour coller/.test(ta.placeholder || '')) ta.placeholder = `${ta.placeholder ? `${ta.placeholder} ` : ''}${pasteHint()}`;
      return pk;
    } };
  render();
  return pk;
}

// ---------- briques des tiroirs: le même en-tête, les mêmes sections et cartes partout ----------
const PILL = { waiting_gate: 'wait', waiting_human: 'wait', waiting: 'wait', ready: 'wait', stuck: 'bad', failed: 'bad', lost: 'bad', error: 'bad', running: 'info', starting: 'info', done: 'ok', ok: 'ok', approved: 'ok', synced: 'ok' };
/** Pastille d'état: un point et un mot; la couleur ne fait que répéter le mot (ambre = t'attend, rouge = échec, vert = fini). */
export const pill = (st, text) => h('span', { class: `bdg st-pill ${PILL[st] || ''}${['running', 'starting'].includes(st) ? ' live' : ''}`.trim(), 'data-st': st }, h('span', { class: 'sd', 'aria-hidden': 'true' }), text || STATE_FR[st] || st);
/** Section d'un tiroir: icône, titre, compte facultatif, actions à droite, puis son contenu. */
export function section({ icon = null, title, count = null, actions = null, id = null, cls = '' }, ...body) {
  const hid = id ? `${id}-h` : `sec-${++uid}`;
  return h('section', { class: `dw-sec${cls ? ` ${cls}` : ''}`, id, 'aria-labelledby': hid },
    h('header', { class: 'dw-sec-h' }, icon, h('h3', { id: hid, text: title }), count !== null && count !== undefined ? h('span', { class: 'dw-n', text: String(count) }) : null,
      actions ? h('span', { class: 'dw-sec-a' }, actions) : null),
    body);
}
/** Ligne sous la barre de titre d'un tiroir: la tâche (pastille de sa couleur), le projet, l'état, et ce qu'on ajoute. */
export const subhead = (...kids) => h('div', { class: 'dw-sub' }, kids);
/** Propriétés clé → valeur (rows = [[libellé, valeur], …]; une valeur vide est sautée). */
export const propList = (rows) => h('dl', { class: 'dw-props' }, rows.filter((r) => r && r[1] !== null && r[1] !== undefined && r[1] !== '').map(([k, v]) => h('div', { class: 'dw-prop' }, h('dt', { text: k }), h('dd', {}, v))));
/** État vide: ce qui se passe (en gras), puis quoi faire. */
export const emptyState = (text, hint) => h('div', { class: 'dw-empty' }, h('b', { text }), hint ? h('div', { class: 'muted', text: hint }) : null);
/** Un bouton qui ne sert à rien maintenant le dit: grisé, la raison en info-bulle (et lue par un lecteur d'écran); un clic l'explique.
 *  why vide: le bouton redevient normal. Reste atteignable au clavier (aria-disabled, pas disabled). */
export function offWhy(btn, why) {
  if (!btn.__off) { btn.__off = true; btn.addEventListener('click', (e) => { if (btn.getAttribute('aria-disabled') === 'true') { e.preventDefault(); e.stopImmediatePropagation(); toast(btn.dataset.why); } }, true); }
  if (why) { btn.setAttribute('aria-disabled', 'true'); btn.dataset.why = why; btn.title = why; btn.classList.add('is-off'); }
  else if (btn.getAttribute('aria-disabled') === 'true') { btn.removeAttribute('aria-disabled'); delete btn.dataset.why; btn.removeAttribute('title'); btn.classList.remove('is-off'); }
  return btn;
}
