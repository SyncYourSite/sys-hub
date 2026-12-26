// L'équipe d'un projet, telle que tu l'as réglée (Réglages du projet) et telle qu'elle travaille en ce moment:
//   DEV (un manager + N devs) · TEST (N testeurs) · SÉCURITÉ · HÉBERGEMENT (applications et conteneurs).
// Chaque session Claude Code du projet occupe une « place » de son équipe (Dev 2, Testeur 1…) et la garde quand elle
// reprend (réponse, autorisation, discussion): c'est ce qui permet de suivre un agent d'un coup d'œil.
// Ce module ne fait que calculer (aucun accès réseau): la barre latérale et le cockpit dessinent à partir de teamModel().
import { S, h } from './core.js';
import { feedOf } from './blocks.js';
import { icon } from './flow.js';
import { humanCommand } from './bot.js';
import { shortPath } from './console.js';
import { appRow, appsOnline } from './apps.js';

export const GROUPS = {
  dev: { label: 'DEV', icon: 'code', agent: 'Dev', hint: 'manager et devs' },
  test: { label: 'TEST', icon: 'test', agent: 'Testeur', hint: 'testeurs' },
  sec: { label: 'SÉCURITÉ', icon: 'shield', agent: 'Sécurité', hint: 'contrôle de sécurité' },
  host: { label: 'HÉBERGEMENT', icon: 'box', agent: 'App', hint: 'applications et conteneurs' },
};
const ACTIVE = ['pending', 'starting', 'running', 'waiting_human'];
export const RECENT_MS = 3 * 60_000;     // une session finie reste visible 3 minutes (« terminé », « échec »)…

/** …sauf celles que le cockpit garde à l'écran: un terminal gardé (« Garder », rouvert depuis « Terminés ») reste dans
 *  l'équipe tant qu'il est gardé; un terminal qui reste ouvert de lui-même (un échec à relancer, un agent fini dont tu te sers;
 *  pas un compte à rebours) tant qu'il l'est, même quand le cockpit n'est pas redessiné (autre page, ordinateur en veille).
 *  Une session gardée ou ouverte qui repart puis finit (terminée, arrêtée) ne l'est plus: son terminal se serait fermé tout
 *  seul. Fermé, encore RECENT_MS après la dernière fois qu'il était affiché (il reste dans « Terminés » pour être rouvert).
 *  Borné: les 100 derniers gardés, les terminaux ouverts, les affichés des 3 dernières minutes (cockpit.js). Le cockpit pas
 *  encore ouvert (page chargée sur un autre onglet): ce que son stockage local (ck:<projet>) a retenu. */
let pinRead = { project: '', raw: null, keep: new Map(), open: new Map(), alive: {} };
const pairs = (v) => new Map((Array.isArray(v) ? v : []).filter((x) => Array.isArray(x) && x.length === 2));
function pinsOf(project) {
  if (S.ck && S.ck.project === project) return { keep: S.ck.keep, open: S.ck.open || new Map(), alive: S.ck.alive || {} };
  let raw = null; try { raw = localStorage.getItem(`ck:${project}`); } catch { /* stockage indisponible */ }
  if (pinRead.project !== project || pinRead.raw !== raw) {
    let o = null; try { o = JSON.parse(raw || '{}'); } catch { /* illisible: rien de gardé */ }
    o = o && typeof o === 'object' ? o : {};
    pinRead = { project, raw, keep: pairs(o.keep), open: pairs(o.open), alive: o.alive && typeof o.alive === 'object' ? o.alive : {} };
  }
  return pinRead;
}

// L'état du hub (/api/state) ne liste que ses 60 dernières sessions, tous projets confondus: un terminal gardé, ouvert ou encore
// dans « Terminés » en sort quand d'autres projets travaillent. Le cockpit relit ces sessions par leur id (cockpit.js:
// loadPinned) et les range ici, par racine (celle que connaît le cockpit), chaîne entière; elles s'ajoutent à celles de l'état
// (qui passe devant tant qu'il les liste). Bornées par les épingles du cockpit; ver change à chaque modification.
export const pinStore = { roots: new Map(), ver: 0 };          // racine → { ids: Set, runs }
let known = { base: null, ver: -1, list: [], carry: [] };
/** Les sessions de l'état précédent sorties du nouveau dont la chaîne est épinglée (projet affiché): gardées telles quelles le
 *  temps d'un état, celui que cockpit.js met à les ranger dans pinStore (sans quoi leur terminal disparaîtrait un instant). Leur
 *  racine se trouve par leurs parents dans tout ce qui était connu (prev: l'état précédent et les chaînes déjà relues), même
 *  quand elle-même n'était plus dans l'état. */
function carryOf(old, have, prev) {
  if (!old.length || !S.project) return [];
  const pins = pinsOf(S.project); const now = Date.now();
  const roots = new Set([...pins.keep.keys(), ...pins.open.keys(), ...Object.keys(pins.alive).filter((k) => now - (Number(pins.alive[k]) || 0) < RECENT_MS)]);
  if (!roots.size) return [];
  const byId = new Map(prev.map((r) => [r.id, r]));
  const rootOf = (r) => { let x = r; for (let i = 0; i < 1000 && x.parentRunId && byId.has(x.parentRunId); i++) x = byId.get(x.parentRunId); return x.id; };
  return old.filter((r) => !have.has(r.id) && roots.has(rootOf(r)));
}
/** Toutes les sessions connues: celles de l'état du hub, puis les épinglées qui n'y sont plus. */
export function knownRuns() {
  const base = (S.state && S.state.runs) || [];
  if (known.base !== base || known.ver !== pinStore.ver) {
    const have = new Set(base.map((r) => r.id));
    const carry = known.base === base ? known.carry : carryOf(known.base || [], have, known.list);
    const extra = new Map(carry.map((r) => [r.id, r]));
    for (const x of pinStore.roots.values()) for (const r of x.runs) if (!have.has(r.id)) extra.set(r.id, r);
    known = { base, ver: pinStore.ver, carry, list: extra.size ? [...base, ...extra.values()] : base };
  }
  return known.list;
}

/** Le projet sur lequel tu travailles (choisi en haut de la barre latérale). */
export const projectNow = () => S.project || '';

/** Réglages par défaut tant que le projet n'en a pas: déduits des capacités des serveurs. */
export function defaultConf(project) {
  const nodes = (S.state && S.state.nodes) || [];
  const has = (c) => nodes.filter((n) => (n.caps || []).includes(c)).map((n) => n.id);
  const dev = has('build'); const qa = has('qa'); const dk = has('docker');
  // comme le hub (src/projectconf.ts): sans serveur build, tous les serveurs d'agents; sans serveur qa, ceux du DEV
  const agents = nodes.filter((n) => !((n.caps || []).length && (n.caps || []).every((c) => c === 'docker'))).map((n) => n.id);
  const devServers = dev.length ? dev : agents; const testServers = qa.length ? qa : devServers;
  return { project, exists: false, workflow: '', dev: { servers: devServers, manager: true, managerRole: 'manager', workers: 2, role: 'build', tools: [], mcp: [] },
    test: { servers: testServers, testers: 1, role: 'qa', tools: [], mcp: [] },
    security: { enabled: true, servers: testServers, role: 'security', tools: [], mcp: [] },
    hosts: dk.map((node) => ({ node, mode: 'test-host' })), apps: [], sessions: { reuse: true }, permissions: 'auto' };
}
export const confOf = (project) => (S.pconf && S.pconf[project]) || defaultConf(project);

/** Sorte d'agent d'une session: d'après son rôle, sinon le nom de son étape. */
export function kindOf(r) {
  if (r.preview) return 'host';
  const role = String(r.role || '').toLowerCase(); const step = String(r.stepId || '').toLowerCase();
  if (/^(manager|architect|analy|plan|lead)/.test(role) || (!role && /^(manager|analy|plan)/.test(step))) return 'manager';
  if (/^(qa|test)/.test(role) || (!role && /^(test|qa)/.test(step))) return 'test';
  if (/^(secu|scan|audit)/.test(role) || /^(scan|secu|security|audit)/.test(step)) return 'sec';
  return 'dev';
}
const groupOfKind = (k) => (k === 'manager' ? 'dev' : k);
export const botState = (r) => (!r ? 'idle' : r.state === 'waiting_human' ? 'wait' : ACTIVE.includes(r.state) ? 'work' : ['failed', 'lost'].includes(r.state) ? 'fail' : r.state === 'done' ? 'done' : 'idle');

/** La dernière chose que fait l'agent, en clair, et la ressource qu'elle utilise (fichier, tests, conteneur, navigateur, MCP…). */
export function activityOf(r) {
  if (!r) return { text: 'libre', res: null };
  if (r.state === 'waiting_human') return { text: r.waitingFor === 'question' ? 'te pose une question' : 'attend ton autorisation', res: { kind: 'you', label: 'toi' } };
  if (r.state === 'pending') return { text: 'attend un serveur libre', res: null };
  if (r.state === 'starting') return { text: 'démarre sa session', res: null };
  if (r.state === 'done') return { text: 'a terminé', res: null };
  if (['failed', 'lost'].includes(r.state)) return { text: r.state === 'lost' ? 'ne répond plus' : 'a échoué', res: null };
  if (!ACTIVE.includes(r.state)) return { text: '', res: null };
  // application de test d'une relecture: pas d'agent ni de Claude, un script qui fait tourner l'application
  if (r.preview) return { text: r.state === 'running' ? 'fait tourner l\'application de test' : 'démarre l\'application de test', res: { kind: 'docker', icon: 'box', label: 'application' } };
  const items = feedOf(r.id).items;
  for (let i = items.length - 1; i >= 0 && i >= items.length - 40; i--) {
    const it = items[i];
    if (it.kind === 'tool') return toolActivity(it);
    if (it.kind === 'agent') return { text: `a lancé un sous-agent${it.meta && it.meta.subagent_type ? ` (${it.meta.subagent_type})` : ''}`, res: { kind: 'agent', label: 'sous-agent' } };
    if (it.kind === 'text') return { text: 'réfléchit…', res: null };
  }
  return { text: 'lit sa mission…', res: null };
}
const MCP_RES = [[/xcode|simulator|ios/i, 'phone', 'simulateur iOS'], [/browser|playwright/i, 'globe', 'navigateur'], [/brains/i, 'brain', 'Brains']];
function toolActivity(it) {
  const m = it.meta || {}; const tool = String(m.tool || ''); const inp = m.input || {};
  if (tool.startsWith('mcp__')) {
    const name = tool.split('__')[1] || 'mcp'; const hit = MCP_RES.find(([re]) => re.test(name));
    return { text: `utilise ${hit ? hit[2] : `le MCP ${name}`}`, res: { kind: 'mcp', icon: hit ? hit[1] : 'plug', label: hit ? hit[2] : name } };
  }
  if (tool === 'Bash') {
    const cmd = String(inp.command || it.text || '');
    const res = /\b(docker|podman)\b/.test(cmd) ? { kind: 'docker', icon: 'box', label: 'conteneurs' }
      : /\b(xcodebuild|xcrun\s+simctl|simctl)\b/.test(cmd) ? { kind: 'mcp', icon: 'phone', label: 'simulateur iOS' }
        : /\bplaywright\b/.test(cmd) ? { kind: 'browser', icon: 'globe', label: 'navigateur' }
          : /\bgit\s+(push|commit)\b/.test(cmd) ? { kind: 'git', icon: 'branch', label: 'git' }
            : /\b(test|vitest|jest|pytest|mocha|phpunit|pest)\b/.test(cmd) ? { kind: 'tests', icon: 'test', label: 'tests' } : { kind: 'shell', icon: 'term', label: 'terminal' };
    return { text: humanCommand(cmd), res };
  }
  if (['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(tool)) { const f = shortPath(inp.file_path || inp.notebook_path || ''); return { text: `modifie ${f.split('/').pop() || 'un fichier'}`, res: { kind: 'file', icon: 'file', label: f.split('/').pop() || 'fichier' } }; }
  if (tool === 'Read') { const f = shortPath(inp.file_path || ''); return { text: `lit ${f.split('/').pop() || 'un fichier'}`, res: { kind: 'file', icon: 'file', label: f.split('/').pop() || 'fichier' } }; }
  if (['Grep', 'Glob', 'LS'].includes(tool)) return { text: 'cherche dans le projet', res: { kind: 'search', icon: 'search', label: 'recherche' } };
  if (['WebFetch', 'WebSearch'].includes(tool)) return { text: 'consulte le web', res: { kind: 'web', icon: 'globe', label: 'web' } };
  if (tool === 'TodoWrite') return { text: 'met à jour sa liste de tâches', res: null };
  return { text: `utilise ${tool || 'un outil'}`, res: { kind: 'tool', icon: 'tool', label: tool } };
}

// ---- tâches en parallèle ----
// Chaque lancement de workflow (une tâche) a sa couleur, la même partout (cockpit, barre latérale, carte du workflow): premier
// arrivé, premier servi; gardée tant que la tâche vit (son workflow tourne, ou un de ses agents est encore là), rendue ensuite.
// La couleur ne dit jamais rien seule: la clé de la tâche (« DEMO-5 ») est écrite à côté (barre latérale: dès que deux tâches
// vivent, sinon dans l'info-bulle: seule, la couleur n'a rien à distinguer). Retenue aussi dans localStorage (tg:<projet>):
// après un rechargement, et d'un onglet à l'autre, une tâche en cours garde sa couleur.
export const TASK_HUES = 5;                      // --tg-1 … --tg-5 (cockpit.css): ni les couleurs d'état, ni celles des équipes
const LIVE_PR = ['running', 'waiting', 'stuck'];
const firstLine = (s) => String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** La tâche d'une session: son lancement de workflow, nommé par sa carte (« DEMO-5 » et son titre), sinon par la demande
 *  (« DEMO-5 — titre », écrit au lancement d'une carte, ou sa première ligne). Sans workflow: « Sessions » (lancées à la main). */
export function taskInfo(project, prId) {
  if (!prId) return { id: '', adhoc: true, key: 'Sessions', title: 'Sessions lancées à la main (hors workflow)', wf: '', color: 0, created: 0, card: null, pr: null };
  const card = ((S.tasks && S.tasks.project === project && S.tasks.items) || []).find((t) => !t.parentId && t.pipelineRunId === prId) || null;
  const pr = ((S.state && S.state.pipelineRuns) || []).find((x) => x.id === prId) || null;
  const line = firstLine(pr && pr.task); const m = /^([A-Z0-9]{1,5}-\d+) — (.+)$/.exec(line);
  return { id: prId, adhoc: false, card, pr, wf: pr ? pr.pipeline : '', created: pr ? Number(pr.created_at) || 0 : 0,
    key: card ? card.key : m ? m[1] : cut(line || (pr ? pr.pipeline : '') || 'Workflow', 18),       // sans carte: le début de la tâche
    title: card ? card.title : cut(m ? m[2] : line, 80) || (pr ? `Workflow ${pr.pipeline}` : 'Workflow'),
    color: ((S.tkColors || {})[project] || {})[prId] || 1 };
}
/** Les couleurs déjà données (stockage local « tg:<projet> »): une page rechargée ou un autre onglet gardent les mêmes. */
const hueOk = (v) => Number.isInteger(v) && v >= 1 && v <= TASK_HUES;
function storedColors(project) {
  try { const m = JSON.parse(localStorage.getItem(`tg:${project}`) || '{}'); return Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {}).filter(([, v]) => hueOk(v))); } catch { return {}; }
}
/** Couleurs des tâches du projet: une tâche qui arrive prend la couleur la moins prise (la première libre); celle d'une tâche
 *  disparue est rendue. Partagé (S.tkColors) et retenu (stockage local): la barre latérale, le cockpit, une page rechargée et
 *  les autres onglets disent la même chose, tant que la tâche vit. */
function syncTaskColors(project, live) {
  if (!S.state) return;                          // état pas encore chargé: ne rien rendre (les couleurs retenues resteraient vides)
  const m = ((S.tkColors ||= {})[project] ||= storedColors(project));
  const seen = new Map();                        // tâche → son arrivée (lancement du workflow, sinon sa première session)
  for (const pr of (S.state && S.state.pipelineRuns) || []) if (pr.repo === project && LIVE_PR.includes(pr.state)) seen.set(pr.id, Number(pr.created_at) || 0);
  for (const c of live) { const id = c.last.pipelineRunId; if (id && !seen.has(id)) seen.set(id, c.root.createdAt); }
  let changed = false;
  for (const k of Object.keys(m)) if (!seen.has(k)) { delete m[k]; changed = true; }
  const fresh = [...seen].sort((a, b) => a[1] - b[1]).filter(([id]) => !m[id]);
  const other = fresh.length ? storedColors(project) : {};   // déjà colorée par un autre onglet: la même couleur ici
  for (const [id] of fresh) {
    const used = Object.values(m); const n = (i) => used.filter((x) => x === i).length;
    let best = 1; for (let i = 2; i <= TASK_HUES; i++) if (n(i) < n(best)) best = i;
    m[id] = other[id] && !n(other[id]) ? other[id] : best; changed = true;
  }
  if (changed) try { localStorage.setItem(`tg:${project}`, JSON.stringify(m)); } catch { /* stockage indisponible */ }
}

/** Une session et ses reprises forment une chaîne: on garde la plus récente, rangée sous la racine. */
function chains(runs) {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const rootOf = (r) => { let x = r; for (let i = 0; i < 60 && x.parentRunId && byId.has(x.parentRunId); i++) x = byId.get(x.parentRunId); return x; };
  const out = new Map();
  for (const r of runs) { const root = rootOf(r); const cur = out.get(root.id); if (!cur || r.createdAt > cur.last.createdAt) out.set(root.id, { root, last: r }); }
  return [...out.values()];
}

/** Le modèle de l'équipe du projet: groupes, places (agents) et la session qui occupe chacune. Une discussion avec un agent
 *  (son invite, sa console complète) continue sa session: elle reste dans sa chaîne, à sa place, et le fait repartir (son
 *  terminal revient et la montre). Elle ne compte pas pour autant comme le travail de la tâche (tasks.js: workersOf). */
export function teamModel(project) {
  const conf = confOf(project);
  const runs = knownRuns().filter((r) => r.repo === project && !r.merge);   // la fusion des branches d'une équipe est faite par le hub, pas par un agent
  const now = Date.now(); const pins = pinsOf(project);
  // gardé, ouvert, ou affiché il y a peu au cockpit. Gardé ou ouvert: tant que sa session n'a pas fini (terminée, arrêtée)
  // depuis; finie, son terminal se serait fermé tout seul, sauf la session gardée ou notée finie à l'écran (tu t'en servais)
  const ended = (c) => ['done', 'cancelled'].includes(c.last.state);
  const pinned = (c) => { const k = pins.keep.get(c.root.id); const o = pins.open.get(c.root.id);
    return (k !== undefined && (k === c.last.id || !ended(c))) || (o !== undefined && (o === `${c.last.id}:${c.last.state}` || !ended(c))) || now - (Number(pins.alive[c.root.id]) || 0) < RECENT_MS; };
  const live = chains(runs).filter((c) => ACTIVE.includes(c.last.state) || (c.last.finishedAt && now - c.last.finishedAt < RECENT_MS) || (!c.last.finishedAt && now - c.last.createdAt < RECENT_MS) || pinned(c))
    .sort((a, b) => a.root.createdAt - b.root.createdAt);
  syncTaskColors(project, live);
  const mk = (group, key, label, extra = false) => ({ group, key, label, extra, run: null, chain: null });
  const G = {
    dev: [...(conf.dev.manager ? [mk('dev', 'mgr', 'Manager')] : []), ...Array.from({ length: Math.max(0, conf.dev.workers) }, (_, i) => mk('dev', `dev:${i + 1}`, `Dev ${i + 1}`))],
    test: Array.from({ length: Math.max(0, conf.test.testers) }, (_, i) => mk('test', `test:${i + 1}`, `Testeur ${i + 1}`)),
    sec: conf.security.enabled ? [mk('sec', 'sec:1', 'Sécurité')] : [],
    host: (conf.apps || []).map((a) => ({ ...mk('host', `app:${a.name}`, a.name), app: a })),
  };
  const slots = (S.slots ||= {});
  const baseOf = (kind) => (kind === 'manager' ? 'mgr' : kind === 'host' ? 'app' : kind === 'sec' ? 'sec' : groupOfKind(kind));
  // une place en plus (plus d'agents au travail que de places réglées), numéro n: « dev:3 », « Dev 3 »
  const extra = (c, kind, n) => {
    const label = kind === 'manager' ? `Manager ${n}` : kind === 'host' ? (c.last.preview ? 'Application de test' : `App ${n}`) : `${GROUPS[groupOfKind(kind)].agent} ${n}`;
    const a = mk(groupOfKind(kind), `${baseOf(kind)}:${n}`, label, true); G[groupOfKind(kind)].push(a); return a;
  };
  const take = (c, kind) => {
    const g = G[groupOfKind(kind)];
    const fits = (a) => !a.run && (kind === 'manager' ? a.key.startsWith('mgr') : groupOfKind(kind) === 'dev' ? a.key.startsWith('dev:') : !a.app);
    let a = g.find((x) => x.key === slots[c.root.id] && fits(x)) || g.find(fits);
    if (!a) {                                                   // le premier numéro libre après les places réglées
      const base = baseOf(kind);
      let n = g.filter((x) => !x.extra && (x.key.startsWith(`${base}:`) || (base === 'mgr' && x.key.startsWith('mgr')))).length + 1;
      while (g.some((x) => x.key === `${base}:${n}`)) n++;
      a = extra(c, kind, n);
    }
    a.run = c.last; a.chain = c; slots[c.root.id] = a.key;
  };
  // deux passes: d'abord chaque session garde la place qu'elle occupait déjà (son terminal, son brouillon), puis les autres
  // prennent une place libre. Sinon une vieille session relancée volerait la place de celle qui est affichée.
  const held = ((S.slotHeld ||= {})[project] ||= {});
  const rest = [];
  for (const c of live) {
    const kind = kindOf(c.last); const g = G[groupOfKind(kind)]; const k = slots[c.root.id];
    let a = held[k] === c.root.id ? g.find((x) => !x.run && x.key === k) : null;
    // sa place était une place en plus (dev:3…): elle reste la sienne tant qu'il vit, même si une place réglée se libère
    const n = !a && held[k] === c.root.id && k.startsWith(`${baseOf(kind)}:`) && /^\d+$/.test(k.slice(k.indexOf(':') + 1)) ? Number(k.slice(k.indexOf(':') + 1)) : 0;
    if (n && !g.some((x) => x.key === k)) a = extra(c, kind, n);
    if (a) { a.run = c.last; a.chain = c; } else rest.push(c);
  }
  for (const c of rest) take(c, kindOf(c.last));
  // places en plus dans l'ordre de leur numéro (une gardée et une nouvelle peuvent arriver dans le désordre)
  const num = (x) => Number(x.key.slice(x.key.indexOf(':') + 1)) || 0;
  for (const g of Object.values(G)) { const i = g.findIndex((x) => x.extra); if (i >= 0) g.splice(i, g.length - i, ...g.slice(i).sort((x, y) => num(x) - num(y))); }
  S.slotHeld[project] = Object.fromEntries(Object.values(G).flat().filter((a) => a.chain).map((a) => [a.key, a.chain.root.id]));
  const groups = Object.entries(G).map(([id, agents]) => ({ id, ...GROUPS[id], agents,
    servers: id === 'dev' ? conf.dev.servers : id === 'test' ? conf.test.servers : id === 'sec' ? conf.security.servers : conf.hosts.map((x) => x.node) }));
  const agents = groups.flatMap((g) => g.agents);
  for (const a of agents) if (a.run) a.task = taskInfo(project, a.run.pipelineRunId);
  // tâches qui ont un agent au travail en ce moment (plusieurs: la barre latérale écrit la clé de la tâche de chaque agent)
  const liveTasks = new Set(agents.filter((a) => a.run && ACTIVE.includes(a.run.state) && !a.task.adhoc).map((a) => a.task.id)).size;
  return { conf, groups, agents, runs, liveTasks };
}

/** Une ligne d'agent (barre latérale), comme sur le croquis: point d'état, nom, ce qu'il fait et où. */
export function agentRow(a, { onPick, selected, model } = {}) {
  if (a.app) return appRow(a, { selected, model });              // une application (HÉBERGEMENT): son état en direct, son tiroir au clic
  const st = botState(a.run); const act = a.app && !a.run ? { text: `sur ${a.app.server || '?'}`, res: null } : activityOf(a.run);
  const where = a.run ? a.run.previewHost || a.run.nodeId || '' : '';
  const sub = a.run ? [act.text, where].filter(Boolean).join(' · ') : act.text;
  // occupé par une tâche: le liseré de sa couleur (comme son terminal dans le cockpit) et sa clé dans l'info-bulle; plusieurs
  // tâches au travail en même temps: sa clé aussi devant ce qu'il fait
  const tk = a.run && ACTIVE.includes(a.run.state) && a.task && !a.task.adhoc ? a.task : null;
  const many = !!tk && !!model && model.liveTasks > 1;
  return h('button', { class: `tt-row tc-${a.group} s-${st}${tk ? ` has-tg tg${tk.color}` : ''}${selected ? ' on' : ''}`, 'data-agent': a.key, 'data-run': a.run ? a.run.id : null, 'data-tg': tk ? tk.id : null,
    title: a.run ? `${a.label}${tk ? ` — ${tk.key} « ${tk.title} »` : ''} — ${a.run.role || a.run.stepId || 'session'}${where ? ` sur ${where}` : ''}` : `${a.label} — libre`,
    onclick: () => onPick && onPick(a) },
  h('span', { class: 'av' }, icon(a.group === 'dev' && a.key.startsWith('mgr') ? 'person' : GROUPS[a.group].icon)),
  h('span', { class: 'nm', text: a.label }), h('span', { class: 'tt-dot', 'aria-hidden': 'true' }),
  sub ? h('span', { class: 'sub' }, many ? [h('b', { class: 'tt-tg', text: tk.key }), ' · '] : null, sub) : null);
}

/** L'arbre de l'équipe dans la barre latérale. Les places libres restent visibles: tu vois combien d'agents tu as réglés. */
export function teamTree(model, { onPick, selected } = {}) {
  return h('div', { class: 'team-tree' }, model.groups.filter((g) => g.id !== 'host' || g.agents.length).map((g) => {
    const busy = g.agents.filter((a) => a.run && ACTIVE.includes(a.run.state)).length;
    const act = busy ? `${busy} actif${busy > 1 ? 's' : ''}` : '';
    // HÉBERGEMENT: combien d'apps en ligne (la colonne est trop étroite pour les deux: l'agent actif se voit sur sa ligne)
    const up = g.id === 'host' ? appsOnline(model.conf.project) : null;
    return h('div', { class: `tt-g ${g.id}`, 'data-group': g.id },
      h('div', { class: 'tt-h' }, icon(g.icon), g.label, h('span', { class: 'n', text: up !== null ? `${up} en ligne` : act || (g.agents.length ? `${g.agents.length}` : ''),
        title: up !== null && act ? `${up} application${up > 1 ? 's' : ''} en ligne, ${act}` : null })),
      h('div', { class: 'tt-list' }, g.agents.length ? g.agents.map((a) => agentRow(a, { onPick, selected: selected === a.key, model })) : h('div', { class: 'tt-empty', text: 'aucun (Réglages du projet)' })));
  }));
}
