// Arbre Git du projet, comme le graphe de VS Code: couloirs fins, une ligne par commit (message, auteur en gris), les
// branches en pastilles à droite (⑂ locale, ☁ origin, les deux quand elles sont au même commit) et ce qui n'est pas encore
// poussé sur origin (rond pointillé, « ↑ »). Plusieurs serveurs DEV: chaque branche locale dit sur quel serveur elle est.
// Un clic sur une branche ou un commit montre ses changements; « Pousser » envoie une branche sur origin depuis son serveur.
// Tout passe par les commandes fixes des serveurs (git.sh).
import { S, h, fill, api, toast, svg, ago, confirmDialog, showModal, labelFor } from './core.js';
import { icon, projectLinks, linkedTo } from './flow.js';
import { kindOf, GROUPS } from './team.js';

const G = () => (S.git ||= {});
// géométrie: rangées de 22 px, couloirs à 12 px, points de 3,5 px; fourches et fusions en arcs dans la rangée (rayon 11)
const ROW_H = 22; const LANE_W = 12; const R = 3.5; const X0 = 8; const ARC = 11;
// beaucoup de branches ouvertes à la fois dans un panneau étroit: couloirs resserrés jusqu'à 4 px (points plus petits)
const LANE_MIN = 4;

/** La largeur utile d'un panneau (sans bords ni marges intérieures), la place de sa barre de défilement comprise: qu'elle
 *  paraisse ou non, le panneau se dessine pareil. Mesuré sans elle (clientWidth), un panneau à un seuil près bouclait:
 *  la barre paraît, le panneau se redessine plus étroit et plus court, la barre disparaît, il se redessine plus large et
 *  plus haut… à chaque image (aucun clic ne passait). 0 quand il n'est pas affiché. */
export function widthOf(el) {
  const w = el.offsetWidth; if (!w) return 0;
  const cs = getComputedStyle(el); const px = (k) => parseFloat(cs[k]) || 0;
  return Math.max(0, w - px('borderLeftWidth') - px('borderRightWidth') - px('paddingLeft') - px('paddingRight'));
}
/** Ce que permet la largeur réelle du panneau (celui du cockpit: étroit, agrandi, fenêtre plus ou moins large):
 *  - lw: l'écart des couloirs, 12 px tant que le graphe tient dans le tiers de la largeur, sinon resserré (4 px au moins);
 *  - cap: les couloirs dessinés au plus: au-delà, même à 4 px, le graphe passerait le tiers (graphSvg replie les autres);
 *  - pills: étiquettes par rangée avant « +n »; room: branches « pas encore poussées » montrées avant « + n autres ». */
export function sizing(w, lanes) {
  const gw = Math.max(64, Math.round(w / 3)) - 2 * X0; const cap = Math.max(2, Math.floor(gw / LANE_MIN) + 1);
  const lw = lanes > 1 ? Math.max(LANE_MIN, Math.min(LANE_W, Math.floor(gw / (Math.min(lanes, cap) - 1)))) : LANE_W;
  return { lw, cap, pills: w < 420 ? 1 : w < 760 ? 2 : 4, room: w < 600 ? 2 : w < 900 ? 4 : 6 };
}
// teinte d'une ligne: .gv-c0 la base (toujours le couloir 0), .gv-c1 à .gv-c5 les branches (cockpit.css, clair et sombre)
const tone = (n) => `gv-c${n ?? 1}`;
const seed = (s) => { let x = 5381; for (const ch of String(s)) x = (Math.imul(x, 33) ^ ch.charCodeAt(0)) >>> 0; return x; };
const many = (n, one, more) => `${n} ${n > 1 ? more : one}`;
const sha7 = (s) => String(s).slice(0, 7);
const fullDate = (at) => new Date(at).toLocaleString('fr-CH', { dateStyle: 'medium', timeStyle: 'short' });
// affichage par projet: branche filtrée, liste « pas encore poussées » dépliée, commit qui a le focus clavier
const V = (p) => ((S.gitView ||= {})[p] ||= { filter: '', more: false, cur: null });

/** Les copies locales d'une branche, une par serveur ({ node, sha, at, ahead, behind }): plusieurs serveurs DEV peuvent
 *  l'avoir chacun à un autre commit (b.copies); un seul serveur: la branche elle-même. */
const copiesOf = (b) => (!b.local ? [] : b.copies && b.copies.length ? b.copies : [{ node: b.node, sha: b.sha, at: b.at, ahead: b.ahead || 0, behind: b.behind || 0 }]);
/** La branche vue depuis l'une de ses copies: son serveur, son commit, son avance et son retard (étiquette, diff, push). */
const viewOf = (b, c) => ({ ...b, node: c.node, sha: c.sha, ahead: c.ahead || 0, behind: c.behind || 0 });
/** Le ou les serveurs d'une copie (on: les copies de plusieurs serveurs au même commit, une seule étiquette). */
const srvOf = (b, d) => ((b.on && b.on.length ? b.on : [b.node || d.node]).join(' et '));
// les noms que le hub accepte de pousser (okBranch de src/gitview.ts): un autre se pousse depuis son serveur
const okName = (n) => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(n) && !/\.\.|\/\/|\/\.|\/$|\.lock$|\.$/.test(n) && !/^(origin|refs|remotes)\//.test(n) && !n.split('/').includes('HEAD');
/** Pourquoi une copie ne se pousse pas d'ici (null: elle se pousse): la base et main/master par une pull request, un nom
 *  que le hub refuse depuis son serveur, une copie divergée d'origin ou en retard serait refusée (le hub ne force jamais). */
function noPush(b) {
  const srv = b.node || 'son serveur';
  if (b.base || /^(main|master)$/.test(b.name)) return { text: 'par une pull request', title: `Le hub ne pousse jamais ${b.base ? 'la branche de base' : b.name} : ouvre une pull request.` };
  if (!okName(b.name)) return { text: 'nom refusé par le hub', title: `Le hub ne pousse que les noms simples (lettres, chiffres et « . _ / - ») : pousse ${b.name} depuis ${srv}.` };
  if (b.ahead > 0 && b.behind > 0) return { text: 'divergée d\'origin', title: diverged(b) };
  // en retard seulement: rien à pousser d'ici, origin refuserait de reculer
  if (!b.ahead && b.behind > 0) return { text: 'en retard sur origin', title: `La copie de ${srv} n'a rien à pousser : origin a ${many(b.behind, 'commit', 'commits')} de plus sur ${b.name} (récupère-les sur ${srv}).` };
  return null;
}
const diverged = (b) => `Origin a ${many(b.behind, 'commit', 'commits')} de ${b.name} que la copie de ${b.node || 'son serveur'} n'a pas (branche amendée ou rebasée ?) : récupère-les d'abord, sinon origin refuse le push. Le hub ne force jamais un push.`;
/** Ce qu'une action (push, pull request, commit) a donné dans chaque dépôt d'un projet à plusieurs dépôts (le sien et ses
 *  dépôts liés), en une phrase; vide pour un projet à un seul dépôt. */
export function reposText(r, verb = 'fait') {
  if (!r || !Array.isArray(r.repos) || r.repos.length < 2) return '';
  return r.repos.map((x) => `${x.repo} : ${x.error ? `échec (${x.error})` : x.skipped ? 'rien à faire' : x.url ? (x.exists ? `déjà ouverte, ${x.url}` : x.url)
    : x.upToDate ? 'déjà à jour' : x.committed === false ? 'rien à enregistrer' : x.sha ? `commit ${x.sha}` : verb}`).join(' · ');
}
const pushedText = (name, x) => (x && x.upToDate ? `Rien à pousser : ${name} est déjà à jour sur origin${x.node ? ` (${x.node})` : ''}.` : `${name} poussée sur origin${x && x.node ? ` depuis ${x.node}` : ''}.`);

/** Fenêtre modale (Échap ou clic à côté pour fermer, le focus reste dedans). Renvoie close(). */
export const openModal = (card) => showModal(card);

const inflight = new Map(); const again = new Map();
/** Les branches d'origin du dépôt du projet et de ses dépôts liés (lues sur un serveur qui a le dépôt), 1 min au plus. */
export async function loadBranches(p, force = false) {
  const c = (S.pbranches ||= {}); const hit = c[p];
  if (!force && hit && (hit.loading || Date.now() - hit.at < 60_000)) return hit.loading || hit.list;
  const loading = api(`/api/projects/${encodeURIComponent(p)}/branches`).then(
    (list) => { c[p] = { at: Date.now(), list }; return list; },
    (e) => { c[p] = { at: Date.now(), list: [], error: e.message }; return []; });
  c[p] = { ...(hit || { at: 0, list: [] }), loading };
  return loading;
}
/** Le choix d'une branche de base: first (valeur '': la branche par défaut du dépôt, ou celle du projet pour une tâche),
 *  puis les branches d'origin du dépôt, sauf same (celle que '' désigne déjà). */
export function baseSelect(info, cur, onChange, label, first, same) {
  const def = same;
  const list = (info && info.branches) || [];
  const s = h('select', { 'aria-label': label, 'data-key': `base:${label}` },
    h('option', { value: '', text: first, selected: !cur }),
    list.filter((b) => b !== def || cur === b).map((b) => h('option', { value: b, text: b, selected: b === cur })));
  if (cur && !list.includes(cur)) s.append(h('option', { value: cur, text: info && !info.error && list.length ? `${cur} (absente d'origin)` : cur, selected: true }));
  s.addEventListener('change', () => onChange(s.value)); return s;
}
/** Lit l'arbre Git d'un projet (gardé 20 s). Une seule lecture à la fois par projet: les appels pendant une lecture
 *  attendent la même promesse (sinon le panneau, qui se redessine quand la lecture finit, bouclerait sans fin).
 *  Une relecture forcée demandée pendant une lecture (après un push) repart quand celle-ci finit, une seule fois:
 *  l'ancienne lecture ne montrerait pas ce qui vient d'être poussé. */
export function loadGit(project, force = false) {
  const g = G(); const cur = g[project];
  if (inflight.has(project)) {
    if (!force) return inflight.get(project);
    if (!again.has(project)) again.set(project, inflight.get(project).then(() => { again.delete(project); return loadGit(project, true); }));
    return again.get(project);
  }
  if (!force && cur && Date.now() - cur.at < 20_000) return Promise.resolve(cur);
  g[project] = { ...(cur || {}), loading: true, at: Date.now() };
  const p = (async () => {
    try {
      const d = await api(`/api/git/${encodeURIComponent(project)}${force ? '?force=1' : ''}`);
      g[project] = d.unavailable ? { data: cur && cur.data, at: Date.now(), error: d.unavailable } : { data: d, at: Date.now(), error: null };
    } catch (e) { g[project] = { data: cur && cur.data, at: Date.now(), error: e.message }; }
    finally { inflight.delete(project); }
    return g[project];
  })();
  inflight.set(project, p);
  return p;
}

/** Couloirs: chaque commit garde le couloir de son premier parent; une fusion fait converger les couloirs. Un couloir qui
 *  ne fait que passer reste droit (il garde sa place); un couloir est libéré dès que sa ligne finit et le plus à gauche
 *  des libres est repris: le graphe reste aussi étroit que l'histoire le permet. base: la pointe de la branche de base,
 *  tenue toute droite dans le couloir 0 (ses premiers parents), que les autres branches ne prennent jamais.
 *  Chaque ligne a sa teinte (cols), celle de sa branche (nameAt: le nom d'une branche à ce commit), stable d'une lecture
 *  à l'autre et autre que celle des couloirs voisins; la base a la sienne (0). */
const WAIT = '\0';                                // couloir 0 gardé pour la base, avant sa pointe: rien n'y est dessiné
export function layoutGraph(commits, { base = null, nameAt = () => null } = {}) {
  const idx = new Map(commits.map((c, i) => [c.sha, i]));
  const keep = !!base && idx.has(base); const lanes = keep ? [WAIT] : []; const cols = keep ? [0] : []; const rows = [];
  const free = () => { const j = lanes.indexOf(null, keep ? 1 : 0); if (j >= 0) return j; lanes.push(null); cols.push(null); return lanes.length - 1; };
  const tint = (j, s) => { const k = seed(s) % 5; for (let t = 0; t < 5; t++) { const n = 1 + ((k + t) % 5); if (n !== cols[j - 1] && n !== cols[j + 1]) return n; } return 1 + k; };
  for (const c of commits) {
    const before = lanes.slice(); const cb = cols.slice();
    let col = keep && c.sha === base ? 0 : lanes.indexOf(c.sha);
    if (col < 0) { col = free(); cols[col] = tint(col, nameAt(c.sha) || c.sha); }
    for (let j = 0; j < lanes.length; j++) if (j !== col && lanes[j] === c.sha) { lanes[j] = null; cols[j] = null; }   // couloirs qui finissent ici
    const parents = c.parents.filter((p) => idx.has(p)); const color = cols[col];
    lanes[col] = parents[0] ?? null;
    const plane = [];
    for (const [k, p] of parents.entries()) {
      if (k === 0) { plane.push(col); continue; }
      // la base fusionnée dans une branche avant sa pointe: elle descend dans son couloir 0
      let j = keep && p === base && lanes[0] === WAIT ? 0 : lanes.indexOf(p);
      if (j === 0 && lanes[0] === WAIT) lanes[0] = p;
      else if (j < 0) { j = free(); lanes[j] = p; cols[j] = tint(j, nameAt(p) || p); }
      plane.push(j);
    }
    if (lanes[col] === null && !(keep && col === 0)) cols[col] = null;
    while (lanes.length > (keep ? 1 : 0) && lanes[lanes.length - 1] === null) { lanes.pop(); cols.pop(); }
    // more: l'histoire continue au-delà des commits lus (premier parent pas dans la liste)
    rows.push({ c, col, color, before, cb, after: lanes.slice(), ca: cols.slice(), parentLanes: plane, more: c.parents.length > 0 && !parents.length });
  }
  return { rows, width: Math.max(1, ...rows.map((r) => Math.max(r.before.length, r.after.length, r.col + 1))) };
}

/** Le dessin, sous le texte des rangées: lignes de 1,6 px, coudes arrondis dans la rangée pour une fourche ou une fusion
 *  (comme VS Code), points pleins (sur origin), anneaux (fusion), anneaux pointillés (pas encore poussé).
 *  lw: écart des couloirs (resserré quand il y en a beaucoup, pour laisser la place aux messages): les points
 *  rapetissent avec lui, jamais plus larges que leur couloir, et les lignes s'affinent. */
function graphSvg(layout, lw = LANE_W) {
  const W = X0 * 2 + (layout.width - 1) * lw; const H = layout.rows.length * ROW_H; const half = ROW_H / 2;
  const dot = Math.min(R, Math.max(2, lw / 2 - 0.5));
  const s = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: `gv-svg${lw < 8 ? ' dense' : ''}`, 'aria-hidden': 'true', 'data-lanes': layout.width, 'data-lw': lw });
  const x = (j) => X0 + j * lw; const dots = [];
  const line = (d, n, more = '') => s.append(svg('path', { d, class: `gv-l ${tone(n)}${more}` }));
  const arc = (a, b) => Math.min(ARC, Math.abs(a - b));
  layout.rows.forEach((r, i) => {
    const top = i * ROW_H; const y = top + half; const bot = top + ROW_H; const xc = x(r.col);
    r.before.forEach((sha, j) => {
      if (sha === null || sha === WAIT) return;
      if (sha !== r.c.sha) { line(`M${x(j)} ${top}V${bot}`, r.cb[j]); return; }          // passe tout droit
      if (j === r.col) { line(`M${xc} ${top}V${y}`, r.cb[j]); return; }
      // un autre couloir finit ici (sa branche est partie de ce commit): un coude, puis à l'horizontale jusqu'au point
      const k = arc(x(j), xc); const right = j > r.col;
      line(`M${x(j)} ${top}A${k} ${half} 0 0 ${right ? 1 : 0} ${x(j) + (right ? -k : k)} ${y}H${xc}`, r.cb[j]);
    });
    r.parentLanes.forEach((j, n) => {
      const t = n === 0 ? r.color : r.ca[j] ?? r.color;
      if (j === r.col) { line(`M${xc} ${y}V${bot}`, t); return; }
      // parent dans un autre couloir (fusion): à l'horizontale, puis un coude qui descend dans son couloir
      const k = arc(x(j), xc); const right = j > r.col;
      line(`M${xc} ${y}H${x(j) + (right ? -k : k)}A${k} ${half} 0 0 ${right ? 1 : 0} ${x(j)} ${bot}`, t);
    });
    if (r.more) line(`M${xc} ${y}V${bot}`, r.color, ' more');
    dots.push(svg('circle', { cx: xc, cy: y, r: dot, class: `gv-dot ${tone(r.color)}${r.c.parents.length > 1 ? ' merge' : ''}${r.c.pushed === false ? ' unpushed' : ''}` }));
  });
  s.append(...dots);
  return { el: s, W };
}
/** Un point de la légende ou de la bulle, dessiné comme dans l'arbre. */
function mark(kind) {
  const s = svg('svg', { viewBox: '0 0 10 10', class: 'gv-mk', 'aria-hidden': 'true' });
  s.append(svg('circle', { cx: 5, cy: 5, r: R, class: `gv-dot${kind ? ` ${kind}` : ''}` }));
  return s;
}

const AGENT_VERB = { dev: 'travaille', manager: 'découpe', test: 'teste', sec: 'vérifie', host: 'héberge' };
function agentLabel(a) {
  const k = kindOf({ role: a.role, stepId: a.stepId });
  const g = GROUPS[k === 'manager' ? 'dev' : k] || GROUPS.dev;
  return { k, text: `${k === 'manager' ? 'Manager' : g.agent}${a.nodeId ? ` · ${a.nodeId}` : ''} ${a.state === 'waiting_human' ? 'attend ta réponse' : AGENT_VERB[k] || 'travaille'}` };
}

/** Les étiquettes de chaque commit: chaque copie locale (⑂, la branche vue depuis son serveur: deux serveurs DEV à deux
 *  commits différents = deux étiquettes; au même commit, une seule avec leurs serveurs), origin (☁), une seule avec les
 *  deux quand elles sont au même commit. La copie locale de la base qui ne fait que retarder sur origin (le clone d'un
 *  serveur, jamais travaillé) n'est pas montrée. Ordre: la base, les copies pas encore poussées, les autres locales, à
 *  jour, origin seul. */
function refsOf(d) {
  const at = new Map(); const add = (s, r) => { if (s) at.set(s, [...(at.get(s) || []), r]); };
  for (const b of d.branches) {
    const org = b.remote ? b.remoteSha || (b.local ? null : b.sha) : null;
    const cs = copiesOf(b).filter((c) => !(b.base && !c.ahead && c.behind > 0));
    const tips = [...new Set(cs.map((c) => c.sha))];
    for (const s of tips) {
      const group = cs.filter((c) => c.sha === s);
      add(s, { b: { ...viewOf(b, group[0]), on: group.map((c) => c.node).filter(Boolean) }, kind: s === org ? 'sync' : 'loc' });
    }
    if (org && !tips.includes(org)) add(org, { b, kind: 'org' });
  }
  const rank = (r) => (r.b.base ? 0 : r.kind === 'loc' ? (r.b.ahead ? 1 : 2) : r.kind === 'sync' ? 3 : 4);
  for (const a of at.values()) a.sort((x, y) => rank(x) - rank(y));
  return at;
}
const tipsOf = (b) => [b.local ? b.sha : null, b.remoteSha || (!b.local ? b.sha : null), ...(b.copies || []).map((c) => c.sha)].filter(Boolean);
/** À qui est chaque commit (un clic dessus montre les changements de cette branche, depuis le serveur de la copie qui
 *  l'a: un commit qui n'est que sur dev1 montre la copie de dev1): la base d'abord (tout ce qu'elle contient), puis les
 *  copies qui ont des commits pas encore poussés, les autres copies locales, origin; les plus récentes d'abord. */
function ownersOf(commits, d, baseTip) {
  const by = new Map(commits.map((c) => [c.sha, c])); const own = new Map();
  const walk = (tip, b) => { const st = [tip]; while (st.length) { const s = st.pop(); const c = by.get(s); if (!c || own.has(s)) continue; own.set(s, b); st.push(...c.parents); } };
  const base = d.branches.find((b) => b.base);
  if (base) for (const s of [baseTip, ...tipsOf(base)]) if (s) walk(s, base);
  const tips = [];
  for (const b of d.branches) if (!b.base) {
    for (const c of copiesOf(b)) tips.push({ s: c.sha, b: viewOf(b, c), r: c.ahead > 0 ? 0 : 1, at: c.at || b.at });
    if (b.remote) tips.push({ s: b.remoteSha || b.sha, b, r: 2, at: b.at });
  }
  tips.sort((x, y) => x.r - y.r || y.at - x.at);
  for (const t of tips) walk(t.s, t.b);
  return own;
}
/** Une branche et sa base: tous les commits de la branche (ses ancêtres) et la ligne principale de la base. */
function only(commits, d, name, baseTip) {
  const by = new Map(commits.map((c) => [c.sha, c])); const keep = new Set(); const b = d.branches.find((x) => x.name === name);
  const st = b ? tipsOf(b) : [];
  while (st.length) { const s = st.pop(); const c = by.get(s); if (!c || keep.has(s)) continue; keep.add(s); st.push(...c.parents); }
  for (let s = baseTip; s && by.has(s) && !keep.has(s); s = by.get(s).parents[0]) keep.add(s);
  return commits.filter((c) => keep.has(c.sha));
}

/** Une copie par rapport à origin, en quelques signes (« ↑1 ↓2 », « à jour »). */
const copyText = (c, remote) => [c.ahead ? `↑${c.ahead}` : '', c.behind ? `↓${c.behind}` : ''].filter(Boolean).join(' ') || (remote ? 'à jour' : 'sans commit à pousser');
/** Où en est une copie de branche (ou origin), en une phrase (bulle, lecteur d'écran). b: la branche vue depuis cette
 *  copie (refsOf); les copies des autres serveurs sont dites aussi, une branche à deux commits n'est jamais cachée. */
function stateText(b, kind, d) {
  const srv = srvOf(b, d); const up = b.ahead ? `↑${b.ahead} pas encore poussé${b.ahead > 1 ? 's' : ''}` : ''; const down = b.behind ? `↓${b.behind} pas encore récupéré${b.behind > 1 ? 's' : ''}` : '';
  if (kind === 'org') {
    const away = copiesOf(b).filter((c) => c.sha !== (b.remoteSha || b.sha) && !(b.base && !c.ahead));
    return away.length ? `Sur origin. ${away.map((c) => `La copie de ${c.node || d.node} est ailleurs : ${copyText(c, true)}`).join(' ; ')}.` : 'Sur origin.';
  }
  const on = b.on && b.on.length ? b.on : [b.node];
  const others = (b.copies || []).filter((c) => !on.includes(c.node)).map((c) => ` Autre copie sur ${c.node} : ${copyText(c, b.remote)}.`).join('');
  if (kind === 'sync') return `Sur origin et sur ${srv} : à jour.${others}`;
  if (!b.remote) return `${b.ahead ? `Seulement sur ${srv} : pas encore poussée sur origin (${many(b.ahead, 'commit', 'commits')}).` : `Seulement sur ${srv} (pas sur origin), sans commit à pousser : tous ses commits sont déjà sur origin.`}${others}`;
  if (b.ahead && b.behind) return `Sur ${srv} : a divergé d'origin (${up}, ${down}) : récupère d'abord ce qui est sur origin, sinon le push est refusé.${others}`;
  return `Sur ${srv} : ${[up, down].filter(Boolean).join(', ') || 'un autre commit qu\'origin'} par rapport à origin.${others}`;
}
/** Une étiquette de branche, dans la teinte de sa ligne: ⑂ copie locale, ☁ origin, ↑ à pousser, ↓ à récupérer, point
 *  qui bat: un agent y travaille. pick: bouton (clic: ses changements); sinon une simple étiquette (bulle). */
function refPill(x, n, d, pick, sel) {
  const { b, kind } = x; const ag = b.agents && b.agents[0];
  const up = kind !== 'org' && b.ahead > 0; const down = kind !== 'org' && b.behind > 0;
  // nom trop long: coupé au début (« …demo-4-recherche »), la fin est ce qui distingue les branches (cockpit.css)
  const kids = [kind !== 'org' ? icon('branch', 'xs') : null, kind !== 'loc' ? icon('cloud', 'xs') : null, h('span', { class: 'n' }, h('bdi', { text: b.name })),
    up ? h('span', { class: 'gv-n up', text: `↑${b.ahead}` }) : null, down ? h('span', { class: 'gv-n', text: `↓${b.behind}` }) : null,
    ag ? h('span', { class: `gv-ag ${ag.state === 'waiting_human' ? 'bad' : 'ok'}`, 'aria-hidden': 'true' }) : null];
  const cls = `gv-ref ${kind} ${tone(n)}${b.base ? ' base' : ''}${sel ? ' on' : ''}`;
  if (!pick) return h('span', { class: cls }, kids);
  const what = kind === 'org' ? 'sur origin' : kind === 'sync' ? 'locale et sur origin, à jour' : 'locale';
  // une branche qui a des copies sur plusieurs serveurs: une étiquette par copie (clé avec son serveur). Un clic montre
  // toujours ses changements (jamais un interrupteur): la branche choisie est « actuelle », pas « enfoncée »
  return h('button', { type: 'button', class: cls, tabindex: '-1', 'data-branch': b.name, 'data-key': `gvr-${kind}-${b.name}${kind !== 'org' && b.copies ? `@${b.node}` : ''}`, 'aria-current': sel ? 'true' : null,
    'aria-label': [`Branche ${b.name} ${what}`, b.base ? 'déployée' : '', stateText(b, kind, d), b.task ? `tâche ${b.task.key}` : '', ag ? agentLabel(ag).text : ''].filter(Boolean).join(', '),
    onclick: (e) => { e.stopPropagation(); pick(b); } }, kids);
}
/** La bulle d'une étiquette: la branche, où elle est (serveur, origin), ses copies, sa tâche, qui y travaille. */
function refCard(x, n, d) {
  const { b, kind } = x;
  return [h('div', { class: 'gv-th' }, refPill(x, n, d), b.base ? h('span', { class: 'muted', text: 'base (déployée)' }) : null),
    h('div', { class: `gv-st${kind !== 'org' && b.ahead > 0 ? ' unp' : ''}`, text: stateText(b, kind, d) }),
    b.copies ? h('div', { class: 'gv-tl', text: `Copies : ${b.copies.map((c) => `${c.node} ${[c.ahead ? `↑${c.ahead}` : '', c.behind ? `↓${c.behind}` : ''].filter(Boolean).join(' ') || (b.remote ? 'à jour' : 'sans commit à pousser')}`).join(' · ')}` }) : null,
    b.task ? h('div', { class: 'gv-tl', text: `Tâche ${b.task.key} · ${b.task.title}` }) : null,
    (b.agents || []).slice(0, 3).map((a) => h('div', { class: 'gv-tl', text: agentLabel(a).text })),
    h('div', { class: 'gv-tl dim', text: b.base ? 'Clic : les changements' : 'Clic : ses changements, Push, pull request' })];
}
/** La bulle d'un commit: message, sha, auteur, date, poussé ou non (et où il est), ses branches. */
function commitCard(c, rs, n, own, d) {
  const unp = c.pushed === false; const srv = (c.nodes && c.nodes.length ? c.nodes : [d.node]).join(', ');
  return [h('b', { text: c.subject || '(sans message)' }),
    h('div', { class: 'gv-tl' }, h('span', { class: 'mono', text: sha7(c.sha) }), h('span', { text: '·' }), h('span', { text: c.author }), h('span', { text: '·' }), h('span', { text: `${fullDate(c.at)} (il y a ${ago(c.at)})` })),
    h('div', { class: `gv-st${unp ? ' unp' : ''}` }, mark(unp ? 'unpushed' : ''), unp ? `Pas encore poussé sur origin (seulement sur ${srv})` : 'Sur origin'),
    c.parents.length > 1 ? h('div', { class: 'gv-tl' }, mark('merge'), `Fusion (${c.parents.length} parents)`) : null,
    rs.length ? h('div', { class: 'gv-tr' }, rs.map((x) => refPill(x, n, d))) : own ? h('div', { class: 'gv-tl', text: `Dans ${own.name}${own.base ? ' (base)' : own.copies && unp ? ` (copie de ${own.node})` : ''}` }) : null];
}

// ---- bulle au survol (et au clavier): une seule, posée dans la page, jamais coupée par le panneau ----
let tip = null; let tipTimer = 0; let tipAt = null;
const tipOpen = () => !!tip && tip.classList.contains('on');
function hideTip() { clearTimeout(tipTimer); tipAt = null; if (tip) tip.classList.remove('on'); }
// sous son élément, ou au-dessus quand la place manque en bas de la fenêtre
function placeTip() {
  const r = tipAt.getBoundingClientRect(); const w = tip.offsetWidth; const ht = tip.offsetHeight;
  let y = r.bottom + 6; if (y + ht > innerHeight - 8) y = Math.max(8, r.top - ht - 6);
  tip.style.setProperty('left', `${Math.round(Math.max(8, Math.min(innerWidth - w - 8, r.left)))}px`);
  tip.style.setProperty('top', `${Math.round(y)}px`);
}
function showTip(anchor, build, delay) {
  clearTimeout(tipTimer);
  if (tipOpen() && tipAt === anchor) return;
  tipAt = anchor;
  const go = () => {
    if (!anchor.isConnected || tipAt !== anchor) return;
    if (!tip || !tip.isConnected) { tip = h('div', { class: 'gv-tip', 'aria-hidden': 'true' }); document.body.append(tip); }
    fill(tip, build()); tip.classList.add('on'); placeTip();
  };
  // une bulle déjà ouverte suit la souris d'une rangée à l'autre sans attendre
  if (delay && !tipOpen()) tipTimer = setTimeout(go, delay); else go();
}
// la page défile: la bulle d'un élément suivi au clavier le suit (le navigateur l'amène à l'écran), une autre se ferme
addEventListener('scroll', () => { if (tipOpen() && tipAt && tipAt.isConnected && tipAt === document.activeElement) placeTip(); else hideTip(); }, true);
addEventListener('blur', hideTip);

/** Flèches haut et bas: commit suivant ou précédent; droite et gauche: ses étiquettes; Début, Fin; Échap: bulle fermée. */
function rowKeys(e, list) {
  const t = e.target; const row = t.closest && t.closest('.gv-row'); if (!row) return;
  const to = (r) => { if (r) { e.preventDefault(); r.querySelector('.gv-c').focus(); } };
  if (e.key === 'ArrowDown') to(row.nextElementSibling);
  else if (e.key === 'ArrowUp') to(row.previousElementSibling);
  else if (e.key === 'Home') to(list.firstElementChild);
  else if (e.key === 'End') to(list.lastElementChild);
  else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const all = [...row.querySelectorAll('.gv-c, button.gv-ref')]; const n = all[all.indexOf(t) + (e.key === 'ArrowRight' ? 1 : -1)];
    if (n) { e.preventDefault(); n.focus(); }
  } else if (e.key === 'Escape' && tipOpen()) { e.stopPropagation(); hideTip(); }
}

/** Pousse une copie de branche sur origin depuis son serveur (après confirmation), puis relit l'arbre. b: la branche vue
 *  depuis cette copie (viewOf): c'est elle qui part, jamais celle d'un autre serveur. */
async function pushBranch(project, b) {
  const n = b.ahead || 0;
  const ok = await confirmDialog({ title: `Pousser ${b.name} sur origin ?`, ok: 'Pousser',
    text: `${n ? many(n, 'commit part', 'commits partent') : 'La branche part'} de ${b.node || 'son serveur'} vers origin${b.remote ? '' : ' (nouvelle branche sur origin)'}. Rien d'autre ne change.` });
  if (!ok) return;
  const r = await gitAct(`/api/git/${encodeURIComponent(project)}/push`, { branch: b.name, ...(b.node ? { node: b.node } : {}) }, (x) => pushedText(b.name, x));
  if (r) { await loadGit(project, true); redraw(project); }
}

const panels = new Map();
/** Redessine le panneau Git d'un projet s'il est affiché (après un push depuis la fenêtre d'une branche, par exemple). */
function redraw(project) { const p = panels.get(project); if (p && p.el.isConnected) renderGitPanel(p.el, project, p.opts); }

/** Le panneau Git: barre (filtre, « Mettre à jour », nouvelle branche), légende, avertissements, branches pas encore
 *  poussées (« Pousser »), puis l'arbre: une rangée par commit. opts.compact: dans le cockpit (son en-tête dit « Git »). */
export function renderGitPanel(el, project, opts = {}) {
  panels.set(project, { el, opts }); hideTip();
  const again = () => renderGitPanel(el, project, opts);
  const st = G()[project];
  if (!st || (!st.data && st.loading)) {
    if (!el.childElementCount) fill(el, h('div', { class: 'hint gv-empty', text: 'Lecture de l\'arbre Git…' }));
    loadGit(project).then((r) => { if (el.isConnected && r && !r.loading) again(); });
    return;
  }
  if (!st.data) { fill(el, h('div', { class: 'gv-empty' }, h('div', { class: 'hint', text: `Arbre Git indisponible : ${st.error || 'aucun serveur ne l\'a lu'}` }), h('button', { class: 'sm', 'data-key': 'git-retry', text: 'Réessayer', onclick: () => loadGit(project, true).then(again) }))); return; }
  const d = st.data; const v = V(project); S.gitSel ||= {};
  if (v.filter && !d.branches.some((b) => b.name === v.filter && !b.base)) v.filter = '';
  const sel = S.gitSel[project]; const baseB = d.branches.find((b) => b.base) || null;
  // la ligne de la base part de sa copie la plus avancée: origin, ou la copie locale quand elle a des commits à pousser
  const baseTip = baseB ? (baseB.local && baseB.ahead > 0 ? baseB.sha : baseB.remoteSha || baseB.sha) : null;
  const refs = refsOf(d); const own = ownersOf(d.commits, d, baseTip);
  const commits = v.filter ? only(d.commits, d, v.filter, baseTip) : d.commits;
  const nameAt = (s) => { const x = (refs.get(s) || []).find((y) => !y.b.base); return x ? x.b.name : null; };
  const layout = layoutGraph(commits, { base: baseTip, nameAt });
  // la largeur réelle du panneau, pas « compact » (le cockpit le passe toujours, agrandi compris; il redessine le panneau
  // quand sa largeur change): pas encore affiché, celle d'un panneau du cockpit ou d'une page
  const fit = sizing(widthOf(el) || (opts.compact ? 340 : 720), layout.width);
  // étiquette, commit ou nom d'une branche à pousser: un clic choisit la branche (son étiquette cerclée, ses rangées en
  // surbrillance) et montre TOUJOURS ses changements, même quand elle était déjà choisie (un commit choisit sa branche)
  const pick = (b) => { S.gitSel[project] = b.name; again(); openDiff(project, b); };
  const nodes = d.nodes && d.nodes.length ? d.nodes : [d.node];

  const filter = h('select', { class: 'gv-filter', 'data-key': 'git-filter', 'aria-label': 'Branches montrées', title: 'Toutes les branches, ou une seule avec sa base',
    onchange: (e) => { v.filter = e.target.value; v.cur = null; again(); } },
  h('option', { value: '', text: 'Toutes les branches' }),
  d.branches.filter((b) => !b.base).map((b) => h('option', { value: b.name, text: `${b.name}${b.ahead ? ` ↑${b.ahead}` : ''}${b.local ? '' : ' ☁'}` })));
  filter.value = v.filter;
  const upd = h('button', { class: 'sm gv-upd', 'data-key': 'git-refresh', title: `Relire les branches (git fetch sur ${nodes.join(', ')})`,
    onclick: async () => { upd.disabled = true; upd.lastChild.textContent = 'Mise à jour…'; await loadGit(project, true); again(); } }, icon('refresh', 'xs'), h('span', { text: 'Mettre à jour' }));
  // projet sur plusieurs dépôts (front, back…): le dépôt dont l'arbre est montré
  const root = opts.root || project; const linked = (projectLinks()[root] || []).map((l) => l.name);
  const repoSel = linked.length ? h('select', { class: 'gv-repo', 'data-key': 'git-repo', 'aria-label': 'Dépôt montré', title: 'Le dépôt du projet ou un dépôt lié',
    onchange: (e) => { (S.gitRepo ||= {})[root] = e.target.value; renderGitPanel(el, e.target.value, opts); } },
  [root, ...linked].map((n) => h('option', { value: n, text: n, selected: n === project }))) : null;
  const bar = h('div', { class: 'gv-bar' }, opts.compact ? null : h('b', { class: 'gv-title', text: 'Git' }), repoSel, filter, h('span', { class: 'grow' }), upd,
    // panneau étroit: « + » seul (cockpit.css), son nom reste lu
    h('button', { class: 'sm', 'data-key': 'git-branch', 'aria-label': 'Nouvelle branche', title: 'Nouvelle branche depuis la branche de base, poussée sur origin', onclick: () => newBranchDialog(project, again) }, icon('plus', 'xs'), h('span', { class: 'gv-bt', text: 'Branche' })),
    h('button', { class: 'sm gv-del', 'data-key': 'git-drop', 'aria-label': 'Supprimer des branches', title: 'Supprimer des branches et leurs commits', disabled: !d.branches.some(canDrop), onclick: () => dropDialog(project) }, icon('trash', 'xs')));
  const readAt = d.at || st.at;
  const legend = h('div', { class: 'gv-legend' },
    h('span', { class: 'gv-lg' }, mark(''), 'sur origin'), h('span', { class: 'gv-lg' }, mark('unpushed'), 'pas encore poussé'), h('span', { class: 'gv-lg' }, icon('cloud', 'xs'), 'origin'),
    h('span', { class: 'gv-src', text: `lu sur ${nodes.join(', ')}${readAt ? ` · ${Date.now() - readAt < 10_000 ? 'à l\'instant' : `il y a ${ago(readAt)}`}` : ''}` }));
  const warns = [d.warn, st.error ? `Relecture impossible : ${st.error} (l'arbre montré est le précédent)` : null].filter(Boolean);
  // les copies de branche qui ont des commits pas encore sur origin: une ligne chacune avec son serveur et « Pousser »
  // (la même branche sur deux serveurs à deux commits différents: deux lignes, chacune se pousse de son serveur)
  const unp = d.branches.filter((b) => b.local).flatMap((b) => copiesOf(b).filter((c) => c.ahead > 0).map((c) => viewOf(b, c)));
  const nb = new Set(unp.map((b) => b.name)).size; const key = (b) => `${b.name}${b.copies ? `@${b.node}` : ''}`;
  const room = fit.room; const shown = v.more ? unp : unp.slice(0, room);
  const sum = unp.length ? h('div', { class: 'gv-unp', role: 'group', 'aria-label': 'Branches pas encore poussées sur origin' },
    h('div', { class: 'gv-unp-h' }, h('span', { class: 'gv-up', 'aria-hidden': 'true', text: '↑' }), h('b', { text: many(nb, 'branche pas encore poussée', 'branches pas encore poussées') }), ' :',
      unp.length > room ? h('button', { type: 'button', class: 'ghost sm gv-unp-more', 'data-key': 'git-unp-more', 'aria-expanded': v.more ? 'true' : 'false', onclick: () => { v.more = !v.more; again(); },
        text: v.more ? 'moins' : `+ ${unp.length - room} autre${unp.length - room > 1 ? 's' : ''}` }) : null),
    h('ul', { class: 'gv-unp-l' }, shown.map((b) => {
      const srv = b.node || d.node; const why = noPush(b);
      return h('li', { class: 'gv-unp-i' },
        h('button', { type: 'button', class: 'gv-unp-n', 'data-key': `git-see-${key(b)}`, title: `Voir les changements de ${b.name} sur ${srv}`, onclick: () => pick(b) }, b.name),
        h('span', { class: 'gv-n up', text: `↑${b.ahead}` }), b.behind ? h('span', { class: 'gv-n', text: `↓${b.behind}` }) : null,
        h('span', { class: 'gv-srv', text: `(${srv})` }),
        // pas de bouton qui échouerait à coup sûr: la raison à sa place (base, nom refusé, copie divergée)
        why ? h('span', { class: 'hint gv-np', title: why.title, text: why.text })
          : h('button', { type: 'button', class: 'sm gv-push', 'data-key': `git-push-${key(b)}`, 'aria-label': `Pousser ${b.name} sur origin depuis ${srv}`, onclick: () => pushBranch(project, b) }, icon('upload', 'xs'), 'Pousser'));
    }))) : null;

  if (!commits.length) { fill(el, h('div', { class: `gv-wrap${opts.compact ? ' compact' : ''}` }, bar, legend, warns.length ? h('div', { class: 'gv-warn', text: warns.join('\n') }) : null, sum, h('div', { class: 'hint gv-empty', text: 'Aucun commit lu.' }))); return; }

  // les rangées: le texte d'un commit (son bouton, une seule tabulation pour tout l'arbre), ses étiquettes, sa date
  const g = graphSvg(layout, fit.lw); const info = new WeakMap(); const max = fit.pills;
  const cur = v.cur && layout.rows.some((r) => r.c.sha === v.cur) ? v.cur : layout.rows[0].c.sha;
  const rows = layout.rows.map((r) => {
    const c = r.c; const unpushed = c.pushed === false; const rs = refs.get(c.sha) || []; const ow = own.get(c.sha);
    const srv = (c.nodes && c.nodes.length ? c.nodes : [d.node]).join(', ');
    const pills = rs.slice(0, max).map((x) => { const p = refPill(x, r.color, d, pick, sel === x.b.name); info.set(p, () => refCard(x, r.color, d)); return p; });
    const label = [`${c.subject || '(sans message)'}`, `commit ${sha7(c.sha)} de ${c.author}, il y a ${ago(c.at)}`,
      unpushed ? `pas encore poussé sur origin (seulement sur ${srv})` : 'sur origin', c.parents.length > 1 ? 'fusion' : '',
      rs.length ? `branches : ${rs.map((x) => `${x.b.name}${x.kind === 'org' ? ' sur origin' : ` (locale sur ${srvOf(x.b, d)}${x.kind === 'sync' ? ' et origin' : ''})`}`).join(', ')}` : '',
      ow ? `Entrée : changements de ${ow.name}` : ''].filter(Boolean).join(', ');
    const row = h('div', { class: `gv-row${unpushed ? ' unp' : ''}${ow && sel === ow.name ? ' sel' : ''}`, role: 'listitem', 'data-sha': sha7(c.sha),
      onclick: (e) => { if (!e.target.closest('button.gv-ref') && ow) { v.cur = c.sha; pick(ow); } } },
    h('button', { type: 'button', class: 'gv-c', tabindex: c.sha === cur ? '0' : '-1', 'data-key': `gv-${c.sha.slice(0, 12)}`, 'aria-label': label },
      unpushed ? h('span', { class: 'gv-up', 'aria-hidden': 'true', text: '↑' }) : null,
      h('span', { class: 'gv-msg', text: c.subject || '(sans message)' }), h('span', { class: 'gv-au', text: c.author })),
    pills.length ? h('span', { class: 'gv-refs' }, pills, rs.length > max ? h('span', { class: 'gv-more', 'aria-hidden': 'true', text: `+${rs.length - max}` }) : null) : null,
    h('span', { class: 'gv-when', 'aria-hidden': 'true', text: ago(c.at) }));
    info.set(row, () => commitCard(c, rs, r.color, ow, d));
    return row;
  });
  const hint = `gv-hint-${project}`;
  const list = h('div', { class: 'gv-rows', role: 'list', 'aria-label': `Commits${v.filter ? ` de ${v.filter} et de la base` : ''}`, 'aria-describedby': hint }, rows);
  list.addEventListener('keydown', (e) => rowKeys(e, list));
  list.addEventListener('pointerover', (e) => { const t = e.target.closest && e.target.closest('button.gv-ref, .gv-row'); if (t && info.has(t)) showTip(t.matches('.gv-row') ? t.querySelector('.gv-c') : t, info.get(t), 350); });
  list.addEventListener('pointerleave', hideTip);
  list.addEventListener('focusin', (e) => {
    const t = e.target; const key = t.matches('.gv-c') ? t.closest('.gv-row') : t;
    if (t.matches('.gv-c')) { for (const o of list.querySelectorAll('.gv-c[tabindex="0"]')) if (o !== t) o.setAttribute('tabindex', '-1'); t.setAttribute('tabindex', '0'); v.cur = layout.rows[rows.indexOf(key)]?.c.sha || v.cur; }
    if (t.matches(':focus-visible') && info.has(key)) showTip(t, info.get(key), 0);
  });
  list.addEventListener('focusout', (e) => { if (!list.contains(e.relatedTarget)) hideTip(); });
  const box = h('div', { class: 'gv' }, h('span', { class: 'sr-only', id: hint, text: 'Flèches haut et bas : commit suivant ou précédent ; flèche droite : ses branches ; Entrée : voir les changements.' }), list, g.el);
  box.style.setProperty('--gw', `${g.W}px`);
  fill(el, h('div', { class: `gv-wrap${opts.compact ? ' compact' : ''}` }, bar, legend,
    warns.length ? h('div', { class: 'gv-warn', role: 'status', text: warns.join('\n') }) : null, sum, box));
}

/** Fenêtre « changements d'une branche »: où elle est (serveur, origin), fichiers, patch coloré, push et pull request.
 *  Diff et push passent par le serveur qui a sa copie locale (plusieurs serveurs DEV: celui que l'arbre montre). */
export async function openDiff(project, b0) {
  // ouverte depuis une tâche, la branche n'a que son nom: l'arbre lu dit le reste (serveur, avance sur origin)
  const known = (G()[project]?.data?.branches || []).find((x) => x.name === b0.name);
  const b = { ...(known || {}), ...b0 };
  const body = h('div', { class: 'dv-body' }, h('div', { class: 'hint', text: 'Lecture des changements…' }));
  const actions = h('div', { class: 'row' });
  // où est cette copie (b: la branche vue depuis le serveur de la copie choisie): en avance, divergée, en retard, à jour
  const srv = b.node || 'le serveur'; const stop = b.local === false ? null : noPush(b);
  const where = b.local === undefined ? null : !b.local ? h('span', { class: 'bdg', title: 'Aucun serveur ne l\'a en local' }, icon('cloud', 'xs'), 'sur origin')
    : b.ahead > 0 && b.behind > 0 ? h('span', { class: 'bdg wait', title: diverged(b), text: `↑${b.ahead} ↓${b.behind} divergée d'origin · ${srv}` })
      : b.ahead > 0 ? h('span', { class: 'bdg wait', text: `↑${b.ahead} pas encore poussé${b.ahead > 1 ? 's' : ''} · ${b.node || ''}`.replace(/ · $/, '') })
        : !b.remote ? h('span', { class: 'bdg', title: 'Tous ses commits sont déjà sur origin', text: `seulement sur ${srv} · rien à pousser` })
          : b.behind > 0 ? h('span', { class: 'bdg', text: `↓${b.behind} en retard sur origin · ${srv}` })
            : h('span', { class: 'bdg ok' }, icon('cloud', 'xs'), 'à jour sur origin');
  // un nom pour la fenêtre (titre lu par les lecteurs d'écran, invisible) et le focus dedans, sur « Fermer »
  const x = h('button', { class: 'ghost', 'aria-label': 'Fermer', onclick: () => close() }, icon('x'));
  const close = openModal(h('div', { class: 'modal-card dv' }, h('h3', { class: 'sr-only', text: `Changements de la branche ${b.name}` }),
    h('div', { class: 'dv-h' }, icon('branch'), h('b', { text: b.name }), where, b.task ? h('span', { class: 'bdg outline', text: `${b.task.key} · ${b.task.title}` }) : null, h('span', { class: 'grow' }), actions, x), body));
  x.focus();
  const node = b.node ? { node: b.node } : {};
  if (!b.base) fill(actions,
    // rien à pousser d'ici quand aucun serveur ne l'a en local (elle n'est que sur origin); un push que le hub refuserait
    // (copie divergée, nom refusé): le bouton grisé dit pourquoi
    b.local === false ? null : h('button', { class: 'sm', 'data-key': 'dv-push', disabled: !!stop, title: stop ? stop.title : `Pousser la copie de ${srv} sur origin`,
      'aria-label': stop ? `Push impossible : ${stop.text}` : null, onclick: async () => {
        const r = await gitAct(`/api/git/${encodeURIComponent(project)}/push`, { branch: b.name, ...node }, (y) => pushedText(b.name, y));
        if (r) { await loadGit(project, true); redraw(project); }
      } }, icon('upload', 'xs'), 'Push'),
    h('button', { class: 'sm primary', onclick: () => prDialog(project, b) }, icon('pr', 'xs'), 'Pull request'),
    canDrop(b) ? h('button', { class: 'sm ghost gv-del', 'data-key': 'dv-drop', title: `Supprimer ${b.name} et ses commits`, onclick: () => dropDialog(project, [b.name]) }, icon('trash', 'xs'), 'Supprimer') : null);
  try {
    const d = await api(`/api/git/${encodeURIComponent(project)}/diff?branch=${encodeURIComponent(b.name)}${b.node ? `&node=${encodeURIComponent(b.node)}` : ''}`);
    const add = d.files.reduce((a, f) => a + (f.add || 0), 0); const del = d.files.reduce((a, f) => a + (f.del || 0), 0);
    fill(body, h('div', { class: 'dv-sum' }, h('span', { text: `${d.files.length} fichier${d.files.length > 1 ? 's' : ''}` }), h('span', { class: 'ok', text: `+${add}` }), h('span', { class: 'bad', text: `−${del}` }), h('span', { class: 'muted mono', text: d.range })),
      d.files.length ? h('div', { class: 'dv-files' }, d.files.map((f) => h('div', { class: 'dv-f' }, icon('file', 'xs'), h('span', { class: 'mono', text: f.path }), h('span', { class: 'grow' }), h('span', { class: 'ok', text: f.add === null ? 'bin' : `+${f.add}` }), h('span', { class: 'bad', text: f.del === null ? '' : `−${f.del}` })))) : h('div', { class: 'hint', text: 'Aucun changement par rapport à main.' }),
      // coupé par le serveur (trop gros, trop de fichiers) ou à l'affichage (PATCH_LINES): dit avant le diff, pas tout en bas
      d.truncated || (d.patch && d.patch.replace(/^\n+/, '').split('\n').length > PATCH_LINES) ? h('div', { class: 'hint', text: 'Diff coupé (trop long) : ouvre la branche dans VS Code pour tout voir.' }) : null,
      d.patch ? patchView(d.patch) : null);
  } catch (e) { fill(body, h('div', { class: 'banner', text: e.message })); }
}
const PATCH_LINES = 4000;
export function patchView(patch) {
  const lines = patch.replace(/^\n+/, '').split('\n').slice(0, PATCH_LINES);
  return h('pre', { class: 'dv-patch' }, lines.map((l) => h('span', { class: l.startsWith('+++') || l.startsWith('---') ? 'f' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('@@') ? 'hk' : l.startsWith('diff ') ? 'f hd' : '', text: `${l}\n` })));
}
// ok: le message de réussite, ou une fonction qui le tire de la réponse
async function gitAct(path, body, ok) {
  try { const r = await api(path, 'POST', body); toast(typeof ok === 'function' ? ok(r) : ok); return r; } catch (e) { toast(`Erreur : ${e.message}`); return null; }
}
export function prDialog(project, b, task) {
  const title = h('input', { value: task ? `${task.key} ${task.title}` : b.task ? `${b.task.key} ${b.task.title}` : b.name });
  // le texte publié sur GitHub est celui-ci, tel quel: rien d'autre de la tâche n'est envoyé
  const t = task || b.task;
  const text = h('textarea', { rows: 5, placeholder: 'Ce que change cette branche (optionnel)' });
  text.value = t ? `Tâche ${t.key} : ${t.title}\n\nOuverte depuis SyS Hub.` : '';
  const close = openModal(h('div', { class: 'modal-card' }, h('h3', {}, icon('pr'), ` Pull request · ${b.name}`),
    h('div', { class: 'field' }, labelFor('Titre', title), title), h('div', { class: 'field' }, labelFor('Description', text), text),
    h('div', { class: 'hint', text: 'Ouverte sur GitHub avec le compte connecté sur le serveur (gh), avec ce titre et cette description seulement. La tâche liée passe « À relire ».' }),
    h('div', { class: 'row end' }, h('button', { text: 'Annuler', onclick: () => close() }), h('button', { class: 'primary', text: 'Ouvrir la pull request', onclick: async () => {
      const r = await gitAct(task ? `/api/tasks/${task.id}/pr` : `/api/git/${project}/pr`, { branch: b.name, title: title.value, body: text.value }, 'Pull request ouverte.');
      if (r) { close(); const all = reposText(r, 'ouverte'); if (all) toast(`Pull requests : ${all}`); else if (r.url) toast(`Pull request ouverte : ${r.url}`); S.hooks.refresh(); }
    } }))));
  title.focus();
}
const canDrop = (b) => !b.base && !/^(main|master)$/.test(b.name);
/** Ce que la suppression d'une branche emporte: son travail pas encore fusionné, ou rien. */
export function lossText(commits, dirty, merged) {
  const parts = [commits ? many(commits, 'commit pas encore fusionné', 'commits pas encore fusionnés') : null, dirty ? many(dirty, 'fichier pas commité', 'fichiers pas commités') : null].filter(Boolean);
  return parts.length ? { bad: true, text: `Tu perds ${parts.join(' et ')}.` } : { bad: false, text: merged ? 'Tout son travail est déjà fusionné : rien ne se perd.' : 'Aucun travail à elle : rien ne se perd.' };
}
// par petits paquets: la fenêtre avance, et aucune demande ne dure des minutes
const DROP_BATCH = 10;
/** Supprimer des branches du dépôt montré, avec leurs commits. names: déjà choisies (fenêtre d'une branche); sinon on les
 *  coche. Puis ce que chacune emporterait et celles qui restent (avec la raison), et seulement alors « Supprimer ». */
export function dropDialog(project, names = null) {
  const d = (G()[project] && G()[project].data) || { branches: [] };
  const all = d.branches.filter(canDrop); const sel = new Set(names || []);
  const st = { step: names ? 'check' : 'pick', done: 0, plan: [], missed: [], res: [], err: '', closed: false };
  const lock = (b) => ((b.agents || []).length ? 'un agent y travaille' : okName(b.name) ? '' : 'son nom n\'est pas pris en charge par le hub');
  const linked = (projectLinks()[project] || []).length > 0 || !!linkedTo(project);
  const title = h('span', { text: names && names.length === 1 ? 'Supprimer cette branche ?' : 'Supprimer des branches' });
  const body = h('div', { class: 'pdel-body' }); const foot = h('div', { class: 'row end pdel-foot' }); const live = h('div', { class: 'sr-only', 'aria-live': 'polite' });
  const close = showModal(h('div', { class: 'modal-card pdel bdrop' }, h('h3', {}, h('span', { class: 'pdel-ic', 'aria-hidden': 'true' }, icon('trash', 'xs')), title), body, live, foot), () => { st.closed = true; });
  const cancel = (text = 'Annuler') => h('button', { id: 'confirm-cancel', text, onclick: () => close() });
  const wait = (text) => { fill(body, h('div', { class: 'pdel-load' }, h('span', { class: 'pdel-spin', 'aria-hidden': 'true' }), text)); live.textContent = text; };
  const say = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const line = (b, sub, bad, link) => h('li', {}, icon('branch', 'xs'), h('div', { class: 'pdel-li' }, h('span', { class: 'tdel-br', text: b.branch }), h('span', { class: `pdel-sub${bad ? ' bad' : ''}` }, sub, link ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: ' Voir la pull request' }) : null)));
  const kept = (list) => (list.length ? h('section', { class: 'pdel-sec keep' }, h('h4', { text: list.length > 1 ? 'Branches gardées' : 'Branche gardée' }),
    h('ul', { class: 'pdel-list' }, list.map((b) => line(b, `${say(b.why || 'pas supprimée')}.`, false, ['open', 'target'].includes(b.pr) ? b.url : null)))) : null);

  // 1. cocher les branches (rien n'est redessiné en cochant: la liste garde son défilement et le focus)
  function pick() {
    st.step = 'pick'; const rows = []; const next = h('button', { id: 'bdrop-next', class: 'primary', onclick: () => check() });
    const free = () => rows.filter((r) => !r.el.hidden && !r.box.disabled);
    const every = h('input', { type: 'checkbox', id: 'bdrop-all', onchange: (e) => { for (const r of free()) { r.box.checked = e.target.checked; if (r.box.checked) sel.add(r.b.name); else sel.delete(r.b.name); } count(); } });
    const count = () => { const f = free(); every.checked = f.length > 0 && f.every((r) => r.box.checked); every.indeterminate = !every.checked && f.some((r) => r.box.checked); every.disabled = !f.length;
      next.disabled = !sel.size; next.textContent = sel.size ? `Continuer (${sel.size})` : 'Continuer'; };
    for (const b of all) {
      const why = lock(b); if (why) sel.delete(b.name);
      const box = h('input', { type: 'checkbox', checked: sel.has(b.name) || null, disabled: !!why, 'data-branch': b.name, onchange: (e) => { if (e.target.checked) sel.add(b.name); else sel.delete(b.name); count(); } });
      const sub = [b.task ? `${b.task.key} · ${b.task.title}` : null, b.remote ? 'sur origin' : `seulement sur ${srvOf(b, d)}`, b.ahead ? many(b.ahead, 'commit pas poussé', 'commits pas poussés') : null, b.at ? `il y a ${ago(b.at)}` : null, why || null].filter(Boolean).join(' · ');
      rows.push({ b, box, el: h('label', { class: `bdrop-row${why ? ' off' : ''}` }, box, h('span', { class: 'pdel-li' }, h('span', { class: 'tdel-br', text: b.name }), h('span', { class: 'pdel-sub', text: sub }))) });
    }
    const none = h('div', { class: 'hint', hidden: true, text: 'Aucune branche à ce nom.' });
    const find = all.length > 8 ? h('input', { type: 'search', id: 'bdrop-find', placeholder: 'Chercher une branche…', 'aria-label': 'Chercher une branche', oninput: (e) => { const q = e.target.value.trim().toLowerCase(); for (const r of rows) r.el.hidden = !!q && !`${r.b.name} ${r.b.task ? `${r.b.task.key} ${r.b.task.title}` : ''}`.toLowerCase().includes(q); none.hidden = rows.some((r) => !r.el.hidden); count(); } }) : null;
    fill(body, h('p', { class: 'pdel-lead', text: `Coche les branches à supprimer${linked ? ` dans ${project}` : ''}. Tu verras ce que tu perds avant de confirmer.` }), find,
      h('label', { class: 'bdrop-all' }, every, 'Tout cocher'), h('div', { class: 'bdrop-list', role: 'group', 'aria-label': 'Branches' }, rows.map((r) => r.el), none));
    fill(foot, cancel(), next); count(); (find || (free()[0] && free()[0].box) || foot.firstChild).focus();
  }
  // 2. ce que chacune emporterait, lu sur les serveurs, origin et GitHub
  async function check() {
    const list = [...sel]; Object.assign(st, { step: 'check', done: 0, plan: [], missed: [], err: '' }); fill(foot, cancel()); foot.firstChild.focus();
    try {
      for (let i = 0; i < list.length; i += DROP_BATCH) {
        wait(`Je regarde ce que ${list.length > 1 ? `ces ${list.length} branches contiennent` : 'cette branche contient'}…${i ? ` ${i} sur ${list.length}` : ''}`);
        const r = await api(`/api/git/${encodeURIComponent(project)}/drop-check`, 'POST', { branches: list.slice(i, i + DROP_BATCH) }); if (st.closed) return;
        st.plan.push(...r.branches); st.missed = [...new Set([...st.missed, ...r.missed])];
      }
    } catch (e) { st.err = e.message; }
    if (!st.closed) review();
  }
  function review() {
    const back = names ? null : h('button', { class: 'ghost', id: 'bdrop-back', text: 'Retour', onclick: () => pick() });
    if (st.err) { fill(body, h('div', { class: 'pdel-err' }, h('b', { text: 'Pas vérifié : ' }), `${st.err}. Rien n'est supprimé.`)); live.textContent = st.err; fill(foot, back, cancel('Fermer')); foot.lastChild.focus(); return; }
    const go = st.plan.filter((b) => !b.why); const stay = st.plan.filter((b) => b.why);
    const own = [...new Set(go.flatMap((b) => b.tasks))];
    fill(body, go.length ? h('p', { class: 'pdel-lead', text: `${go.length > 1 ? 'Ces branches partent' : 'Cette branche part'} pour de bon${linked ? ` de ${project}` : ''}, sur origin et sur les serveurs, avec ${go.length > 1 ? 'leurs' : 'ses'} commits.` }) : h('p', { class: 'pdel-lead', text: 'Rien à supprimer.' }),
      go.length ? h('section', { class: 'pdel-sec gone' }, h('h4', { text: go.length > 1 ? `À supprimer (${go.length})` : 'À supprimer' }),
        h('ul', { class: 'pdel-list' }, go.map((b) => { const l = lossText(b.commits, b.dirty, b.pr === 'merged'); return line(b, l.text, l.bad); }))) : null,
      kept(stay),
      own.length ? h('p', { class: 'pdel-lead', text: `${own.join(', ')} ${own.length > 1 ? 'restent dans le tableau, sans leur branche' : 'reste dans le tableau, sans sa branche'}.` }) : null,
      go.length && st.missed.length ? h('p', { class: 'pdel-lead', text: `${st.missed.join(', ')} ne répond pas : une copie peut y rester.` }) : null);
    live.textContent = go.length ? `${many(go.length, 'branche à supprimer', 'branches à supprimer')}` : 'Rien à supprimer';
    fill(foot, back, cancel(go.length ? 'Annuler' : 'Fermer'), go.length ? h('button', { id: 'confirm-ok', class: 'primary danger solid', onclick: () => drop(go.map((b) => b.branch)) }, icon('trash', 'xs'), go.length > 1 ? `Supprimer ${go.length} branches` : 'Supprimer') : null);
    foot.querySelector('#confirm-cancel').focus();
  }
  // 3. la suppression, revérifiée par le hub; une branche retenue entre-temps reste, avec la raison
  async function drop(list) {
    st.res = []; let err = ''; fill(foot, cancel('Fermer')); foot.firstChild.focus();
    try {
      for (let i = 0; i < list.length; i += DROP_BATCH) {
        if (!st.closed) wait(`Suppression…${list.length > 1 ? ` ${i} sur ${list.length}` : ''}`);
        st.res.push(...(await api(`/api/git/${encodeURIComponent(project)}/drop`, 'POST', { branches: list.slice(i, i + DROP_BATCH) })).branches);
      }
    } catch (e) { err = e.message; }
    const gone = st.res.filter((b) => b.deleted); const stay = st.res.filter((b) => !b.deleted); const left = [...new Set(gone.flatMap((b) => b.left))];
    const text = [gone.length === 1 ? `Branche ${gone[0].branch} supprimée.` : gone.length ? `${gone.length} branches supprimées.` : '', left.length ? `Une copie peut rester sur ${left.join(', ')}.` : '', err ? `Erreur : ${err}` : stay.length ? `${many(stay.length, 'branche gardée', 'branches gardées')} : ${stay[0].why}.` : ''].filter(Boolean).join(' ');
    if (st.closed || (!err && !stay.length)) { toast(text); close(); }
    else {
      fill(body, gone.length ? h('p', { class: 'pdel-lead', text: gone.length > 1 ? `${gone.length} branches supprimées.` : `Branche ${gone[0].branch} supprimée.` }) : null, err ? h('div', { class: 'pdel-err' }, h('b', { text: 'Arrêté : ' }), err) : null, kept(stay)); live.textContent = text;
    }
    if (gone.length) { if (gone.some((b) => b.branch === (S.gitSel || {})[project])) delete S.gitSel[project]; await loadGit(project, true); redraw(project); S.hooks.refresh(); }
  }
  if (names) check(); else pick();
}
export function newBranchDialog(project, after, task) {
  const slug = task ? `feat/${task.key.toLowerCase()}-${task.title.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}` : 'feat/';
  const name = h('input', { value: slug, class: 'mono' });
  const tasks = (S.tasks && S.tasks.project === project ? S.tasks.items : []).filter((t) => !t.parentId && !t.branch && t.status !== 'done');
  const sel = task ? null : h('select', {}, h('option', { value: '', text: '— aucune tâche —' }), tasks.map((t) => h('option', { value: t.id, text: `${t.key} · ${t.title}` })));
  if (sel) sel.addEventListener('change', () => { const t = tasks.find((x) => x.id === sel.value); if (t) name.value = `feat/${t.key.toLowerCase()}-${t.title.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}`; });
  // depuis la branche de base: celle de la tâche, sinon celle du projet (l'arbre la dit: « origin/v3 »)
  const g = (S.git || {})[project]; const gb = g && g.data && g.data.base ? String(g.data.base).replace(/^origin\//, '') : '';
  const from = (task && task.base) || gb || 'la branche de base';
  const close = openModal(h('div', { class: 'modal-card' }, h('h3', {}, icon('branch'), ' Nouvelle branche'),
    h('div', { class: 'field' }, labelFor(`Nom (créée depuis ${from}, puis poussée)`, name), name),
    sel ? h('div', { class: 'field' }, labelFor('Pour la tâche', sel), sel) : h('div', { class: 'hint', text: `Pour la tâche ${task.key} · ${task.title}` }),
    h('div', { class: 'row end' }, h('button', { text: 'Annuler', onclick: () => close() }), h('button', { class: 'primary', text: 'Créer la branche', onclick: async () => {
      const tid = task ? task.id : sel.value;
      const r = tid ? await gitAct(`/api/tasks/${tid}/branch`, { name: name.value.trim() }, 'Branche créée et liée à la tâche.') : await gitAct(`/api/git/${project}/branch`, { name: name.value.trim() }, 'Branche créée.');
      if (r) { close(); await loadGit(project, true); if (after) after(); S.hooks.refresh(); }
    } }))));
  name.focus();
}
/** Commit dans l'espace de travail de l'agent de la tâche (quand il a fini et laissé des changements). */
export async function commitDialog(task) {
  const msg = h('textarea', { rows: 3, 'aria-label': 'Message du commit' }); msg.value = `${task.key} ${task.title}`;
  const ok = await confirmDialog({ title: `Commit · ${task.branch}`, text: 'Enregistre tout ce que l\'agent a laissé dans son espace de travail, avec ce message.', ok: 'Commit', extra: msg });
  if (!ok) return;
  const r = await gitAct(`/api/tasks/${task.id}/commit`, { message: msg.value }, 'Commit enregistré.');
  if (r && !r.committed) toast(r.reason === 'rien à enregistrer' ? 'Rien à enregistrer : tout est déjà commité.' : 'Pas de commit.');
  else if (r && reposText(r)) toast(`Commit : ${reposText(r)}`);
}
