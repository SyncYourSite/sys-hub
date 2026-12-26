// Faux Mollie du mode debug: paiements, cartes enregistrées, remboursements, comptes connectés (Mollie Connect), soldes et
// virements. Aucun argent. Rien n'est décidé au hasard: chaque paiement attend le choix de la personne qui teste, sur sa page
// de paiement ou dans le hub, puis l'application reçoit la notification (webhook) comme de Mollie.
import { randomBytes } from 'node:crypto';

const cents = (v) => Math.round(Number(v ?? 0) * 100);
export const money = (c, currency = 'CHF') => ({ currency, value: (c / 100).toFixed(2) });
const sid = (p) => `${p}_sim${randomBytes(6).toString('hex')}`;
const link = (href, type = 'application/hal+json') => ({ href, type });
const API = 'https://api.mollie.com/v2';
const FINAL = ['paid', 'failed', 'canceled', 'expired'];
export const FR = { open: 'à décider', pending: 'à décider', paid: 'payé', failed: 'refusé', canceled: 'annulé', expired: 'expiré' };
class Refus extends Error { constructor(status, title, detail) { super(detail); this.status = status; this.title = title; } }
/** Un IBAN est-il bien formé ? (longueur suisse, clé de contrôle mod 97) */
export function ibanOk(v) {
  const s = String(v ?? '').replace(/\s+/g, '').toUpperCase(); if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s) || (/^(CH|LI)/.test(s) && s.length !== 21)) return false;
  let r = 0; for (const c of s.slice(4) + s.slice(0, 4)) for (const d of String(parseInt(c, 36))) r = (r * 10 + Number(d)) % 97; return r === 1;
}
export const TEST_IBAN = 'CH93 0076 2011 6238 5295 7';
/** Frais d'un paiement par carte (ordre de grandeur de Mollie en Suisse), pour que les écrans « net » aient quelque chose à montrer. */
const feeOf = (c) => Math.min(c, Math.round(c * 0.029) + 30);

export function createMollie({ add, svc, json, page, read, esc, cut, PUBLIC }) {
  const pays = new Map(), own = new Map(), custs = new Map(), cards = new Map(), refunds = new Map(), routes = new Map(), orgs = new Map(), codes = new Map(), idem = new Map();
  const cap = (m, n) => { while (m.size > n) m.delete(m.keys().next().value); };
  const list = (key, items) => ({ count: items.length, _embedded: { [key]: items }, _links: { self: null, previous: null, next: null, documentation: null } });
  const meta = (p) => { if (typeof p.metadata !== 'string') return p.metadata ?? {}; try { return JSON.parse(p.metadata) ?? {}; } catch { return {}; } };
  /** À qui va ce paiement: la clinique (boutique, marchand…) que l'application a écrite dans ses métadonnées. */
  const account = (p) => { const m = meta(p); const k = m.clinicId ?? m.shopId ?? m.merchantId ?? m.storeId ?? m.accountId; return k === undefined || k === null || k === '' ? 'main' : cut(k, 60); };
  const kind = (p) => (p.sequenceType === 'recurring' ? 'carte enregistrée' : p.sequenceType === 'first' ? (Number(p.amount?.value ?? p.amount) > 0 ? 'paiement, carte gardée' : 'enregistrement de carte') : 'paiement en ligne');
  const pay = (id) => { const p = pays.get(id); if (!p) throw new Refus(404, 'Not Found', `No payment exists with token ${id}.`); return p; };
  const refunded = (p, c) => { const done = cents(p.amountRefunded.value) + c; p.amountRefunded = money(done, p.amount.currency); p.amountRemaining = money(cents(p.amount.value) - done, p.amount.currency); };
  const log = (p, status) => add({ kind: 'payment', ref: p.id, status, name: `${p.amount.value} ${p.amount.currency}`, text: cut(p.description, 300) });

  function create(b, from) {
    const c = cents(b?.amount?.value); const cur = String(b?.amount?.currency ?? 'CHF').slice(0, 3).toUpperCase(); if (!(c > 0)) throw new Refus(422, 'Unprocessable Entity', 'The amount is invalid');
    const seq = ['first', 'recurring'].includes(b.sequenceType) ? b.sequenceType : 'oneoff'; const id = sid('tr');
    if (seq === 'recurring' && b.mandateId && (cards.get(b.customerId) ?? []).find((m) => m.id === b.mandateId)?.status === 'invalid') throw new Refus(422, 'Unprocessable Entity', 'The mandate is invalid');
    const p = { resource: 'payment', id, mode: 'test', createdAt: new Date().toISOString(), status: seq === 'recurring' ? 'pending' : 'open', isCancelable: true, amount: money(c, cur), amountRefunded: money(0, cur), amountRemaining: money(0, cur),
      description: String(b.description ?? ''), method: Array.isArray(b.method) ? b.method[0] ?? null : b.method ?? null, metadata: b.metadata ?? null, sequenceType: seq, redirectUrl: b.redirectUrl ?? null, cancelUrl: b.cancelUrl ?? null, webhookUrl: b.webhookUrl ?? null,
      customerId: b.customerId ?? null, mandateId: b.mandateId ?? null, profileId: b.profileId ?? 'pfl_simulateur', details: null,
      _links: { self: link(`${API}/payments/${id}`), dashboard: link(`${PUBLIC}/mollie/dashboard`, 'text/html'), ...(seq === 'recurring' ? {} : { checkout: link(`${PUBLIC}/mollie/checkout/${id}`, 'text/html') }) } };
    pays.set(id, p); own.set(id, { from, hook: null }); cap(pays, 1000); cap(own, 1000); log(p, 'à décider'); return p;
  }
  const newCard = (cid, holder) => {
    const m = { resource: 'mandate', id: sid('mdt'), status: 'valid', method: 'creditcard', details: { cardHolder: String(holder || 'Patient Démo'), cardNumber: String(1000 + Math.floor(Math.random() * 9000)), cardLabel: 'Visa', cardFingerprint: sid('fp'), cardExpiryDate: '2031-12-31' },
      mandateReference: null, signatureDate: new Date().toISOString().slice(0, 10), createdAt: new Date().toISOString(), _links: { self: link(`${API}/customers/${cid}/mandates`) } };
    cards.set(cid, [...(cards.get(cid) ?? []), m]); cap(cards, 500); return m;
  };
  function decide(id, outcome) {
    const p = pay(id); if (!FINAL.includes(outcome)) throw new Refus(422, 'Unprocessable Entity', `Unknown outcome ${outcome}`);
    if (FINAL.includes(p.status)) throw new Refus(422, 'Unprocessable Entity', `Payment ${id} is already ${p.status}.`);
    p.status = outcome; p.isCancelable = false; p.method ||= 'creditcard'; p[`${outcome}At`] = new Date().toISOString();
    if (outcome === 'paid') {
      p.amountRemaining = { ...p.amount }; p.details = { cardNumber: '4242', cardHolder: 'Patient Démo', cardLabel: 'Visa' };
      if (p.sequenceType === 'first' && p.customerId) { const m = newCard(p.customerId); p.mandateId = m.id; p.details = { ...m.details }; }
    } else if (outcome === 'failed') p.details = { failureReason: 'card_declined', failureMessage: 'La carte a été refusée (simulation).' };
    log(p, FR[outcome]); return p;
  }
  /** Notification à l'application: son adresse vient d'elle (elle nous appelle), le chemin vient de webhookUrl. */
  async function notify(p) {
    const o = own.get(p.id); if (!o) return null; if (!p.webhookUrl) { o.hook = 'aucune notification demandée'; return o.hook; }
    let path; try { const u = new URL(p.webhookUrl); path = u.pathname + u.search; } catch { o.hook = 'adresse de notification illisible'; return o.hook; }
    o.hook = await fetch(`${o.from ?? svc.any()}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ id: p.id }).toString(), signal: AbortSignal.timeout(20_000) }).then((r) => String(r.status), (e) => cut(e.cause?.code || e.message, 100));
    return o.hook;
  }
  function refund(id, b) {
    const p = pay(id); if (p.status !== 'paid') throw new Refus(422, 'Unprocessable Entity', `The payment ${id} is ${p.status} and cannot be refunded.`);
    const c = cents(b?.amount?.value ?? p.amountRemaining.value); if (!(c > 0) || c > cents(p.amountRemaining.value)) throw new Refus(422, 'Unprocessable Entity', `The amount is higher than the remaining ${p.amountRemaining.value}.`);
    refunded(p, c); const r = { resource: 'refund', id: sid('re'), amount: money(c, p.amount.currency), status: 'refunded', description: b?.description ?? '', metadata: b?.metadata ?? null, paymentId: id, createdAt: new Date().toISOString(), _links: { self: link(`${API}/payments/${id}/refunds`) } };
    const back = b?.reverseRouting === true ? (routes.get(id) ?? []).map((x) => ({ org: x.destination.organizationId, c: cents(x.amount.value) })) : (Array.isArray(b?.routingReversals) ? b.routingReversals : []).map((x) => ({ org: x?.source?.organizationId, c: cents(x?.amount?.value) }));
    for (const x of back) { const o = orgs.get(x.org); if (o) o.balance -= x.c; }
    refunds.set(id, [...(refunds.get(id) ?? []), r]); log(p, `remboursé ${r.amount.value}`); setTimeout(() => void notify(p), 1500).unref(); return r;
  }
  function route(id, b) {
    const p = pay(id); if (p.status !== 'paid') throw new Refus(422, 'Unprocessable Entity', `The payment ${id} is ${p.status}: a route needs a paid payment.`);
    const c = cents(b?.amount?.value); const o = orgs.get(b?.destination?.organizationId); if (!o) throw new Refus(422, 'Unprocessable Entity', 'The destination organization does not exist.');
    const done = (routes.get(id) ?? []).reduce((n, x) => n + cents(x.amount.value), 0); if (!(c > 0) || done + c > cents(p.amountRemaining.value)) throw new Refus(422, 'Unprocessable Entity', 'The routed amount is higher than the payment.');
    const r = { resource: 'route', id: sid('crt'), paymentId: id, amount: money(c, p.amount.currency), destination: { type: 'organization', organizationId: o.id }, description: b.description ?? '', createdAt: new Date().toISOString() };
    routes.set(id, [...(routes.get(id) ?? []), r]); o.balance += c; return r;
  }
  // ───────────── comptes connectés ─────────────
  const ORG = { ok: ['completed', 'vérifié'], wait: ['in-review', 'en cours de vérification'], no: ['needs-data', 'refusé'] };
  const orgOf = (req) => { const t = /access_sim_(org_[a-z0-9]+)/.exec(String(req.headers.authorization ?? '')); return (t && orgs.get(t[1])) || null; };
  const ok = (o) => !o || o.status === 'ok';
  function pay_out(o) { if (!ok(o)) throw new Refus(422, 'Unprocessable Entity', 'Compte pas encore vérifié : aucun virement possible.'); if (o.balance <= 0) throw new Refus(422, 'Unprocessable Entity', 'Rien à virer sur ce compte.');
    const s = { resource: 'settlement', id: sid('stl'), reference: `SIM.${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.${o.settled.length + 1}`, status: 'paidout', amount: money(o.balance), createdAt: new Date().toISOString(), settledAt: new Date().toISOString() }; o.settled.unshift(s); o.balance = 0; return s; }

  async function v2(req, res, path, q) {
    const raw = await read(req, 500_000); let b = {}; if (raw.length) { try { b = JSON.parse(raw.toString()); } catch { b = Object.fromEntries(new URLSearchParams(raw.toString())); } }
    const [a, id, sub, subId] = path.split('/').filter(Boolean).map(decodeURIComponent); const m = req.method; const org = orgOf(req); const key = req.headers['idempotency-key'] && `${m} ${path} ${req.headers['idempotency-key']}`;
    if (key && idem.has(key)) { const x = idem.get(key); return json(res, x[0], x[1]); }
    const done = (x, code = m === 'POST' ? 201 : 200) => { if (key) { idem.set(key, [code, x]); cap(idem, 500); } return json(res, code, x); };
    const none = () => { throw new Refus(404, 'Not Found', `The simulated Mollie does not offer ${m} /v2${path}`); };
    if (a === 'payments') {
      if (!id) return m === 'POST' ? done(create(b, svc.of(req))) : done(list('payments', [...pays.values()].reverse().slice(0, Math.min(250, Number(q.get('limit')) || 50))));
      if (!pays.has(id)) { if (await svc.relay(req, res, raw)) return; }        // paiement de démonstration, connu de l'application seule
      if (!sub) {
        if (m === 'GET') { const p = pay(id); const e = String(q.get('embed') ?? ''); return done({ ...p, ...(e ? { _embedded: { ...(e.includes('refunds') ? { refunds: refunds.get(id) ?? [] } : {}), ...(e.includes('routes') ? { routes: routes.get(id) ?? [] } : {}) } } : {}) }); }
        if (m === 'DELETE') { const p = decide(id, 'canceled'); void notify(p); return done(p); }
        if (m === 'PATCH') { const p = pay(id); for (const k of ['description', 'redirectUrl', 'cancelUrl', 'webhookUrl', 'metadata']) if (k in b) p[k] = b[k]; return done(p); }
      }
      if (sub === 'refunds') { pay(id); const l = refunds.get(id) ?? []; if (m === 'POST') return done(refund(id, b)); if (!subId) return done(list('refunds', l)); const r = l.find((x) => x.id === subId); if (r) return done(r); }
      if (sub === 'routes') { pay(id); return m === 'POST' ? done(route(id, b)) : done(list('routes', routes.get(id) ?? [])); }
      return none();
    }
    if (a === 'customers') {
      if (!id) { if (m !== 'POST') return done(list('customers', [...custs.values()].reverse().slice(0, 50))); const c = { resource: 'customer', id: sid('cst'), mode: 'test', name: b.name ?? null, email: b.email ?? null, locale: b.locale ?? null, metadata: b.metadata ?? null, createdAt: new Date().toISOString() }; custs.set(c.id, c); cap(custs, 1000); return done(c); }
      if (!sub) return done(custs.get(id) ?? { resource: 'customer', id, mode: 'test', name: null, email: null, metadata: null, createdAt: new Date().toISOString() });
      if (sub === 'payments' && m === 'POST') return done(create({ ...b, customerId: id }, svc.of(req)));
      if (sub === 'mandates') {
        const l = cards.get(id) ?? []; if (!subId) return m === 'POST' ? done(newCard(id, b.consumerName)) : done(list('mandates', l.filter((x) => x.status === 'valid')));
        const x = l.find((y) => y.id === subId); if (!x) throw new Refus(404, 'Not Found', `No mandate exists with token ${subId}.`); if (m === 'DELETE') { x.status = 'invalid'; res.writeHead(204); return res.end(); } return done(x);
      }
      return none();
    }
    if (a === 'client-links' && m === 'POST') {
      const n = randomBytes(8).toString('hex'); codes.set(`l${n}`, { name: cut(b.name, 120), email: cut(b.owner?.email, 200), holder: cut([b.owner?.givenName, b.owner?.familyName].filter(Boolean).join(' '), 120) }); cap(codes, 300);
      return done({ resource: 'client-link', id: `cl_${n}`, _links: { clientLink: link(`${PUBLIC}/mollie/oauth2/authorize?link=l${n}`, 'text/html') } });
    }
    if (a === 'organizations') { const o = id === 'me' ? org : orgs.get(id); return done({ resource: 'organization', id: o?.id ?? 'org_plateforme', name: o?.name ?? 'Plateforme (simulée)', email: o?.email ?? null, locale: 'fr_CH' }); }
    if (a === 'onboarding' && id === 'me') { if (m === 'POST') { res.writeHead(204); return res.end(); } return done({ resource: 'onboarding', name: org?.name ?? 'Plateforme (simulée)', status: org ? ORG[org.status][0] : 'completed', canReceivePayments: ok(org), canReceiveSettlements: ok(org), signedUpAt: org?.at ?? new Date().toISOString(), _links: { dashboard: link(`${PUBLIC}/mollie/dashboard`, 'text/html') } }); }
    if (a === 'capabilities') return done(list('capabilities', ['payments', 'settlements'].map((name) => ({ resource: 'capability', name, status: ok(org) ? 'enabled' : 'pending', requirements: [] }))));
    if (a === 'balances') {
      const paid = [...pays.values()].filter((p) => p.status === 'paid').reverse(); const free = org ? org.balance : paid.reduce((n, p) => n + cents(p.amountRemaining.value) - feeOf(cents(p.amount.value)), 0);
      if (sub === 'transactions') return done(list('balance_transactions', org ? [] : paid.slice(0, 250).map((p) => { const c = cents(p.amount.value), f = feeOf(c); return { resource: 'balance_transaction', id: `baltr_${p.id.slice(3)}`, type: 'payment', initialAmount: p.amount, resultAmount: money(c - f, p.amount.currency), deductions: money(-f, p.amount.currency), deductionDetails: { fees: money(-f, p.amount.currency) }, context: { paymentId: p.id }, createdAt: p.paidAt }; })));
      const x = { resource: 'balance', id: `bal_${(org?.id ?? 'org_plateforme').slice(4)}`, mode: 'test', currency: 'CHF', description: 'Solde simulé', status: 'active', transferFrequency: 'daily', transferThreshold: money(500), availableAmount: money(ok(org) ? free : 0), pendingAmount: money(ok(org) ? 0 : free), createdAt: new Date().toISOString() };
      return done(id ? x : list('balances', [x]));
    }
    if (a === 'settlements') return done(list('settlements', org?.settled ?? []));
    if (a === 'methods') return done(id ? { resource: 'method', id, status: 'activated' } : list('methods', ['creditcard', 'twint', 'paypal'].map((x) => ({ resource: 'method', id: x, description: x, status: 'activated' }))));
    if (a === 'profiles') { const x = { resource: 'profile', id: id && id !== 'me' ? id : 'pfl_simulateur', mode: 'test', name: 'Profil simulé', status: 'verified' }; return done(id ? x : list('profiles', [x])); }
    return none();
  }
  async function tokens(req, res) {
    if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    const b = new URLSearchParams((await read(req, 20_000)).toString()); const code = b.get('code'); const o = b.get('grant_type') === 'refresh_token' ? orgs.get(String(b.get('refresh_token')).replace(/^refresh_sim_/, '')) : orgs.get(codes.get(code)?.org);
    if (code) codes.delete(code); if (!o) return json(res, 400, { error: 'invalid_grant', error_description: 'Code ou jeton inconnu du simulateur (redémarré ?).' });
    return json(res, 200, { access_token: `access_sim_${o.id}`, refresh_token: `refresh_sim_${o.id}`, expires_in: 3600, token_type: 'bearer', scope: o.scope });
  }
  // ───────────── pages vues par la personne qui teste ─────────────
  const SIM = '<p class="sim">Simulateur Mollie : aucun argent réel</p>';
  async function checkout(req, res, id) {
    const p = pays.get(id); if (!p) return page(res, 'Paiement introuvable', `${SIM}<h1>Paiement introuvable</h1><p>Il a été perdu au redémarrage des simulateurs. Recommence depuis l'application.</p>`, 404);
    const back = p.redirectUrl && /^https?:\/\//.test(p.redirectUrl) ? p.redirectUrl : null;
    if (req.method === 'POST') {
      const d = new URLSearchParams((await read(req, 1000)).toString()).get('d'); if (FINAL.includes(d) && !FINAL.includes(p.status)) { decide(id, d); await notify(p); }
      const to = (d === 'canceled' && /^https?:\/\//.test(p.cancelUrl ?? '') && p.cancelUrl) || back; res.writeHead(303, { location: to ?? `${PUBLIC}/mollie/checkout/${id}` }); return res.end();
    }
    const head = `${SIM}<h1>${esc(p.amount.value)} ${esc(p.amount.currency)}</h1><p>${esc(p.description || kind(p))}</p>`;
    if (FINAL.includes(p.status)) return page(res, 'Paiement simulé', `${head}<p>Déjà décidé : <b>${esc(FR[p.status])}</b>.</p>${back ? `<p><a href="${esc(back)}">Retour à l'application</a></p>` : ''}`);
    return page(res, 'Paiement simulé', `${head}<p>Choisis ce qui arrive à ce paiement.</p><form method="post"><button class="ok" name="d" value="paid">Payer</button><button name="d" value="failed">Carte refusée</button><button name="d" value="canceled">Annuler</button><button name="d" value="expired">Laisser expirer</button></form>`);
  }
  async function connect(req, res, q) {
    const back = q.get('redirect_uri') ?? ''; const pre = codes.get(q.get('link')) ?? {}; if (!/^https?:\/\//.test(back)) return page(res, 'Connexion Mollie', `${SIM}<h1>Lien incomplet</h1><p>L'application n'a pas donné d'adresse de retour. Relance la connexion depuis l'application.</p>`, 400);
    const go = (x) => { const u = new URL(back); for (const [k, v] of Object.entries(x)) u.searchParams.set(k, v); if (q.get('state')) u.searchParams.set('state', q.get('state')); res.writeHead(303, { location: u.href }); res.end(); };
    let v = { name: pre.name || 'Clinique de test', holder: pre.holder || pre.name || 'Clinique de test', iban: TEST_IBAN }; let err = '';
    if (req.method === 'POST') {
      const f = new URLSearchParams((await read(req, 5000)).toString()); v = { name: cut(f.get('name'), 120) || v.name, holder: cut(f.get('holder'), 120), iban: cut(f.get('iban'), 50) };
      if (f.get('d') === 'deny') return go({ error: 'access_denied', error_description: 'The resource owner denied the request' });
      if (!Object.hasOwn(ORG, f.get('d') ?? '')) err = 'Choix inconnu.'; else if (!ibanOk(v.iban)) err = 'Cet IBAN est faux : vérifie les chiffres.'; else if (!v.holder.trim()) err = 'Écris le titulaire du compte.';
      else {
        const o = { id: `org_${randomBytes(5).toString('hex')}`, name: v.name, email: pre.email ?? null, iban: v.iban.replace(/\s+/g, ''), holder: v.holder, status: f.get('d'), balance: 0, settled: [], at: new Date().toISOString(), scope: cut(q.get('scope'), 1000) }; orgs.set(o.id, o); cap(orgs, 200);
        const code = `auth_${randomBytes(12).toString('hex')}`; codes.set(code, { org: o.id }); cap(codes, 300); add({ kind: 'payment', ref: o.id, status: `compte ${ORG[o.status][1]}`, name: `Compte Mollie : ${o.name}`, text: '' }); return go({ code });
      }
    }
    const inp = (n, l) => `<label>${l}<input name="${n}" value="${esc(v[n])}" autocomplete="off"></label>`;
    return page(res, 'Connexion Mollie simulée', `${SIM}<h1>Connecter un compte Mollie</h1><p>À la place de l'inscription Mollie : donne un nom et un IBAN de test, puis choisis la réponse de Mollie.</p>${err ? `<p class="err" role="alert">${esc(err)}</p>` : ''}<form method="post">${inp('name', 'Nom de la clinique')}${inp('holder', 'Titulaire du compte')}${inp('iban', 'IBAN')}<button class="ok" name="d" value="ok">Compte vérifié</button><button name="d" value="wait">Vérification en cours</button><button name="d" value="no">Refusé par Mollie</button><button name="d" value="deny" formnovalidate>Ne pas autoriser</button></form>`);
  }
  const view = (p) => { const c = cents(p.amount.value); return { id: p.id, at: Date.parse(p.createdAt), amount: c, currency: p.amount.currency, status: p.status, refunded: cents(p.amountRefunded.value), fee: p.status === 'paid' ? feeOf(c) : 0, kind: kind(p), text: cut(p.description, 200), account: account(p), who: cut(meta(p).patientName ?? meta(p).customerName ?? custs.get(p.customerId)?.name ?? '', 120), hook: own.get(p.id)?.hook ?? null }; };
  return {
    async http(req, res, path, q) {
      try {
        if (path.startsWith('/v2/')) return await v2(req, res, path.slice(3), q);
        if (path === '/oauth2/tokens') return await tokens(req, res);
        if (path === '/oauth2/authorize') return await connect(req, res, q);
        const c = /^\/checkout\/(tr_[a-z0-9]+)$/.exec(path); if (c) return await checkout(req, res, c[1]);
        return page(res, 'Mollie simulé', `${SIM}<h1>Mollie simulé</h1><p>Les paiements et les comptes de cette session se gèrent dans le hub, onglet « Simulateurs », puis « Paiements ».</p>`, path === '/dashboard' ? 200 : 404);
      } catch (e) { if (!(e instanceof Refus)) throw e; return json(res, e.status, { status: e.status, title: e.title, detail: e.message }); }
    },
    state() {
      const l = [...pays.values()].reverse().map(view); const acc = new Map();
      for (const p of l) { const a = acc.get(p.account) ?? { key: p.account, received: 0, refunded: 0, fees: 0, paid: 0, waiting: 0 }; if (p.status === 'paid') { a.received += p.amount; a.refunded += p.refunded; a.fees += p.fee; a.paid++; } else if (['open', 'pending'].includes(p.status)) a.waiting++; acc.set(p.account, a); }
      return { payments: l.slice(0, 80), accounts: [...acc.values()], orgs: [...orgs.values()].map((o) => ({ id: o.id, name: o.name, iban: o.iban, holder: o.holder, status: o.status, balance: o.balance, paidOut: o.settled.reduce((n, s) => n + cents(s.amount.value), 0) })) };
    },
    async act(j) {
      if (j.what === 'pay') { const p = decide(String(j.id), String(j.to)); return { hook: await notify(p) }; }
      if (j.what === 'refund') { refund(String(j.id), j.amount ? { amount: { value: Number(j.amount) / 100 } } : {}); return {}; }
      if (j.what === 'resend') { const p = pay(String(j.id)); return { hook: await notify(p) }; }
      const o = orgs.get(String(j.id)); if (!o) throw new Error('compte Mollie inconnu');
      if (j.what === 'org' && Object.hasOwn(ORG, j.to)) { o.status = j.to; return {}; }
      if (j.what === 'payout') { pay_out(o); return {}; }
      throw new Error('action inconnue');
    },
  };
}
