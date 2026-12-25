// Chargé dans chaque service Node de l'application en mode debug (NODE_OPTIONS=--import=data:…): un service externe dont
// l'adresse est écrite en dur dans le code (HUB_SIM_HOSTS: {"hôte": "http://faux service"}) est détourné vers son simulateur,
// sans changer le code du projet. Les autres hôtes appelés à l'extérieur sont seulement signalés (nom d'hôte, rien d'autre).
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
let map = {}; try { map = JSON.parse(process.env.HUB_SIM_HOSTS || '{}'); } catch { /* rien à détourner */ }
const box = process.env.HUB_SIM_URL; const seen = new Set();
const local = (h) => !h || h === 'registry.npmjs.org' || !h.includes('.') || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[)/.test(h) || h === process.env.HUB_SIM_ADDR;
const realFetch = globalThis.fetch;
const note = (h) => { if (!box || local(h) || seen.has(h) || seen.size > 100) return; seen.add(h); realFetch(`${box}/_out`, { method: 'POST', body: h }).catch(() => {}); };
const to = (u) => { const t = Object.hasOwn(map, u.hostname) ? map[u.hostname] : null; if (!t) { note(u.hostname); return null; } return new URL(t.replace(/\/$/, '') + u.pathname + u.search); };
const mark = { 'x-sim-port': String(process.env.PORT || '') };
if (realFetch) globalThis.fetch = function fetch(input, init) {
  let u; try { u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url); } catch { return realFetch(input, init); }
  const t = to(u); if (!t) return realFetch(input, init);
  const req = new Request(input, init); const headers = new Headers(req.headers); headers.set('x-sim-port', mark['x-sim-port']);
  return realFetch(t, { method: req.method, headers, body: req.body, redirect: req.redirect, signal: req.signal, ...(req.body ? { duplex: 'half' } : {}) });
};
const plain = http.request;
for (const mod of [http, https]) {
  const real = mod.request;
  const request = function request(a, b, c) {
    let u = null; let opts = {}; let cb;
    try {
      if (typeof a === 'string' || a instanceof URL) { u = new URL(a); opts = typeof b === 'object' && b ? b : {}; cb = typeof b === 'function' ? b : c; }
      else { opts = a || {}; cb = b; const h = opts.hostname || String(opts.host || '').replace(/:\d+$/, ''); if (h) u = new URL(`${mod === https ? 'https' : 'http'}://${h}${opts.path || '/'}`); }
    } catch { u = null; }
    const t = u && to(u); if (!t) return real.apply(this, arguments);
    const { agent: _a, host: _h, hostname: _n, port: _p, protocol: _r, path: _q, servername: _s, ...rest } = opts;
    return plain.call(http, { ...rest, protocol: 'http:', hostname: t.hostname, port: t.port || 80, path: t.pathname + t.search, headers: { ...(rest.headers || {}), host: t.host, ...mark } }, cb);
  };
  mod.request = request;
  mod.get = function get(...x) { const r = request.apply(this, x); r.end(); return r; };
}
syncBuiltinESMExports();
