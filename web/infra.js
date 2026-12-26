// Page « Infrastructure »: les machines (système, type, ressources, projets), les espaces de travail isolés créés pour
// chaque session (worktree Git: projet, branche, dernière commande, chemin) et les sessions qui y tournent.
import { S, $, h, fill, api, act, ago, tint, confirmDialog, toast } from './core.js';
import { icon, isStub } from './flow.js';
import { authOf, authLabel, loginButton } from './claude.js';
import { phpTools } from './pages.js';
import { bot, botStateOf, humanCommand } from './bot.js';
import { openWorkspaceInCode } from './vsweb.js';
import { dockerSection, loadDocker, dockerSig } from './docker.js';

const ROLE_ICON = { build: 'code', qa: 'test', test: 'test', architect: 'design', review: 'eye', docs: 'doc' };
const ACTIVE = ['pending', 'starting', 'running', 'waiting_human'];
export const healthOf = (n) => { try { return typeof n.last_health === 'string' ? JSON.parse(n.last_health) : n.last_health || {}; } catch { return {}; } };
const VIRT = { conteneur: ['box', 'Conteneur Docker'], systeme: ['server', 'Machine Linux isolée (lxc)'], vm: ['server', 'Machine virtuelle'], machine: ['laptop', 'Machine physique'] };
export function machineLine(n) {
  const hl = healthOf(n); const v = VIRT[hl.virt] || null;
  return [hl.os, hl.arch, v && `${v[1]}${hl.host ? ` · ${hl.host}` : ''}`].filter(Boolean).join(' · ');
}
/** Version courte pour la colonne de gauche: « Conteneur Docker · Ubuntu 24.04 ». */
export function machineShort(n) {
  const hl = healthOf(n); const SHORT = { conteneur: 'Conteneur Docker', systeme: 'Machine lxc', vm: 'VM', machine: 'Physique' };
  const os = String(hl.os || '').replace(/ LTS$/, '').replace(/^(\S+ \d+\.\d+)\.\d+/, '$1');
  return [SHORT[hl.virt], os].filter(Boolean).join(' · ');
}
export const machineIcon = (n) => (VIRT[healthOf(n).virt] || ['server'])[0];

// ---------- VS Code (Remote-SSH) ----------
export async function loadVscode(force = false) {
  if (!force && S.vscode && Date.now() - S.vscodeAt < 30000) return S.vscode;
  try { S.vscode = await api('/api/vscode'); S.vscodeAt = Date.now(); } catch { S.vscode = S.vscode || null; }
  return S.vscode;
}
/** Lien qui ouvre l'espace de travail (worktree) wt de la machine node dans VS Code, ou null si l'accès n'est pas prêt. */
export function vscodeHref(node, wt) {
  const v = S.vscode && S.vscode.nodes && S.vscode.nodes[node];
  if (!v || !v.enabled || !v.home || !S.vscode.included || !/^[A-Za-z0-9_-]+$/.test(wt || '')) return null;
  return `vscode://vscode-remote/ssh-remote+${v.host}${v.home}/work/.wt/${wt}`;
}
function vscodeRow(n) {
  const v = S.vscode && S.vscode.nodes && S.vscode.nodes[n.id];
  if (!v || v.local) return null;
  if (!v.enabled) return kv('VS Code', h('button', { class: 'ghost sm-btn', id: `vsc-on-${n.id}`, title: 'Installe une clé SSH à toi (shell normal, sans transfert d\'agent ni X11) sur le compte des agents, pour ouvrir leurs espaces de travail dans VS Code', onclick: () => enableVscode(n.id) }, icon('code', 'xs'), 'Activer l\'accès VS Code'));
  if (!S.vscode.included) return kv('VS Code', h('span', {}, h('span', { class: 'warn', text: 'clé installée · ' }), h('button', { class: 'ghost sm-btn', id: 'vsc-include', title: `Ajoute « Include ${S.vscode.config} » en tête de ~/.ssh/config (copie de sauvegarde : ~/.ssh/config.avant-syshub)`, onclick: includeVscode }, 'Ajouter les machines à ~/.ssh/config')));
  return kv('VS Code', h('span', {}, h('span', { class: 'ok', text: 'prêt' }), h('span', { class: 'muted', text: ` · hôte ${v.host} dans Remote-SSH · ouvre un espace de travail plus bas · terminal : hub-console` })));
}
async function enableVscode(id) {
  toast(`Installation de l'accès VS Code sur ${id}…`);
  try { S.vscode = await api(`/api/vscode/${id}`, 'POST', {}); S.vscodeAt = Date.now(); toast(`Accès VS Code prêt sur ${id} (connexion testée).`); } catch (e) { toast(`Erreur : ${e.message}`); }
  renderInfraPage(true);
}
async function includeVscode() {
  const ok = await confirmDialog({ title: 'Ajouter les machines à ~/.ssh/config ?', text: `VS Code (Remote-SSH) lit ~/.ssh/config. Le hub ajoute en tête une ligne « Include » vers ${S.vscode.config}, qui décrit les hôtes syshub-<machine>. Une copie de ton fichier actuel est gardée dans ~/.ssh/config.avant-syshub ; retire les deux lignes ajoutées pour annuler.`, ok: 'Ajouter' });
  if (!ok) return;
  try { S.vscode = await api('/api/vscode/include', 'POST', {}); S.vscodeAt = Date.now(); toast('Machines ajoutées : elles apparaissent dans Remote-SSH de VS Code.'); } catch (e) { toast(`Erreur : ${e.message}`); }
  renderInfraPage(true);
}

async function loadWorkspaces(force) {
  if (!force && S.wsAt && Date.now() - S.wsAt < 2500) return;
  S.wsAt = Date.now();
  try { S.ws = await api('/api/workspaces'); } catch { S.ws = S.ws || []; }
}

export async function renderInfraPage(force = false) {
  await Promise.all([loadWorkspaces(force), loadVscode(force), loadDocker(force)]);
  if (S.tab !== 'infra') return;
  S.infraFilter ||= 'live';
  const nodes = S.state.nodes; const runs = S.state.runs; const ws = S.ws || [];
  const filters = [['live', 'Actifs et prêts'], ['all', 'Tous (y compris supprimés)']];
  const shown = ws.filter((w) => S.infraFilter === 'all' || (w.state !== 'supprimé' && w.state !== 'jamais créé'));
  // les agents au travail ou qui attendent d'abord, puis les plus récents
  const rank = { wait: 0, work: 1, fail: 2, idle: 3, off: 4 };
  const list = shown.filter((w) => !S.wsBot || botStateOf(w) === S.wsBot).sort((a, b) => rank[botStateOf(a)] - rank[botStateOf(b)] || b.usedAt - a.usedAt);
  const machines = nodes.map((n) => {
    const hl = healthOf(n); const act1 = runs.filter((r) => r.nodeId === n.id && ACTIVE.includes(r.state));
    const repos = Object.entries(hl.repos || {});
    const stub = isStub(n.id); const dvm = (n.caps || []).length > 0 && n.caps.every((c) => c === 'docker');   // VM Docker: pas d'agent
    return h('div', { class: 'mcard', 'data-node': n.id },
      h('div', { class: 'mc-h' }, h('span', { class: `mc-ic ${n.state === 'ok' ? 'ok' : 'bad'}` }, icon(machineIcon(n))),
        h('div', {}, tint(h('b', { class: 'nm', text: n.id }), n.id), h('div', { class: 'muted sm', text: machineLine(n) || 'système inconnu (contrôle de santé à refaire)' })),
        h('span', { class: `pill ${n.state === 'ok' ? 'ok' : 'bad'}`, text: n.paused ? 'en pause' : n.state === 'ok' ? 'joignable' : n.state })),
      h('div', { class: 'mc-kv' },
        dvm ? kv('Rôle', h('span', { text: 'VM Docker partagée : les conteneurs des agents, pas de session Claude ici' })) : null,
        dvm ? null : kv('Claude Code', stub ? h('span', { class: 'warn', text: 'faux Claude (démo)' }) : (n.claude_version || '?').replace(' (Claude Code)', '')),
        dvm ? null : kv('Compte Claude', stub ? h('span', { class: 'muted', text: 'sans objet (faux Claude)' }) : authOf(n).loggedIn === true ? h('span', { class: 'ok', text: authLabel(n) }) : authOf(n).loggedIn === false ? h('span', { class: 'acct' }, h('span', { class: 'bad', text: 'non connecté' }), loginButton(n.id, 'Connecter')) : n.claude_login === 'ok' ? 'connecté' : n.claude_login === 'ko' ? h('span', { class: 'bad', text: 'non connecté' }) : 'non vérifié'),
        kv('Ressources', [hl.cpus ? `${hl.cpus} processeurs` : '', hl.mem_gb ? `${hl.mem_gb} Go de mémoire` : '', hl.disk_free_gb !== undefined ? `${hl.disk_free_gb} Go libres` : ''].filter(Boolean).join(' · ') || '?'),
        kv('Outils', [hl.git && hl.git !== 'absent' ? `git ${hl.git}` : 'git absent', hl.node && hl.node !== 'absent' ? `node ${hl.node}` : 'node absent'].map((t) => h('span', { text: t })).concat(hl.npm && hl.npm !== 'absent' ? h('span', { text: `npm ${hl.npm}` }) : h('span', { class: 'warn', title: 'L\'application de test démarre quand même (script du package.json), mais les dépendances ne peuvent pas être installées.', text: 'npm absent' })).concat(phpTools(n))),
        // identité des commits des agents (scripts récents seulement): absente, ils signent « sys-hub »
        dvm || hl.git_ident === undefined ? null : kv('Identité Git', hl.git_ident ? h('span', { text: hl.git_ident }) : h('span', { class: 'warn', title: 'Connecte le compte GitHub de cette machine (Connexions) : son nom et son adresse « noreply » deviennent l\'identité des commits. Sinon les commits sont signés « sys-hub ».', text: 'absente : commits signés « sys-hub »' })),
        dvm ? null : kv('Projets', repos.length ? repos.map(([k, v]) => h('span', { class: `repo ${v}` }, icon('repo', 'xs'), k)) : h('span', { class: 'muted', text: 'aucun' })),
        kv('Espaces', `${hl.workspaces ?? '?'} sur le disque · ${act1.length} session${act1.length > 1 ? 's' : ''} en cours`),
        vscodeRow(n)),
      act1.length ? h('div', { class: 'mc-run' }, act1.map((r) => h('button', { class: 'ghost', onclick: () => S.hooks.openDrawer({ type: 'run', id: r.id }) }, icon(ROLE_ICON[r.role] || 'agent', 'xs'), `${r.stepId || r.role || r.id} · ${r.repo || ''}`, h('span', { class: `dot ${r.state === 'waiting_human' ? 'attn' : 'run'}` })))) : null);
  });
  const cards = list.length ? list.map(wsCard) : [h('div', { class: 'card empty', text: S.wsBot ? 'Aucun espace dans cet état.' : 'Aucun espace de travail : il en sera créé un pour chaque session lancée.' })];
  const old = $('#main .page.infra'); const keep = old ? old.scrollTop : 0;
  const sig = JSON.stringify([ws, nodes.map((n) => [n.id, n.state, n.paused, n.last_health]), runs.filter((r) => ACTIVE.includes(r.state)).map((r) => r.id + r.state), S.vscode, S.infraFilter, S.wsBot, dockerSig(), Math.floor(Date.now() / 60000)]);
  if (old && old.dataset.sig === sig) return;
  fill($('#main'), h('div', { class: 'page infra' },
    h('div', { class: 'page-head' }, h('h2', { text: 'Infrastructure' }), h('span', { class: 'sub', text: 'Tes machines, les espaces de travail créés pour chaque session, et ce qui y tourne.' })),
    h('h3', { class: 'sec', text: `Machines · ${nodes.length}` }),
    h('div', { class: 'mgrid' }, machines),
    ...dockerSection(),
    h('div', { class: 'sec-row' }, h('h3', { class: 'sec', text: `Espaces de travail · ${list.length}` }), h('span', { class: 'grow' }),
      h('div', { class: 'seg' }, filters.map(([v, t]) => h('button', { id: `ws-f-${v}`, class: S.infraFilter === v ? 'on' : '', text: t, onclick: () => { S.infraFilter = v; renderInfraPage(); } })))),
    h('p', { class: 'hint ws-intro', text: 'Un espace de travail est une copie isolée du projet (worktree Git, sur sa propre branche) créée sur une machine pour une session. Chaque étape d\'un workflow a le sien, et les reprises d\'une session (réponse, boucle, discussion) restent dans le même. Il reste sur la machine jusqu\'à ce que tu le nettoies.' }),
    ws.length ? wsSummary(shown) : null,
    h('div', { class: 'wsgrid' }, cards)));
  const pg = $('#main .page.infra'); if (pg) { pg.dataset.sig = sig; if (keep) pg.scrollTop = keep; }
}
function kv(k, v) { return h('div', { class: 'kvr' }, h('span', { class: 'k', text: k }), h('span', { class: 'v' }, v)); }

// ---------- espaces de travail: une carte par espace, avec son agent (robot), ses passages et sa dernière action ----------
const PURPOSE = { build: 'écrit le code', fix: 'corrige le code', qa: 'teste le projet', test: 'teste le projet', analyse: 'analyse la demande', architect: 'conçoit la solution', security: 'audit de sécurité', review: 'relit le travail', reviewer: 'relit le travail', docs: 'rédige la documentation' };
const BOT_LABEL = { work: ['run', 'travaille'], wait: ['attn', 'attend ta réponse'], idle: ['ok', 'prêt'], fail: ['bad', 'en échec'], off: ['off', 'supprimé'] };
const PASS_FR = { done: 'terminé', failed: 'échec', lost: 'perdu', cancelled: 'annulé', running: 'en cours', starting: 'démarre', pending: 'en file', waiting_human: 'attend ta réponse' };
const passCls = (s) => (s === 'done' ? 'ok' : ['failed', 'lost'].includes(s) ? 'bad' : s === 'waiting_human' ? 'attn' : ACTIVE.includes(s) ? 'run' : 'off');
const clockOf = (ts) => new Date(ts).toLocaleString('fr-CH', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function wsCard(w) {
  const bs = botStateOf(w); const gone = bs === 'off'; const [lc, lt] = w.state === 'jamais créé' ? ['off', 'jamais créé'] : BOT_LABEL[bs];
  const role = w.purpose === 'preview' ? 'preview' : w.step === 'scan' ? 'scan' : (w.role || '');
  const title = w.purpose === 'preview' ? 'Application de test' : w.purpose === 'proposal' ? 'Proposition de workflow' : (w.step || w.role || 'session');
  const sub = w.purpose === 'preview' ? 'sert le projet pour la relecture' : w.kind === 'script' ? 'script du hub' : PURPOSE[w.role] || (w.role ? `agent « ${w.role} »` : 'session');
  const passes = w.passes || [];
  const action = w.purpose === 'preview' ? 'a servi l\'application de test' : w.lastCommand ? humanCommand(w.lastCommand) : w.kind === 'agent' ? (bs === 'work' ? 'réfléchit…' : 'aucune commande lancée') : '';
  const vsOk = !gone && w.node && w.kind === 'agent' && w.purpose !== 'preview';
  return h('article', { class: `wsc b-${bs}${gone ? ' gone' : ''}`, 'data-ws': w.id },
    h('header', { class: 'wsc-h' }, bot(bs, role),
      h('div', { class: 'wsc-t' },
        h('div', { class: 'wsc-n' }, h('b', { text: title }), w.node && isStub(w.node) && w.kind === 'agent' && w.purpose !== 'preview' ? h('span', { class: 'tag warn', text: 'démo' }) : null),
        h('div', { class: 'muted sm', text: sub })),
      h('span', { class: `wsc-st ${lc}` }, h('span', { class: 'dot' }), lt)),
    h('div', { class: 'wsc-where' },
      w.node ? tint(h('span', { class: 'nd', text: w.node }), w.node) : null,
      h('span', { class: 'wsc-chip', title: 'projet' }, icon('repo', 'xs'), w.repo || '?'),
      w.branch ? h('span', { class: 'wsc-chip mono', title: 'branche Git de cet espace' }, w.branch) : null,
      w.pipeline ? h('span', { class: 'wsc-chip', title: 'workflow' }, icon('play', 'xs'), w.pipeline) : null),
    action ? h('div', { class: 'wsc-act', title: w.lastCommand || '' },
      h('span', { class: 'k', text: 'Dernière action' }), h('span', { class: 'v', text: action }),
      w.lastCommand ? h('code', { class: 'wsc-raw', text: w.lastCommand.split('\n')[0].slice(0, 120) }) : null) : null,
    h('div', { class: 'wsc-tl' },
      h('span', { class: 'k', text: `${passes.length || w.sessions} passage${(passes.length || w.sessions) > 1 ? 's' : ''}` }),
      h('span', { class: 'wsc-pass' }, passes.map((p, i) => h('span', { class: `pp ${passCls(p.state)}`, title: `${i === 0 ? 'Premier passage' : `Reprise ${i}`} · ${PASS_FR[p.state] || p.state} · ${clockOf(p.at)}${p.end ? ` → ${clockOf(p.end)}` : ''}` }))),
      h('span', { class: 'grow' }),
      h('span', { class: 'muted sm', text: [w.kind === 'agent' && w.purpose !== 'preview' ? `${w.commands} commande${w.commands > 1 ? 's' : ''}` : '', `il y a ${ago(w.usedAt)}`, w.cost ? `${w.cost.toFixed(2)} $` : ''].filter(Boolean).join(' · ') })),
    h('footer', { class: 'wsc-f' },
      h('span', { class: 'mono muted wsc-path', title: `${w.path} · créé il y a ${ago(w.createdAt)}`, text: w.path }), h('span', { class: 'grow' }),
      vsOk ? h('button', { class: 'ghost sm-btn', 'data-ws-talk': w.id, title: 'Ouvre cet espace dans VS Code (onglet VS Code) et relie le chat Claude à cet agent', onclick: () => openWorkspaceInCode(w.node, w.id) }, icon('code', 'xs'), 'Lui parler') : null,
      h('button', { class: 'ghost sm-btn', title: 'Ouvrir la console de la session', onclick: () => S.hooks.openDrawer({ type: 'run', id: w.id }) }, icon('term', 'xs'), 'Console'),
      vscodeHref(w.node, w.id) && !gone ? h('a', { class: 'ghost icon-btn vsc-ws', href: vscodeHref(w.node, w.id), title: 'Ouvrir dans VS Code sur ton Mac (Remote-SSH)', 'aria-label': 'Ouvrir dans VS Code sur ton Mac' }, icon('laptop', 'xs')) : null,
      w.state === 'prêt' ? h('button', { class: 'ghost icon-btn danger', title: 'Nettoyer : supprime la copie du projet sur la machine (la branche reste)', 'aria-label': 'Nettoyer', onclick: () => cleanup(w) }, icon('box', 'xs')) : null));
}
/** En tête de la liste: combien d'espaces par allure (un clic filtre). */
function wsSummary(ws) {
  const by = {}; for (const w of ws) { const b = botStateOf(w); by[b] = (by[b] || 0) + 1; }
  const items = [['work', 'au travail'], ['wait', 'attendent ta réponse'], ['idle', 'prêts'], ['fail', 'en échec'], ['off', 'supprimés']].filter(([k]) => by[k]);
  return h('div', { class: 'wsc-sum' }, items.map(([k, t]) => h('button', { class: `wsc-sumi${S.wsBot === k ? ' on' : ''}`, 'data-sum': k, onclick: () => { S.wsBot = S.wsBot === k ? '' : k; if (k === 'off' && S.wsBot) S.infraFilter = 'all'; renderInfraPage(); } },
    bot(k, '', 'sm'), h('b', { text: String(by[k]) }), h('span', { text: t }))));
}
async function cleanup(w) {
  if (!(await confirmDialog({ title: 'Nettoyer cet espace ?', text: `La copie du projet ${w.repo || ''} sur ${w.node} est supprimée (${w.path}). La branche ${w.branch || ''} reste dans le dépôt.`, ok: 'Nettoyer', danger: true }))) return;
  await act(() => api(`/api/workspaces/${w.id}/cleanup`, 'POST', {}), 'Espace nettoyé.');
  renderInfraPage(true);
}
