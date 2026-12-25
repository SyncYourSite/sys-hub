// Application d'essai du mode debug (démo et tests): un e-mail envoyé en SMTP, un service externe écrit en dur dans le code,
// et trois défauts volontaires (une erreur JavaScript, une API qui plante, un prix faux). Aucune dépendance.
import { createServer } from 'node:http';
import { connect } from 'node:net';

const E = process.env;
/** Envoi SMTP minimal: une commande après chaque réponse. */
const mail = (to, subject, html) => new Promise((ok, ko) => {
  const s = connect(Number(E.SMTP_PORT || 25), E.SMTP_HOST || '127.0.0.1');
  const q = ['EHLO boutique', `MAIL FROM:<${E.SMTP_FROM || 'boutique@exemple.test'}>`, `RCPT TO:<${to}>`, 'DATA',
    `From: Boutique <${E.SMTP_FROM || 'boutique@exemple.test'}>\r\nTo: ${to}\r\nSubject: =?utf-8?B?${Buffer.from(subject).toString('base64')}?=\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(html).toString('base64')}\r\n.`, 'QUIT'];
  s.setTimeout(5000, () => s.destroy(new Error('SMTP : pas de réponse'))); s.on('error', ko); s.on('close', () => ok());
  s.on('data', (d) => { for (const l of d.toString().split('\r\n')) if (/^[45]\d\d /.test(l)) return s.destroy(new Error(l)); else if (/^\d{3} /.test(l) && q.length) s.write(`${q.shift()}\r\n`); });
});
const page = (host) => `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Boutique de démo</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1f2430;background:#faf9f7}header{padding:18px 28px;border-bottom:1px solid #e7e3dc;display:flex;justify-content:space-between;background:#fff}
main{max-width:860px;margin:0 auto;padding:28px;display:grid;gap:26px}.p{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px}.p article{background:#fff;border:1px solid #e7e3dc;border-radius:12px;padding:16px}
button{font:inherit;border:0;border-radius:8px;background:#24543f;color:#fff;padding:9px 16px;cursor:pointer}button.alt{background:#e9e4da;color:#1f2430}input{font:inherit;padding:8px 10px;border:1px solid #cfc9bd;border-radius:8px;min-width:240px}form,.r{display:flex;gap:10px;flex-wrap:wrap;align-items:end}label{display:grid;gap:4px;font-size:14px}</style>
<header><b>Boutique de démo</b><span>Panier : <span id="n">0</span></span></header>
<main><h1>Soins et rendez-vous</h1><section class="p"><article><h3>Consultation</h3><p>30 minutes en visio</p><p><b>49,00 €</b></p><button id="add">Ajouter au panier</button></article><article><h3>Crème apaisante</h3><p>Tube de 50 ml</p><p><b>1200,00 €</b></p><button class="alt">Voir</button></article></section>
<section><h2>Réserver</h2><form id="f"><label>Adresse e-mail<input id="mail" type="email" required placeholder="toi@exemple.test"></label><button>Réserver</button></form><p id="msg" role="status"></p></section>
<section class="r"><button class="alt" id="vider">Vider le panier</button><button class="alt" id="promo">Appliquer le code promo</button><button class="alt" id="avis">Voir les avis</button><button class="alt" id="id">Vérifier mon identité</button></section></main>
<script>const $=(i)=>document.getElementById(i);let n=0;$('add').onclick=()=>{$('n').textContent=++n};
$('vider').onclick=()=>{if(confirm('Vider le panier ?')){$('n').textContent=n=0;$('vider').textContent='Panier vidé'}};
$('promo').onclick=()=>{const panier=undefined;panier.remise=10};
$('avis').onclick=async()=>{const r=await fetch('/api/avis');if(!r.ok)$('msg').textContent='Avis indisponibles.'};
$('id').onclick=async()=>{const r=await fetch('/api/identite',{method:'POST'});const j=await r.json();if(j.url)location.href=j.url};
$('f').onsubmit=async(e)=>{e.preventDefault();$('msg').textContent='Envoi…';const r=await fetch('/api/reserver',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:$('mail').value})});$('msg').textContent=r.ok?'Réservation confirmée, un e-mail vient de partir.':'La réservation a échoué.'};</script></html>`;
const body = async (q) => { let b = ''; for await (const c of q) b += c; return b; };
const send = (r, code, x, t = 'application/json; charset=utf-8') => { r.writeHead(code, { 'content-type': t }); r.end(typeof x === 'string' ? x : JSON.stringify(x)); };
createServer(async (q, r) => {
  const p = new URL(q.url, 'http://x').pathname; const base = `http://${q.headers.host}`;
  try {
    if (p === '/') return send(r, 200, page(base), 'text/html; charset=utf-8');
    if (p === '/confirmer') return send(r, 200, '<!doctype html><meta charset="utf-8"><title>Confirmée</title><h1>Réservation confirmée</h1><a href="/">Retour</a>', 'text/html; charset=utf-8');
    if (p === '/api/env') return send(r, 200, { couleur: E.COULEUR ?? null });          // les tests: une variable de la session
    if (p === '/api/reserver') { const { email } = JSON.parse(await body(q)); await mail(email, 'Ta réservation est confirmée', `<h1>Merci !</h1><p>Rendez-vous réservé.</p><p><a href="${base}/confirmer?code=1234">Confirmer ma réservation</a></p>`); console.log(`réservation envoyée à un client`); return send(r, 200, { ok: true }); }
    if (p === '/api/identite') {                                                            // adresse écrite en dur: détournée en mode debug
      const x = await fetch('https://verification.didit.me/v3/session/', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': E.DIDIT_API_KEY || '' }, body: JSON.stringify({ workflow_id: E.DIDIT_WORKFLOW_ID, vendor_data: 'client-1', callback: `${base}/` }) });
      const j = await x.json(); return send(r, 200, { url: j.url });
    }
    if (p === '/api/didit/webhooks') { const j = JSON.parse(await body(q)); console.log(`identité : ${j.status}`); return send(r, 200, { ok: true }); }
    if (p === '/api/avis') throw new Error('table « avis » introuvable');
    return send(r, 404, { erreur: 'introuvable' });
  } catch (e) { console.error(`ERROR ${p} ${e.stack}`); return send(r, 500, { erreur: 'erreur interne' }); }
}).listen(Number(E.PORT || 3000), E.HOST || '0.0.0.0', () => console.log(`boutique prête sur ${E.PORT || 3000}`));
