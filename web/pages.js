// Pages du centre: Activité, Sessions, Machines, Connexions, Brains.
import { S, $, h, fill, api, act, toast, ago, fmtCost, stateChip, confirmDialog, nodeState } from './core.js';
import { fillStory, appendStory } from './story.js';
import { feedOf, logLine, matches } from './blocks.js';
import { openDrawer } from './drawer.js';
import { githubBox } from './github.js';
import { planeBox } from './plane.js';
import { openEditNode, openDeleteNode } from './nodeedit.js';

const MAX_LINES = 500;

// ---------- Activité: tout ce que font les machines, les sessions Claude Code et le hub, en direct ----------
export function renderActivityPage() {
  if ($('#act-feed')) { renderActivityFeed(); return; }
  const f = S.act.filter;
  const seg = (key, opts) => h('div', { class: 'seg', 'data-seg': key }, opts.map(([v, t]) => h('button', { class: f[key] === v ? 'on' : '', 'data-v': v, id: `act-${key}-${v || 'all'}`, text: t, onclick: () => { f[key] = v; for (const b of $(`[data-seg=${key}]`).children) b.classList.toggle('on', b.dataset.v === v); renderActivityFeed(); } })));
  const node = h('select', { id: 'act-node', onchange: (e) => { f.node = e.target.value; renderActivityFeed(); } }, h('option', { value: '', text: 'Toutes les machines' }), S.state.nodes.map((n) => h('option', { value: n.id, text: n.id, selected: f.node === n.id })));
  const q = h('input', { id: 'act-q', placeholder: 'Chercher dans le journal…', value: f.q, oninput: (e) => { f.q = e.target.value; renderActivityFeed(); } });
  const pause = h('button', { id: 'act-pause', text: S.act.paused ? 'Reprendre le flux' : 'Figer le flux', onclick: () => { S.act.paused = !S.act.paused; S.act.frozen = S.act.paused ? new Set(S.act.keys) : null; $('#act-pause').textContent = S.act.paused ? 'Reprendre le flux' : 'Figer le flux'; if (!S.act.paused) renderActivityFeed(); } });
  S.act.mode ||= 'story';
  const mode = h('div', { class: 'seg', 'aria-label': 'Présentation' }, [['story', 'Lisible', 'Ce que font tes agents, en phrases'], ['tech', 'Technique', 'Toutes les lignes, telles quelles (commandes SSH, santé…)']].map(([v, t, tt]) =>
    h('button', { id: `act-mode-${v}`, class: S.act.mode === v ? 'on' : '', text: t, title: tt, onclick: (e) => { S.act.mode = v; for (const b of e.target.parentNode.children) b.classList.toggle('on', b === e.target); renderActivityFeed(); } })));
  fill($('#main'), h('div', { class: 'page' },
    h('div', { class: 'page-head' }, h('h2', { text: 'Activité' }), h('span', { class: 'sub', text: 'Ce que font tes machines et tes agents : quelle machine, quel projet, quelle session.' }), h('span', { class: 'grow' }), mode, pause),
    h('div', { class: 'row' }, seg('source', [['', 'Tout'], ['machine', 'Machines'], ['session', 'Sessions Claude'], ['hub', 'Hub']]), seg('level', [['', 'Tous niveaux'], ['warn', 'Alertes'], ['error', 'Erreurs']]), node, q),
    h('div', { class: 'logpage' }, h('div', { class: 'logfeed', id: 'act-feed' }))));
  follow($('#act-feed'));   // ton défilement compte dès l'affichage (pas seulement à partir du premier événement en direct)
  renderActivityFeed();
}
export function renderActivityFeed() {
  const el = $('#act-feed'); if (!el) return;
  const rows = S.act.items.filter((it) => (!S.act.frozen || S.act.frozen.has(it.key)) && matches(it, S.act.filter)).slice(-MAX_LINES);   // flux figé: on garde ce qui était affiché
  const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 40;
  if (!rows.length) { fill(el, h('div', { class: 'empty', text: S.act.loaded ? 'Rien à afficher avec ces filtres.' : 'Chargement…' })); return; }
  el.classList.toggle('story', S.act.mode !== 'tech');
  if (S.act.mode !== 'tech') fillStory(el, rows, MAX_LINES); else fill(el, rows.map((r) => logLine(r)));
  if (stick) el.scrollTop = el.scrollHeight;
}
/** Suivre la fin comme un terminal: « collé en bas » ne change que quand on fait défiler soi-même; affiché ou
 *  redimensionné, le flux revient en bas s'il y était. Mesurer juste avant d'ajouter ne marche pas quand le panneau
 *  était caché (hauteur 0): il restait en haut, sur les plus vieux événements. */
function follow(el) {
  if (el.__follow) return el.__follow;
  const f = el.__follow = { pinned: el.scrollTop + el.clientHeight >= el.scrollHeight - 40 };
  el.addEventListener('scroll', () => { f.pinned = el.scrollTop + el.clientHeight >= el.scrollHeight - 40; }, { passive: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => { if (f.pinned) el.scrollTop = el.scrollHeight; }).observe(el);
  return f;
}
/** Un nouvel élément arrive en direct: colonne de droite et, si on y est, page Activité (sauf si le flux est figé). */
export function appendLive(it) {
  const live = $('#live-feed');
  if (live) {
    const f = follow(live);
    appendStory(live, it, 150);
    if (f.pinned) live.scrollTop = live.scrollHeight;
  }
  if (S.tab === 'activity' && !S.act.paused) {
    const el = $('#act-feed');
    if (el && matches(it, S.act.filter)) {
      const f = follow(el);
      if (S.act.mode !== 'tech') appendStory(el, it, MAX_LINES);
      else { if (el.querySelector('.empty')) fill(el); el.append(logLine(it)); while (el.children.length > MAX_LINES) el.firstChild.remove(); }
      if (f.pinned) el.scrollTop = el.scrollHeight;
    }
  }
}
export function renderLivePanel() {
  const el = $('#live-feed'); if (!el) return;
  const f = follow(el);
  fillStory(el, S.act.items.slice(-400), 150);
  el.scrollTop = el.scrollHeight; f.pinned = true;
  $('#live-count').textContent = S.connected ? 'en direct' : 'reconnexion…';
}

// ---------- Sessions Claude Code ----------
const ACTIVE = ['running', 'starting', 'waiting_human', 'pending'];
export function renderSessionsPage() {
  const nodes = S.state.nodes; const runs = S.state.runs;
  const live = runs.filter((r) => ACTIVE.includes(r.state));
  if (!$('#sessions-body')) {         // le formulaire n'est construit qu'une fois: le rafraîchissement ne doit pas effacer ce que tu tapes
    const form = h('div', { class: 'card' }, h('h3', { text: 'Nouvelle session (hors workflow)' }),
      h('div', { class: 'row' }, h('select', { id: 'nr-node' }, nodes.map((n) => h('option', { value: n.id, text: n.id }))), h('input', { id: 'nr-repo', value: 'demo', placeholder: 'repo' }), h('input', { id: 'nr-role', value: 'build', placeholder: 'rôle' })),
      h('input', { id: 'nr-tools', placeholder: 'outils autorisés, séparés par des virgules (ex: Edit,Bash(git *))' }),
      h('textarea', { id: 'nr-prompt', rows: 3, placeholder: 'Prompt…' }),
      h('button', { class: 'primary', text: 'Lancer', onclick: () => act(async () => { const r = await api('/api/runs', 'POST', { nodeId: $('#nr-node').value, repo: $('#nr-repo').value, role: $('#nr-role').value, prompt: $('#nr-prompt').value, tools: $('#nr-tools').value.split(',').map((x) => x.trim()).filter(Boolean) }); openDrawer({ type: 'run', id: r.id }); }, 'Session lancée.') }));
    fill($('#main'), h('div', { class: 'page' },
      h('div', { class: 'page-head' }, h('h2', { text: 'Sessions' }), h('span', { class: 'sub', text: 'Les sessions Claude Code qui tournent sur tes machines, en direct. Clique pour suivre, répondre ou interrompre.' })),
      h('div', { id: 'sessions-body' }), form));
  }
  const cards = live.map((r) => h('div', { class: 'card sess', 'data-run': r.id, onclick: () => openDrawer({ type: 'run', id: r.id }) },
    h('div', { class: 'row' }, h('b', { text: r.stepId || r.role || r.id }), stateChip(r.state), h('span', { class: 'grow' }), h('span', { class: 'hint', text: `${r.nodeId || 'sans machine'}, il y a ${ago(r.createdAt)}` })),
    h('div', { class: 'hint mono', text: `${r.repo}@${r.branch}` }), h('div', { class: 'term' })));
  const rows = runs.map((r) => h('tr', { class: 'click', 'data-run': r.id, onclick: () => openDrawer({ type: 'run', id: r.id }) },
    h('td', { class: 'mono', text: r.id }), h('td', {}, stateChip(r.state)), h('td', { text: r.nodeId || '-' }), h('td', { text: `${r.repo}@${r.branch}` }), h('td', { text: r.stepId || '' }), h('td', { text: ago(r.createdAt) }), h('td', { text: fmtCost(r.cost) })));
  fill($('#sessions-body'), live.length ? h('div', { class: 'sessions', id: 'sessions-live' }, cards) : h('div', { class: 'card empty', id: 'sessions-empty', text: 'Aucune session en cours.' }),
    h('h3', { text: 'Récentes' }), h('table', {}, h('tr', {}, ['Session', 'État', 'Machine', 'Branche', 'Étape', 'Il y a', 'Coût'].map((t) => h('th', { text: t }))), rows));
  updateTerms();
}
const TERM_PREFIX = { tool: '› ', denied: 'refusé: ' };
export function updateTerms() {
  for (const c of document.querySelectorAll('.sess[data-run]')) {
    const f = feedOf(c.dataset.run); const t = c.querySelector('.term'); if (!t) continue;
    const last = f.items.filter((i) => i.kind !== 'tool_result').slice(-5);
    fill(t, last.length ? last.map((i) => h('div', { class: `it ${i.kind}`, text: (TERM_PREFIX[i.kind] || '') + i.text })) : h('div', { class: 'muted', text: 'en attente de la première sortie…' }));
  }
}

// ---------- Machines ----------
// où en sont les scripts du hub sur la machine (src/selfupdate.ts): il les met à jour seul, avec sa clé
const SCRIPTS = { ok: ['ok', 'à jour'], updating: ['', 'mise à jour en cours…'], late: ['wait', 'pas encore à jour'], failed: ['ko', 'pas mis à jour'], old: ['wait', 'anciens'], locked: ['', 'mise à jour interdite sur la machine'] };
const SCRIPTS_HELP = { late: 'Le hub s\'en occupe tout seul, avec sa clé SSH.', old: 'Une dernière fois avec un accès administrateur. Ensuite, le hub les mettra à jour tout seul, avec sa clé SSH.', locked: 'Le fichier ~/hub/no-update y est présent : il faut un accès administrateur.' };
function scriptsInfo(n) {
  const v = n.scripts || {}; const [cls, text] = SCRIPTS[v.state] || ['', 'pas encore vérifiés']; const help = v.state === 'failed' ? v.error : SCRIPTS_HELP[v.state];
  return h('dd', { 'data-scripts': v.state || 'unknown' }, h('span', { class: `chip ${cls}`, text }), help ? h('span', { class: 'muted', text: ` ${help}` }) : null);
}
async function updateScripts(n) {
  // scripts trop anciens, ou mise à jour interdite: l'assistant d'installation, à l'étape des scripts
  if (['old', 'locked'].includes(n.scripts.state)) { if (await act(() => api(`/api/setup/${n.id}/reset`, 'POST', { from: 'scripts' }), null)) { delete S.setup[n.id]; openDrawer({ type: 'setup', node: n.id }); } return; }
  await act(() => api(`/api/nodes/${n.id}/scripts`, 'POST', {}), `Scripts de ${n.id} à jour.`);
}
// PHP et Composer, pour les projets PHP ou Laravel de la machine (src/machinephp.ts): le hub les installe seul, avec sa clé
const PHP_STATE = { installing: ['', 'installation en cours…'], wanted: ['wait', 'bientôt installés'], failed: ['ko', 'pas installés'] };
export const phpTools = (n) => { const v = n.php || {}; return !v.state || v.state === 'none' ? [] : v.php ? [h('span', { text: `php ${v.php}` }), h('span', { text: v.composer ? `composer ${v.composer}` : 'composer absent' })] : [h('span', { class: 'warn', title: 'Un projet PHP est cloné ici. Le hub installe PHP et Composer tout seul (page Serveurs).', text: 'php absent' })]; };
function phpInfo(n) {
  const v = n.php || {}; if (!v.state || v.state === 'none') return null; const x = PHP_STATE[v.state];
  const help = v.state === 'failed' ? `${v.error ? `Raison : ${v.error.replace(/[.\s]+$/, '')}. ` : ''}Le hub réessaie dans l'heure.` : v.state === 'wanted' ? 'Le hub s\'en occupe tout seul, sans mot de passe.' : '';
  return [h('dt', { text: 'PHP et Composer' }), h('dd', { 'data-php': v.state }, h('span', { class: `chip ${x ? x[0] : 'ok'}`, text: x ? x[1] : v.php ? `PHP ${v.php}${v.composer ? `, Composer ${v.composer}` : ''}` : 'absents' }), help ? h('span', { class: 'muted', text: ` ${help}` }) : null)];
}
export function renderNodesPage() {
  const setupOf = (id) => (S.setupInfo && S.setupInfo.nodes.find((x) => x.id === id) || {}).snapshot;
  const cards = S.state.nodes.map((n) => {
    let hl = {}; try { hl = JSON.parse(n.last_health || '{}'); } catch { /* santé illisible */ }
    const sn = setupOf(n.id); const has = sn && sn.steps.some((s) => s.updated_at);
    const todo = has && !sn.done ? sn.steps.find((s) => s.state !== 'ok' && s.state !== 'skipped') : null;
    return h('div', { class: 'card', 'data-node': n.id },
      h('h3', {}, h('span', { class: `dot ${nodeState(n)}` }), n.id, h('span', { class: `state ${n.state === 'ok' ? 'done' : n.state === 'down' ? 'failed' : n.state === 'degraded' ? 'waiting' : 'cancelled'}`, text: !n.state || n.state === 'unknown' ? 'à vérifier' : n.state }), n.paused ? h('span', { class: 'chip wait', text: 'en pause' }) : null, todo ? h('span', { class: 'chip wait', text: `installation: ${todo.title}` }) : null),
      h('dl', { class: 'kv' }, h('dt', { text: 'Capacités' }), h('dd', {}, (n.caps || []).map((c) => h('span', { class: 'chip', text: c }))),
        h('dt', { text: 'Sessions' }), h('dd', { text: `${n.running} / ${n.max_parallel}` }), h('dt', { text: 'Machine' }), h('dd', { text: n.host ? `${n.user || '?'}@${n.host}` : 'locale (démo / tests)' }),
        h('dt', { text: 'claude' }), h('dd', { text: `${String(n.claude_version || '?').slice(0, 60)}, login ${n.claude_login && n.claude_login !== 'unknown' ? n.claude_login : 'inconnu'}` }),
        h('dt', { text: 'Santé' }), h('dd', { text: hl.disk_free_gb !== undefined ? `${hl.disk_free_gb} Go libres, charge ${hl.load}, git ${hl.git}, Brains ${hl.brains_commit}` : 'pas encore mesurée' }),
        h('dt', { text: 'Scripts du hub' }), scriptsInfo(n),
        phpInfo(n),
        h('dt', { text: 'Dépôts' }), h('dd', {}, Object.entries(hl.repos || {}).map(([k, v]) => h('span', { class: `chip ${v === 'ok' ? 'ok' : 'ko'}`, text: k })))),
      h('div', { class: 'row' },
        todo || (has && !sn.done) ? h('button', { class: 'primary', 'data-act': 'setup', text: 'Terminer l\'installation', onclick: () => openDrawer({ type: 'setup', node: n.id }) }) : null,
        ['late', 'failed', 'old', 'locked'].includes(n.scripts?.state) && !todo ? h('button', { class: 'primary', 'data-act': 'scripts', text: 'Mettre à jour les scripts', onclick: () => updateScripts(n) }) : null,
        h('button', { text: 'Vérifier', onclick: () => act(() => api(`/api/nodes/${n.id}/health`, 'POST', {}), 'Santé mise à jour.') }),
        h('button', { text: 'Vérifier le login (usage)', title: 'Lance un claude -p minimal: consomme un peu d\'usage', onclick: () => act(() => api(`/api/nodes/${n.id}/health`, 'POST', { deep: true }), 'Test du login terminé.') }),
        h('button', { text: 'Synchroniser Brains', title: 'Reprend les Brains de GitHub, dans le hub puis sur cette machine (le hub le fait aussi tout seul)', onclick: () => act(async () => { const r = await api(`/api/nodes/${n.id}/sync`, 'POST', {}); if (r.hub) throw new Error(`machine synchronisée, mais pas le hub : ${r.hub}`); }, 'Synchronisé.') }),
        h('button', { text: n.paused ? 'Reprendre' : 'Pause', onclick: () => act(() => api(`/api/nodes/${n.id}/pause`, 'POST', { paused: !n.paused })) }),
        h('button', { 'data-act': 'containers', text: 'Conteneurs', title: 'Les conteneurs Docker de la machine : démarrer, arrêter, supprimer, redémarrage automatique, journal', onclick: () => openDrawer({ type: 'containers', node: n.id }) }),
        h('button', { 'data-act': 'audit', text: 'Journal', title: 'Ce que la machine a enregistré de chaque commande reçue', onclick: () => openDrawer({ type: 'audit', node: n.id }) }),
        h('button', { text: 'Cloner un dépôt', onclick: () => openDrawer({ type: 'clone', node: n.id }) }),
        h('span', { class: 'grow' }),
        h('button', { class: 'ghost', 'data-act': 'edit-node', text: 'Modifier', title: 'Adresse, port, utilisateurs, capacités, sessions en parallèle', onclick: () => openEditNode(n) }),
        h('button', { class: 'ghost danger', 'data-act': 'delete-node', text: 'Retirer…', title: 'Retirer la machine du hub', onclick: () => openDeleteNode(n) })));
  });
  fill($('#main'), h('div', { class: 'page' },
    h('div', { class: 'page-head' }, h('h2', { text: 'Machines' }), h('span', { class: 'grow' }), h('button', { class: 'primary', id: 'add-node', text: 'Ajouter une machine', onclick: () => openDrawer({ type: 'setup' }) })),
    h('div', { class: 'hint', text: 'Le hub ne stocke aucun compte Claude : chaque machine garde son propre login `claude` et ses accès Git. Il ne garde qu\'une clé SSH restreinte par machine, qui ne sait lancer que des commandes fixes et mettre à jour ses propres scripts : aucun mot de passe à redonner.' }),
    h('div', { class: 'cards' }, cards.length ? cards : h('div', { class: 'empty', text: 'Aucune machine pour l\'instant. Ajoute la première.' }))));
}

// ---------- Connexions MCP: configuré une fois ici, appliqué sur toutes les machines ----------
const MCP_TEMPLATE = `# Config MCP — faite une fois ici, appliquée automatiquement sur toutes les machines par le hub.
# Aucun secret: seulement des références \${NOM}, résolues avec ~/hub/mcp.env sur chaque machine.
version: 1
servers:
  brains:
    preset: brains
    default: true
`;
export function renderMcpPage() {
  const m = S.mcp; if (!m) { fill($('#main'), h('div', { class: 'page' }, h('div', { class: 'empty', text: 'Chargement…' }))); return; }
  const yaml = h('textarea', { id: 'mcp-yaml', class: 'code', spellcheck: 'false' }); yaml.value = S.drafts['mcp-yaml'] ?? (m.exists ? m.yaml : MCP_TEMPLATE); yaml.addEventListener('input', () => { S.drafts['mcp-yaml'] = yaml.value; });
  const msgs = h('div', { id: 'mcp-msgs' });
  const show = (r, okText) => fill(msgs, (r.errors || []).map((e) => h('div', { class: 'banner', text: e })), (r.warnings || []).map((e) => h('div', { class: 'hint', text: `Attention: ${e}` })), !(r.errors || []).length && okText ? h('div', { class: 'banner ok', text: okText }) : null);
  const validate = async () => { try { const r = await api('/api/mcp/validate', 'POST', { yaml: yaml.value }); show(r, `Valide: ${r.servers.length} serveur(s) (${r.servers.join(', ')}).`); } catch (e) { show(e.body || { errors: [e.message] }); } };
  const save = async () => {
    const ok = await confirmDialog({ title: 'Enregistrer et appliquer sur toutes les machines ?', text: `Le fichier infra/mcp.yml de Brains est remplacé, puis chaque machine reçoit cette config. Chaque machine garde le dernier mot (sa liste mcp.allow) et ses secrets (mcp.env): rien de secret ne transite.`, ok: 'Enregistrer et appliquer' });
    if (!ok) return;
    try { const r = await api('/api/mcp', 'PUT', { yaml: yaml.value }); delete S.drafts['mcp-yaml']; show(r, 'Enregistré. Application sur les machines en cours…'); await S.hooks.refresh(); toast('Config MCP enregistrée.'); } catch (e) { show(e.body || { errors: [e.message] }); }
  };
  const nodes = mcpNodeCards(m);
  fill($('#main'), h('div', { class: 'page' },
    h('div', { class: 'page-head' }, h('h2', { text: 'Connexions' }), h('span', { class: 'sub', text: 'Ton compte GitHub, tes tâches Plane et les serveurs MCP des agents.' }), h('span', { class: 'grow' }),
      h('button', { id: 'mcp-apply-all', text: 'Appliquer partout', onclick: async () => { if (await confirmDialog({ title: 'Appliquer sur toutes les machines ?', text: 'Chaque machine reçoit la config enregistrée (celle de Brains, pas le texte en cours de saisie).', ok: 'Appliquer' })) act(() => api('/api/mcp/apply', 'POST', {}), 'Config envoyée à toutes les machines.').then(loadMcp); } })),
    githubBox(),
    planeBox(),
    h('div', { class: 'note' }, h('b', { text: 'Tu configures ici, une seule fois. ' }), 'Le hub envoie la même config à toutes les machines, dès qu\'elle change, à chaque nouvelle machine et si l\'une d\'elles dérive. Chaque machine garde le dernier mot: elle n\'accepte que ce que son fichier mcp.allow autorise, et les secrets restent dans son mcp.env (le YAML ne contient que des références ${NOM}).'),
    !m.valid && m.exists ? h('div', { class: 'banner', text: `La config enregistrée est invalide: ${(m.errors || [])[0] || ''}` }) : null,
    h('h3', { class: 'sec-t', text: 'Serveurs MCP' }),
    h('div', { class: 'cards', id: 'mcp-nodes' }, nodes),
    h('div', { class: 'field' }, h('label', { text: 'infra/mcp.yml (Brains)' }), yaml),
    msgs, h('div', { class: 'row' }, h('button', { id: 'mcp-validate', text: 'Valider', onclick: validate }), h('button', { class: 'primary', id: 'mcp-save', text: 'Enregistrer et appliquer', onclick: save }),
      m.exists ? h('button', { class: 'ghost', text: 'Revenir à la version enregistrée', onclick: () => { delete S.drafts['mcp-yaml']; renderMcpPage(); } }) : null)));
}
function mcpNodeCards(m) {
  return m.nodes.map((n) => h('div', { class: 'card', 'data-mcp-node': n.id },
    h('h3', {}, h('span', { class: `dot ${n.state === 'synced' ? 'ok' : n.state === 'error' ? 'bad' : n.state === 'drift' ? 'wait' : ''}` }), n.id, stateChip(n.state)),
    n.expected.length ? h('div', {}, n.expected.map((s) => { const st = n.servers[s]; return h('span', { class: `chip ${st === 'ok' ? 'ok' : st ? 'wait' : ''}`, title: st && st !== 'ok' ? st : '', text: st && st !== 'ok' ? `${s}: ${st.split(':')[0]}` : s }); })) : h('div', { class: 'hint', text: 'Aucun serveur attendu.' }),
    n.env_missing.length ? h('div', { class: 'hint', text: `À renseigner dans ~/hub/mcp.env sur la machine: ${n.env_missing.join(', ')}` }) : null,
    n.error ? h('div', { class: 'hint', text: n.error }) : null,
    h('div', { class: 'hint', text: n.applied_at ? `Appliqué il y a ${ago(n.applied_at)}` : 'Jamais appliqué' }),
    h('button', { text: 'Appliquer', onclick: () => act(() => api('/api/mcp/apply', 'POST', { node: n.id }), `Appliqué sur ${n.id}.`).then(loadMcp) })));
}
export function updateMcp() { if ($('#mcp-yaml')) fill($('#mcp-nodes'), mcpNodeCards(S.mcp)); else renderMcpPage(); }
export async function loadMcp() { S.mcp = await api('/api/mcp'); if (S.tab === 'mcp') updateMcp(); }

// ---------- Brains ----------
// (la page Brains est dans brains.js)
