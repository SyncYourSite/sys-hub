// Réglages du projet: son équipe d'agents et ses serveurs, comme sur le croquis.
//   DEV (un manager + N devs, sur un ou plusieurs serveurs) · TEST · SÉCURITÉ · HÉBERGEMENT (serveurs « Test et hébergement » ou
//   « Host » seulement, une application = un serveur) · skills (rôles), outils et MCP de chaque équipe · MCP de chaque serveur
//   (ex: Xcode et simulateur iOS sur ton Mac) · GitHub · mémoire du projet dans les Brains · zone dangereuse (supprimer le projet).
// Enregistré dans les Brains (projects/<projet>/team.yml), publié, et respecté par le hub au lancement de chaque agent.
import { S, $, h, fill, api, toast, act, nodeState, focusKey } from './core.js';
import { icon } from './flow.js';
import { githubBox } from './github.js';
import { openModal, loadBranches, baseSelect } from './gitview.js';
import { openDeleteProject } from './projects.js';

const clone = (x) => JSON.parse(JSON.stringify(x));
const opts = (p) => (S.popts && S.popts[p]) || null;
const draftOf = (p) => ((S.sdraft ||= {})[p] ||= clone(S.pconf[p]));
const dirty = (p) => !!(S.sdraft && S.sdraft[p] && S.pconf && S.pconf[p] && JSON.stringify(S.sdraft[p]) !== JSON.stringify(S.pconf[p]));

export async function loadProjectConf(project, force = false) {
  const at = (S.pconfAt ||= {});
  if (!force && at[project] && Date.now() - at[project] < 5000) return S.pconf[project];
  at[project] = Date.now();
  const r = await api(`/api/projects/${encodeURIComponent(project)}/settings`);
  const before = S.pconf && S.pconf[project]; const changed = !before || JSON.stringify(before) !== JSON.stringify(r.conf);
  // brouillon intact et réglages changés ailleurs (autre onglet, Brains): il repart des réglages à jour, et la page
  // ouverte se redessine (sinon ses contrôles modifieraient un brouillon que plus rien ne regarde). Sans changement: on garde tout.
  const drop = changed && S.sdraft && S.sdraft[project] && !dirty(project);
  if (drop) delete S.sdraft[project];
  // la VM Docker d'une machine a changé (Infrastructure): la carte « Hébergement » dit qui lance ses conteneurs où
  const vms = (o) => JSON.stringify(((o && o.nodes) || []).map((n) => [n.id, n.dockerVm]));
  const moved = !!opts(project) && vms(opts(project)) !== vms(r.options);
  (S.pconf ||= {})[project] = r.conf; (S.popts ||= {})[project] = r.options;
  if ((drop || moved) && project === S.project) { const cur = document.querySelector('#main .page.settings'); if (cur && cur.dataset.p === project) renderSettingsPage(true); }
  return r.conf;
}
/** Changement de projet: le hub enregistre le contexte du projet quitté dans les Brains. */
export async function saveContextOf(project) { return api(`/api/projects/${encodeURIComponent(project)}/memory`, 'POST', { why: 'changement de projet' }); }

// ---------- petits contrôles ----------
function stepper(value, onChange, { min = 0, max = 12, label }) {
  const out = h('span', { class: 'stp-v', text: String(value), 'aria-live': 'polite' });
  const set = (v) => { v = Math.max(min, Math.min(max, v)); out.textContent = String(v); onChange(v); };
  return h('span', { class: 'stp', role: 'group', 'aria-label': label },
    h('button', { class: 'ghost', 'aria-label': `${label} : moins`, onclick: () => set(Number(out.textContent) - 1) }, '−'), out,
    h('button', { class: 'ghost', 'aria-label': `${label} : plus`, onclick: () => set(Number(out.textContent) + 1) }, '+'));
}
function toggle(on, onChange, label) {
  const b = h('button', { class: `sw${on ? ' on' : ''}`, role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': label, onclick: () => { const v = b.getAttribute('aria-checked') !== 'true'; b.setAttribute('aria-checked', v ? 'true' : 'false'); b.classList.toggle('on', v); onChange(v); } }, h('span', { class: 'sw-k' }));
  return b;
}
function select(values, cur, onChange, label) {
  const s = h('select', { 'aria-label': label }, values.map((v) => (Array.isArray(v) ? h('option', { value: v[0], text: v[1], selected: v[0] === cur }) : h('option', { value: v, text: v, selected: v === cur }))));
  if (cur && !values.some((v) => (Array.isArray(v) ? v[0] : v) === cur)) s.prepend(h('option', { value: cur, text: `${cur} (introuvable)`, selected: true }));
  s.addEventListener('change', () => onChange(s.value)); return s;
}
/** Puces à cocher (serveurs, MCP): une liste de valeurs choisies. */
function chips(all, chosen, onChange, { render, empty }) {
  if (!all.length) return h('div', { class: 'hint', text: empty });
  const set = new Set(chosen);
  return h('div', { class: 'chips' }, all.map((x) => {
    const b = h('button', { class: `chipb${set.has(x.id) ? ' on' : ''}`, 'aria-pressed': set.has(x.id) ? 'true' : 'false', 'data-v': x.id, onclick: () => {
      if (set.has(x.id)) set.delete(x.id); else set.add(x.id);
      b.classList.toggle('on', set.has(x.id)); b.setAttribute('aria-pressed', set.has(x.id) ? 'true' : 'false'); onChange(all.map((y) => y.id).filter((id) => set.has(id)));
    } }, icon(set.has(x.id) ? 'check' : 'plus', 'xs'), render(x));
    return b;
  }));
}
let fid = 0;
/** Une ligne de réglage: un champ seul est relié à son libellé; un groupe (puces, compteurs) est nommé par lui. */
const field = (label, ctl, hint) => {
  const one = ctl && ctl.matches && ctl.matches('input, select, textarea'); const lid = `sfl-${++fid}`;
  if (one && !ctl.id) ctl.id = `sfc-${fid}`;
  return h('div', { class: 'sf' }, h('div', { class: 'sf-l' }, h('label', { id: lid, for: one ? ctl.id : null, text: label }), hint ? h('div', { class: 'hint', text: hint }) : null),
    h('div', { class: 'sf-c', role: one ? null : 'group', 'aria-labelledby': one ? null : lid }, ctl));
};
const TEAM_FR = { dev: 'DEV', test: 'TEST', security: 'Sécurité' };

function nodeChip(n) {
  return h('span', { class: 'nc' }, h('span', { class: `dot ${nodeState(stateRow(n.id))}` }), h('b', { text: n.id }),
    h('span', { class: 'muted', text: n.caps.filter((c) => c !== 'docker').join(' · ') || 'agents' }), n.hasRepo ? null : h('span', { class: 'bdg outline', text: 'dépôt absent', title: 'Ce serveur n\'a pas encore cloné le dépôt du projet (page Serveurs → Cloner un dépôt).' }));
}
const stateRow = (id) => ((S.state && S.state.nodes) || []).find((n) => n.id === id) || { state: 'unknown' };

// ---------- une équipe (DEV, TEST, SÉCURITÉ) ----------
function teamCard(p, key, o) {
  const c = draftOf(p); const g = c[key]; const op = opts(p);
  const agents = op.nodes.filter((n) => !n.dockerOnly); const mark = () => saveBar(p);
  const mcpAll = op.mcp.map((m) => ({ id: m.name, note: m.note, nodes: m.nodes }));
  const where = (name) => { const m = op.mcp.find((x) => x.name === name); const on = g.servers.filter((s) => (op.nodes.find((n) => n.id === s) || {}).mcp && op.nodes.find((n) => n.id === s).mcp[name] === 'ok'); return { m, on }; };
  const head = h('div', { class: 'sc-h' }, h('span', { class: `sc-ic tc-${o.cls}` }, icon(o.icon, 'xs')), h('div', {}, h('h3', { text: o.title }), h('div', { class: 'hint', text: o.hint })), h('span', { class: 'grow' }),
    key === 'security' ? toggle(g.enabled, (v) => { g.enabled = v; mark(); }, 'Contrôle de sécurité') : null);
  const count = key === 'dev' ? h('div', { class: 'row' },
    h('span', { class: 'cnt-l' }, toggle(g.manager, (v) => { g.manager = v; mark(); }, 'Un manager'), 'Manager'),
    h('span', { class: 'cnt-l' }, stepper(g.workers, (v) => { g.workers = v; mark(); }, { label: 'Nombre de devs' }), 'devs en parallèle'))
    : key === 'test' ? h('div', { class: 'row' }, h('span', { class: 'cnt-l' }, stepper(g.testers, (v) => { g.testers = v; mark(); }, { label: 'Nombre de testeurs' }), 'testeurs')) : null;
  return h('section', { class: `card sc tc-${o.cls}`, 'data-team': key }, head,
    count ? field('Agents', count, key === 'dev' ? 'Le manager découpe la tâche ; chaque dev code dans sa propre branche, le hub fusionne.' : 'Combien de sessions de test peuvent tourner en même temps.') : null,
    field('Serveurs', chips(agents, g.servers, (v) => { g.servers = v; mark(); }, { render: nodeChip, empty: 'Aucun serveur d\'agents : ajoute-en un (Serveurs).' }),
      key === 'dev' ? 'Les devs de ce projet ne travaillent que sur ces serveurs. Plusieurs serveurs = plus de devs en parallèle.' : 'Où tournent ses sessions (ton Mac pour tester une app iOS, par exemple).'),
    key === 'dev' && g.manager ? field('Skill du manager', select(op.roles, g.managerRole, (v) => { g.managerRole = v; mark(); }, 'Rôle du manager')) : null,
    field(key === 'dev' ? 'Skill des devs' : 'Skill', select(op.roles, g.role, (v) => { g.role = v; mark(); }, `Rôle de l'équipe ${TEAM_FR[key]}`), 'Le rôle (Agents & skills) donne à l\'agent sa façon de travailler et ses skills.'),
    field('MCP en plus', chips(mcpAll, g.mcp, (v) => { g.mcp = v; mark(); }, { render: (m) => { const w = where(m.id); return h('span', { class: 'nc' }, h('b', { text: m.id }), h('span', { class: w.on.length ? 'muted' : 'bad', text: w.on.length ? `sur ${w.on.join(', ')}` : 'installé sur aucun de ces serveurs' })); }, empty: 'Aucun MCP configuré : ajoute-en un plus bas (Outils & MCP des serveurs).' }),
      'Donné aux agents de cette équipe, seulement sur les serveurs où il est installé.'),
    field('Outils en plus', toolsInput(g, mark, `Outils en plus de l'équipe ${TEAM_FR[key]}`), 'Permissions Claude Code ajoutées à ces agents, séparées par des virgules. Ex. : Bash(xcodebuild *), Bash(npm test)'));
}
function toolsInput(g, mark, label) {
  const i = h('input', { class: 'mono', placeholder: 'Bash(npm test), Bash(xcodebuild *)', 'aria-label': label }); i.value = g.tools.join(', ');
  i.addEventListener('input', () => { g.tools = i.value.split(/,(?![^(]*\))/).map((x) => x.trim()).filter(Boolean); mark(); });
  return i;
}

// ---------- sessions des agents ----------
/** Reprise des sessions (sessions.reuse): oui quand rien n'est réglé. */
const reuseOf = (c) => !(c && c.sessions && c.sessions.reuse === false);
const REUSE_LABEL = 'Réutiliser les sessions des agents (même projet)';
function sessionsCard(p) {
  const c = draftOf(p);
  const sw = toggle(reuseOf(c), (v) => {
    // revenu à la valeur enregistrée: le brouillon redevient celui des réglages (plus rien à enregistrer)
    const saved = S.pconf[p];
    if (v === reuseOf(saved)) { if (saved && saved.sessions) c.sessions = clone(saved.sessions); else delete c.sessions; }
    else c.sessions = { ...(c.sessions || {}), reuse: v };
    saveBar(p);
  }, REUSE_LABEL);
  sw.dataset.key = 'sessions-reuse';
  return h('section', { class: 'card sc wide', 'data-sessions': '' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('term', 'xs')), h('div', {}, h('h3', { text: 'Sessions' }),
      h('div', { class: 'hint', text: 'Un agent qui prend une nouvelle tâche du même projet continue sa session précédente : il connaît déjà le code. Au-delà de 100 k tokens de contexte, il repart d\'une session neuve. Un autre projet a toujours ses propres sessions.' }))),
    // un clic sur le texte bascule aussi l'interrupteur (son nom, pour un lecteur d'écran, est déjà ce texte)
    h('div', { class: 'row' }, h('label', { class: 'cnt-l sess-l' }, sw, h('span', { 'aria-hidden': 'true', text: REUSE_LABEL }))));
}

// ---------- mode auto ----------
/** Permissions des agents (permissions: auto | list): auto quand rien n'est réglé. */
const autoOf = (c) => !(c && c.permissions === 'list');
const AUTO_LABEL = 'Mode auto : les agents lancent leurs commandes eux-mêmes';
function autoCard(p) {
  const c = draftOf(p); const saved = S.pconf[p]; const op = opts(p);
  // les serveurs de l'équipe qui ne savent pas encore faire: leurs agents suivent la liste d'outils en attendant
  const team = new Set([...c.dev.servers, ...c.test.servers, ...(c.security.enabled ? c.security.servers : [])]);
  const late = op.nodes.filter((n) => team.has(n.id) && !n.dockerOnly && !n.auto).map((n) => n.id);
  const warn = h('div', { class: 'hint warn', 'data-auto-late': '' });
  const show = () => { const on = autoOf(c) && late.length > 0; warn.hidden = !on;
    warn.textContent = on ? `Pas encore actif sur ${late.join(', ')} : dans Infrastructure, relance l'étape « Scripts du moteur sur la machine », et mets Claude Code à jour s'il est ancien.` : ''; };
  const sw = toggle(autoOf(c), (v) => {
    if (v === autoOf(saved) && !(saved && saved.permissions)) delete c.permissions; else c.permissions = v ? 'auto' : 'list';
    show(); saveBar(p);
  }, AUTO_LABEL);
  sw.dataset.key = 'auto-mode'; show();
  return h('section', { class: 'card sc wide', 'data-auto': '' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('play', 'xs')), h('div', {}, h('h3', { text: 'Autonomie des agents' }),
      h('div', { class: 'hint', text: 'Git, installation, tests, Docker : l\'agent lance ses commandes sans te demander, et ce qui est dangereux est bloqué. Il ne te pose une question que si ta demande n\'est pas claire ou si le choix est important. Le hub publie toujours les branches lui-même, et tu valides avant la fusion. Désactivé : seulement les commandes données à chaque étape.' }))),
    h('div', { class: 'row' }, h('label', { class: 'cnt-l sess-l' }, sw, h('span', { 'aria-hidden': 'true', text: AUTO_LABEL }))), warn);
}

// ---------- dépôts liés (front, back…) ----------
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Où chaque dépôt est cloné, d'après la dernière santé des machines: nom du dépôt → [machines]. */
function clonedOn() {
  const m = {};
  for (const n of S.state.nodes || []) {
    let hl = {}; try { hl = typeof n.last_health === 'string' ? JSON.parse(n.last_health) : n.last_health || {}; } catch { /* santé illisible */ }
    for (const r of Object.keys(hl.repos || {})) (m[r] ||= []).push(n.id);
  }
  return m;
}
function linksCard(p) {
  const c = draftOf(p); c.links ||= []; const op = opts(p); const mark = () => saveBar(p);
  const saved = new Set(((S.pconf[p] && S.pconf[p].links) || []).map((l) => l.slug));
  const where = clonedOn();
  // les machines d'agents qui ont le projet (sinon toutes celles d'agents): là où ses agents travaillent
  const agents = op.nodes.filter((n) => !n.dockerOnly); const withRepo = agents.filter((n) => (where[p] || []).includes(n.id));
  const targets = withRepo.length ? withRepo : agents;
  const input = h('input', { 'data-key': 'link-new', placeholder: 'propriétaire/nom (ex. acme/mon-app-front)', autocomplete: 'off', spellcheck: 'false',
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } } });
  const add = () => {
    const v = input.value.trim(); if (!v) return;
    if (!SLUG.test(v) || v.includes('..')) { toast('Format attendu : propriétaire/nom'); return; }
    const name = v.split('/')[1];
    if (name.toLowerCase() === p.toLowerCase()) { toast('C\'est le dépôt du projet lui-même.'); return; }
    if (c.links.some((l) => l.name.toLowerCase() === name.toLowerCase())) { toast(`Un dépôt lié s'appelle déjà ${name}.`); return; }
    if (c.links.length >= 5) { toast('5 dépôts liés au plus.'); return; }
    c.links.push({ name, slug: v }); renderSettingsPage(true);
  };
  const cloneAll = async (l, btn) => {
    btn.disabled = true; const bad = [];
    for (const n of targets) {
      try { await api(`/api/nodes/${encodeURIComponent(n.id)}/clone`, 'POST', { name: l.name, slug: l.slug }); } catch (e) { bad.push(`${n.id} : ${e.message}`); }
      api(`/api/nodes/${encodeURIComponent(n.id)}/health`, 'POST', {}).catch(() => {});
    }
    btn.disabled = false;
    toast(bad.length ? `${l.name} : échec sur ${bad.join(' ; ')}` : `${l.name} cloné sur ${targets.map((n) => n.id).join(', ')}.`);
    setTimeout(() => { S.hooks.refresh(); if (S.tab === 'settings') renderSettingsPage(true); }, 1500);
  };
  const row = (l, i) => {
    const on = where[l.name] || []; const missing = targets.filter((n) => !on.includes(n.id));
    const isSaved = saved.has(l.slug);
    const b = isSaved && missing.length ? h('button', { class: 'sm', 'data-key': `link-clone:${l.slug}`, title: `Le cloner sur ${missing.map((n) => n.id).join(', ')}` }, 'Cloner') : null;
    if (b) b.onclick = () => cloneAll(l, b);
    return h('div', { class: 'lk-row', 'data-link': l.slug }, icon('repo', 'xs'), h('b', { class: 'mono', text: l.slug }),
      h('span', { class: 'muted sm', text: !isSaved ? 'à enregistrer' : on.length ? `cloné sur ${on.join(', ')}${missing.length ? ` · manque sur ${missing.map((n) => n.id).join(', ')}` : ''}` : 'pas encore cloné' }),
      h('span', { class: 'grow' }), b,
      h('button', { class: 'ghost sm', 'data-key': `link-del:${l.slug}`, title: `Ne plus lier ${l.slug} (le dépôt et ses copies restent)`, 'aria-label': `Retirer ${l.slug}`, onclick: () => { c.links.splice(i, 1); renderSettingsPage(true); mark(); } }, icon('trash', 'xs')));
  };
  return h('section', { class: 'card sc wide', 'data-links': '' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('repo', 'xs')), h('div', {}, h('h3', { text: 'Dépôts liés' }),
      h('div', { class: 'hint', text: `Un projet sur plusieurs dépôts (ex. le front et le back) : chaque agent reçoit ${p} et ces dépôts, sur la même branche de tâche. Le hub pousse et ouvre la pull request dans chacun.` }))),
    c.links.length ? h('div', { class: 'lk-list' }, c.links.map(row)) : h('div', { class: 'hint', text: 'Aucun : le projet n\'a qu\'un dépôt.' }),
    h('div', { class: 'row' }, input, h('button', { class: 'sm', 'data-key': 'link-add', onclick: add }, icon('plus', 'xs'), 'Lier ce dépôt')),
    c.links.some((l) => !saved.has(l.slug)) ? h('div', { class: 'hint', text: 'Enregistre, puis « Cloner » met le dépôt sur les machines du projet.' }) : null);
}

// ---------- branche de base ----------
function baseCard(p) {
  const c = draftOf(p); c.links ||= []; const mark = () => saveBar(p);
  const st = (S.pbranches && S.pbranches[p]) || null;
  if (!st || (!st.loading && Date.now() - st.at > 60_000)) loadBranches(p).then(() => { const pg = $('#main .page.settings'); if (pg && pg.dataset.p === p) renderSettingsPage(true); });
  const info = (repo) => (st && st.list || []).find((x) => x.repo === repo) || null;
  const row = (repo, cur, set) => {
    const i = info(repo);
    return h('div', { class: 'lk-row', 'data-base': repo }, icon('branch', 'xs'), h('b', { class: 'mono', text: repo }), h('span', { class: 'grow' }),
      i && i.error ? h('span', { class: 'muted sm', text: `branches illisibles : ${i.error}` }) : !i && st && st.loading ? h('span', { class: 'muted sm', text: 'lecture des branches…' }) : null,
      baseSelect(i, cur, (v) => { set(v); mark(); }, `Branche de base de ${repo}`, i && i.default ? `Branche par défaut (${i.default})` : 'Branche par défaut du dépôt', i && i.default));
  };
  return h('section', { class: 'card sc wide', 'data-bases': '' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('branch', 'xs')), h('div', {}, h('h3', { text: 'Branche de base' }),
      h('div', { class: 'hint', text: 'Les branches de travail des agents en partent, et la pull request de livraison la vise. Une tâche peut en choisir une autre, pour elle seule.' })),
      h('span', { class: 'grow' }), h('button', { class: 'ghost sm', 'data-key': 'base-reload', title: 'Relire les branches sur GitHub', onclick: () => loadBranches(p, true).then(() => renderSettingsPage(true)) }, icon('refresh', 'xs'))),
    h('div', { class: 'lk-list' },
      row(p, c.base || '', (v) => { c.base = v; }),
      c.links.map((l) => row(l.name, l.base || '', (v) => { if (v) l.base = v; else delete l.base; }))));
}

// ---------- hébergement ----------
function hostCard(p) {
  const c = draftOf(p); const op = opts(p); const mark = () => saveBar(p);
  const docker = op.nodes.filter((n) => n.caps.includes('docker'));
  const vmOf = (id) => (op.nodes.find((n) => n.id === id) || {}).dockerVm;
  const usedBy = (vm) => (docker.length > 1 ? op.nodes.filter((n) => !n.dockerOnly && n.dockerVm === vm).map((n) => n.id) : []);   // une seule VM: toutes, inutile à dire
  const rows = docker.map((n) => {
    const cur = c.hosts.find((x) => x.node === n.id);
    const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': `Rôle de ${n.id}` }, [['test-host', 'Test et hébergement'], ['host', 'Hébergement seul']].map(([v, t]) =>
      h('button', { class: cur && cur.mode === v ? 'on' : '', role: 'radio', 'aria-checked': cur && cur.mode === v ? 'true' : 'false', disabled: !cur, onclick: () => { cur.mode = v; mark(); renderSettingsPage(true); } }, t)));
    return h('div', { class: `host-row${cur ? ' on' : ''}` }, toggle(!!cur, (v) => { if (v) c.hosts.push({ node: n.id, mode: 'test-host' }); else { c.hosts = c.hosts.filter((x) => x.node !== n.id); c.apps = c.apps.filter((a) => a.server !== n.id); } mark(); renderSettingsPage(true); }, `Héberger sur ${n.id}`),
      nodeChip(n), usedBy(n.id).length ? h('span', { class: 'muted sm', text: `conteneurs de ${usedBy(n.id).join(', ')}` }) : null, h('span', { class: 'grow' }), seg);
  });
  // la relecture lance l'application sur une VM « Test et hébergement » qu'une machine de l'équipe joint: sinon le dire ici
  const team = [...c.test.servers, ...c.dev.servers].filter((id) => op.nodes.some((n) => n.id === id && !n.dockerOnly));
  const tests = c.hosts.filter((x) => x.mode === 'test-host' && docker.some((n) => n.id === x.node)).map((x) => x.node);
  const away = docker.length > 1 && team.length && tests.length && !team.some((id) => tests.includes(vmOf(id)));
  const apps = c.apps.map((a, i) => {
    const name = h('input', { class: 'mono', value: a.name, placeholder: 'api', 'aria-label': 'Nom de l\'application' });
    name.addEventListener('input', () => { a.name = name.value.trim().toLowerCase(); mark(); });
    return h('div', { class: 'app-row' }, icon('box', 'xs'), name, h('span', { class: 'muted', text: 'sur' }),
      select(c.hosts.map((x) => x.node), a.server, (v) => { a.server = v; mark(); }, 'Serveur de l\'application'),
      h('button', { class: 'ghost sm', 'aria-label': `Retirer ${a.name || 'l\'application'}`, onclick: () => { c.apps.splice(i, 1); mark(); renderSettingsPage(true); } }, icon('x', 'xs')));
  });
  return h('section', { class: 'card sc tc-host', 'data-team': 'host' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic tc-host' }, icon('box', 'xs')), h('div', {}, h('h3', { text: 'Hébergement' }), h('div', { class: 'hint', text: 'Les serveurs Docker qui font tourner les conteneurs du projet.' }))),
    docker.length ? h('div', { class: 'host-list' }, rows) : h('div', { class: 'hint', text: 'Aucun serveur Docker : ajoute une VM Docker (page Infrastructure).' }),
    away ? h('div', { class: 'warn-line', role: 'status', 'data-host-away': '', text: `Aucune machine de l'équipe ne lance ses conteneurs sur ${tests.join(', ')} : les relectures n'auront pas d'application. Coche leur VM en « Test et hébergement », ou change leur accès (Infrastructure → VM Docker).` }) : null,
    h('div', { class: 'hint', text: '« Test et hébergement » : les testeurs y lancent l\'application à tester, et les conteneurs y tournent. « Hébergement seul » : seulement les conteneurs.' }),
    h('h4', { text: 'Applications (une application = un serveur)' }),
    h('div', { class: 'app-list' }, apps.length ? apps : h('div', { class: 'hint', text: 'Aucune application déclarée.' })),
    c.hosts.length ? h('button', { class: 'sm', onclick: () => { c.apps.push({ name: '', server: c.hosts[0].node }); mark(); renderSettingsPage(true); } }, icon('plus', 'xs'), 'Ajouter une application') : null);
}

// ---------- MCP des serveurs (installés où) + catalogue ----------
function mcpCard(p) {
  const op = opts(p); const agents = op.nodes.filter((n) => !n.dockerOnly);
  const cell = (m, n) => {
    const on = !m.nodes || m.nodes.includes(n.id); const st = n.mcp[m.name];
    const b = h('button', { class: `mx${on ? ' on' : ''}${on && st && st !== 'ok' ? ' warn' : ''}`, 'aria-pressed': on ? 'true' : 'false', 'aria-label': `${m.name} sur ${n.id}`,
      title: on ? (st === 'ok' ? 'installé et prêt' : st ? `pas prêt : ${st}` : 'en cours d\'application…') : 'pas installé ici',
      onclick: () => act(async () => {
        const cur = m.nodes || agents.map((x) => x.id); const next = on ? cur.filter((x) => x !== n.id) : [...cur, n.id];
        const r = await api(`/api/mcp/servers/${encodeURIComponent(m.name)}/nodes`, 'PUT', { nodes: next.length === agents.length ? null : next });
        if (r.errors && r.errors.length) throw new Error(r.errors.join(' ; '));
        await loadProjectConf(p, true); renderSettingsPage(true);
      }, on ? `${m.name} retiré de ${n.id}.` : `${m.name} ajouté à ${n.id}.`) }, on ? icon(st && st !== 'ok' ? 'x' : 'check', 'xs') : null);
    return h('td', {}, b);
  };
  const table = op.mcp.length ? h('table', { class: 'mxt' }, h('tr', {}, h('th', { text: 'MCP' }), agents.map((n) => h('th', { text: n.id }))),
    op.mcp.map((m) => h('tr', {}, h('td', {}, h('b', { text: m.name }), m.note ? h('div', { class: 'hint', text: m.note }) : null), agents.map((n) => cell(m, n))))) : h('div', { class: 'hint', text: 'Aucun MCP configuré.' });
  const avail = op.catalog.filter((x) => !op.mcp.some((m) => m.name === x.key));
  return h('section', { class: 'card sc wide' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('plug', 'xs')), h('div', {}, h('h3', { text: 'Outils & MCP des serveurs' }), h('div', { class: 'hint', text: 'Quel MCP est installé sur quel serveur. Un clic l\'ajoute ou le retire ; le hub l\'applique sur la machine.' })), h('span', { class: 'grow' }),
      h('button', { class: 'ghost sm', onclick: () => S.hooks.goTab('mcp') }, 'Config MCP complète')),
    table,
    avail.length ? h('div', { class: 'cat' }, h('h4', { text: 'Ajouter un MCP prêt à l\'emploi' }), h('div', { class: 'cat-list' }, avail.map((x) => h('div', { class: 'cat-i' },
      icon(/xcode|ios/.test(x.key) ? 'phone' : /playwright/.test(x.key) ? 'globe' : 'plug', 'xs'), h('div', { class: 'grow' }, h('b', { text: x.label }), h('div', { class: 'hint', text: `${x.note}${x.needs ? ` · il faut ${x.needs}` : ''}` })),
      h('button', { class: 'sm', 'data-preset': x.key, onclick: () => presetDialog(p, x) }, icon('plus', 'xs'), 'Ajouter'))))) : null);
}
function presetDialog(p, x) {
  const op = opts(p); const agents = op.nodes.filter((n) => !n.dockerOnly);
  const pick = new Set(agents.filter((n) => (x.key === 'xcode' || x.key === 'ios-sim') ? n.caps.includes('ios') || /^macOS/.test(n.os || '') : true).map((n) => n.id));
  const list = h('div', { class: 'chips' }, agents.map((n) => { const b = h('button', { class: `chipb${pick.has(n.id) ? ' on' : ''}`, onclick: () => { if (pick.has(n.id)) pick.delete(n.id); else pick.add(n.id); b.classList.toggle('on', pick.has(n.id)); } }, nodeChip(n)); return b; }));
  const close = openModal(h('div', { class: 'modal-card' }, h('h3', { text: `Ajouter ${x.label}` }), h('div', { class: 'muted', text: x.note }),
    h('div', { class: 'field' }, h('label', { text: 'Sur quels serveurs ?' }), list),
    h('div', { class: 'note' }, 'Chaque serveur garde le dernier mot : ajoute cette ligne à ', h('code', { text: '~/hub/mcp.allow' }), ' sur la machine (session de l\'utilisateur agent) : ', h('code', { text: x.allow })),
    h('div', { class: 'row end' }, h('button', { text: 'Annuler', onclick: () => close() }), h('button', { class: 'primary', text: 'Ajouter', onclick: async () => {
      try { const r = await api('/api/mcp/preset', 'POST', { key: x.key, nodes: [...pick] }); if (r.errors && r.errors.length) throw new Error(r.errors.join(' ; ')); toast(`${x.label} ajouté.`); close(); await loadProjectConf(p, true); renderSettingsPage(true); }
      catch (e) { toast(`Erreur : ${e.message}`); }
    } }))));
}

// ---------- Mac comme serveur iOS / Xcode ----------
function macCard(p) {
  const op = opts(p); const macs = op.nodes.filter((n) => n.caps.includes('ios') || /^macOS/.test(n.os || ''));
  const step = (n, t, extra) => h('li', {}, h('span', { class: 'stp-n', text: String(n) }), h('div', {}, h('div', { text: t }), extra || null));
  return h('section', { class: 'card sc wide mac' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('laptop', 'xs')), h('div', {}, h('h3', { text: 'Ton Mac comme serveur iOS (Xcode)' }), h('div', { class: 'hint', text: macs.length ? `Déjà prêt : ${macs.map((m) => m.id).join(', ')}` : 'Pour compiler, lancer le simulateur et tester une app iOS.' }))),
    h('ol', { class: 'steps' },
      step(1, 'Sur le Mac : Réglages Système → Général → Partage → active « Session à distance » (SSH).'),
      step(2, 'Installe Xcode (App Store), ouvre-le une fois, puis installe Node.js. Dans le Terminal :', h('code', { text: 'xcode-select --install' })),
      step(3, 'Crée un utilisateur standard « agent » (Réglages Système → Utilisateurs et groupes) : sur macOS, le hub ne peut pas le créer lui-même.'),
      step(4, 'Ajoute le Mac au hub (capacités build et ios), puis suis l\'installation et connecte son compte Claude.', h('button', { class: 'sm primary', id: 'add-mac', onclick: () => {
        Object.assign(S.drafts, { 'nn:id': S.drafts['nn:id'] || 'macbook', 'nn:caps': 'build, ios', 'nn:user': 'agent', 'nn:max_parallel': '2' }); S.hooks.openDrawer({ type: 'setup' });
      } }, icon('plus', 'xs'), 'Ajouter mon Mac')),
      step(5, 'Ajoute « Xcode » et « Simulateur iOS » à ce Mac (tableau des MCP au-dessus), puis coche-les pour l\'équipe DEV ou TEST qui en a besoin, et mets le Mac dans ses serveurs.')));
}

// ---------- recette de relecture: l'application complète (front, API, base) que le hub lance pour chaque relecture ----------
const RECIPE_VARS = 'Le hub donne : ${HUB_DOCKER_ADDR} (adresse de la VM), ${HUB_PORT_<SERVICE>} (port publié de chaque service qui a « ports »), '
  + '${HUB_REPO_<DÉPÔT>} (dossier de chaque dépôt, liés compris), ${HUB_SECRET} (secret de la relecture). « x-hub-open: <service> » : le service que tu ouvres. '
  + 'Pour aller vite : jamais ${HUB_SECRET} dans « args » (il change à chaque relecture, Docker reconstruirait toute l\'image) ; mets-le dans « environment ».';
const RECIPE_EX = 'x-hub-open: front\nservices:\n  db:\n    image: mysql:8.0\n    environment: { MYSQL_ROOT_PASSWORD: "${HUB_SECRET}" }\n  api:\n    build: { context: "${HUB_REPO_MON_API}" }\n'
  + '    ports: ["4000"]\n    environment: { FRONTEND_URL: "http://${HUB_DOCKER_ADDR}:${HUB_PORT_FRONT}" }\n  front:\n    build:\n      context: "${HUB_REPO_MON_FRONT}"\n'
  + '      args: { API_URL: "http://${HUB_DOCKER_ADDR}:${HUB_PORT_API}/api" }\n    ports: ["3000"]';
function recipeCard(p) {
  const box = h('div', { class: 'rv-recipe' }, h('div', { class: 'hint', text: 'Lecture…' }));
  api(`/api/projects/${encodeURIComponent(p)}/review-recipe`).then((r) => {
    const ta = h('textarea', { rows: 14, class: 'code', spellcheck: 'false', 'data-key': 'rv-recipe', 'aria-label': 'Recette de relecture (fichier compose)', placeholder: RECIPE_EX });
    ta.value = S.drafts[`recipe:${p}`] ?? r.text;
    ta.addEventListener('input', () => { S.drafts[`recipe:${p}`] = ta.value; });
    fill(box, h('label', { text: `Fichier compose (${r.path})` }), ta, h('div', { class: 'hint', text: RECIPE_VARS }),
      h('div', { class: 'row' }, h('button', { class: 'primary sm', 'data-key': 'rv-save', onclick: () => act(async () => {
        const gone = !ta.value.trim();
        const r = await api(`/api/projects/${encodeURIComponent(p)}/review-recipe`, 'PUT', { text: ta.value }); delete S.drafts[`recipe:${p}`];
        // publiée (les machines la reçoivent), inchangée, ou gardée sur le hub seulement: dit tel quel
        const warn = r.warnings?.length ? ` Attention, ${r.warnings.join(' ')}` : '';
        toast((r.publish?.error ? `${gone ? 'Recette retirée' : 'Recette enregistrée'} sur le hub, mais pas publiée : ${r.publish.error}`
          : !r.changed ? 'Recette déjà à jour.'
          : gone ? 'Recette retirée : la relecture lance l\'application du dépôt seule.' : 'Recette publiée dans les Brains : les machines la reçoivent.') + warn);
      }) }, 'Enregistrer la recette')));
  }).catch((e) => fill(box, h('div', { class: 'banner', text: e.message })));
  return h('section', { class: 'card sc wide', 'data-recipe': '' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('test', 'xs')), h('div', {}, h('h3', { text: 'Application complète pour la relecture' }),
      h('div', { class: 'hint', text: 'Front, API des dépôts liés, base et données de démo : ce que le hub lance sur la VM Docker quand il construit l\'application d\'une relecture. Vide : l\'application du dépôt seule.' }))), box);
}

// ---------- mémoire du projet (Brains) ----------
let memReady = Promise.resolve();   // la carte mémoire remplie (lue après coup): Réglages redessiné y rend défilement et focus
function memoryCard(p) {
  const box = h('div', { class: 'mem' }, h('div', { class: 'hint', text: 'Lecture…' }));
  memReady = api(`/api/projects/${encodeURIComponent(p)}/memory`).then((m) => {
    const notes = h('textarea', { rows: 6, 'data-key': 'mem-notes', placeholder: 'Décisions, conventions, choses à retenir sur ce projet… (les agents les reçoivent)' }); notes.value = S.drafts[`notes:${p}`] ?? m.notes;
    notes.addEventListener('input', () => { S.drafts[`notes:${p}`] = notes.value; });
    fill(box, h('label', { text: 'Tes notes (projects/' + p + '/notes.md)' }), notes,
      h('div', { class: 'row' }, h('button', { class: 'primary sm', 'data-key': 'mem-save', onclick: () => act(async () => { await api(`/api/projects/${encodeURIComponent(p)}/notes`, 'PUT', { text: notes.value }); delete S.drafts[`notes:${p}`]; }, 'Notes enregistrées dans les Brains.') }, 'Enregistrer les notes'),
        h('span', { class: 'grow' }), h('button', { class: 'sm', 'data-key': 'mem-ctx', onclick: () => act(async () => { const r = await api(`/api/projects/${encodeURIComponent(p)}/memory`, 'POST', { why: 'enregistré à la main' }); toast(r.changed ? 'Contexte enregistré dans les Brains.' : 'Contexte déjà à jour.'); renderSettingsPage(true); }) }, icon('brain', 'xs'), 'Enregistrer le contexte maintenant')),
      m.context ? h('details', { class: 'ctx' }, h('summary', { text: 'Contexte enregistré (context.md)' }), h('pre', { class: 'code', text: m.context })) : h('div', { class: 'hint', text: 'Pas encore de contexte enregistré : il le sera au prochain changement de projet ou à la fin d\'un workflow.' }),
      m.knowledge ? h('details', { class: 'ctx' }, h('summary', { text: 'Connaissance du projet (knowledge.md)' }), h('pre', { class: 'code', text: m.knowledge }))
        : h('div', { class: 'hint', text: 'Pas encore de connaissance du projet : une étape de workflow avec « Met à jour la connaissance du projet » l\'écrit, et elle est enregistrée quand tu valides la relecture qui suit.' }));
  }).catch((e) => fill(box, h('div', { class: 'banner', text: e.message })));
  return h('section', { class: 'card sc wide' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('brain', 'xs')), h('div', {}, h('h3', { text: 'Mémoire du projet (Brains)' }), h('div', { class: 'hint', text: 'Enregistrée toute seule quand tu changes de projet et à la fin de chaque workflow. Les agents du projet la reçoivent.' }))), box);
}

// ---------- zone dangereuse: supprimer le projet (la fenêtre dit d'abord ce qui serait supprimé et perdu: projects.js) ----------
function dangerCard(p) {
  return h('section', { class: 'card sc wide pdel-zone', 'data-danger': '' },
    h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('trash', 'xs')), h('div', {}, h('h3', { text: 'Zone dangereuse' }), h('div', { class: 'hint', text: 'Ce qui ne se défait pas.' }))),
    h('div', { class: 'pdel-zrow' },
      h('div', { class: 'grow' }, h('b', { text: 'Supprimer le projet' }),
        h('div', { class: 'hint', text: `Ses tâches, ses workflows, ses réglages, sa mémoire et ses copies sur les serveurs. Le dépôt GitHub n'est pas touché.` })),
      h('button', { class: 'danger', 'data-key': 'pdel-open', onclick: () => openDeleteProject(p) }, icon('trash', 'xs'), 'Supprimer le projet')));
}

// ---------- barre d'enregistrement ----------
function saveBar(p) {
  const el = $('#set-bar'); if (!el) return; const d = dirty(p);
  el.classList.toggle('on', d);
  fill(el, h('span', { class: d ? '' : 'muted', id: 'set-status', tabindex: '-1', text: d ? 'Modifications non enregistrées' : `Enregistré dans les Brains · ${opts(p) ? opts(p).file : ''}` }), h('span', { class: 'grow' }),
    d ? h('button', { 'data-key': 'set-cancel', onclick: () => { delete S.sdraft[p]; S.setErr = null; renderSettingsPage(true); } }, 'Annuler') : null,
    h('button', { class: 'primary', id: 'set-save', disabled: !d, onclick: () => saveConf(p) }, 'Enregistrer'));
}
async function saveConf(p) {
  try {
    // la reprise des sessions part toujours avec le reste (oui quand rien n'est réglé)
    const d = S.sdraft[p]; const body = { ...d, sessions: { ...(d.sessions || {}), reuse: reuseOf(d) }, permissions: autoOf(d) ? 'auto' : 'list' };
    const r = await api(`/api/projects/${encodeURIComponent(p)}/settings`, 'PUT', body);
    S.pconf[p] = r.conf; delete S.sdraft[p]; S.setErr = null;
    toast(r.publish && r.publish.pushed ? 'Réglages enregistrés et publiés dans les Brains.' : `Réglages enregistrés${r.publish && r.publish.error ? ` (${r.publish.error})` : ''}.`);
    renderSettingsPage(true); S.hooks.render();
  } catch (e) { S.setErr = e.body && e.body.errors ? e.body.errors : [e.message]; renderSettingsPage(true); }
}

let saidErr = '';      // l'erreur déjà annoncée (role=alert): le bandeau redessiné à chaque rafraîchissement ne la répète pas
let wantFocus = null;  // le contrôle qui avait le focus avant un rafraîchissement forcé, rendu une fois GitHub et la mémoire remplis
export function renderSettingsPage(force = false) {
  const main = $('#main'); const p = S.project;
  if (!p) { fill(main, h('div', { class: 'page' }, h('div', { class: 'empty', text: 'Ajoute d\'abord un projet (en haut à gauche).' }))); return; }
  if (!S.pconf || !S.pconf[p] || !opts(p)) {
    // une lecture à la fois; une erreur s'affiche avec « Réessayer » (pas de nouvelle requête à chaque rafraîchissement).
    // Réessayer garde le bandeau (et le focus sur le bouton) pendant la nouvelle lecture; un nouvel échec est annoncé à nouveau
    const err = S.setLoadErr && S.setLoadErr[p]; const say = !!err && err !== saidErr; saidErr = err || '';
    const load = () => {
      if (S.setLoading === p) return; S.setLoading = p;
      loadProjectConf(p, true).then(() => { if (S.setLoadErr) delete S.setLoadErr[p]; }, (e) => { (S.setLoadErr ||= {})[p] = e.message; })
        .finally(() => { S.setLoading = null; if (S.tab === 'settings' && S.project === p) renderSettingsPage(true); });
    };
    fill(main, h('div', { class: 'page' }, err ? h('div', { class: 'banner bad', role: say ? 'alert' : null }, h('b', { text: 'Réglages illisibles : ' }), err, ' ',
      h('button', { class: 'sm', 'data-key': 'set-retry', onclick: () => { saidErr = ''; load(); } }, 'Réessayer')) : h('div', { class: 'hint', text: 'Chargement des réglages…' })));
    if (!err) load();
    return;
  }
  saidErr = '';
  const cur = $('#main .page.settings');
  if (cur && cur.dataset.p === p && !force) { saveBar(p); return; }      // déjà affichée: on ne touche pas à ce que tu édites
  // redessinée (un interrupteur, une ligne ajoutée…): même défilement, et le focus revient sur le même contrôle (par sa clé, sinon
  // par sa place). GitHub et la mémoire se remplissent après coup: leurs cadres gardent leur hauteur d'avant le temps de la lecture
  const same = cur && cur.dataset.p === p; const keepY = same ? cur.scrollTop : 0;
  const FOC = 'button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
  const ae = document.activeElement;
  if (same && ae && cur.contains(ae)) wantFocus = { key: focusKey(ae), at: [...cur.querySelectorAll(FOC)].indexOf(ae), bar: !!ae.closest('#set-bar') };
  else if (!same || (ae && ae !== document.body)) wantFocus = null;    // sans focus (redessinée juste avant): on garde la demande
  const hts = ['.mem', '#gh-box'].map((s) => { const x = same && cur.querySelector(s); return x ? x.offsetHeight : 0; });
  draftOf(p);
  const c = draftOf(p); const op = opts(p);
  fill(main, h('div', { class: 'page settings', 'data-p': p },
    h('div', { class: 'page-head' }, h('div', {}, h('h2', { text: 'Réglages du projet' }), h('div', { class: 'sub', text: `${p} · ton équipe d'agents, ses serveurs, ses skills et ses outils` }))),
    S.setErr ? h('div', { class: 'banner' }, h('b', { text: 'À corriger : ' }), h('ul', {}, S.setErr.map((e) => h('li', { text: e })))) : null,
    h('div', { class: 'sgrid' },
      h('section', { class: 'card sc wide wf' }, h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('merge', 'xs')), h('div', {}, h('h3', { text: 'Workflow par défaut' }), h('div', { class: 'hint', text: 'Celui que prend une tâche quand tu la lances.' })), h('span', { class: 'grow' }),
        select([['', '— choisir à chaque fois —'], ...op.pipelines.map((x) => [x, `${x.split('/').pop().replace(/\.ya?ml$/, '')}${x.startsWith('_global/') ? ' (commun)' : ''}`])], c.workflow, (v) => { c.workflow = v; saveBar(p); }, 'Workflow par défaut'),
        h('button', { class: 'sm', onclick: () => S.hooks.goTab('workflows') }, icon('merge', 'xs'), 'Créer ou adapter'))),
      autoCard(p), sessionsCard(p), baseCard(p), linksCard(p),
      teamCard(p, 'dev', { title: 'Équipe DEV', hint: 'Un manager et des devs qui travaillent en parallèle, synchronisés par le workflow.', icon: 'code', cls: 'dev' }),
      teamCard(p, 'test', { title: 'Équipe TEST', hint: 'Les testeurs vérifient chaque branche avant ta relecture.', icon: 'test', cls: 'test' }),
      teamCard(p, 'security', { title: 'Sécurité', hint: 'Relit les changements du point de vue de la sécurité.', icon: 'shield', cls: 'sec' }),
      hostCard(p), recipeCard(p), mcpCard(p), macCard(p),
      h('section', { class: 'card sc wide' }, h('div', { class: 'sc-h' }, h('span', { class: 'sc-ic' }, icon('repo', 'xs')), h('div', {}, h('h3', { text: 'GitHub' }), h('div', { class: 'hint', text: 'Le compte GitHub de chaque serveur : pour cloner, pousser les branches et ouvrir les pull requests.' }))), githubBox()),
      memoryCard(p), dangerCard(p)),
    h('div', { class: 'set-bar', id: 'set-bar' })));
  saveBar(p);
  const pg = $('#main .page.settings'); if (!pg) return;
  const boxes = ['.mem', '#gh-box'].map((s) => pg.querySelector(s));
  boxes.forEach((x, i) => { if (x && hts[i]) x.style.minHeight = `${hts[i]}px`; });
  if (keepY) pg.scrollTop = keepY;
  // late: tout est rempli; sinon seule une clé sûre compte (la place d'un contrôle change tant que la mémoire n'est pas là)
  const put = (late) => {
    const w = wantFocus; if (!w || !pg.isConnected) return;
    const a = document.activeElement;
    if (a && a !== document.body) { if (pg.contains(a) || late) wantFocus = null; return; }   // déjà rendu, ou tu es allé ailleurs
    const k = w.key ? pg.querySelectorAll(w.key) : []; let f = k.length === 1 && !k[0].disabled ? k[0] : null;
    if (!f && w.bar) f = $('#set-status');           // Annuler disparu, Enregistrer grisé: l'état de la barre (déjà dessinée)
    if (!f && late) { const all = pg.querySelectorAll(FOC); f = w.at >= 0 && all[w.at] && !all[w.at].disabled ? all[w.at] : null; }
    if (f) f.focus({ preventScroll: true });
    if (f || late) wantFocus = null;
  };
  put(false);
  memReady.then(() => {
    if (!pg.isConnected) return;    // redessinée entre-temps: la suivante s'en charge
    const y = pg.scrollTop; boxes.forEach((x) => { if (x) x.style.minHeight = ''; });
    if (keepY && y === keepY) pg.scrollTop = keepY;
    put(true);
  });
}
