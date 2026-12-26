#!/usr/bin/env node
// Navigateur de test d'un agent (conteneur sur la VM Docker partagée).
// - Chromium sans écran, piloté par l'agent via Playwright MCP (« docker exec … mcp-server-playwright --cdp-endpoint »).
// - Une page de visionnage (ce fichier, port VIEW_PORT) que le hub relaie jusqu'à ton navigateur : l'image de l'onglet
//   actif en direct (Page.startScreencast), et si tu « prends la main », tes clics et ta frappe renvoyés à Chromium.
// Le port de Chromium (CDP) n'écoute que 127.0.0.1 du conteneur. Chaque requête porte le jeton donné au démarrage (?t=),
// sans cookie: la page vit dans une iframe du hub, où un cookie serait « tiers » et bloqué.
// Aucune dépendance: node 22+ (WebSocket intégré) et chromium.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME_BIN || '/usr/bin/chromium';
const VIEW_PORT = Number(process.env.VIEW_PORT || 3000);
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const TOKEN = process.env.HUB_VIEW_TOKEN || '';
const W = Number(process.env.VIEW_WIDTH || 1280), H = Number(process.env.VIEW_HEIGHT || 800);
if (!/^[a-f0-9]{32,128}$/.test(TOKEN)) { console.error('HUB_VIEW_TOKEN manquant ou invalide'); process.exit(2); }
const log = (...a) => console.error(new Date().toISOString(), ...a);

// ---------- Chromium ----------
const profile = process.env.CHROME_PROFILE || mkdtempSync(join(tmpdir(), 'hub-chromium-'));
const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run',
  '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--hide-scrollbars', '--mute-audio',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, `--window-size=${W},${H}`, 'about:blank'],
{ stdio: ['ignore', 'ignore', 'pipe'] });
chrome.stderr.on('data', () => {});
chrome.on('exit', (c) => { log(`chromium arrêté (${c})`); process.exit(1); });
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { chrome.kill('SIGTERM'); process.exit(0); });

// ---------- CDP (une connexion au navigateur, sessions « à plat ») ----------
let ws; let seq = 0; const pending = new Map(); const handlers = new Map();
const send = (method, params = {}, sessionId) => new Promise((ok, ko) => {
  if (!ws || ws.readyState !== 1) return ko(new Error('cdp fermé'));
  const id = ++seq; pending.set(id, { ok, ko }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const on = (m, fn) => handlers.set(m, fn);
async function connect() {
  for (let i = 0; i < 300; i++) {                              // une minute: machine chargée, premier démarrage
    try { const v = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); if (v.webSocketDebuggerUrl) return openWs(v.webSocketDebuggerUrl); } catch { /* pas encore prêt */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  log('chromium ne répond pas'); process.exit(1);
}
function openWs(url) {
  return new Promise((ok) => {
    ws = new WebSocket(url);
    ws.onopen = () => ok();
    ws.onmessage = (e) => {
      const m = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString());
      if (m.id) { const p = pending.get(m.id); pending.delete(m.id); if (p) (m.error ? p.ko(new Error(m.error.message)) : p.ok(m.result)); return; }
      const f = handlers.get(m.method); if (f) Promise.resolve(f(m.params, m.sessionId)).catch((err) => log(m.method, err.message));
    };
    ws.onclose = () => { log('cdp fermé'); process.exit(1); };
  });
}

// ---------- onglets: on montre le dernier ouvert ou celui que l'agent vient d'utiliser ----------
const pages = new Map();                       // targetId → { url, title, at }
let cur = null;                                // { targetId, sessionId }
let last = null;                               // dernière image { d, w, h, meta }
const clients = new Set();
const broadcast = (ev, data) => { const s = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(s); };
const info = () => { const p = cur && pages.get(cur.targetId); return { url: p?.url ?? '', title: p?.title ?? '', tabs: pages.size }; };

// ---------- mode debug: ce qui se passe dans la page (erreurs, requêtes en échec, pages, clics), lu par le hub ----------
// Rien n'est relevé tant que le hub ne lit pas /log. Jamais ce qui est tapé: seulement le nom du champ.
let watching = false; let device = null; let held = false; let lastField = ''; let lastTs = 0;
const events = []; let evn = 0; const reqs = new Map();
const short = (s, n = 500) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
let quiet = false;                             // le hub cherche la page de connexion: ses essais ne sont pas des erreurs de l'application
const note = (k, x) => { if (quiet) return; events.push({ n: ++evn, at: Date.now(), k, url: info().url.slice(0, 500), ...x }); if (events.length > 1000) events.shift(); };
const watch = async (s) => { for (const d of ['Runtime', 'Network', 'Log']) await send(`${d}.enable`, {}, s).catch(() => {}); };
const mine = (s) => cur && s === cur.sessionId;
// mode debug: les sites d'un service simulé (connexion d'un compte Mollie, d'un agenda Cal.com) mènent à la page du simulateur
let sites = {};
const siteOf = (u) => { try { const x = new URL(u); return Object.hasOwn(sites, x.hostname) ? `${sites[x.hostname]}${x.pathname}${x.search}` : null; } catch { return null; } };
const divert = (s) => send('Fetch.enable', { patterns: Object.keys(sites).map((h) => ({ urlPattern: `*://${h}/*`, resourceType: 'Document' })) }, s).catch(() => {});
async function setSites(to) {
  sites = Object.fromEntries(Object.entries(to && typeof to === 'object' ? to : {}).slice(0, 20).filter(([h, u]) => /^[a-z0-9.-]{3,100}$/.test(h) && /^http:\/\/[\w.:/-]{3,200}$/.test(u)));
  if (cur && Object.keys(sites).length) await divert(cur.sessionId);
}
on('Fetch.requestPaused', (p, s) => {
  const to = siteOf(p.request.url); if (!to) return send('Fetch.continueRequest', { requestId: p.requestId }, s);
  return send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 302, responseHeaders: [{ name: 'location', value: to }, { name: 'cache-control', value: 'no-store' }] }, s);
});
// à l'attache, Chromium rejoue les anciens messages de la page: chacun n'est noté qu'une fois
const fresh = (ts) => { if (!(ts > lastTs)) return false; lastTs = ts; return true; };
const DEVICES = {
  iphone: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
  ipad: { width: 820, height: 1180, deviceScaleFactor: 1, mobile: true, ua: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
  desktop: { width: W, height: H, deviceScaleFactor: 1, mobile: false, ua: '' },
};
async function emulate(s) {
  const { ua, ...m } = DEVICES[device || 'desktop'];
  await send('Emulation.setDeviceMetricsOverride', m, s); if (!device) return;      // seulement la taille de la fenêtre
  await send('Emulation.setTouchEmulationEnabled', { enabled: m.mobile, maxTouchPoints: m.mobile ? 5 : 1 }, s);
  await send('Emulation.setUserAgentOverride', { userAgent: ua || agent }, s);
}
let agent = '';
async function setDevice(d) {
  if (!Object.hasOwn(DEVICES, d)) throw new Error('taille inconnue');
  agent ||= (await send('Browser.getVersion')).userAgent.replace('HeadlessChrome', 'Chrome');
  device = d; if (!cur) return; await emulate(cur.sessionId); await stopCast(); if (clients.size) await startCast(); await send('Page.reload', {}, cur.sessionId);
}
/** « Ordinateur » prend la taille de la zone où la page de visionnage s'affiche (mode debug). Rien n'est rechargé: comme une
 *  fenêtre que l'on agrandit. La taille reste connue pendant un passage en iPhone ou iPad. */
let sized = false;
async function setSize(w, h) {
  const d = DEVICES.desktop; const lim = (n, a, b) => Math.min(b, Math.max(a, Math.round(Number(n)) || 0));
  if (!(Number(w) > 0 && Number(h) > 0)) return; w = lim(w, 320, 2560); h = lim(h, 240, 2000);
  if (sized && d.width === w && d.height === h) return;
  sized = true; d.width = w; d.height = h; if (!cur || (device && device !== 'desktop')) return;
  await emulate(cur.sessionId); await stopCast(); if (clients.size) await startCast();
}
// l'élément sous la souris (ou celui où l'on tape): son genre et son nom affiché, jamais sa valeur
const NAME = `((e)=>{if(!e)return null;const c=e.closest('button,a,input,select,textarea,summary,label,[role=button],[role=tab],[role=option],[role=menuitem]');const t=c||e;const own=[...t.childNodes].filter((x)=>x.nodeType===3).map((x)=>x.data).join(' ');const g=t.tagName.toLowerCase();const f=/^(input|select|textarea)$/.test(g);const l=f&&t.labels&&t.labels[0]?t.labels[0].innerText:'';const b=g==='input'&&/^(submit|button|reset)$/.test(t.type)?t.value:'';return{tag:g,type:f?String(t.type||''):'',name:(t.getAttribute('aria-label')||l||b||(f?t.placeholder||t.name:c?t.innerText:own.trim())||t.title||(c?t.id:'')||'').replace(/\\s+/g,' ').trim().slice(0,80)}})`;
const elem = async (expr) => (await send('Runtime.evaluate', { expression: `${NAME}(${expr})`, returnByValue: true, timeout: 500 }, cur.sessionId).catch(() => null))?.result?.value ?? null;
on('Runtime.consoleAPICalled', (p, s) => {
  if (!mine(s) || !fresh(p.timestamp) || !['error', 'assert'].includes(p.type)) return;
  const f = p.stackTrace?.callFrames?.[0];
  note('console', { text: short(p.args.map((a) => a.value ?? a.description ?? a.type).join(' '), 1500), at_code: f?.url ? `${f.url}:${f.lineNumber + 1}`.slice(0, 300) : undefined });
});
on('Runtime.exceptionThrown', (p, s) => {
  if (!mine(s) || !fresh(p.timestamp)) return; const d = p.exceptionDetails;
  note('error', { text: short(d.exception?.description?.split('\n')[0] || d.text, 1000), stack: String(d.exception?.description || '').slice(0, 2500), at_code: d.url ? `${d.url}:${d.lineNumber + 1}`.slice(0, 300) : undefined });
});
const NOISE = /\/(favicon\.ico|apple-touch-icon[^/]*\.png)$|\.map$/;
on('Network.requestWillBeSent', (p, s) => { if (!mine(s)) return; reqs.set(p.requestId, { m: p.request.method, u: p.request.url, t: p.timestamp, type: p.type }); if (reqs.size > 500) reqs.delete(reqs.keys().next().value); });
on('Network.responseReceived', (p, s) => {
  const r = reqs.get(p.requestId); if (!mine(s) || !r) return; r.s = p.response.status;
  if (r.s >= 400 && !NOISE.test(new URL(r.u).pathname)) note('request', { method: r.m, path: r.u.slice(0, 500), status: r.s, type: p.type });
});
on('Network.loadingFinished', (p, s) => {
  const r = reqs.get(p.requestId); reqs.delete(p.requestId); if (!mine(s) || !r) return;
  const ms = Math.round((p.timestamp - r.t) * 1000); if (ms > 5000 && r.s < 400 && ['Document', 'XHR', 'Fetch'].includes(r.type)) note('slow', { method: r.m, path: r.u.slice(0, 500), status: r.s, ms });
});
on('Network.loadingFailed', (p, s) => { const r = reqs.get(p.requestId); reqs.delete(p.requestId); if (!mine(s) || !r || p.canceled || p.errorText === 'net::ERR_ABORTED' || r.s >= 400) return; note('request', { method: r.m, path: r.u.slice(0, 500), status: 0, text: short(p.blockedReason || p.errorText, 200) }); });
on('Page.frameNavigated', ({ frame: f }, s) => { if (watching && mine(s) && !f.parentId && /^https?:/.test(f.url)) { lastField = ''; note('nav', { to: f.url.slice(0, 500) }); } });
on('Page.navigatedWithinDocument', (p, s) => { if (watching && mine(s) && /^https?:/.test(p.url)) { lastField = ''; note('nav', { to: p.url.slice(0, 500) }); } });
const hold = (v) => { held = v; broadcast('hold', { on: held }); };

async function show(targetId) {
  if (cur?.targetId === targetId) return;
  const old = cur; cur = null;
  if (old) { send('Page.stopScreencast', {}, old.sessionId).catch(() => {}); send('Target.detachFromTarget', { sessionId: old.sessionId }).catch(() => {}); }
  try {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    cur = { targetId, sessionId }; last = null; if (dialog) { dialog = null; broadcast('dialog', dialog); }
    await send('Page.enable', {}, sessionId);
    if (watching) await watch(sessionId);
    if (Object.keys(sites).length) { await divert(sessionId); const to = siteOf(pages.get(targetId)?.url); if (to) await send('Page.navigate', { url: to }, sessionId); }      // onglet ouvert directement sur ce site
    if (device || sized) await emulate(sessionId);
    if (clients.size) await startCast();
    broadcast('page', info());
    await retitle(null, sessionId);            // page déjà chargée avant l'attache: aucun événement de chargement ne viendra
  } catch (e) { log('attache impossible', e.message); }
}
const startCast = () => {
  const { width, height, mobile } = DEVICES[device || 'desktop'];
  return cur && send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: mobile ? 1200 : width, maxHeight: mobile ? 1200 : height, everyNthFrame: 1 }, cur.sessionId).catch(() => {});
};
const stopCast = () => cur && send('Page.stopScreencast', {}, cur.sessionId).catch(() => {});
function pickLatest() {
  const list = [...pages.entries()].sort((a, b) => b[1].at - a[1].at);
  if (list.length) return show(list[0][0]);
  return send('Target.createTarget', { url: 'about:blank' }).catch(() => {});
}
on('Target.targetCreated', ({ targetInfo: t }) => { if (t.type !== 'page') return; pages.set(t.targetId, { url: t.url, title: t.title, at: Date.now() }); return show(t.targetId); });
on('Target.targetInfoChanged', ({ targetInfo: t }) => {
  if (t.type !== 'page') return; const p = pages.get(t.targetId); if (!p) return;
  const moved = p.url !== t.url; Object.assign(p, { url: t.url, title: t.title }); if (moved) p.at = Date.now();
  if (moved && cur?.targetId !== t.targetId) return show(t.targetId);       // l'agent navigue dans un autre onglet: on le suit
  if (cur?.targetId === t.targetId) broadcast('page', info());
});
// le titre arrive souvent après l'adresse, et targetInfoChanged ne le renvoie pas toujours: on le relit au chargement
const retitle = async (_, sessionId) => {
  if (!cur || sessionId !== cur.sessionId) return;
  const r = await send('Target.getTargetInfo', { targetId: cur.targetId }).catch(() => null); const t = r?.targetInfo;
  const p = t && pages.get(t.targetId); if (!p || p.title === t.title) return;
  p.title = t.title; if (cur?.targetId === t.targetId) broadcast('page', info());
};
on('Page.domContentEventFired', retitle); on('Page.loadEventFired', retitle);
on('Target.targetDestroyed', ({ targetId }) => { pages.delete(targetId); if (cur?.targetId === targetId) { cur = null; return pickLatest(); } });
on('Page.screencastFrame', ({ data, metadata, sessionId: sid }, sessionId) => {
  send('Page.screencastFrameAck', { sessionId: sid }, sessionId).catch(() => {});
  if (!cur || sessionId !== cur.sessionId) return;
  last = { d: data, w: metadata.deviceWidth, h: metadata.deviceHeight };
  broadcast('frame', last);
});

// ---------- entrées (seulement si tu prends la main dans la page) ----------
/** Code de touche: celui du caractère pour les lettres, chiffres et l'espace seulement. Pour la ponctuation ce serait celui d'une
 *  touche d'édition (« . » = 46 = Suppr, « ' » = 39 = Flèche droite) et le caractère serait perdu. */
const vkOf = (key) => VK[key] ?? OEM[key] ?? (/^[a-z0-9 ]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0);
const OEM = { ';': 186, '=': 187, ',': 188, '-': 189, '.': 190, '/': 191 };
const VK = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
// un geste après l'autre, dans l'ordre: « relâcher » ne double jamais « appuyer ». Un geste qui ouvre une boîte de dialogue ne rend
// la main qu'à sa fermeture: on ne l'attend pas plus de 2 s. Reprendre la main et répondre à une boîte passent devant.
let line = Promise.resolve();
const DIRECT = ['take', 'hold', 'dialog', 'sites'];
function inputs(body) {
  const l = (Array.isArray(body) ? body.slice(0, 200) : [body]).filter((j) => j && typeof j === 'object');
  if (l.every((j) => DIRECT.includes(j.t))) return Promise.all(l.map(input));
  const mine = line.then(async () => { for (const j of l) await (['device', 'login'].includes(j.t) ? input(j) : Promise.race([input(j), new Promise((r) => setTimeout(r, 2000))])); });
  line = mine.catch(() => {}); return mine;
}
let dialog = null;                             // boîte de dialogue de la page (alert, confirm, prompt) qui attend une réponse
on('Page.javascriptDialogOpening', (p, s) => { if (!mine(s)) return; dialog = { type: p.type, text: String(p.message || '').slice(0, 1000), value: String(p.defaultPrompt || '').slice(0, 300) }; broadcast('dialog', dialog); });
on('Page.javascriptDialogClosed', (p, s) => { if (!mine(s)) return; dialog = null; broadcast('dialog', dialog); });
async function input(j) {
  if (j.t === 'size') return setSize(j.w, j.h);             // même sans onglet: le prochain s'ouvre à cette taille
  if (j.t === 'sites') return setSites(j.to);
  if (!cur) return;
  const s = cur.sessionId; const x = Math.max(0, Number(j.x) || 0), y = Math.max(0, Number(j.y) || 0);
  if (j.t === 'device') return setDevice(String(j.d));
  if (j.t === 'login') return login(j);
  if (j.t === 'hold') return hold(j.on === true);           // l'assistant contrôle l'écran: tes clics n'arrivent plus…
  if (j.t === 'take') { hold(false); note('take', {}); return; }   // …jusqu'à ce que tu reprennes la main (le hub l'arrête)
  if (j.t === 'dialog') { if (held || !dialog) return; return send('Page.handleJavaScriptDialog', { accept: j.ok === true, ...(j.ok === true && dialog.type === 'prompt' ? { promptText: String(j.text ?? '').slice(0, 3000) } : {}) }, cur.sessionId); }
  if (held && ['move', 'down', 'up', 'wheel', 'key', 'text'].includes(j.t)) return;
  if (watching && j.t === 'down') { lastField = ''; const e = await elem(`document.elementFromPoint(${x},${y})`); if (e) note('act', { act: 'click', ...e }); }
  if (watching && (j.t === 'text' || (j.t === 'key' && (String(j.key).length === 1 || j.key === 'Enter')))) {
    const e = await elem('document.activeElement');
    if (e && j.key === 'Enter') note('act', { act: 'enter', ...e });
    else if (e && /^(input|textarea|select)$/.test(e.tag) && `${e.tag}/${e.name}` !== lastField) { lastField = `${e.tag}/${e.name}`; note('act', { act: 'fill', ...e }); }
  }
  const mods = (j.alt ? 1 : 0) | (j.ctrl ? 2 : 0) | (j.meta ? 4 : 0) | (j.shift ? 8 : 0);
  switch (j.t) {
    case 'move': return send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: mods }, s);
    case 'down': case 'up': return send('Input.dispatchMouseEvent', { type: j.t === 'down' ? 'mousePressed' : 'mouseReleased', x, y, button: ['left', 'middle', 'right'][j.b] || 'left', clickCount: 1, modifiers: mods }, s);
    case 'wheel': return send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: Number(j.dx) || 0, deltaY: Number(j.dy) || 0, modifiers: mods }, s);
    case 'key': {
      const key = String(j.key || '').slice(0, 32); if (!key) return;
      const text = key.length === 1 && !(mods & 6) ? key : key === 'Enter' ? '\r' : undefined;
      const base = { key, code: String(j.code || '').slice(0, 32), modifiers: mods, windowsVirtualKeyCode: vkOf(key) };
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) }, s);
      return send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s);
    }
    case 'text': return send('Input.insertText', { text: String(j.text || '').slice(0, 3000) }, s);
    case 'nav': { const u = String(j.url || '').trim(); if (!/^(https?:\/\/|about:blank$)/i.test(u) || u.length > 2000) return; return send('Page.navigate', { url: u }, s); }
    case 'back': { const h = await send('Page.getNavigationHistory', {}, s); const e = h.entries[h.currentIndex - 1]; if (e) return send('Page.navigateToHistoryEntry', { entryId: e.id }, s); return; }
    case 'reload': return send('Page.reload', {}, s);
  }
}

// ---------- connexion à l'application avec un compte de démonstration (mode debug) ----------
const LOGIN_PATHS = ['/auth/login', '/login', '/signin', '/sign-in', '/auth/signin', '/connexion', '/'];
const SEEN = `const seen=(e)=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&!e.disabled&&!e.readOnly&&getComputedStyle(e).visibility!=='hidden';};const pass=[...document.querySelectorAll('input[type=password]')].find(seen);`;
const FIELD = `(()=>{${SEEN}if(!pass)return null;const all=[...(pass.form||document).querySelectorAll('input')].filter(seen);const before=all.slice(0,all.indexOf(pass)).filter((e)=>/^(email|text|tel|)$/.test(e.getAttribute('type')||''));return {pass,user:before.find((e)=>e.type==='email'||/mail|user|login|identifiant/i.test(e.name+e.id+e.autocomplete))||before[before.length-1]||null};})()`;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function login({ url, user, pass }) {
  if (held) throw new Error('l\'assistant contrôle l\'écran'); const s = cur.sessionId; const base = new URL(String(url)); const end = Date.now() + 40_000;
  const ev = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, timeout: 2000 }, s).catch(() => null))?.result?.value;
  const type = async (which, text) => { if (!await ev(`(()=>{const f=${FIELD};const e=f&&f.${which};if(!e)return false;e.focus();e.select&&e.select();return document.activeElement===e;})()`)) throw new Error('la page de connexion a changé pendant la saisie, réessaie'); await send('Input.insertText', { text: String(text).slice(0, 300) }, s); };
  // la session d'avant est oubliée: cookies et stockage de l'application seulement
  if (await ev('location.origin') === base.origin) await ev('sessionStorage.clear()');
  await send('Storage.clearDataForOrigin', { origin: base.origin, storageTypes: 'cookies,local_storage' }, s);
  let found = false; quiet = true;
  try { for (const p of LOGIN_PATHS) {
    if (Date.now() > end - 9000) break; await send('Page.navigate', { url: base.origin + p }, s); await pause(150); const until = Date.now() + 7000;
    while (Date.now() < until && !(found = await ev(`!!(${FIELD}||{}).user&&document.readyState==='complete'`) === true)) { if (await ev('document.readyState===\'complete\'&&(performance.getEntriesByType(\'navigation\')[0]||{}).responseStatus>=400')) break; await pause(200); }
    if (found) break;
  } await pause(400); } finally { quiet = false; }
  if (!found) throw new Error('page de connexion introuvable : ouvre-la, puis connecte-toi avec l\'adresse et le mot de passe affichés');
  await type('user', user); await type('pass', pass); const from = await ev('location.href');      // le script de la page a pris la main sur ses champs
  for (const t of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: t, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(t === 'keyDown' ? { text: '\r' } : {}) }, s);
  const until = Date.now() + 9000;
  while (Date.now() < until) { await pause(250); const gone = await ev(`(()=>{${SEEN}return !pass||location.href!==${JSON.stringify(from)};})()`); if (gone) return; }
  throw new Error('l\'application n\'a pas accepté cette connexion : regarde son message à l\'écran');
}

// ---------- page de visionnage ----------
const okTok = (t) => typeof t === 'string' && t.length === TOKEN.length && timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
const server = createServer(async (req, res) => {
  // une adresse illisible (« GET http://[/x ») ferait lever new URL dans ce gestionnaire async: rejet non géré, le navigateur
  // de test tomberait
  let u;
  try { u = new URL(req.url || '/', 'http://x'); }
  catch { res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('requête invalide : adresse illisible'); return; }
  // relayé par le hub sur 127.0.0.1 : tout autre hôte est refusé (pas de « DNS rebinding »)
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) { res.writeHead(403).end('hôte refusé'); return; }
  if (!okTok(u.searchParams.get('t'))) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Accès refusé : ouvre ce navigateur depuis le hub.'); return; }
  if (u.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors http://127.0.0.1:* http://localhost:*" });
    res.end(PAGE); return;
  }
  if (u.pathname === '/events' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`event: page\ndata: ${JSON.stringify(info())}\n\n`); if (last) res.write(`event: frame\ndata: ${JSON.stringify(last)}\n\n`);
    res.write(`event: hold\ndata: ${JSON.stringify({ on: held })}\n\n`);
    res.write(`event: dialog\ndata: ${JSON.stringify(dialog)}\n\n`);
    clients.add(res); if (clients.size === 1) startCast();
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); if (!clients.size) stopCast(); });
    return;
  }
  if (u.pathname === '/input' && req.method === 'POST') {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(415).end(); return; }
    let b = ''; req.on('data', (d) => { b += d; if (b.length > 65536) req.destroy(); });
    req.on('end', async () => { try { await inputs(JSON.parse(b)); res.writeHead(204).end(); } catch (e) { res.writeHead(400).end(String(e.message)); } });
    return;
  }
  if (u.pathname === '/log' && req.method === 'GET') {      // mode debug: événements après ?after=, et la page affichée
    if (!watching) { watching = true; lastTs = Date.now(); if (cur) await watch(cur.sessionId); }
    const after = Number(u.searchParams.get('after')) || 0;
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ last: evn, ...info(), device: device || 'desktop', held, sites: Object.keys(sites).length, viewers: clients.size, events: events.filter((e) => e.n > after).slice(0, 200) })); return;
  }
  if (u.pathname === '/shot' && req.method === 'GET') {
    const r = cur && await send('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, cur.sessionId).catch(() => null);
    if (!r) { res.writeHead(503).end(); return; } res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }).end(Buffer.from(r.data, 'base64')); return;
  }
  if (u.pathname === '/state') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...info(), live: !!cur, viewers: clients.size })); return; }
  res.writeHead(404).end();
});

const PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Navigateur de test</title>
<style>
:root{color-scheme:dark;--bg:#16171a;--bar:#1e1f23;--line:#2c2d33;--ink:#e8e8ea;--mut:#8b8c94;--ok:#4fbf7f;--acc:#e0b354}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--ink);font:13px/1.4 -apple-system,system-ui,sans-serif}
.bar{display:flex;align-items:center;gap:8px;padding:7px 10px;background:var(--bar);border-bottom:1px solid var(--line)}
.bar button{background:none;border:1px solid var(--line);color:var(--ink);border-radius:7px;padding:4px 9px;font:inherit;cursor:pointer}
.bar button:disabled{opacity:.4;cursor:default}.bar button.on{border-color:var(--acc);color:var(--acc)}
#url{flex:1;min-width:0;background:var(--bg);border:1px solid var(--line);border-radius:7px;color:var(--ink);padding:5px 9px;font:12px ui-monospace,Menlo,monospace}
#url[readonly]{color:var(--mut)}.dot{width:8px;height:8px;border-radius:50%;background:var(--mut)}.dot.live{background:var(--ok);box-shadow:0 0 0 3px #4fbf7f33}
.st{color:var(--mut);white-space:nowrap}main{position:absolute;inset:44px 0 0 0;display:flex;align-items:center;justify-content:center;overflow:hidden}
#scr{max-width:100%;max-height:100%;display:none;outline:none;user-select:none;-webkit-user-drag:none}#scr.ctl{cursor:crosshair;box-shadow:0 0 0 2px var(--acc)}
#hold{position:absolute;left:0;right:0;bottom:14px;display:none;justify-content:center;align-items:center;gap:10px;z-index:2}#hold>div{display:flex;gap:12px;align-items:center;background:#1e1f23;border:1px solid var(--acc);border-radius:12px;padding:8px 8px 8px 14px;box-shadow:0 6px 24px #0008}#hold button{font:inherit;min-height:36px;padding:0 14px;border-radius:9px;border:0;background:var(--acc);color:#1c1505;font-weight:600;cursor:pointer}
body.dbg #ctl{display:none}body.dbg #scr.ctl{box-shadow:0 0 0 1px var(--line);cursor:default}body.held main::after{content:'';position:absolute;inset:0;border:3px solid var(--acc);pointer-events:none;z-index:1}body.held #hold{display:flex}
#dlg{position:absolute;inset:0;display:none;align-items:center;justify-content:center;background:#0006;z-index:3}#dlg.on{display:flex}#dlg>form{width:min(420px,calc(100% - 32px));background:#1e1f23;border:1px solid var(--line);border-radius:14px;padding:18px;box-shadow:0 12px 40px #000a}#dlg p{margin:0 0 14px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:40vh;overflow:auto}#dlg input{width:100%;box-sizing:border-box;font:inherit;margin:0 0 14px;padding:9px 10px;border-radius:9px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}#dlg .b{display:flex;justify-content:flex-end;gap:8px}#dlg button{font:inherit;min-height:36px;padding:0 14px;border-radius:9px;border:1px solid var(--line);background:none;color:var(--ink);cursor:pointer}#dlg button[type=submit]{background:var(--ink);color:var(--bg);border-color:var(--ink);font-weight:600}
#wait{color:var(--mut);text-align:center;padding:20px}
</style></head><body>
<div class="bar"><span class="dot" id="dot"></span>
<button id="back" title="Page précédente" disabled>←</button><button id="rl" title="Recharger" disabled>⟳</button>
<input id="url" readonly spellcheck="false" placeholder="L'agent n'a encore ouvert aucune page">
<span class="st" id="st">connexion…</span><button id="ctl" title="Cliquer et taper dans ce navigateur (l'agent s'en sert aussi : évite de le gêner)">Prendre la main</button></div>
<main><div id="wait">Le navigateur démarre…<br><small>L'image apparaît dès que l'agent ouvre une page.</small></div><img id="scr" alt="Écran du navigateur de test" tabindex="0"><div id="hold" role="status"><div><span>L'assistant contrôle l'écran</span><button id="take">Reprendre la main</button></div></div><div id="dlg" role="dialog" aria-modal="true" aria-labelledby="dt"><form><p id="dt"></p><input id="dv" aria-label="Réponse"><div class="b"><button type="button" id="dn">Annuler</button><button type="submit" id="dy">OK</button></div></form></div></main>
<script>
const $=(i)=>document.getElementById(i);let ctl=false,dev={w:1,h:1};const T=encodeURIComponent(new URLSearchParams(location.search).get('t')||'');
const send=(b)=>fetch('/input?t='+T,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).catch(()=>{});
const q=[];let sending=false;
async function post(j){const l=q[q.length-1];if(j.t==='move'&&l&&l.t==='move')q[q.length-1]=j;else if(j.t==='wheel'&&l&&l.t==='wheel'){l.dx+=j.dx;l.dy+=j.dy;}else q.push(j);if(sending)return;sending=true;while(q.length)await send(q.splice(0,50));sending=false;}
function set(c){ctl=c;$('ctl').classList.toggle('on',c);$('ctl').textContent=c?'Rendre la main':'Prendre la main';$('scr').classList.toggle('ctl',c);$('url').readOnly=!c;$('back').disabled=$('rl').disabled=!c;if(c)$('scr').focus();}
$('ctl').onclick=()=>set(!ctl);$('back').onclick=()=>post({t:'back'});$('rl').onclick=()=>post({t:'reload'});
$('url').onkeydown=(e)=>{if(e.key==='Enter'&&ctl){let u=$('url').value.trim();if(u&&!/^[a-z]+:/i.test(u))u='http://'+u;post({t:'nav',url:u});$('scr').focus();}};
const dbg=new URLSearchParams(location.search).get('debug')==='1';if(dbg){document.body.classList.add('dbg');set(true);$('url').placeholder='Adresse de l\\'application';$('wait').textContent='Le navigateur démarre…';}
$('take').onclick=()=>{q.length=0;send({t:'take'});};
const answer=(ok)=>send({t:'dialog',ok,text:$('dv').value});$('dlg').firstChild.onsubmit=(e)=>{e.preventDefault();answer(true);};$('dn').onclick=()=>answer(false);
// mode debug, « Ordinateur »: la page testée prend toute la zone. Sous 1280 px de large elle garde 1280 (sinon elle passerait en
// version tablette) et l'image est réduite, aux mêmes proportions. iPhone et iPad gardent leur taille.
const area=()=>{const r=$('scr').parentNode.getBoundingClientRect();return{w:r.width,h:r.height};};
function fill(){if(!dbg)return;const a=area(),i=$('scr'),k=dev.w<1280?0:Math.min(a.w/dev.w,a.h/dev.h);i.style.width=k?dev.w*k+'px':'';i.style.height=k?dev.h*k+'px':'';}
function fit(){const a=area();if(!dbg||a.w<50||a.h<50)return;const k=Math.min(Math.max(1,1280/a.w),2560/a.w);post({t:'size',w:Math.round(a.w*k),h:Math.round(a.h*k)});}
let fitting=0;if(dbg)new ResizeObserver(()=>{fill();clearTimeout(fitting);fitting=setTimeout(fit,200);}).observe($('scr').parentNode);
const es=new EventSource('/events?t='+T);
es.addEventListener('frame',(e)=>{const f=JSON.parse(e.data);dev={w:f.w,h:f.h};const i=$('scr');i.src='data:image/jpeg;base64,'+f.d;i.style.display='block';fill();$('wait').style.display='none';});
es.addEventListener('page',(e)=>{const p=JSON.parse(e.data);if(!ctl||document.activeElement!==$('url'))$('url').value=p.url==='about:blank'?'':p.url;document.title=(p.title||'Navigateur de test')+' · en direct';$('st').textContent=p.tabs>1?p.tabs+' onglets':'en direct';});
es.addEventListener('dialog',(e)=>{const d=JSON.parse(e.data);$('dlg').classList.toggle('on',!!d&&ctl);if(!d||!ctl)return;$('dt').textContent=d.type==='beforeunload'?'Quitter cette page ? Les changements ne seront peut-être pas gardés.':d.text;$('dv').style.display=d.type==='prompt'?'':'none';$('dv').value=d.value;$('dn').style.display=d.type==='alert'?'none':'';(d.type==='prompt'?$('dv'):$('dy')).focus();});
es.addEventListener('hold',(e)=>{document.body.classList.toggle('held',JSON.parse(e.data).on);});
es.onopen=()=>{$('dot').classList.add('live');$('st').textContent='en direct';fit();};es.onerror=()=>{$('dot').classList.remove('live');$('st').textContent='reconnexion…';};
const pos=(e)=>{const r=$('scr').getBoundingClientRect();return{x:Math.round((e.clientX-r.left)/r.width*dev.w),y:Math.round((e.clientY-r.top)/r.height*dev.h)};};
const mods=(e)=>({alt:e.altKey,ctrl:e.ctrlKey,meta:e.metaKey,shift:e.shiftKey});
const s=$('scr');s.addEventListener('mousedown',(e)=>{if(!ctl)return;e.preventDefault();s.focus();post({t:'down',b:e.button,...pos(e),...mods(e)});});
s.addEventListener('mouseup',(e)=>{if(ctl)post({t:'up',b:e.button,...pos(e),...mods(e)});});
s.addEventListener('mousemove',(e)=>{if(ctl)post({t:'move',...pos(e)});});
s.addEventListener('wheel',(e)=>{if(!ctl)return;e.preventDefault();post({t:'wheel',dx:e.deltaX,dy:e.deltaY,...pos(e)});},{passive:false});
s.addEventListener('contextmenu',(e)=>{if(ctl)e.preventDefault();});
document.addEventListener('paste',(e)=>{if(!ctl||document.activeElement===$('url'))return;const t=e.clipboardData&&e.clipboardData.getData('text');if(t){e.preventDefault();post({t:'text',text:t.slice(0,3000)});}});
s.addEventListener('keydown',(e)=>{if(!ctl)return;if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='v')return;e.preventDefault();post({t:'key',key:e.key,code:e.code,...mods(e)});});
</script></body></html>`;

await connect();
await send('Target.setDiscoverTargets', { discover: true });
server.listen(VIEW_PORT, process.env.VIEW_HOST || '127.0.0.1', () => log(`visionneuse sur :${VIEW_PORT}`));
