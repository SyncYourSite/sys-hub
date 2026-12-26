#!/usr/bin/env node
// Faux services externes du mode debug, dans un conteneur à côté de l'application testée. Rien ne sort d'ici.
//  - SMTP (1025)        : chaque e-mail envoyé par l'application est gardé, jamais distribué.
//  - WhatsApp (open-wa) : POST /whatsapp/api/sessions/<id>/messages/send-text
//  - S3                 : PUT (et copie), GET, HEAD, DELETE /s3/<bucket>/<clé>, liste et suppression groupée (fichiers en mémoire)
//  - Didit              : /didit/v3/session/ …, et une page où la personne qui teste choisit Approuvé, Refusé ou En cours
//  - Mollie             : /mollie/v2/… (mollie.mjs), page de paiement et connexion d'un compte
//  - Cal.com            : /calcom/v2/… (calcom.mjs), connexion d'un agenda et réservations
// Port 8026: ce que l'application et le navigateur de test utilisent (publié sur la VM quand l'application l'est).
// Port 443: les mêmes, sous le nom du vrai service (https://api.mollie.com), pour les services PHP de l'application: ce nom
// mène ici sur le réseau de la session, avec un certificat qu'eux seuls acceptent (SIM_TLS_*, SIM_HOSTS: voir preview.sh).
// Port 8027: pour le hub seulement (jamais publié): la boîte d'envoi (/_box), un e-mail (/_mail), l'état des comptes et de
// l'agenda (/_state), et ce que la personne décide dans le hub (/_act).
// Aucune dépendance; tout est borné et perdu à l'arrêt.
import { createServer } from 'node:http';
import { createServer as createTls } from 'node:https';
import { createServer as createTcp } from 'node:net';
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { createApp } from './app.mjs';
import { createMollie } from './mollie.mjs';
import { createCalcom } from './calcom.mjs';

const PORT = Number(process.env.SIM_PORT || 8026), BOX = Number(process.env.SIM_BOX_PORT || 8027), SMTP = Number(process.env.SIM_SMTP_PORT || 1025);
const PUBLIC = (process.env.SIM_PUBLIC || `http://hub-sim:${PORT}`).replace(/\/$/, '');
const SECRET = process.env.SIM_SECRET || 'sim'; const HOOK = process.env.SIM_DIDIT_WEBHOOK || '/api/didit/webhooks';
const MAX = { items: 300, mail: 10 * 1024 * 1024, file: 30 * 1024 * 1024, files: 200 * 1024 * 1024 };
let seq = 0; const box = []; const files = new Map(); const didit = new Map(); const out = new Set(); let stored = 0;
const add = (x) => { const it = { n: ++seq, id: randomBytes(12).toString('hex'), at: Date.now(), ...x }; box.push(it); if (box.length > MAX.items) box.shift(); return it; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const cut = (s, n) => String(s ?? '').slice(0, n);

// ───────────── e-mails ─────────────
const qp = (s) => Buffer.from(s.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
const text = (buf, cs) => { try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch { return buf.toString('utf8'); } };
/** « =?utf-8?B?…?= » des en-têtes. */
export const words = (s) => String(s || '').replace(/(\?=)\s+(=\?)/g, '$1$2').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, cs, e, v) => text(e.toLowerCase() === 'b' ? Buffer.from(v, 'base64') : qp(v.replace(/_/g, ' ')), cs));
/** Un message MIME: ses en-têtes utiles, son texte, son HTML et le nom de ses pièces jointes. raw: latin1 (octets intacts). */
export function parseMail(raw) {
  const res = { headers: {}, text: '', html: '', files: [] };
  const part = (src, depth) => {
    const i = src.search(/\r?\n\r?\n/); const head = i < 0 ? src : src.slice(0, i); const body = i < 0 ? '' : src.slice(i).replace(/^\r?\n\r?\n/, '');
    const h = {}; for (const l of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) { const k = l.indexOf(':'); if (k > 0) h[l.slice(0, k).toLowerCase()] = l.slice(k + 1).trim(); }
    if (!depth) res.headers = h;
    const ct = h['content-type'] || 'text/plain'; const b = /boundary="?([^";]+)"?/i.exec(ct);
    if (/^multipart\//i.test(ct) && b && depth < 8) {
      const [, ...rest] = `\n${body}`.split(new RegExp(`\\r?\\n--${b[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      for (const p of rest) { if (p.startsWith('--')) break; part(p.replace(/^[ \t]*\r?\n/, ''), depth + 1); }
      return;
    }
    const enc = (h['content-transfer-encoding'] || '').toLowerCase(); const name = /(?:file)?name="?([^";]+)"?/i.exec(`${h['content-disposition'] || ''};${ct}`);
    if (/^attachment/i.test(h['content-disposition'] || '') || (name && !/^text\/(plain|html)/i.test(ct))) { res.files.push(cut(words(name ? name[1] : 'fichier'), 200)); return; }
    const buf = enc === 'base64' ? Buffer.from(body, 'base64') : enc === 'quoted-printable' ? qp(body) : Buffer.from(body, 'latin1');
    const t = text(buf, (/charset="?([^";]+)"?/i.exec(ct) || [])[1]);
    if (/^text\/html/i.test(ct)) res.html ||= t; else if (/^text\/plain/i.test(ct)) res.text ||= t;
  };
  part(raw, 0); return res;
}
/** Les liens d'un e-mail (HTML ou texte), dans l'ordre, sans doublon: le hub propose de les ouvrir. */
export function links(m) {
  const l = [...m.html.matchAll(/href\s*=\s*["'](https?:\/\/[^"']+)["']/gi)].map((x) => x[1].replace(/&amp;/g, '&')).concat([...m.text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map((x) => x[0]));
  return [...new Set(l)].slice(0, 20);
}
const plain = (html) => html.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|h\d|li)>/gi, '\n').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10ffff))).replace(/&(amp|lt|gt|quot);/g, (_, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[n])
  .replace(/[ \t]+/g, ' ').replace(/ *\n\s*/g, '\n').trim();
const smtp = createTcp((s) => {
  let buf = ''; let mode = 'cmd'; let from = ''; let to = []; let auth = 0; const say = (x) => s.write(`${x}\r\n`);
  s.setEncoding('latin1'); s.setTimeout(60_000, () => s.destroy()); s.on('error', () => {}); say('220 hub-sim faux SMTP du mode debug');
  s.on('data', (d) => {
    buf += d; if (buf.length > MAX.mail) { say('552 message trop gros'); s.destroy(); return; }
    for (;;) {
      if (mode === 'data') {
        const i = buf.indexOf('\r\n.\r\n'); if (i < 0 && !buf.startsWith('.\r\n')) return;
        const raw = i < 0 ? '' : buf.slice(0, i).replace(/\r\n\.\./g, '\r\n.'); buf = i < 0 ? buf.slice(3) : buf.slice(i + 5); mode = 'cmd';
        const m = parseMail(raw);
        add({ kind: 'mail', from: cut(words(m.headers.from) || from, 300), to: cut(words(m.headers.to) || to.join(', '), 600), subject: cut(words(m.headers.subject), 400),
          text: cut(m.text || plain(m.html), 20_000), html: cut(m.html, 1_000_000), links: links(m), files: m.files.slice(0, 20) });
        from = ''; to = []; say('250 gardé, jamais envoyé'); continue;
      }
      const i = buf.indexOf('\r\n'); if (i < 0) return; const l = buf.slice(0, i); buf = buf.slice(i + 2);
      if (auth) { auth -= 1; say(auth ? '334 UGFzc3dvcmQ6' : '235 accepté'); continue; }
      const c = l.slice(0, 4).toUpperCase();
      if (c === 'EHLO') { s.write('250-hub-sim\r\n250-AUTH PLAIN LOGIN\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n'); }
      else if (c === 'HELO') say('250 hub-sim');
      else if (c === 'AUTH') { if (/^AUTH LOGIN\s*$/i.test(l)) { auth = 2; say('334 VXNlcm5hbWU6'); } else if (/^AUTH LOGIN /i.test(l)) { auth = 1; say('334 UGFzc3dvcmQ6'); } else if (/^AUTH PLAIN\s*$/i.test(l)) { auth = 1; say('334 '); } else say('235 accepté'); }
      else if (c === 'MAIL') { from = (/<([^>]*)>/.exec(l) || [])[1] || ''; say('250 ok'); }
      else if (c === 'RCPT') { if (to.length < 100) to.push((/<([^>]*)>/.exec(l) || [])[1] || ''); say('250 ok'); }
      else if (c === 'DATA') { mode = 'data'; say('354 termine par un point seul'); }
      else if (c === 'RSET') { from = ''; to = []; say('250 ok'); } else if (c === 'NOOP') say('250 ok');
      else if (c === 'QUIT') { say('221 au revoir'); s.end(); return; } else say('502 commande inconnue');
    }
  });
});

// ───────────── HTTP ─────────────
const read = (req, max) => new Promise((ok, ko) => { const b = []; let n = 0; req.on('data', (d) => { n += d.length; if (n > max) { ko(new Error('trop gros')); req.destroy(); } else b.push(d); }); req.on('end', () => ok(Buffer.concat(b))); req.on('error', ko); });
const json = (res, code, x) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(x)); };
const page = (res, title, body, code = 200) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action *" });
  res.end(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><style>body{font:16px/1.55 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1c1d21}button{font:inherit;padding:.7rem 1.1rem;border-radius:.6rem;border:1px solid #bbb;background:#fff;margin:.3rem .4rem .3rem 0;cursor:pointer;min-height:44px}.ok{background:#1b7f4b;color:#fff;border-color:#1b7f4b}.sim{color:#7a5a00;background:#fff4d6;padding:.4rem .7rem;border-radius:.5rem;display:inline-block}.err{color:#a3241b;font-weight:600}label{display:block;margin:0 0 .8rem;font-weight:600}input{display:block;width:100%;box-sizing:border-box;font:inherit;font-weight:400;padding:.6rem .7rem;margin-top:.25rem;border:1px solid #bbb;border-radius:.5rem}</style>${body}</html>`); };
/** Corps « aws-chunked » des SDK récents (taille;signature, données…): seulement les données. */
export function unchunk(b) {
  const o = []; let i = 0;
  for (;;) { const e = b.indexOf('\r\n', i); if (e < 0) return Buffer.concat(o); const n = parseInt(b.toString('latin1', i, e), 16); if (!n) return Buffer.concat(o); o.push(b.subarray(e + 2, e + 2 + n)); i = e + 4 + n; }
}
const xml = (res, code, c) => { res.writeHead(code, { 'content-type': 'application/xml' }); res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${c}</Code><Message>${c}</Message></Error>`); };
const xmlOk = (res, body) => { res.writeHead(200, { 'content-type': 'application/xml' }); res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`); };
/** Ce que le contenu d'un bucket montre: les fichiers sous un préfixe, et les « dossiers » si un séparateur est demandé. */
function s3List(res, bucket, q) {
  const prefix = q.get('prefix') || ''; const sep = q.get('delimiter') || ''; const url = q.get('encoding-type') === 'url'; const name = (k) => esc(url ? encodeURIComponent(k).replace(/%2F/g, '/') : k); const dirs = new Set(); const keys = [];
  for (const [k, f] of files) {
    if (!k.startsWith(`${bucket}/${prefix}`)) continue; const key = k.slice(bucket.length + 1); const i = sep ? key.indexOf(sep, prefix.length) : -1;
    if (i >= 0) dirs.add(key.slice(0, i + sep.length)); else keys.push([key, f]);
  }
  const max = Math.min(Number(q.get('max-keys')) || 1000, 1000); keys.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  xmlOk(res, `<ListBucketResult><Name>${esc(bucket)}</Name><Prefix>${name(prefix)}</Prefix><KeyCount>${Math.min(keys.length, max) + dirs.size}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>false</IsTruncated>${keys.slice(0, max).map(([k, f]) => `<Contents><Key>${name(k)}</Key><LastModified>${new Date().toISOString()}</LastModified><ETag>${esc(f.etag)}</ETag><Size>${f.b.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('')}${[...dirs].map((d) => `<CommonPrefixes><Prefix>${name(d)}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`);
}
async function s3(req, res, path, q) {
  const key = decodeURIComponent(path); const f = files.get(key); const bucket = key.split('/')[0];
  if (key.replace(/\/$/, '') === bucket) {
    if (req.method === 'GET' && (q.has('list-type') || q.has('prefix') || q.has('delimiter'))) return s3List(res, bucket, q);
    if (req.method === 'POST' && q.has('delete')) {
      const ks = [...(await read(req, 1_000_000)).toString().matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
      for (const k of ks) { const o = files.get(`${bucket}/${k}`); if (o) { stored -= o.b.length; files.delete(`${bucket}/${k}`); } }
      return xmlOk(res, `<DeleteResult>${ks.map((k) => `<Deleted><Key>${esc(k)}</Key></Deleted>`).join('')}</DeleteResult>`);
    }
    if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }
  }
  if (req.method === 'GET' && q.has('acl')) return xmlOk(res, '<AccessControlPolicy><Owner><ID>debug</ID></Owner><AccessControlList></AccessControlList></AccessControlPolicy>');
  if (req.method === 'PUT' && q.has('acl')) { await read(req, 100_000); res.writeHead(f ? 200 : 404); return res.end(); }
  if (req.method === 'PUT' && req.headers['x-amz-copy-source']) {
    const from = files.get(decodeURIComponent(String(req.headers['x-amz-copy-source']).replace(/^\//, '').replace(/\?.*$/, ''))); if (!from) return xml(res, 404, 'NoSuchKey');
    if (f) stored -= f.b.length; files.set(key, { ...from }); stored += from.b.length; return xmlOk(res, `<CopyObjectResult><ETag>${esc(from.etag)}</ETag><LastModified>${new Date().toISOString()}</LastModified></CopyObjectResult>`);
  }
  if (req.method === 'PUT') {
    let b = await read(req, MAX.file); if (/aws-chunked/.test(req.headers['content-encoding'] || '') || /^STREAMING/.test(req.headers['x-amz-content-sha256'] || '')) b = unchunk(b);
    if (f) stored -= f.b.length;
    while (stored + b.length > MAX.files && files.size) { const [k, o] = files.entries().next().value; stored -= o.b.length; files.delete(k); }
    const etag = `"${createHash('md5').update(b).digest('hex')}"`; files.set(key, { b, type: req.headers['content-type'] || 'application/octet-stream', etag }); stored += b.length;
    add({ kind: 'file', name: cut(key, 300), size: b.length, type: cut(req.headers['content-type'], 100) }); res.writeHead(200, { etag }); return res.end();
  }
  if (req.method === 'DELETE') { if (f) { stored -= f.b.length; files.delete(key); } res.writeHead(204); return res.end(); }
  if (!f) return xml(res, 404, 'NoSuchKey');
  res.writeHead(200, { 'content-type': f.type, 'content-length': f.b.length, etag: f.etag, 'last-modified': new Date().toUTCString(), 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
  return res.end(req.method === 'HEAD' ? undefined : f.b);
}
const STATUS = { ok: 'Approved', no: 'Declined', wait: 'In Review' };
async function diditApi(req, res, p) {
  if (req.method === 'POST' && /^\/v3\/session\/?$/.test(p)) {
    const j = JSON.parse((await read(req, 100_000)).toString() || '{}'); const id = randomBytes(16).toString('hex'); const at = svc.of(req) ?? `http://${String(req.socket.remoteAddress).replace(/^::ffff:/, '')}:4000`;
    didit.set(id, { status: 'Not Started', vendor: String(j.vendor_data ?? ''), callback: String(j.callback ?? ''), hook: `${at}${HOOK}` });
    if (didit.size > 200) didit.delete(didit.keys().next().value);
    add({ kind: 'identity', status: 'demandée', vendor: cut(j.vendor_data, 100), url: `${PUBLIC}/didit/verify/${id}` });
    return json(res, 201, { session_id: id, session_token: id, url: `${PUBLIC}/didit/verify/${id}`, status: 'Not Started', vendor_data: j.vendor_data, workflow_id: j.workflow_id });
  }
  const d = /^\/v3\/session\/([a-f0-9]{32})\/decision\/?$/.exec(p);
  if (d) { const s = didit.get(d[1]); return s ? json(res, 200, { session_id: d[1], status: s.status, vendor_data: s.vendor }) : json(res, 404, { detail: 'session inconnue' }); }
  const v = /^\/verify\/([a-f0-9]{32})$/.exec(p); const s = v && didit.get(v[1]);
  if (!s) return page(res, 'Vérification introuvable', '<h1>Vérification introuvable</h1><p>Elle a été perdue au redémarrage des simulateurs. Recommence depuis l\'application.</p>', 404);
  if (req.method === 'POST') {
    const c = new URLSearchParams((await read(req, 1000)).toString()).get('d'); if (!STATUS[c]) return page(res, 'Choix inconnu', '<p>Choix inconnu.</p>', 400);
    s.status = STATUS[c]; const b = JSON.stringify({ session_id: v[1], status: s.status, vendor_data: s.vendor, webhook_type: 'status.updated' }); const ts = String(Math.floor(Date.now() / 1000));
    const r = await fetch(s.hook, { method: 'POST', body: b, headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': createHmac('sha256', SECRET).update(b).digest('hex') }, signal: AbortSignal.timeout(8000) }).then((x) => x.status, (e) => e.message);
    add({ kind: 'identity', status: s.status, vendor: s.vendor, webhook: String(r) });
    if (/^https?:\/\//.test(s.callback)) { const u = new URL(s.callback); u.searchParams.set('verificationSessionId', v[1]); u.searchParams.set('status', s.status); res.writeHead(303, { location: u.href }); return res.end(); }
    return page(res, 'Décision envoyée', `<h1>Décision envoyée</h1><p>${esc(s.status)} (réponse de l'application : ${esc(r)}). Tu peux revenir à l'application.</p>`);
  }
  return page(res, 'Vérification d\'identité simulée', '<p class="sim">Simulateur Didit, aucune vraie vérification</p><h1>Vérification d\'identité</h1><p>Choisis le résultat à renvoyer à l\'application.</p><form method="post"><button class="ok" name="d" value="ok">Approuvée</button><button name="d" value="no">Refusée</button><button name="d" value="wait">En cours d\'examen</button></form>');
}
const svc = createApp(); const kit = { add, svc, json, page, read, esc, cut, PUBLIC }; const mollie = createMollie(kit), calcom = createCalcom(kit);
async function handle(req, res) {
  const u = new URL(req.url || '/', 'http://x'); const p = u.pathname; svc.seen(req);
  if (p.startsWith('/mollie/')) return mollie.http(req, res, p.slice(7), u.searchParams);
  if (p.startsWith('/calcom/')) return calcom.http(req, res, p.slice(7), u.searchParams);
  if (p.startsWith('/s3/')) return s3(req, res, p.slice(4), u.searchParams);
  if (p.startsWith('/didit/')) return diditApi(req, res, p.slice(6));
  if (p === '/_hello') { res.writeHead(204); return res.end(); }      // un service de l'application dit où il écoute (svc.seen)
  if (p === '/_out' && req.method === 'POST') { const h = cut((await read(req, 300)).toString(), 200); if (/^[A-Za-z0-9.-]+$/.test(h) && out.size < 200) out.add(h); res.writeHead(204); return res.end(); }
  if (req.method === 'POST' && /^\/whatsapp\/.*(send-text|sendText|messages)$/.test(p)) {
    const j = JSON.parse((await read(req, 200_000)).toString() || '{}'); const it = add({ kind: 'whatsapp', to: cut(j.chatId ?? j.to ?? j.recipient, 100).replace(/@.*/, ''), text: cut(typeof j.text === 'object' ? j.text?.body : j.text ?? j.message ?? j.content, 20_000) });
    return json(res, 200, { success: true, id: it.id });
  }
  if (p.startsWith('/whatsapp/')) return json(res, 200, { success: true, status: 'CONNECTED' });
  const m = /^\/mail\/([a-f0-9]{24})$/.exec(p); const it = m && box.find((x) => x.id === m[1] && x.kind === 'mail');
  if (it) {                                                // l'e-mail comme son destinataire le verrait; aucun script
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline' https:; img-src * data:; font-src https: data:" });
    return res.end(it.html || `<!doctype html><meta charset="utf-8"><title>${esc(it.subject)}</title><pre style="white-space:pre-wrap;font:16px/1.5 system-ui;margin:2rem">${esc(it.text)}</pre>`);
  }
  return page(res, 'Simulateurs du mode debug', '<h1>Simulateurs du mode debug</h1><p>E-mails, WhatsApp, fichiers, paiements, rendez-vous et vérifications d\'identité de cette session restent ici. Tout se lit dans le hub.</p>', p === '/' ? 200 : 404);
}
/** Le port du hub. admin, patient: des comptes de démonstration, trouvés par le hub dans les journaux de l'application. */
async function forHub(req, res) {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET') {
    const m = /^\/_mail\/([a-f0-9]{24})$/.exec(u.pathname); if (m) { const it = box.find((x) => x.id === m[1] && x.kind === 'mail'); return it ? json(res, 200, { html: it.html, text: it.text }) : json(res, 404, { error: 'e-mail introuvable' }); }
    const after = Number(u.searchParams.get('after')) || 0; return json(res, 200, { seq, public: PUBLIC, items: box.filter((x) => x.n > after).slice(0, 50).map(({ html, ...x }) => x.kind === 'mail' ? { ...x, html: !!html, url: `${PUBLIC}/mail/${x.id}` } : x), out: [...out] });
  }
  const j = JSON.parse((await read(req, 20_000)).toString() || '{}'); const acc = (x) => (typeof x?.email === 'string' && typeof x?.password === 'string' ? x : null); const admin = acc(j.admin);
  if (u.pathname === '/_state') return json(res, 200, { mollie: mollie.state(), calcom: calcom.state(), app: j.wallets === true ? await svc.wallets(admin) : null });
  if (u.pathname === '/_act') { try { return json(res, 200, { ok: true, ...await ({ mollie: () => mollie.act(j), calcom: () => calcom.act(j), app: () => (j.what === 'examples' ? svc.examples(admin, acc(j.patient), (id) => mollie.act({ what: 'pay', id, to: 'paid' })) : svc.act(admin, j)) }[j.on] ?? (() => { throw new Error('action inconnue'); }))() }); } catch (e) { return json(res, 409, { error: cut(e.message, 400) }); } }
  return json(res, 404, { error: 'introuvable' });
}
/** Un vrai service, appelé par son nom: son simulateur répond. */
const HOSTS = (() => { try { return JSON.parse(process.env.SIM_HOSTS || '{}'); } catch { return {}; } })();
function asHost(req, res) {
  const to = HOSTS[String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '')]; if (!to) return json(res, 404, { error: 'service inconnu des simulateurs' });
  req.url = new URL(to).pathname.replace(/\/$/, '') + (req.url || '/'); return handle(req, res);
}
const guard = (f) => (req, res) => { Promise.resolve().then(() => f(req, res)).catch((e) => { if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }); res.end(String(e.message)); }); };
if (!process.env.SIM_NO_LISTEN) {
  createServer(guard(handle)).listen(PORT, '0.0.0.0');
  createServer(guard(forHub)).listen(BOX, '0.0.0.0');
  const { SIM_TLS_KEY: key, SIM_TLS_CERT: cert } = process.env;
  if (key && cert) createTls({ key, cert }, guard(asHost)).on('error', (e) => console.log(`HTTPS impossible : ${e.message}`)).listen(Number(process.env.SIM_TLS_PORT || 443), '0.0.0.0');
  smtp.listen(SMTP, '0.0.0.0', () => console.log('simulateurs prêts'));
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
}
