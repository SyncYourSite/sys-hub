// Cockpit du projet (la vue principale, d'après le croquis):
//   en haut   les terminaux Claude Code de l'équipe (DEV-1, TEST-1…), comme dans le terminal, avec l'invite « > »;
//             à droite, la carte du workflow: les serveurs, qui y travaille, et ● quand un agent t'attend;
//   en bas    les tâches (qui les prend, où), le code que l'agent écrit en direct, l'arbre Git.
// Un terminal au cadre ambre pointillé attend ta réponse (il passe en tête et ne se ferme pas). La ressource utilisée (tests,
// conteneurs, simulateur iOS…) s'affiche et s'anime dans la ligne d'état du terminal, la barre latérale et le fil en haut.
// Un agent qui a fini (terminé, arrêté) voit son terminal se fermer tout seul quelques secondes après (« se ferme dans 5 s »,
// « Garder » pour le laisser ouvert); il se rouvre depuis « Terminés », et revient tout seul quand l'agent repart (une réponse,
// une boucle du workflow, ou une discussion lancée depuis sa console). Plusieurs tâches en même temps: chaque terminal porte
// la pastille de sa tâche (couleur et clé « DEMO-5 »), et la grille les range par tâche, sous un en-tête chacune.
// Les panneaux (Workflow, Tâches, Code, Git) ont les mêmes boutons de fenêtre que les terminaux: rouge masquer (« Panneaux
// masqués » en haut les rouvre), jaune réduire à leur barre (la place va aux voisins), vert agrandir à toute la zone (vert
// encore, Échap ou double clic: rétablir). Une poignée entre les deux rangées partage leur hauteur. Gardé par projet (ck:<projet>).
import { S, $, h, fill, api, toast, act, ago, fmtCost, confirmDialog, nodeState, labelFor } from './core.js';
import { feedOf, loadFeed, questionUI, approvalUI, retryUI } from './blocks.js';
import { renderConsole, composer, shortPath } from './console.js';
import { icon, projectLinks, pipesOf, pipeLabel, FAST_TIP, EFFORTS } from './flow.js';
import { modelName, modelPairs } from './models.js';
import { teamModel, activityOf, botState, GROUPS, confOf, RECENT_MS, pinStore, knownRuns } from './team.js';
import { renderTeamSide } from './shell.js';
import { miniBoard, loadTasks } from './tasks.js';
import { renderGitPanel, loadGit, openModal, patchView } from './gitview.js';

const ACTIVE = ['pending', 'starting', 'running', 'waiting_human'];
const ENDED = ['done', 'cancelled'];              // fini sans rien à relancer: son terminal se ferme tout seul
const MAX_TERMS = 6;
// Un terminal fini se ferme tout seul AUTO_CLOSE_MS après la fin de sa session. Réglable (tests, démo): window.__hub.ckAutoCloseMs,
// sinon la clé « ck:autoCloseMs » du stockage local.
const AUTO_CLOSE_MS = 8000;
const CLOSE_MS = 200;                             // il s'efface (aucune animation si « réduire les animations »)
function autoMs() {
  let v = S.ckAutoCloseMs;
  if (v === undefined || v === null || v === '') { try { v = localStorage.getItem('ck:autoCloseMs'); } catch { v = null; } }
  const n = v === undefined || v === null || v === '' ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : AUTO_CLOSE_MS;
}

// les panneaux du cockpit: leur titre, leur icône, leur rangée et leur part de largeur (cockpit.css)
const PANELS = {
  flow: { title: 'Workflow', icon: 'merge', label: 'Workflow' },
  tasks: { title: 'Tâches', icon: 'kanban', label: 'Tâches', fr: 1.35 },
  code: { title: 'Code', icon: 'code', label: 'Code', fr: 1 },
  git: { title: 'Git', icon: 'branch', label: 'Arbre Git', fr: 1 },
};
const SPLIT0 = 1 / 2.25;                          // la part de hauteur des panneaux du bas par défaut (1 contre 1,25 en haut)
// une part gardée: toute part entre 0 et 1 (bornée à l'affichage selon la hauteur du moment, voir splitNow)
const okSplit = (v) => (typeof v === 'number' && v > 0 && v < 1 ? v : null);
const pairs = (v) => (Array.isArray(v) ? v : []).filter((x) => Array.isArray(x) && x.length === 2);
const objOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

// ---------- l'état gardé par projet (ck:<projet>), le même pour tous les onglets ----------
// closed: terminal fermé → l'état de sa session à ce moment; il revient dès que la session repart (autre état, autre run).
// keep: terminal gardé ouvert (« Garder », ou rouvert) → la session gardée; une session qui repart le libère.
// open: les terminaux qui restent ouverts d'eux-mêmes (au travail, t'attend, échec, gardé, agent fini dont tu te sers) → leur
//   session et son état (runSig): l'équipe (team.js) les garde tant qu'ils le restent, même quand le cockpit n'est pas redessiné
//   (autre page, veille). Pas ceux qui se ferment tout seuls (compte à rebours): quitté avant, ils finissent comme s'ils
//   s'étaient fermés à l'heure dite (encore RECENT_MS dans l'équipe, alive, puis plus rien).
// alive: la dernière fois qu'un terminal était affiché → l'équipe (team.js) le garde RECENT_MS de plus: « Terminés » le liste.
// min, max: les terminaux réduits, le terminal agrandi; pan: un panneau réduit (min) ou masqué (hide); pmax: le panneau
// agrandi; split: la part de hauteur des panneaux du bas.
const KEYS = ['closed', 'keep', 'open', 'alive', 'min', 'max', 'pan', 'pmax', 'split'];
const MAPS = ['closed', 'keep', 'open'];
// Deux onglets sur le même projet écrivent la même clé. Chacun n'y écrit que ce qu'il a changé depuis sa dernière lecture ou
// écriture (c.base), par-dessus ce qu'a écrit l'autre: sinon un onglet resté ouvert (il écrit toutes les 30 s) effacerait ce
// que tu règles dans l'autre. Ce que tu décides (garder, réduire, agrandir, masquer, la poignée) vaut aussitôt dans l'autre
// onglet (événement « storage »); ce que chacun affiche (fermés, ouverts, affichés il y a peu) reste le sien: un terminal dont
// tu te sers dans un onglet ne disparaît pas parce que son compte à rebours a fini dans l'autre.
const SHARED = ['keep', 'min', 'max', 'pan', 'pmax', 'split'];
function readCk(p) {
  let saved = {}; try { saved = JSON.parse(localStorage.getItem(`ck:${p}`) || '{}'); } catch { /* stockage indisponible */ }
  saved = objOf(saved); const now = Date.now();
  return {
    closed: new Map((Array.isArray(saved.closed) ? saved.closed : []).map((x) => (Array.isArray(x) ? x : [x, '']))),
    keep: new Map(pairs(saved.keep)), open: new Map(pairs(saved.open).slice(-2 * MAX_TERMS)),
    alive: Object.fromEntries(Object.entries(objOf(saved.alive)).filter(([, t]) => Number.isFinite(t) && now - t < RECENT_MS)),
    min: Object.fromEntries(Object.entries(objOf(saved.min)).filter(([, v]) => typeof v === 'boolean')),
    max: typeof saved.max === 'string' && saved.max ? saved.max : null,
    pan: Object.fromEntries(Object.entries(objOf(saved.pan)).filter(([k, v]) => PANELS[k] && ['min', 'hide'].includes(v))),
    pmax: PANELS[saved.pmax] ? saved.pmax : null, split: okSplit(saved.split),
  };
}
const copyOf = (k, v) => (MAPS.includes(k) ? new Map(v) : v && typeof v === 'object' ? { ...v } : v);
const entriesOf = (k, v) => (MAPS.includes(k) ? [...v] : Object.entries(v));
const snapOf = (o) => Object.fromEntries(KEYS.map((k) => [k, copyOf(k, o[k])]));
function sameOf(k, a, b) {
  if (!(a && typeof a === 'object')) return a === b;
  const x = entriesOf(k, a); const y = new Map(entriesOf(k, b));
  return x.length === y.size && x.every(([e, v]) => y.get(e) === v);
}
/** La valeur à écrire pour k: ce qu'un autre onglet a écrit (theirs), et par-dessus, entrée par entrée, ce que cet onglet a
 *  changé depuis sa dernière lecture ou écriture (mine contre base). alive: la plus récente des deux heures. */
function mergeOf(k, base, mine, theirs) {
  if (!(mine && typeof mine === 'object')) return mine !== base ? mine : theirs;
  const out = copyOf(k, theirs);
  if (k === 'alive') { for (const [e, t] of Object.entries(mine)) if (!(out[e] >= t)) out[e] = t; return out; }
  const map = MAPS.includes(k); const get = (o, e) => (map ? o.get(e) : o[e]);
  for (const e of new Set([...entriesOf(k, base), ...entriesOf(k, mine)].map((x) => x[0]))) {
    const v = get(mine, e); if (v === get(base, e)) continue;
    if (map) { if (v === undefined) out.delete(e); else out.set(e, v); } else if (v === undefined) delete out[e]; else out[e] = v;
  }
  return out;
}
/** Ce qu'un autre onglet a décidé (SHARED) vaut ici: vrai si quelque chose a changé (à redessiner). */
function adopt(c, v) { let changed = false; for (const k of SHARED) if (!sameOf(k, c[k], v[k])) { c[k] = copyOf(k, v[k]); changed = true; } return changed; }
let syncT = 0;
function redrawSoon() {
  if (syncT) return;
  syncT = setTimeout(() => { syncT = 0; if (!S.state || !S.ck) return; if (S.tab === 'cockpit' && $('#ck')) renderCockpit(); renderTeamSide(); }, 0);
}

function CK() {
  const p = S.project;
  if (!S.ck || S.ck.project !== p) {
    const s = readCk(p);
    // hold: un terminal fini dont tu te sers (focus, brouillon, agrandi) → la dernière fois; son délai repart de là
    S.ck = { project: p, focus: null, ...s, base: snapOf(s), hold: {}, seen: {}, chains: {}, detail: {}, tick: [], res: {}, snap: null,
      wins: new Map(), heads: new Map(), prs: new Map(), gitSig: '' };
  }
  return S.ck;
}
/** Écrit l'état du cockpit (ck:<projet>) sans défaire ce qu'un autre onglet du même projet y a écrit entre-temps. */
const persist = () => {
  const c = S.ck; if (!c) return; const now = Date.now();
  const theirs = readCk(c.project); const out = {};
  for (const k of KEYS) out[k] = mergeOf(k, c.base[k], c[k], theirs[k]);
  const alive = Object.fromEntries(Object.entries(out.alive).filter(([, t]) => now - t < RECENT_MS).slice(-100));
  // ouvert seulement pour un brouillon: pas enregistré (le brouillon ne survit pas au rechargement, son terminal non plus)
  const open = [...out.open].filter(([k]) => !(c.drafted && c.drafted.has(k))).slice(-2 * MAX_TERMS);
  try { localStorage.setItem(`ck:${c.project}`, JSON.stringify({ closed: [...out.closed].slice(-200), keep: [...out.keep].slice(-100), open, alive, min: out.min, max: out.max, pan: out.pan, pmax: out.pmax, split: out.split })); } catch { /* stockage indisponible */ }
  // ce qu'un autre onglet venait de décider (son événement n'est pas encore arrivé) vaut ici aussi
  if (adopt(c, out)) redrawSoon();
  c.base = snapOf(c);
};
// un autre onglet a écrit l'état de ce projet: ses décisions valent ici, sauf ce que cet onglet a changé sans l'avoir encore écrit
window.addEventListener('storage', (e) => {
  const c = S.ck; if (!c || (e.key !== null && e.key !== `ck:${c.project}`)) return;
  const theirs = readCk(c.project); const next = {};
  for (const k of SHARED) next[k] = mergeOf(k, c.base[k], c[k], theirs[k]);
  const changed = adopt(c, next);
  for (const k of SHARED) c.base[k] = copyOf(k, theirs[k]);
  if (changed) redrawSoon();
});
const runSig = (r) => `${r.id}:${r.state}`;
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
/** « 34 k », « 1,2 M »: une taille de contexte en tokens. */
const fmtK = (n) => (n < 1000 ? String(Math.round(n)) : n < 1e6 ? `${Math.round(n / 1000)} k` : `${(n / 1e6).toFixed(1).replace('.', ',')} M`);
// toutes les sessions connues (discussions et sessions épinglées comprises, team.js), par id; refait quand elles changent
let byIdFor = null; let byId = new Map();
const runById = () => { const all = knownRuns(); if (byIdFor !== all) { byIdFor = all; byId = new Map(all.map((r) => [r.id, r])); } return byId; };
/** La racine d'une session parmi toutes les sessions connues: deux sessions de même racine sont la même conversation. */
function rootOf(id) {
  const by = runById(); let x = by.get(id); let root = id;
  for (let i = 0; x && i < 60; i++) { root = x.id; x = x.parentRunId ? by.get(x.parentRunId) : null; }
  return root;
}
/** Sa console complète est ouverte (tiroir): tu lis ou écris à cet agent, son terminal ne se ferme pas derrière. */
const consoleOpen = (root) => !!(S.drawer && S.drawer.type === 'run' && S.drawer.id && rootOf(S.drawer.id) === root);
/** Un brouillon dans l'invite de son terminal (gardé en mémoire, pas au rechargement). */
const drafted = (a) => !!String(S.drafts[`ck:${S.project}:${a.key}`] || '').trim();

/** « DEV-1 », « TEST-1 », « MANAGER »: le nom d'un terminal, comme sur le croquis. */
export function termTitle(a) {
  const [base, n] = a.key.split(':');
  if (base === 'mgr') return n ? `MANAGER-${n}` : 'MANAGER';
  if (base === 'dev') return `DEV-${n}`;
  if (base === 'test') return `TEST-${n}`;
  if (base === 'sec') return n && n !== '1' ? `SÉCU-${n}` : 'SÉCURITÉ';
  return a.label.toUpperCase();
}
const agentIcon = (a) => (a.key.startsWith('mgr') ? 'person' : (GROUPS[a.group] || GROUPS.dev).icon);
/** Fermé (par toi ou tout seul) et toujours dans l'état d'alors. Un agent qui t'attend n'est jamais caché; un agent qui repart
 *  (réponse, boucle du workflow, discussion depuis sa console) revient. */
function isClosed(c, a) {
  const k = a.chain.root.id; if (!c.closed.has(k)) return false;
  if (a.run.state === 'waiting_human') return false;
  // gardé pour cette session (« Garder », rouvert): ouvert, même si un autre onglet l'a fermé au même moment (son compte à rebours)
  if (c.keep.get(k) === a.run.id) return false;
  const at = c.closed.get(k);
  if (at !== runSig(a.run) && ['pending', 'starting', 'running'].includes(a.run.state)) { c.closed.delete(k); persist(); return false; }
  return true;
}
// ordre des terminaux: ceux qui t'attendent d'abord, puis ceux qui travaillent, puis les échecs, puis les terminés
const ORDER = { wait: 0, work: 1, fail: 2, done: 3, idle: 4 };
const visible = (model) => { const c = CK(); return model.agents.filter((a) => a.run && !isClosed(c, a)).map((a, i) => [a, i]).sort((x, y) => (ORDER[botState(x[0].run)] ?? 5) - (ORDER[botState(y[0].run)] ?? 5) || x[1] - y[1]).map((x) => x[0]); };

// ---------- fermeture automatique des terminaux finis ----------
/** Où en est la fermeture d'un terminal fini (terminé ou arrêté). null: il ne se ferme pas tout seul (au travail, discussion
 *  en cours, t'attend, échec à relancer). { hold: 'keep' }: gardé ouvert (« Garder », rouvert). { hold: 'busy' }: tu t'en sers
 *  (agrandi, focus ou brouillon dans son invite, sa console complète ouverte). Sinon { at }: l'heure de sa fermeture, comptée
 *  depuis la fin de la session (une page ouverte longtemps après le ferme aussitôt) ou depuis la dernière fois que tu t'en es servi. */
function autoOf(c, a, w) {
  const r = a.run; if (!r || !ENDED.includes(r.state) || !a.chain) return null;
  const root = a.chain.root.id;
  if (c.keep.has(root)) { if (c.keep.get(root) === r.id) return { hold: 'keep' }; c.keep.delete(root); persist(); }   // la session est repartie depuis
  const ae = document.activeElement;
  const busy = c.max === a.key || drafted(a) || consoleOpen(root)
    || !!(w && ae && w.el.isConnected && w.el.contains(ae));        // même « Garder »: il ne disparaît pas sous le clavier
  if (busy) { c.hold[root] = Date.now(); return { hold: 'busy' }; }
  const end = r.finishedAt || (c.seen[r.id] ||= Date.now());
  return { at: Math.max(end, c.hold[root] || 0) + autoMs() };
}
/** Le compte à rebours d'un terminal affiché (« se ferme dans 5 s » et « Garder »); vrai quand l'heure est passée. */
function autoView(c, w) {
  const st = autoOf(c, w.a, w); const on = !!st && st.hold !== 'keep';
  w.auto.classList.toggle('hidden', !on);
  if (!on) return false;
  const left = st.at === undefined ? null : st.at - Date.now();
  if (left !== null && left <= 0) return true;
  const txt = left === null ? '' : `se ferme dans ${Math.max(1, Math.ceil(left / 1000))} s`;
  if (w.cd.textContent !== txt) w.cd.textContent = txt;
  return false;
}
/** Les terminaux finis dont l'heure est passée rejoignent « Terminés »: un terminal affiché s'efface d'abord (≈ 200 ms), les
 *  autres se replacent; pas encore affiché (page ouverte après coup, au-delà des 6 terminaux): tout de suite. */
function sweep(c, model) {
  // ce qui ne sert plus (sessions sorties de l'équipe affichée)
  const roots = new Set(model.agents.filter((a) => a.chain).map((a) => a.chain.root.id)); const runs = new Set(model.agents.filter((a) => a.run).map((a) => a.run.id));
  for (const k of Object.keys(c.hold)) if (!roots.has(k)) delete c.hold[k];
  for (const k of Object.keys(c.seen)) if (!runs.has(k)) delete c.seen[k];
  for (const a of model.agents) {
    if (!a.run || isClosed(c, a)) continue;
    const w = c.wins.get(a.key); const shown = !!w && w.el.isConnected && w.runId === a.run.id;
    if (shown && w.closing) continue;
    const st = autoOf(c, a, shown ? w : null); if (!st || st.hold || Date.now() < st.at) continue;
    if (shown && !reduced()) fadeOut(c, a, w);
    else { c.closed.set(a.chain.root.id, runSig(a.run)); persist(); }
  }
}
function fadeOut(c, a, w) {
  w.closing = true; w.el.classList.add('closing');
  setTimeout(() => {
    w.closing = false;
    if (S.ck !== c) return;                                        // autre projet entre-temps
    // entre-temps la session est repartie, ou tu t'en sers: il reste
    const cur = teamModel(S.project).agents.find((x) => x.key === a.key);
    const st = cur && cur.run && cur.run.id === a.run.id ? autoOf(c, cur, w) : null;
    if (st && !st.hold && Date.now() >= st.at) { c.closed.set(a.chain.root.id, runSig(a.run)); persist(); } else w.el.classList.remove('closing');
    if (S.tab === 'cockpit') drawTerms(teamModel(S.project));
  }, CLOSE_MS);
}
// chaque quart de seconde: le compte à rebours des terminaux finis, et leur fermeture à l'heure dite
setInterval(() => {
  const c = S.ck; if (!c || S.tab !== 'cockpit' || !c.wins.size) return;
  let due = false;
  for (const w of c.wins.values()) if (w.a && !w.closing && w.el.isConnected && autoView(c, w)) due = true;
  if (due) drawTerms(teamModel(S.project));
}, 250);
/** « Garder »: le terminal reste ouvert jusqu'à ce que tu le fermes ou que sa session reparte. */
function keepTerm(key) {
  const c = CK(); const w = c.wins.get(key); const a = w && w.a; if (!a || !a.run || !a.chain) return;
  const had = w.el.contains(document.activeElement);
  c.keep.set(a.chain.root.id, a.run.id); delete c.hold[a.chain.root.id]; persist(); updateWin(w, a);
  // « Garder » disparaît: le focus passe à l'invite du terminal (sinon à sa barre de titre), pas en haut de la page
  if (had) for (const f of [w.el.querySelector('.cmp-in:not(:disabled)'), ...[...w.el.querySelectorAll('.tw-bar button:not(:disabled)')].reverse()]) { if (!f) continue; f.focus({ preventScroll: true }); if (document.activeElement === f) break; }
}

// ---------- tâches en parallèle ----------
/** La pastille d'une tâche: sa couleur et sa clé (jamais la couleur seule), son titre complet en info-bulle. data-short: sa
 *  clé courte (« #8 » pour « DEMO-8 »), ce qu'en garde la barre de titre d'un terminal étroit (cockpit.css, data-fit). */
const shortKey = (k) => { const m = /-(\d+)$/.exec(k); return m ? `#${m[1]}` : k.length > 4 ? `${k.slice(0, 3)}…` : k; };
function taskChip(t) {
  return h('span', { class: `tg-chip tg${t.color}`, 'data-short': shortKey(t.key), title: `${t.key} — ${t.title}${t.wf ? ` (workflow ${t.wf})` : ''}` }, h('i', { 'aria-hidden': 'true' }), h('span', { text: t.key }));
}
const tgId = (a) => (a.task && !a.task.adhoc ? a.task.id : '');
/** Ce que fait un dev d'équipe pour la tâche: sa sous-tâche dans la vue de l'équipe du lancement (c.prs), trouvée par sa session. */
function subtaskOf(c, a) {
  const snap = a.run.pipelineRunId && c.prs.get(a.run.pipelineRunId); if (!snap || !snap.steps) return null;
  const me = rootOf(a.run.id);
  for (const s of snap.steps) for (const t of (s.team && s.team.tasks) || []) if (t.runId && t.title && (t.runId === a.run.id || rootOf(t.runId) === me)) return t;
  return null;
}
/** Les terminaux affichés, par tâche: d'abord celle où un agent t'attend, puis celles au travail, puis de la plus ancienne à la
 *  plus récente; dans chaque tâche, l'ordre habituel (t'attend, travaille, échec, terminé). Sans workflow: « Sessions ». */
function taskGroups(model, top) {
  const by = new Map();
  for (const a of top) {
    const id = tgId(a); let g = by.get(id);
    if (!g) by.set(id, g = { id, task: a.task, agents: [], rank: 9 });
    g.agents.push(a); g.rank = Math.min(g.rank, ORDER[botState(a.run)] ?? 5);
  }
  for (const g of by.values()) g.created = g.task.created || Math.min(...model.agents.filter((a) => a.run && tgId(a) === g.id).map((a) => a.chain.root.createdAt));
  return [...by.values()].sort((x, y) => Math.min(x.rank, 2) - Math.min(y.rank, 2) || x.created - y.created);
}
/** Le lancement d'un workflow, dans son graphe (page Projets). */
function openWf(run) {
  S.proj = S.project;
  const ps = pipesOf(S.project);                                    // les siens, puis les communs
  const pipe = ps.find((x) => x.name === run.pipeline) || ps.find((x) => x.file.replace(/\.ya?ml$/, '') === run.pipeline) || ps[0];
  S.pipelineId = pipe ? pipe.id : ''; S.runId = run.id; S.snap = null; S.defn = null; S.hooks.goTab('canvas');
}
/** Clic sur l'en-tête d'une tâche: sa carte (comme depuis le tableau), sinon le lancement de son workflow; « Sessions »: la page Sessions. */
function openTask(t) {
  if (t.adhoc) S.hooks.goTab('sessions');
  else if (t.card) S.hooks.openDrawer({ type: 'task', id: t.card.id });
  else openWf({ id: t.id, pipeline: t.wf });
}
const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;
/** L'en-tête d'une tâche dans la grille (dès deux tâches): sa couleur, sa clé, son titre, son workflow, ses agents. Gardé d'un
 *  rafraîchissement à l'autre (pas de clignotement), redessiné seulement quand il change. */
function groupHead(c, g, model) {
  const t = g.task; const all = model.agents.filter((a) => a.run && tgId(a) === g.id);
  const n = (s) => all.filter((a) => botState(a.run) === s).length; const stopped = all.filter((a) => a.run.state === 'cancelled').length;
  // arrêtés: comme leur terminal (« arrêté », ■), pas « terminé »
  const st = n('wait') ? [`${n('wait')} t'attend${n('wait') > 1 ? 'ent' : ''}`, 'live wait'] : n('work') ? [`${n('work')} au travail`, 'live ok'] : n('fail') ? [plural(n('fail'), 'en échec', 'en échec'), 'bad']
    : stopped ? [plural(stopped, 'arrêté'), 'outline'] : [all.length > 1 ? 'terminés' : 'terminé', 'outline'];
  let x = c.heads.get(g.id);
  if (!x) { x = { el: h('button', { class: 'ghost tw-gh', type: 'button', 'data-key': `tg:${g.id || 'sessions'}`, onclick: () => openTask(x.task) }), sig: '' }; c.heads.set(g.id, x); }
  x.task = t;
  const sig = JSON.stringify([t.key, t.title, t.wf, t.color, !!t.card, all.length, st]);
  if (x.sig === sig) return x.el;
  x.sig = sig;
  x.el.className = `ghost tw-gh tg${t.color}${t.adhoc ? ' adhoc' : ''}`;
  x.el.dataset.tg = g.id || 'sessions';
  const go = t.adhoc ? 'ouvrir la page Sessions' : t.card ? 'ouvrir la tâche' : 'voir le lancement du workflow';
  x.el.title = t.adhoc ? `Sessions lancées à la main : ${go}` : `${t.key} — ${t.title}${t.wf ? ` · workflow ${t.wf}` : ''} : ${go}`;
  x.el.setAttribute('aria-label', `${t.adhoc ? 'Sessions lancées à la main' : `Tâche ${t.key}, ${t.title}`}${t.wf ? `, workflow ${t.wf}` : ''} : ${plural(all.length, 'agent')}, ${st[0]}. ${go[0].toUpperCase()}${go.slice(1)}.`);
  // sans carte, la « clé » est le début de la tâche: son texte entier, une seule fois
  const long = !t.card && !t.adhoc && t.title.startsWith(t.key.replace(/…$/, ''));
  fill(x.el, h('i', { class: 'tw-gh-bar', 'aria-hidden': 'true' }), h('b', { class: `tw-gh-k${long ? ' long' : ''}`, text: long ? t.title : t.key }),
    t.adhoc ? h('span', { class: 'tw-gh-t muted', text: 'lancées à la main' }) : long ? null : h('span', { class: 'tw-gh-t', text: t.title }),
    h('span', { class: 'grow' }), t.wf ? h('span', { class: 'tw-gh-wf' }, icon('merge', 'xs'), h('span', { text: t.wf })) : null,
    h('span', { class: 'tw-gh-n', text: plural(all.length, 'agent') }), h('span', { class: `bdg ${st[1]}` }, st[1].startsWith('live') ? h('span', { class: 'sd' }) : null, st[0]), icon('right', 'xs'));
  return x.el;
}
const gcd = (x, y) => (y ? gcd(y, x % y) : x);
/** Lignes de la grille des terminaux: un en-tête de tâche, « + N autres agents » et les terminaux fermés prennent leur hauteur;
 *  les rangées de terminaux se partagent le reste (--tw-row). Sans ligne pleine largeur: les rangées de toujours (cockpit.css).
 *  Pas de trou, et pas de terminal écrasé à côté d'un très large: la dernière rangée d'une tâche (ou de la grille) se partage
 *  à parts égales. Pour cela chaque colonne est coupée en k pistes (k: multiple commun du nombre de terminaux de ces rangées). */
function layoutRows(el) {
  const kids = [...el.children]; const full = (x) => x.matches('.tw-gh, .tw-more, .tw-closed');
  let v = ''; let tracks = ''; const span = new Map();
  if (!el.classList.contains('has-max')) {                        // agrandi: un seul terminal, toute la zone (cockpit.css)
    // autant de colonnes que la grille « auto-fit » de cockpit.css (au moins --tw-min de large chacune)
    const cs = getComputedStyle(el); const gap = parseFloat(cs.columnGap) || 0;
    const width = el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const cols = Math.max(1, Math.floor((width + gap) / ((parseFloat(cs.getPropertyValue('--tw-min')) || 300) + gap)));
    const rows = []; const runs = []; let run = [];
    const flush = () => { if (run.length) runs.push(run); for (let k = Math.ceil(run.length / cols); k > 0; k--) rows.push('var(--tw-row)'); run = []; };
    for (const x of kids) { if (full(x)) { flush(); rows.push('auto'); } else if (x.classList.contains('empty')) { flush(); rows.push('var(--tw-row)'); } else run.push(x); }
    flush();
    const k = runs.reduce((m, r) => { const left = r.length % cols; return left ? (m / gcd(m, left)) * left : m; }, 1);
    for (const r of runs) { const left = r.length % cols; r.forEach((x, i) => span.set(x, left && i >= r.length - left ? (cols * k) / left : k)); }
    tracks = `repeat(${cols * k}, minmax(0, 1fr))`;
    if (kids.some(full)) v = rows.join(' ');
  }
  if (el.dataset.rows !== v) { el.dataset.rows = v; el.style.gridTemplateRows = v; }
  if (el.dataset.cols !== tracks) { el.dataset.cols = tracks; el.style.gridTemplateColumns = tracks; }
  for (const x of kids) {
    if (!x.classList.contains('tw') || x.classList.contains('empty')) continue;
    const want = span.get(x) > 1 ? String(span.get(x)) : '';
    if ((x.dataset.span || '') !== want) { if (want) { x.dataset.span = want; x.style.gridColumn = `span ${want}`; } else { delete x.dataset.span; x.style.removeProperty('grid-column'); } }
  }
}
// la largeur change (fenêtre, barre latérale): autant de colonnes, d'autres rangées
let rowsObs = null;
function watchRows(el) {
  if (rowsObs && rowsObs.el === el) return;
  if (rowsObs) rowsObs.disconnect();
  let w = 0;
  rowsObs = new ResizeObserver((es) => { const nw = Math.round(es[0].contentRect.width); if (nw !== w) { w = nw; requestAnimationFrame(() => { if (el.isConnected) layoutRows(el); }); } });
  rowsObs.el = el; rowsObs.observe(el);
}
const ST_FR = { work: ['travaille', 'ok'], wait: ['t\'attend', 'wait'], done: ['terminé', 'outline'], fail: ['échec', 'bad'], idle: ['libre', 'outline'] };
const cap = (t) => (t ? t[0].toUpperCase() + t.slice(1) : t);
/** « 42 s », « 3 min 05 s », « 1 h 12 min » (minuteur de la ligne d'état). */
export function dur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
}
setInterval(() => { for (const el of document.querySelectorAll('.tw-status [data-since]')) el.textContent = dur(Date.now() - Number(el.dataset.since)); }, 1000);

// ---------- sessions épinglées sorties de l'état du hub ----------
/** La sous-chaîne d'une racine: elle et ses reprises (pas ses ancêtres: la racine reste celle que le cockpit connaît). */
function subtree(root, list, parentOf) {
  const ids = new Set([root]); let more = true;
  while (more) { more = false; for (const x of list) if (!ids.has(x.id) && ids.has(parentOf(x))) { ids.add(x.id); more = true; } }
  return list.filter((x) => ids.has(x.id));
}
let prevRuns = [];        // les sessions de l'état précédent: une session épinglée qui vient d'en sortir y est reprise telle quelle
let pinnedAt = 0;         // la dernière relecture: plus de 20 s (autre page, veille), l'état précédent ne dit plus tout
/** L'état du hub ne liste que ses 60 dernières sessions, tous projets confondus: un terminal gardé, ouvert ou encore dans
 *  « Terminés » en sort quand d'autres projets travaillent. Sa chaîne entière (la racine et ses reprises) est reprise de l'état
 *  précédent, sinon relue par son id (sa chaîne, puis la dernière en entier), et rangée dans pinStore (team.js), que teamModel
 *  ajoute à l'équipe. Entière, même ce que l'état liste encore, et recopiée de lui à chaque fois: quand il en oublie une
 *  session, elle est déjà là, à jour (sinon un dessin d'ici la relecture montrerait une session plus ancienne de la chaîne, et
 *  « Garder » serait perdu). Relue seulement quand elle a pu changer sans que l'état le dise: une de ses sessions au travail
 *  qu'il ne liste plus, une reprise qu'elle n'a pas, la session montrée qu'elle n'a pas, ou le cockpit n'était pas affiché
 *  (une reprise a pu apparaître, une discussion depuis la page Tâches, et ressortir de l'état entre-temps). */
async function loadPinned(c) {
  const base = (S.state && S.state.runs) || []; const have = new Map(base.map((r) => [r.id, r]));
  const want = new Map();                                        // racine → la session montrée (null: la dernière de sa chaîne)
  for (const [root, id] of c.keep) want.set(root, id);
  for (const [root, sig] of c.open) if (!want.has(root)) want.set(root, String(sig).split(':')[0]);   // runSig: « r_…:état »
  const now = Date.now(); for (const [root, t] of Object.entries(c.alive)) if (now - t < RECENT_MS && !want.has(root)) want.set(root, null);
  const store = pinStore.roots; let changed = false;
  for (const k of [...store.keys()]) if (!want.has(k) || have.has(k)) { store.delete(k); changed = true; }   // plus épinglée, ou revenue
  for (const x of store.values()) x.runs = x.runs.map((r) => have.get(r.id) || r);                         // à jour de l'état
  const away = now - pinnedAt > 20_000; pinnedAt = now;
  const stale = (x) => away || x.runs.some((r) => ACTIVE.includes(r.state) && !have.has(r.id)) || base.some((r) => x.ids.has(r.parentRunId) && !x.ids.has(r.id));
  const prev = prevRuns; prevRuns = base; const gone = [];
  await Promise.all([...want].filter(([root]) => !have.has(root)).map(async ([root, id]) => {
    const cur = store.get(root);
    if (cur && (!id || cur.ids.has(id)) && !stale(cur)) return;
    // elle vient de sortir de l'état: telle que l'état précédent et le nouveau (plus à jour) la listaient
    let runs = !cur && !away && prev.some((r) => r.id === root) ? subtree(root, [...new Map([...prev, ...base].map((r) => [r.id, r])).values()], (r) => r.parentRunId) : null;
    if (!runs) {
      let read = false;
      try {
        const list = subtree(root, await api(`/api/runs/${root}/chain`), (x) => x.parent); read = true;
        const last = list.reduce((m, x) => (!m || x.at >= m.at ? x : m), null); if (!last) return;
        const full = have.get(last.id) || await api(`/api/runs/${last.id}`);
        runs = list.map((x) => have.get(x.id) || (x.id === last.id ? full : { id: x.id, parentRunId: x.parent || null, createdAt: x.at, state: x.state, repo: full.repo, nodeId: x.node, chat: x.chat }));
      } catch (e) { if (e.status === 404 && !read) { store.delete(root); changed = true; gone.push(root); } return; }   // effacée: plus rien à montrer
    }
    store.set(root, { ids: new Set(runs.map((r) => r.id)), runs }); changed = true;
  }));
  // ses épingles tombent avec elle (session ou projet effacés): sinon elle serait redemandée à chaque actualisation
  if (gone.length && S.ck === c) { for (const k of gone) { c.keep.delete(k); c.open.delete(k); delete c.alive[k]; } persist(); }
  if (changed) pinStore.ver++;
}

// ---------- chargement (appelé par refresh quand le cockpit est ouvert) ----------
export async function cockpitLoad() {
  const c = CK(); if (!S.project || !S.state) return;
  await loadPinned(c);
  const model = teamModel(S.project);
  const vis = visible(model);
  await Promise.all(vis.map(async (a) => {
    const root = a.chain.root.id; const cur = c.chains[root];
    if (!cur || cur.lastId !== a.run.id || cur.state !== a.run.state) {
      const list = await api(`/api/runs/${root}/chain`).catch(() => (cur ? cur.list : [{ id: a.run.id, state: a.run.state, prompt: '', kind: 'agent' }]));
      c.chains[root] = { lastId: a.run.id, state: a.run.state, list };
    }
    await Promise.all(c.chains[root].list.slice(-6).map((x) => loadFeed(x.id).catch(() => {})));
    if (a.run.state === 'waiting_human') { const k = `${a.run.id}:${a.run.waitingFor}`; if (!c.detail[k]) c.detail[k] = await api(`/api/runs/${a.run.id}`).catch(() => null); }
  }));
  // les workflows du projet en cours (sinon le dernier): une bande d'étapes chacun dans « Workflow »
  const prs = (S.state.pipelineRuns || []).filter((x) => x.repo === S.project);
  const live = prs.filter((x) => ['running', 'waiting', 'stuck'].includes(x.state)).slice(0, 3);
  const pick = live.length ? live : prs.slice(0, 1);
  const old = new Map((c.snaps || []).map((x) => [x.id, x]));
  c.snaps = (await Promise.all(pick.map((x) => api(`/api/pipeline-runs/${x.id}`).catch(() => old.get(x.id) || null)))).filter(Boolean);
  // les lancements des terminaux affichés: la sous-tâche de chaque dev d'équipe (relus tant qu'ils tournent, gardés une fois finis)
  for (const s of c.snaps) c.prs.set(s.id, s);
  const want = [...new Set(vis.map((a) => a.run.pipelineRunId).filter(Boolean))];
  await Promise.all(want.filter((id) => !c.snaps.some((s) => s.id === id)).slice(0, 6).map(async (id) => {
    const pr = prs.find((x) => x.id === id); const cur = c.prs.get(id);
    if (cur && pr && cur.state === pr.state && !['running', 'waiting', 'stuck'].includes(pr.state)) return;
    const s = await api(`/api/pipeline-runs/${id}`).catch(() => null); if (s) c.prs.set(id, s);
  }));
  for (const id of c.prs.keys()) if (!want.includes(id) && !c.snaps.some((s) => s.id === id)) c.prs.delete(id);
  loadGit(S.project).then(() => { if (S.tab === 'cockpit') drawGit(); });
}

// ---------- barre de titre d'un terminal: le nom de l'agent n'est jamais coupé ----------
// Tant que la barre déborde, ses pastilles se resserrent, dans cet ordre (data-fit, cockpit.css): 1 « ↻ contexte » → « ↻ »
// (le texte reste en info-bulle); 2 des espacements plus serrés; 3 la pastille de la tâche → son point et sa clé courte
// (« #8 »); 4 sans l'icône de l'agent; 5 la tâche → son point seul; 6 espacements au plus serré; 7 sans « ↻ » (info-bulle du
// nom, nom du terminal); 8 sans la pastille de la tâche (sa couleur: le liseré du terminal; sa clé: l'en-tête du groupe,
// l'info-bulle du nom et le nom du terminal). L'état garde son mot jusque-là; 9, en dernier recours seulement (nom très long):
// son point ou son signe (le mot en info-bulle et pour les lecteurs d'écran). Mesuré, pas deviné: le nom, la tâche, la reprise,
// l'état et « Arrêter » changent la place.
const FIT_MAX = 9;
function fitBar(w) {
  const bar = w.bar; if (!bar.isConnected || !bar.clientWidth) return;
  for (let lv = 0; ; lv++) {
    const v = Array.from({ length: lv }, (_, i) => i + 1).join(' ');
    if ((w.el.dataset.fit || '') !== v) { if (v) w.el.dataset.fit = v; else delete w.el.dataset.fit; }
    if (lv >= FIT_MAX || bar.scrollWidth <= bar.clientWidth + 1) break;
  }
}
// une seule mesure par terminal, après le dessin en cours (colonnes comprises) et avant l'affichage
const toFit = new Set(); let fitQueued = false;
function queueFit(w) { toFit.add(w); if (fitQueued) return; fitQueued = true; queueMicrotask(() => { fitQueued = false; const ws = [...toFit]; toFit.clear(); for (const x of ws) fitBar(x); }); }
// un terminal change de largeur (fenêtre, colonnes, panneau voisin réduit ou agrandi): sa barre est réajustée
const fitObs = typeof ResizeObserver === 'function' ? new ResizeObserver((es) => { for (const e of es) { const w = e.target.__tw; const nw = Math.round(e.contentRect.width); if (w && nw !== w.obsW) { w.obsW = nw; queueFit(w); } } }) : null;
function dropWin(c, k, w) { w.el.remove(); if (fitObs) fitObs.unobserve(w.el); toFit.delete(w); c.wins.delete(k); }
function clearWins(c) { for (const [k, w] of [...c.wins]) dropWin(c, k, w); }

// ---------- terminaux ----------
function makeWin(a) {
  const key = a.key; const w = { key, runId: null, actSig: '', resKey: undefined };
  const feed = h('div', { class: 'feed cc compact tw-body', role: 'log', 'aria-live': 'off' });
  const acts = h('div', { class: 'tw-acts hidden' });
  const cmp = composer(`ck:${S.project}:${key}`, { onSent: async () => { await S.hooks.refresh(); } });
  const name = h('b', { class: 'tw-name' }); const sub = h('span', { class: 'tw-sub' });
  // sa sous-tâche (dev d'équipe) sur sa propre ligne, sous la barre de titre, quand le terminal est trop étroit pour l'y écrire:
  // deux devs de la même tâche se distinguent par ce qu'ils font (cockpit.css, @container tw)
  const part = h('div', { class: 'tw-part hidden' });
  const tg = h('span', { class: 'tw-tg hidden' });             // la tâche de l'agent (pastille couleur + clé)
  // session reprise: l'agent continue sa session précédente sur ce projet (il connaît déjà le code)
  const ctx = h('span', { class: 'tw-ctx hidden' }, h('span', { 'aria-hidden': 'true', text: '↻' }), h('span', { class: 'lb', text: 'contexte' }));
  const res = h('span', { class: 'tw-res hidden' }); const st = h('span', { class: 'tw-st' }); const av = h('span', { class: 'tw-av' });
  const status = h('div', { class: 'tw-status', 'aria-live': 'polite' });
  res.setAttribute('aria-hidden', 'true');                      // la ligne d'état dit déjà ce que fait l'agent
  // agent fini: « se ferme dans 5 s » et « Garder » au bout de la ligne d'état
  // (le décompte n'est pas lu à voix haute chaque seconde: la ligne d'état est une zone annoncée)
  const cd = h('span', { class: 'tw-cd', 'aria-hidden': 'true' });
  const auto = h('span', { class: 'tw-auto hidden' }, cd, h('button', { class: 'ghost tw-keep', 'data-key': `keep:${key}`, 'aria-label': 'Garder ce terminal ouvert', title: 'Garder ce terminal ouvert (sinon il se ferme tout seul ; il se rouvre depuis « Terminés »)', onclick: () => keepTerm(key) }, 'Garder'));
  const stop = h('button', { class: 'ghost tw-btn', title: 'Arrêter l\'agent', 'aria-label': 'Arrêter l\'agent', onclick: async () => {
    if (await confirmDialog({ title: `Arrêter ${termTitle(w.a)} ?`, text: 'La session Claude Code est arrêtée ; son travail non commité est perdu.', ok: 'Arrêter', danger: true })) act(() => api(`/api/runs/${w.runId}/cancel`, 'POST', {}), 'Agent arrêté.');
  } }, icon('stop', 'xs'));
  const bar = h('div', { class: 'tw-bar', ondblclick: (e) => { if (!e.target.closest('button')) maxTerm(key); } },
    h('span', { class: 'lights' },
      h('button', { class: 'lt r', title: 'Fermer ce terminal (il revient quand l\'agent repart)', 'aria-label': 'Fermer le terminal', onclick: () => closeTerm(key) }),
      h('button', { class: 'lt y', title: 'Réduire', 'aria-label': 'Réduire le terminal', onclick: () => minTerm(key) }),
      h('button', { class: 'lt g', title: 'Agrandir', 'aria-label': 'Agrandir le terminal', onclick: () => maxTerm(key) })),
    av, name, tg, ctx, sub, h('span', { class: 'grow' }), st, stop,
    h('button', { class: 'ghost tw-btn', title: 'Console complète (sous-agents, détails)', 'aria-label': 'Ouvrir la console complète', onclick: () => S.hooks.openDrawer({ type: 'run', id: w.runId }) }, icon('expand', 'xs')));
  const el = h('div', { class: 'tw', role: 'group', 'data-key': key }, bar, part, feed, acts, status, h('div', { class: 'tw-in' }, cmp.el));
  Object.assign(w, { el, bar, feed, acts, cmp, name, sub, part, tg, ctx, res, st, av, stop, status, auto, cd, closeBtn: el.querySelector('.lt.r') });
  el.__tw = w; if (fitObs) fitObs.observe(el);
  return w;
}
function updateWin(w, a) {
  const c = CK(); const r = a.run; const s = botState(r); const act = activityOf(r);
  w.runId = r.id; w.a = a;
  const tk = a.task && !a.task.adhoc ? a.task : null;           // sa tâche (une session lancée à la main n'en a pas)
  w.el.className = `tw tc-${a.group} s-${s}${tk ? ` has-tg tg${tk.color}` : ''}${c.min[a.key] ? ' min' : ''}${c.max === a.key ? ' max' : ''}${c.focus === a.key ? ' focus' : ''}${w.closing ? ' closing' : ''}`;
  w.el.dataset.run = r.id;
  if (tk) w.el.dataset.tg = tk.id; else delete w.el.dataset.tg;
  // le nom: « APPLICATION DE TEST » devient « APP. TEST » dans un terminal étroit (la clé de sa tâche reste entière)
  const title = termTitle(a); const short = title.replace('APPLICATION DE TEST', 'APP. TEST');
  if (w.nameSig !== title) { w.nameSig = title; if (short === title) w.name.textContent = title; else fill(w.name, h('span', { class: 'nm-l', text: title }), h('span', { class: 'nm-s', text: short })); }
  const onVm = r.preview && r.previewHost;                       // l'application de test tourne sur la VM Docker; la machine de test l'a construite
  // ce qu'il fait pour la tâche: sa sous-tâche (dev d'équipe), sinon son rôle; le serveur reste écrit (et dans l'info-bulle)
  const part = onVm ? null : subtaskOf(c, a); const role = [r.role || r.stepId, r.nodeId, r.model, r.branch].filter(Boolean).join(' · ');
  const mod = r.model ? modelName(r.model) : '';                  // la version exacte de sa session, dite par Claude Code
  w.sub.textContent = onVm ? `sur ${r.previewHost}` : part ? [part.title, r.nodeId, mod].filter(Boolean).join(' · ') : [r.role || r.stepId, r.nodeId, mod].filter(Boolean).join(' · ');
  w.sub.title = onVm ? `tourne sur ${r.previewHost}, construite par ${r.nodeId}${r.branch ? ` · ${r.branch}` : ''}` : part ? `${part.title} — ${role}` : role;
  const partSig = part ? JSON.stringify([part.title, r.nodeId || '', mod, role]) : '';
  if (w.partSig !== partSig) {
    w.partSig = partSig; w.part.classList.toggle('hidden', !part); w.part.title = part ? `${part.title} — ${role}` : '';
    fill(w.part, part ? [h('span', { class: 'pt', text: part.title }), r.nodeId || mod ? h('span', { class: 'pn', text: [r.nodeId, mod].filter(Boolean).map((x) => ` · ${x}`).join('') }) : null] : null);
  }
  const tgSig = tk ? JSON.stringify([tk.id, tk.key, tk.title, tk.wf, tk.color]) : '';
  if (w.tgSig !== tgSig) { w.tgSig = tgSig; fill(w.tg, tk ? taskChip(tk) : null); w.tg.classList.toggle('hidden', !tk); }
  const reuse = r.reusedFrom ? `Cette session continue la précédente de cet agent sur ce projet${r.reuseCtx ? ` : ${fmtK(r.reuseCtx)} tokens de contexte repris` : ''}.` : '';
  // l'info-bulle du nom dit aussi ce que la barre trop étroite ne montre plus (la tâche, la session reprise)
  w.name.title = [title, tk ? `${tk.key} — ${tk.title}` : '', part ? part.title : '', onVm ? `sur ${r.previewHost}` : r.nodeId ? `sur ${r.nodeId}` : '', reuse ? 'session reprise' : ''].filter(Boolean).join(' · ');
  if (w.ctxSig !== reuse) { w.ctxSig = reuse; w.ctx.title = reuse; w.ctx.classList.toggle('hidden', !reuse); }
  w.el.setAttribute('aria-label', [termTitle(a), tk ? `tâche ${tk.key} : ${tk.title}` : '', part ? part.title : '', onVm ? `sur ${r.previewHost}` : r.nodeId ? `sur ${r.nodeId}` : '', reuse ? 'session reprise' : ''].filter(Boolean).join(', '));
  // un agent qui t'attend reste affiché: on ne peut pas fermer son terminal avant d'avoir répondu
  w.closeBtn.disabled = s === 'wait'; w.closeBtn.title = s === 'wait' ? 'Réponds d\'abord : un agent qui t\'attend reste affiché' : 'Fermer ce terminal (il revient quand l\'agent repart)';
  fill(w.av, icon(agentIcon(a), 'xs'));
  const resKey = act.res && ['running', 'starting'].includes(r.state) ? `${act.res.icon}:${act.res.label}` : '';
  if (resKey !== w.resKey) {
    fill(w.res, resKey ? [icon(act.res.icon || 'tool', 'xs'), h('span', { text: act.res.label })] : null);
    w.res.classList.toggle('hidden', !resKey); w.res.title = act.text;
    if (w.resKey !== undefined && resKey) { w.res.classList.remove('bump'); void w.res.offsetWidth; w.res.classList.add('bump'); }
    w.resKey = resKey;
  }
  const [stt, cls] = r.state === 'cancelled' ? ['arrêté', 'outline'] : ST_FR[s] || ST_FR.idle;
  const stSig = `${s}:${r.state}:${r.cost || ''}`;
  // data-mark: le signe qui remplace le mot en dernier recours (data-fit 9); au travail ou en attente, c'est le point
  const mark = r.state === 'cancelled' ? '■' : s === 'done' ? '✓' : s === 'fail' ? '✗' : s === 'idle' ? '–' : null;
  if (w.stSig !== stSig) { w.stSig = stSig; fill(w.st, h('span', { class: `bdg ${s === 'work' ? 'live ok' : s === 'wait' ? 'live wait' : cls}`, title: stt, 'data-mark': mark }, s === 'work' || s === 'wait' ? h('span', { class: 'sd' }) : null, h('span', { class: 'bt', text: stt }))); }
  // ligne d'état, comme celle de Claude Code au-dessus de l'invite: ce que fait l'agent et depuis combien de temps
  const ctxT = r.ctxTokens ? `contexte ${fmtK(r.ctxTokens)}` : '';
  // la fin: « Terminé en 56 s », puis le coût et le contexte (cachés dans un terminal étroit pendant « se ferme dans … »)
  const end = (word) => [`${word}${r.finishedAt ? ` en ${dur(r.finishedAt - r.createdAt)}` : ''}`, ...[r.cost ? fmtCost(r.cost) : '', ctxT].filter(Boolean).map((x) => h('span', { class: 'tw-x', text: ` · ${x}` }))];
  const line = s === 'work' ? [h('span', { class: 'spin', 'aria-hidden': 'true', text: '✻' }), h('span', { class: 'what', text: `${cap((act.text || 'travaille').replace(/…$/, ''))}…` }), h('span', { class: 'el', 'aria-hidden': 'true', 'data-since': String(r.createdAt), text: dur(Date.now() - r.createdAt) })]
    : s === 'wait' ? [h('span', { class: 'dotw', text: '●' }), h('span', { class: 'what', text: r.waitingFor === 'question' ? 'Te pose une question : réponds ci-dessous.' : 'Attend ton autorisation : choisis au-dessus.' })]
      : s === 'done' ? [h('span', { class: 'ok', text: '✓' }), h('span', { class: 'what' }, end('Terminé'))]
        : s === 'fail' ? [h('span', { class: 'bad', text: '✗' }), h('span', { class: 'what', text: r.state === 'lost' ? 'Le serveur ne répond plus.' : 'La session s\'est arrêtée.' })]
          : r.state === 'cancelled' ? [h('span', { class: 'stopped', 'aria-hidden': 'true', text: '■' }), h('span', { class: 'what' }, end('Arrêté'))] : null;
  const lineSig = `${s}:${r.state}:${act.text}:${r.finishedAt || ''}:${r.cost || ''}:${ctxT}`;
  if (w.lineSig !== lineSig) { w.lineSig = lineSig; fill(w.status, line, line ? w.res : null, line ? w.auto : null); w.status.className = `tw-status ${s}`; w.status.classList.toggle('hidden', !line); }
  // au travail: la taille de son contexte dans l'info-bulle de la ligne d'état
  const tip = s === 'work' && r.ctxTokens ? `Contexte de la session : ${fmtK(r.ctxTokens)} tokens` : '';
  if (tip) w.status.title = tip; else w.status.removeAttribute('title');
  autoView(c, w);
  w.stop.classList.toggle('hidden', !['running', 'starting'].includes(r.state));
  // la barre de titre est réajustée quand ce qu'elle montre change (nom, tâche, reprise, état, « Arrêter »)
  const fitSig = `${w.nameSig}|${w.tgSig}|${w.ctxSig}|${w.stSig}|${w.stop.classList.contains('hidden')}`;
  if (w.fitSig !== fitSig) { w.fitSig = fitSig; queueFit(w); }
  const ch = c.chains[a.chain.root.id];
  if (!c.min[a.key]) renderConsole(w.feed, ch ? ch.list : [{ id: r.id, state: r.state, prompt: '', kind: 'agent' }], { compact: c.max !== a.key });
  const det = c.detail[`${r.id}:${r.waitingFor}`];
  const sig = JSON.stringify([r.id, r.state, r.waitingFor, !!det]);
  if (sig !== w.actSig) {
    w.actSig = sig; let node = null;
    if (r.state === 'waiting_human' && det) node = r.waitingFor === 'question' && det.question ? questionUI(r.id, det.question, `${r.id}:q`, det.approvals) : det.approvals && det.approvals.length ? approvalUI(r.id, det.approvals, `${r.id}:a`) : null;
    else if (['failed', 'lost', 'cancelled'].includes(r.state)) node = h('div', { class: 'row' }, h('span', { class: 'hint grow', text: r.note || (r.state === 'lost' ? 'Le serveur ne répond plus.' : 'La session s\'est arrêtée.') }), retryUI(r.id));
    fill(w.acts, node); w.acts.classList.toggle('hidden', !node);
  }
  // l'application de test d'une relecture n'est pas un agent: rien à lui écrire (elle s'arrête à ta décision)
  w.cmp.el.classList.toggle('cmp-off', !!r.preview);
  w.cmp.set(r.preview ? { kind: 'none', label: termTitle(a), why: 'Application de test de la relecture : rien à écrire ici. Ouvre-la depuis la relecture ; elle s\'arrête quand tu décides.' }
    : { kind: 'run', runId: r.id, state: r.state, waitingFor: r.waitingFor, label: termTitle(a), canChat: !!r.sessionId, why: 'Pas de session Claude Code à reprendre.' });
}
function emptyTerm(model, hidden = 0) {
  const p = S.project; const conf = model.conf;
  const pipes = pipesOf(p);
  const wf = conf.workflow || (pipes[0] && pipes[0].id) || '';
  const box = h('div', { class: 'tw empty s-idle' },
    h('div', { class: 'tw-bar' }, h('span', { class: 'lights', 'aria-hidden': 'true' }, h('i', { class: 'lt r off' }), h('i', { class: 'lt y off' }), h('i', { class: 'lt g off' })), h('b', { class: 'tw-name', text: `claude — ${p}` })),
    h('div', { class: 'feed cc tw-body tw-hello' },
      h('div', { class: 'hello-box' }, h('div', { class: 'hello-t' }, h('span', { class: 'claude-c', text: '✻' }), ' Bienvenue dans le cockpit de ', h('b', { text: p })),
        h('div', { class: 'muted', text: hidden ? `Aucun terminal ouvert : ${hidden} agent${hidden > 1 ? 's' : ''} au travail (rouvre-les ci-dessous).` : 'Aucun agent ne travaille en ce moment.' })),
      h('div', { class: 'hello-tips' },
        h('div', {}, h('span', { class: 'cc-gt', text: '›' }), ' Décris une tâche ci-dessous : elle arrive dans Tâches et l\'équipe la prend avec le workflow ', h('b', { text: wf ? wf.split('/').pop().replace(/\.ya?ml$/, '') : '(aucun)' }), '.'),
        h('div', {}, h('span', { class: 'cc-gt', text: '›' }), ` Équipe réglée : ${conf.dev.manager ? 'un manager, ' : ''}${conf.dev.workers} dev(s), ${conf.test.testers} testeur(s)${conf.security.enabled ? ', la sécurité' : ''}.`))),
    h('div', { class: 'tw-in' }, launchBox(wf)));
  return box;
}
/** Invite du terminal vide: une tâche, Entrée = créée et lancée. */
function launchBox(wf) {
  const ta = h('textarea', { class: 'cmp-in', id: 'ck-launch-in', rows: 1, 'aria-label': 'Nouvelle tâche pour l\'équipe', placeholder: wf ? 'Décris la tâche à faire… (Entrée pour lancer)' : 'Crée d\'abord un workflow (page Workflows)', disabled: !wf });
  ta.value = S.drafts[`ck:launch:${S.project}`] || ''; ta.addEventListener('input', () => { S.drafts[`ck:launch:${S.project}`] = ta.value; });
  let busy = false;
  const go = async (fast = false) => {
    const text = ta.value.trim(); if (!text || !wf || busy) return;
    const [title, ...rest] = text.split('\n'); busy = true; ta.disabled = true; btn.disabled = true; quick.disabled = true;
    try {
      // un lancement qui a échoué ne recrée pas la tâche: la même carte est relancée
      const k = `ck:made:${S.project}`; const made = S.drafts[k];
      const t = made && made.text === text ? made.task : await api('/api/tasks', 'POST', { project: S.project, title: title.slice(0, 200), description: rest.join('\n').trim() || (title.length > 200 ? text : '') });
      S.drafts[k] = { text, task: t };
      await api(`/api/tasks/${t.id}/launch`, 'POST', { pipeline: wf, ...(fast ? { fast } : {}) });
      delete S.drafts[k]; delete S.drafts[`ck:launch:${S.project}`]; ta.value = ''; toast(fast ? `${t.key} créée et lancée en rapide : un seul dev, puis ta relecture.` : `${t.key} créée et lancée : l'équipe la prend.`); await S.hooks.refresh();
    } catch (e) { toast(`Erreur : ${e.message}`); } finally { busy = false; ta.disabled = false; btn.disabled = !wf; quick.disabled = !wf; }
  };
  const quick = h('button', { class: 'cmp-go', id: 'ck-launch-fast', disabled: !wf, title: FAST_TIP, onclick: () => go(true) }, icon('bolt', 'xs'), 'Rapide');
  const btn = h('button', { class: 'primary cmp-go', disabled: !wf, onclick: () => go() }, 'Lancer');
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); go(); } });
  return h('div', { class: 'composer', 'data-mode': 'launch' }, h('div', { class: 'cmp-row' }, h('span', { class: 'cmp-gt', text: '>', 'aria-hidden': 'true' }), ta, quick, btn));
}
// la marque d'un terminal fermé: ce que fait son agent
const MARK = { done: ['✓', 'ok', 'terminé'], cancelled: ['■', 'stopped', 'arrêté'], failed: ['✗', 'bad', 'échec'], lost: ['✗', 'bad', 'ne répond plus'] };
/** Les indices de want qui restent en place: la plus longue suite déjà dans le bon ordre (seq: leur place actuelle, -1 si nouveau). */
function stayers(seq) {
  const tails = []; const prev = seq.map(() => -1);
  seq.forEach((v, i) => {
    if (v < 0) return;
    let lo = 0; let hi = tails.length; while (lo < hi) { const m = (lo + hi) >> 1; if (seq[tails[m]] < v) lo = m + 1; else hi = m; }
    if (lo) prev[i] = tails[lo - 1]; tails[lo] = i;
  });
  const out = new Set(); for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) out.add(i);
  return out;
}
/** Range les enfants de el dans l'ordre want en déplaçant le moins d'éléments possible. Chrome remet en haut le défilement
 *  d'un élément déplacé: le fil d'un terminal (et ses actions, son invite) le retrouve, ou reste collé en bas s'il suivait la fin. */
function place(el, want) {
  const set = new Set(want); for (const x of [...el.children]) if (!set.has(x)) x.remove();
  const at = new Map([...el.children].map((x, i) => [x, i]));
  const stay = stayers(want.map((x) => (at.has(x) ? at.get(x) : -1)));
  let next = null;
  for (let i = want.length - 1; i >= 0; i--) {
    const x = want[i];
    if (!stay.has(i)) {
      const keep = at.has(x) ? [...x.querySelectorAll('.tw-body, .tw-acts, .tw-in textarea')].map((e) => [e, e.scrollTop, e.scrollLeft]) : [];
      el.insertBefore(x, next);
      for (const [e, t, l] of keep) { if (e.__cc && e.__cc.pinned) e.scrollTop = e.scrollHeight; else { e.scrollTop = t; e.scrollLeft = l; } }
    }
    next = x;
  }
}
function drawTerms(model) {
  const el = $('#ck-terms'); if (!el) return; const c = CK();
  watchRows(el);
  sweep(c, model);                                               // les terminaux finis dont l'heure est passée rejoignent « Terminés »
  const vis = visible(model); const top = vis.slice(0, MAX_TERMS);
  // ouverts: ceux qui restent ouverts d'eux-mêmes, avec l'état de leur session; l'équipe les garde tant qu'ils le restent
  // (team.js), même si le cockpit n'est plus redessiné (autre page, veille). Ce qui le reste quand tu quittes le cockpit: au
  // travail, t'attend, échec, gardé, agrandi; un brouillon dans son invite aussi, mais pas après un rechargement (le brouillon
  // ne le survit pas: pas enregistré, c.drafted). Pas un terminal qui se ferme tout seul (compte à rebours), ni un terminal fini
  // dont tu te sers seulement en ce moment (le focus dans son invite, sa console complète ouverte): quitté, il se ferme à
  // l'heure dite. Affichés: encore RECENT_MS après (alive), fermés ils restent dans « Terminés ». Un ouvert dont l'équipe ne
  // connaît pas la session (sortie de l'état du hub pendant que tu étais sur une autre page ou un autre projet, pas encore
  // relue: loadPinned) le reste
  const stays = (a) => {
    const w = c.wins.get(a.key); const st = autoOf(c, a, w && w.el.isConnected && w.runId === a.run.id ? w : null);
    return !st || st.hold === 'keep' || (st.hold === 'busy' && c.max === a.key) ? 'saved' : st.hold === 'busy' && drafted(a) ? 'draft' : '';
  };
  const open = new Map(); const drafts = new Set();
  for (const a of top) { const y = stays(a); if (!y) continue; open.set(a.chain.root.id, runSig(a.run)); if (y === 'draft') drafts.add(a.chain.root.id); }
  const was = c.drafted || new Set(); const draftNew = drafts.size !== was.size || [...drafts].some((k) => !was.has(k)); c.drafted = drafts;
  const known = runById();
  for (const [k, v] of c.open) if (!open.has(k) && !known.has(k) && open.size < 2 * MAX_TERMS) open.set(k, v);
  const openNew = open.size !== c.open.size || [...open].some(([k, v]) => c.open.get(k) !== v) || draftNew; if (openNew) c.open = open;
  const now = Date.now(); for (const k of Object.keys(c.alive)) if (now - c.alive[k] >= RECENT_MS) delete c.alive[k];
  for (const a of top) c.alive[a.chain.root.id] = now;
  if (openNew || (top.length && now - (c.aliveSaved || 0) > 30_000)) { c.aliveSaved = now; persist(); }   // une page rechargée les retrouve
  const closed = model.agents.filter((a) => a.run && isClosed(c, a));
  // le terminal agrandi n'est plus affiché (parti, au-delà des 6): rétabli. Fermé dans cet onglet seulement, il reste agrandi
  // pour les autres onglets du même projet (la disposition est partagée): cet onglet ne défait pas ce que tu y as réglé
  const maxOn = !!c.max && top.some((a) => a.key === c.max);
  if (c.max && !maxOn && !closed.some((a) => a.key === c.max)) c.max = null;
  el.classList.toggle('has-max', maxOn);
  // les terminaux fermés, à rouvrir: « Terminés » (fermés tout seuls ou par toi, l'agent a fini) puis « Fermés » (l'agent continue)
  const closedRow = () => {
    let rest = el.querySelector('.tw-closed');
    if (!closed.length) { rest?.remove(); return null; }
    if (!rest) rest = h('div', { class: 'tw-closed' });
    const fin = closed.filter((a) => ENDED.includes(a.run.state)); const other = closed.filter((a) => !ENDED.includes(a.run.state));
    const btn = (a) => { const m = MARK[a.run.state] || ['●', 'work', 'au travail'];
      return h('button', { class: 'ghost sm', 'data-key': `reopen:${a.key}`, title: `Rouvrir le terminal de ${termTitle(a)} (${m[2]}${tgId(a) ? ` · ${a.task.key} — ${a.task.title}` : ''})`, onclick: () => reopenTerm(a) },
        h('span', { class: `tw-mk ${m[1]}`, 'aria-hidden': 'true', text: m[0] }), h('span', { text: termTitle(a) }), tgId(a) ? taskChip(a.task) : null); };
    fill(rest, fin.length ? h('span', { class: 'tw-tray' }, h('span', { class: 'muted', text: 'Terminés :' }), fin.map(btn)) : null,
      other.length ? h('span', { class: 'tw-tray' }, h('span', { class: 'muted', text: 'Fermés :' }), other.map(btn)) : null);
    return rest;
  };
  if (!top.length) {
    // aucun terminal ouvert: l'accueil (avec l'invite pour lancer une tâche) et, s'il y en a, les terminaux fermés à rouvrir
    clearWins(c); c.heads.clear(); const hidden = closed.filter((a) => ACTIVE.includes(a.run.state)).length; const sig = `${hidden}`;
    const cur = el.querySelector('.tw.empty');
    if (!cur || cur.dataset.sig !== sig) { const box = emptyTerm(model, hidden); box.dataset.sig = sig; fill(el, box); }
    for (const x of [...el.children]) if (!x.classList.contains('empty') && !x.classList.contains('tw-closed')) x.remove();
    const rest = closedRow(); if (rest && rest.parentNode !== el) el.append(rest);
    layoutRows(el); return;
  }
  el.querySelector('.tw.empty')?.remove();
  // plusieurs tâches: les terminaux de chacune ensemble, sous son en-tête (les 6 gardés sont les plus utiles, tâches confondues)
  const groups = taskGroups(model, top); const grouped = groups.length > 1;
  const before = document.activeElement;
  const keep = new Set(top.map((a) => a.key)); const heads = new Set(grouped ? groups.map((g) => g.id) : []);
  for (const [k, w] of [...c.wins]) if (!keep.has(k)) dropWin(c, k, w);
  for (const [k, x] of c.heads) if (!heads.has(k)) { x.el.remove(); c.heads.delete(k); }
  // chaque élément à sa place, en déplaçant le moins possible: le focus, le brouillon et le défilement restent (place())
  const want = []; const todo = [];
  for (const g of groups) {
    if (grouped) want.push(groupHead(c, g, model));
    for (const a of g.agents) { let w = c.wins.get(a.key); if (!w) { w = makeWin(a); c.wins.set(a.key, w); } want.push(w.el); todo.push([w, a]); }
  }
  const more = vis.slice(MAX_TERMS); let tail = el.querySelector('.tw-more');
  if (more.length) {
    if (!tail) tail = h('div', { class: 'tw-more' });
    fill(tail, h('span', { text: `+ ${more.length} autre${more.length > 1 ? 's' : ''} agent${more.length > 1 ? 's' : ''} : ` }), more.map((a) => h('button', { class: 'sm', 'data-key': `more:${a.key}`, title: `Console de ${termTitle(a)}${tgId(a) ? ` · ${a.task.key} — ${a.task.title}` : ''}`, onclick: () => S.hooks.openDrawer({ type: 'run', id: a.run.id }) }, h('span', { text: termTitle(a) }), tgId(a) ? taskChip(a.task) : null)));
    want.push(tail);
  }
  const rest = closedRow(); if (rest) want.push(rest);
  place(el, want);
  for (const [w, a] of todo) updateWin(w, a);
  // un terminal déplacé (un autre agent t'attend et passe devant) garde le focus de ce que tu étais en train d'écrire
  if (before && before !== document.activeElement && el.contains(before)) before.focus({ preventScroll: true });
  layoutRows(el);
}
function closeTerm(key) {
  const c = CK(); const a = teamModel(S.project).agents.find((x) => x.key === key);
  if (a && a.chain && a.run && a.run.state !== 'waiting_human') { c.closed.set(a.chain.root.id, runSig(a.run)); c.keep.delete(a.chain.root.id); }
  if (c.max === key) c.max = null; persist(); drawTerms(teamModel(S.project));
  const next = $('#ck-terms .tw .lt.r:not(:disabled), #ck-terms .tw-closed button, #ck-launch-in'); if (next) next.focus({ preventScroll: true });
}
/** « Rouvrir »: le terminal revient et le focus le suit (son invite si on peut y écrire, sinon sa barre de titre: la console
 *  complète, pas le bouton qui le refermerait). Un agent fini rouvert reste ouvert (comme « Garder »), sans se refermer aussitôt. */
function reopenTerm(a) {
  const c = CK(); c.closed.delete(a.chain.root.id);
  if (ENDED.includes(a.run.state)) c.keep.set(a.chain.root.id, a.run.id);
  persist(); drawTerms(teamModel(S.project));
  const w = c.wins.get(a.key);
  const fs = w ? [w.el.querySelector('.cmp-in:not(:disabled)'), ...[...w.el.querySelectorAll('.tw-bar button:not(:disabled)')].reverse()]
    : [$(`#ck-terms [data-key="more:${a.key}"]`), $('#ck-terms .tw-closed button')];
  for (const f of fs) { if (!f) continue; f.focus(); if (document.activeElement === f) break; }   // réduit: l'invite est cachée
}
function minTerm(key) { const c = CK(); c.min[key] = !c.min[key]; if (c.max === key) c.max = null; persist(); drawTerms(teamModel(S.project)); }
function maxTerm(key) { const c = CK(); c.max = c.max === key ? null : key; delete c.min[key]; persist(); drawTerms(teamModel(S.project)); }

/** Clic sur un agent (barre latérale, carte, panneau Workflow, « Voir la console » d'une tâche): son terminal s'ouvre, se met
 *  en avant et clignote, même derrière un panneau ou un autre terminal agrandi (la disposition revient d'abord). */
export function focusAgent(a) {
  const c = CK();
  if (!a.run) { toast(`${a.label} est libre : lance une tâche pour lui donner du travail.`); c.focus = a.key; renderTeamSide(); return; }
  c.focus = a.key; c.closed.delete(a.chain.root.id); delete c.min[a.key];
  if (ENDED.includes(a.run.state)) c.keep.set(a.chain.root.id, a.run.id);      // tu viens le voir: il ne se ferme pas tout seul
  persist();
  if (S.tab !== 'cockpit') return;
  renderCockpit(); renderTeamSide();
  const w = c.wins.get(a.key);
  if (!w) { S.hooks.openDrawer({ type: 'run', id: a.run.id }); return; }
  // un panneau agrandi (Workflow, Tâches, Code, Git) ou un autre terminal agrandi le cache: la disposition revient d'abord
  const otherMax = !!c.max && c.max !== a.key && !!$('#ck-terms.has-max');
  if (c.pmax || otherMax) { c.pmax = null; if (otherMax) c.max = null; persist(); renderCockpit(); }
  w.el.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' }); w.el.classList.remove('flash'); void w.el.offsetWidth; w.el.classList.add('flash');
  setTimeout(() => w.cmp.focus(), reduced() ? 0 : 250);
}

// ---------- carte du workflow: serveurs, équipes, agents ----------
function drawFlow(model) {
  const el = $('#ck-flow-body'); if (!el) return;
  const conf = model.conf; const nodes = (S.state && S.state.nodes) || [];
  const roles = new Map(); const add = (ids, r) => { for (const id of ids || []) { const s = roles.get(id) || new Set(); s.add(r); roles.set(id, s); } };
  add(conf.dev.servers, 'DEV'); add(conf.test.servers, 'TEST'); if (conf.security.enabled) add(conf.security.servers, 'SÉCU');
  for (const x of conf.hosts) add([x.node], x.mode === 'host' ? 'HÉBERG.' : 'TEST + HÉBERG.');
  const live = model.agents.filter((a) => a.run && ACTIVE.includes(a.run.state)); const many = model.liveTasks > 1;
  const at = (a) => a.run.previewHost || a.run.nodeId;           // l'application de test: sur la VM Docker, pas la machine qui l'a construite
  for (const a of live) if (at(a) && !roles.has(at(a))) add([at(a)], 'autre');
  const col = (id) => { const r = roles.get(id); return r.has('DEV') ? 0 : r.has('TEST') || r.has('SÉCU') ? 1 : 2; };
  const cols = [[], [], []]; for (const id of roles.keys()) cols[col(id)].push(id);
  const box = (id) => {
    const n = nodes.find((x) => x.id === id) || { id, state: 'unknown' };
    const here = live.filter((a) => at(a) === id); const attn = here.some((a) => a.run.state === 'waiting_human');
    const apps = conf.apps.filter((x) => x.server === id);
    return h('div', { class: `fs${attn ? ' attn' : ''}${here.length ? ' busy' : ''}`, 'data-node': id },
      h('div', { class: 'fs-h' }, h('span', { class: `dot ${nodeState(n)}` }), h('b', { text: id }), attn ? h('span', { class: 'fs-attn', title: 'Un agent t\'attend ici', text: '●' }) : null),
      h('div', { class: 'fs-roles' }, [...roles.get(id)].map((r) => h('span', { class: `fr ${r === 'DEV' ? 'dev' : r === 'TEST' ? 'test' : r === 'SÉCU' ? 'sec' : r === 'autre' ? 'other' : 'host'}`, text: r }))),
      here.length || apps.length ? h('div', { class: 'fs-bots' },
        // plusieurs tâches au travail: un petit point de la couleur de sa tâche (sa clé dans l'info-bulle et le nom du bouton)
        here.map((a) => { const tk = many && tgId(a) ? a.task : null; const nm = termTitle(a).replace('APPLICATION DE TEST', 'APP. TEST').replace('MANAGER', 'MGR').replace('SÉCURITÉ', 'SÉCU');
          return h('button', { class: `fb tc-${a.group} s-${botState(a.run)}`, 'data-key': `fb:${a.key}`, title: `${a.label}${tk ? ` — ${tk.key} « ${tk.title} »` : ''} — ${activityOf(a.run).text}`, 'aria-label': tk ? `${nm}, tâche ${tk.key}` : null, onclick: () => S.hooks.focusAgent(a) },
            tk ? h('i', { class: `fb-tg tg${tk.color}`, 'aria-hidden': 'true' }) : null, icon(agentIcon(a), 'xs'), h('span', { text: nm })); }),
        apps.map((x) => h('span', { class: 'fapp', title: `Application ${x.name}` }, icon('box', 'xs'), x.name))) : h('div', { class: 'fs-idle', text: 'libre' }));
  };
  const flowOn = (i) => (i === 0 ? live.some((a) => ['test', 'sec'].includes(a.group)) : live.some((a) => a.group === 'host'));
  const parts = [];
  cols.forEach((ids, i) => {
    if (!ids.length) return;
    if (parts.length) parts.push(h('div', { class: `fl-link${flowOn(i - 1) ? ' on' : ''}`, 'aria-hidden': 'true' }, h('span')));
    parts.push(h('div', { class: 'fl-col' }, h('div', { class: 'fl-t', text: ['Développement', 'Test et sécurité', 'Hébergement'][i] }), ids.map(box)));
  });
  const PR_ST = { running: ['en cours', 'ok'], waiting: ['t\'attend', 'wait'], stuck: ['bloqué', 'bad'], done: ['terminé', 'outline'], cancelled: ['annulé', 'outline'] };
  const STEP_ST = { done: 'terminé', running: 'en cours', starting: 'démarre', pending: 'en file', merging: 'fusionne', waiting_human: 't\'attend', waiting_gate: 't\'attend (relecture)', waiting: 'attend', failed: 'échec', lost: 'perdu', skip: 'sauté', idle: 'pas encore' };
  const taskOf = (snap) => ((S.tasks && S.tasks.project === S.project && S.tasks.items) || []).find((t) => t.pipelineRunId === snap.id && !t.parentId);
  const colorOf = (id) => ((S.tkColors || {})[S.project] || {})[id] || 0;   // la couleur de sa tâche, tant qu'elle vit
  const strip = (snap) => {
    const st = PR_ST[snap.state] || [snap.state, 'outline']; const t = taskOf(snap); const col = colorOf(snap.id);
    const steps = snap.steps.filter((x) => x.type !== 'input');
    return h('div', { class: 'wf-strip', 'data-pr': snap.id },
      h('div', { class: 'wf-h' }, icon('merge', 'xs'), t ? h('span', { class: `tk-key${col ? ` wf-tg tg${col}` : ''}`, text: t.key }) : null, h('b', { text: t ? t.title : snap.pipeline, title: `${snap.pipeline}${t ? ` — ${t.title}` : ''}` }),
        h('span', { class: 'grow' }), h('span', { class: `bdg ${st[1]}`, text: st[0] }),
        h('button', { class: 'ghost sm', 'data-key': `voir:${snap.id}`, title: 'Voir ce lancement dans le graphe du workflow', 'aria-label': `Voir le workflow ${snap.pipeline}`, onclick: () => openWf(snap) }, 'Voir')),
      h('div', { class: 'wf-steps' }, steps.map((x, i) => [i ? h('span', { class: `wst-arrow${['done', 'skip'].includes(steps[i - 1].state) ? ' on' : ''}`, 'aria-hidden': 'true' }) : null,
        h('span', { class: `wst ${x.state}`, title: `${x.id} — ${STEP_ST[x.state] || x.state}` }, h('i'), x.id,
          x.team && x.team.tasks && x.team.tasks.length ? h('span', { class: 'wst-n', text: `${x.team.tasks.filter((k) => k.state === 'done').length}/${x.team.tasks.length}` }) : null)])));
  };
  const snaps = CK().snaps || [];
  const strips = snaps.length ? h('div', { class: 'wf-list' }, snaps.map(strip)) : null;
  fill(el, parts.length ? h('div', { class: 'fl' }, parts) : h('div', { class: 'hint', text: 'Aucun serveur réglé : ouvre Réglages du projet.' }), strips,
    h('div', { class: 'fl-legend' }, h('span', {}, h('i', { class: 'lg work' }), 'travaille'), h('span', {}, h('i', { class: 'lg wait' }), 't\'attend'), h('span', {}, h('i', { class: 'lg done' }), 'terminé')));
}

// ---------- code: ce que l'agent écrit, en direct ----------
function drawCode(model) {
  const el = $('#ck-code-body'); const head = $('#ck-code-who'); if (!el) return;
  const c = CK();
  const pool = model.agents.filter((a) => a.run);
  const a = pool.find((x) => x.key === c.focus) || pool.find((x) => x.run.state === 'running' && x.group === 'dev') || pool.find((x) => ACTIVE.includes(x.run.state)) || pool[0];
  if (!a) { fill(head); fill(el, h('div', { class: 'hint ck-empty', text: 'Les fichiers que modifient les agents apparaissent ici, en direct.' })); return; }
  const ch = c.chains[a.chain.root.id]; const ids = ch ? ch.list.map((x) => x.id) : [a.run.id];
  const edits = []; const files = new Map();
  for (const id of ids) for (const it of feedOf(id).items) {
    if (it.kind !== 'tool' || !it.meta) continue; const t = it.meta.tool; const inp = it.meta.input || {};
    if (!['Edit', 'MultiEdit', 'Write'].includes(t) || !inp.file_path) continue;
    const f = shortPath(inp.file_path); edits.push({ t, f, inp }); files.set(f, (files.get(f) || 0) + 1);
  }
  fill(head, h('span', { class: `tk-av tc-${a.group}` }, icon(agentIcon(a), 'xs')), h('b', { text: termTitle(a) }), (a.run.previewHost || a.run.nodeId) ? h('span', { class: 'muted', text: `· ${a.run.previewHost || a.run.nodeId}` }) : null);
  if (!edits.length) { fill(el, h('div', { class: 'hint ck-empty', text: `${termTitle(a)} n'a encore modifié aucun fichier.` })); return; }
  const last = edits[edits.length - 1];
  const diff = last.t === 'Write' ? String(last.inp.content || '').split('\n').slice(0, 40).map((l) => `+${l}`).join('\n')
    : (last.t === 'MultiEdit' ? last.inp.edits || [] : [last.inp]).slice(0, 3).map((e) => [...String(e.old_string || '').split('\n').slice(0, 12).map((l) => `-${l}`), ...String(e.new_string || '').split('\n').slice(0, 16).map((l) => `+${l}`)].join('\n')).join('\n@@\n');
  const order = [...files.keys()].reverse();
  fill(el, h('div', { class: 'cv' },
    h('div', { class: 'cv-tree' }, order.slice(0, 30).map((f) => h('div', { class: `cv-f${f === last.f ? ' on' : ''}`, title: f }, icon('file', 'xs'), h('span', { class: 'cv-n', text: f.split('/').pop() }), h('span', { class: 'cv-d' }, h('bdi', { text: f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '' })), files.get(f) > 1 ? h('span', { class: 'muted', text: `×${files.get(f)}` }) : null))),
    h('div', { class: 'cv-ed' }, h('div', { class: 'cv-tab' }, icon('file', 'xs'), h('span', { text: last.f }), h('span', { class: 'bdg outline', text: last.t === 'Write' ? 'écrit' : 'modifié' })), patchView(diff))));
}

// ---------- Git ----------
function drawGit() {
  const el = $('#ck-git-body'); if (!el || !S.project) return; const c = CK();
  // projet sur plusieurs dépôts: celui choisi dans le panneau (le sien par défaut)
  const want = (S.gitRepo || {})[S.project]; const repo = want && (projectLinks()[S.project] || []).some((l) => l.name === want) ? want : S.project;
  const st = S.git && S.git[repo];
  const sig = JSON.stringify([S.project, repo, st && st.at, st && st.error, (S.gitSel || {})[repo], (S.state.runs || []).filter((r) => r.repo === S.project && ACTIVE.includes(r.state)).map((r) => `${r.id}:${r.state}`)]);
  if (sig === c.gitSig && el.childElementCount) return; c.gitSig = sig;
  renderGitPanel(el, repo, { compact: true, root: S.project });
}
/** Le petit tableau des tâches: redessiné même avec le focus dedans (la carte suivie au clavier le garde, par data-task),
 *  seulement pas pendant que tu tapes une nouvelle tâche. */
function drawBoard() {
  const board = $('#ck-board'); const ae = document.activeElement;
  if (board && !(board.contains(ae) && ae.matches('.tk-new-in'))) miniBoard(board);
}

// ---------- panneaux: boutons de fenêtre, disposition, poignée ----------
// la série de clics en cours sur une barre de panneau: son premier clic a-t-il rétabli un panneau réduit? Alors le double
// clic de la même série ne l'agrandit pas aussitôt
let clickSeq = { restored: false };
/** L'en-tête d'un panneau, construit comme la barre de titre d'un terminal: les trois boutons de fenêtre (rouge masquer,
 *  jaune réduire, vert agrandir), l'icône, le titre, le sous-titre, puis ses actions à droite. Double clic sur la barre:
 *  agrandir ou rétablir; réduit, un clic sur sa barre le rétablit. */
function panelHead(id, { sub = null, acts = [] } = {}) {
  const p = PANELS[id];
  const lt = (cls, what) => h('button', { class: `lt ${cls}`, type: 'button', 'data-key': `pw:${what}:${id}`, onclick: (e) => { e.stopPropagation(); panelAct(id, what); } });
  const bare = (e) => !e.target.closest('button, a, input, select, textarea');
  const formOf = (e) => e.currentTarget.closest('.ck-panel').dataset.form;
  return h('div', { class: 'ck-ph',
    onclick: (e) => {
      const f = formOf(e); const restore = bare(e) && (f === 'rail' || f === 'bar');
      if (e.detail <= 1) clickSeq = { restored: restore };
      if (restore) panelAct(id, 'min');
    },
    ondblclick: (e) => { const f = formOf(e); if (bare(e) && !clickSeq.restored && (f === 'open' || f === 'max')) panelAct(id, 'max'); } },
  h('span', { class: 'lights' }, lt('r', 'hide'), lt('y', 'min'), lt('g', 'max')),
  icon(p.icon, 'xs'), h('b', { class: 'ck-pt', text: p.title }), sub, h('span', { class: 'grow' }), acts.length ? h('span', { class: 'ck-pa' }, acts) : null);
}
/** Les noms des boutons de fenêtre d'un panneau, selon son état (lus par les lecteurs d'écran, en info-bulle). */
function panelLabels(sec, id, form) {
  const t = PANELS[id].title; const [r, y, g] = sec.querySelectorAll(':scope > .ck-ph > .lights > .lt'); if (!g) return;
  const set = (b, label, tip = label) => { b.setAttribute('aria-label', label); b.title = tip; };
  const min = form === 'rail' || form === 'bar';
  set(r, `Masquer le panneau ${t}`, `Masquer le panneau ${t} (« Panneaux masqués », en haut, le rouvre)`);
  set(y, min ? `Rétablir le panneau ${t}` : `Réduire le panneau ${t}`, min ? `Rétablir le panneau ${t}` : `Réduire le panneau ${t} à sa barre (la place va aux voisins)`);
  set(g, form === 'max' ? `Rétablir la taille du panneau ${t}` : `Agrandir le panneau ${t}`, form === 'max' ? `Rétablir la taille du panneau ${t} (Échap)` : `Agrandir le panneau ${t} à tout le cockpit (double clic sur sa barre)`);
}
/** Un bouton de fenêtre d'un panneau: hide (rouge), min (jaune: réduire ou rétablir), max (vert: agrandir ou rétablir),
 *  show (rouvert depuis « Panneaux masqués »). Gardé par projet (ck:<projet>), comme les terminaux. */
function panelAct(id, what) {
  const c = CK(); const sec = $(`#ck .ck-panel[data-panel="${id}"]`);
  const ae = document.activeElement; const had = !!(sec && ae && sec.contains(ae)); const wasMax = c.pmax === id;
  if (what === 'hide') { c.pan[id] = 'hide'; if (c.pmax === id) c.pmax = null; }
  else if (what === 'min') {
    const restore = c.pan[id] === 'min' && c.pmax !== id;
    if (restore) delete c.pan[id]; else c.pan[id] = 'min';
    if (c.pmax === id) c.pmax = null;
  } else if (what === 'max') { if (c.pmax === id) c.pmax = null; else { c.pmax = id; delete c.pan[id]; } }
  else if (what === 'show') { delete c.pan[id]; if (c.pmax && c.pmax !== id) c.pmax = null; }
  persist();
  if (layoutPanels()) drawPanels();
  drawHidden();
  // masqué: le focus passe à sa pastille dans « Panneaux masqués » (Entrée le rouvre); rouvert: au panneau lui-même. Sur un
  // écran moyen ou petit le cockpit défile: la page va jusqu'à eux (le moins possible), le focus reste visible et la souris voit
  // où est allée la pastille. De même pour un panneau agrandi qui retrouve sa place, plus bas dans la page (vert, Échap, double
  // clic): la page le suit si le focus y était (son bouton vert) ou nulle part. En grand écran tout tient dans la fenêtre
  const reveal = (el) => { if (el && modeNow() !== 'wide') el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); };
  if (what === 'hide') { const pill = $(`#ck-hid [data-key="pshow:${id}"]`); if (had && pill) pill.focus({ preventScroll: true }); reveal(pill); }
  else if (what === 'show' && sec) { sec.focus({ preventScroll: true }); reveal(sec); }
  else if (wasMax && c.pmax !== id && (had || !ae || ae === document.body)) reveal(sec);
}
const RAIL = '40px';
const modeNow = () => (matchMedia('(max-width: 980px)').matches ? 'narrow' : matchMedia('(max-width: 1280px)').matches ? 'mid' : 'wide');
/** Dispose les panneaux selon leur état et la largeur (mêmes seuils que cockpit.css). Réduit: une colonne étroite (« rail »)
 *  quand un voisin de sa rangée reste ouvert, qui prend sa place; sinon sa barre seule, et la rangée rend sa hauteur. Masqué:
 *  rien. Agrandi: seul, toute la zone sous l'en-tête du cockpit. Vrai si quelque chose a changé (le contenu se redessine). */
function layoutPanels() {
  const ck = $('#ck'); if (!ck) return false; const c = CK(); const mode = modeNow();
  const top = ck.querySelector('.ck-top'); const bot = ck.querySelector('.ck-bottom'); const split = ck.querySelector('.ck-split');
  if (c.pmax && !PANELS[c.pmax]) c.pmax = null;
  const st = (id) => (c.pan[id] === 'hide' ? 'hide' : c.pan[id] === 'min' ? 'min' : 'open');
  const BOTTOM = ['tasks', 'code', 'git'];
  // rangées du bas selon la largeur: Tâches, Code et Git côte à côte; plus étroit, Tâches seule puis Code et Git; puis un par ligne
  const lines = mode === 'wide' ? [BOTTOM] : mode === 'mid' ? [['tasks'], ['code', 'git']] : [['tasks'], ['code'], ['git']];
  const form = {};
  if (c.pmax) for (const id of Object.keys(PANELS)) form[id] = id === c.pmax ? 'max' : 'off';
  else {
    form.flow = st('flow') === 'min' ? (mode === 'narrow' ? 'bar' : 'rail') : st('flow');     // à côté des terminaux, toujours ouverts
    for (const line of lines) { const open = line.some((id) => st(id) === 'open'); for (const id of line) form[id] = st(id) === 'min' ? (open ? 'rail' : 'bar') : st(id); }
  }
  const shown = (id) => form[id] !== 'hide' && form[id] !== 'off';
  const track = (id) => (form[id] === 'rail' ? RAIL : `minmax(0, ${form[id] === 'open' ? PANELS[id].fr || 1 : 1}fr)`);
  let topCols = ''; let botCols = '';
  if (c.pmax) topCols = botCols = 'minmax(0, 1fr)';
  else if (mode !== 'narrow') {                                     // en colonne (cockpit.css): une seule piste, rien à écrire
    topCols = form.flow === 'rail' ? `minmax(0, 1fr) ${RAIL}` : form.flow === 'hide' ? 'minmax(0, 1fr)' : '';
    const ids = (mode === 'wide' ? BOTTOM : ['code', 'git']).filter(shown);
    botCols = ids.length ? ids.map(track).join(' ') : 'minmax(0, 1fr)';
  }
  let changed = false;
  for (const id of Object.keys(PANELS)) {
    const sec = ck.querySelector(`.ck-panel[data-panel="${id}"]`); if (!sec || sec.dataset.form === form[id]) continue;
    sec.dataset.form = form[id]; panelLabels(sec, id, form[id]); changed = true;
  }
  for (const [el, v] of [[top, topCols], [bot, botCols]]) if ((el.dataset.cols || '') !== v) { el.dataset.cols = v; el.style.gridTemplateColumns = v; changed = true; }
  const tog = (el, cls, on) => { if (el.classList.contains(cls) !== on) { el.classList.toggle(cls, on); changed = true; } };
  tog(top, 'has-pmax', c.pmax === 'flow'); tog(bot, 'has-pmax', !!c.pmax && c.pmax !== 'flow');
  tog(bot, 'flat', !c.pmax && BOTTOM.some(shown) && !BOTTOM.some((id) => form[id] === 'open'));   // que des barres: la rangée rend sa hauteur
  tog(bot, 'empty', !c.pmax && !BOTTOM.some(shown));
  if ((ck.dataset.pmax || '') !== (c.pmax || '')) { if (c.pmax) ck.dataset.pmax = c.pmax; else delete ck.dataset.pmax; changed = true; }
  // la poignée: en grand écran, quand les deux rangées ont un contenu ouvert
  if (split) { split.classList.toggle('hidden', mode !== 'wide' || !!c.pmax || !BOTTOM.some((id) => form[id] === 'open')); applySplit(); }
  return changed;
}
/** Le contenu des panneaux, redessiné (à la taille qu'ils viennent de prendre). */
function drawPanels() { const model = teamModel(S.project); for (const id of Object.keys(PANELS)) redrawPanel(id, model); }
function redrawPanel(id, model) {
  if (id === 'flow') drawFlow(model); else if (id === 'code') drawCode(model); else if (id === 'tasks') drawBoard();
  else if (id === 'git') { CK().gitSig = ''; drawGit(); }
}
// un panneau change de largeur (rétabli, agrandi, voisin réduit ou masqué, fenêtre): son contenu se redessine à sa taille
const bodyW = new WeakMap(); const dueP = new Set(); let dueRaf = 0;
const panObs = typeof ResizeObserver === 'function' ? new ResizeObserver((es) => {
  for (const e of es) {
    const w = Math.round(e.contentRect.width); const sec = e.target.closest('.ck-panel');
    if (!w || !sec || bodyW.get(e.target) === w) continue;
    bodyW.set(e.target, w); dueP.add(sec.dataset.panel);
  }
  if (dueP.size && !dueRaf) dueRaf = requestAnimationFrame(() => {
    dueRaf = 0; const ids = [...dueP]; dueP.clear();
    if (S.tab !== 'cockpit' || !$('#ck') || !S.state) return;
    const model = teamModel(S.project); for (const id of ids) redrawPanel(id, model);
  });
}) : null;
function watchPanels() {
  if (panObs) { panObs.disconnect(); for (const b of document.querySelectorAll('#ck .ck-pb')) panObs.observe(b); }
  if (ckObs) { ckObs.disconnect(); ckObs.hs = new WeakMap(); const ck = $('#ck'); for (const x of ck ? [ck, ck.querySelector('.ck-head')] : []) if (x) ckObs.observe(x); }
}
// la largeur de la fenêtre passe un seuil de cockpit.css: les panneaux se disposent autrement
for (const q of ['(max-width: 980px)', '(max-width: 1280px)']) matchMedia(q).addEventListener('change', () => { if (S.tab === 'cockpit' && S.ck && $('#ck') && layoutPanels()) drawPanels(); });
// Échap rétablit le panneau agrandi; la fenêtre, la visionneuse, les menus et le tiroir passent d'abord (une couche à la fois:
// shell.js écoute avant ce module, app.js après, d'où le tiroir regardé ici)
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || S.tab !== 'cockpit' || S.drawer || S.projMenu || !S.ck || !S.ck.pmax || !$('#ck')) return;
  if (document.querySelector('#modal:not(.hidden), .lightbox') || $('#app')?.classList.contains('nav-open')) return;
  e.preventDefault(); panelAct(S.ck.pmax, 'max');
});
/** « Panneaux masqués : Code · Git », dans l'en-tête du cockpit: un clic rouvre le panneau. */
function drawHidden() {
  const el = $('#ck-hid'); if (!el) return; const c = CK();
  const ids = Object.keys(PANELS).filter((id) => c.pan[id] === 'hide'); const sig = ids.join(',');
  if (el.dataset.sig === sig) return; el.dataset.sig = sig;
  el.classList.toggle('hidden', !ids.length);
  fill(el, ids.length ? [h('span', { class: 'ck-hid-l', text: 'Panneaux masqués :' }),
    ids.map((id) => h('button', { class: 'ghost sm ck-hid-b', type: 'button', 'data-key': `pshow:${id}`, title: `Rouvrir le panneau ${PANELS[id].title}`, 'aria-label': `Rouvrir le panneau ${PANELS[id].title}`, onclick: () => panelAct(id, 'show') },
      icon(PANELS[id].icon, 'xs'), h('span', { text: PANELS[id].title })))] : null);
}
/** La poignée entre les terminaux (et le Workflow) en haut et les panneaux du bas: glisser (souris ou doigt) partage la
 *  hauteur; flèches haut et bas au clavier; double clic ou Entrée: la taille d'origine. Gardée par projet. */
function splitter() {
  const el = h('div', { class: 'ck-split hidden', role: 'separator', tabindex: '0', 'aria-orientation': 'horizontal', 'aria-label': 'Hauteur des terminaux et des panneaux du bas',
    title: 'Glisse pour partager la hauteur (double clic : taille d\'origine)', 'aria-valuemin': '0', 'aria-valuemax': '100' });
  let drag = null;                                // le pointeur qui tire, et où il a pris la poignée (pas de saut au départ)
  const end = (e) => { if (!drag || e.pointerId !== drag.id) return; drag = null; $('#ck')?.classList.remove('resizing'); persist(); };
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return; e.preventDefault();
    drag = { id: e.pointerId, off: e.clientY - (el.getBoundingClientRect().top + 6) };
    try { el.setPointerCapture(e.pointerId); } catch { /* pointeur déjà relâché */ } $('#ck')?.classList.add('resizing');
  });
  el.addEventListener('pointermove', (e) => { if (!drag || drag.id !== e.pointerId) return; const r = splitAt(e.clientY - drag.off); if (r !== null) setSplit(r); });
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end); el.addEventListener('lostpointercapture', end);
  el.addEventListener('dblclick', () => { setSplit(null); persist(); });
  el.addEventListener('keydown', (e) => {
    const r = splitNow(); const t = splitTotal();
    const v = { ArrowUp: r + 0.04, ArrowDown: r - 0.04, PageUp: r + 0.15, PageDown: r - 0.15, Home: 1, End: 0 }[e.key];
    if (e.key === 'Enter') { e.preventDefault(); setSplit(null); persist(); return; }
    if (v === undefined || !t) return;
    e.preventDefault(); setSplit(clampSplit(v, t)); persist();
  });
  return el;
}
const splitTotal = () => { const t = $('#ck .ck-top'); const b = $('#ck .ck-bottom'); return t && b ? t.getBoundingClientRect().height + b.getBoundingClientRect().height : 0; };
/** Bornes: au moins 200 px pour les terminaux, 140 px pour les panneaux du bas. */
function clampSplit(r, total) { const lo = Math.min(0.5, 140 / total); const hi = Math.max(0.5, 1 - 200 / total); return Math.min(hi, Math.max(lo, r)); }
function splitAt(y) {
  const t = $('#ck .ck-top'); const total = splitTotal(); if (!t || total <= 0) return null;
  return clampSplit(1 - (y - t.getBoundingClientRect().top - 6) / total, total);     // la poignée est au milieu des 12 px entre les rangées
}
function setSplit(r) { const c = CK(); c.split = r === null ? null : Math.round(r * 1e4) / 1e4; applySplit(); }
/** La part appliquée: celle que tu as choisie (gardée telle quelle), bornée à la hauteur du moment. Une fenêtre plus basse qu'au
 *  réglage (l'écran du portable après un grand écran) garde ses 200 px aux terminaux, au rechargement aussi; plus haute, la part
 *  choisie revient. Poignée cachée (écran moyen, panneau agrandi, rien d'ouvert en bas): la part ne sert pas, rien à borner. */
function splitNow() {
  const r = CK().split ?? SPLIT0; const el = $('#ck .ck-split');
  const t = el && !el.classList.contains('hidden') ? splitTotal() : 0;
  return t > 0 ? Math.round(clampSplit(r, t) * 1e4) / 1e4 : r;
}
function applySplit() {
  const ck = $('#ck'); const el = $('#ck .ck-split'); if (!ck || !el) return;
  const r = splitNow(); const v = CK().split === null && Math.abs(r - SPLIT0) < 1e-3 ? '' : String(r);   // rien de choisi ni de borné: celle de cockpit.css
  if (ck.style.getPropertyValue('--ck-split') !== v) { if (v) ck.style.setProperty('--ck-split', v); else ck.style.removeProperty('--ck-split'); }
  const pctOf = (x) => Math.round((1 - x) * 100); const pct = pctOf(r);
  // les bornes annoncées sont celles que la poignée atteint à cette hauteur (Début, Fin): au moins 200 px aux terminaux, 140 px
  // aux panneaux du bas, arrondies comme la part que Début et Fin enregistrent (setSplit); poignée cachée: rien de borné
  const t = el.classList.contains('hidden') ? 0 : splitTotal();
  const lim = t > 0 ? [pctOf(Math.round(clampSplit(1, t) * 1e4) / 1e4), pctOf(Math.round(clampSplit(0, t) * 1e4) / 1e4)] : [0, 100];
  for (const [k, v] of [['aria-valuemin', lim[0]], ['aria-valuemax', lim[1]]]) if (el.getAttribute(k) !== String(v)) el.setAttribute(k, String(v));
  if (el.getAttribute('aria-valuenow') !== String(pct)) { el.setAttribute('aria-valuenow', String(pct)); el.setAttribute('aria-valuetext', `Terminaux ${pct} %, panneaux du bas ${100 - pct} %`); }
}
// la place des deux rangées change (fenêtre plus basse, en-tête du cockpit sur deux lignes): la part est bornée de nouveau
const ckObs = typeof ResizeObserver === 'function' ? new ResizeObserver((es) => {
  let moved = false;
  for (const e of es) { const hgt = Math.round(e.contentRect.height); if (ckObs.hs.get(e.target) !== hgt) { ckObs.hs.set(e.target, hgt); moved = true; } }
  if (moved && S.tab === 'cockpit' && $('#ck')) applySplit();
}) : null;

// ---------- en-tête: compteurs et fil des ressources ----------
function drawHead(model) {
  const el = $('#ck-pills'); if (!el) return;
  const live = model.agents.filter((a) => a.run && ['running', 'starting'].includes(a.run.state)).length;
  const wait = model.agents.filter((a) => a.run && a.run.state === 'waiting_human').length;
  const open = (S.tasks && S.tasks.project === S.project ? S.tasks.items : []).filter((t) => !t.parentId && t.status !== 'done').length;
  fill(el, h('span', { class: `bdg ${live ? 'live ok' : 'outline'}` }, live ? h('span', { class: 'sd' }) : null, `${live} agent${live > 1 ? 's' : ''} au travail`),
    wait ? h('button', { class: 'bdg live wait', id: 'ck-wait-pill', onclick: () => S.hooks.openDrawer({ type: 'inbox' }) }, h('span', { class: 'sd' }), `${wait} t'attend${wait > 1 ? 'ent' : ''}`) : null,
    h('span', { class: 'bdg outline', text: `${open} tâche${open > 1 ? 's' : ''} ouverte${open > 1 ? 's' : ''}` }));
  drawTick();
}
function drawTick() {
  const el = $('#ck-tick'); if (!el) return; const c = CK();
  const fresh = c.tick.filter((t) => Date.now() - t.ts < 120_000).slice(-3);
  const sig = fresh.map((t) => t.ts).join(','); if (el.dataset.sig === sig) return; el.dataset.sig = sig;   // pas de ré-animation à chaque rafraîchissement
  fill(el, fresh.map((t) => h('div', { class: `tick tc-${t.group}`, title: `${t.who} : ${t.text} (${ago(t.ts)})` }, icon(t.icon || 'tool', 'xs'), h('b', { text: t.who }), h('span', { text: t.text }))));
}

// ---------- page ----------
function build(p) {
  // un panneau: son en-tête (comme la barre d'un terminal) puis son contenu; tabindex -1: le focus y va quand il est rouvert
  const pane = (id, body, o) => h('section', { class: `ck-panel ck-${id}`, 'data-panel': id, tabindex: '-1', 'aria-label': PANELS[id].label }, panelHead(id, o), body);
  return h('div', { id: 'ck', class: 'ck', 'data-p': p },
    h('header', { class: 'ck-head' },
      h('div', { class: 'ck-title' }, h('h2', { text: 'Cockpit' }), h('span', { class: 'sub', text: p })),
      h('div', { id: 'ck-pills', class: 'ck-pills' }),
      h('div', { id: 'ck-hid', class: 'ck-hid hidden', role: 'group', 'aria-label': 'Panneaux masqués' }),
      h('span', { class: 'grow' }), h('div', { id: 'ck-tick', class: 'ck-tick', 'aria-hidden': 'true' }),
      h('button', { onclick: () => newTaskDialog() }, icon('plus', 'xs'), 'Tâche'),
      h('button', { class: 'primary', onclick: () => newTaskDialog(true) }, icon('play', 'xs'), 'Lancer une tâche')),
    h('div', { class: 'ck-top' },
      h('section', { class: 'ck-terms', id: 'ck-terms', 'aria-label': 'Terminaux Claude Code de l\'équipe' }),
      pane('flow', h('div', { class: 'ck-pb', id: 'ck-flow-body' }), { acts: [
        h('button', { class: 'ghost sm', title: 'Créer ou adapter les workflows', onclick: () => S.hooks.goTab('workflows') }, 'Modifier'),
        h('button', { class: 'ghost sm', title: 'Serveurs et équipes', 'aria-label': 'Réglages du projet', onclick: () => S.hooks.goTab('settings') }, icon('gear', 'xs'))] })),
    splitter(),
    h('div', { class: 'ck-bottom' },
      pane('tasks', h('div', { class: 'ck-pb', id: 'ck-board' }), { sub: h('span', { class: 'ck-ps', text: 'qui la prend, sur quel serveur' }),
        acts: [h('button', { class: 'ghost sm', onclick: () => S.hooks.goTab('tasks') }, 'Tout voir')] }),
      pane('code', h('div', { class: 'ck-pb', id: 'ck-code-body' }), { sub: h('span', { class: 'ck-ps ck-who', id: 'ck-code-who' }),
        acts: [h('button', { class: 'ghost sm', onclick: () => S.hooks.goTab('code') }, 'VS Code')] }),
      pane('git', h('div', { class: 'ck-pb', id: 'ck-git-body' }))));
}
export function renderCockpit() {
  const main = $('#main'); const p = S.project;
  if (!p) { fill(main, h('div', { class: 'page' }, h('div', { class: 'empty' }, h('h3', { text: 'Aucun projet' }), h('p', { text: 'Ajoute un dépôt GitHub : chaque serveur le clone avec ses propres accès.' }), h('button', { class: 'primary', onclick: () => S.hooks.openDrawer({ type: 'addrepo' }) }, 'Ajouter un projet')))); return; }
  CK();
  if (!$('#ck') || $('#ck').dataset.p !== p) { clearWins(S.ck); S.ck.heads.clear(); S.ck.gitSig = ''; fill(main, build(p)); watchPanels(); }
  layoutPanels(); drawHidden();
  const model = teamModel(p);
  drawHead(model); drawTerms(model); drawFlow(model); drawCode(model); drawGit(); drawBoard();
}

/** Événements en direct d'une session: son terminal, la ressource qu'elle utilise, le fil en haut, la barre latérale. */
let sideT = null;
export function onCockpitFeed(runId, items) {
  if (!S.state || !S.project) return;
  clearTimeout(sideT); sideT = setTimeout(() => renderTeamSide(), 400);
  if (S.tab !== 'cockpit' || !S.ck) return;
  const model = teamModel(S.project); const c = CK();
  const a = model.agents.find((x) => x.run && (x.run.id === runId || (c.chains[x.chain.root.id] && c.chains[x.chain.root.id].list.some((y) => y.id === runId))));
  if (!a) return;
  const ch = c.chains[a.chain.root.id];
  if (ch && !ch.list.some((y) => y.id === runId)) ch.list.push({ id: runId, state: 'running', prompt: '', kind: 'agent' });
  const w = c.wins.get(a.key); if (w) updateWin(w, a);
  const act = activityOf(a.run);
  if (act.res && items.some((i) => i.kind === 'tool')) {
    const k = `${act.res.icon}:${act.res.label}`;
    if (c.res[a.key] !== k) {
      c.res[a.key] = k; c.tick.push({ ts: Date.now(), who: termTitle(a), text: act.text, icon: act.res.icon, group: a.group }); c.tick = c.tick.slice(-12);
      drawTick();
      const row = document.querySelector(`#side-team .tt-row[data-agent="${CSS.escape(a.key)}"]`); if (row) { row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash'); }
    }
  }
  if (items.some((i) => i.kind === 'tool' && i.meta && ['Edit', 'MultiEdit', 'Write'].includes(i.meta.tool))) drawCode(model);
}

// ---------- nouvelle tâche (et lancement) ----------
function newTaskDialog(launch = false) {
  const p = S.project; const conf = confOf(p);
  const pipes = pipesOf(p);
  const title = h('input', { placeholder: 'Ex. : Ajouter la connexion avec Apple' });
  const desc = h('textarea', { rows: 4, placeholder: 'Détails, critères de réussite… (optionnel)' });
  const wf = h('select', {}, pipes.map((x) => h('option', { value: x.id, text: pipeLabel(x), selected: x.id === (conf.workflow || (pipes[0] && pipes[0].id)) })));
  // modèle et effort de ses agents: gardés sur la tâche, modifiables ensuite dans sa fiche
  const tune = (id, list) => h('select', { id }, [['', 'Comme le workflow'], ...list].map(([v, text]) => h('option', { value: v, text })));
  const model = tune('nt-model', modelPairs()); const effort = tune('nt-effort', EFFORTS);
  // un double clic ne crée pas deux tâches; un lancement refusé ne recrée pas la tâche au deuxième essai
  let busy = false; let made = null;
  const go = async (andLaunch, fast = false) => {
    if (!title.value.trim()) { title.focus(); return; }
    if (busy) return; busy = true;
    try {
      if (!made) made = await api('/api/tasks', 'POST', { project: p, title: title.value, description: desc.value, model: model.value, effort: effort.value });
      else if (made.title !== title.value.trim() || (made.description || '') !== desc.value || (made.model || '') !== model.value || (made.effort || '') !== effort.value) made = await api(`/api/tasks/${made.id}`, 'PATCH', { title: title.value, description: desc.value, model: model.value, effort: effort.value });
      const t = made;
      if (andLaunch) { await api(`/api/tasks/${t.id}/launch`, 'POST', { pipeline: wf.value, ...(fast ? { fast } : {}) }); toast(fast ? `${t.key} lancée en rapide : un seul dev, puis ta relecture.` : `${t.key} lancée : l'équipe la prend.`); } else toast(`${t.key} ajoutée à « À faire ».`);
      close(); await loadTasks(p); S.hooks.refresh();
    } catch (e) { toast(`Erreur : ${e.message}${made ? ` (la tâche ${made.key} est créée : relance-la)` : ''}`); } finally { busy = false; }
  };
  const close = openModal(h('div', { class: 'modal-card' }, h('h3', {}, icon(launch ? 'play' : 'plus'), launch ? ' Lancer une tâche' : ' Nouvelle tâche'),
    h('div', { class: 'field' }, labelFor('Titre', title), title), h('div', { class: 'field' }, labelFor('Description', desc), desc),
    pipes.length ? h('div', { class: 'field' }, labelFor('Workflow', wf), wf) : h('div', { class: 'hint', text: 'Ce projet n\'a pas encore de workflow : la tâche attendra dans « À faire ».' }),
    pipes.length ? h('div', { class: 'nt-tune' }, h('div', { class: 'field' }, labelFor('Modèle', model), model), h('div', { class: 'field' }, labelFor('Effort', effort), effort)) : null,
    h('div', { class: 'row end' }, h('button', { onclick: () => close() }, 'Annuler'), h('button', { class: launch ? '' : 'primary', onclick: () => go(false) }, 'Ajouter à « À faire »'),
      pipes.length ? h('button', { id: 'nt-fast', title: FAST_TIP, onclick: () => go(true, true) }, icon('bolt', 'xs'), 'Rapide') : null,
      pipes.length ? h('button', { class: launch ? 'primary' : '', onclick: () => go(true) }, icon('play', 'xs'), 'Créer et lancer') : null)));
  title.focus();
}
