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
  for (let i = 0; i < 100; i++) {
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

async function show(targetId) {
  if (cur?.targetId === targetId) return;
  const old = cur; cur = null;
  if (old) { send('Page.stopScreencast', {}, old.sessionId).catch(() => {}); send('Target.detachFromTarget', { sessionId: old.sessionId }).catch(() => {}); }
  try {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    cur = { targetId, sessionId }; last = null;
    await send('Page.enable', {}, sessionId);
    if (clients.size) await startCast();
    broadcast('page', info());
    await retitle(null, sessionId);            // page déjà chargée avant l'attache: aucun événement de chargement ne viendra
  } catch (e) { log('attache impossible', e.message); }
}
const startCast = () => cur && send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: W, maxHeight: H, everyNthFrame: 1 }, cur.sessionId).catch(() => {});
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
const VK = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
async function input(j) {
  if (!cur) return;
  const s = cur.sessionId; const x = Math.max(0, Number(j.x) || 0), y = Math.max(0, Number(j.y) || 0);
  const mods = (j.alt ? 1 : 0) | (j.ctrl ? 2 : 0) | (j.meta ? 4 : 0) | (j.shift ? 8 : 0);
  switch (j.t) {
    case 'move': return send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: mods }, s);
    case 'down': case 'up': return send('Input.dispatchMouseEvent', { type: j.t === 'down' ? 'mousePressed' : 'mouseReleased', x, y, button: ['left', 'middle', 'right'][j.b] || 'left', clickCount: 1, modifiers: mods }, s);
    case 'wheel': return send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: Number(j.dx) || 0, deltaY: Number(j.dy) || 0, modifiers: mods }, s);
    case 'key': {
      const key = String(j.key || '').slice(0, 32); if (!key) return;
      const text = key.length === 1 && !(mods & 6) ? key : key === 'Enter' ? '\r' : undefined;
      const base = { key, code: String(j.code || '').slice(0, 32), modifiers: mods, windowsVirtualKeyCode: VK[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0) };
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) }, s);
      return send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s);
    }
    case 'nav': { const u = String(j.url || '').trim(); if (!/^(https?:\/\/|about:blank$)/i.test(u) || u.length > 2000) return; return send('Page.navigate', { url: u }, s); }
    case 'back': { const h = await send('Page.getNavigationHistory', {}, s); const e = h.entries[h.currentIndex - 1]; if (e) return send('Page.navigateToHistoryEntry', { entryId: e.id }, s); return; }
    case 'reload': return send('Page.reload', {}, s);
  }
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
    clients.add(res); if (clients.size === 1) startCast();
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); if (!clients.size) stopCast(); });
    return;
  }
  if (u.pathname === '/input' && req.method === 'POST') {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(415).end(); return; }
    let b = ''; req.on('data', (d) => { b += d; if (b.length > 4096) req.destroy(); });
    req.on('end', async () => { try { await input(JSON.parse(b)); res.writeHead(204).end(); } catch (e) { res.writeHead(400).end(String(e.message)); } });
    return;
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
#wait{color:var(--mut);text-align:center;padding:20px}
</style></head><body>
<div class="bar"><span class="dot" id="dot"></span>
<button id="back" title="Page précédente" disabled>←</button><button id="rl" title="Recharger" disabled>⟳</button>
<input id="url" readonly spellcheck="false" placeholder="L'agent n'a encore ouvert aucune page">
<span class="st" id="st">connexion…</span><button id="ctl" title="Cliquer et taper dans ce navigateur (l'agent s'en sert aussi : évite de le gêner)">Prendre la main</button></div>
<main><div id="wait">Le navigateur démarre…<br><small>L'image apparaît dès que l'agent ouvre une page.</small></div><img id="scr" alt="Écran du navigateur de test" tabindex="0"></main>
<script>
const $=(i)=>document.getElementById(i);let ctl=false,dev={w:1,h:1},busy=false;const T=encodeURIComponent(new URLSearchParams(location.search).get('t')||'');
const post=(j)=>fetch('/input?t='+T,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(j)}).catch(()=>{});
function set(c){ctl=c;$('ctl').classList.toggle('on',c);$('ctl').textContent=c?'Rendre la main':'Prendre la main';$('scr').classList.toggle('ctl',c);$('url').readOnly=!c;$('back').disabled=$('rl').disabled=!c;if(c)$('scr').focus();}
$('ctl').onclick=()=>set(!ctl);$('back').onclick=()=>post({t:'back'});$('rl').onclick=()=>post({t:'reload'});
$('url').onkeydown=(e)=>{if(e.key==='Enter'&&ctl){let u=$('url').value.trim();if(u&&!/^[a-z]+:/i.test(u))u='http://'+u;post({t:'nav',url:u});$('scr').focus();}};
const es=new EventSource('/events?t='+T);
es.addEventListener('frame',(e)=>{const f=JSON.parse(e.data);dev={w:f.w,h:f.h};const i=$('scr');i.src='data:image/jpeg;base64,'+f.d;i.style.display='block';$('wait').style.display='none';});
es.addEventListener('page',(e)=>{const p=JSON.parse(e.data);if(!ctl||document.activeElement!==$('url'))$('url').value=p.url==='about:blank'?'':p.url;document.title=(p.title||'Navigateur de test')+' · en direct';$('st').textContent=p.tabs>1?p.tabs+' onglets':'en direct';});
es.onopen=()=>{$('dot').classList.add('live');$('st').textContent='en direct';};es.onerror=()=>{$('dot').classList.remove('live');$('st').textContent='reconnexion…';};
const pos=(e)=>{const r=$('scr').getBoundingClientRect();return{x:Math.round((e.clientX-r.left)/r.width*dev.w),y:Math.round((e.clientY-r.top)/r.height*dev.h)};};
const mods=(e)=>({alt:e.altKey,ctrl:e.ctrlKey,meta:e.metaKey,shift:e.shiftKey});
const s=$('scr');s.addEventListener('mousedown',(e)=>{if(!ctl)return;e.preventDefault();s.focus();post({t:'down',b:e.button,...pos(e),...mods(e)});});
s.addEventListener('mouseup',(e)=>{if(ctl)post({t:'up',b:e.button,...pos(e),...mods(e)});});
s.addEventListener('mousemove',(e)=>{if(!ctl||busy)return;busy=true;post({t:'move',...pos(e)}).then(()=>{busy=false;});});
s.addEventListener('wheel',(e)=>{if(!ctl)return;e.preventDefault();post({t:'wheel',dx:e.deltaX,dy:e.deltaY,...pos(e)});},{passive:false});
s.addEventListener('contextmenu',(e)=>{if(ctl)e.preventDefault();});
s.addEventListener('keydown',(e)=>{if(!ctl)return;e.preventDefault();post({t:'key',key:e.key,code:e.code,...mods(e)});});
</script></body></html>`;

await connect();
await send('Target.setDiscoverTargets', { discover: true });
server.listen(VIEW_PORT, process.env.VIEW_HOST || '127.0.0.1', () => log(`visionneuse sur :${VIEW_PORT}`));
