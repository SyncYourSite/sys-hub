// Page « Mode debug »: l'application complète d'une branche dans un navigateur partagé avec l'assistant, et à côté (ou dans une
// 2e fenêtre) le panneau: discussion, bugs à transformer en tâches, messages envoyés aux simulateurs, journaux.
// Le cadre du navigateur n'est construit qu'une fois par session: les mises à jour ne touchent qu'au reste.
import { S, $, h, fill, api, toast, ago, clock, confirmDialog, draft, emptyState, imagePicker, labelFor, thumbs, typing } from './core.js';
import { imagesReady } from './blocks.js';
import { icon } from './flow.js';
import { buildLog } from './buildlog.js';
import { shotButton } from './observer.js';

const D = () => (S.dbg ||= { project: '', info: null, id: null, view: null, tab: 'chat', open: new Set(), journal: 'all', url: null, win: null, form: null, at: 0, err: '' });
/** 2e fenêtre: /?panel=<session>#debug n'affiche que le panneau. */
export const PANEL = (() => { const p = new URLSearchParams(location.search).get('panel') || ''; return /^d_[0-9a-f]{12}$/.test(p) ? p : null; })();
if (PANEL) document.documentElement.classList.add('dbg-solo');

const LIVE = ['starting', 'ready'];
const DEVICES = [['desktop', 'Ordinateur', 'laptop'], ['ipad', 'iPad', 'layout'], ['iphone', 'iPhone', 'phone']];
const WATCH = [['always', 'En continu', 'Claude regarde l\'écran pendant que tu testes, et à chaque erreur. C\'est ce qui consomme le plus ton usage Claude.'], ['errors', 'À chaque erreur', 'Claude se réveille quand une nouvelle erreur apparaît. Usage modéré.'], ['asked', 'Sur demande', 'Claude n\'agit que quand tu lui écris. Le hub continue de relever les erreurs.']];
const MODELS = [['sonnet', 'Sonnet (rapide)'], ['opus', 'Opus (plus précis, plus lent)'], ['haiku', 'Haiku (le plus léger)'], ['', 'Celui de la machine']];
const KIND = { error: 'bolt', console: 'term', request: 'globe', slow: 'clock', container: 'box', down: 'box', found: 'agent', user: 'person' };
const BOX = { mail: ['doc', 'E-mail'], whatsapp: ['comment', 'WhatsApp'], file: ['file', 'Fichier'], identity: ['shield', 'Identité'] };
const ASKS = ['Que dois-je tester ensuite ?', 'Teste toi-même le parcours principal', 'Explique la dernière erreur', 'Vérifie cette page sur iPhone'];
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const post = (path, body = {}) => api(path, 'POST', body);
const tryDo = async (fn, ok) => { try { const r = await fn(); if (ok) toast(ok); return r ?? true; } catch (e) { toast(`Erreur : ${e.message}`); return null; } };

// ───────────── données ─────────────
async function loadInfo(force = false) {
  const d = D(); if (d.project !== S.project) Object.assign(d, { project: S.project, info: null, id: null, view: null, url: null, form: null, err: '' });
  if (!S.project || (!force && d.info && Date.now() - d.at < 15_000)) return;
  d.at = Date.now(); const p = S.project;
  try { const r = await api(`/api/debug/project/${encodeURIComponent(p)}`); if (d.project !== p) return; d.info = r; d.err = '';
    const live = r.sessions.find((s) => LIVE.includes(s.state)); if (live && !d.id) await loadView(live.id); }
  catch (e) { d.err = e.message; }
}
async function loadView(id) {
  const d = D(); d.id = id; const v = await api(`/api/debug/${id}${d.tab === 'journal' ? '?events=1' : ''}`); if (d.id !== id) return;
  const was = d.view && d.view.id === id ? d.view.state : null; d.view = v; if (was && was !== v.state) d.at = 0;
}
let pulling = false; let again = false;
async function pull() {
  if (pulling) { again = true; return; } pulling = true;
  try { do { again = false; const id = PANEL || D().id; if (id) await loadView(id); draw(); await new Promise((r) => setTimeout(r, 700)); } while (again); }
  catch (e) { D().err = e.message; draw(); } finally { pulling = false; }
}
/** Événement « debug » du hub: une session a changé. */
export function onDebug(id) { if (S.tab !== 'debug') { D().at = 0; return; } if ((PANEL || D().id) === id) void pull(); else { D().at = 0; void loadInfo().then(draw); } }
/** Ouvre la page sur le formulaire, avec cette branche (bouton de la relecture). */
export function openDebug(project, branch) {
  S.hooks.closeDrawer(); if (project && project !== S.project) S.hooks.switchProject(project);
  const d = D(); d.want = branch || null; d.at = 0; S.hooks.goTab('debug');
}

// ───────────── page ─────────────
export function renderDebugPage() {
  if (PANEL) { if (!$('#dbg')) { fill($('#main'), h('div', { class: 'dbg solo', id: 'dbg' }, panel())); void pull(); } draw(); return; }
  if (!$('#dbg')) { fill($('#main'), h('div', { class: 'dbg', id: 'dbg' })); D().shown = ''; }
  void loadInfo().then(draw); draw();
}
function draw() {
  if (S.tab !== 'debug' || !$('#dbg')) return; const d = D(); const el = $('#dbg');
  if (PANEL) { if (d.view) drawPanel(d.view); else if (d.err) fill($('#dbg-body'), emptyState('Session introuvable', d.err)); return; }
  const key = d.view && d.id ? `v:${d.id}` : `f:${d.project}:${d.info ? 1 : 0}:${d.err}`;
  if (d.shown !== key) { d.shown = key; if (d.view && d.id) buildSession(el, d.view); else buildForm(el); }
  if (d.view && d.id) drawSession(d.view); else drawPast();
}

// ───────────── formulaire de départ ─────────────
function formState(i) {
  const d = D(); if (!d.form) d.form = { branch: d.want || i.base, sims: new Set(i.sims.map((s) => s.id)), env: i.env.map((e) => ({ ...e, saved: true, value: null })), watch: 'always', model: 'sonnet', control: true };
  if (d.want) { d.form.branch = d.want; d.want = null; } return d.form;
}
function buildForm(el) {
  const d = D(); const i = d.info && d.info.setup;
  const head = h('div', { class: 'page-head' }, h('h2', { text: 'Mode debug' }), h('p', { class: 'sub', text: 'Teste l\'application complète, du début à la fin, avec un assistant à côté. Les services simulés n\'envoient rien à de vraies personnes.' }));
  if (!S.project) { fill(el, h('div', { class: 'page dbg-form' }, head, emptyState('Aucun projet', 'Ajoute d\'abord un projet.'))); return; }
  if (!i) { fill(el, h('div', { class: 'page dbg-form' }, head, d.err ? emptyState('Le mode debug n\'a pas pu se charger', d.err) : h('p', { class: 'hint', text: 'Chargement…' }))); return; }
  const f = formState(i);
  const branches = [...new Set([i.base, ...((S.tasks && S.tasks.project === S.project && S.tasks.items) || []).filter((t) => t.branch && t.status !== 'done').map((t) => t.branch)])].filter(Boolean);
  const branch = h('input', { id: 'dbg-branch', list: 'dbg-branches', value: f.branch, spellcheck: 'false', autocomplete: 'off', oninput: (e) => { f.branch = e.target.value.trim(); } });
  const seg = (name, list, get, set) => { const box = h('div', { class: 'seg', role: 'group', 'aria-label': name }); const paint = () => fill(box, list.map(([v, t]) => h('button', { type: 'button', 'data-key': `${name}:${v}`, class: get() === v ? 'on' : '', 'aria-pressed': get() === v ? 'true' : 'false', text: t, onclick: () => { set(v); paint(); } }))); paint(); return box; };
  const why = h('p', { class: 'hint', id: 'dbg-watch-why' }); const sayWhy = () => { why.textContent = WATCH.find((w) => w[0] === f.watch)[2]; }; sayWhy();
  const go = h('button', { class: 'primary dbg-go', id: 'dbg-start', disabled: !!i.missing, onclick: () => start(go) }, icon('play', 'xs'), 'Lancer le mode debug');
  fill(el, h('div', { class: 'page dbg-form' }, head,
    i.missing ? h('div', { class: 'dbg-miss', role: 'status' }, h('span', { text: i.missing }), h('button', { onclick: () => S.hooks.goTab(/Infrastructure/.test(i.missing) ? 'infra' : 'settings'), text: /Infrastructure/.test(i.missing) ? 'Ouvrir Infrastructure' : 'Ouvrir les réglages' })) : null,
    h('section', { class: 'dbg-card' }, h('h3', { text: 'Ce que tu testes' }), h('div', { class: 'dbg-f' }, labelFor('Branche', branch), branch, h('datalist', { id: 'dbg-branches' }, branches.map((b) => h('option', { value: b })))),
      i.target ? h('p', { class: 'hint', text: `L'application tourne dans des conteneurs sur ${i.target.host}, construits par ${i.target.node}. Le premier démarrage peut prendre plusieurs minutes.` }) : null),
    h('section', { class: 'dbg-card' }, h('h3', { text: 'Services externes' }), h('p', { class: 'hint', text: 'Simulé : le hub joue le rôle du service, et tu vois ce qui est envoyé. Réel : l\'application utilise les variables ci-dessous, avec tes clés de test.' }),
      h('ul', { class: 'dbg-sims' }, i.sims.map((s) => h('li', {}, h('div', {}, h('b', { text: s.label }), h('span', { class: 'hint', text: s.what })), seg(s.label, [['sim', 'Simulé'], ['real', 'Réel']], () => (f.sims.has(s.id) ? 'sim' : 'real'), (v) => { if (v === 'sim') f.sims.add(s.id); else f.sims.delete(s.id); }))))),
    h('section', { class: 'dbg-card' }, h('h3', { text: 'Variables ENV' }), h('p', { class: 'hint', text: 'Données à l\'application à la place des valeurs habituelles, seulement en mode debug. Mets seulement des clés de test. Le hub les garde pour tes prochaines sessions et ne les réaffiche jamais.' }), h('div', { id: 'dbg-env' })),
    h('section', { class: 'dbg-card' }, h('h3', { text: 'Assistant' }), h('div', { class: 'dbg-f' }, h('span', { class: 'lbl', text: 'Surveillance' }), seg('Surveillance', WATCH.map((w) => [w[0], w[1]]), () => f.watch, (v) => { f.watch = v; sayWhy(); })), why,
      (() => { const m = h('select', { id: 'dbg-model', onchange: (e) => { f.model = e.target.value; } }, MODELS.map(([v, t]) => h('option', { value: v, selected: f.model === v, text: t }))); return h('div', { class: 'dbg-f' }, labelFor('Modèle', m), m); })(),
      h('label', { class: 'dbg-ck' }, h('input', { type: 'checkbox', id: 'dbg-control', checked: f.control, onchange: (e) => { f.control = e.target.checked; } }), h('span', { text: 'Quand je lui demande, l\'assistant peut prendre le contrôle du navigateur de test' }))),
    h('div', { class: 'dbg-actions' }, go), h('div', { id: 'dbg-past' })));
  drawEnv(i);
}
function drawEnv(i) {
  const f = D().form; const box = $('#dbg-env'); if (!box) return;
  fill(box, f.env.map((e, n) => h('div', { class: 'dbg-env' },
    h('select', { 'aria-label': 'Service', 'data-key': `env-s${n}`, disabled: !!e.saved, onchange: (x) => { e.service = x.target.value; } }, [['*', 'Tous les services'], ...i.services.map((s) => [s, s])].concat(e.service !== '*' && !i.services.includes(e.service) ? [[e.service, e.service]] : []).map(([v, t]) => h('option', { value: v, selected: e.service === v, text: t }))),
    h('input', { 'aria-label': 'Nom de la variable', 'data-key': `env-n${n}`, placeholder: 'MOLLIE_API_KEY', value: e.name, disabled: !!e.saved, spellcheck: 'false', autocomplete: 'off', oninput: (x) => { e.name = x.target.value.trim(); } }),
    h('input', { 'aria-label': `Valeur de ${e.name || 'la variable'}`, 'data-key': `env-v${n}`, type: 'password', autocomplete: 'new-password', placeholder: e.saved ? 'enregistrée, écris pour la remplacer' : 'valeur', value: e.value || '', oninput: (x) => { e.value = x.target.value || (e.saved ? null : ''); } }),
    h('button', { class: 'ghost', type: 'button', 'data-key': `env-x${n}`, 'aria-label': `Retirer ${e.name || 'cette variable'}`, onclick: () => { f.env.splice(n, 1); drawEnv(i); } }, icon('x', 'xs')))),
  h('button', { class: 'sm', type: 'button', id: 'dbg-env-add', onclick: () => { f.env.push({ service: '*', name: '', value: '' }); drawEnv(i); $('#dbg-env').querySelector(`[data-key="env-n${f.env.length - 1}"]`)?.focus(); } }, icon('plus', 'xs'), 'Ajouter une variable'));
}
async function start(btn) {
  const d = D(); const f = d.form; btn.disabled = true; const p = encodeURIComponent(S.project);
  const ok = await tryDo(async () => {
    const r0 = await api(`/api/debug/project/${p}/env`, 'PUT', { env: f.env.filter((e) => e.name).map((e) => ({ service: e.service, name: e.name, ...(e.value === null ? {} : { value: e.value }) })) });
    f.env = r0.env.map((e) => ({ ...e, saved: true, value: null }));
    const r = await post(`/api/debug/project/${p}`, { branch: f.branch, sims: [...f.sims], watch: f.watch, model: f.model, control: f.control }); d.tab = 'chat'; await loadView(r.id);
  });
  btn.disabled = false; if (ok) draw();
}
function drawPast() {
  const box = $('#dbg-past'); const l = (D().info && D().info.sessions) || []; if (!box) return; const sig = JSON.stringify(l); if (box.dataset.sig === sig) return; box.dataset.sig = sig;
  fill(box, l.length ? [h('h3', { text: 'Sessions précédentes' }), h('ul', { class: 'dbg-past' }, l.map((s) => h('li', {}, h('button', { 'data-key': `past:${s.id}`, onclick: async () => { if (await tryDo(() => loadView(s.id))) draw(); } },
    h('b', { text: s.branch }), h('span', { class: 'muted', text: `il y a ${ago(s.createdAt)}` }), h('span', { class: 'grow' }), h('span', { class: `bdg${s.state === 'failed' ? ' bad' : LIVE.includes(s.state) ? ' ok' : ''}`, text: s.state === 'failed' ? 'échec' : LIVE.includes(s.state) ? 'en marche' : 'terminée' }), h('span', { class: 'bdg', text: plural(s.items, 'bug', 'bugs') })))))] : []);
}

// ───────────── session: navigateur à gauche, panneau à droite ─────────────
function buildSession(el) {
  const d = D(); d.url = null;
  fill(el, h('div', { class: 'dbg-bar', id: 'dbg-bar' }), h('div', { class: 'dbg-split', id: 'dbg-split' }, h('div', { class: 'dbg-screen', id: 'dbg-screen' }), panel()));
}
const detached = () => { const w = D().win; if (w && w.closed) D().win = null; return !!D().win; };
function detach(v) {
  const w = window.open(`/?panel=${v.id}#debug`, `syshub-${v.id}`, 'popup,width=480,height=920');     // sans noopener: la fenêtre reçoit le jeton de cet onglet
  if (!w) { toast('Ton navigateur a bloqué la 2e fenêtre : autorise les fenêtres de ce site.'); return; }
  D().win = w; draw(); const t = setInterval(() => { if (!detached()) { clearInterval(t); draw(); } }, 700);
}
function drawSession(v) {
  const live = LIVE.includes(v.state); const out = detached();
  $('#dbg-split').classList.toggle('full', out);
  const bad = v.containers.filter((c) => !['running', 'created', 'restarting'].includes(c.state));
  put('#dbg-bar', [v.state, v.branch, v.device, v.containers, out, v.outside], () => [
    h('button', { class: 'ghost', id: 'dbg-back', hidden: live, onclick: () => { const d = D(); Object.assign(d, { id: null, view: null, at: 0 }); void loadInfo(true).then(draw); draw(); } }, '← Nouvelle session'),
    h('span', { class: `dbg-dot ${v.state}`, 'aria-hidden': 'true' }), h('h2', { text: 'Mode debug' }), h('span', { class: 'bdg mono', title: 'Branche testée', text: v.branch }),
    h('span', { class: `bdg${v.state === 'ready' ? ' ok' : v.state === 'failed' ? ' bad' : ''}`, text: { starting: 'démarre…', ready: 'en marche', failed: 'échec', stopped: 'terminée' }[v.state] }),
    v.containers.length && live ? h('span', { class: `bdg${bad.length ? ' bad' : ''}`, title: v.containers.map((c) => `${c.service} : ${c.state}`).join('\n'), text: bad.length ? `${bad.map((c) => c.service).join(', ')} arrêté` : plural(v.containers.length, 'conteneur', 'conteneurs') }) : null,
    v.outside.length ? h('span', { class: 'bdg wait', title: `Services non simulés que l'application a contactés :\n${v.outside.join('\n')}`, text: `${plural(v.outside.length, 'service réel contacté', 'services réels contactés')}` }) : null,
    h('span', { class: 'grow' }),
    v.state === 'ready' ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Taille d\'écran' }, DEVICES.map(([k, t, ic]) => h('button', { 'data-key': `dev:${k}`, class: v.device === k ? 'on' : '', 'aria-pressed': v.device === k ? 'true' : 'false', title: `Afficher l'application comme sur ${t === 'Ordinateur' ? 'un ordinateur' : `un ${t}`}`, onclick: () => tryDo(async () => { await post(`/api/debug/${v.id}/device`, { device: k }); await pull(); }) }, icon(ic, 'xs'), h('span', { text: t })))) : null,
    live ? h('button', { id: 'dbg-win', onclick: () => { if (detached()) { D().win.close(); D().win = null; draw(); } else detach(v); } }, icon('expand', 'xs'), out ? 'Ramener à côté' : '2e fenêtre') : null,
    live ? h('button', { class: 'danger', id: 'dbg-stop', onclick: () => stop(v) }, icon('stop', 'xs'), 'Arrêter') : null]);
  drawScreen(v); drawPanel(v);
}
async function stop(v) {
  if (!await confirmDialog({ title: 'Arrêter le mode debug ?', text: 'L\'application, ses données de test et le navigateur sont supprimés. Les bugs, les tâches et la discussion restent.', ok: 'Arrêter', danger: true })) return;
  if (await tryDo(() => post(`/api/debug/${v.id}/stop`), 'Mode debug arrêté.')) { if (D().win) { D().win.close(); D().win = null; } void pull(); }
}
function drawScreen(v) {
  const el = $('#dbg-screen'); const d = D();
  if (v.state === 'ready') {
    if (el.dataset.on === v.id) return; el.dataset.on = v.id; el.dataset.sig = '';
    fill(el, h('p', { class: 'hint pad', text: 'Ouverture du navigateur…' }));
    post(`/api/debug/${v.id}/browser`).then((r) => { if (el.dataset.on !== v.id) return; d.url = r.url; fill(el, h('iframe', { id: 'dbg-frame', src: r.url, title: 'Navigateur de test partagé avec l\'assistant', allow: 'clipboard-read; clipboard-write' })); },
      (e) => { if (el.dataset.on !== v.id) return; fill(el, emptyState('Le navigateur ne répond pas', e.message), h('button', { text: 'Réessayer', onclick: () => { el.dataset.on = ''; draw(); } })); });
    return;
  }
  el.dataset.on = '';
  if (v.state === 'starting') {
    if (el.dataset.sig !== 'starting') { el.dataset.sig = 'starting'; fill(el, h('div', { class: 'dbg-wait' }, h('h3', { text: 'L\'application démarre' }), h('p', { id: 'dbg-step', role: 'status' }), h('p', { class: 'hint', text: 'Le premier démarrage construit les images : compte plusieurs minutes. Tu peux changer de page, la session continue.' }), buildLog(v.appRun, { max: 200, open: true, where: 'debug' }))); }
    const st = $('#dbg-step'); const t = v.step || 'Préparation…'; if (st && st.textContent !== t) st.textContent = t; return;
  }
  if (el.dataset.sig === v.state) return; el.dataset.sig = v.state;
  fill(el, h('div', { class: 'dbg-wait' }, h('h3', { text: v.state === 'failed' ? 'L\'application n\'a pas pu tourner' : 'Session terminée' }), v.note ? h('p', { class: v.state === 'failed' ? 'dbg-why' : 'muted', text: v.note }) : null, v.state === 'failed' ? buildLog(v.appRun, { max: 300, open: true, where: 'debug' }) : h('p', { class: 'hint', text: 'Les bugs trouvés restent à droite : tu peux encore en faire des tâches.' })));
}
/** Redessine un bloc seulement si ce qu'il montre a changé (le focus et le défilement restent). */
function put(sel, what, build) { const el = $(sel); if (!el) return false; const sig = JSON.stringify(what); if (el.dataset.sig === sig) return false; el.dataset.sig = sig; fill(el, build()); return true; }

// ───────────── panneau ─────────────
const TABS = [['chat', 'Assistant'], ['bugs', 'Bugs'], ['box', 'Messages'], ['journal', 'Journal']];
function panel() {
  return h('aside', { class: 'dbg-panel', id: 'dbg-panel', 'aria-label': 'Panneau du mode debug' }, h('div', { class: 'dbg-tabs', role: 'tablist', id: 'dbg-tabs', onkeydown: tabKeys }), h('div', { class: 'dbg-body', id: 'dbg-body', role: 'tabpanel' }));
}
function tabKeys(e) { const n = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (!n) return; e.preventDefault(); const i = TABS.findIndex((t) => t[0] === D().tab); setTab(TABS[(i + n + TABS.length) % TABS.length][0]); $(`#dbg-t-${D().tab}`)?.focus(); }
function setTab(t) { const d = D(); d.tab = t; draw(); if (t === 'journal') void pull(); }
function drawPanel(v) {
  const d = D(); if (!$('#dbg-panel')) return;
  const todo = v.items.filter((i) => i.state === 'new').length;
  put('#dbg-tabs', [d.tab, todo, v.box.length], () => TABS.map(([k, t]) => h('button', { id: `dbg-t-${k}`, role: 'tab', 'aria-selected': d.tab === k ? 'true' : 'false', 'aria-controls': 'dbg-body', tabindex: d.tab === k ? '0' : '-1', onclick: () => setTab(k) }, t,
    k === 'bugs' && todo ? h('span', { class: 'cnt attn', text: String(todo) }) : k === 'box' && v.box.length ? h('span', { class: 'cnt', text: String(v.box.length) }) : null)));
  const b = $('#dbg-body'); const key = `${v.id}:${d.tab}`; if (b.dataset.tab !== key) { b.dataset.tab = key; b.dataset.sig = ''; b.setAttribute('aria-labelledby', `dbg-t-${d.tab}`); fill(b, { chat: chatShell, bugs: bugShell, box: () => h('div', { class: 'dbg-list', id: 'dbg-boxes' }), journal: logShell }[d.tab](v)); }
  ({ chat: drawChat, bugs: drawBugs, box: drawBox, journal: drawLog }[d.tab])(v);
}

// discussion avec l'assistant
function chatShell(v) {
  const id = v.id; const ta = draft(`dbg:${id}`, h('textarea', { id: 'dbg-ask', rows: '2', placeholder: 'Écris à l\'assistant…', 'aria-label': 'Message à l\'assistant' }));
  const pk = imagePicker({ key: `dbg:${id}`, compact: true }).bind(ta);
  const send = async (text) => {
    const own = text === undefined; const t = own ? ta.value.trim() : text; if (own) await pk.settled(); const imgs = own ? pk.ids() : []; if (!t && !imgs.length) return;
    if (await tryDo(() => post(`/api/debug/${id}/message`, { text: t, images: imgs }))) { if (own) { ta.value = ''; S.drafts[`dbg:${id}`] = ''; pk.clear(imgs); } void pull(); }
  };
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } });
  return [h('div', { class: 'dbg-watch', id: 'dbg-watch' }), h('div', { class: 'dbg-chat', id: 'dbg-chat', role: 'log', 'aria-live': 'polite', tabindex: '0', 'aria-label': 'Discussion avec l\'assistant' }), h('div', { class: 'dbg-turn', id: 'dbg-turn', role: 'status' }),
    h('form', { class: 'dbg-cmp', id: 'dbg-cmp', onsubmit: (e) => { e.preventDefault(); void send(); } }, h('div', { class: 'dbg-asks' }, ASKS.map((t) => h('button', { type: 'button', class: 'sm', text: t, onclick: () => send(t) }))), pk.el, h('div', { class: 'dbg-in' }, ta, pk.btn, h('button', { class: 'primary', id: 'dbg-send', type: 'submit', 'aria-label': 'Envoyer' }, icon('send', 'xs'))))];
}
function drawChat(v) {
  const live = v.state === 'ready'; $('#dbg-cmp').hidden = !live;
  put('#dbg-watch', [live, v.watch, v.control], () => (live ? [
    (() => { const s = h('select', { id: 'dbg-w', onchange: (e) => tryDo(async () => { await post(`/api/debug/${v.id}/watch`, { watch: e.target.value }); await pull(); }) }, WATCH.map(([k, t]) => h('option', { value: k, selected: v.watch === k, text: t }))); return [labelFor('Surveillance', s), s]; })(),
    h('span', { class: 'grow' }), h('label', { class: 'dbg-ck' }, h('input', { type: 'checkbox', id: 'dbg-c', checked: v.control, onchange: (e) => tryDo(async () => { await post(`/api/debug/${v.id}/control`, { on: e.target.checked }); await pull(); }) }), h('span', { text: 'Peut contrôler l\'écran' }))] : []));
  const box = $('#dbg-chat'); const low = box.scrollHeight - box.scrollTop - box.clientHeight < 60 || !box.dataset.sig;
  if (put('#dbg-chat', v.chat.map((c) => c.id), () => (v.chat.length ? v.chat.map((c) => h('div', { class: `dbg-msg ${c.by}` }, c.by === 'system' ? null : h('div', { class: 'who' }, c.by === 'user' ? 'Toi' : 'Assistant', h('time', { text: clock(c.ts).slice(0, 5) })), h('div', { class: 'txt' }, rich(c.text))))
    : [emptyState('L\'assistant t\'attend', v.state === 'starting' ? 'Il te parlera dès que l\'application répond.' : 'Demande-lui quoi tester, ou de le faire à ta place.')])) && low) box.scrollTop = box.scrollHeight;
  put('#dbg-turn', [v.turn && [v.turn.runId, v.turn.doing, v.turn.acting], v.waiting], () => (v.turn ? [h('span', { class: `dbg-spin${v.turn.acting ? ' act' : ''}`, 'aria-hidden': 'true' }), h('span', { text: v.turn.acting ? `L'assistant contrôle l'écran : il ${v.turn.doing}…` : v.turn.kind === 'chat' ? `L'assistant ${v.turn.doing}…` : `Surveillance : l'assistant ${v.turn.doing}…` }), h('span', { class: 'grow' }),
    PANEL ? null : h('button', { class: 'ghost sm', 'data-key': 'dbg-console', onclick: () => S.hooks.openDrawer({ type: 'run', id: v.turn.runId }), text: 'Détails' }), h('button', { class: 'sm', id: 'dbg-halt', onclick: () => tryDo(async () => { await post(`/api/debug/${v.id}/interrupt`); await pull(); }), text: v.turn.acting ? 'Reprendre la main' : 'Arrêter' })] : []));
}
/** Texte d'un message: paragraphes, listes, `code` et **gras**, jamais de HTML. */
function rich(text) {
  const inl = (s) => String(s).split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((p) => (/^`[^`]+`$/.test(p) ? h('code', { text: p.slice(1, -1) }) : /^\*\*[^*]+\*\*$/.test(p) ? h('b', { text: p.slice(2, -2) }) : p));
  const out = []; let list = null;
  for (const l of String(text).split('\n')) {
    const m = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(l); if (m) { if (!list) { list = h(/^\s*\d/.test(l) ? 'ol' : 'ul'); out.push(list); } list.append(h('li', {}, inl(m[1]))); continue; }
    if (!l.trim()) { if (list) list = null; continue; } list = null; out.push(h('p', {}, inl(l.replace(/^#{1,4}\s+/, ''))));
  }
  return out;
}

// bugs: proposés par l'assistant ou le hub, ajoutés par toi; chacun devient une tâche si tu le décides
// Cmd+V dans l'onglet « Bugs » sans champ choisi: la capture va au bug en cours d'écriture
let bugPics = null;
document.addEventListener('paste', (e) => { const f = $('#dbg-bx'); if (bugPics && f && f.offsetParent && !e.defaultPrevented && !(e.target.closest && e.target.closest('input, textarea, [contenteditable]'))) bugPics.paste(e); });
function bugShell(v) {
  const id = v.id; let sending = false; const t = draft(`dbgt:${id}`, h('input', { id: 'dbg-bt', maxlength: '200', placeholder: 'Ajouter un bug ou une idée…', 'aria-label': 'Titre du bug' })); const x = draft(`dbgx:${id}`, h('textarea', { id: 'dbg-bx', rows: '2', placeholder: 'Détails, si besoin', 'aria-label': 'Détails' }));
  const hint = t.placeholder; const pk = bugPics = imagePicker({ key: `dbgb:${id}`, compact: true }).bind(t).bind(x); t.placeholder = hint;      // l'aide « Cmd+V » une seule fois, sous le titre
  const add = async (task) => { if (sending) return; if (!t.value.trim()) { t.focus(); toast('Écris d\'abord un titre.'); return; } sending = true; try { if (await imagesReady(pk)) await save(task, pk.ids()); } finally { sending = false; } };
  const save = async (task, images) => {
    if (await tryDo(async () => { const r = await post(`/api/debug/${id}/items`, { title: t.value, text: x.value, images }); pk.clear(images); if (task) { const k = await post(`/api/debug/items/${r.id}/task`); toast(`Tâche ${k.task.key} créée.`); } })) { t.value = x.value = ''; S.drafts[`dbgt:${id}`] = S.drafts[`dbgx:${id}`] = ''; t.focus(); void pull(); } };
  return [h('form', { class: 'dbg-add', onsubmit: (e) => { e.preventDefault(); void add(true); } }, t, x, pk.el, h('div', { class: 'dbg-in' }, h('button', { class: 'primary sm', type: 'submit', id: 'dbg-add-task' }, icon('plus', 'xs'), 'Créer la tâche'), h('button', { class: 'sm', type: 'button', id: 'dbg-add', onclick: () => add(false), text: 'Noter seulement' }), h('span', { class: 'grow' }), pk.btn)), h('div', { class: 'dbg-list', id: 'dbg-bugs' })];
}
const act = (path, ok) => tryDo(async () => { const r = await post(path); toast(ok(r)); await pull(); });
function bug(i) {
  const d = D(); const open = d.open.has(i.id); const rows = [['Constaté', i.seen], ['Attendu', i.expected], ['Cause probable', i.cause], ['Où', i.where]].filter((r) => r[1]);
  return h('li', { class: `dbg-bug k-${i.kind} s-${i.state}`, 'data-bug': i.id }, h('div', { class: 'top' }, h('span', { class: 'ic', title: i.label }, icon(KIND[i.kind] || 'flag', 'xs')),
    h('div', { class: 'm' }, h('div', { class: 'k' }, i.label, i.severity === 'high' ? h('span', { class: 'bdg bad', text: 'important' }) : null, i.explained && i.by === 'hub' ? h('span', { class: 'bdg', text: 'expliqué' }) : null), h('div', { class: 't', text: i.title }),
      h('div', { class: 'meta', text: [i.url ? `page ${i.url}` : '', i.count > 1 ? `vu ${i.count} fois` : '', `il y a ${ago(i.at)}`, i.why].filter(Boolean).join(' · ') })), i.shot ? shotButton(i.shot, `Voir la capture : ${i.title}`) : null),
  i.images?.length ? thumbs(i.images, { size: 52 }) : null,
  open ? h('div', { class: 'more' }, rows.map(([k, t]) => [h('h4', { text: k }), h('p', { class: k === 'Constaté' || k === 'Où' ? 'mono' : '', text: t })]), i.steps.length ? [h('h4', { text: i.explained || i.by !== 'hub' ? 'Pour le reproduire' : 'Avant que ça arrive' }), h('ol', {}, i.steps.map((s) => h('li', { text: s })))] : null) : null,
  h('div', { class: 'acts' }, i.task ? h('button', { class: 'sm', 'data-key': `bt:${i.id}`, onclick: () => { if (PANEL) toast(`${i.task.key} : ouvre-la depuis la page Tâches.`); else S.hooks.openDrawer({ type: 'task', id: i.task.id }); } }, icon('task', 'xs'), `Voir ${i.task.key}`)
    : i.state === 'ignored' ? h('button', { class: 'sm ghost', 'data-key': `bi:${i.id}`, onclick: () => act(`/api/debug/items/${i.id}/restore`, () => 'Bug remis dans la liste.'), text: 'Remettre' })
    : [h('button', { class: 'sm primary', 'data-key': `bt:${i.id}`, onclick: () => act(`/api/debug/items/${i.id}/task`, (r) => `Tâche ${r.task.key} créée${i.images?.length ? ' avec ses images' : i.shot ? ' avec sa capture' : ''}.`) }, icon('plus', 'xs'), 'Créer la tâche'), h('button', { class: 'sm ghost', 'data-key': `bi:${i.id}`, onclick: () => act(`/api/debug/items/${i.id}/ignore`, () => 'Bug ignoré.'), text: 'Ignorer' })],
  h('span', { class: 'grow' }), rows.length || i.steps.length ? h('button', { class: 'sm ghost', 'data-key': `bo:${i.id}`, 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) d.open.delete(i.id); else d.open.add(i.id); draw(); }, text: open ? 'Moins' : 'Détails' }) : null));
}
function drawBugs(v) {
  put('#dbg-bugs', [v.items, [...D().open], Math.floor(Date.now() / 60000)], () => {
    const g = (s) => v.items.filter((i) => i.state === s); const n = g('new'), t = g('task'), x = g('ignored');
    return [n.length ? h('ul', {}, n.map(bug)) : emptyState('Aucun bug à trier', v.state === 'ready' ? 'Les erreurs de la page et des conteneurs arrivent ici toutes seules.' : ''),
      t.length ? [h('h3', { text: `Devenus des tâches · ${t.length}` }), h('ul', {}, t.map(bug))] : null, x.length ? h('details', { 'data-key': 'dbg-ign', open: D().ign ? true : null, ontoggle: (e) => { D().ign = e.target.open; } }, h('summary', { text: `Ignorés · ${x.length}` }), h('ul', {}, x.map(bug))) : null];
  });
}

// messages arrêtés par les simulateurs: jamais partis, et leurs liens s'ouvrent dans le navigateur de test
function drawBox(v) {
  const go = (u, t) => h('button', { class: 'sm', title: u, disabled: v.state !== 'ready', onclick: () => tryDo(() => post(`/api/debug/${v.id}/open`, { url: u }), 'Ouvert dans le navigateur de test.') }, icon('globe', 'xs'), t);
  const host = (u) => { try { const x = new URL(u); return `${x.pathname}${x.search}`.slice(0, 40) || '/'; } catch { return u.slice(0, 40); } };
  put('#dbg-boxes', [v.box, v.state, v.sims], () => [h('p', { class: 'hint', text: v.sims.length ? 'Ce que l\'application a envoyé aux services simulés. Rien n\'est parti.' : 'Aucun service simulé dans cette session : les messages partent par tes propres variables.' }),
    v.box.length ? h('ul', {}, v.box.map((m) => { const [ic, t] = BOX[m.kind] || ['doc', 'Message']; return h('li', { class: 'dbg-mail' }, h('div', { class: 'k' }, icon(ic, 'xs'), t, m.status ? h('span', { class: 'bdg', text: m.status }) : null, h('time', { text: clock(m.ts) })), h('div', { class: 't', text: m.subject || m.name || (m.text || '').split('\n')[0] || '(sans titre)' }), m.to ? h('div', { class: 'meta', text: `à ${m.to}` }) : null,
      m.text && m.kind !== 'file' ? h('details', {}, h('summary', { text: 'Lire' }), h('p', { class: 'body', text: m.text })) : null, m.files?.length ? h('div', { class: 'meta', text: `Pièces jointes : ${m.files.join(', ')}` }) : null, h('div', { class: 'acts' }, m.url ? go(m.url, m.kind === 'identity' ? 'Décider' : 'Afficher') : null, (m.links || []).slice(0, 4).map((u) => go(u, host(u))))); })) : emptyState('Aucun message pour l\'instant', 'Un e-mail, un WhatsApp, un fichier ou une vérification d\'identité apparaît ici dès que l\'application l\'envoie.')]);
}

// journal: ce que le hub relève (page, requêtes, conteneurs, gestes)
const LOGS = [['all', 'Tout'], ['err', 'Erreurs'], ['page', 'Navigateur'], ['ctr', 'Conteneurs']];
const isErr = (e) => ['error', 'console', 'request', 'slow', 'container-error'].includes(e.kind); const isCtr = (e) => e.kind.startsWith('container');
function logShell() { return [h('div', { class: 'seg dbg-lf', role: 'group', 'aria-label': 'Filtre du journal', id: 'dbg-lf' }), h('div', { class: 'dbg-log', id: 'dbg-log', tabindex: '0', 'aria-label': 'Journal' })]; }
function drawLog(v) {
  const d = D(); put('#dbg-lf', d.journal, () => LOGS.map(([k, t]) => h('button', { 'data-key': `lf:${k}`, class: d.journal === k ? 'on' : '', 'aria-pressed': d.journal === k ? 'true' : 'false', text: t, onclick: () => { d.journal = k; draw(); } })));
  const l = (v.events || []).filter((e) => (d.journal === 'err' ? isErr(e) : d.journal === 'page' ? !isCtr(e) : d.journal === 'ctr' ? isCtr(e) : true));
  put('#dbg-log', [d.journal, l[0]?.seq, l.length], () => (l.length ? l.map((e) => h('div', { class: `l${isErr(e) ? ' bad' : ''}${['act', 'nav'].includes(e.kind) ? ' me' : ''}` }, h('time', { text: clock(e.ts) }), e.source ? h('b', { text: e.source }) : null, h('span', { text: e.text }))) : [emptyState('Rien à montrer', 'Le journal se remplit pendant que tu testes.')]));
}
export const debugTyping = () => typing($('#dbg-panel'));
