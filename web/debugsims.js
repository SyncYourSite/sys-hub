// Mode debug, onglets « Simulateurs » (boîte e-mail de test, paiements et ce que chaque clinique peut retirer, agenda, autres
// messages) et « Comptes » (comptes de démonstration). web/debug.js les affiche et leur passe k: { D, put, post, tryDo, pull, draw }.
import { S, $, h, fill, api, ago, clock, confirmDialog, copyText, draft, emptyState, labelFor } from './core.js';
import { icon } from './flow.js';

const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const money = (cents, cur = 'CHF') => { try { return new Intl.NumberFormat('fr-CH', { style: 'currency', currency: cur || 'CHF' }).format((cents || 0) / 100); } catch { return `${((cents || 0) / 100).toFixed(2)} ${cur}`; } };
const day = (t) => new Date(t).toLocaleString('fr-CH', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const SUBS = [['mail', 'E-mails', ['mail']], ['pay', 'Paiements', ['payments']], ['cal', 'Agenda', ['calcom']], ['other', 'Autres', ['whatsapp', 's3', 'didit']]];
const IBANS = [['CH93 0076 2011 6238 5295 7', 'Suisse, valide', true], ['DE89 3704 0044 0532 0130 00', 'Allemagne, valide', true], ['FR14 2004 1010 0505 0001 3M02 606', 'France, valide', true], ['CH93 0076 2011 6238 5295 8', 'Un chiffre faux : doit être refusé', false]];

// ───────────── e-mails lus: gardés pour la session de l'onglet ─────────────
const readKey = (id) => `dbg-read:${id}`;
const readSet = (id) => { try { return new Set(JSON.parse(sessionStorage.getItem(readKey(id)) || '[]')); } catch { return new Set(); } };
const markRead = (id, seqs) => { const s = readSet(id); for (const q of seqs) s.add(q); try { sessionStorage.setItem(readKey(id), JSON.stringify([...s])); } catch { /* stockage plein: l'e-mail reste « non lu » */ } };
const mails = (v) => v.box.filter((m) => m.kind === 'mail');
export const unread = (v) => { const r = readSet(v.id); return mails(v).filter((m) => !r.has(m.seq)).length; };

// ───────────── onglet « Simulateurs » ─────────────
let beat = 0;
export function simShell() { return h('div', { class: 'dbg-sim' }, h('div', { class: 'seg dbg-subs', role: 'group', 'aria-label': 'Simulateur', id: 'dbg-subs' }), h('div', { class: 'dbg-pane', id: 'dbg-pane' })); }
export function drawSims(v, k) {
  const d = k.D(); d.sub ||= 'mail'; const live = v.state === 'ready'; const wait = v.sim?.mollie?.payments.filter((p) => ['open', 'pending'].includes(p.status)).length ?? 0; const news = unread(v);
  // le hub ne lit l'état des simulateurs que si on les regarde: l'onglet ouvert le lui redit
  beat ||= setInterval(() => { if (S.tab === 'debug' && !document.hidden && ['sims', 'acc'].includes(d.tab) && d.view?.state === 'ready') void k.pull(); }, 20_000);
  k.put('#dbg-subs', [d.sub, wait, news], () => SUBS.map(([key, t]) => h('button', { 'data-key': `sub:${key}`, class: d.sub === key ? 'on' : '', 'aria-pressed': d.sub === key ? 'true' : 'false', onclick: () => { d.sub = key; if (key === 'mail') d.mail = null; k.draw(); } }, t,
    key === 'mail' && news ? h('span', { class: 'cnt', title: plural(news, 'non lu', 'non lus'), text: String(news) }) : key === 'pay' && wait ? h('span', { class: 'cnt attn', title: `${wait} à décider`, text: String(wait) }) : null)));
  const pane = $('#dbg-pane'); if (pane.dataset.sub !== d.sub) { pane.dataset.sub = d.sub; pane.dataset.sig = ''; fill(pane); pane.className = `dbg-pane p-${d.sub}`; }
  const used = SUBS.find((s) => s[0] === d.sub)[2].some((x) => v.sims.includes(x));
  if (!used) { k.put('#dbg-pane', ['off', d.sub], () => [emptyState('Pas simulé dans cette session', 'Ce service est réglé sur « Réel » : l\'application utilise tes variables. Choisis « Simulé » au prochain lancement pour le piloter ici.')]); return; }
  ({ mail: drawMail, pay: drawPay, cal: drawCal, other: drawOther })[d.sub](v, k, live);
}
const opener = (v, k) => (u, t) => h('button', { class: 'sm', title: u, disabled: v.state !== 'ready', onclick: () => openLink(v, k, u) }, icon('globe', 'xs'), t);
const openLink = (v, k, u) => k.tryDo(() => k.post(`/api/debug/${v.id}/open`, { url: u }), 'Ouvert dans le navigateur de test.');
const linkName = (u) => { try { const x = new URL(u); return `${x.pathname}${x.search}`.slice(0, 40) || '/'; } catch { return u.slice(0, 40); } };
/** Une action d'un simulateur; ok: ce que dit la confirmation (reçoit la réponse). */
const act = (v, k, body, ok) => k.tryDo(async () => { const r = await k.post(`/api/debug/${v.id}/sim`, body); if (ok) k.toast(typeof ok === 'function' ? ok(r) : ok); await k.pull(); return true; });
const btn = (v, key, text, run, cls = '') => h('button', { class: `sm ${cls}`.trim(), 'data-key': key, disabled: v.state !== 'ready', text, onclick: async (e) => { const b = e.currentTarget; b.disabled = true; await run(); if (b.isConnected) b.disabled = false; } });
async function reason(title, text) {
  const i = h('input', { maxlength: '200', placeholder: 'Ex. : le nom ne correspond pas', 'aria-label': 'Raison du refus' });
  return await confirmDialog({ title, text, ok: 'Refuser', danger: true, extra: h('label', { class: 'dbg-why-in' }, 'Raison du refus (facultatif)', i) }) ? { why: i.value.trim() || undefined } : null;
}

// ───────────── e-mails: une boîte de réception par destinataire ─────────────
const boxesOf = (m) => String(m.to || '').split(/[,;]/).map((x) => (/<([^>]+)>/.exec(x)?.[1] ?? x).trim().toLowerCase()).filter(Boolean);
function drawMail(v, k) {
  const d = k.D(); const el = $('#dbg-pane'); if (!$('#dbg-mb')) fill(el, h('div', { class: 'dbg-mbf', id: 'dbg-mbf' }), h('div', { class: 'dbg-mb', id: 'dbg-mb' }, h('div', { class: 'dbg-inbox', id: 'dbg-inbox' }), h('section', { class: 'dbg-letter', id: 'dbg-letter', 'aria-label': 'E-mail ouvert' })));
  const all = mails(v); const by = new Map(); for (const m of all) for (const a of boxesOf(m)) by.set(a, (by.get(a) || 0) + 1);
  if (d.mbox && !by.has(d.mbox)) d.mbox = ''; if (d.mail && !all.some((m) => m.seq === d.mail)) d.mail = null;
  const list = all.filter((m) => !d.mbox || boxesOf(m).includes(d.mbox)); const read = readSet(v.id); const news = list.filter((m) => !read.has(m.seq)).map((m) => m.seq);
  k.put('#dbg-mbf', [[...by], d.mbox, news.length], () => { if (!all.length) return [];
    const s = h('select', { id: 'dbg-mbox', onchange: (e) => { d.mbox = e.target.value; d.mail = null; k.draw(); } }, h('option', { value: '', text: `Toutes les boîtes (${all.length})` }), [...by].sort((a, b) => a[0].localeCompare(b[0])).map(([a, n]) => h('option', { value: a, selected: d.mbox === a, text: `${a} (${n})` })));
    return [labelFor('Boîte de', s), s, h('span', { class: 'grow' }), news.length ? h('button', { class: 'sm ghost', id: 'dbg-allread', onclick: () => { markRead(v.id, news); k.draw(); }, text: 'Tout marquer comme lu' }) : null]; });
  $('#dbg-mb').classList.toggle('open', !!d.mail); $('#dbg-mb').classList.toggle('none', !all.length);
  k.put('#dbg-inbox', [list.map((m) => m.seq), d.mail, news], () => (list.length ? h('ul', {}, list.map((m) => h('li', {}, h('button', { class: `dbg-row${news.includes(m.seq) ? ' new' : ''}${d.mail === m.seq ? ' on' : ''}`, 'data-key': `mail:${m.seq}`, 'aria-current': d.mail === m.seq ? 'true' : null, onclick: () => { d.mail = m.seq; markRead(v.id, [m.seq]); k.draw(); } },
    h('span', { class: 'r1' }, h('b', { text: m.to || '(sans destinataire)' }), h('time', { text: clock(m.ts).slice(0, 5) })), h('span', { class: 'r2' }, news.includes(m.seq) ? h('span', { class: 'sr-only', text: 'Non lu : ' }) : null, m.subject || '(sans objet)'), h('span', { class: 'r3', text: m.text || '' })))))
    : [emptyState('Aucun e-mail pour l\'instant', 'Chaque e-mail envoyé par l\'application arrive ici, jamais chez quelqu\'un. Crée un compte ou réserve pour en recevoir un.')]));
  drawLetter(v, k, all.find((m) => m.seq === d.mail));
}
function drawLetter(v, k, m) {
  const d = k.D(); const key = m && `${v.id}:${m.seq}`; d.letters ||= new Map(); const got = m && d.letters.get(key);
  if (m && (!got || (got.url && Date.now() - got.at > 540_000))) {        // l'adresse de la mise en page vaut dix minutes
    if (d.loading !== key) { d.loading = key; api(`/api/debug/${v.id}/mail/${m.seq}`, 'POST').then((r) => d.letters.set(key, { ...r, at: Date.now() }), (e) => d.letters.set(key, { text: '', url: null, err: e.message, at: Date.now() })).finally(() => { d.loading = null; k.draw(); }); }
  }
  k.put('#dbg-letter', [m?.seq, got?.url, got?.err, !!got, d.plain, v.state], () => {
    if (!m) return emptyState('Choisis un e-mail', '');
    const html = got?.url && !d.plain;
    return [h('div', { class: 'lh' }, h('button', { class: 'ghost sm dbg-back', id: 'dbg-mail-back', onclick: () => { const q = d.mail; d.mail = null; k.draw(); $(`[data-key="mail:${q}"]`)?.focus(); }, text: '← Retour' }), h('h3', { text: m.subject || '(sans objet)' }),
      h('dl', {}, h('dt', { text: 'De' }), h('dd', { text: m.from || '?' }), h('dt', { text: 'À' }), h('dd', { text: m.to || '?' }), h('dt', { text: 'Reçu' }), h('dd', { text: day(m.ts) }), m.files?.length ? [h('dt', { text: 'Joints' }), h('dd', { text: m.files.join(', ') })] : null),
      h('div', { class: 'acts' }, got?.url ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Affichage' }, [[false, 'Mise en page'], [true, 'Texte']].map(([p, t]) => h('button', { 'data-key': `plain:${p}`, class: !!d.plain === p ? 'on' : '', 'aria-pressed': !!d.plain === p ? 'true' : 'false', text: t, onclick: () => { d.plain = p; k.draw(); } }))) : null,
        (m.links || []).slice(0, 4).map((u) => opener(v, k)(u, linkName(u))))),
    !got ? h('p', { class: 'hint pad', text: 'Ouverture…' }) : got.err ? h('p', { class: 'hint pad', text: `Lecture impossible : ${got.err}` })
      : html ? h('iframe', { src: got.url, sandbox: 'allow-same-origin', title: `E-mail : ${m.subject || 'sans objet'}`, onload: (e) => follow(e.currentTarget, v, k) }) : h('p', { class: 'body', text: got.text || '(e-mail vide)' })]; });
}
/** Un lien cliqué dans l'e-mail s'ouvre dans le navigateur de test, comme pour la personne qui le reçoit. */
function follow(frame, v, k) {
  let doc = null; try { doc = frame.contentDocument; } catch { return; }
  doc?.addEventListener('click', (e) => { const a = e.target.closest?.('a[href]'); if (!a) return; e.preventDefault(); if (/^https?:/.test(a.href)) void openLink(v, k, a.href); }, true);
}

// ───────────── paiements: à décider, puis ce que chaque clinique a reçu et peut retirer ─────────────
const PAID = { open: ['à décider', 'wait'], pending: ['à décider', 'wait'], paid: ['payé', 'ok'], failed: ['refusé', 'bad'], canceled: ['annulé', ''], expired: ['expiré', ''], authorized: ['autorisé', 'ok'] };
const BANK = { VERIFIED: ['IBAN vérifié', 'ok'], PENDING: ['IBAN à vérifier', 'wait'], REJECTED: ['IBAN refusé', 'bad'] };
const DRAW = { PENDING: ['à valider', 'wait'], APPROVED: ['accepté', 'ok'], PROCESSING: ['en cours', 'wait'], PAID: ['versé', 'ok'], REJECTED: ['refusé', 'bad'], FAILED: ['échoué', 'bad'] };
const ORG = { ok: ['vérifié', 'ok'], wait: ['en attente', 'wait'], no: ['refusé', 'bad'] };
const bdg = (x) => h('span', { class: `bdg ${x?.[1] ?? ''}`.trim(), text: x?.[0] ?? '?' });
const told = (hook) => (/^2\d\d$/.test(String(hook ?? '')) ? 'l\'application est prévenue' : hook === null || hook === undefined ? 'application pas encore prévenue' : hook === 'aucune' ? 'l\'application n\'a pas demandé à être prévenue' : `l'application n'a pas compris (réponse ${hook})`);
const sum = (t, val, cls = '') => h('div', { class: cls }, h('dt', { text: t }), h('dd', { text: val }));
function drawPay(v, k) {
  const m = v.sim?.mollie, a = v.sim?.app;
  k.put('#dbg-pane', [m, a, v.state, v.accounts.length, k.D().logging, Math.floor(Date.now() / 60_000)], () => {
    if (v.state !== 'ready') return [emptyState('Session terminée', 'Les paiements simulés disparaissent avec l\'application.')]; if (!m) return [h('p', { class: 'hint pad', text: 'Lecture des paiements…' })];
    const wait = m.payments.filter((p) => ['open', 'pending'].includes(p.status)), done = m.payments.filter((p) => !wait.includes(p)); const clinics = a?.ok ? a.clinics : [];
    const acc = new Map(m.accounts.map((x) => [x.key, x])); const quiet = (c) => !acc.has(c.id) && !c.balance && !c.iban && !c.withdrawals.length; const alone = m.accounts.filter((x) => !clinics.some((c) => c.id === x.key));
    const why = a && !a.ok ? { wait: 'Le hub attend que l\'application contacte les simulateurs pour lire les portefeuilles.', none: 'Cette application n\'a pas de portefeuille par clinique que le hub sait lire. Tu vois ici ce que Mollie simulé a reçu.', account: 'Le hub n\'a pas trouvé de compte d\'administration de test : il ne peut pas lire les portefeuilles.', error: `Portefeuilles illisibles : ${a.text || 'erreur inconnue'}.` }[a.why] : null;
    return [wait.length ? h('section', {}, h('h3', { text: 'À décider' }), h('ul', { class: 'dbg-pays' }, wait.map((p) => pay(v, k, p)))) : null,
      h('section', {}, h('h3', { text: clinics.length ? 'Argent de chaque clinique' : 'Argent reçu' }), why ? h('p', { class: 'hint', text: why }) : null,
        clinics.filter((c) => !quiet(c)).sort((x, y) => Number(x.id) - Number(y.id)).map((c) => clinic(v, k, c, acc.get(c.id))), alone.map((x) => h('article', { class: 'dbg-clinic' }, h('header', {}, h('b', { text: x.key === 'main' ? 'Compte de l\'application' : `Compte ${x.key}` })), got(x))),
        !alone.length && clinics.every(quiet) ? h('p', { class: 'hint', text: 'Aucun paiement pour l\'instant. Réserve et paie dans l\'application : le paiement arrive ici, et tu décides s\'il passe.' }) : null,
        clinics.some(quiet) ? h('p', { class: 'hint', text: `Sans mouvement : ${clinics.filter(quiet).map((c) => c.name).join(', ')}.` }) : null),
      m.orgs.length ? h('section', {}, h('h3', { text: 'Comptes Mollie connectés' }), m.orgs.map((o) => org(v, k, o))) : null,
      h('section', {}, h('h3', { text: 'IBAN de test' }), h('p', { class: 'hint', text: 'À coller dans l\'application pour essayer la vérification.' }), h('ul', { class: 'dbg-ibans' }, IBANS.map(([x, t, ok]) => h('li', {}, h('span', { class: 'mono', text: x }), h('span', { class: `hint${ok ? '' : ' bad'}`, text: t }), h('button', { class: 'sm ghost', 'data-key': `iban:${x}`, 'aria-label': `Copier ${x}`, title: 'Copier', onclick: () => copyText(x) }, icon('copy', 'xs')))))),
      done.length ? h('section', {}, h('h3', { text: `Derniers paiements · ${done.length}` }), h('ul', { class: 'dbg-pays' }, done.slice(0, 40).map((p) => pay(v, k, p)))) : null]; });
}
const got = (x, cur) => h('dl', { class: 'sums' }, sum('Reçu', money(x?.received, cur)), sum('Remboursé', money(x?.refunded, cur)), sum('Frais Mollie', money(x?.fees, cur)), sum('Paiements', `${x?.paid ?? 0}${x?.waiting ? ` (+ ${x.waiting} à décider)` : ''}`));
function clinic(v, k, c, x) {
  const go = (what, id, ok, more = {}) => act(v, k, { on: 'app', what, id, ...more }, ok); const no = async (what, id, title, ok) => { const r = await reason(title, 'La clinique verra cette raison dans l\'application.'); if (r) await go(what, id, ok, r); };
  return h('article', { class: 'dbg-clinic', 'data-clinic': c.id }, h('header', {}, h('b', { text: c.name }), c.iban ? bdg(BANK[c.iban.state] ?? [c.iban.state, '']) : bdg(['pas d\'IBAN', ''])),
    h('div', { class: 'can' }, h('span', { text: 'Peut retirer' }), h('strong', { text: money(c.available, c.currency) }), c.iban?.state === 'VERIFIED' ? null : h('span', { class: 'hint', text: 'dès que son IBAN est vérifié' })), got(x, c.currency), h('dl', { class: 'sums' }, sum('Solde dans l\'application', money(c.balance, c.currency)), sum('Bloqué par un retrait', money(c.held, c.currency))),
    c.iban ? h('div', { class: 'line' }, h('span', {}, h('span', { class: 'mono', text: c.iban.value }), h('span', { class: 'hint', text: `${c.iban.holder}${c.iban.why ? ` · refusé : ${c.iban.why}` : ''}` })), c.iban.state === 'PENDING' ? [btn(v, `ibok:${c.id}`, 'Vérifier l\'IBAN', () => go('iban-ok', c.id, 'IBAN vérifié : la clinique peut demander un retrait.'), 'primary'), btn(v, `ibno:${c.id}`, 'Refuser', () => no('iban-no', c.id, 'Refuser cet IBAN ?', 'IBAN refusé.'))] : null) : null,
    c.withdrawals.map((w) => h('div', { class: 'line' }, h('span', {}, h('span', {}, `Retrait de ${money(w.amount, c.currency)} `, bdg(DRAW[w.state] ?? [w.state, ''])), h('span', { class: 'hint', text: `il y a ${ago(w.at)}${w.why ? ` · ${w.why}` : ''}` })), w.state === 'PENDING' ? [btn(v, `drok:${w.id}`, 'Accepter le retrait', () => go('draw-ok', w.id, 'Retrait versé (simulé).'), 'primary'), btn(v, `drno:${w.id}`, 'Refuser', () => no('draw-no', w.id, 'Refuser ce retrait ?', 'Retrait refusé : l\'argent reste disponible.'))] : null)),
    c.email && v.accounts.length ? h('div', { class: 'acts' }, use(v, k, c.email, 'Se connecter comme cette clinique')) : null);
}
function pay(v, k, p) {
  const to = (x, ok) => () => act(v, k, { on: 'mollie', what: 'pay', id: p.id, to: x }, (r) => `${ok} : ${told(r.hook)}.`); const left = p.amount - p.refunded;
  return h('li', { 'data-pay': p.id }, h('div', { class: 'top' }, h('b', { text: money(p.amount, p.currency) }), bdg(PAID[p.status] ?? [p.status, '']), p.refunded ? h('span', { class: 'bdg', text: `remboursé ${money(p.refunded, p.currency)}` }) : null, h('time', { text: clock(p.at).slice(0, 5) })), h('div', { text: p.text || p.kind }), h('div', { class: 'meta', text: [p.who, p.kind, p.status === 'paid' || p.hook ? told(p.hook) : ''].filter(Boolean).join(' · ') }),
    ['open', 'pending'].includes(p.status) ? h('div', { class: 'acts' }, btn(v, `ok:${p.id}`, 'Payer', to('paid', 'Payé'), 'primary'), btn(v, `ko:${p.id}`, 'Carte refusée', to('failed', 'Carte refusée')), btn(v, `ca:${p.id}`, 'Annuler', to('canceled', 'Annulé')), btn(v, `ex:${p.id}`, 'Expirer', to('expired', 'Expiré')))
      : p.status === 'paid' ? h('div', { class: 'acts' }, left > 0 ? btn(v, `rf:${p.id}`, 'Rembourser', async () => { if (await confirmDialog({ title: `Rembourser ${money(left, p.currency)} ?`, text: 'Comme si le remboursement était fait chez Mollie. L\'application est prévenue. Rien n\'est réel.', ok: 'Rembourser' })) await act(v, k, { on: 'mollie', what: 'refund', id: p.id }, 'Remboursé (simulé).'); }, 'ghost') : null,
        btn(v, `rs:${p.id}`, 'Prévenir à nouveau', () => act(v, k, { on: 'mollie', what: 'resend', id: p.id }, (r) => `Notification renvoyée : ${told(r.hook)}.`), 'ghost')) : null);
}
function org(v, k, o) {
  const st = (to) => () => act(v, k, { on: 'mollie', what: 'org', id: o.id, to }, 'Réponse de Mollie changée : recharge la page dans l\'application.');
  return h('article', { class: 'dbg-clinic' }, h('header', {}, h('b', { text: o.name }), bdg(ORG[o.status])), h('div', { class: 'line' }, h('span', {}, h('span', { class: 'mono', text: o.iban }), h('span', { class: 'hint', text: `${o.holder} · solde ${money(o.balance)}${o.paidOut ? ` · versé ${money(o.paidOut)}` : ''}` }))),
    h('div', { class: 'acts' }, [['ok', 'Vérifier'], ['wait', 'Mettre en attente'], ['no', 'Refuser']].filter(([x]) => x !== o.status).map(([x, t]) => btn(v, `org:${o.id}:${x}`, t, st(x))), o.balance > 0 ? btn(v, `po:${o.id}`, 'Verser sur l\'IBAN', () => act(v, k, { on: 'mollie', what: 'payout', id: o.id }, 'Versé sur l\'IBAN (simulé).')) : null));
}

// ───────────── agenda: rendez-vous créés dans Cal.com simulé ─────────────
const MODES = [['ok', 'Accepte', 'Chaque réservation est acceptée.'], ['email', 'Refuse l\'e-mail', 'Cal.com refuse l\'adresse du patient (domaine sans boîte e-mail). L\'application doit le dire, et ne pas garder l\'argent.'], ['busy', 'Créneau pris', 'Le créneau vient d\'être pris par quelqu\'un d\'autre.'], ['down', 'En panne', 'Cal.com ne répond plus.']];
const BOOK = { accepted: ['accepté', 'ok'], refused: ['refusé', 'bad'], cancelled: ['annulé', ''], pending: ['en attente', 'wait'] };
function drawCal(v, k) {
  const c = v.sim?.calcom; k.put('#dbg-pane', [c, v.state], () => {
    if (v.state !== 'ready') return [emptyState('Session terminée', 'Les rendez-vous simulés disparaissent avec l\'application.')]; if (!c) return [h('p', { class: 'hint pad', text: 'Lecture de l\'agenda…' })]; const mode = MODES.find((m) => m[0] === c.mode) ?? MODES[0];
    return [h('section', {}, h('h3', { text: 'Aux prochaines réservations, Cal.com…' }), h('div', { class: 'seg dbg-modes', role: 'group', 'aria-label': 'Réponse de Cal.com' }, MODES.map(([m, t]) => h('button', { 'data-key': `mode:${m}`, class: c.mode === m ? 'on' : '', 'aria-pressed': c.mode === m ? 'true' : 'false', text: t, onclick: () => act(v, k, { on: 'calcom', what: 'mode', to: m }) }))), h('p', { class: `hint${c.mode === 'ok' ? '' : ' attn'}`, role: 'status', text: mode[2] })),
      h('section', {}, h('h3', { text: `Rendez-vous${c.bookings.length ? ` · ${c.bookings.length}` : ''}` }), c.bookings.length ? h('ul', { class: 'dbg-pays' }, c.bookings.map((b) => h('li', {}, h('div', { class: 'top' }, h('b', { text: day(b.start) }), bdg(BOOK[b.status] ?? [b.status, ''])), h('div', { text: [b.name, b.email].filter(Boolean).join(' · ') }), h('div', { class: 'meta', text: [b.doctor ? `médecin n° ${b.doctor}` : '', b.why ? `raison : ${b.why}` : '', b.status === 'cancelled' && b.hook ? told(b.hook) : ''].filter(Boolean).join(' · ') }),
        b.status === 'accepted' ? h('div', { class: 'acts' }, btn(v, `bk:${b.uid}`, 'Annuler depuis Cal.com', () => act(v, k, { on: 'calcom', what: 'cancel', id: b.uid }, (r) => `Annulé dans Cal.com : ${told(r.hook)}.`), 'ghost')) : null)))
        : h('p', { class: 'hint', text: 'Aucun rendez-vous créé depuis le début de la session. Réserve dans l\'application : il apparaît ici, accepté ou refusé.' })),
      c.agendas.length ? h('section', {}, h('h3', { text: 'Agendas connectés' }), h('ul', { class: 'dbg-pays' }, c.agendas.map((x) => h('li', {}, h('b', { text: x.name }), h('div', { class: 'meta', text: x.email }))))) : null]; });
}

// ───────────── autres messages: WhatsApp, fichiers, vérifications d'identité ─────────────
const BOX = { whatsapp: ['comment', 'WhatsApp'], file: ['file', 'Fichier'], identity: ['shield', 'Identité'] };
function drawOther(v, k) {
  const l = v.box.filter((m) => BOX[m.kind]); const go = opener(v, k);
  k.put('#dbg-pane', [l, v.state], () => [l.length ? h('ul', { class: 'dbg-boxes' }, l.map((m) => { const [ic, t] = BOX[m.kind]; return h('li', { class: 'dbg-mail' }, h('div', { class: 'k' }, icon(ic, 'xs'), t, m.status ? h('span', { class: 'bdg', text: m.status }) : null, h('time', { text: clock(m.ts) })), h('div', { class: 't', text: m.name || (m.text || '').split('\n')[0] || '(sans titre)' }), m.to ? h('div', { class: 'meta', text: `à ${m.to}` }) : null,
    m.text && m.kind !== 'file' ? h('details', {}, h('summary', { text: 'Lire' }), h('p', { class: 'body', text: m.text })) : null, m.url ? h('div', { class: 'acts' }, go(m.url, m.kind === 'identity' ? 'Décider' : 'Afficher')) : null); }))
    : emptyState('Rien pour l\'instant', 'Un message WhatsApp, un fichier envoyé ou une vérification d\'identité apparaît ici. Rien ne part vers de vraies personnes.')]);
}

// ───────────── onglet « Comptes » ─────────────
/** Connecte le navigateur de test avec ce compte (son mot de passe reste au hub). */
const use = (v, k, email, text) => { const d = k.D(); const on = d.logging === email; return h('button', { class: 'sm', 'data-key': `use:${email}`, disabled: !!d.logging || v.state !== 'ready', text: on ? 'Connexion…' : text, onclick: async () => { d.logging = email; k.draw(); await k.tryDo(() => k.post(`/api/debug/${v.id}/login`, { email }), `Connecté avec ${email}.`); d.logging = null; k.draw(); } }); };
export function accShell(v) {
  const i = draft(`dbgacc:${v.id}`, h('input', { id: 'dbg-acc-mail', type: 'email', placeholder: 'patient2@mail.com', autocomplete: 'off', spellcheck: 'false' }));
  return h('div', { class: 'dbg-list' }, h('div', { id: 'dbg-accs' }), h('form', { class: 'dbg-acc-other', id: 'dbg-acc-other', hidden: true }, labelFor('Autre adresse des données de test', i), h('div', { class: 'dbg-in' }, i, h('button', { class: 'sm', type: 'submit', text: 'Utiliser' }))));
}
export function drawAccounts(v, k) {
  const d = k.D(); const l = v.accounts; const one = new Set(l.map((a) => a.pass)).size === 1; const more = (v.sim?.app?.clinics ?? []).filter((c) => c.email && !l.some((a) => a.email === c.email)); const f = $('#dbg-acc-other'); f.hidden = !l.length || v.state !== 'ready';
  f.onsubmit = async (e) => { e.preventDefault(); const m = $('#dbg-acc-mail').value.trim(); if (!m || d.logging) return; d.logging = m; k.draw(); await k.tryDo(() => k.post(`/api/debug/${v.id}/login`, { email: m }), `Connecté avec ${m}.`); d.logging = null; k.draw(); };
  const row = (email, role, pass) => h('li', {}, h('div', {}, h('b', { text: role }), h('span', { class: 'mono', text: email }), pass ? h('span', { class: 'hint', text: `mot de passe : ${pass}` }) : null), h('button', { class: 'sm ghost', 'data-key': `cp:${email}`, 'aria-label': `Copier ${email}`, title: 'Copier l\'adresse', onclick: () => copyText(email) }, icon('copy', 'xs')), use(v, k, email, 'Utiliser'));
  k.put('#dbg-accs', [l, more.map((c) => c.email), d.logging, v.state], () => (l.length ? [h('p', { class: 'hint', text: '« Utiliser » déconnecte le compte en cours et se connecte avec celui-ci dans le navigateur de test.' }), one ? h('p', { class: 'dbg-pass' }, 'Mot de passe de tous ces comptes : ', h('b', { class: 'mono', text: l[0].pass }), h('button', { class: 'sm ghost', 'aria-label': 'Copier le mot de passe', title: 'Copier', 'data-key': 'cp:pass', onclick: () => copyText(l[0].pass) }, icon('copy', 'xs'))) : null,
    h('ul', { class: 'dbg-accs' }, l.map((a) => row(a.email, a.role, one ? '' : a.pass))), more.length ? [h('h3', { text: 'Autres cliniques' }), h('ul', { class: 'dbg-accs' }, more.map((c) => row(c.email, c.name, '')))] : null]
    : [emptyState('Aucun compte de test trouvé', v.state === 'starting' ? 'Ils apparaissent quand l\'application a créé ses données de départ.' : 'Le hub les lit dans les journaux de l\'application, quand ses données de départ les annoncent (« Login : … », « Password : … »).')]));
}
