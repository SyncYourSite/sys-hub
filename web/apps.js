// HÉBERGEMENT en direct: les applications du projet (Réglages du projet) sont-elles en ligne, et qui s'en sert?
// Colonne de gauche: une ligne par app (point d'état, « en ligne · utilisée par Dev 2 », processeur et mémoire en petit).
// Tiroir « app »: qui l'utilise, ses conteneurs, les mesures en direct, et ouvrir / arrêter / voir la machine / actualiser.
// Le hub répond par /api/apps (un appel par VM Docker, gardé quelques secondes). Ici: rechargé au plus toutes les 10 s tant
// que la colonne est visible, tout de suite après un changement de conteneur (flux « docker-live ») ou de session / workflow
// du projet; le flux en direct des VM des apps reste ouvert tant qu'on regarde (mesures chaque seconde, peintes sur place).
import { S, $, h, fill, api, toast, ago, clock, confirmDialog, reducedMotion } from './core.js';
import { icon } from './flow.js';
import { teamModel, confOf, kindOf, GROUPS, activityOf } from './team.js';
import { setNav } from './shell.js';

const st = () => (S.apps ||= {});                     // S.apps[projet] = { at, apps, error, sig }: dernière réponse du hub
const rt = { paint: null, loading: {}, watchAt: 0, live: {}, evT: 0 };   // redessin de la colonne, chargements, flux en direct
export const appView = (p, name) => { const c = st()[p]; return c ? c.apps.find((a) => a.name === name) || null : null; };

// ---------- chargement ----------
/** Sessions et workflows du projet: s'ils changent, l'état des apps est rechargé sans attendre. */
const sigOf = (p) => { const s = S.state || {}; return JSON.stringify([(s.runs || []).filter((r) => r.repo === p).map((r) => [r.id, r.state]), (s.pipelineRuns || []).filter((x) => x.repo === p).map((x) => [x.id, x.state])]); };
const sideVisible = () => {
  const side = $('#side'); const el = $('#side-team');
  return !!el && document.visibilityState !== 'hidden' && !!el.querySelector('[data-group=host]') && (!side || getComputedStyle(side).visibility !== 'hidden');
};

/** À chaque rendu de la colonne (app.js): recharge si c'est le moment, garde le flux en direct ouvert. paint: redessine la colonne. */
export function appsTick(paint) {
  if (paint) rt.paint = paint;
  const p = S.project; if (!p || !S.state || !(confOf(p).apps || []).length) return;
  const drawer = S.drawer && S.drawer.type === 'app' && S.drawer.project === p;
  if (!drawer && !sideVisible()) return;
  const cur = st()[p];
  if (!cur || cur.sig !== sigOf(p) || Date.now() - cur.at >= 10_000) loadApps(p);
  watchLive(p);
}
// petit écran: la colonne est un menu fermé (rien n'y est chargé); à son ouverture, l'état est demandé tout de suite
const appEl = document.getElementById('app');
if (appEl) new MutationObserver(() => { if (appEl.classList.contains('nav-open')) appsTick(); }).observe(appEl, { attributes: true, attributeFilter: ['class'] });

/** Charge l'état des apps (fresh: sans le cache de quelques secondes du hub), puis redessine la colonne et le tiroir. */
export function loadApps(p, fresh = false) {
  if (rt.loading[p] && !fresh) return rt.loading[p];
  const sig = sigOf(p);
  const job = api(`/api/apps?project=${encodeURIComponent(p)}${fresh ? '&fresh=1' : ''}`)
    .then((r) => { st()[p] = { at: Date.now(), apps: r.apps || [], error: '', sig }; })
    .catch((e) => { const cur = st()[p]; st()[p] = { at: Date.now(), apps: cur ? cur.apps : [], error: e.message, sig }; })
    .finally(() => { if (rt.loading[p] === job) delete rt.loading[p]; repaint(p); });
  rt.loading[p] = job;
  return job;
}
function repaint(p) {
  if (p === S.project && rt.paint) rt.paint();
  const d = S.drawer; if (d && d.type === 'app' && d.project === p && d.ui && d.ui.update) d.ui.update();
}

/** Tant que la colonne montre des apps, le hub garde le flux en direct de leurs VM (fermé 60 s après le dernier regard). */
function watchLive(p) {
  if (Date.now() - rt.watchAt < 20_000) return;
  rt.watchAt = Date.now();
  const docker = new Set(((S.state && S.state.nodes) || []).filter((n) => (n.caps || []).includes('docker')).map((n) => n.id));
  for (const server of new Set(confOf(p).apps.map((a) => a.server))) {
    if (!docker.has(server)) continue;
    api(`/api/docker/${encodeURIComponent(server)}/watch`, 'POST').then((r) => {
      const L = r && r.live; const cur = rt.live[server];
      if (L && L.at && (L.stats || []).length && !(cur && cur.at >= L.at)) { rt.live[server] = { stats: L.stats, at: L.at }; paintStats(); }
    }).catch(() => {});
  }
}

/** Événement « docker-live » du hub: un conteneur a changé (rechargé), ou nouvelles mesures (peintes sur place). */
export function onAppsLive(ev) {
  if (!ev || !ev.host) return;
  const p = S.project; const cur = p && st()[p];
  if (!cur || !cur.apps.some((a) => a.server === ev.host)) return;
  if (ev.event) { clearTimeout(rt.evT); rt.evT = setTimeout(() => loadApps(p, true), 400); }
  if (ev.stats) { rt.live[ev.host] = { stats: ev.stats, at: Date.now() }; paintStats(); }
}

// ---------- mesures ----------
const toMiB = (m) => { const x = /([\d.]+)\s*(KiB|MiB|GiB|kB|MB|GB|B)\b/.exec(m || ''); if (!x) return 0; const v = parseFloat(x[1]); return { KiB: v / 1024, kB: v / 1024, MiB: v, MB: v, GiB: v * 1024, GB: v * 1024, B: v / 1048576 }[x[2]] || 0; };
const num = (x, d = 1) => Number(x).toLocaleString('fr-FR', { maximumFractionDigits: d });
const cpuText = (c) => (c > 0 && c < 0.1 ? '< 0,1 %' : `${num(c)} %`);
const memText = (m) => (m >= 1024 ? `${num(m / 1024, 2)} Gio` : `${Math.round(m)} Mio`);
const liveOf = (server) => { const L = rt.live[server]; return L && Date.now() - L.at < 10_000 ? L.stats : null; };
/** Processeur (%) et mémoire (Mio) d'une app: flux en direct s'il est frais, sinon le dernier chargement. */
export function appStats(a) {
  const live = liveOf(a.server);
  if (live) {
    const ss = a.containers.filter((c) => c.state === 'running').map((c) => live.find((s) => s.name === c.name)).filter(Boolean);
    return ss.length ? { cpu: ss.reduce((x, s) => x + (parseFloat(s.cpu) || 0), 0), mem: ss.reduce((x, s) => x + toMiB(s.mem), 0) } : null;
  }
  return a.stats || null;
}
const ctrStat = (a, c) => { if (c.state !== 'running') return null; const live = liveOf(a.server); const s = live ? live.find((x) => x.name === c.name) : null; return s ? { cpu: parseFloat(s.cpu) || 0, mem: toMiB(s.mem) } : c.stats ? { cpu: parseFloat(c.stats.cpu) || 0, mem: toMiB(c.stats.mem) } : null; };
const statText = (s) => (s ? `${cpuText(s.cpu)} · ${memText(s.mem)}` : '');
const statLong = (s) => (s ? `processeur ${cpuText(s.cpu)}, mémoire ${memText(s.mem)}` : '');
/** Nom complet d'une ligne d'app (lecteur d'écran, infobulle): son état, puis les mesures qu'elle montre. */
const rowLabel = (base, s) => `${base}${s ? `. En direct : ${statLong(s)}` : ''}. Ouvre le détail.`;
/** Nouvelles mesures: seulement les textes concernés changent (pas de redessin de la colonne ni du tiroir). */
function paintStats() {
  const cur = S.project && st()[S.project]; if (!cur) return;
  for (const a of cur.apps) {
    const s = appStats(a);
    document.querySelectorAll(`[data-app-st="${CSS.escape(a.name)}"]`).forEach((el) => { el.textContent = statText(s); el.title = s ? `En direct : ${statLong(s)}` : ''; });
    // le nom de la ligne dit les mêmes mesures que son texte (sinon le lecteur d'écran lit d'anciennes valeurs, ou aucune)
    document.querySelectorAll(`.tt-app[data-app="${CSS.escape(a.name)}"][data-label]`).forEach((el) => { const l = rowLabel(el.dataset.label, s); el.setAttribute('aria-label', l); el.title = l; });
    for (const c of a.containers) document.querySelectorAll(`[data-ctr-st="${CSS.escape(c.name)}"]`).forEach((el) => { el.textContent = statText(ctrStat(a, c)) || '—'; });
  }
  const d = S.drawer; const a = d && d.type === 'app' && d.project === S.project ? appView(d.project, d.name) : null;
  const tot = document.querySelector('#drawer [data-app-total]'); if (a && tot) tot.textContent = appStats(a) ? statLong(appStats(a)) : 'en attente des mesures…';
}

// ---------- textes ----------
const STATUS = {
  online: ['en ligne', 'ok'], starting: ['démarre…', 'wait'], stopped: ['arrêtée', 'bad'], absent: ['pas encore lancée', 'outline'], unknown: ['serveur injoignable', 'outline'],
};
const statusText = (a) => (a.status === 'unknown' && a.config ? 'serveur à régler' : (STATUS[a.status] || STATUS.unknown)[0]);
const MODE = { 'test-host': 'Test & hébergement', host: 'Hébergement' };

/** La place de l'équipe (Dev 2, Testeur 1…) qu'occupe une session, comme dans la colonne. */
function slotOf(project, runId, model) {
  if (!runId) return null;
  return (model || teamModel(project)).agents.find((x) => x.run && (x.run.id === runId || (x.chain && x.chain.root && x.chain.root.id === runId))) || null;
}
function agentLabel(project, g, model) {
  const slot = slotOf(project, g.runId, model); if (slot) return slot.label;
  const k = kindOf({ role: g.role, stepId: g.stepId });                    // pas (encore) dans la colonne: d'après son rôle
  const base = k === 'manager' ? 'Manager' : (GROUPS[k] || GROUPS.dev).agent;
  return g.agent ? `${base} ${g.agent}` : base;
}
/** Ce que fait l'agent en ce moment (comme sous son nom dans la colonne). */
function doing(project, g, model) {
  const slot = slotOf(project, g.runId, model);
  if (slot && slot.run) return activityOf(slot.run).text;
  return g.state === 'waiting_human' ? 't\'attend' : g.state === 'pending' ? 'attend un serveur' : 'au travail';
}
const reviewOf = (u) => (u.task ? u.task.key : u.review && u.review.branch ? `de ${u.review.branch}` : '');

/** Qui s'en sert, en quelques mots (ligne de la colonne) et en clair (lecteur d'écran, infobulle). */
function usedBy(project, a, model) {
  const act = a.users.filter((u) => u.active); const u = act[0];
  if (!u) {
    const any = a.users[0]; if (!any) return ['', ''];
    const t = any.kind === 'keep' ? 'gardée à la main' : any.kind === 'orphan' ? 'sans propriétaire' : 'plus utilisée';
    return [t, t];
  }
  if (u.review) return [`relecture ${reviewOf(u)}`.trim(), `relecture ${reviewOf(u)} (application de test)`.trim()];
  const names = act.flatMap((x) => x.agents.map((g) => agentLabel(project, g, model)));
  const where = u.kind === 'pipeline' ? ` (workflow ${u.workflow.name}${u.task ? `, ${u.task.key}` : ''})` : '';
  if (names.length) return [`utilisée par ${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ''}`, `utilisée par ${names.join(', ')}${where}`];
  if (u.kind === 'pipeline') return [`workflow ${u.task ? u.task.key : u.workflow.name}`, `réservée au workflow ${u.workflow.name}${u.task ? ` (${u.task.key})` : ''}`];
  return ['utilisée', u.label];
}
function shortLine(project, a, model) {
  const [used] = a.status === 'online' || a.status === 'starting' ? usedBy(project, a, model) : [''];
  return [statusText(a), used].filter(Boolean).join(' · ');
}

// ---------- colonne de gauche ----------
/** Nombre d'apps en ligne (en-tête HÉBERGEMENT), null tant que l'état n'est pas connu (pas encore chargé, serveur injoignable:
 *  « 0 en ligne » serait faux). */
export function appsOnline(project) { const c = st()[project]; return c && c.apps.some((a) => a.status !== 'unknown') ? c.apps.filter((a) => a.status === 'online').length : null; }

/** La ligne d'une app (a: place « app:<nom> » de teamModel). Clic: son tiroir. */
export function appRow(a, { model, selected } = {}) {
  const p = S.project; const name = a.app.name; const v = appView(p, name); const cur = st()[p];
  const status = v ? v.status : 'loading'; const s = v ? appStats(v) : null;
  const short = v ? shortLine(p, v, model) : cur && cur.error ? 'état inconnu' : `sur ${a.app.server || '?'}`;
  const long = v ? [statusText(v), usedBy(p, v, model)[1]].filter(Boolean).join(', ') : short;
  const base = `Application ${name} sur ${a.app.server || '?'} : ${long}`; const label = rowLabel(base, s);
  const open = S.drawer && S.drawer.type === 'app' && S.drawer.project === p && S.drawer.name === name;
  // petit écran: le menu se referme d'abord, sinon le tiroir s'ouvrirait dessous (voilé, hors d'atteinte); le focus passe au
  // bouton du menu, qui le retrouve à la fermeture du tiroir (la ligne, dans le menu fermé, ne peut plus le prendre)
  return h('button', { class: `tt-row tc-host tt-app app-${status}${selected || open ? ' on' : ''}`, 'data-agent': a.key, 'data-app': name, 'data-label': base, 'aria-label': label, title: label,
    onclick: () => { setNav(false, true); S.hooks.openDrawer({ type: 'app', id: `${p}:${name}`, project: p, name }); } },
  h('span', { class: 'av' }, icon('box')), h('span', { class: 'nm', text: a.label }),
  h('span', { class: 'app-st', 'data-app-st': name, 'aria-hidden': 'true', text: statText(s) }), h('span', { class: 'tt-dot', 'aria-hidden': 'true' }),
  h('span', { class: 'sub', text: short }));
}

// ---------- tiroir « app » ----------
const CTR = { running: ['en marche', 'ok'], created: ['créé', 'wait'], restarting: ['redémarre', 'wait'], paused: ['en pause', 'wait'], exited: ['arrêté', 'bad'], dead: ['hors service', 'bad'], removing: ['suppression', 'wait'] };
const ports = (list) => (list || []).map((x) => { const m = /^(\d+):(\d+)\/(\w+)$/.exec(x); return m ? `${m[1]} → ${m[2]}${m[3] === 'tcp' ? '' : `/${m[3]}`}` : x; });
const pipeIdOf = (project, name) => (((S.state && S.state.pipelines) || []).find((x) => x.project === project && x.file.replace(/\.ya?ml$/, '') === name) || {}).id || '';

function goAgent(project, runId) {
  const slot = project === S.project ? slotOf(project, runId) : null;
  S.hooks.closeDrawer();
  if (slot) S.hooks.focusAgent(slot); else S.hooks.openDrawer({ type: 'run', id: runId });
}
function goWorkflow(project, w) {
  S.hooks.closeDrawer(); S.proj = project; S.pipelineId = pipeIdOf(project, w.name); S.runId = w.id; S.snap = null; S.defn = null;
  // déjà sur la page Projets: goTab('canvas') la ramènerait à la liste des projets (re-clic sur l'onglet)
  if (S.tab === 'canvas') { S.cvKey = ''; S.hooks.render(); S.hooks.refresh(); } else S.hooks.goTab('canvas');
}
function goMachine(server) {
  S.hooks.closeDrawer(); S.hooks.goTab('infra');
  let n = 0; const t = setInterval(() => {                          // la carte de la VM arrive avec la page (chargement)
    const c = document.querySelector(`[data-docker="${CSS.escape(server)}"]`);
    if (c || ++n > 40) { clearInterval(t); if (c) c.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' }); }
  }, 100);
}
const ENDED = { done: ['terminé', 'outline'], cancelled: ['annulé', 'outline'], stuck: ['bloqué', 'bad'], failed: ['échec', 'bad'], lost: ['perdu', 'bad'] };
const ownerText = (u) => (u.kind === 'pipeline' ? `du workflow ${u.workflow.name}${u.task ? ` (${u.task.key})` : ''}` : u.review ? `de la relecture ${reviewOf(u)}` : u.kind === 'run' ? `de la session ${u.run.role || u.run.stepId || ''}`.trim() : `de ${u.owner}`);
async function stopOwner(d, a, u) {
  const n = u.stop.length;
  // docker-host.sh « stop » efface aussi les volumes et réseaux de la pile: la perte de données est dite avant
  const ok = await confirmDialog({ title: `Arrêter « ${a.name} » ?`, danger: true, ok: n > 1 ? `Arrêter les ${n} conteneurs` : 'Arrêter le conteneur',
    text: `Cela arrête et supprime ${n > 1 ? `TOUS les conteneurs ${ownerText(u)} sur ${a.server}, pas seulement « ${a.name} »` : `le conteneur ${ownerText(u)} sur ${a.server}`}.`
      + ` ${n > 1 ? 'Leurs données (volumes) et leurs réseaux sont effacés' : 'Ses données (volumes) et son réseau sont effacés'} aussi.`
      + `${u.active ? ' Des agents s\'en servent encore : ils devront les relancer.' : ''}`,
    extra: h('ul', { class: 'app-stop-list', 'aria-label': 'Conteneurs supprimés' }, u.stop.map((x) => h('li', { class: 'mono', text: x }))) });
  if (!ok || S.drawer !== d) return;
  try { await api(`/api/docker/${encodeURIComponent(a.server)}/stop`, 'POST', { owner: u.owner }); toast(n > 1 ? `${n} conteneurs arrêtés et supprimés.` : 'Conteneur arrêté et supprimé.'); } catch (e) { toast(`Erreur : ${e.message}`); }
  await loadApps(d.project, true);
}

function userCard(d, a, u, { stopHere, model }) {
  const p = d.project;
  const title = u.kind === 'pipeline' ? `Workflow ${u.workflow.name}` : u.kind === 'run' ? (u.review ? `Relecture ${reviewOf(u)}` : `Session ${u.run.role || u.run.stepId || ''}`) : u.kind === 'keep' ? 'Gardée à la main' : u.kind === 'orphan' ? 'Sans propriétaire' : 'Propriétaire inconnu';
  const ico = u.kind === 'pipeline' ? 'merge' : u.review ? 'eye' : u.kind === 'run' ? 'term' : u.kind === 'keep' ? 'person' : 'box';
  const why = !u.active ? (u.kind === 'keep' ? 'Étiquette syshub.keep : le nettoyeur de la VM n\'y touche jamais.'
    : u.kind === 'orphan' ? 'Aucun workflow ni aucune session ne la réclame : le nettoyeur de la VM la supprimera.'
      : 'Plus aucun agent ne s\'en sert : le nettoyeur de la VM supprimera ces conteneurs après quelques minutes.') : '';
  const state = u.workflow ? u.workflow.state : u.run ? u.run.state : null;
  // plus actif: son vrai état (un workflow bloqué ou une session en échec n'est pas « terminé »)
  const [endText, endTone] = ENDED[state] || ['inactif', 'outline'];
  return h('div', { class: `app-user${u.active ? '' : ' idle'}`, 'data-owner': u.owner },
    h('div', { class: 'app-user-h' }, h('span', { class: 'tk-av tc-host' }, icon(ico, 'xs')),
      h('b', { class: 'grow', text: title }), u.active ? h('span', { class: 'bdg ok' }, h('span', { class: 'sd' }), 'actif') : state ? h('span', { class: `bdg ${endTone} app-end`, text: endText }) : null),
    u.task ? h('div', { class: 'app-task' }, h('span', { class: 'tk-key', text: u.task.key }), h('span', { text: u.task.title })) : null,
    u.agents.length ? h('div', { class: 'app-ags' }, u.agents.map((g) => { const lb = agentLabel(p, g, model); return h('button', { class: 'app-ag', 'data-key': `app-ag:${g.runId}`, 'aria-label': `Terminal de ${lb}${g.nodeId ? ` sur ${g.nodeId}` : ''}`, onclick: () => goAgent(p, g.runId) },
      icon('term', 'xs'), h('span', { class: 'app-ag-n', text: `${lb}${g.nodeId ? ` · ${g.nodeId}` : ''}` }), h('span', { class: 'muted grow', text: doing(p, g, model) })); })) : null,
    u.review ? h('div', { class: 'hint', text: `L'application de test de cette relecture tourne${u.review.branch ? ` (branche ${u.review.branch})` : ''}.` }) : null,
    why ? h('div', { class: 'hint', text: why }) : null,
    h('div', { class: 'row app-user-b' },
      u.review && u.review.gateId ? h('button', { class: 'sm', 'data-key': `app-gate:${u.owner}`, onclick: () => S.hooks.openDrawer({ type: 'gate', id: u.review.gateId }) }, icon('eye', 'xs'), 'Ouvrir la relecture') : null,
      u.workflow ? h('button', { class: 'sm', 'data-key': `app-wf:${u.owner}`, onclick: () => goWorkflow(p, u.workflow) }, icon('merge', 'xs'), 'Voir le workflow') : null,
      stopHere && u.stop.length ? h('button', { class: 'sm danger', 'data-key': `app-stop:${u.owner}`, onclick: () => stopOwner(d, a, u) }, icon('stop', 'xs'), 'Arrêter') : null));
}

function ctrTable(a) {
  return h('div', { class: 'app-tbl' }, h('table', { class: 'app-ctrs' },
    h('thead', {}, h('tr', {}, ['Conteneur', 'Image', 'État', 'Ports', 'Depuis'].map((t) => h('th', { scope: 'col', text: t })))),
    h('tbody', {}, a.containers.map((c) => { const [lb, tone] = CTR[c.state] || [c.state, 'outline']; return h('tr', { 'data-ctr': c.name },
      h('td', { class: 'mono app-cn', text: c.name }), h('td', { class: 'mono', text: c.image }), h('td', {}, h('span', { class: `bdg ${tone}`, text: lb })),
      h('td', { class: 'mono' }, ports(c.ports).length ? ports(c.ports).map((x) => h('div', { text: x })) : '—'), h('td', { text: c.created ? ago(c.created * 1000) : '—' })); }))));
}

/** Tiroir d'une app: d = { type: 'app', id, project, name }. */
export async function appPanel(el, d, head) {
  const p = d.project; const name = d.name;
  if (!appView(p, name)) {
    fill(el, head(`Application « ${name} »`, true), h('div', { class: 'hint', text: 'Chargement de l\'état de l\'application…' }));
    await loadApps(p);
    if (S.drawer !== d) return;
  }
  const a = appView(p, name); const cur = st()[p] || {};
  if (!a) {
    fill(el, head(`Application « ${name} »`, true), h('div', { class: 'banner bad', text: cur.error ? `État indisponible : ${cur.error}` : `L'application « ${name} » n'est plus dans les réglages du projet.` }));
    d.ui = null; return;
  }
  const model = teamModel(p);
  const stoppable = a.users.filter((u) => u.stop.length); const single = stoppable.length === 1 ? stoppable[0] : null;
  const [label, tone] = STATUS[a.status] || STATUS.unknown; const s = appStats(a);
  const refresh = h('button', { class: 'sm', 'data-key': 'app-refresh', onclick: async () => {
    refresh.disabled = true; refresh.lastChild.textContent = 'Actualisation…';
    d.busy = true; try { await loadApps(p, true); } finally { d.busy = false; }   // un seul redessin, ici
    if (S.drawer !== d) return;
    await S.hooks.renderDrawer();
  } }, icon('refresh', 'xs'), h('span', { text: 'Actualiser' }));
  const err = a.status === 'unknown' ? h('div', { class: 'banner bad app-err' }, h('b', { text: a.config ? 'Réglage à corriger. ' : `Impossible de lire les conteneurs de ${a.server}. ` }), a.error || '',
    a.config ? h('button', { class: 'sm', 'data-key': 'app-settings', onclick: () => { S.hooks.closeDrawer(); S.hooks.goTab('settings'); } }, 'Réglages du projet') : null) : null;
  const usedHint = a.status === 'absent' ? `Aucun conteneur de « ${name} » sur ${a.server} pour l'instant : un agent la démarrera quand une tâche en aura besoin.`
    : a.status === 'unknown' ? 'Inconnu tant que le serveur ne répond pas.' : 'Personne.';
  fill(el, head(`Application « ${name} »`, true),
    h('div', { class: 'app-pane' },
      h('div', { class: 'app-meta' }, h('span', { class: `bdg ${tone} app-pill`, 'data-status': a.status }, h('span', { class: 'sd' }), a.status === 'unknown' && a.config ? 'serveur à régler' : label),
        h('span', {}, icon('server', 'xs'), ` ${a.server}`), a.mode ? h('span', { text: `· ${MODE[a.mode] || a.mode}` }) : null, h('span', { class: 'grow' }),
        h('span', { class: 'muted', text: cur.at ? `mis à jour à ${clock(cur.at)}` : '' })),
      err,
      h('div', { class: 'row app-acts' },
        a.open ? h('a', { class: 'btn primary', id: 'app-open', href: a.open.url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': 'Ouvrir l\'application de test de la relecture (nouvel onglet)', title: 'L\'application de test de la relecture, dans un nouvel onglet' }, 'Ouvrir ↗') : null,
        single ? h('button', { class: 'sm danger', 'data-key': 'app-stop', onclick: () => stopOwner(d, a, single) }, icon('stop', 'xs'), 'Arrêter') : null,
        h('button', { class: 'sm', 'data-key': 'app-machine', onclick: () => goMachine(a.server) }, icon('server', 'xs'), 'Voir la machine'), refresh),
      h('div', { class: 'tp-sec app-used' }, h('h4', {}, icon('team', 'xs'), 'Utilisée par'),
        a.users.length ? a.users.map((u) => userCard(d, a, u, { stopHere: !single, model })) : h('div', { class: 'hint', text: usedHint })),
      a.status === 'online' ? h('div', { class: 'tp-sec app-live' }, h('h4', {}, icon('cpu', 'xs'), 'En direct', h('span', { class: 'grow' }), h('span', { class: 'muted app-tot', 'data-app-total': '', text: s ? statLong(s) : 'en attente des mesures…' })),
        a.containers.filter((c) => c.state === 'running').map((c) => h('div', { class: 'app-lv' }, h('span', { class: 'mono grow', text: c.name }), h('span', { class: 'mono', 'data-ctr-st': c.name, text: statText(ctrStat(a, c)) || '—' })))) : null,
      h('div', { class: 'tp-sec' }, h('h4', {}, icon('box', 'xs'), a.status === 'unknown' ? 'Conteneurs' : `Conteneurs (${a.containers.length})`),
        a.containers.length ? ctrTable(a) : h('div', { class: 'hint', text: a.status === 'unknown' ? 'Liste indisponible : le serveur ne répond pas.' : 'Aucun conteneur pour cette application.' }))));
  // rechargé (colonne, flux en direct, Actualiser): redessiné seulement si quelque chose a changé (les mesures sont peintes sur place)
  const sigApp = () => {
    const x = appView(p, name); const m = teamModel(p);
    return JSON.stringify([x && { ...x, stats: undefined, containers: x.containers.map((c) => ({ ...c, stats: undefined })) }, (st()[p] || {}).error,
      x && x.users.flatMap((u) => u.agents.map((g) => [agentLabel(p, g, m), doing(p, g, m)]))]);
  };
  const sig = sigApp();
  d.ui = { update: async () => {
    if (S.drawer !== d || d.busy || sigApp() === sig) return;
    d.busy = true; try { await S.hooks.renderDrawer(); } finally { d.busy = false; }
  } };
}
