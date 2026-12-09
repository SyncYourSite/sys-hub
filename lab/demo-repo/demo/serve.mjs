// Serveur de démo (npm run demo): le site statique + une petite API remplie de données de démo, en mémoire.
// Le hub le lance pour la relecture humaine avec PORT et HOST (voir node/scripts/preview.sh).
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { join, normalize, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));            // Node 18 n'a pas import.meta.dirname
const root = join(here, '..');
const data = JSON.parse(readFileSync(join(here, 'data.json'), 'utf8'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/messages' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(data.messages)); }
  if (url.pathname === '/api/messages' && req.method === 'POST') {
    let body = ''; for await (const c of req) body += c;
    let m; try { m = JSON.parse(body); } catch { res.writeHead(400); return res.end('JSON invalide'); }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(m.email ?? ''))) { res.writeHead(422, { 'content-type': 'application/json' }); return res.end('{"error":"e-mail invalide"}'); }
    data.messages.push({ from: String(m.from ?? ''), email: m.email, text: String(m.text ?? '') });
    res.writeHead(201, { 'content-type': 'application/json' }); return res.end('{"ok":true}');
  }
  if (/(^|\/)\.(git|hub)(\/|$)|^\/demo\//.test(url.pathname)) { res.writeHead(404); return res.end('introuvable'); }
  let f = join(root, normalize(url.pathname)); if (!f.startsWith(root)) { res.writeHead(403); return res.end(); }
  try { if (statSync(f).isDirectory()) f = join(f, 'index.html'); res.writeHead(200, { 'content-type': TYPES[extname(f)] || 'application/octet-stream' }); res.end(readFileSync(f)); }
  catch { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('introuvable'); }
}).listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1', () => console.log(`démo sur http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 3000}`));
