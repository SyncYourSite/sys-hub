// Onglet « VS Code »: en haut le workflow (son chemin, les étapes à lancer ou à sauter, la tâche à lancer), puis VS Code
// dans le navigateur (serveur sur une machine, relayé par le hub, avec le chat Claude de cette machine) et, à côté, les
// dossiers à ouvrir et les agents lancés. L'iframe n'est construite qu'une fois: les rafraîchissements ne touchent qu'au reste.
import { S, $, h, fill, api, toast, stateChip } from './core.js';
import { icon, projects, renderFlow, isCommon } from './flow.js';

const V = () => (S.vsw ||= { node: null, st: null, at: 0, folder: '', wf: '', snap: null, snapAt: 0, defs: {}, skip: {}, busy: false, fold: false, pin: null, sent: '', want: null, mode: 'workflow' });
const LIVE = ['running', 'starting', 'pending', 'waiting_human'];
const ROLE_ICON = { build: 'code', qa: 'test', security: 'shield', analyse: 'eye', architect: 'design' };

function pickNode() {
  const v = V(); const ns = S.state.nodes || [];
  if (!v.node || !ns.some((n) => n.id === v.node)) v.node = (ns.find((n) => (n.caps || []).includes('build')) || ns[0] || {}).id || null;
  return v.node;
}
async function loadStatus(force = false) {
  const v = V(); const node = pickNode(); if (!node) return;
  const every = v.st && v.st.installing ? 2500 : 8000;
  if (!force && !v.want && v.st && v.st.node === node && Date.now() - v.at < every) return;
  v.at = Date.now();
  try { v.st = await api(`/api/vsweb/${node}`); } catch (e) { v.st = { node, installed: false, running: false, error: e.message }; }
  // espace demandé depuis un autre onglet: son dossier, dès que l'on connaît celui de la machine
  if (v.want && v.st && v.st.work) { v.folder = `${v.st.work}/.wt/${v.want}`; v.want = null; const f = $('#vs-iframe'); if (f && v.st.url) f.src = frameSrc(v.st, v.folder); }
  if (S.tab === 'code') update();
}
const frameSrc = (st, folder) => (st && st.url ? `${st.url}${folder ? `&folder=${encodeURIComponent(folder)}` : ''}` : '');

async function doAct(label, fn) {
  const v = V(); if (v.busy) return; v.busy = true; update();
  try { await fn(); } catch (e) { toast(`${label} : ${e.message}`); } finally { v.busy = false; await loadStatus(true); }
}
/** Depuis un autre onglet (espaces de travail): ouvre l'espace de cet agent dans VS Code et relie le chat Claude à lui. */
export function openWorkspaceInCode(node, runId) {
  const v = V(); if (v.node !== node) { v.node = node; v.st = null; v.folder = ''; }
  v.pin = { node, run: runId }; v.sent = ''; v.want = runId;
  S.hooks.goTab('code');
  toast(`VS Code s'ouvre sur l'espace de cet agent. Le chat Claude lui parlera dans une nouvelle conversation (bouton + du chat).`);
}
function openFolder(path) {
  const v = V(); v.folder = path;
  const f = $('#vs-iframe'); if (f && v.st && v.st.url) f.src = frameSrc(v.st, path);
  update();
}

export function renderCodePage() {
  const v = V(); pickNode();
  if (!$('#vsp')) {
    fill($('#main'), h('div', { class: 'page vs-page', id: 'vsp' },
      h('div', { class: 'vs-head' },
        h('h2', { text: 'VS Code' }), h('span', { class: 'muted vs-sub', id: 'vs-sub' }),
        h('div', { class: 'vs-tools' },
          h('select', { id: 'vs-node', onchange: (e) => { v.node = e.target.value; v.st = null; v.folder = ''; fill($('#vs-frame')); loadStatus(true); } }),
          h('span', { id: 'vs-state' }),
          h('button', { id: 'vs-install', class: 'primary hidden', text: 'Installer VS Code', onclick: () => doAct('Installation', () => api(`/api/vsweb/${v.node}/install`, 'POST', {})) }),
          h('button', { id: 'vs-start', class: 'primary hidden', text: 'Lancer VS Code', onclick: () => doAct('Lancement', () => api(`/api/vsweb/${v.node}/start`, 'POST', {})) }),
          h('a', { id: 'vs-tab', class: 'btn hidden', target: '_blank', rel: 'noopener noreferrer', text: 'Ouvrir dans un onglet ↗' }),
          h('button', { id: 'vs-stop', class: 'hidden', text: 'Arrêter', onclick: () => doAct('Arrêt', async () => { await api(`/api/vsweb/${v.node}/stop`, 'POST', {}); fill($('#vs-frame')); }) }))),
      h('section', { class: 'vs-wf', id: 'vs-wf-box' },
        h('div', { class: 'vs-wfh' },
          h('b', { text: 'Workflow' }), h('select', { id: 'vs-wf', onchange: (e) => { v.wf = e.target.value; v.snap = null; $('#vs-steps').dataset.sig = ''; loadSteps(true); renderTarget(); } }),
          h('span', { id: 'vs-wf-state', class: 'muted vs-wfst' }),
          h('button', { class: 'ghost vs-fold', id: 'vs-fold', onclick: () => { v.fold = !v.fold; $('#vs-wf-box').classList.toggle('folded', v.fold); $('#vs-fold').textContent = v.fold ? 'Afficher' : 'Replier'; }, text: 'Replier' })),
        h('div', { class: 'vs-wfb', id: 'vs-steps' })),
      // hub ouvert en http ailleurs que sur 127.0.0.1: VS Code non plus n'est pas une adresse « sûre » pour le navigateur
      h('p', { class: 'hint vs-secure hidden', id: 'vs-secure' }),
      h('div', { class: 'vs-body' },
        h('div', { class: 'vs-frame', id: 'vs-frame' }),
        h('aside', { class: 'vs-side' },
          h('section', { class: 'vs-chat' }, h('h3', { text: 'Le chat Claude de VS Code' }), h('div', { id: 'vs-target' })),
          h('section', {}, h('h3', { text: 'Ouvrir dans VS Code' }), h('div', { id: 'vs-folders', class: 'vs-list' })),
          h('section', {}, h('h3', { text: 'Agents lancés' }), h('div', { id: 'vs-agents', class: 'vs-list' }))))));
  }
  update(); loadStatus(); loadSteps();
}

function update() {
  const v = V(); const st = v.st; const node = v.node;
  const sel = $('#vs-node'); if (!sel) return;
  const nsig = (S.state.nodes || []).map((n) => n.id).join(',');
  if (sel.dataset.sig !== nsig) { sel.dataset.sig = nsig; fill(sel, (S.state.nodes || []).map((n) => h('option', { value: n.id, text: `Machine ${n.id}`, selected: n.id === node }))); }
  const label = !st ? ['idle', 'vérification…'] : st.installing ? ['running', 'installation…'] : st.running ? ['done', 'lancé'] : st.installed ? ['idle', 'arrêté'] : ['idle', 'pas installé'];
  const chip = stateChip(label[0]); chip.textContent = label[1]; fill($('#vs-state'), chip);
  $('#vs-sub').textContent = `sur ${node || '…'}${st && st.claude ? ' · chat Claude de cette machine : barre de droite de VS Code' : ''}`;
  $('#vs-sub').title = 'VS Code tourne sur la machine, sous l\'utilisateur agent : le code du projet, les dossiers de travail des agents, hub-console dans son terminal, et le chat Claude (extension officielle) connecté au compte Claude de la machine.';
  $('#vs-install').classList.toggle('hidden', !st || st.installed || st.installing);
  $('#vs-start').classList.toggle('hidden', !st || !st.installed || st.running);
  $('#vs-stop').classList.toggle('hidden', !st || !st.running);
  $('#vs-tab').classList.toggle('hidden', !st || !st.running); if (st && st.url) $('#vs-tab').href = frameSrc(st, v.folder);
  for (const id of ['vs-install', 'vs-start', 'vs-stop']) $(`#${id}`).disabled = v.busy || !!(st && st.installing);
  // les panneaux de VS Code (dont le chat Claude) ont besoin d'une adresse sûre: https, ou 127.0.0.1 / localhost
  let origin = ''; try { origin = st && st.url ? new URL(st.url).origin : ''; } catch { /* adresse illisible */ }
  const unsafe = origin && !window.isSecureContext && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin);
  const sec = $('#vs-secure'); sec.classList.toggle('hidden', !unsafe);
  if (unsafe && sec.dataset.origin !== origin) {
    sec.dataset.origin = origin;
    fill(sec, `Chrome ne juge pas cette adresse sûre (http sans 127.0.0.1) : les panneaux de VS Code, dont le chat Claude, risquent de rester vides. Pour cette machine, ouvre chrome://flags/#unsafely-treat-insecure-origin-as-secure, ajoute `,
      h('code', { text: origin }), ', choisis « Enabled », puis relance Chrome.');
  }
  // VS Code lui-même (iframe gardée telle quelle tant que la machine et l'adresse ne changent pas)
  const frame = $('#vs-frame'); const want = st && st.running && st.url ? st.url : '';
  if (frame.dataset.url !== want) {
    frame.dataset.url = want;
    if (want) fill(frame, h('iframe', { id: 'vs-iframe', src: frameSrc(st, v.folder), title: `VS Code sur ${node}`, allow: 'clipboard-read; clipboard-write; focus-without-user-activation' }));
    else fill(frame, emptyCard(st));
  } else if (!want) fill(frame, emptyCard(st));
  renderTarget(); renderFolders(); renderAgents(); renderSteps();
}

// ---------- à qui parle le chat Claude de VS Code ----------
// Par défaut l'agent en cours sur cette machine (sa session est reprise, avec son rôle, dans son dossier), sinon l'agent de
// la machine (nouvelle session, rôle « build »). Un clic sur « Lui parler » dans la liste des agents l'impose.
const agentRuns = (node) => (S.state.runs || []).filter((r) => r.nodeId === node && r.role && !r.preview && !r.chat && r.stepId);
function autoTarget(node) {
  const runs = agentRuns(node);
  const live = runs.find((r) => LIVE.includes(r.state)); if (live) return live;
  const activePr = new Set((S.state.pipelineRuns || []).filter((p) => ['running', 'waiting', 'stuck'].includes(p.state)).map((p) => p.id));
  return runs.find((r) => activePr.has(r.pipelineRunId)) || null;
}
function wantedTarget() {
  const v = V(); const runs = agentRuns(v.node);
  if (v.pin && v.pin.node === v.node) return v.pin.run ? runs.find((r) => r.id === v.pin.run) || null : null;
  return autoTarget(v.node);
}
async function sendTarget() {
  const v = V(); const st = v.st; if (!st || !st.running || !st.claude) return;
  // un workflow commun (tous les projets) part sur le projet actif du hub
  const repo = isCommon(v.wf) ? S.project || '' : '';
  const t = wantedTarget(); const key = `${v.node}:${t ? t.id : 'dev'}:${v.mode}:${v.wf}:${repo}`;
  if (v.sent === key) return; v.sent = key;
  const mw = { mode: v.mode, wf: v.wf || '', ...(repo ? { repo } : {}) };
  try {
    await api(`/api/vsweb/${v.node}/focus`, 'PUT', t ? { run: t.id, ...mw } : { role: 'build', ...mw });
    v.st = { ...v.st, focus: t ? { run: t.id, role: t.role, step: t.stepId, ...mw } : { run: '', role: 'build', ...mw } }; renderTarget();
  } catch (e) { v.sent = ''; toast(`Chat Claude : ${e.message}`); }
}
function talkTo(r) {
  const v = V(); v.pin = { node: v.node, run: r ? r.id : '' }; v.sent = ''; v.mode = 'chat';
  if (r && v.st && v.st.work) openFolder(`${v.st.work}/.wt/${r.wtOwner || r.id}`);
  sendTarget().then(() => toast(r ? `Le chat Claude parle maintenant à « ${r.stepId} » : ouvre une nouvelle conversation (bouton + du chat).` : 'Le chat Claude parle à l\'agent dev : ouvre une nouvelle conversation (bouton + du chat).'));
}
function setMode(mode) { const v = V(); if (v.mode === mode) return; v.mode = mode; v.sent = ''; const el = $('#vs-target'); if (el) el.dataset.sig = ''; renderTarget(); }
function renderTarget() {
  const v = V(); const el = $('#vs-target'); if (!el) return; const st = v.st;
  if (st && st.running && st.claude) void sendTarget();
  const t = wantedTarget(); const f = st && st.focus;
  const sig = JSON.stringify([!!(st && st.running), !!(st && st.claude), t && [t.id, t.state], f && f.run, v.pin, v.mode, v.wf]);
  if (el.dataset.sig === sig) return; el.dataset.sig = sig;
  if (!st || !st.running) { fill(el, h('div', { class: 'hint', text: 'Lance VS Code pour utiliser le chat Claude.' })); return; }
  if (!st.claude) { fill(el, h('div', { class: 'hint', text: 'Chat Claude pas encore installé sur cette machine : relance l\'installation de VS Code.' })); return; }
  const wfName = (v.wf || '').replace(/^.*\//, '').replace(/\.ya?ml$/, '') || '?';
  const seg = h('div', { class: 'seg vs-mode', role: 'group', 'aria-label': 'Ce que fait un message du chat' },
    h('button', { id: 'vs-mode-wf', class: v.mode === 'workflow' ? 'on' : '', text: 'Lancer le workflow', onclick: () => setMode('workflow') }),
    h('button', { id: 'vs-mode-chat', class: v.mode === 'chat' ? 'on' : '', text: 'Discuter', onclick: () => setMode('chat') }));
  if (v.mode === 'workflow') {
    fill(el, seg,
      h('div', { class: 'vs-tg', 'data-target': 'workflow' }, icon('play', 'xs'),
        h('span', { class: 'vs-t' }, h('b', { text: `chaque message lance « ${wfName} »` }),
          h('span', { class: 'muted', text: 'ton message devient la tâche du workflow choisi en haut ; les étapes décochées sont sautées' }))),
      h('p', { class: 'hint vs-tip', text: 'Écris ta demande dans le chat Claude (barre de droite de VS Code) : le workflow démarre, rien n\'est modifié par le chat. Pour poser une question à Claude sans lancer de workflow, commence par « ? ». Une conversation ouverte avant ce réglage : ouvre-en une nouvelle (bouton +).' }));
    return;
  }
  fill(el, seg,
    h('div', { class: 'vs-tg', 'data-target': t ? t.id : 'dev' }, icon(t ? ROLE_ICON[t.role] || 'agent' : 'code', 'xs'),
      h('span', { class: 'vs-t' }, h('b', { text: t ? `${t.stepId} · agent « ${t.role} »` : `agent dev (${v.node})` }),
        h('span', { class: 'muted', text: t ? `reprend sa session, dans son dossier (${t.branch || ''})` : 'nouvelle session, rôle « build », dans le dossier ouvert' })),
      t ? stateChip(t.state) : null),
    h('p', { class: 'hint vs-tip', text: 'Le chat parle directement à cet agent (il peut modifier les fichiers, tu valides chaque action). Un changement d\'agent prend effet à la nouvelle conversation (bouton +).' }),
    h('div', { class: 'row' },
      v.pin && v.pin.node === v.node ? h('button', { class: 'ghost', id: 'vs-target-auto', text: 'Choix automatique', onclick: () => { v.pin = null; v.sent = ''; el.dataset.sig = ''; renderTarget(); } }) : null,
      t ? h('button', { class: 'ghost', id: 'vs-target-dev', text: 'Parler plutôt à l\'agent dev', onclick: () => talkTo(null) }) : null));
}
function emptyCard(st) {
  const v = V();
  const [t, d] = !st ? ['Vérification…', 'Le hub regarde si VS Code est installé sur la machine.']
    : st.installing ? ['Installation de VS Code…', 'Téléchargement d\'openvscode-server (la version web open source de VS Code, environ 70 Mo) sur la machine. Une à deux minutes.']
      : !st.installed ? ['VS Code n\'est pas encore installé sur cette machine', 'Le hub télécharge openvscode-server sur la machine et le lance sous l\'utilisateur agent. Il n\'écoute que la machine elle-même : ton navigateur y accède par le hub, avec un jeton.']
        : ['VS Code est installé', 'Lance-le pour voir le projet et le travail des agents dans ton navigateur.'];
  return h('div', { class: 'vs-empty' }, icon('code'), h('b', { text: t }), h('p', { class: 'hint', text: d }),
    st && st.error ? h('p', { class: 'bad', id: 'vs-err', text: st.error }) : null,
    st && !st.installing ? h('button', { class: 'primary', text: !st.installed ? 'Installer VS Code' : 'Lancer VS Code', disabled: v.busy, onclick: () => (!st.installed ? $('#vs-install') : $('#vs-start')).click() }) : null);
}

// ---------- dossiers: le projet sur la machine, et l'espace de travail de chaque agent qui y tourne ----------
function renderFolders() {
  const v = V(); const st = v.st; const el = $('#vs-folders');
  const work = (st && st.work) || '';
  const repos = [...new Set([...((st && st.repos) || []), ...projects().filter((p) => p.nodes.some((n) => n.node === v.node)).map((p) => p.name)])].sort();
  const runs = (S.state.runs || []).filter((r) => r.nodeId === v.node && !r.preview && (LIVE.includes(r.state) || r.state === 'done')).slice(0, 8);
  const seen = new Set(); const wts = [];
  for (const r of runs) { const o = r.wtOwner || r.id; if (!seen.has(o)) { seen.add(o); wts.push({ r, path: `${work}/.wt/${o}` }); } }
  // branche par défaut de chaque dépôt, dite par la machine (sa santé: « bases »), celle de son clone
  const n = (S.state.nodes || []).find((x) => x.id === v.node);
  let bases = {}; try { bases = (typeof n?.last_health === 'string' ? JSON.parse(n.last_health) : n?.last_health || {}).bases || {}; } catch { /* santé illisible */ }
  const sig = JSON.stringify([work, v.folder, repos, wts.map((w) => [w.path, w.r.state, w.r.stepId]), !!(st && st.running), bases]);
  if (el.dataset.sig === sig) return; el.dataset.sig = sig;
  if (!st || !st.running) { fill(el, h('div', { class: 'hint', text: 'Lance VS Code pour ouvrir un dossier.' })); return; }
  const row = (path, ico, title, sub) => h('button', { class: `vs-row${v.folder === path ? ' on' : ''}`, 'data-folder': path, title: path, onclick: () => openFolder(path) },
    icon(ico, 'xs'), h('span', { class: 'vs-t' }, h('b', { text: title }), sub ? h('span', { class: 'muted', text: sub }) : null));
  fill(el, row(work, 'box', 'Tous les dossiers', work),
    repos.map((name) => row(`${work}/${name}`, 'repo', name, typeof bases[name] === 'string' ? `le dépôt (branche ${bases[name]})` : 'le dépôt')),
    wts.map(({ r, path }) => row(path, ROLE_ICON[r.role] || 'agent', `${r.stepId || r.role || 'session'} · ${r.branch || ''}`, `espace de travail de l'agent (${r.state === 'done' ? 'terminé' : 'en cours'})`)));
}

// ---------- agents lancés (toutes les machines) ----------
function renderAgents() {
  const el = $('#vs-agents'); const v = V();
  const runs = (S.state.runs || []).filter((r) => !r.preview && !r.chat).slice(0, 40);
  const live = runs.filter((r) => LIVE.includes(r.state)); const recent = runs.filter((r) => !LIVE.includes(r.state)).slice(0, 5);
  const sig = JSON.stringify([live.map((r) => [r.id, r.state]), recent.map((r) => [r.id, r.state]), v.node, !!(v.st && v.st.running)]);
  if (el.dataset.sig === sig) return; el.dataset.sig = sig;
  const work = v.st && v.st.work;
  const item = (r) => h('div', { class: 'vs-agent', 'data-run': r.id },
    h('div', { class: 'vs-ah' }, icon(ROLE_ICON[r.role] || 'agent', 'xs'), h('b', { text: r.stepId || r.role || 'session' }), h('span', { class: 'muted', text: `${r.nodeId || ''}${r.repo ? ` · ${r.repo}` : ''}` }), stateChip(r.state)),
    h('div', { class: 'row' },
      h('button', { class: 'ghost', text: 'Console', title: 'La session Claude Code de cet agent (et ses sous-agents)', onclick: () => S.hooks.openDrawer({ type: 'run', id: r.id }) }),
      r.nodeId === v.node && work && v.st.running && r.role && v.st.claude ? h('button', { class: 'ghost', 'data-talk': r.id, text: 'Lui parler dans VS Code', title: 'Ouvre son dossier et relie le chat Claude de VS Code à sa session', onclick: () => talkTo(r) }) : null,
      r.nodeId === v.node && work && v.st.running ? h('button', { class: 'ghost', text: 'Son dossier', onclick: () => openFolder(`${work}/.wt/${r.wtOwner || r.id}`) }) : null));
  fill(el, live.length ? live.map(item) : h('div', { class: 'hint', text: 'Aucun agent en cours.' }),
    recent.length ? [h('div', { class: 'vs-sep', text: 'Terminés récemment' }), recent.map(item)] : null,
    h('p', { class: 'hint vs-tip', text: 'Dans le terminal de VS Code : hub-console suit la session Claude Code d\'un agent, sous-agents compris.' }));
}

// ---------- le workflow (en haut): son chemin, les étapes à lancer ou à sauter, la tâche ----------
const liveRunOf = (name) => (S.state.pipelineRuns || []).find((r) => r.pipeline === name && ['running', 'waiting', 'stuck'].includes(r.state));
async function loadSteps(force = false) {
  const v = V(); const pipes = S.state.pipelines || []; if (!pipes.length) return;
  if (!v.wf || !pipes.some((p) => p.id === v.wf)) v.wf = (pipes.find((p) => (S.state.pipelineRuns || []).some((r) => r.pipeline === p.file.replace(/\.ya?ml$/, ''))) || pipes[0]).id;
  try {
    if (!v.defs[v.wf]) v.defs[v.wf] = await api(`/api/pipelines/${v.wf}`);
    const def = v.defs[v.wf]; const pr = def && def.pipeline && liveRunOf(def.pipeline.name);
    if (pr && (force || !v.snap || v.snap.id !== pr.id || Date.now() - v.snapAt > 2500)) { v.snap = await api(`/api/pipeline-runs/${pr.id}`); v.snapAt = Date.now(); }
    if (!pr) v.snap = null;
  } catch (e) { toast(`Workflow : ${e.message}`); }
  if (S.tab === 'code') { renderSteps(); renderTarget(); }   // le workflow choisi est aussi celui que lance le chat
}
function renderSteps() {
  const v = V(); const el = $('#vs-steps'); if (!el) return;
  const pipes = S.state.pipelines || []; const def = v.defs[v.wf]; const p = def && def.pipeline;
  const pr = p && liveRunOf(p.name); const snap = pr && v.snap && v.snap.id === pr.id ? v.snap : null;
  if (pr && !snap) loadSteps(); else if (snap && Date.now() - v.snapAt > 2500) loadSteps();
  const pick = $('#vs-wf'); const psig = pipes.map((x) => x.id).join(',') + v.wf + (S.project || '');
  if (pick.dataset.sig !== psig) { pick.dataset.sig = psig; fill(pick, pipes.map((x) => h('option', { value: x.id, text: x.common ? `commun › ${x.file} (sur ${S.project || 'le projet actif'})` : x.id.replace('/', ' › '), selected: x.id === v.wf }))); }
  const wst = $('#vs-wf-state');
  if (!p) { wst.textContent = ''; if (el.dataset.sig !== 'load') { el.dataset.sig = 'load'; fill(el, h('div', { class: 'hint', text: pipes.length ? 'Chargement…' : 'Aucun workflow : crée-en un dans l\'onglet Workflows.' })); } return; }
  if (!v.skip[v.wf]) v.skip[v.wf] = [...((v.st && v.st.skips && v.st.skips[v.wf]) || [])];
  const sk = v.skip[v.wf];
  const skip = new Set(snap ? snap.skip || [] : sk);
  const started = (s) => !!snap && !['idle', 'skip'].includes(s.state);
  wst.textContent = snap ? `en cours : « ${snap.task.length > 70 ? `${snap.task.slice(0, 69)}…` : snap.task} »` : 'aucun lancement en cours';
  const sig = JSON.stringify([v.wf, snap && [snap.id, snap.state, snap.skip, snap.steps.map((s) => s.state), (snap.edgeEvents || []).length], [...skip]]);
  if (el.dataset.sig === sig) return; el.dataset.sig = sig;
  // une étape pas encore commencée: clic = la sauter ou la remettre (au lancement suivant, ou dans le lancement en cours)
  const toggle = async (id) => {
    const st = (snap ? snap.steps : p.steps).find((x) => x.id === id); if (!st || st.type === 'input') return;
    if (snap && started(st)) { if (st.runId) S.hooks.openDrawer({ type: 'run', id: st.runId }); return; }
    const on = skip.has(id);
    if (snap) {
      const next = new Set(skip); if (on) next.delete(id); else next.add(id);
      try { await api(`/api/pipeline-runs/${snap.id}/skip`, 'PUT', { skip: [...next] }); toast(on ? `${id} sera lancée.` : `${id} sera sautée.`); await loadSteps(true); } catch (e) { toast(`Erreur : ${e.message}`); }
    } else {
      const i = sk.indexOf(id); if (on && i >= 0) sk.splice(i, 1); else if (!on && i < 0) sk.push(id); el.dataset.sig = ''; renderSteps();
      // retenu par le hub: un workflow lancé depuis le chat Claude sautera ces étapes
      try { await api(`/api/vsweb/${v.node}/skip`, 'PUT', { pipeline: v.wf, skip: sk }); } catch (e) { toast(`Étapes : ${e.message}`); }
    }
  };
  const flowSnap = snap ? { ...snap, steps: snap.steps.map((s) => ({ ...s, state: skip.has(s.id) && !started(s) ? 'skip' : s.state })) }
    : { id: `vs:${v.wf}`, steps: p.steps.map((s) => ({ ...s, type: s.type || 'agent', state: skip.has(s.id) ? 'skip' : 'idle' })), spec: { edges: p.edges || [] }, edgeEvents: [], iterations: {}, state: 'edit' };
  const flow = h('div', { class: 'vs-flow' });
  try { renderFlow(flow, flowSnap, { onPick: toggle, legend: snap ? 'Clique une étape pas encore commencée pour la sauter (ou la remettre) ; une étape commencée ouvre sa console.' : 'Clique une étape pour la sauter ou la remettre (une relecture sautée vaut « validé »).', sig: sig }); } catch { fill(flow, h('div', { class: 'muted', text: 'Chemin indisponible (workflow invalide ?).' })); }
  const steps = (snap ? snap.steps : p.steps).filter((s) => s.type !== 'input');
  const chips = h('div', { class: 'vs-chips' }, h('span', { class: 'muted', text: 'À lancer :' }), steps.map((s) => h('label', { class: `vs-chip${started(s) ? ' done' : ''}${skip.has(s.id) && !started(s) ? ' off' : ''}`, 'data-step': s.id, title: started(s) ? 'déjà commencée' : 'décoche pour sauter cette étape' },
    h('input', { type: 'checkbox', checked: !skip.has(s.id) || started(s), disabled: started(s), onchange: () => toggle(s.id) }), h('span', { text: s.id }))));
  fill(el, flow, chips, snap ? null : h('p', { class: 'hint vs-howto', text: 'Pour lancer ce workflow : écris ta demande dans le chat Claude de VS Code (barre de droite), par exemple « ajoute une carte à la page contact » : chaque message le lance avec ta demande comme tâche (mode « Lancer le workflow »). Les étapes décochées ici seront sautées.' }));
}
