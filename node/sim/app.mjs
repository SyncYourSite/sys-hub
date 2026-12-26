// Ce que les simulateurs savent de l'application testée: son adresse (chaque appel vient d'elle, avec x-sim-port), et, si elle a
// une API d'administration des portefeuilles (/api/system/…), le solde, l'IBAN et les retraits de chaque
// clinique, lus et décidés avec le compte d'administration de démonstration. Sans cette API, le hub ne montre que ses simulateurs.
const cut = (s, n) => String(s ?? '').slice(0, n);
const cents = (v) => Math.round(Number(v ?? 0) * 100) || 0;
const host = (req) => String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');

export function createApp() {
  const svcs = new Map(); const tokens = new Map(); let base = null, lastTry = 0, holdUntil = 0, cache = null, cacheAt = 0, busy = null;
  // un service PHP n'ajoute rien à ses appels: le port qu'il a dit (/_hello), sinon le service web de la pile (SIM_APPS: « app:8080 »)
  const said = new Map(); const web = /^([A-Za-z0-9][\w.-]*):([1-9]\d{0,4})(\s|$)/.exec(process.env.SIM_APPS ?? '');
  const of = (req) => {
    const h = host(req); let p = String(req.headers['x-sim-port'] ?? ''); if (!/^[1-9]\d{0,4}$/.test(p) || Number(p) > 65535) p = said.get(h) ?? '';
    return p ? `http://${h.includes(':') ? `[${h}]` : h}:${p}` : web ? `http://${web[1]}:${web[2]}` : null;
  };
  const seen = (req) => { const u = of(req); if (!u) return; if (req.headers['x-sim-port'] && u.endsWith(`:${req.headers['x-sim-port']}`)) { said.set(host(req), String(req.headers['x-sim-port'])); if (said.size > 20) said.delete(said.keys().next().value); } if (!svcs.has(u)) { svcs.set(u, Date.now()); lastTry = 0; if (svcs.size > 20) svcs.delete(svcs.keys().next().value); } };
  const any = () => base ?? [...svcs.keys()][0] ?? 'http://127.0.0.1:4000';
  const get = (url, o = {}) => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000), ...o });
  /** L'application a son propre simulateur (x-sim-path: le chemin d'origine): il répond à notre place. */
  async function relay(req, res, body) {
    const p = String(req.headers['x-sim-path'] ?? ''); const u = of(req); if (!u || !/^\/[^\s]{1,4000}$/.test(p) || p.startsWith('//')) return false;
    const h = {}; for (const k of ['authorization', 'content-type', 'cal-api-version', 'accept']) if (req.headers[k]) h[k] = req.headers[k];
    const r = await get(u + p, { method: req.method, headers: h, ...(body?.length && !['GET', 'HEAD'].includes(req.method) ? { body } : {}) }).catch(() => null); if (!r) return false;
    const b = Buffer.from(await r.arrayBuffer()); res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }); res.end(b); return true;
  }
  async function find() {
    if (base) return base; if (Date.now() - lastTry < 15_000) return null; lastTry = Date.now();
    for (const u of svcs.keys()) { const r = await get(`${u}/api/system/clinic-wallets?limit=1`).catch(() => null); await r?.body?.cancel().catch(() => {}); if (r && [200, 401, 403].includes(r.status)) return (base = u); }
    return null;
  }
  async function login(who) {
    const old = tokens.get(who.email); if (old) return old; if (Date.now() < holdUntil) throw new Error('connexion au compte de démonstration refusée, nouvel essai dans une minute');
    const r = await get(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: who.email, password: who.password }) }); const j = await r.json().catch(() => null); const t = j?.data?.token ?? j?.token;
    if (!r.ok || typeof t !== 'string') { holdUntil = Date.now() + 70_000; throw new Error(`le compte ${who.email} ne peut pas se connecter à l'application (${r.status})`); }
    if (tokens.size > 20) tokens.clear(); tokens.set(who.email, t); return t;
  }
  /** who: null pour une adresse publique. */
  async function api(who, method, path, body, again = true) {
    const t = who && await login(who); const r = await get(`${base}/api/${path}`, { method, headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (r.status === 401 && who && again) { tokens.delete(who.email); return api(who, method, path, body, false); }
    const j = await r.json().catch(() => null); if (!r.ok || j?.error === true) { const m = j?.message; throw new Error(`l'application répond : ${cut(Array.isArray(m) ? m.join(', ') : m || `erreur ${r.status}`, 300)}`); } return j?.data ?? j;
  }
  const call = (admin, method, path, body) => api(admin, method, `system/${path}`, body);
  async function load(admin) {
    if (!(await find())) return { ok: false, why: svcs.size ? 'none' : 'wait' }; if (!admin) return { ok: false, why: 'account' };
    try {
      const w = await call(admin, 'GET', 'clinic-wallets?page=1&limit=100'); const b = await call(admin, 'GET', 'bank-verification-requests?status=all&limit=100'); const r = await call(admin, 'GET', 'withdrawal-requests?limit=100');
      const bank = new Map((b.requests ?? []).map((x) => [x.clinicId, x])); const out = r.withdrawals ?? r.requests ?? [];
      return { ok: true, clinics: (w.wallets ?? []).map((c) => {
        const x = bank.get(c.clinicId); const l = out.filter((y) => (y.clinicId ?? y.clinic?.id) === c.clinicId); const held = l.filter((y) => ['PENDING', 'APPROVED', 'PROCESSING'].includes(y.status)).reduce((n, y) => n + cents(y.amount), 0); const bal = cents(c.balance);
        return { id: String(c.clinicId), name: cut(c.clinicName, 120), email: cut(c.email, 200), currency: cut(c.currency, 3) || 'CHF', balance: bal, held, available: Math.max(0, bal - held),
          iban: x?.bankIban ? { value: cut(x.bankIban, 40), holder: cut(x.bankBeneficiaryName, 120), state: cut(x.verificationStatus ?? x.bankVerificationStatus, 20), why: cut(x.rejectionReason ?? x.bankRejectionReason, 200) } : null,
          withdrawals: l.slice(0, 10).map((y) => ({ id: String(y.id), amount: cents(y.amount), state: cut(y.status, 20), at: Date.parse(y.createdAt ?? '') || 0, why: cut(y.rejectionReason, 200) })) }; }) };
    } catch (e) { return { ok: false, why: 'error', text: cut(e.message, 300) }; }
  }
  return {
    seen, of, any, relay,
    /** Lu au plus toutes les 4 secondes: l'application limite le nombre d'appels. */
    async wallets(admin) { if (cache && Date.now() - cacheAt < 4000) return cache; busy ??= load(admin).then((x) => { cache = x; cacheAt = Date.now(); return x; }).finally(() => { busy = null; }); return busy; },
    async act(admin, j) {
      if (!(await find())) throw new Error('cette application n\'a pas de portefeuille que le hub sait gérer'); if (!admin) throw new Error('aucun compte d\'administration de démonstration trouvé'); const id = String(j.id ?? ''); if (!/^\d{1,12}$/.test(id)) throw new Error('identifiant invalide');
      const why = cut(j.why, 300).trim() || 'Refusé pendant le test'; cache = null;
      const go = { 'iban-ok': [`clinics/${id}/bank-account/verify`], 'iban-no': [`clinics/${id}/bank-account/reject`, { rejectionReason: why }], 'draw-ok': [`withdrawal-requests/${id}/approve`, { transferReference: `TEST-${Date.now()}` }], 'draw-no': [`withdrawal-requests/${id}/reject`, { rejectionReason: why }] }[j.what];
      if (!go) throw new Error('action inconnue'); await call(admin, 'POST', ...go); cache = null; return {};
    },
    /** Quelques mouvements de départ, faits comme le feraient ces personnes: un patient réserve et paie dans trois cliniques; la
     *  première a un IBAN vérifié et demande un retrait, la deuxième attend la vérification du sien, la troisième n'en a pas. */
    async examples(admin, patient, pay) {
      if (!(await find())) throw new Error('le hub ne sait pas préparer d\'exemples pour cette application'); if (!admin || !patient) throw new Error('aucun compte de démonstration trouvé');
      const clinics = ((await load(admin)).clinics ?? []).sort((a, b) => Number(a.id) - Number(b.id)); const out = []; const why = []; cache = null;
      for (const c of clinics) {
        if (out.length >= 3) break;
        try {
          const list = (await api(null, 'GET', `public/clinics/${c.id}`)).services ?? []; const d = await api(null, 'GET', `public/doctors?clinicId=${c.id}`); const doc = (Array.isArray(d) ? d : d.doctors ?? [])[0]; if (!doc) continue;
          const free = Object.values((await api(null, 'GET', `calcom/availability/${doc.id}?clinicId=${c.id}`)).slots ?? {}).flat().filter((x) => !x.isBooked); let n = 0;
          for (const [i, sv] of list.filter((x) => Number(x.price) > 0).slice(0, 2).entries()) {
            const at = Date.parse(free[i * 3 + 1]?.start ?? ''); if (!at) break;
            const r = await api(patient, 'POST', 'patient/payments/create', { doctorId: doc.id, amount: Number(sv.price), serviceId: Number(sv.id), startTime: new Date(at).toISOString(), endTime: new Date(at + 1800_000).toISOString(), patientEmail: patient.email, patientName: 'Patient de démonstration' });
            await pay(String(r.molliePaymentId)); n++;
          }
          if (n) out.push(c);
        } catch (e) { why.push(`${c.name} : ${e.message}`); if (why.length > 2) break; }
      }
      if (!out.length) throw new Error(why[0] ?? 'aucune clinique avec un médecin et un service payant');
      const bank = (c, bankIban) => api({ email: c.email, password: admin.password }, 'PUT', 'clinic/wallet/bank-account', { bankIban, bankBeneficiaryName: c.name });
      try {
        await bank(out[0], 'CH93 0076 2011 6238 5295 7'); await call(admin, 'POST', `clinics/${out[0].id}/bank-account/verify`); await api({ email: out[0].email, password: admin.password }, 'POST', 'clinic/wallet/withdrawals', { amount: 50 });
        if (out[1]) await bank(out[1], 'DE89 3704 0044 0532 0130 00');
      } catch (e) { why.push(e.message); }
      cache = null; return { clinics: out.length, ...(why.length ? { why: cut(why.join(' ; '), 300) } : {}) };
    },
  };
}
