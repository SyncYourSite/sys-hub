// Faux Cal.com du mode debug: connexion d'un agenda, types de rendez-vous, horaires, créneaux et réservations. Une réservation
// peut être acceptée, ou refusée comme le vrai Cal.com le fait (adresse e-mail invalide, créneau pris, panne): c'est réglé dans
// le hub. Une application qui a déjà ses propres créneaux simulés (x-sim-path) les garde: seules les réservations passent ici.
import { createHmac, randomBytes } from 'node:crypto';

const MODES = {
  ok: null,
  email: [400, 'BAD_REQUEST', 'Attendee email is invalid: the domain of this email address cannot receive emails.'],
  busy: [400, 'BAD_REQUEST', "User either already has booking at this time or is not available"],
  down: [503, 'INTERNAL_SERVER_ERROR', 'Cal.com is temporarily unavailable.'],
};
const TZ = 'Europe/Zurich'; const MIN = 60_000;
/** Décalage du fuseau à cet instant, en minutes. */
const offset = (t, tz) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)])); return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000) / MIN); };
const wall = (day, hm, tz) => { const w = Date.parse(`${day}T${hm}:00Z`); const a = w - offset(w, tz) * MIN; return w - offset(a, tz) * MIN; };
const iso = (t, tz) => { const o = offset(t, tz); const a = Math.abs(o); return `${new Date(t + o * MIN).toISOString().slice(0, 19)}.000${o < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`; };
const zone = (z) => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return z; } catch { return TZ; } };

export function createCalcom({ add, svc, json, page, read, esc, cut, PUBLIC }) {
  const books = new Map(), users = new Map(), codes = new Map(); let mode = 'ok'; let nid = Math.floor(Date.now() / 1000);
  const cap = (m, n) => { while (m.size > n) m.delete(m.keys().next().value); };
  /** L'agenda de cette requête: un compte connecté ici, sinon le jeton que l'application s'est donné. */
  const userOf = (req) => {
    const t = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''); const m = /^cal_sim_(\d+)$/.exec(t); if (m && users.has(m[1])) return users.get(m[1]);
    const k = `t:${cut(t, 200)}`; if (!users.has(k)) { users.set(k, fresh(++nid, '', '', /(\d+)$/.exec(t)?.[1])); cap(users, 500); } return users.get(k);
  };
  const fresh = (id, name, email, ref) => ({ id, name, email, ref: ref ?? null, at: Date.now(), hooks: [], types: [], schedules: [{ id, name: 'Horaires (simulés)', isDefault: true, timeZone: TZ, availability: [{ days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], startTime: '09:00', endTime: '17:00' }], overrides: [] }] });
  const typeOf = (u, b = {}) => ({ id: ++nid, title: b.title ?? 'Consultation', slug: b.slug ?? 'consultation', lengthInMinutes: Number(b.lengthInMinutes ?? b.length) || 30, length: Number(b.lengthInMinutes ?? b.length) || 30, scheduleId: b.scheduleId ?? u.schedules[0]?.id ?? null, bookingFields: [], hidden: false });
  const day = { 0: 'sunday', 1: 'monday', 2: 'tuesday', 3: 'wednesday', 4: 'thursday', 5: 'friday', 6: 'saturday' };
  function slots(u, q) {
    const tz = zone(q.get('timeZone') || TZ); const len = u.types.find((t) => String(t.id) === q.get('eventTypeId'))?.lengthInMinutes ?? 30; const now = Date.now(); const out = {};
    const from = Date.parse(q.get('start') ?? '') || now; const to = Math.min(Date.parse(q.get('end') ?? '') || now + 14 * 86_400_000, from + 90 * 86_400_000); const busy = [...books.values()].filter((b) => b.user === u.id && b.status === 'accepted');
    for (let d = from; d <= to + 86_400_000; d += 86_400_000) {
      const date = new Date(d + offset(d, tz) * MIN).toISOString().slice(0, 10); if (out[date]) continue; const wd = day[new Date(`${date}T12:00Z`).getUTCDay()]; const l = [];
      for (const w of u.schedules[0]?.availability ?? []) if ((w.days ?? []).some((x) => (typeof x === 'number' ? day[x] : String(x).toLowerCase()) === wd))
        for (let t = wall(date, w.startTime, TZ), end = wall(date, w.endTime, TZ); t + len * MIN <= end; t += len * MIN) if (t > now && t >= from && t <= to && !busy.some((b) => t < b.end && t + len * MIN > b.start)) l.push({ start: iso(t, tz) });
      if (l.length) out[date] = l.sort((a, b) => (a.start < b.start ? -1 : 1));
    }
    return out;
  }
  const pub = (b) => ({ id: b.id, uid: b.uid, title: b.title, status: b.status, start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString(), startTime: new Date(b.start).toISOString(), endTime: new Date(b.end).toISOString(), eventTypeId: b.type, attendees: b.who ? [b.who] : [], metadata: b.meta ?? {} });
  const log = (b, status) => add({ kind: 'booking', ref: b.uid, status, name: iso(b.start, TZ).slice(0, 16).replace('T', ' à '), to: b.who?.email, text: cut([b.who?.name, b.refus].filter(Boolean).join(' : '), 300) });
  /** Prévient l'application comme Cal.com, si elle a enregistré une adresse de notification pour cet agenda. */
  async function notify(b, trigger, more = {}) {
    const u = [...users.values()].find((x) => x.id === b.user); const h = u?.hooks.filter((x) => x.active && x.triggers.includes(trigger)) ?? []; if (!h.length) { b.hook = 'aucune'; return b.hook; }
    const body = JSON.stringify({ triggerEvent: trigger, createdAt: new Date().toISOString(), payload: { ...pub(b), organizer: { name: u.name, email: u.email }, ...more } });
    for (const x of h) { const t = new URL(x.subscriberUrl); b.hook = await fetch(`${x.from ?? svc.any()}${t.pathname}${t.search}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cal-signature-256': createHmac('sha256', x.secret).update(body).digest('hex') }, body, signal: AbortSignal.timeout(20_000) }).then((r) => String(r.status), (e) => cut(e.cause?.code || e.message, 100)); }
    return b.hook;
  }
  async function v2(req, res, path, q) {
    const raw = await read(req, 500_000); let b = {}; try { b = JSON.parse(raw.toString() || '{}') ?? {}; } catch { /* corps vide */ }
    const m = req.method; const [a, id, sub] = path.split('/').filter(Boolean).map(decodeURIComponent); const ok = (data, code = 200) => json(res, code, { status: 'success', data }); const no = (code, name, message) => json(res, code, { status: 'error', timestamp: new Date().toISOString(), path: `/v2${path}`, error: { code: name, message, details: { message, error: name, statusCode: code } } });
    const mine = /^Bearer cal_sim_/i.test(String(req.headers.authorization ?? '')); const u = userOf(req);
    if (mode === 'down' && a !== 'me') return no(...MODES.down);
    if (a === 'bookings') {
      if (!id && m === 'GET') return ok([...books.values()].filter((x) => x.user === u.id && x.status !== 'refused').map(pub));
      if (!id && m === 'POST') {
        const start = Date.parse(b.start ?? b.startTime ?? ''); if (!start) return no(400, 'BAD_REQUEST', 'start must be a valid ISO 8601 date string'); const who = b.attendee ?? b.responses ?? null; const len = Number(b.lengthInMinutes) || u.types.find((t) => t.id === b.eventTypeId)?.lengthInMinutes || 30;
        const x = { id: ++nid, uid: `sim-${randomBytes(8).toString('hex')}`, title: `Rendez-vous${who?.name ? ` avec ${cut(who.name, 100)}` : ''}`, status: 'accepted', start, end: Date.parse(b.end ?? '') || start + len * MIN, type: b.eventTypeId ?? null, user: u.id, ref: u.ref, who: who && { name: cut(who.name, 200), email: cut(who.email, 300), timeZone: cut(who.timeZone, 60) || TZ, language: cut(who.language, 10) || 'fr' }, meta: b.metadata ?? {}, at: Date.now() };
        const bad = MODES[mode] ?? (who && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(who.email ?? '')) ? MODES.email : [...books.values()].some((y) => y.user === u.id && y.status === 'accepted' && x.start < y.end && x.end > y.start) ? MODES.busy : null);
        books.set(x.uid, x); cap(books, 500); if (bad) { x.status = 'refused'; x.refus = bad[2]; log(x, 'refusé'); return no(...bad); } log(x, 'accepté'); return ok(pub(x), 201);
      }
      const x = books.get(id) ?? [...books.values()].find((y) => String(y.id) === id); if (!x) return sub ? ok({ uid: id, status: sub === 'cancel' ? 'cancelled' : 'accepted', ...(sub === 'reschedule' && Date.parse(b.start) ? { uid: `sim-${randomBytes(8).toString('hex')}`, rescheduledFromUid: id, start: new Date(b.start).toISOString(), startTime: new Date(b.start).toISOString(), end: new Date(Date.parse(b.start) + 30 * MIN).toISOString() } : {}) }) : no(404, 'NOT_FOUND', `Booking with uid=${cut(id, 60)} was not found`);
      if (m === 'GET') return ok(pub(x)); if (sub === 'cancel') { x.status = 'cancelled'; x.refus = cut(b.cancellationReason, 200); log(x, 'annulé'); return ok(pub(x)); }
      if (sub === 'reschedule') { const start = Date.parse(b.start ?? ''); if (!start) return no(400, 'BAD_REQUEST', 'start must be a valid ISO 8601 date string'); x.status = 'cancelled'; const y = { ...x, id: ++nid, uid: `sim-${randomBytes(8).toString('hex')}`, status: 'accepted', start, end: start + (x.end - x.start), refus: '', at: Date.now() }; books.set(y.uid, y); log(y, 'déplacé'); return ok({ ...pub(y), rescheduledFromUid: x.uid }, 201); }
      return ok(pub(x));
    }
    // créneaux, horaires et types: l'application répond pour les agendas qu'elle simule déjà elle-même
    if (!mine && await svc.relay(req, res, raw)) return;
    if (a === 'me') return json(res, 200, { status: 'success', id: u.id, username: `agenda-${u.id}`, email: u.email, timeZone: TZ, data: { id: u.id, username: `agenda-${u.id}`, email: u.email || `agenda${u.id}@exemple.test`, name: u.name, timeZone: TZ, defaultScheduleId: u.schedules[0]?.id ?? null } });
    if (a === 'slots') return ok(slots(u, q));
    const store = { 'event-types': ['types', () => typeOf(u, b)], schedules: ['schedules', () => ({ id: ++nid, name: cut(b.name, 100) || 'Horaires', isDefault: !u.schedules.length, timeZone: b.timeZone ?? TZ, availability: b.availability ?? b.schedule ?? [], overrides: b.overrides ?? [] })], availabilities: ['schedules', () => ({ id: ++nid, name: 'Horaires', isDefault: false, timeZone: TZ, availability: b.schedule ?? [], overrides: [] })],
      webhooks: ['hooks', () => ({ id: `wh_${randomBytes(6).toString('hex')}`, subscriberUrl: cut(b.subscriberUrl, 2000), triggers: Array.isArray(b.triggers) ? b.triggers.map(String) : [], active: b.active !== false, secret: b.secret || randomBytes(16).toString('hex'), from: svc.of(req) })] }[a];
    if (store) {
      const l = u[store[0]]; const show = ({ from, ...x }) => x;
      if (!id) { if (m === 'POST') { const x = store[1](); if (a === 'webhooks') { try { new URL(x.subscriberUrl); } catch { return no(400, 'BAD_REQUEST', 'subscriberUrl must be a URL address'); } } l.push(x); return ok(show(x), 201); } return ok(l.map(show)); }
      const x = id === 'default' ? l[0] : l.find((y) => String(y.id) === id); if (!x) return no(404, 'NOT_FOUND', `${a} ${cut(id, 60)} was not found`);
      if (m === 'DELETE') { l.splice(l.indexOf(x), 1); return ok(show(x)); } if (m === 'PATCH' || m === 'PUT') { const { id: _i, ...more } = b; Object.assign(x, more); if (more.lengthInMinutes) x.length = more.lengthInMinutes; } return ok(show(x));
    }
    return ok(m === 'GET' && !id ? [] : {});
  }
  async function tokens(req, res, again) {
    const raw = (await read(req, 20_000)).toString(); let b; try { b = JSON.parse(raw); } catch { b = Object.fromEntries(new URLSearchParams(raw)); }
    const id = again || b.grant_type === 'refresh_token' ? /^refresh_sim_(\d+)$/.exec(b.refresh_token ?? '')?.[1] : codes.get(b.code); if (b.code) codes.delete(b.code); if (!id || !users.has(id)) return json(res, 400, { error: 'invalid_grant', error_description: 'Code ou jeton inconnu du simulateur (redémarré ?).' });
    return json(res, 200, { access_token: `cal_sim_${id}`, refresh_token: `refresh_sim_${id}`, token_type: 'bearer', expires_in: 86_400 });
  }
  async function connect(req, res, q) {
    const SIM = '<p class="sim">Simulateur Cal.com : aucun vrai agenda</p>'; const back = q.get('redirect_uri') ?? ''; if (!/^https?:\/\//.test(back)) return page(res, 'Connexion Cal.com', `${SIM}<h1>Lien incomplet</h1><p>L'application n'a pas donné d'adresse de retour. Relance la connexion depuis l'application.</p>`, 400);
    const go = (x) => { const u = new URL(back); for (const [k, v] of Object.entries(x)) u.searchParams.set(k, v); if (q.get('state')) u.searchParams.set('state', q.get('state')); res.writeHead(303, { location: u.href }); res.end(); };
    if (req.method === 'POST') {
      const f = new URLSearchParams((await read(req, 5000)).toString()); if (f.get('d') !== 'ok') return go({ error: 'access_denied' });
      const id = String(++nid); const u = fresh(Number(id), cut(f.get('name'), 120) || 'Agenda de test', cut(f.get('email'), 200) || `agenda${id}@exemple.test`); u.types.push(typeOf(u)); users.set(id, u); cap(users, 500); const code = randomBytes(16).toString('hex'); codes.set(code, id); cap(codes, 200);
      add({ kind: 'booking', ref: id, status: 'agenda connecté', name: `Agenda de ${u.name}`, text: '' }); return go({ code });
    }
    return page(res, 'Connexion Cal.com simulée', `${SIM}<h1>Connecter un agenda</h1><p>L'application demande l'accès à ton agenda Cal.com. L'agenda de test est libre du lundi au vendredi, de 9 h à 17 h.</p><form method="post"><label>Nom<input name="name" value="Agenda de test" autocomplete="off"></label><label>E-mail<input name="email" value="agenda@exemple.test" autocomplete="off"></label><button class="ok" name="d" value="ok">Autoriser</button><button name="d" value="no">Refuser</button></form>`);
  }
  return {
    http(req, res, path, q) {
      if (/^\/(api\/auth\/oauth\/token|v2\/auth\/oauth2\/token)$/.test(path)) return tokens(req, res, false);
      if (path.startsWith('/v2/')) return v2(req, res, path.slice(3), q);
      if (path === '/api/auth/oauth/refreshToken') return tokens(req, res, true);
      if (path === '/auth/oauth2/authorize') return connect(req, res, q);
      return page(res, 'Cal.com simulé', '<p class="sim">Simulateur Cal.com : aucun vrai agenda</p><h1>Cal.com simulé</h1><p>Les rendez-vous de cette session se voient dans le hub, onglet « Simulateurs », puis « Agenda ».</p>', 404);
    },
    state: () => ({ mode, bookings: [...books.values()].reverse().slice(0, 100).map((b) => ({ uid: b.uid, at: b.at, start: b.start, end: b.end, status: b.status, name: b.who?.name ?? '', email: b.who?.email ?? '', doctor: b.ref, why: b.refus ?? '', hook: b.hook ?? null })), agendas: [...users.values()].filter((u) => u.name).map((u) => ({ id: u.id, name: u.name, email: u.email })) }),
    async act(j) {
      if (j.what === 'mode') { if (!Object.hasOwn(MODES, j.to)) throw new Error('réglage inconnu'); mode = j.to; return {}; }
      const b = books.get(String(j.id)); if (!b) throw new Error('rendez-vous inconnu');
      if (j.what === 'cancel') { if (b.status !== 'accepted') throw new Error('ce rendez-vous n\'est plus actif'); b.status = 'cancelled'; b.refus = 'annulé par le médecin dans Cal.com'; log(b, 'annulé'); return { hook: await notify(b, 'BOOKING_CANCELLED', { cancellationReason: 'Annulé par le médecin (simulation)' }) }; }
      throw new Error('action inconnue');
    },
  };
}
