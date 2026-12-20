// Onglet « Workflows »: créer, modifier, dupliquer et supprimer les workflows. À gauche la liste (par projet); au centre
// l'aperçu du chemin, les étapes et les flèches (missions); à droite le détail de ce qui est sélectionné. Validation en direct
// par le hub, enregistrement dans Brains (projects/<projet>/pipelines/<fichier>.yml). Mode YAML pour tout le reste.
// Un workflow commun (global/pipelines/<fichier>.yml) sert à tous les projets: il travaille sur celui choisi au lancement.
import { S, $, h, fill, api, toast, confirmDialog } from './core.js';
import { icon, iconOf, purpose, explain, renderFlow, projects, COMMON, isCommon } from './flow.js';
import { allProjects } from './projects.js';

const W = () => (S.wf ||= { id: null, def: null, draft: null, desc: '', dirty: false, sel: null, mode: 'form', check: null, meta: null, rev: 0 });
const TYPE_FR = { input: 'Ta tâche (point de départ)', agent: 'Agent Claude Code', script: 'Script automatique (sans IA)', gate: 'Ta relecture', command: 'Commande du hub', team: 'Équipe de devs (en parallèle)' };
const WHEN_FR = { always: 'quand elle a fini', pass: 'si réussi', fail: 'si échec', ok: 'si tu valides', fix: 'si tu demandes une correction' };
const WHENS_FOR = (t) => (t === 'input' ? ['always'] : t === 'gate' ? ['ok', 'fix'] : t === 'agent' || t === 'script' || t === 'team' ? ['always', 'pass', 'fail'] : ['always']);
// niveau d'effort de claude (--effort): plus il est haut, plus l'agent réfléchit (et consomme) avant d'agir
const EFFORTS = [['', 'celui du compte'], ['low', 'Bas · rapide, pour les petites tâches'], ['medium', 'Moyen'], ['high', 'Élevé'], ['xhigh', 'Très élevé'], ['max', 'Max · le plus poussé, le plus lent']];
const effortField = (s, hint) => field('Effort', sel('wfi-effort', s.effort || '', [...EFFORTS, ...(s.effort && !EFFORTS.some(([v]) => v === s.effort) ? [[s.effort, s.effort]] : [])], (v) => { setOrDel(s, 'effort', v); changed(); }), hint);
const MODELS = [['', 'celui du compte'], ['auto', 'Auto · choisi par l\'analyse selon la taille de la tâche'], ['sonnet', 'Sonnet · équilibré'], ['opus', 'Opus · le plus capable'], ['haiku', 'Haiku · rapide et économique']];
const TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash(node --test*)', 'Bash(npm test*)', 'Bash(git status*)', 'Bash(git diff*)', 'Bash(git log*)', 'Bash(git add*)', 'Bash(git commit*)', 'Bash(docker *)', 'Bash(docker compose *)', 'WebFetch', 'WebSearch', 'Agent'];
const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const PROJECT_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;   // comme le hub: acme.github.io, MyApp
const clone = (o) => JSON.parse(JSON.stringify(o));
const tOf = (s) => s.type || 'agent';
const slug = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const nameOfPipe = (p) => { const d = S.pipeDefs && S.pipeDefs[p.id] && S.pipeDefs[p.id].def; return (d && d.pipeline && d.pipeline.name) || p.file.replace(/\.ya?ml$/, ''); };

async function loadMeta() { const w = W(); if (!w.meta || Date.now() - w.meta.at > 30000) w.meta = { at: Date.now(), ...(await api('/api/pipelines/meta')) }; return w.meta; }
const redraw = () => { W().rev++; renderWorkflowsEditor(); };

/** Ouvre un workflow dans l'éditeur (demande confirmation s'il y a des modifications non enregistrées). */
export async function openWorkflow(id, force = false) {
  const w = W();
  if (!force && w.dirty && id !== w.id && !(await confirmDialog({ title: 'Abandonner les modifications ?', text: `Les changements de « ${w.draft && w.draft.name} » ne sont pas enregistrés.`, ok: 'Abandonner', danger: true }))) return;
  const d = await api(`/api/pipelines/${id}`);
  const raw = d.pipeline || (d.raw && typeof d.raw === 'object' ? d.raw : null);
  Object.assign(w, { id, def: d, desc: d.description || '', dirty: false, sel: null, check: { errors: d.errors, warnings: d.warnings },
    draft: raw ? { name: raw.name || '', repo: raw.repo, steps: Array.isArray(raw.steps) ? clone(raw.steps) : [], edges: Array.isArray(raw.edges) ? clone(raw.edges).map((e, i) => ({ ...e, id: e.id || `e${i + 1}` })) : [] } : null,
    mode: raw ? (w.mode === 'yaml' && w.id === id ? 'yaml' : 'form') : 'yaml' });
  S.pipeDefs ||= {}; S.pipeDefs[id] = { at: Date.now(), def: d };
  redraw();
}
S.hooks.openWorkflow = (id) => { S.tab = 'workflows'; S.wfOpen = id; S.hooks.goTab('workflows'); };

// ---------- validation et enregistrement ----------
let vt = null;
function changed(full = false) {
  const w = W(); w.dirty = true;
  if (full) redraw(); else soft();
  // un workflow commun n'a pas de dépôt (celui du projet choisi au lancement): le hub le valide comme tel
  clearTimeout(vt); vt = setTimeout(async () => { try { w.check = await api('/api/pipelines/validate', 'POST', { pipeline: w.draft, common: isCommon(w.id) }); soft(); } catch { /* hors ligne: on revalidera */ } }, 350);
}
async function save() {
  const w = W(); if (!w.draft) return;
  try {
    const r = await api(`/api/pipelines/${w.id}`, 'PUT', { pipeline: w.draft, description: w.desc });
    toast(r.warnings && r.warnings.length ? `Enregistré (${r.warnings.length} avertissement${r.warnings.length > 1 ? 's' : ''}).` : 'Workflow enregistré dans Brains.');
    if (S.defn && S.defn.id === w.id) S.defn = null;                     // la page Projets relira la nouvelle version
    await openWorkflow(w.id, true); await S.hooks.refresh();
  } catch (e) { w.check = { errors: e.body && e.body.errors ? e.body.errors : [e.message], warnings: (e.body && e.body.warnings) || [] }; soft(); toast(`Pas enregistré : ${e.message}`); }
}
async function createWorkflow({ project, file, pipeline, description }) {
  const common = project === COMMON;
  // commun: aucun dépôt dans le fichier, c'est le projet choisi au lancement qui le donne
  if (common && pipeline) delete pipeline.repo;
  const r = await api('/api/pipelines', 'POST', common ? { common: true, file, pipeline, description } : { project, file, pipeline, description });
  await S.hooks.refresh(); await openWorkflow(r.id, true); toast(common ? 'Workflow commun créé : tous les projets le voient.' : 'Workflow créé.');
}
/** Où un workflow est écrit dans Brains. */
const pathOf = (p) => (p.common ? `global/pipelines/${p.file}` : `projects/${p.project}/pipelines/${p.file}`);

// ---------- opérations sur les étapes et les flèches ----------
const uniq = (base, taken) => { let id = base, i = 2; while (taken.has(id)) id = `${base}${i++}`; return id; };
function defaults(type) {
  const m = W().meta; const has = (l, x) => l.includes(x) ? x : l[0];
  if (type === 'agent') return { type, role: has(m.roles, 'build') || 'build', node_cap: has(m.caps, 'build') || 'build', model: 'sonnet', tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write'] };
  if (type === 'script') return { type, script: has(m.scripts, 'scan') || 'scan', node_cap: has(m.caps, 'qa') || m.caps[0] || 'qa' };
  if (type === 'gate') return { type };                     // l'application de la branche: sur le serveur de test du projet
  if (type === 'command') return { type, command: 'ship' };
  if (type === 'team') return { type, role: has(m.roles, 'build') || 'build', node_cap: has(m.caps, 'build') || 'build', agents: 3, model: 'sonnet', tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash(git add*)', 'Bash(git commit*)'] };
  return { type };
}
function addStep(type) {
  const w = W(); const P = w.draft; const ids = new Set(P.steps.map((s) => s.id));
  const base = type === 'agent' ? (defaults('agent').role || 'agent') : type === 'script' ? defaults('script').script : type === 'gate' ? 'review' : type === 'command' ? 'ship' : type === 'team' ? 'devs' : 'task';
  const s = { id: uniq(base, ids), ...defaults(type) };
  let from = P.steps.find((x) => x.id === (w.sel && w.sel.kind === 'step' ? w.sel.id : null)) || [...P.steps].reverse().find((x) => tOf(x) !== 'command');
  // une équipe reçoit ses tâches d'un agent: s'il n'y en a pas juste avant, on ajoute le manager qui les donne
  if (type === 'team' && from && tOf(from) !== 'agent') {
    const mgr = { id: uniq('manager', new Set(P.steps.map((x) => x.id))), ...defaults('agent'), role: W().meta.roles.includes('manager') ? 'manager' : defaults('agent').role, tools: ['Read', 'Glob', 'Grep', 'Write'] };
    P.steps.push(mgr);
    const ft = tOf(from); const when = ft === 'gate' ? 'ok' : from.verdict || ft === 'script' ? 'pass' : undefined;
    P.edges.push({ id: uniq(`e_${mgr.id}`, new Set(P.edges.map((e) => e.id))), from: from.id, to: mgr.id, label: 'Découpe la demande en tâches pour l\'équipe.', ...(ft === 'input' ? { handoff: { task: true } } : {}), ...(when ? { when } : {}) });
    from = mgr;
  }
  P.steps.push(s);
  if (from && type !== 'input') {
    const ft = tOf(from); const when = ft === 'gate' ? 'ok' : from.verdict || ft === 'script' ? 'pass' : undefined;
    P.edges.push({ id: uniq(`e_${s.id}`, new Set(P.edges.map((e) => e.id))), from: from.id, to: s.id, ...(when ? { when } : {}) });
  }
  w.sel = { kind: 'step', id: s.id }; changed(true);
}
function removeStep(id) {
  const P = W().draft; P.steps = P.steps.filter((s) => s.id !== id); P.edges = P.edges.filter((e) => e.from !== id && e.to !== id);
  W().sel = null; changed(true);
}
function moveStep(id, d) {
  const P = W().draft; const i = P.steps.findIndex((s) => s.id === id); const j = i + d; if (i < 0 || j < 0 || j >= P.steps.length) return;
  [P.steps[i], P.steps[j]] = [P.steps[j], P.steps[i]]; changed(true);
}
function renameStep(old, next) {
  const P = W().draft; next = next.trim();
  if (next === old) return true;
  if (!ID_RE.test(next)) { toast('Identifiant : minuscules, chiffres, - et _ (ex. build, test-ui).'); return false; }
  if (P.steps.some((s) => s.id === next)) { toast(`« ${next} » existe déjà.`); return false; }
  for (const s of P.steps) if (s.id === old) s.id = next;
  for (const e of P.edges) { if (e.from === old) e.from = next; if (e.to === old) e.to = next; if (e.label) e.label = e.label.split(`{{from.${old}.`).join(`{{from.${next}.`); }
  W().sel = { kind: 'step', id: next }; changed(true); return true;
}
function addEdge() {
  const w = W(); const P = w.draft; if (P.steps.length < 2) { toast('Ajoute d\'abord au moins deux étapes.'); return; }
  const from = (w.sel && w.sel.kind === 'step' && P.steps.find((s) => s.id === w.sel.id)) || P.steps[0];
  const to = P.steps.find((s) => s.id !== from.id && tOf(s) !== 'input') || P.steps[1];
  const e = { id: uniq('e1', new Set(P.edges.map((x) => x.id))), from: from.id, to: to.id };
  if (tOf(from) === 'gate') e.when = 'ok';
  P.edges.push(e); w.sel = { kind: 'edge', id: e.id }; changed(true);
}
function removeEdge(id) { const P = W().draft; P.edges = P.edges.filter((e) => e.id !== id); W().sel = null; changed(true); }

// ---------- petits champs ----------
const field = (label, ctl, hint) => h('label', { class: 'wf-f' }, h('span', { class: 'wf-l', text: label }), ctl, hint ? h('span', { class: 'wf-h', text: hint }) : null);
const sel = (id, value, options, onchange) => h('select', { id, onchange: (e) => onchange(e.target.value) }, options.map(([v, t]) => h('option', { value: v, text: t, selected: String(value ?? '') === v })));
const withCur = (list, cur) => (cur && !list.includes(cur) ? [...list, cur] : list);
const check = (id, label, on, onchange, hint) => h('label', { class: 'wf-c' }, h('input', { type: 'checkbox', id, checked: !!on, onchange: (e) => onchange(e.target.checked) }), h('span', {}, label, hint ? h('span', { class: 'wf-h', text: hint }) : null));
const setOrDel = (o, k, v) => { if (v === undefined || v === '' || v === false || v === null) delete o[k]; else o[k] = v; };

function stepInspector(s) {
  const w = W(); const m = w.meta; const t = tOf(s);
  const idIn = h('input', { id: 'wfi-id', value: s.id, spellcheck: 'false', onchange: (e) => { if (!renameStep(s.id, e.target.value)) e.target.value = s.id; } });
  const typeSel = sel('wfi-type', t, Object.entries(TYPE_FR), (v) => { const keep = { id: s.id, ...(s.ui ? { ui: s.ui } : {}) }; for (const k of Object.keys(s)) delete s[k]; Object.assign(s, keep, defaults(v)); changed(true); });
  const rows = [h('p', { class: 'wf-explain', text: explain({ ...s, type: t }) }), field('Identifiant', idIn, 'Sert dans les flèches et les variables {{from.<id>.summary}}.'), field('Type', typeSel)];
  if (t === 'agent') {
    rows.push(
      field('Rôle (agent)', sel('wfi-role', s.role, withCur(m.roles, s.role).map((r) => [r, r]), (v) => { s.role = v; changed(); }), 'Les consignes du rôle se modifient dans l\'onglet Agents.'),
      field('Machine', sel('wfi-cap', s.node_cap, withCur(m.caps, s.node_cap).map((c) => [c, `une machine « ${c} »`]), (v) => { s.node_cap = v; changed(); })),
      field('Modèle Claude', sel('wfi-model', s.model || '', [...MODELS, ...(s.model && !MODELS.some(([v]) => v === s.model) ? [[s.model, s.model]] : [])], (v) => { setOrDel(s, 'model', v); changed(); }), '« Auto » : l\'agent d\'analyse choisit Haiku, Sonnet ou Opus selon la taille de la demande. Sonnet suffit pour la plupart des étapes.'),
      effortField(s, 'Combien l\'agent réfléchit avant d\'agir, quel que soit le modèle. Plus haut : plus soigné, plus lent, plus d\'usage. Demande un Claude Code récent sur la machine.'),
      check('wfi-plan', 'Analyse la tâche et choisit les modèles', s.plan, (v) => { setOrDel(s, 'plan', v || undefined); changed(true); }, 'L\'agent écrit .hub/plan.json (taille, plan, modèle par étape) ; les étapes en modèle « auto » suivent son choix.'),
      toolsField(s),
      check('wfi-browser', 'Navigateur de test, visible en direct', s.browser, (v) => { setOrDel(s, 'browser', v || undefined); changed(true); }, m.caps.includes('docker') ? 'Un Chromium sur la VM Docker, piloté par l\'agent (Playwright) ; tu le regardes en direct et tu peux prendre la main.' : 'Demande une VM Docker : ajoute une machine avec la seule capacité « docker » (page Machines).'),
      check('wfi-push', 'Pousse sa branche', s.push, (v) => { setOrDel(s, 'push', v); changed(); }, 'Les étapes suivantes (autres machines) récupèrent son travail par Git.'),
      check('wfi-detach', 'Travaille dans sa propre copie', s.detach, (v) => { setOrDel(s, 'detach', v); changed(); }, 'Copie séparée de la branche poussée en amont (ex. une étape de test).'),
      check('wfi-knowledge', 'Met à jour la connaissance du projet', s.knowledge, (v) => { setOrDel(s, 'knowledge', v || undefined); changed(true); }, 'L\'agent réécrit .hub/knowledge.md (architecture, commandes, pièges). Tu la lis à la relecture qui suit ; elle n\'est enregistrée dans les Brains (et donnée aux agents du projet) que si tu valides.'),
      check('wfi-verdict', 'Rend un verdict (réussi / échec)', s.verdict, (v) => { setOrDel(s, 'verdict', v ? '.hub/verdict.json' : undefined); changed(true); }, 'L\'agent écrit .hub/verdict.json ; les flèches « si réussi / si échec » en dépendent.'),
      field('Consigne fixe de l\'étape', h('textarea', { id: 'wfi-prompt', rows: 4, value: s.prompt || '', placeholder: 'Facultatif : ajoutée à la mission de chaque flèche qui arrive ici.', oninput: (e) => { setOrDel(s, 'prompt', e.target.value); changed(); } })));
  } else if (t === 'team') {
    rows.push(
      field('Rôle des devs', sel('wfi-role', s.role, withCur(m.roles, s.role).map((r) => [r, r]), (v) => { s.role = v; changed(); }), 'Chaque dev reçoit les consignes de ce rôle, plus sa tâche.'),
      field('Nombre de devs en même temps', h('input', { id: 'wfi-agents', type: 'number', min: 1, max: 10, value: s.agents ?? 3, oninput: (e) => { const n = parseInt(e.target.value, 10); if (Number.isInteger(n) && n >= 1 && n <= 10) { s.agents = n; changed(true); } } }),
        'Les tâches en plus attendent qu\'un dev se libère. Chaque dev prend une session sur une machine « ' + (s.node_cap || 'build') + ' ».'),
      field('Machine', sel('wfi-cap', s.node_cap, withCur(m.caps, s.node_cap).map((c) => [c, `une machine « ${c} »`]), (v) => { s.node_cap = v; changed(); }), 'Les devs se répartissent sur les machines de ce type qui ont de la place.'),
      field('Modèle Claude', sel('wfi-model', s.model || '', [...MODELS, ...(s.model && !MODELS.some(([v]) => v === s.model) ? [[s.model, s.model]] : [])], (v) => { setOrDel(s, 'model', v); changed(); })),
      effortField(s, 'Pour chaque dev de l\'équipe. Plus haut : plus soigné, plus lent, plus d\'usage.'),
      toolsField(s),
      check('wfi-browser', 'Un navigateur de test par dev', s.browser, (v) => { setOrDel(s, 'browser', v || undefined); changed(true); }, m.caps.includes('docker') ? 'Chaque dev a son Chromium sur la VM Docker ; tu les regardes en direct depuis leurs cartes.' : 'Demande une VM Docker : ajoute une machine avec la seule capacité « docker » (page Machines).'),
      check('wfi-merge', 'Fusionne les branches à la fin', s.merge !== false, (v) => { setOrDel(s, 'merge', v ? undefined : false); changed(true); }, 'Le hub fusionne la branche de chaque dev dans celle du workflow, puis la pousse. Un conflit donne « échec ».'),
      field('Fichier des tâches', h('input', { id: 'wfi-tasks', value: s.tasks || '', placeholder: '.hub/tasks.json', spellcheck: 'false', oninput: (e) => { setOrDel(s, 'tasks', e.target.value.trim()); changed(); } }), 'Écrit par l\'agent placé avant (le manager), au format {"tasks":[{"id","title","details"}]}.'),
      field('Consigne commune à tous les devs', h('textarea', { id: 'wfi-prompt', rows: 3, value: s.prompt || '', placeholder: 'Facultatif : ajoutée à la mission de chaque dev.', oninput: (e) => { setOrDel(s, 'prompt', e.target.value); changed(); } })));
  } else if (t === 'script') {
    rows.push(
      field('Script', sel('wfi-script', s.script, withCur(m.scripts, s.script).map((x) => [x, x]), (v) => { s.script = v; changed(); }), 'Scripts autorisés par le hub (hub.yml : scripts).'),
      field('Machine', sel('wfi-cap', s.node_cap, withCur(m.caps, s.node_cap).map((c) => [c, `une machine « ${c} »`]), (v) => { s.node_cap = v; changed(); })),
      check('wfi-detach', 'Travaille dans sa propre copie', s.detach, (v) => { setOrDel(s, 'detach', v); changed(); }));
  } else if (t === 'gate') {
    // par défaut (sans « preview »): l'application tourne sur le serveur « Test et hébergement » du projet; false: aucune;
    // un ancien bloc { node_cap } la lance sur une machine du hub, sans Docker
    const pv = s.preview;
    rows.push(check('wfi-preview', 'Lance l\'application de la branche pour toi', pv !== false, (v) => { if (!v) s.preview = false; else if (s.preview === false) delete s.preview; changed(true); },
      'Sur le serveur « Test et hébergement » du projet : le lien s\'affiche dans la relecture.'));
    if (pv && typeof pv === 'object') rows.push(
      field('Machine de l\'aperçu', sel('wfi-pcap', pv.node_cap, withCur(m.caps, pv.node_cap).map((c) => [c, `une machine « ${c} »`]), (v) => { pv.node_cap = v; changed(); }), 'Sans Docker. Pour le serveur du projet, retire cette machine.'),
      field('Page à ouvrir', h('input', { id: 'wfi-open', value: pv.open || '', placeholder: '/ (sinon celle proposée par l\'agent)', oninput: (e) => { setOrDel(pv, 'open', e.target.value.trim()); changed(); } })),
      h('button', { class: 'ghost sm', id: 'wfi-pv-auto', onclick: () => { delete s.preview; changed(true); } }, 'Utiliser le serveur du projet'));
  } else if (t === 'command') {
    rows.push(field('Commande', sel('wfi-cmd', s.command, m.commands.map((c) => [c, c === 'ship' ? 'ship : livrer la branche sur GitHub' : c]), (v) => { s.command = v; changed(); })));
  }
  return h('div', { class: 'wf-insp-body' }, h('div', { class: 'wf-insp-h' }, h('span', { class: 'disc' }, icon(iconOf({ ...s, type: t }))), h('b', { text: s.id }), h('span', { class: 'muted', text: purpose({ ...s, type: t }) })), rows,
    h('div', { class: 'row' }, h('button', { class: 'danger', id: 'wfi-del', text: 'Supprimer l\'étape', onclick: () => removeStep(s.id) })));
}
function toolsField(s) {
  const list = s.tools || [];
  const add = (v) => { v = v.trim(); if (!v) return; s.tools = [...new Set([...(s.tools || []), v])]; changed(true); };
  const inp = h('input', { id: 'wfi-tool', list: 'wf-tools', placeholder: 'Ajouter : Edit, Bash(git commit*)…', onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(e.target.value); } }, onchange: (e) => add(e.target.value) });
  return h('div', { class: 'wf-f' }, h('span', { class: 'wf-l', text: 'Outils autorisés' }), h('div', { class: 'wf-tools' },
    list.map((t) => h('span', { class: `chip${/^(Bash|Bash\(\*\))$/.test(t) ? ' warn' : ''}` }, t, h('button', { class: 'x', title: `Retirer ${t}`, 'aria-label': `Retirer ${t}`, text: '×', onclick: () => { s.tools = list.filter((x) => x !== t); changed(true); } }))),
    inp, h('datalist', { id: 'wf-tools' }, TOOLS.filter((t) => !list.includes(t)).map((t) => h('option', { value: t })))),
  h('span', { class: 'wf-h', text: 'Tout ce qui n\'est pas listé est refusé automatiquement (la lecture reste permise).' }));
}
function edgeInspector(e) {
  const P = W().draft; const from = P.steps.find((s) => s.id === e.from); const ft = from ? tOf(from) : 'agent';
  const whens = WHENS_FOR(ft); const cur = e.when || 'always';
  const stepOpts = P.steps.map((s) => [s.id, `${s.id} · ${purpose({ ...s, type: tOf(s) })}`]);
  const ho = e.handoff || {};
  const setHo = (k, v) => { const n = { ...(e.handoff || {}) }; setOrDel(n, k, v); if (Object.keys(n).length) e.handoff = n; else delete e.handoff; changed(); };
  return h('div', { class: 'wf-insp-body' }, h('div', { class: 'wf-insp-h' }, h('span', { class: 'disc' }, icon('play')), h('b', { text: `${e.from} → ${e.to}` }), h('span', { class: 'muted', text: WHEN_FR[cur] || cur })),
    field('Depuis', sel('wfi-from', e.from, stepOpts, (v) => { e.from = v; const t2 = tOf(P.steps.find((s) => s.id === v) || {}); if (!WHENS_FOR(t2).includes(e.when || 'always')) setOrDel(e, 'when', WHENS_FOR(t2)[0] === 'always' ? undefined : WHENS_FOR(t2)[0]); changed(true); })),
    field('Vers', sel('wfi-to', e.to, stepOpts.filter(([id]) => tOf(P.steps.find((s) => s.id === id)) !== 'input'), (v) => { e.to = v; changed(true); })),
    field('Quand', sel('wfi-when', cur, whens.map((x) => [x, WHEN_FR[x]]), (v) => { setOrDel(e, 'when', v === 'always' ? undefined : v); changed(true); }), ft === 'agent' && !from.verdict && cur !== 'always' ? 'Cette étape ne rend pas de verdict : réussi/échec suivra seulement la fin normale ou en erreur de la session.' : ''),
    field('Mission envoyée', h('textarea', { id: 'wfi-label', rows: 5, value: e.label || '', placeholder: 'Ce que l\'étape suivante doit faire…', oninput: (ev) => { setOrDel(e, 'label', ev.target.value); changed(); } }),
      'Variables : {{task}} (ta tâche), {{from.<étape>.summary}} (son résumé ou verdict), {{human.comment}} (ton commentaire de relecture), {{base}} (la branche de base, ex. git diff origin/{{base}}...HEAD).'),
    h('div', { class: 'wf-f' }, h('span', { class: 'wf-l', text: 'Joindre à la mission' }),
      check('wfi-ho-task', 'Ta tâche', ho.task, (v) => setHo('task', v)), check('wfi-ho-sum', 'Le résumé de l\'étape précédente', ho.summary, (v) => setHo('summary', v))),
    field('Boucle : nombre maximum de passages', h('input', { id: 'wfi-max', type: 'number', min: 1, max: 50, value: e.max ?? '', placeholder: 'aucune limite', oninput: (ev) => { const n = parseInt(ev.target.value, 10); if (Number.isInteger(n) && n > 0) { e.max = n; e.then = 'stuck'; } else { delete e.max; delete e.then; } changed(); } }),
      'Obligatoire sur une flèche qui revient en arrière (correction). Au-delà, le workflow s\'arrête et te prévient.'),
    h('div', { class: 'row' }, h('button', { class: 'danger', id: 'wfi-del', text: 'Supprimer la flèche', onclick: () => removeEdge(e.id) })));
}

// ---------- régions rafraîchies sans perdre le focus ----------
function status() {
  const w = W(); const c = w.check || { errors: [], warnings: [] };
  const st = c.errors.length ? h('span', { class: 'rchip stuck', id: 'wfe-status', text: `${c.errors.length} erreur${c.errors.length > 1 ? 's' : ''}` }) : h('span', { class: 'rchip ok', id: 'wfe-status', text: 'valide' });
  return [st, w.dirty ? h('span', { class: 'rchip waiting', text: 'modifié, pas encore enregistré' }) : null];
}
function soft() {
  const w = W(); if (!$('#wfe') || !w.draft) return;
  const P = w.draft; const snap = { id: 'edit', steps: P.steps.map((s) => ({ ...s, type: tOf(s) })), spec: { edges: P.edges.filter((e) => P.steps.some((s) => s.id === e.from) && P.steps.some((s) => s.id === e.to)) }, edgeEvents: [], iterations: {}, state: 'edit' };
  const fl = $('#wfe-flow'); if (fl) { try { renderFlow(fl, snap, { onPick: (id) => { w.sel = { kind: 'step', id }; redraw(); }, legend: 'Clique une étape pour la modifier. Les boucles (↺) passent au-dessus.', sel: w.sel && w.sel.kind === 'step' ? w.sel.id : '', sig: JSON.stringify(P) }); } catch { fill(fl, h('div', { class: 'muted', text: 'Aperçu indisponible tant que le workflow a des erreurs.' })); } }
  const st = $('#wfe-st'); if (st) fill(st, status());
  const sv = $('#wfe-save'); if (sv) sv.disabled = !w.dirty;
  const rv = $('#wfe-revert'); if (rv) rv.disabled = !w.dirty;
  const steps = $('#wfe-steps'); if (steps) fill(steps, P.steps.map((s, i) => {
    const t = tOf(s); const on = w.sel && w.sel.kind === 'step' && w.sel.id === s.id;
    return h('div', { class: `wf-row${on ? ' on' : ''}`, 'data-step': s.id },
      h('button', { class: 'wf-pick', onclick: () => { w.sel = { kind: 'step', id: s.id }; redraw(); } }, h('span', { class: 'disc' }, icon(iconOf({ ...s, type: t }), 'sm')), h('b', { text: s.id }), h('span', { class: 'muted', text: purpose({ ...s, type: t }) }),
        t === 'agent' ? h('span', { class: 'wf-tag', text: [s.node_cap, s.model].filter(Boolean).join(' · ') }) : t === 'team' ? h('span', { class: 'wf-tag', text: [`${s.agents ?? 3} devs`, s.node_cap].filter(Boolean).join(' · ') }) : t === 'script' ? h('span', { class: 'wf-tag', text: s.node_cap || '' }) : null),
      h('button', { class: 'ghost wf-mv', title: 'Monter', 'aria-label': `Monter ${s.id}`, text: '↑', disabled: i === 0, onclick: () => moveStep(s.id, -1) }),
      h('button', { class: 'ghost wf-mv', title: 'Descendre', 'aria-label': `Descendre ${s.id}`, text: '↓', disabled: i === P.steps.length - 1, onclick: () => moveStep(s.id, 1) }));
  }));
  const edges = $('#wfe-edges'); if (edges) fill(edges, P.edges.length ? P.edges.map((e) => {
    const on = w.sel && w.sel.kind === 'edge' && w.sel.id === e.id;
    return h('button', { class: `wf-erow${on ? ' on' : ''}`, 'data-edge': e.id, onclick: () => { w.sel = { kind: 'edge', id: e.id }; redraw(); } },
      h('span', { class: 'wf-e1' }, h('b', { text: e.from }), ' → ', h('b', { text: e.to }), h('span', { class: `wf-when ${e.when || 'always'}`, text: WHEN_FR[e.when || 'always'] || e.when }), e.max ? h('span', { class: 'wf-tag', text: `↺ max ${e.max}` }) : null),
      h('span', { class: 'wf-e2', text: e.label ? e.label.split('\n')[0] : '(pas de mission écrite)' }));
  }) : h('div', { class: 'muted sm', text: 'Aucune flèche : relie les étapes pour former le chemin.' }));
  const ck = $('#wfe-check'); if (ck) { const c = w.check || { errors: [], warnings: [] }; fill(ck, c.errors.map((x) => h('div', { class: 'wf-err', text: x })), c.warnings.map((x) => h('div', { class: 'wf-warn', text: x }))); }
}

// ---------- page ----------
function listCol() {
  const w = W(); const groups = allProjects().filter((p) => p.pipes.length || p.nodes.length);
  const common = S.state.pipelines.filter((p) => p.common);
  const item = (p) => h('button', { class: `wf-item${w.id === p.id ? ' on' : ''}`, 'data-pipeline': p.id, onclick: () => openWorkflow(p.id) }, icon('gear', 'xs'), h('span', { text: nameOfPipe(p) }), h('span', { class: 'muted mono sm', text: p.file }));
  return h('aside', { class: 'wf-list', id: 'wfe-list' },
    h('div', { class: 'wf-list-h' }, h('b', { text: 'Workflows' }), h('button', { class: 'primary sm-btn', id: 'wfe-new', text: '+ Nouveau', onclick: newDialog })),
    // les workflows communs d'abord: ils servent à tous les projets, même avant le premier projet
    h('div', { class: 'wf-grp', id: 'wfe-common' }, h('div', { class: 'wf-grp-h', title: 'Brains global/pipelines : chaque projet les voit et les lance sur lui-même' }, icon('team', 'xs'), 'Communs à tous les projets'),
      common.length ? common.map(item) : h('div', { class: 'muted sm pad', text: 'Aucun : « + Nouveau » puis « Commun à tous les projets ».' })),
    groups.length ? groups.map((g) => h('div', { class: 'wf-grp' }, h('div', { class: 'wf-grp-h' }, icon('repo', 'xs'), g.name),
      g.pipes.length ? g.pipes.map(item)
        : h('div', { class: 'muted sm pad', text: 'Aucun workflow à lui (les communs servent aussi).' }))) : h('div', { class: 'muted sm pad', text: 'Aucun projet : ajoute un projet GitHub depuis « Projets ».' }));
}
/** Le projet sur lequel ouvrir un workflow commun pour le lancer: le projet actif, sinon le premier. */
const launchProject = () => { const names = allProjects().map((p) => p.name); return names.includes(S.project) ? S.project : names[0] || ''; };
function headerBar() {
  const w = W(); const P = w.draft; const p = S.state.pipelines.find((x) => x.id === w.id) || { project: '', file: '' };
  return h('div', { class: 'wf-head' },
    h('div', { class: 'wf-title' }, icon('gear'), h('b', { text: P ? P.name || '(sans nom)' : p.file }),
      p.common ? h('span', { class: 'wc-common', id: 'wfe-common-chip', title: 'Chaque projet le voit et le lance sur lui-même : son dépôt, son équipe, ses serveurs', text: 'commun à tous les projets' }) : null,
      h('span', { class: 'muted mono sm', text: pathOf(p) }), h('span', { id: 'wfe-st', class: 'wf-st' }, status())),
    h('div', { class: 'row wf-actions' },
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Mode d\'édition' },
        h('button', { id: 'wfe-mode-form', class: w.mode === 'form' ? 'on' : '', text: 'Formulaire', disabled: !P, onclick: () => { w.mode = 'form'; redraw(); } }),
        h('button', { id: 'wfe-mode-yaml', class: w.mode === 'yaml' ? 'on' : '', text: 'YAML', onclick: () => { w.mode = 'yaml'; redraw(); } })),
      w.mode === 'form' ? h('button', { class: 'primary', id: 'wfe-save', text: 'Enregistrer', disabled: !w.dirty, onclick: save }) : null,
      w.mode === 'form' ? h('button', { id: 'wfe-revert', text: 'Annuler les modifications', disabled: !w.dirty, onclick: () => openWorkflow(w.id, true) }) : null,
      h('span', { class: 'grow' }),
      h('button', { id: 'wfe-run', text: 'Ouvrir pour lancer →', title: p.common ? 'Projets › ce workflow, sur le projet actif (tu changes de projet dans le lancement)' : 'Projets › ce workflow : lancer une tâche et suivre les agents', onclick: () => {
        const proj = p.common ? launchProject() : p.project;
        if (!proj) { toast('Ajoute d\'abord un projet GitHub (page Projets) : un workflow commun se lance sur un projet.'); return; }
        S.proj = proj; S.pipelineId = w.id; S.runId = null; S.snap = null; S.defn = null; S.hooks.goTab('canvas'); } }),
      h('button', { id: 'wfe-dup', text: 'Dupliquer', onclick: dupDialog }),
      h('button', { class: 'danger', id: 'wfe-del', text: 'Supprimer', onclick: del })));
}
function formBody() {
  const w = W(); const P = w.draft; const m = w.meta;
  const repos = [...new Set([...projects().map((x) => x.name), ...(P.repo ? [P.repo] : [])])];
  const s = w.sel && w.sel.kind === 'step' && P.steps.find((x) => x.id === w.sel.id);
  const e = w.sel && w.sel.kind === 'edge' && P.edges.find((x) => x.id === w.sel.id);
  return [
    h('div', { class: 'wf-meta' },
      field('Nom', h('input', { id: 'wfe-name', value: P.name || '', spellcheck: 'false', oninput: (ev) => { P.name = ev.target.value.trim(); changed(); } }), 'Minuscules, chiffres, - et _ ; les lancements sont rangés par nom.'),
      isCommon(w.id) ? field('Projet GitHub (repo)', h('div', { class: 'hint', id: 'wfe-repo-common', text: 'Celui choisi au lancement : ce workflow est commun à tous les projets (dépôt, équipe et serveurs du projet).' }))
        : field('Projet GitHub (repo)', sel('wfe-repo', P.repo || '', [['', '(aucun : à préciser par étape)'], ...repos.map((r) => [r, r])], (v) => { setOrDel(P, 'repo', v); changed(); })),
      field('Description', h('textarea', { id: 'wfe-desc', rows: 3, value: w.desc, placeholder: 'À quoi sert ce workflow ? (affiché sur la carte du workflow)', oninput: (ev) => { w.desc = ev.target.value; changed(); } }))),
    h('div', { class: 'flow wf-flow', id: 'wfe-flow' }),
    h('div', { class: 'wf-cols' },
      h('div', { class: 'wf-col' },
        h('div', { class: 'wf-col-h' }, h('b', { text: 'Étapes' }), h('span', { class: 'muted sm', text: 'dans l\'ordre du fichier' })),
        h('div', { id: 'wfe-steps', class: 'wf-rows' }),
        h('div', { class: 'wf-add' }, h('span', { class: 'muted sm', text: 'Ajouter :' }),
          h('button', { id: 'wfe-add-agent', onclick: () => addStep('agent') }, icon('agent', 'xs'), 'Agent'),
          h('button', { id: 'wfe-add-script', disabled: !m.scripts.length, onclick: () => addStep('script') }, icon('term', 'xs'), 'Script'),
          h('button', { id: 'wfe-add-team', title: 'Plusieurs agents dev en parallèle ; un agent (le manager) placé avant leur donne les tâches', onclick: () => addStep('team') }, icon('team', 'xs'), 'Équipe'),
          h('button', { id: 'wfe-add-gate', onclick: () => addStep('gate') }, icon('person', 'xs'), 'Relecture'),
          h('button', { id: 'wfe-add-command', onclick: () => addStep('command') }, icon('ship', 'xs'), 'Livraison'),
          P.steps.some((x) => tOf(x) === 'input') ? null : h('button', { id: 'wfe-add-input', onclick: () => addStep('input') }, icon('task', 'xs'), 'Tâche')),
        h('div', { class: 'wf-col-h' }, h('b', { text: 'Flèches et missions' }), h('button', { class: 'sm-btn', id: 'wfe-add-edge', text: '+ Flèche', onclick: addEdge })),
        h('div', { id: 'wfe-edges', class: 'wf-rows' }),
        h('div', { id: 'wfe-check', class: 'wf-check' })),
      h('div', { class: 'wf-insp', id: 'wfe-insp' }, s ? stepInspector(s) : e ? edgeInspector(e) : h('div', { class: 'wf-empty' }, h('b', { text: 'Sélectionne une étape ou une flèche' }),
        h('p', { class: 'muted', text: 'Une étape = qui travaille (agent Claude Code, script, toi). Une flèche = quand on passe à la suite et la mission envoyée.' }))))];
}
function yamlBody() {
  const w = W();
  const ta = h('textarea', { id: 'wfe-yaml', class: 'mono', spellcheck: 'false', rows: 28, value: w.def ? w.def.yaml : '', disabled: w.dirty });
  const run = async (doSave) => {
    try {
      if (doSave) { await api(`/api/pipelines/${w.id}`, 'PUT', { yaml: ta.value }); toast('YAML enregistré.'); await openWorkflow(w.id, true); await S.hooks.refresh(); return; }
      w.check = await api('/api/pipelines/validate', 'POST', { yaml: ta.value, common: isCommon(w.id) }); soft(); toast(w.check.errors.length ? 'Le YAML a des erreurs.' : 'YAML valide.');
    } catch (e) { w.check = { errors: e.body && e.body.errors ? e.body.errors : [e.message], warnings: (e.body && e.body.warnings) || [] }; soft(); toast(`Pas enregistré : ${e.message}`); }
  };
  return [w.dirty ? h('div', { class: 'banner', text: 'Le formulaire a des modifications non enregistrées : enregistre-les ou annule-les avant d\'éditer le YAML.' }) : h('p', { class: 'hint', text: 'Le fichier tel qu\'il est dans Brains, commentaires compris. Pour les réglages avancés (mcp, join, on_denied…).' }),
    ta, h('div', { class: 'row' }, h('button', { id: 'wfe-yaml-check', text: 'Valider', disabled: w.dirty, onclick: () => run(false) }), h('button', { class: 'primary', id: 'wfe-yaml-save', text: 'Enregistrer le YAML', disabled: w.dirty, onclick: () => run(true) })),
    h('div', { id: 'wfe-check', class: 'wf-check' })];
}

export async function renderWorkflowsEditor() {
  const w = W(); await loadMeta(); if (S.tab !== 'workflows') return;
  if (S.wfOpen) { const id = S.wfOpen; S.wfOpen = null; if (id !== w.id || !w.draft) { await openWorkflow(id); return; } }
  if (w.id && !S.state.pipelines.some((p) => p.id === w.id)) Object.assign(w, { id: null, draft: null, def: null, dirty: false, sel: null });
  if (!w.id && S.state.pipelines.length && !w.picked) { w.picked = true; await openWorkflow(S.state.pipelines[0].id); return; }
  const sig = JSON.stringify([S.state.pipelines.map((p) => p.id), w.id, w.rev, w.mode]);
  const root = $('#wfe'); if (root && root.dataset.sig === sig) return;   // les rafraîchissements périodiques ne touchent pas l'édition en cours
  fill($('#main'), h('div', { class: 'page wf-page', id: 'wfe', 'data-sig': sig },
    h('div', { class: 'page-head' }, h('h2', { text: 'Workflows' }), h('span', { class: 'sub', text: 'Crée ou modifie les chemins que suivent tes agents : qui travaille, sur quelle machine, avec quels outils, et quand on passe à la suite.' })),
    h('div', { class: 'wf-grid' }, listCol(),
      h('section', { class: 'wf-main' }, w.id ? [headerBar(), w.mode === 'form' && w.draft ? formBody() : yamlBody()]
        : h('div', { class: 'wf-empty big' }, h('b', { text: 'Aucun workflow sélectionné' }), h('p', { class: 'muted', text: 'Choisis un workflow à gauche ou crée-en un nouveau.' }), h('button', { class: 'primary', text: '+ Nouveau workflow', onclick: newDialog }))))));
  soft();
}

// ---------- dialogues ----------
function template(name, repo) {
  const m = W().meta; const has = (l, x) => (l.includes(x) ? x : l[0]);
  const cap = has(m.caps, 'build') || 'build';
  return { name, repo, steps: [
    { id: 'task', type: 'input' },
    { id: 'build', type: 'agent', role: has(m.roles, 'build') || 'build', node_cap: cap, model: 'sonnet', push: true, tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash(git status*)', 'Bash(git diff*)', 'Bash(git add*)', 'Bash(git commit*)'] },
    { id: 'review', type: 'gate' },                         // l'application de la branche: serveur de test du projet
    { id: 'ship', type: 'command', command: 'ship' }],
  edges: [
    { id: 'e_start', from: 'task', to: 'build', label: 'Réalise la tâche ci-dessous, puis écris .hub/review.json pour la relecture.', handoff: { task: true } },
    { id: 'e_review', from: 'build', to: 'review', label: 'Relecture humaine avant livraison.' },
    { id: 'e_ship', from: 'review', to: 'ship', when: 'ok' },
    { id: 'e_rework', from: 'review', to: 'build', when: 'fix', label: 'Correction demandée à la relecture : {{human.comment}}', max: 2, then: 'stuck' }] };
}
async function newDialog() {
  await loadMeta();
  const projs = [...new Set([...allProjects().map((p) => p.name), ...projects().map((p) => p.name)])].filter((p) => PROJECT_RE.test(p));
  const cur = S.state.pipelines.find((p) => p.id === W().id);
  // « Commun à tous les projets » d'abord: il marche même sans aucun projet
  const first = cur ? (cur.common ? COMMON : cur.project) : projs[0] || COMMON;
  const proj = sel('nw-project', first, [[COMMON, 'Commun à tous les projets'], ...projs.map((p) => [p, p])], () => {});
  const file = h('input', { id: 'nw-file', placeholder: 'ex. nouvelle-page', spellcheck: 'false' });
  const from = sel('nw-from', 'template', [['template', 'Modèle simple : tâche → agent → ta relecture → livraison'], ...S.state.pipelines.map((p) => [p.id, `Copie de ${p.common ? `commun › ${p.file}` : p.id}`]), ['claude', 'Proposé par une session Claude Code (tu relis avant)']], () => {});
  const ok = await confirmDialog({ title: 'Nouveau workflow', text: 'Il est écrit dans Brains : dans le dossier du projet, ou dans global/pipelines s\'il est commun (chaque projet le voit et le lance sur lui-même).', ok: 'Créer', extra: h('div', { class: 'wf-dialog' }, field('Pour', proj), field('Nom du fichier', file, 'Devient aussi le nom du workflow.'), field('Point de départ', from)) });
  if (!ok) return;
  if (from.value === 'claude') { S.hooks.openDrawer({ type: 'newwf' }); return; }
  const name = slug(file.value); if (!name) { toast('Donne un nom au workflow.'); return; }
  try {
    let pipeline = template(name, proj.value === COMMON ? undefined : proj.value); let description = '';
    if (from.value !== 'template') { const d = await api(`/api/pipelines/${from.value}`); if (!d.pipeline) throw new Error('le workflow à copier a des erreurs'); pipeline = { ...clone(d.pipeline), name }; description = d.description || ''; }
    await createWorkflow({ project: proj.value, file: name, pipeline, description });
  } catch (e) { toast(`Pas créé : ${e.message}`); }
}
async function dupDialog() {
  const w = W(); const p = S.state.pipelines.find((x) => x.id === w.id); if (!p || !w.draft) { toast('Corrige d\'abord le workflow (mode YAML) pour pouvoir le dupliquer.'); return; }
  const file = h('input', { id: 'dup-file', value: `${slug(w.draft.name)}-copie`, spellcheck: 'false' });
  if (!(await confirmDialog({ title: `Dupliquer « ${w.draft.name} »`, text: `La copie est créée ${p.common ? 'dans les workflows communs' : `dans le projet ${p.project}`}, avec les modifications en cours.`, ok: 'Dupliquer', extra: field('Nom de la copie', file) }))) return;
  const name = slug(file.value); if (!name) return;
  try { await createWorkflow({ project: p.common ? COMMON : p.project, file: name, pipeline: { ...clone(w.draft), name }, description: w.desc }); } catch (e) { toast(`Pas dupliqué : ${e.message}`); }
}
async function del() {
  const w = W(); const p = S.state.pipelines.find((x) => x.id === w.id); if (!p) return;
  if (!(await confirmDialog({ title: `Supprimer ${p.file} ?`, text: `Le fichier est retiré de Brains${p.common ? ' : ce workflow commun disparaît de tous les projets' : ''}. Les lancements passés restent visibles dans Sessions.`, ok: 'Supprimer', danger: true }))) return;
  try { await api(`/api/pipelines/${w.id}`, 'DELETE', {}); Object.assign(w, { id: null, draft: null, def: null, dirty: false, sel: null }); toast('Workflow supprimé.'); await S.hooks.refresh(); redraw(); }
  catch (e) { toast(`Pas supprimé : ${e.message}`); }
}
