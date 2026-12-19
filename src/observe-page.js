// Agent observateur de SyS Hub, ajouté par le hub aux pages HTML de l'application de test (relecture humaine).
// Il note les erreurs de la page, les requêtes en échec et les actions de la personne qui teste (jamais ce qu'elle tape:
// seulement le nom et le type d'un champ), et les envoie au hub par petits lots. Son panneau (en bas à droite) sert à
// signaler un problème et, avec l'accord de la personne, à prendre une image de l'onglet à chaque nouvelle erreur.
// Règle d'or: ne JAMAIS casser la page. Tout est protégé (try/catch), les fonctions d'origine sont toujours appelées.
(function () {
  'use strict';
  try { if (window.__syshubObserver) return; Object.defineProperty(window, '__syshubObserver', { value: true }); } catch (e) { return; }
  var EP = '/__syshub/';
  var TOP = (function () { try { return window.top === window; } catch (e) { return false; } })();
  var origFetch = typeof window.fetch === 'function' ? window.fetch : null;
  var q = []; var timer = 0; var due = 0; var seq = 0; var problems = 0; var host = null; var ui = {};
  var now = function () { return Date.now(); };
  var short = function (s, n) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n); };
  var ours = function (u) { return String(u || '').indexOf(EP) >= 0; };
  /** Adresse lisible: « /contact?x=1 » pour la page elle-même, « https://hôte/chemin » pour un autre site (sans sa requête). */
  function rel(u) {
    try { var x = new URL(String(u), location.href); return x.origin === location.origin ? x.pathname + x.search : x.origin + x.pathname; } catch (e) { return ''; }
  }
  /** Le hash quand c'est une route (#/contact, #!/panier, sans ses paramètres) ou une ancre simple (#tarifs); jamais
   *  des paramètres (#access_token=…): un jeton ne quitte pas la page. */
  function hashOf(h) {
    try { h = String(h || ''); var r = /^#!?\/[^?&=\s]{0,200}/.exec(h); return r ? r[0] : /^#[A-Za-z][\w-]{0,60}$/.test(h) ? h : ''; } catch (e) { return ''; }
  }
  /** La page où l'on est: chemin, requête et route du hash (applications qui naviguent par le hash). */
  function here() { return rel(location.href) + hashOf(location.hash); }
  // la limite du hub compte des octets (UTF-8): « é » en vaut 2, un idéogramme 3
  var enc = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  function bytes(s) { try { return enc ? enc.encode(s).length : s.length * 3; } catch (e) { return s.length * 3; } }
  function isOurs(e) { try { return !!host && typeof e.composedPath === 'function' && e.composedPath().indexOf(host) >= 0; } catch (x) { return false; } }

  // ───────────── envoi par lots ─────────────
  function push(ev, urgent) {
    try {
      ev.t = now(); if (!ev.url) ev.url = here(); ev.cid = 'c' + now().toString(36) + (++seq).toString(36);
      q.push(ev); if (q.length > 300) q.splice(0, q.length - 300);
      schedule(urgent ? 250 : 1500);
    } catch (x) { /* jamais d'erreur vers la page */ }
  }
  // envoi au plus tard dans ms (une page qui écrit sans arrêt dans la console ne repousse jamais l'envoi)
  function schedule(ms) { var at = now() + ms; if (timer && due <= at) return; clearTimeout(timer); due = at; timer = setTimeout(flush, ms); }
  // un lot sous la limite du hub (64 Ko, en octets): les événements suivants partent au lot d'après
  function take() {
    var out = []; var size = 16;
    while (q.length && out.length < 100) { var n = bytes(JSON.stringify(q[0])) + 1; if (out.length && size + n > 56000) break; out.push(q.shift()); size += n; }
    return out;
  }
  function flush() {
    clearTimeout(timer); timer = 0; due = 0;
    if (!q.length || !origFetch) return Promise.resolve();
    var body = JSON.stringify({ events: take() });
    return origFetch.call(window, EP + 'events', { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: body, keepalive: bytes(body) < 60000, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j) ack(j); if (q.length) schedule(300); })
      .catch(function () { /* hub injoignable: tant pis pour ce lot */ });
  }
  // la page se ferme ou passe en arrière-plan: le reste part tout de suite (sendBeacon survit au départ de la page)
  function beacon() {
    try { if (!q.length) return; clearTimeout(timer); timer = 0; due = 0; var b = JSON.stringify({ events: take() }); if (navigator.sendBeacon) navigator.sendBeacon(EP + 'events', new Blob([b], { type: 'text/plain;charset=UTF-8' })); } catch (x) { /* rien */ }
  }
  function ack(j) {
    if (typeof j.problems === 'number') { problems = j.problems; render(); }
    var ids = j.ids || {};
    for (var k in ids) if (Object.prototype.hasOwnProperty.call(ids, k) && ids[k] && ids[k].shot) shoot(String(ids[k].id));
  }

  // ───────────── ce qui se passe dans la page ─────────────
  function stackOf(err) { try { return err && err.stack ? String(err.stack).split('\n').slice(0, 12).join('\n').slice(0, 2000) : ''; } catch (x) { return ''; } }
  // aperçu borné d'un objet (2 niveaux, 6 clés ou éléments, textes courts): un gros état d'application passé à
  // console.error n'est jamais parcouru en entier (JSON.stringify le lirait tout et gèlerait la page)
  function brief(v, d) {
    if (typeof v === 'string') return JSON.stringify(v.length > 60 ? v.slice(0, 60) + '…' : v);
    if (v === null || typeof v !== 'object') return typeof v === 'function' ? 'ƒ' : String(v);
    if (d > 1) return Array.isArray(v) ? '[…]' : '{…}';
    var out = [];
    if (Array.isArray(v)) { for (var i = 0; i < Math.min(v.length, 6); i++) out.push(brief(v[i], d + 1)); return '[' + out.join(',') + (v.length > 6 ? ',…' : '') + ']'; }
    var ks = []; for (var k in v) { if (Object.prototype.hasOwnProperty.call(v, k)) ks.push(k); if (ks.length > 6) break; }
    for (var j = 0; j < Math.min(ks.length, 6); j++) { var x; try { x = brief(v[ks[j]], d + 1); } catch (e) { x = '?'; } out.push(JSON.stringify(ks[j]) + ':' + x); }
    return '{' + out.join(',') + (ks.length > 6 ? ',…' : '') + '}';
  }
  function fmt(a) {
    try {
      if (a instanceof Error) return (a.name ? a.name + ': ' : '') + a.message;
      if (typeof a === 'string') return a;
      if (a && typeof a === 'object') return brief(a, 0).slice(0, 200);
      return String(a);
    } catch (x) { return '[objet]'; }
  }
  window.addEventListener('error', function (e) {
    try {
      if (e && e.target && e.target !== window && e.target.nodeType === 1) return;   // image, style…: le hub voit déjà la requête
      var err = e.error;
      push({ kind: 'error', message: short(e.message || (err && err.message) || 'Erreur', 300), source: rel(e.filename || ''), line: e.lineno || 0, col: e.colno || 0, stack: stackOf(err) }, true);
    } catch (x) { /* rien */ }
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    try {
      var r = e.reason; var m = r && r.message ? (r.name ? r.name + ': ' : '') + r.message : fmt(r);
      push({ kind: 'error', rejection: true, message: short(m || 'Promesse rejetée', 300), stack: stackOf(r) }, true);
    } catch (x) { /* rien */ }
  });
  var logging = false;
  ['error', 'warn'].forEach(function (lv) {
    var o = console[lv]; if (typeof o !== 'function') return;
    console[lv] = function () {
      if (!logging) { logging = true; try { push({ kind: 'console', level: lv, message: short(Array.prototype.map.call(arguments, fmt).join(' '), 300) }, lv === 'error'); } catch (x) { /* rien */ } logging = false; }
      return o.apply(this, arguments);
    };
  });
  // requêtes de la page: celles qui échouent (statut >= 400 ou pas de réponse)
  if (origFetch) {
    window.fetch = function (input, init) {
      var url = ''; var method = 'GET'; var t0 = now();
      try { url = typeof input === 'string' ? input : (input && input.url) || String(input); method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase(); } catch (x) { /* rien */ }
      var p = origFetch.apply(this === undefined || this === null ? window : this, arguments);
      if (ours(url)) return p;
      return p.then(function (res) {
        try { if (res && !res.ok && res.type !== 'opaque' && res.type !== 'opaqueredirect') push({ kind: 'request', method: method, path: rel(url), status: res.status, ms: now() - t0, via: 'fetch' }, true); } catch (x) { /* rien */ }
        return res;
      }, function (err) {
        try { if (!(err && err.name === 'AbortError')) push({ kind: 'request', method: method, path: rel(url), status: 0, ms: now() - t0, error: short(err && err.message, 120), via: 'fetch' }, true); } catch (x) { /* rien */ }
        throw err;
      });
    };
  }
  try {
    var XP = XMLHttpRequest.prototype; var xo = XP.open; var xs = XP.send; var xinfo = new WeakMap();
    XP.open = function (m, u) { try { xinfo.set(this, { m: String(m || 'GET').toUpperCase(), u: String(u || '') }); } catch (x) { /* rien */ } return xo.apply(this, arguments); };
    XP.send = function () {
      try {
        var me = this; var i = xinfo.get(me);
        if (i && !ours(i.u)) { var t0 = now(); me.addEventListener('loadend', function () { try { if (me.status === 0 || me.status >= 400) push({ kind: 'request', method: i.m, path: rel(i.u), status: me.status, ms: now() - t0, via: 'xhr' }, true); } catch (x) { /* rien */ } }); }
      } catch (x) { /* rien */ }
      return xs.apply(this, arguments);
    };
  } catch (x) { /* pas de XHR */ }

  // actions de la personne: balise, id, libellé court, petit chemin CSS; pour un champ, son nom et son type, JAMAIS sa valeur
  function cssPath(el) {
    var parts = [];
    for (var i = 0; el && el.nodeType === 1 && i < 4; i++, el = el.parentElement) {
      var p = el.tagName.toLowerCase();
      if (el.id) { parts.unshift(p + '#' + el.id); break; }
      var c = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
      if (c.length) p += '.' + c.join('.');
      parts.unshift(p);
    }
    return parts.join(' > ').slice(0, 200);
  }
  function labelOf(el) {
    var t = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '';
    if (!t) {
      if (el.tagName === 'INPUT') { var ty = String(el.type || '').toLowerCase(); if (ty === 'submit' || ty === 'button' || ty === 'reset') t = el.value; }
      else if (el.tagName !== 'TEXTAREA' && el.tagName !== 'SELECT') t = el.innerText || el.textContent || '';
    }
    return short(t, 60);
  }
  function fieldName(el) {
    var l = ''; try { l = el.labels && el.labels[0] ? el.labels[0].innerText : ''; } catch (x) { /* rien */ }
    return short(el.getAttribute('name') || l || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.id || '', 60);
  }
  document.addEventListener('click', function (e) {
    try {
      if (isOurs(e)) return;
      var t = e.target && e.target.nodeType === 1 ? e.target : null; if (!t) return;
      var el = t.closest('a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=menuitem],[role=tab],[onclick]') || t;
      var interactive = el !== t || /^(A|BUTTON|INPUT|SELECT|TEXTAREA|LABEL|SUMMARY)$/.test(el.tagName);
      push({ kind: 'action', type: 'click', tag: el.tagName.toLowerCase(), id: el.id || '', text: interactive ? labelOf(el) : '', sel: cssPath(el), itype: el.tagName === 'INPUT' ? String(el.type || '') : '' });
    } catch (x) { /* rien */ }
  }, true);
  var lastField = null; var lastFieldAt = 0;
  function onField(e) {
    try {
      if (isOurs(e)) return;
      var el = e.target; if (!el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      var ty = String(el.type || el.tagName).toLowerCase();
      if (/^(submit|button|reset|image)$/.test(ty)) return;
      if (el === lastField && now() - lastFieldAt < 5000) { lastFieldAt = now(); return; }   // une ligne par champ, pas une par lettre
      lastField = el; lastFieldAt = now();
      push({ kind: 'action', type: 'input', tag: el.tagName.toLowerCase(), name: fieldName(el), itype: ty, id: el.id || '', sel: cssPath(el) });
    } catch (x) { /* rien */ }
  }
  document.addEventListener('input', onField, true); document.addEventListener('change', onField, true);
  document.addEventListener('submit', function (e) {
    try {
      if (isOurs(e)) return;
      var f = e.target; if (!f || f.tagName !== 'FORM') return;
      push({ kind: 'action', type: 'submit', tag: 'form', name: short(f.getAttribute('name') || f.getAttribute('aria-label') || f.id || '', 60), id: f.id || '', sel: cssPath(f), to: rel(f.getAttribute('action') || location.href) });
    } catch (x) { /* rien */ }
  }, true);
  document.addEventListener('keydown', function (e) {
    try { if (!isOurs(e) && (e.key === 'Enter' || e.key === 'Escape') && !e.repeat) push({ kind: 'action', type: 'key', text: e.key === 'Enter' ? 'Entrée' : 'Échap', tag: e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '' }); } catch (x) { /* rien */ }
  }, true);
  var lastNav = here();
  function nav() { try { var p = here(); if (p !== lastNav) { lastNav = p; push({ kind: 'action', type: 'nav', to: p }); } } catch (x) { /* rien */ } }
  ['pushState', 'replaceState'].forEach(function (k) {
    var o = history[k]; if (typeof o !== 'function') return;
    history[k] = function () { var r = o.apply(this, arguments); nav(); return r; };
  });
  window.addEventListener('popstate', nav); window.addEventListener('hashchange', nav);
  window.addEventListener('pagehide', beacon);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') beacon(); });
  push({ kind: 'action', type: 'load', to: here() });
  schedule(400);

  // ───────────── captures de l'onglet (avec l'accord de la personne) ─────────────
  var cap = { stream: null, track: null, video: null, busy: false, last: 0 };
  var shotQ = Promise.resolve();
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function capOn() { return !!(cap.track && cap.track.readyState === 'live'); }
  // le navigateur coupe le partage à chaque changement de page (site à plusieurs pages): cet onglet s'en souvient
  // (sessionStorage) pour le DIRE et proposer de reprendre; jamais de capture sans un nouveau clic de la personne
  var CAPKEY = 'syshub-observer-captures';
  function remember(on) { try { if (on) sessionStorage.setItem(CAPKEY, '1'); else sessionStorage.removeItem(CAPKEY); } catch (x) { /* stockage refusé */ } }
  function paused() { try { return !capOn() && sessionStorage.getItem(CAPKEY) === '1'; } catch (x) { return false; } }
  function startCaptures() {
    var md = navigator.mediaDevices;
    if (!md || typeof md.getDisplayMedia !== 'function') { remember(false); say('Ce navigateur ne permet pas les captures : les preuves restent en texte.'); render(); return; }
    md.getDisplayMedia({ video: { displaySurface: 'browser', frameRate: { max: 5 } }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude' })
      .then(function (s) {
        var tr = s.getVideoTracks()[0]; var surf = tr && tr.getSettings ? tr.getSettings().displaySurface : 'browser';
        // jamais l'écran entier ni une autre fenêtre: seulement un onglet
        if (!tr || (surf && surf !== 'browser')) { s.getTracks().forEach(function (t) { t.stop(); }); remember(false); say('Partage seulement cet onglet (pas l\'écran ni une fenêtre) : captures non activées.'); render(); return; }
        cap.stream = s; cap.track = tr; tr.addEventListener('ended', stopCaptures); remember(true);
        say('Captures activées : une image de cet onglet à chaque nouvelle erreur et à chaque signalement.'); render();
      }, function () { remember(false); say('Captures non activées : les preuves restent en texte.'); render(); });
  }
  // arrêt voulu (bouton du panneau, ou « Arrêter le partage » du navigateur): plus de « pause » aux pages suivantes
  function stopCaptures() {
    try { if (cap.stream) cap.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (x) { /* rien */ }
    if (cap.video) { try { cap.video.srcObject = null; } catch (x) { /* rien */ } }
    cap.stream = null; cap.track = null; cap.video = null; remember(false); render();
  }
  /** Une image JPEG de l'onglet, le panneau masqué le temps de la prendre. */
  async function grab() {
    if (!capOn() || cap.busy) return null;
    cap.busy = true; var vis = host ? host.style.visibility : '';
    try {
      if (host) host.style.visibility = 'hidden';
      await new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); }); await sleep(180);
      var src = null; var w = 0; var h = 0;
      if (typeof window.ImageCapture === 'function') { try { src = await new window.ImageCapture(cap.track).grabFrame(); w = src.width; h = src.height; } catch (x) { src = null; } }
      if (!src) {
        if (!cap.video) { cap.video = document.createElement('video'); cap.video.muted = true; cap.video.playsInline = true; cap.video.srcObject = cap.stream; await cap.video.play().catch(function () {}); await sleep(150); }
        src = cap.video; w = src.videoWidth; h = src.videoHeight;
      }
      if (!w || !h) return null;
      var k = Math.min(1, 1600 / w); var c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
      c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
      if (src.close) { try { src.close(); } catch (x) { /* rien */ } }
      return await new Promise(function (r) { c.toBlob(r, 'image/jpeg', 0.82); });
    } catch (x) { return null; } finally { if (host) host.style.visibility = vis; cap.busy = false; }
  }
  function sendShot(id, blob) {
    return origFetch.call(window, EP + 'shot?obs=' + encodeURIComponent(id), { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: blob, credentials: 'same-origin' }).catch(function () {});
  }
  function shoot(id) {
    if (!capOn() || !origFetch) return;
    shotQ = shotQ.then(async function () {
      if (!capOn()) return; var wait = 1500 - (now() - cap.last); if (wait > 0) await sleep(wait);
      var b = await grab(); cap.last = now(); if (b) await sendShot(id, b);
    }).catch(function () {});
  }
  async function sendReport(text) {
    await flush();                                   // tes actions d'abord: elles reconstituent les étapes
    var blob = capOn() ? await grab() : null;
    var r = await origFetch.call(window, EP + 'report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text, url: here() }), credentials: 'same-origin' });
    if (!r.ok) throw new Error(String(r.status));
    var j = await r.json(); if (blob && j && j.id) await sendShot(j.id, blob);
    return !!blob;
  }

  // ───────────── le petit panneau (Shadow DOM: aucun style de la page ne s'y applique, et inversement) ─────────────
  var CSS = [
    ':host{all:initial;position:fixed;right:14px;bottom:14px;z-index:2147483647;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;color:#f4f4f5}',
    '*{box-sizing:border-box}[hidden]{display:none!important}',
    '.pill{display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 12px 0 10px;border-radius:16px;border:1px solid rgba(255,255,255,.18);background:rgba(24,24,27,.9);color:#f4f4f5;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.28);opacity:.86}',
    '.pill:hover,.pill[aria-expanded=true]{opacity:1}',
    '.dot{width:8px;height:8px;border-radius:50%;background:#10b981;box-shadow:0 0 0 3px rgba(16,185,129,.28)}.pill.has .dot{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.3)}',
    '.pill.has .lb b{color:#fbbf24;font-weight:700}',
    '.card{position:absolute;right:0;bottom:42px;width:min(370px,calc(100vw - 28px));padding:14px;border-radius:12px;background:#18181b;border:1px solid rgba(255,255,255,.14);box-shadow:0 14px 36px rgba(0,0,0,.38);display:flex;flex-direction:column;gap:10px}',
    '.hd{display:flex;align-items:center;gap:8px}.hd b{flex:1;font-size:13.5px}',
    'p{margin:0;color:#c4c4cc;font-size:12.5px}',
    '.row{display:flex;gap:8px;flex-wrap:wrap}.f{display:flex;flex-direction:column;gap:8px}',
    'button.b{min-height:32px;padding:0 12px;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:transparent;color:#f4f4f5;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer}',
    'button.b:hover{background:rgba(255,255,255,.08)}',
    'button.b.primary{background:#f4f4f5;color:#18181b;border-color:#f4f4f5}button.b.primary:hover{background:#fff}',
    'button.b.on{border-color:#10b981;color:#6ee7b7}',
    'button.x{width:28px;height:28px;border-radius:7px;border:0;background:transparent;color:#a1a1aa;font:inherit;font-size:18px;line-height:1;cursor:pointer}button.x:hover{background:rgba(255,255,255,.08);color:#fff}',
    'button:focus-visible,textarea:focus-visible{outline:2px solid #a78bfa;outline-offset:2px}',
    'label{font-weight:600;font-size:12.5px}',
    'textarea{width:100%;min-height:86px;resize:vertical;border-radius:8px;border:1px solid rgba(255,255,255,.24);background:#0f0f11;color:#f4f4f5;font:inherit;padding:8px}',
    '.msg{font-size:12px;color:#a7f3d0;min-height:1.2em}.msg:empty{display:none}',
    '@media (prefers-reduced-motion:no-preference){.card{animation:up .14s ease-out}@keyframes up{from{opacity:0;transform:translateY(6px)}}}',
  ].join('\n');
  function el(tag, props, kids) {
    var e = document.createElement(tag);
    for (var k in props) { if (k === 'text') e.textContent = props[k]; else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), props[k]); else e.setAttribute(k, props[k]); }
    (kids || []).forEach(function (c) { if (c) e.appendChild(c); });
    return e;
  }
  function say(t) { if (ui.msg) ui.msg.textContent = t; if (ui.card && ui.card.hidden) open(true); }
  function open(on) {
    if (!ui.card) return;
    ui.card.hidden = !on; ui.pill.setAttribute('aria-expanded', on ? 'true' : 'false');
  }
  function render() {
    if (!ui.pill) return;
    // « Observateur · 3 problèmes »: le texte visible est aussi le nom du bouton (lecteurs d'écran, commande vocale)
    ui.label.textContent = 'Observateur';
    if (problems) { ui.label.appendChild(document.createTextNode(' · ')); ui.label.appendChild(el('b', { text: problems + (problems > 1 ? ' problèmes' : ' problème') })); }
    ui.pill.className = 'pill' + (problems ? ' has' : '');
    ui.seen.textContent = problems ? problems + (problems > 1 ? ' problèmes vus sur cette relecture.' : ' problème vu sur cette relecture.') : 'Aucun problème vu pour l\'instant.';
    var on = capOn(); var pz = paused();
    // changement de page: les captures que tu avais activées sont coupées par le navigateur, la pastille le dit
    if (pz) ui.label.appendChild(document.createTextNode(' · captures en pause'));
    ui.capBtn.textContent = on ? 'Arrêter les captures' : pz ? 'Reprendre les captures' : 'Activer les captures';
    ui.capBtn.className = 'b' + (on ? ' on' : ''); ui.capBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function mount() {
    if (!TOP) return;                                    // dans un cadre (iframe): on observe, sans panneau
    if (!document.body) { document.addEventListener('DOMContentLoaded', mount, { once: true }); return; }
    try {
      host = document.createElement('syshub-observer');
      var root = host.attachShadow({ mode: 'open' });
      try { var sheet = new CSSStyleSheet(); sheet.replaceSync(CSS); root.adoptedStyleSheets = [sheet]; } catch (x) { root.appendChild(el('style', { text: CSS })); }
      ui.label = el('span', { class: 'lb', text: 'Observateur' });
      ui.pill = el('button', { class: 'pill', type: 'button', title: 'Agent observateur de SyS Hub : signaler un problème, activer les captures', 'aria-expanded': 'false', 'aria-controls': 'syshub-card', onclick: function () { open(ui.card.hidden); if (!ui.card.hidden) ui.report.focus(); } },
        [el('span', { class: 'dot', 'aria-hidden': 'true' }), ui.label]);
      ui.msg = el('p', { class: 'msg', role: 'status', 'aria-live': 'polite' });
      ui.seen = el('p', {});
      ui.text = el('textarea', { id: 'syshub-r', maxlength: '4000', rows: '4', placeholder: 'Ex. : le menu ne se ferme pas après un clic sur iPhone.' });
      ui.form = el('div', { class: 'f', hidden: '' }, [
        el('label', { for: 'syshub-r', text: 'Qu\'est-ce qui ne va pas ?' }), ui.text,
        el('div', { class: 'row' }, [
          ui.send = el('button', { class: 'b primary', type: 'button', text: 'Envoyer', onclick: function () {
            var t = ui.text.value.trim(); if (!t) { ui.text.focus(); say('Écris d\'abord ce qui ne va pas.'); return; }
            ui.send.disabled = true; say('Envoi…');
            sendReport(t).then(function (shot) { ui.text.value = ''; ui.form.hidden = true; ui.report.hidden = false; ui.report.focus(); say(shot ? 'Merci, c\'est noté avec une capture de l\'onglet.' : 'Merci, c\'est noté dans la relecture.'); },
              function () { say('Envoi impossible : réessaie dans un instant.'); }).then(function () { ui.send.disabled = false; });
          } }),
          el('button', { class: 'b', type: 'button', text: 'Annuler', onclick: function () { ui.form.hidden = true; ui.report.hidden = false; ui.report.focus(); } }),
        ]),
      ]);
      ui.report = el('button', { class: 'b primary', type: 'button', text: 'Signaler un problème', onclick: function () { ui.form.hidden = false; ui.report.hidden = true; ui.text.focus(); } });
      ui.capBtn = el('button', { class: 'b', type: 'button', 'aria-pressed': 'false', onclick: function () { if (capOn()) { stopCaptures(); say('Captures arrêtées.'); } else startCaptures(); } });
      ui.card = el('div', { class: 'card', id: 'syshub-card', role: 'region', 'aria-label': 'Agent observateur SyS Hub', hidden: '' }, [
        el('div', { class: 'hd' }, [el('b', { text: 'Agent observateur' }), el('button', { class: 'x', type: 'button', 'aria-label': 'Replier le panneau', text: '×', onclick: function () { open(false); ui.pill.focus(); } })]),
        el('p', { text: 'Il note les erreurs de la page et tes clics pour la relecture, jamais ce que tu tapes.' }), ui.seen,
        el('div', { class: 'row' }, [ui.report, ui.capBtn]), ui.form, ui.msg,
      ]);
      root.appendChild(el('div', {}, [ui.card, ui.pill]));
      root.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !ui.card.hidden) { e.stopPropagation(); open(false); ui.pill.focus(); } });
      document.body.appendChild(host); render();
      if (paused()) ui.msg.textContent = 'Nouvelle page : le navigateur a coupé les captures. « Reprendre les captures » les relance (il te redemande ton accord).';
      // une page qui réécrit tout son contenu (document.body.innerHTML = …) ne fait pas disparaître le panneau
      setInterval(function () { try { if (!host.isConnected && document.body) document.body.appendChild(host); } catch (x) { /* rien */ } }, 2000);
    } catch (x) { host = null; }
  }
  mount();
})();
