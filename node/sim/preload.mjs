// Chargé dans chaque service Node de l'application en mode debug (NODE_OPTIONS=--import=data:…): un service externe dont
// l'adresse est écrite en dur dans le code (HUB_SIM_HOSTS: {"hôte": "http://faux service"}) est détourné vers son simulateur,
// sans changer le code du projet. Une clé « /chemin/ » détourne ce chemin quand l'application s'appelle elle-même (elle a déjà
// son propre faux service): le chemin d'origine part dans x-sim-path, le simulateur peut le lui redemander.
// Les autres hôtes appelés à l'extérieur sont seulement signalés (nom d'hôte, rien d'autre).
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
let map = {}; try { map = JSON.parse(process.env.HUB_SIM_HOSTS || '{}'); } catch { /* rien à détourner */ }
const box = process.env.HUB_SIM_URL; const seen = new Set();
const local = (h) => !h || h === 'registry.npmjs.org' || !h.includes('.') || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[)/.test(h) || h === process.env.HUB_SIM_ADDR;
const realFetch = globalThis.fetch;
const note = (h) => { if (!box || local(h) || seen.has(h) || seen.size > 100) return; seen.add(h); realFetch(`${box}/_out`, { method: 'POST', body: h }).catch(() => {}); };
const mark = { 'x-sim-port': String(process.env.PORT || '') };
const self = Object.keys(map).filter((k) => k.startsWith('/')); const me = (u) => /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname) && u.port === mark['x-sim-port'];
/** Où va vraiment cette adresse (et les en-têtes à y ajouter), ou null: elle reste telle quelle. */
const to = (u) => {
  if (self.length && me(u)) { const k = self.find((x) => u.pathname.startsWith(x)); if (k) return { url: new URL(map[k].replace(/\/$/, '') + u.pathname.slice(k.length - 1) + u.search), head: { ...mark, 'x-sim-path': u.pathname + u.search } }; }
  if (Object.hasOwn(map, u.hostname)) return { url: new URL(map[u.hostname].replace(/\/$/, '') + u.pathname + u.search), head: mark };
  note(u.hostname); return null;
};
// le simulateur apprend où ce service écoute (un travail court, comme une migration, finit avant)
if (box && mark['x-sim-port'] && realFetch) for (const s of [3, 8, 20]) setTimeout(() => { realFetch(`${box}/_hello`, { method: 'POST', headers: mark }).catch(() => {}); }, s * 1000).unref();
if (realFetch) globalThis.fetch = function fetch(input, init) {
  let u; try { u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url); } catch { return realFetch(input, init); }
  const t = to(u); if (!t) return realFetch(input, init);
  const req = new Request(input, init); const headers = new Headers(req.headers); for (const [k, v] of Object.entries(t.head)) headers.set(k, v);
  return realFetch(t.url, { method: req.method, headers, body: req.body, redirect: req.redirect, signal: req.signal, ...(req.body ? { duplex: 'half' } : {}) });
};
const plain = http.request;
for (const mod of [http, https]) {
  const real = mod.request;
  const request = function request(a, b, c) {
    let u = null; let opts = {}; let cb;
    try {
      if (typeof a === 'string' || a instanceof URL) { u = new URL(a); opts = typeof b === 'object' && b ? b : {}; cb = typeof b === 'function' ? b : c; }
      else { opts = a || {}; cb = b; const h = opts.hostname || String(opts.host || '').replace(/:\d+$/, ''); if (h) u = new URL(`${mod === https ? 'https' : 'http'}://${h}${opts.port ? `:${opts.port}` : ''}${opts.path || '/'}`); }
    } catch { u = null; }
    const t = u && to(u); if (!t) return real.apply(this, arguments);
    const { agent: _a, host: _h, hostname: _n, port: _p, protocol: _r, path: _q, servername: _s, ...rest } = opts;
    return plain.call(http, { ...rest, protocol: 'http:', hostname: t.url.hostname, port: t.url.port || 80, path: t.url.pathname + t.url.search, headers: { ...(rest.headers || {}), host: t.url.host, ...t.head } }, cb);
  };
  mod.request = request;
  mod.get = function get(...x) { const r = request.apply(this, x); r.end(); return r; };
}
syncBuiltinESMExports();
