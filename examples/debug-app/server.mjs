// Application d'essai du mode debug (démo et tests): un e-mail envoyé en SMTP, un service externe écrit en dur dans le code,
// des comptes de démonstration, un paiement Mollie suivi d'un rendez-vous Cal.com, le portefeuille de deux cliniques (IBAN,
// retraits), et trois défauts volontaires (une erreur JavaScript, une API qui plante, un prix faux). Aucune dépendance.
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
<section class="r"><button class="alt" id="vider">Vider le panier</button><button class="alt" id="promo">Appliquer le code promo</button><button class="alt" id="avis">Voir les avis</button><button class="alt" id="id">Vérifier mon identité</button><button class="alt" id="payer">Payer la consultation</button><a id="agenda" href="https://app.cal.com/auth/oauth2/authorize?client_id=demo&redirect_uri=${encodeURIComponent(`${host}/agenda`)}&state=1">Connecter mon agenda</a> <a id="cnx" href="/login">Se connecter</a></section></main>
<script>const $=(i)=>document.getElementById(i);let n=0;$('add').onclick=()=>{$('n').textContent=++n};
$('vider').onclick=()=>{if(confirm('Vider le panier ?')){$('n').textContent=n=0;$('vider').textContent='Panier vidé'}};
$('promo').onclick=()=>{const panier=undefined;panier.remise=10};
$('avis').onclick=async()=>{const r=await fetch('/api/avis');if(!r.ok)$('msg').textContent='Avis indisponibles.'};
$('id').onclick=async()=>{const r=await fetch('/api/identite',{method:'POST'});const j=await r.json();if(j.url)location.href=j.url};
$('payer').onclick=async()=>{const r=await fetch('/api/payer',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({clinicId:1,amount:49,email:localStorage.qui||'patient@boutique.test'})});location.href=(await r.json()).data.checkoutUrl};if(localStorage.qui)$('cnx').textContent=localStorage.qui;
$('f').onsubmit=async(e)=>{e.preventDefault();$('msg').textContent='Envoi…';const r=await fetch('/api/reserver',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:$('mail').value})});$('msg').textContent=r.ok?'Réservation confirmée, un e-mail vient de partir.':'La réservation a échoué.'};</script></html>`;
const LOGIN = `<!doctype html><html lang="fr"><meta charset="utf-8"><title>Connexion</title><h1>Connexion</h1><form id="f"><label>E-mail <input type="email" name="email"></label><label>Mot de passe <input type="password" name="pass"></label><button>Entrer</button></form><p id="msg" role="alert"></p>
<script>document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();const [email,password]=[e.target.email.value,e.target.pass.value];const r=await fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,password})});if(!r.ok){document.getElementById('msg').textContent='Identifiants incorrects';return}localStorage.qui=email;location.href='/'}</script></html>`;

// ───────────── cliniques, portefeuilles et comptes: en mémoire, comme une base de test neuve ─────────────
const PASS = 'demo-1234'; const USERS = ['admin@boutique.test', 'clinic@boutique.test', 'patient@boutique.test', 'clinic2@boutique.test'];
const clinics = [1, 2].map((id) => ({ id, name: `Clinique ${['des Alpes', 'du Lac'][id - 1]}`, email: USERS[id === 1 ? 1 : 3], balance: 0, iban: null, holder: '', state: '', why: '' })); const draws = []; const seen = new Set();
const good = (v) => { const x = String(v).replace(/\s+/g, '').toUpperCase(); return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(x) && [...x.slice(4) + x.slice(0, 4)].reduce((n, c) => Number(`${n}${parseInt(c, 36)}`) % 97, 0) === 1 ? x : null; };
class No extends Error { constructor(code, m) { super(m); this.code = code; } }
const ok = (r, data) => send(r, 200, { error: false, data });
async function bank(q, r, p) {
  const who = USERS.find((u) => q.headers.authorization === `Bearer jeton-${u}`); const j = ['POST', 'PUT'].includes(q.method) ? JSON.parse(await body(q) || '{}') : {}; let m;
  if (p === '/api/auth/login') { if (!USERS.includes(j.email) || j.password !== PASS) throw new No(401, 'Identifiants incorrects'); return ok(r, { token: `jeton-${j.email}` }); }
  if ((m = /^\/api\/public\/clinics\/(\d+)$/.exec(p))) return ok(r, { id: Number(m[1]), services: [{ id: 1, name: 'Consultation', price: 49 }, { id: 2, name: 'Soin du visage', price: 120.5 }] });
  if (p === '/api/public/doctors') return ok(r, [{ id: Number(new URL(q.url, 'http://x').searchParams.get('clinicId')) * 10 }]);
  if (p.startsWith('/api/calcom/availability/')) return ok(r, { slots: { demain: [10, 11, 12, 13, 14, 15].map((h) => ({ start: new Date(new Date().setUTCHours(24 + h, 0, 0, 0)).toISOString(), isBooked: false })) } });
  if (p === '/api/payer' || p === '/api/patient/payments/create') {
    const x = await (await fetch('https://api.mollie.com/v2/payments', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${E.MOLLIE_API_KEY}` }, body: JSON.stringify({ amount: { currency: 'CHF', value: Number(j.amount).toFixed(2) }, description: 'Consultation', redirectUrl: `http://${q.headers.host}/`, webhookUrl: `http://${q.headers.host}/api/mollie/webhook`, metadata: { clinicId: String(j.clinicId ?? j.doctorId / 10), patientName: 'Patient de démo', email: j.email ?? j.patientEmail, start: j.startTime ?? new Date(new Date().setUTCHours(33, 0, 0, 0)).toISOString() } }) })).json();
    return ok(r, { molliePaymentId: x.id, checkoutUrl: x._links.checkout.href });
  }
  const mine = clinics.find((c) => c.email === who);
  if (mine && p === '/api/clinic/wallet/bank-account') { const iban = good(j.bankIban); if (!iban) throw new No(400, 'IBAN invalide'); Object.assign(mine, { iban, holder: j.bankBeneficiaryName, state: 'PENDING', why: '' }); return ok(r, {}); }
  if (mine && p === '/api/clinic/wallet/withdrawals') { if (mine.state !== 'VERIFIED') throw new No(400, 'IBAN pas encore vérifié'); draws.push({ id: draws.length + 1, clinicId: mine.id, amount: j.amount, status: 'PENDING', createdAt: new Date().toISOString() }); return ok(r, {}); }
  if (p.startsWith('/api/system/')) {
    if (who !== USERS[0]) throw new No(who ? 403 : 401, 'réservé à l\'administration'); const a = p.slice(12);
    if (a === 'clinic-wallets') return ok(r, { wallets: clinics.map((c) => ({ clinicId: c.id, clinicName: c.name, email: c.email, balance: c.balance, currency: 'CHF' })) });
    if (a === 'bank-verification-requests') return ok(r, { requests: clinics.filter((c) => c.iban).map((c) => ({ clinicId: c.id, bankIban: c.iban, bankBeneficiaryName: c.holder, verificationStatus: c.state, rejectionReason: c.why })) });
    if (a === 'withdrawal-requests') return ok(r, { withdrawals: [...draws].reverse() });
    if ((m = /^clinics\/(\d+)\/bank-account\/(verify|reject)$/.exec(a))) { const c = clinics.find((x) => x.id === Number(m[1])); if (!c?.iban) throw new No(400, 'aucun IBAN'); c.state = m[2] === 'verify' ? 'VERIFIED' : 'REJECTED'; c.why = j.rejectionReason ?? ''; return ok(r, {}); }
    if ((m = /^withdrawal-requests\/(\d+)\/(approve|reject)$/.exec(a))) { const w = draws.find((x) => x.id === Number(m[1])); if (w?.status !== 'PENDING') throw new No(400, 'retrait déjà traité'); w.status = m[2] === 'approve' ? 'PAID' : 'REJECTED'; w.rejectionReason = j.rejectionReason ?? null; if (w.status === 'PAID') clinics.find((c) => c.id === w.clinicId).balance -= w.amount; return ok(r, {}); }
  }
  return false;
}
/** Paiement confirmé: la clinique est créditée, le rendez-vous est créé dans Cal.com et le patient reçoit un e-mail. */
async function paid(id) {
  const x = await (await fetch(`https://api.mollie.com/v2/payments/${id}`)).json(); if (x.status !== 'paid' || seen.has(id)) return; seen.add(id); const md = x.metadata; clinics.find((c) => c.id === Number(md.clinicId)).balance += Number(x.amount.value);
  const b = await fetch('https://api.cal.com/v2/bookings', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer agenda-${md.clinicId}` }, body: JSON.stringify({ start: md.start, eventTypeId: 1, attendee: { name: md.patientName, email: md.email, timeZone: 'Europe/Zurich' } }) });
  await mail(md.email, b.ok ? 'Ton rendez-vous est confirmé' : 'Ton rendez-vous n\'a pas pu être créé', `<h1>${b.ok ? 'Rendez-vous confirmé' : 'Rendez-vous refusé'}</h1><p>${x.amount.value} CHF reçus.</p>`);
}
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
    if (p === '/login') return send(r, 200, LOGIN, 'text/html; charset=utf-8');
    if (p === '/agenda') return send(r, 200, '<!doctype html><meta charset="utf-8"><title>Agenda connecté</title><h1>Agenda connecté</h1><a href="/">Retour</a>', 'text/html; charset=utf-8');
    if (p === '/api/mollie/webhook') { await paid(new URLSearchParams(await body(q)).get('id')); return send(r, 200, { ok: true }); }
    if (p === '/api/avis') throw new Error('table « avis » introuvable');
    if (p.startsWith('/api/') && await bank(q, r, p) !== false) return;
    return send(r, 404, { erreur: 'introuvable' });
  } catch (e) { if (e instanceof No) return send(r, e.code, { error: true, message: e.message }); console.error(`ERROR ${p} ${e.stack}`); return send(r, 500, { erreur: 'erreur interne' }); }
}).listen(Number(E.PORT || 3000), E.HOST || '0.0.0.0', () => { console.log(`boutique prête sur ${E.PORT || 3000}`); console.log(`   Password:   ${PASS}`); console.log(`   Login: ${USERS.slice(0, 3).join(' | ')}`); });
