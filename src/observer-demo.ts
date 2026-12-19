// Démo de l'agent observateur: la relecture de la démo montre ce qu'il a « vu » pendant un test humain (erreur JavaScript
// au clic sur « Menu » sur mobile, POST /api/newsletter → 500, un signalement), avec des captures de l'onglet.
// Captures: une vraie image d'une page d'exemple si playwright-core et Chrome sont là (jamais obligatoires), sinon une
// maquette dessinée ici en PNG, sans dépendance.
import { existsSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import type { Hub } from './hub.ts';

const CHROME = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

/** Une image PNG (RVB) à partir de rectangles: assez pour une maquette de page lisible en miniature. */
export function wireframePng(w: number, h: number, bg: number, rects: Array<[number, number, number, number, number]>): Buffer {
  const px = Buffer.alloc(w * h * 3);
  const put = (x0: number, y0: number, rw: number, rh: number, c: number) => {
    for (let y = Math.max(0, y0); y < Math.min(h, y0 + rh); y++) for (let x = Math.max(0, x0); x < Math.min(w, x0 + rw); x++) {
      const i = (y * w + x) * 3; px[i] = (c >> 16) & 255; px[i + 1] = (c >> 8) & 255; px[i + 2] = c & 255;
    }
  };
  put(0, 0, w, h, bg); for (const r of rects) put(...r);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) px.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);   // filtre 0 par ligne
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function wireMobile() {
  const W = 390, H = 760;
  return wireframePng(W, H, 0xfaf7f2, [
    [0, 0, W, 64, 0x1f2937], [18, 22, 120, 20, 0xf59e0b], [300, 16, 74, 32, 0x374151], [312, 26, 50, 12, 0xe5e7eb],
    [18, 96, 300, 30, 0x111827], [18, 138, 250, 14, 0x9ca3af], [18, 160, 280, 14, 0x9ca3af],
    [18, 196, 150, 44, 0xb45309], [18, 270, 354, 200, 0xe7e0d6], [18, 490, 354, 14, 0x9ca3af], [18, 512, 300, 14, 0x9ca3af],
    [18, 560, 354, 150, 0xe7e0d6],
  ]);
}
function wireContact() {
  const W = 1280, H = 800;
  const f = (y: number, hh = 44): [number, number, number, number, number][] => [[360, y, 560, hh, 0xffffff], [360, y, 560, 2, 0xd1d5db], [360, y + hh - 2, 560, 2, 0xd1d5db], [360, y, 2, hh, 0xd1d5db], [918, y, 2, hh, 0xd1d5db]];
  return wireframePng(W, H, 0xfaf7f2, [
    [0, 0, W, 72, 0x1f2937], [40, 26, 150, 20, 0xf59e0b], [820, 28, 80, 14, 0x9ca3af], [920, 28, 80, 14, 0x9ca3af], [1020, 28, 80, 14, 0x9ca3af], [1120, 28, 90, 14, 0xffffff],
    [360, 120, 260, 36, 0x111827], [360, 172, 460, 14, 0x9ca3af],
    [360, 214, 80, 12, 0x374151], ...f(234), [360, 296, 80, 12, 0x374151], ...f(316), [360, 378, 100, 12, 0x374151], ...f(398, 150),
    [360, 572, 140, 46, 0xb45309],
  ]);
}

const PAGE_CSS = `*{box-sizing:border-box}body{margin:0;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#faf7f2;color:#1f2937}
header{display:flex;align-items:center;justify-content:space-between;padding:14px 20px;background:#1f2937;color:#fff}
.logo{font-weight:800;letter-spacing:.02em;color:#fbbf24}nav a{color:#e5e7eb;text-decoration:none;margin-left:22px}nav a.on{color:#fff;border-bottom:2px solid #fbbf24}
main{padding:28px 20px;max-width:640px;margin:0 auto}h1{font-size:30px;line-height:1.15;margin:8px 0 10px}p{color:#4b5563}
.btn{display:inline-block;background:#b45309;color:#fff;border:0;border-radius:8px;padding:12px 18px;font:inherit;font-weight:600}
.menu{background:#374151;color:#fff;border:2px solid #fbbf24;border-radius:8px;padding:6px 12px;font:inherit;font-size:14px}
.card{background:#ede6db;border-radius:12px;padding:18px;margin-top:18px}.card b{display:block;margin-bottom:4px}
label{display:block;font-weight:600;margin:14px 0 6px;font-size:14px}input,textarea{width:100%;border:1px solid #d1d5db;border-radius:8px;padding:10px 12px;font:inherit;background:#fff}
textarea{height:120px}`;
const MOBILE_HTML = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><style>${PAGE_CSS}</style></head><body>
<header><span class="logo">ATELIER LUMEN</span><button class="menu">☰ Menu</button></header>
<main><h1>Luminaires faits main</h1><p>Lampes en bois et en laiton, fabriquées à l'atelier et livrées partout en Suisse.</p>
<span class="btn">Voir les créations</span>
<div class="card"><b>Nouveautés de l'hiver</b>Trois suspensions en noyer, en série limitée.</div>
<div class="card"><b>Visiter l'atelier</b>Ouvert le samedi de 10 h à 16 h, sur rendez-vous.</div></main></body></html>`;
const CONTACT_HTML = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><style>${PAGE_CSS} main{max-width:600px}</style></head><body>
<header><span class="logo">ATELIER LUMEN</span><nav><a>Accueil</a><a>Créations</a><a>À propos</a><a class="on">Contact</a></nav></header>
<main><h1>Contact</h1><p>Une question, un devis ? Écris-nous, on répond sous 48 heures.</p>
<label>Nom</label><input value="Camille Martin"><label>E-mail</label><input value="camille@example.com">
<label>Message</label><textarea>Bonjour, je voudrais un devis pour deux suspensions en noyer.</textarea>
<p style="margin-top:18px"><span class="btn">Envoyer</span></p></main></body></html>`;

/** Deux vraies captures (mobile: le menu; bureau: le formulaire de contact) si Chrome et playwright-core sont là. */
async function realShots(): Promise<{ menu: Buffer; contact: Buffer } | null> {
  const exe = CHROME.find(p => p && existsSync(p)); if (!exe) return null;
  const mod = 'playwright-core';
  let pw: any; try { pw = await import(mod); } catch { return null; }
  const chromium = pw.chromium ?? pw.default?.chromium; if (!chromium) return null;
  let browser: any;
  try {
    browser = await Promise.race([chromium.launch({ executablePath: exe, args: ['--no-sandbox'] }), new Promise((_, no) => setTimeout(() => no(new Error('délai')), 15_000))]);
    const m = await browser.newPage({ viewport: { width: 390, height: 760 }, deviceScaleFactor: 2 });
    await m.setContent(MOBILE_HTML); const menu: Buffer = await m.screenshot({ type: 'jpeg', quality: 82 });
    const c = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await c.setContent(CONTACT_HTML); const contact: Buffer = await c.screenshot({ type: 'jpeg', quality: 82 });
    return { menu, contact };
  } catch { return null; } finally { await browser?.close().catch(() => {}); }
}
let cache: Promise<{ menu: Buffer; contact: Buffer }> | null = null;
const shots = () => (cache ??= realShots().then(r => r ?? { menu: wireMobile(), contact: wireContact() }));

/** Ce que l'observateur aurait vu pendant un test de la page contact (actions, problèmes, captures). */
export async function seedObserverDemo(hub: Hub, gateId: string, now = Date.now(), opts: { real?: boolean } = {}) {
  const o = hub.observer; const t = (s: number) => now - s * 1000;
  const click = (s: number, url: string, tag: string, text: string, sel: string, id = '') => ({ kind: 'action', type: 'click', t: t(s), url, tag, text, sel, id });
  const field = (s: number, url: string, name: string, itype: string, tag = 'input') => ({ kind: 'action', type: 'input', t: t(s), url, tag, name, itype });
  const menuErr = (s: number) => ({ kind: 'error', t: t(s), url: '/', message: 'Uncaught TypeError: Cannot read properties of null (reading \'classList\')', source: '/js/menu.js', line: 14, col: 22,
    stack: 'TypeError: Cannot read properties of null (reading \'classList\')\n    at toggleMenu (/js/menu.js:14:22)\n    at HTMLButtonElement.<anonymous> (/js/menu.js:27:5)' });
  const r1 = o.ingest(gateId, { events: [
    { kind: 'action', type: 'load', t: t(178), url: '/', to: '/' },
    click(170, '/', 'button', 'Menu', 'header > button#menu-toggle', 'menu-toggle'), { ...menuErr(169.6), cid: 'menu' },
    click(160, '/', 'button', 'Menu', 'header > button#menu-toggle', 'menu-toggle'), menuErr(159.7),
    click(148, '/', 'a', 'Contact', 'footer > nav.links > a'),
    { kind: 'action', type: 'load', t: t(147), url: '/contact.html', to: '/contact.html' },
    field(132, '/contact.html', 'nom', 'text'), field(121, '/contact.html', 'email', 'email'), field(104, '/contact.html', 'message', 'textarea', 'textarea'),
    click(92, '/contact.html', 'button', 'Envoyer', 'form#contact > button.btn'),
    { kind: 'action', type: 'submit', t: t(91.8), url: '/contact.html', tag: 'form', name: 'contact', id: 'contact', sel: 'main > form#contact', to: '/contact.html' },
  ] }, true);
  const rep = o.report(gateId, { text: 'Après l\'envoi du formulaire, aucun message ne confirme que le message est parti.\nJ\'attendais « Merci, on vous répond sous 48 heures » sous le bouton.', url: '/contact.html' }, t(80));
  o.ingest(gateId, { events: [
    click(64, '/contact.html', 'a', 'Accueil', 'header > nav > a'),
    { kind: 'action', type: 'load', t: t(63), url: '/', to: '/' },
    field(41, '/', 'email', 'email'),
    click(36, '/', 'button', 'S\'inscrire', 'form#newsletter > button'),
    { kind: 'action', type: 'submit', t: t(35.9), url: '/', tag: 'form', name: 'newsletter', id: 'newsletter', sel: 'footer > form#newsletter', to: '/api/newsletter' },
    { kind: 'request', t: t(35.2), url: '/', method: 'POST', path: '/api/newsletter', status: 500, ms: 412, via: 'fetch' },
  ] }, true);
  const img = opts.real === false ? { menu: wireMobile(), contact: wireContact() } : await shots();
  const menuId = r1.ids.menu?.id;
  if (menuId) o.saveShot(gateId, menuId, img.menu);
  o.saveShot(gateId, rep.id, img.contact);
  return { menu: menuId, report: rep.id };
}
