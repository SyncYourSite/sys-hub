// Tiroir de droite: boîte « À traiter », lancement, flèche, session, nouveau workflow, propositions, installation d'une machine, journal d'une machine.
import { S, $, h, fill, api, act, toast, ago, fmtCost, stateChip, confirmDialog, copyBlock, copyText, draft } from './core.js';
import { questionUI, approvalUI, gateUI, interruptUI, retryUI, loadFeed, renderFeed, logLine } from './blocks.js';
import { current, drawEdges } from './canvas.js';
import { renderConsole, agentList, composer } from './console.js';
import { projects } from './flow.js';
import { loginPanel, loggedOut, loginButton } from './claude.js';
import { connectedRepos } from './github.js';
import { planePicker } from './plane.js';
import { openBrowserView } from './docker.js';
import { icon } from './flow.js';

export function openDrawer(d) { S.drawer = d; renderDrawer(); }
export function closeDrawer() { document.body.classList.remove('has-drawer'); S.drawer = null; S.selectedEdge = null; renderDrawer(); if (S.cv) drawEdges(); }
const head = (t, wide) => {
  $('#drawer').classList.toggle('wide', !!wide); $('#drawer').classList.toggle('xwide', wide === 'x'); document.body.classList.toggle('has-drawer', true);
  // fenêtre macOS: le point rouge ferme vraiment; le jaune et le vert sont grisés (cette fenêtre ne se réduit ni ne s'agrandit)
  return h('h2', {}, h('span', { class: 'lights' }, h('button', { class: 'lt r', id: 'drawer-x', 'aria-label': 'Fermer', title: 'Fermer', onclick: closeDrawer }), h('i', { class: 'lt y off', 'aria-hidden': 'true' }), h('i', { class: 'lt g off', 'aria-hidden': 'true' })), h('span', { class: 'wt', text: t, title: t }));
};

export async function renderDrawer() {
  const el = $('#drawer'); const d = S.drawer;
  if (!d) { el.classList.add('hidden'); fill(el); return; }
  el.classList.remove('hidden');
  try {
    if (d.type === 'inbox') {
      const items = S.state.inbox;
      fill(el, head('À traiter'), items.length ? items.map(inboxItem) : h('div', { class: 'empty', text: 'Rien n\'attend ton action.' }));
    } else if (d.type === 'launch') launchPanel(el);
    else if (d.type === 'addrepo') await addRepoPanel(el);
    else if (d.type === 'edge') await edgePanel(el, d);
    else if (d.type === 'run') await runPanel(el, d);
    else if (d.type === 'gate') await gatePanel(el, d);
    else if (d.type === 'newwf') newWorkflowPanel(el);
    else if (d.type === 'proposals') proposalsList(el);
    else if (d.type === 'proposal') await proposalPanel(el, d);
    else if (d.type === 'setup') await setupPanel(el, d);
    else if (d.type === 'audit') await auditPanel(el, d);
    else if (d.type === 'clone') clonePanel(el, d);
    else if (d.type === 'claude') loginPanel(el, d, head);
  } catch (e) { fill(el, head('Erreur'), h('div', { class: 'banner', text: e.message })); }
}

// ---------- boîte « À traiter » ----------
export function inboxItem(i) {
  const where = i.stepId ? `${i.stepId}: ` : '';
  if (i.type === 'question') return h('div', { class: 'item', 'data-kind': 'question' }, h('b', { text: `${where}Question d'un agent` }), questionUI(i.runId, i.question, `${i.runId}:q`));
  if (i.type === 'approval') return h('div', { class: 'item', 'data-kind': 'approval' }, h('b', { text: `${where}Autorisation demandée` }), approvalUI(i.runId, i.approvals, `${i.runId}:a`));
  if (i.type === 'gate') return h('div', { class: 'item', 'data-kind': 'gate' }, h('b', { text: `${where}Relecture humaine` }), h('button', { class: 'primary', text: 'Ouvrir la relecture', onclick: () => openDrawer({ type: 'gate', id: i.gateId }) }), gateUI(i.gateId, `${i.gateId}:gate`));
  if (i.type === 'stuck') return h('div', { class: 'item', 'data-kind': 'stuck' }, h('b', { text: `Workflow bloqué (${i.pipeline})` }), h('div', { text: i.reason }), h('button', { text: 'Ouvrir', onclick: () => { S.tab = 'canvas'; S.runId = i.pipelineRunId; S.snap = null; closeDrawer(); S.hooks.refresh(); } }));
  if (i.type === 'proposal') return h('div', { class: 'item', 'data-kind': 'proposal' }, h('b', {}, `Workflow proposé pour ${i.project} `, stateChip(i.state)), h('div', { class: 'hint', text: i.goal.slice(0, 160) }),
    i.errors && i.errors.length ? h('div', { class: 'hint', text: i.errors.join('. ') }) : null, h('button', { class: 'primary', text: 'Relire', onclick: () => openDrawer({ type: 'proposal', id: i.proposalId }) }));
  return h('div', { class: 'item', 'data-kind': 'problem' }, h('b', { text: `Run ${i.state}${i.stepId ? ` (${i.stepId})` : ''}` }), h('div', { class: 'hint', text: i.note || '' }), retryUI(i.runId));
}

// ---------- lancer / flèche / session ----------
function launchPanel(el) {
  const task = draft('launch-task', h('textarea', { id: 'launch-task', rows: 5, placeholder: 'Décris la tâche pour le workflow…' }));
  const projs = projects();
  const repo = h('select', { id: 'launch-repo' }, projs.map((p) => h('option', { value: p.name, selected: p.name === S.repo, text: `${p.name} (${p.nodes.map((x) => x.node).join(', ')})` })));
  const out = loggedOut();
  const pp = planePicker();
  fill(el, head(`Lancer ${S.pipelineId}`),
    out.length ? h('div', { class: 'banner login', id: 'launch-login' }, h('div', { text: `Claude n'est pas connecté sur ${out.join(' et ')} : les étapes envoyées là-bas échoueront.` }), h('div', { class: 'row' }, out.map((id) => loginButton(id)))) : null,
    h('div', { class: 'field' }, h('label', { text: 'Projet GitHub' }), projs.length ? repo : h('div', { class: 'hint', text: 'Aucun projet cloné sur les machines.' }), h('button', { class: 'ghost', text: '+ Ajouter un projet GitHub', onclick: () => openDrawer({ type: 'addrepo' }) })),
    h('div', { class: 'field' }, h('label', { text: 'Tâche' }), task),
    pp.el,
    h('button', { class: 'primary', id: 'launch-go', text: 'Lancer', onclick: async () => { const r = await act(() => api('/api/pipeline-runs', 'POST', { pipeline: S.pipelineId, task: task.value, repo: projs.length ? repo.value : undefined, plane: pp.ids() }), 'Workflow lancé.'); if (r) { delete S.drafts['launch-task']; S.runId = r.id; S.snap = null; closeDrawer(); S.hooks.refresh(); } } }));
}
// ajouter un projet GitHub: chaque machine le clone avec SES accès Git (le hub ne voit jamais de clé ni de jeton)
async function addRepoPanel(el) {
  let owners = []; try { owners = (await api('/api/setup')).owners || []; } catch { /* sans assistant */ }
  const slug = h('input', { id: 'repo-slug', placeholder: owners[0] ? `${owners[0]}/mon-projet` : 'proprietaire/projet', autocomplete: 'off', list: 'repo-list' });
  // compte GitHub connecté sur une machine: ses dépôts proposés dans la liste
  const gh = await connectedRepos().catch(() => null);
  const dl = h('datalist', { id: 'repo-list' }, gh ? gh.repos.map((r) => h('option', { value: r.nameWithOwner, text: r.description || '' })) : null);
  const picks = gh && gh.repos.length ? h('div', { class: 'gh-picks' }, h('span', { class: 'muted', text: `Tes dépôts (${gh.login}) :` }), gh.repos.slice(0, 12).map((r) => h('button', { class: 'chip', 'data-repo': r.nameWithOwner, text: r.nameWithOwner, onclick: () => { slug.value = r.nameWithOwner; } }))) : h('p', { class: 'hint', text: 'Astuce : connecte ton compte GitHub (page Connexions) pour choisir parmi tes dépôts.' });
  const out = h('div', { class: 'repo-res' });
  const go = h('button', { class: 'primary', id: 'repo-clone', text: 'Cloner sur toutes les machines', onclick: async () => {
    const v = slug.value.trim(); if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(v)) { toast('Format attendu : propriétaire/projet'); return; }
    go.disabled = true; fill(out);
    for (const n of S.state.nodes) {
      const row = h('div', { class: 'repo-row' }, h('b', { text: n.id }), h('span', { class: 'muted', text: ' clonage…' })); out.append(row);
      try { const r = await api(`/api/nodes/${n.id}/clone`, 'POST', { name: v.split('/')[1], slug: v }); fill(row, h('b', { text: n.id }), h('span', { class: 'ok', text: r.state === 'exists' ? ' déjà là' : ' cloné' })); }
      catch (e) { fill(row, h('b', { text: n.id }), h('span', { class: 'bad', text: ` échec : ${e.message}` })); }
      api(`/api/nodes/${n.id}/health`, 'POST', {}).catch(() => {});
    }
    go.disabled = false; S.repo = v.split('/')[1]; setTimeout(() => S.hooks.refresh(), 800);
  } });
  fill(el, head('Ajouter un projet GitHub'),
    h('p', { class: 'hint', text: `Chaque machine clone le projet avec ses propres accès Git (compte GitHub connecté, ou clé de déploiement). Le hub ne voit jamais de clé ni de jeton.${owners.length ? ` Propriétaires autorisés : ${owners.join(', ')}.` : ''}` }),
    picks, h('div', { class: 'field' }, h('label', { text: 'Projet (propriétaire/nom)' }), slug, dl), go, out);
  slug.focus();
}
async function edgePanel(el, d) {
  const P = current(); const e = P && P.edges.find((x) => x.id === d.id); if (!e) { fill(el, head('Flèche')); return; }
  const when = h('select', { id: 'edge-when' }, ['always', 'pass', 'fail', 'ok', 'fix'].map((w) => h('option', { value: w, text: w, selected: (e.when || 'always') === w })));
  const label = h('textarea', { id: 'edge-label', rows: 4, value: e.label || '' }); const max = h('input', { id: 'edge-max', type: 'number', min: 1, max: 50, value: e.max ?? '' });
  const save = h('button', { class: 'primary', id: 'edge-save', text: 'Enregistrer', onclick: () => act(() => api(`/api/pipelines/${S.pipelineId}/edge`, 'PATCH', { id: e.id, label: label.value, when: when.value, max: max.value }).then((r) => { S.defn = { ...(S.defn || {}), id: S.pipelineId, pipeline: r.pipeline }; }), 'Flèche enregistrée (prochains lancements).') });
  const box = h('div', { class: 'item' }, h('div', { class: 'field' }, h('label', { text: 'Condition' }), when), h('div', { class: 'field' }, h('label', { text: 'Mission donnée à l\'agent suivant ({{task}}, {{from.<étape>.summary}}, {{human.comment}})' }), label),
    h('div', { class: 'field' }, h('label', { text: 'Boucles max (obligatoire pour une flèche de retour)' }), max), save);
  fill(el, head(`Flèche ${e.from} → ${e.to}`), box);
  if (S.runId) { try { const ev = await api(`/api/pipeline-runs/${S.runId}/edges/${e.id}`); if (ev) el.append(h('div', { class: 'item' }, h('b', { text: `Dernier envoi (${ago(ev.ts)})` }), h('pre', { class: 'prompt', text: ev.prompt }))); else el.append(h('div', { class: 'hint', text: 'Cette flèche n\'a pas encore été utilisée dans ce lancement.' })); } catch { /* indisponible */ } }
}
// ---------- console complète d'une session: fil façon Claude Code, sous-agents, actions, invite ----------
// Construite une fois; ensuite seules les parties qui changent sont redessinées (l'invite garde le focus et ce que tu tapes).
async function runPanel(el, d) {
  const chainOf = async () => {
    if (d.step && S.snap) { const st = S.snap.steps.find((q) => q.id === d.step); if (st && st.chain && st.chain.length) return st.chain; }
    return api(`/api/runs/${d.id}/chain`);
  };
  let chain = await chainOf(); await Promise.all(chain.map((c) => loadFeed(c.id).catch(() => {})));
  let r = await api(`/api/runs/${chain[chain.length - 1].id}`);
  const title = h('span'); const meta = h('div', { class: 'cc-meta' });
  const feed = h('div', { class: 'feed cc full', id: 'run-feed' });
  const side = h('aside', { class: 'cc-side' }); const acts = h('div', { class: 'cc-acts' });
  const cmp = composer(`run:${d.step || chain[0].id}`, { onSent: async () => { await S.hooks.refresh(); await update(); } });
  let actSig = '';
  const pickAgent = (id) => { d.focus = d.focus === id ? null : id; draw(); };
  function draw() {
    const tree = renderConsole(feed, chain, { focus: d.focus, onAgent: pickAgent }) || feed.__cc.tree;
    const ags = tree ? tree.agents : [];
    fill(side, h('h3', { text: ags.length ? `Sous-agents (${ags.length})` : 'Sous-agents' }),
      d.focus ? h('button', { class: 'ghost back', text: '← Toute la session', onclick: () => pickAgent(d.focus) }) : null,
      agentList(ags, { onPick: pickAgent, focus: d.focus }),
      h('div', { class: 'hint', text: 'Chaque sous-agent lancé par Claude Code (outil Agent) a son propre fil : clique pour le suivre seul.' }));
  }
  async function update() {
    chain = await chainOf().catch(() => chain);
    await Promise.all(chain.map((c) => loadFeed(c.id).catch(() => {})));
    r = await api(`/api/runs/${chain[chain.length - 1].id}`).catch(() => r);
    title.textContent = `${d.step || r.role || r.id}${r.nodeId ? ` · ${r.nodeId}` : ''}`;
    const wt = el.querySelector('h2 .wt'); if (wt) { wt.textContent = `Console · ${title.textContent}`; wt.title = wt.textContent; }
    fill(meta, r.browser && r.state !== 'pending' ? h('button', { class: 'ghost sm bwr', id: 'run-browser', title: 'Le navigateur de test de cet agent, en direct', onclick: () => openBrowserView(r.id, title.textContent) }, icon('globe', 'xs'), 'Navigateur') : null, stateChip(r.state), h('span', { class: 'muted', text: [`${r.repo}@${r.branch}`, chain.length > 1 ? `${chain.length} tours` : '', fmtCost(r.cost)].filter(Boolean).join(' · ') }), r.note ? h('span', { class: 'hint', text: r.note }) : null);
    draw();
    const sig = JSON.stringify([r.id, r.state, r.waitingFor, (r.approvals || []).length]);
    if (sig !== actSig) {
      actSig = sig; let a = null;
      if (r.state === 'waiting_human' && r.waitingFor === 'question') a = questionUI(r.id, r.question, `${r.id}:q`);
      else if (r.state === 'waiting_human') a = approvalUI(r.id, r.approvals, `${r.id}:a`);
      else if (['running', 'starting'].includes(r.state)) a = h('div', { class: 'row' }, h('button', { class: 'danger', text: 'Arrêter l\'agent', onclick: async () => { if (await confirmDialog({ title: 'Arrêter cet agent ?', text: 'La session Claude Code est arrêtée; son travail non commité est perdu.', ok: 'Arrêter', danger: true })) act(() => api(`/api/runs/${r.id}/cancel`, 'POST', {}), 'Agent arrêté.'); } }));
      else if (['failed', 'lost', 'cancelled'].includes(r.state)) a = retryUI(r.id);
      fill(acts, a); acts.classList.toggle('hidden', !a);
    }
    const isScript = chain[chain.length - 1].kind === 'script';
    cmp.set({ kind: 'run', runId: r.id, state: r.state, waitingFor: r.waitingFor, label: title.textContent, canChat: !isScript && !!r.sessionId, why: isScript ? 'Un script ne se discute pas : relance-le.' : 'Pas de session Claude Code à reprendre.' });
  }
  fill(el, head('', 'x'), h('div', { class: 'cc-top' }, meta), h('div', { class: 'cc-wrap' }, feed, side), acts, cmp.el);
  await update();
  d.ui = { update: () => update(), has: (id) => chain.some((c) => c.id === id), redraw: draw };
  if (d.focusInput) cmp.focus();
}

// ---------- relecture humaine: l'application de test, le guide laissé par l'agent, la décision ----------
async function gatePanel(el, d) {
  const g = await api(`/api/gates/${d.id}`); const pv = g.preview; const gd = g.guide; d.pending = g.state === 'pending';
  const chk = (S.drafts[`chk:${g.id}`] ||= {});
  const appUrl = pv && pv.state === 'ready' ? pv.url + (pv.open || '/') : null;
  const preview = !pv ? h('div', { class: 'note' }, h('b', { text: 'Pas d\'application de test pour cette relecture. ' }), 'Ajoute « preview » à cette porte dans le workflow : le hub démarrera l\'application de la branche avec ses données de démo et ouvrira ton navigateur.')
    : pv.state === 'ready' ? h('div', { class: 'pv ready' }, h('div', { class: 'row' }, h('a', { class: 'btn primary', id: 'pv-open', href: appUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Ouvrir l\'application ↗' }), h('button', { text: 'Copier le lien', onclick: () => copyText(appUrl) })),
      h('div', { class: 'hint mono', text: appUrl }), h('div', { class: 'hint', text: `Lancée sur la machine (${pv.how || 'application'}), joignable seulement depuis ce Mac. Elle s'arrête quand tu décides.` }))
    : pv.state === 'starting' ? h('div', { class: 'pv' }, stateChip('starting'), h('span', { text: ' L\'application démarre avec les données de démo… ton navigateur s\'ouvrira dès qu\'elle répond.' }))
    : g.state !== 'pending' ? h('div', { class: 'pv' }, h('span', { class: 'muted', text: 'Application de test arrêtée : la relecture est décidée.' }))
    : h('div', { class: 'pv bad' }, h('div', { text: `Application de test ${pv.state === 'stopped' ? 'arrêtée' : 'indisponible'}${pv.note ? ` : ${pv.note}` : ''}` }),
      g.state === 'pending' ? h('div', { class: 'row' }, h('button', { class: 'primary', id: 'pv-restart', text: 'Relancer l\'application', onclick: () => act(() => api(`/api/gates/${g.id}/preview`, 'POST', {}), 'Application relancée.').then(() => renderDrawer()) })) : null);
  const guide = !gd ? h('div', { class: 'hint', text: 'L\'agent n\'a pas laissé de guide de test (.hub/review.json). Son rôle dans Brains peut le lui demander : résumé, page à ouvrir, comptes de démo, points à vérifier.' })
    : h('div', { class: 'guide' },
      h('h3', { text: `Guide de test${gd.from ? ` (écrit par ${gd.from})` : ''}` }),
      gd.summary ? h('div', { class: 'gsum', text: gd.summary }) : null,
      gd.checklist.length ? h('div', { class: 'gl' }, h('b', { text: 'À vérifier' }), gd.checklist.map((t, i) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!chk[i], onchange: (e) => { chk[i] = e.target.checked; } }), h('span', { text: t })))) : null,
      gd.accounts.length ? h('div', { class: 'gl' }, h('b', { text: 'Comptes de démo' }), h('table', { class: 'accts' }, gd.accounts.map((a) => h('tr', {}, h('td', { class: 'mono', text: a.login }), h('td', { class: 'mono', text: a.password || '' }), h('td', { class: 'muted', text: a.role || '' }),
        h('td', {}, h('button', { class: 'ghost', text: 'Copier', onclick: () => copyText(a.password ? `${a.login}\t${a.password}` : a.login) })))))) : null,
      gd.data ? h('div', { class: 'gl' }, h('b', { text: 'Données de démo' }), h('div', { class: 'gsum', text: gd.data })) : null,
      gd.notes ? h('div', { class: 'gl' }, h('b', { text: 'Notes' }), h('div', { class: 'gsum', text: gd.notes })) : null);
  let decision = null;
  if (g.state === 'pending') {
    decision = gateUI(g.id, `${g.id}:gate`);
    if (gd && gd.checklist.length) decision.append(h('button', { class: 'ghost', text: 'Mettre les points non cochés dans le commentaire', onclick: () => {
      const ta = decision.querySelector('textarea'); const miss = gd.checklist.filter((_, i) => !chk[i]);
      if (!miss.length) return toast('Tous les points sont cochés.');
      ta.value = `${ta.value ? `${ta.value}\n` : ''}Points non validés :\n${miss.map((m) => `- ${m}`).join('\n')}`; S.drafts[`${g.id}:gate`] = ta.value;
    } }));
  } else decision = h('div', { class: 'note' }, h('b', { text: g.decision === 'ok' ? 'Validé. ' : 'Correction demandée. ' }), g.comment || '');
  fill(el, head(`Relecture · ${g.stepId}`, true), h('div', { class: 'muted', text: [g.pipeline, g.branch, g.task && g.task.slice(0, 120)].filter(Boolean).join(' · ') }), preview, guide, h('h3', { text: 'Ta décision' }), decision);
}

// ---------- audit d'une machine et clonage ----------
async function auditPanel(el, d) {
  fill(el, head(`Journal de ${d.node}`), h('div', { class: 'hint', text: 'Chargement…' }));
  const r = await api(`/api/nodes/${d.node}/audit`);
  fill(el, head(`Journal de ${d.node}`, true), h('div', { class: 'hint', text: 'Ce que la machine a enregistré de chaque commande reçue du hub (audit.log sur la machine). Chaque ligne = une commande autorisée ou refusée.' }),
    r.lines.length ? h('pre', { class: 'code', id: 'audit-lines', text: r.lines.join('\n') }) : h('div', { class: 'empty', text: r.code === 0 ? 'Aucune commande enregistrée pour l\'instant.' : 'La machine ne répond pas (voir Activité).' }),
    h('button', { text: 'Actualiser', onclick: () => renderDrawer() }));
}
function clonePanel(el, d) {
  const name = h('input', { id: 'clone-name', placeholder: 'nom du dossier (ex: site-client)' }); const slug = h('input', { id: 'clone-slug', placeholder: 'propriétaire/dépôt (ex: acme/site-client)' });
  fill(el, head(`Cloner un dépôt sur ${d.node}`), h('div', { class: 'note', text: 'La machine clone avec SES accès Git; le hub n\'a aucun jeton GitHub. Le propriétaire doit figurer dans les propriétaires autorisés de la machine.' }),
    h('div', { class: 'field' }, h('label', { text: 'Dossier' }), name), h('div', { class: 'field' }, h('label', { text: 'Dépôt' }), slug),
    h('button', { class: 'primary', id: 'clone-go', text: 'Cloner', onclick: () => act(async () => { const r = await api(`/api/nodes/${d.node}/clone`, 'POST', { name: name.value.trim(), slug: slug.value.trim() }); if (r.error) throw new Error(r.error); toast(r.state === 'exists' ? 'Déjà présent.' : 'Cloné.'); }) }));
}

// ---------- nouveau workflow / propositions ----------
function newWorkflowPanel(el) {
  const st = (S.drafts['wf-mode'] ||= 'claude');
  const mode = (m) => { S.drafts['wf-mode'] = m; renderDrawer(); };
  const project = draft('wf-project', h('input', { id: 'wf-project', placeholder: 'projet (ex: pizzalocanda)' })); const repo = draft('wf-repo', h('input', { id: 'wf-repo', placeholder: 'dépôt (par défaut: le projet)' }));
  const goal = draft('wf-goal', h('textarea', { id: 'wf-goal', rows: 5, placeholder: 'Ce que ce projet doit pouvoir faire de bout en bout (création, tests, mise en prod…)' }));
  const node = h('select', { id: 'wf-node' }, h('option', { value: '', text: 'Choisie par le hub (machine « architect », sinon « build »)' }), S.state.nodes.map((n) => h('option', { value: n.id, text: n.id, selected: S.drafts['wf-node'] === n.id })));
  node.addEventListener('change', () => { S.drafts['wf-node'] = node.value; });
  const research = h('input', { type: 'checkbox', id: 'wf-research', checked: S.drafts['wf-research'] !== '0', onchange: (e) => { S.drafts['wf-research'] = e.target.checked ? '1' : '0'; } });
  const go = h('button', { class: 'primary', id: 'wf-go', text: st === 'claude' ? 'Demander à Claude' : 'Créer le workflow standard', onclick: async () => {
    const p = await act(() => api('/api/proposals', 'POST', { project: project.value.trim(), repo: (repo.value || project.value).trim(), goal: goal.value, mode: st, nodeId: node.value || undefined, research: research.checked }), null);
    if (p) { for (const k of ['wf-project', 'wf-repo', 'wf-goal']) delete S.drafts[k]; openDrawer({ type: 'proposal', id: p.id }); }
  } });
  fill(el, head('Nouveau workflow'),
    h('div', { class: 'seg', role: 'tablist' }, h('button', { class: st === 'claude' ? 'on' : '', id: 'wf-m-claude', text: 'Demander à Claude', onclick: () => mode('claude') }), h('button', { class: st === 'template' ? 'on' : '', id: 'wf-m-template', text: 'Modèle standard', onclick: () => mode('template') })),
    h('div', { class: 'note' }, st === 'claude'
      ? [h('b', { text: 'Une session Claude Code du hub conçoit le workflow. ' }), 'Elle tourne sur l\'une de tes machines avec le login de cette machine (le hub ne stocke aucun compte), lit le dépôt et écrit une proposition. Elle ne touche ni à Brains ni au code. Tu relis, tu corriges, tu approuves: seul le hub écrit ensuite dans Brains.']
      : [h('b', { text: 'Workflow standard, sans IA. ' }), 'Build → tests → scan → relecture humaine → livraison, adapté aux rôles et machines qui existent. Instantané, tu peux l\'ajuster avant d\'approuver.']),
    h('div', { class: 'field' }, h('label', { text: 'Projet' }), project), h('div', { class: 'field' }, h('label', { text: 'Dépôt' }), repo),
    h('div', { class: 'field' }, h('label', { text: 'Objectif' }), goal),
    st === 'claude' ? h('div', { class: 'field' }, h('label', { text: 'Machine qui fait tourner l\'architecte' }), node) : null,
    st === 'claude' ? h('label', { class: 'check' }, research, h('span', {}, 'Autoriser la recherche web de compétences (skills, MCP). ', h('span', { class: 'muted', text: 'Rien n\'est téléchargé ni installé: Claude liste ce qu\'il trouve, en quarantaine, avec le risque.' }))) : null,
    go);
}
function proposalsList(el) {
  api('/api/proposals').then((list) => { S.proposals = list; fill(el, head('Workflows proposés'), h('button', { class: 'primary', text: 'Nouveau workflow', onclick: () => openDrawer({ type: 'newwf' }) }),
    list.length ? list.map((p) => h('div', { class: 'item', 'data-proposal': p.id }, h('div', { class: 'row' }, h('b', { text: p.project }), stateChip(p.state), h('span', { class: 'chip', text: p.kind === 'claude' ? 'Claude' : 'standard' }), h('span', { class: 'grow' }), h('span', { class: 'hint', text: ago(p.created_at) })),
      h('div', { class: 'hint', text: p.goal.slice(0, 140) }), h('button', { text: p.state === 'approved' ? 'Voir' : 'Ouvrir', onclick: () => openDrawer({ type: 'proposal', id: p.id }) }))) : h('div', { class: 'empty', text: 'Aucune proposition pour l\'instant.' })); });
  fill(el, head('Workflows proposés'), h('div', { class: 'hint', text: 'Chargement…' }));
}
async function proposalPanel(el, d) {
  const p = await api(`/api/proposals/${d.id}`);
  const title = head(`Workflow ${p.project}`, true);
  const meta = h('div', { class: 'row' }, stateChip(p.state), h('span', { class: 'chip', text: p.kind === 'claude' ? 'proposé par Claude' : 'modèle standard' }), h('span', { class: 'hint', text: p.goal.slice(0, 200) }));
  if (p.state === 'drafting') {
    fill(el, title, meta, h('div', { class: 'item' }, h('div', { class: 'row' }, h('span', { class: 'dot busy' }), h('b', { text: 'Claude conçoit le workflow…' })),
      h('div', { class: 'hint', text: 'Sa session tourne sur une de tes machines. Si elle pose une question, elle apparaît dans « À traiter ». Cette page se met à jour toute seule.' }),
      p.run_id ? h('button', { text: 'Voir la session en direct', onclick: () => openDrawer({ type: 'run', id: p.run_id }) }) : null));
    return;
  }
  const errs = p.errors.length ? h('div', { class: 'item' }, h('b', { text: p.state === 'approved' ? 'Remarques' : 'À corriger avant d\'approuver' }), p.errors.map((e) => h('div', { class: 'hint', text: `• ${e}` }))) : null;
  const warns = p.warnings.length ? h('div', { class: 'item' }, h('b', { text: 'Avertissements' }), p.warnings.map((e) => h('div', { class: 'hint', text: `• ${e}` }))) : null;
  if (p.state === 'approved' || p.state === 'rejected') {
    fill(el, title, meta, p.state === 'approved' ? h('div', { class: 'note' }, h('b', { text: 'Écrit dans Brains: ' }), h('span', { class: 'mono', text: p.pipeline_id })) : h('div', { class: 'note', text: 'Proposition rejetée: rien n\'a été écrit.' }),
      p.rationale ? h('div', { class: 'item' }, h('b', { text: 'Pourquoi' }), h('pre', { class: 'prompt', text: p.rationale })) : null,
      p.state === 'approved' ? h('button', { class: 'primary', text: 'Ouvrir ce workflow', onclick: () => { S.tab = 'canvas'; S.pipelineId = p.pipeline_id; S.defn = null; S.runId = null; S.snap = null; closeDrawer(); S.hooks.refresh(); } }) : null);
    return;
  }
  const yaml = h('textarea', { id: 'prop-yaml', class: 'code', spellcheck: 'false', value: p.yaml }); yaml.value = S.drafts[`py:${p.id}`] ?? p.yaml; yaml.addEventListener('input', () => { S.drafts[`py:${p.id}`] = yaml.value; });
  const file = h('input', { id: 'prop-file', placeholder: 'nom du fichier (sans .yml)', value: S.drafts[`pf:${p.id}`] || '' }); file.addEventListener('input', () => { S.drafts[`pf:${p.id}`] = file.value; });
  const over = h('input', { type: 'checkbox', id: 'prop-over' });
  const note = h('input', { id: 'prop-note', placeholder: 'Précision pour Claude (optionnel)' });
  const save = h('button', { id: 'prop-save', text: 'Revalider mes modifications', onclick: async () => { const r = await act(() => api(`/api/proposals/${p.id}`, 'PUT', { yaml: yaml.value }), null); if (r) { delete S.drafts[`py:${p.id}`]; toast(r.state === 'ready' ? 'Valide.' : 'Encore des erreurs à corriger.'); renderDrawer(); } } });
  const approve = h('button', { class: 'primary', id: 'prop-approve', text: 'Approuver et écrire dans Brains', disabled: p.state !== 'ready', onclick: async () => {
    if (yaml.value !== p.yaml) { toast('Revalide d\'abord tes modifications.'); return; }
    const name = (file.value.trim() || '').replace(/\.ya?ml$/, '');
    const ok = await confirmDialog({ title: 'Écrire ce workflow dans Brains ?', text: `Le hub va écrire projects/${p.project}/pipelines/${name || '<nom du pipeline>'}.yml${over.checked ? ' (en écrasant l\'existant)' : ''} et la justification à côté. Aucune compétence n'est installée, aucune machine n'est modifiée.`, ok: 'Écrire dans Brains' });
    if (!ok) return;
    const r = await act(() => api(`/api/proposals/${p.id}/approve`, 'POST', { file: name || undefined, overwrite: over.checked }), 'Workflow écrit dans Brains.'); if (r) renderDrawer();
  } });
  fill(el, title, meta, errs, warns,
    p.rationale ? h('div', { class: 'item' }, h('b', { text: 'Pourquoi ces étapes' }), h('pre', { class: 'prompt', id: 'prop-rationale', text: p.rationale })) : null,
    p.skills ? h('div', { class: 'item', id: 'prop-skills' }, h('b', { text: 'Compétences externes envisagées — quarantaine' }), h('div', { class: 'hint', text: 'Rien n\'a été téléchargé ni installé. À lire toi-même; un serveur MCP s\'ajoute ensuite dans Connexions.' }), h('pre', { class: 'prompt', text: p.skills })) : null,
    h('div', { class: 'field' }, h('label', { text: 'Workflow (YAML) — tu peux le modifier' }), yaml), save,
    h('div', { class: 'field' }, h('label', { text: 'Nom du fichier' }), file), h('label', { class: 'check' }, over, h('span', { text: 'Écraser si un workflow de ce nom existe déjà' })),
    h('div', { class: 'row' }, approve, h('button', { class: 'danger', id: 'prop-reject', text: 'Rejeter', onclick: async () => { if (await confirmDialog({ title: 'Rejeter cette proposition ?', text: 'Rien n\'est écrit dans Brains.', ok: 'Rejeter', danger: true })) act(() => api(`/api/proposals/${p.id}/reject`, 'POST', {}), 'Rejetée.').then(() => renderDrawer()); } })),
    p.kind === 'claude' ? h('div', { class: 'item' }, h('b', { text: 'Pas convaincu ?' }), note, h('button', { id: 'prop-retry', text: 'Redemander à Claude (avec les erreurs ci-dessus)', onclick: () => act(() => api(`/api/proposals/${p.id}/retry`, 'POST', { note: note.value }), 'Claude retravaille la proposition.').then(() => renderDrawer()) })) : null);
}

// ---------- installation d'une machine ----------
export async function loadSetup(id) { const s = await api(`/api/setup/${id}`); S.setup[id] = s; return s; }
async function setupPanel(el, d) {
  if (!S.setupInfo) S.setupInfo = await api('/api/setup');
  const info = S.setupInfo;
  if (!d.node) return newNodeForm(el, info);
  const snap = S.setup[d.node] || await loadSetup(d.node);
  const draftKey = (k) => `su:${d.node}:${k}`;
  const input = (k, ph, value = '') => { const i = h('input', { id: `su-${k}`, placeholder: ph }); i.value = S.drafts[draftKey(k)] ?? value; i.addEventListener('input', () => { S.drafts[draftKey(k)] = i.value; }); return i; };
  const brainsRepo = input('brains', 'git@github.com:toi/brains.git', info.brainsRepo || ''); const owners = input('owners', 'acme, alice', (info.owners || []).join(', '));
  const repos = h('textarea', { id: 'su-repos', rows: 2, placeholder: 'acme/site-client (un par ligne)' }); repos.value = S.drafts[draftKey('repos')] ?? ''; repos.addEventListener('input', () => { S.drafts[draftKey('repos')] = repos.value; });
  const chk = (k, label, hint) => { const c = h('input', { type: 'checkbox', id: `su-${k}`, checked: S.drafts[draftKey(k)] === '1', onchange: (e) => { S.drafts[draftKey(k)] = e.target.checked ? '1' : '0'; } }); return h('label', { class: 'check' }, c, h('span', {}, label, ' ', h('span', { class: 'muted', text: hint }))); };
  const list = (t) => t.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  const options = (extra = {}) => { const o = { wait: false, ...extra }; if (brainsRepo.value.trim()) o.brainsRepo = brainsRepo.value.trim(); const ow = list(owners.value); if (ow.length) o.owners = ow; const rp = list(repos.value); if (rp.length) o.repos = rp;
    o.installPackages = S.drafts[draftKey('pkgs')] === '1'; o.installClaude = S.drafts[draftKey('claude')] === '1'; return o; };
  const run = async (extra) => {
    const o = options(extra);
    if (o.installPackages || o.installClaude) {
      const ok = await confirmDialog({ title: 'Installer des logiciels sur la machine ?', text: `${o.installPackages ? 'git, jq et curl seront installés avec sudo (apt-get). ' : ''}${o.installClaude ? 'Claude Code sera téléchargé depuis claude.ai/install.sh et installé pour l\'utilisateur de la machine. ' : ''}Le hub ne fait que lancer ces commandes; tu peux les lire dans le journal.`, ok: 'Installer' });
      if (!ok) return;
    }
    const r = await act(() => api(`/api/setup/${d.node}/run`, 'POST', o), null); if (r) { S.setup[d.node] = r; renderDrawer(); }
  };
  const stepEl = (s) => {
    const dt = s.data || {}; const extra = [];
    if (dt.fingerprints) {
      extra.push(h('div', { class: 'hint', text: dt.changed ? 'ATTENTION: une autre empreinte est déjà enregistrée pour cette machine.' : 'La machine présente ces empreintes. Compare avec celle affichée sur la machine, puis confirme.' }));
      if (dt.check) extra.push(copyBlock(dt.check));
      for (const f of dt.fingerprints) extra.push(h('div', { class: 'row' }, h('span', { class: 'mono grow', text: `${f.type} ${f.fp}` }),
        h('button', { class: 'primary', 'data-fp': f.fp, text: 'Elle correspond', onclick: async () => { if (await confirmDialog({ title: 'Faire confiance à cette machine ?', text: `Tu confirmes avoir vérifié sur la machine que l'empreinte est ${f.fp}. Sans cette vérification, une machine interposée pourrait se faire passer pour elle.`, ok: 'Je l\'ai vérifiée', danger: !!dt.changed })) run({ confirmFingerprint: f.fp }); } })));
    }
    if (dt.instructions) extra.push(copyBlock(dt.instructions));
    if (dt.public_key) extra.push(h('div', { class: 'hint', text: dt.needs === 'deploy_key' ? 'Clé publique de la machine: ajoute-la comme « deploy key » en lecture seule sur le dépôt.' : 'Clé publique:' }), copyBlock(dt.public_key));
    if (dt.git_host_fingerprints) extra.push(h('div', { class: 'hint', text: `Empreinte du serveur Git vue par la machine: ${dt.git_host_fingerprints}` }));
    const again = ['manual', 'failed'].includes(s.state) ? h('button', { text: s.id === 'login' ? 'J\'ai connecté claude: revérifier' : 'Réessayer', onclick: () => run() }) : null;
    const redo = s.state === 'ok' ? h('button', { class: 'ghost', title: 'Rejouer cette étape', text: 'Rejouer', onclick: () => act(() => api(`/api/setup/${d.node}/reset`, 'POST', { from: s.id }), 'Étape remise à faire.').then(() => loadSetup(d.node).then(renderDrawer)) }) : null;
    return h('div', { class: `step ${s.state}`, 'data-step-id': s.id },
      h('span', { class: 'ic', 'aria-hidden': 'true' }), h('b', { text: s.title }), h('span', {}, again, redo),
      s.detail ? h('div', { class: 'd', text: s.detail }) : null, extra.length ? h('div', { class: 'extra' }, extra) : null);
  };
  const hasManual = snap.steps.some((s) => ['manual', 'failed'].includes(s.state));
  fill(el, head(`Installation de ${d.node}`, true),
    snap.done ? h('div', { class: 'banner ok', id: 'setup-done', text: 'Machine installée et activée. Les connexions MCP du hub y sont déjà appliquées.' }) : null,
    h('div', { class: 'note' }, h('b', { text: 'Le hub n\'enregistre aucun compte. ' }), 'Ton administrateur passe par ton ssh-agent, claude se connecte avec ton compte sur la machine, les Brains arrivent par les accès Git de la machine. Le hub ne garde qu\'une clé SSH restreinte à ses commandes fixes.'),
    h('div', { class: 'steps', id: 'setup-steps' }, snap.steps.map(stepEl)),
    snap.done ? null : h('div', { class: 'item' }, h('b', { text: 'Options' }),
      h('div', { class: 'field' }, h('label', { text: 'URL Git des Brains (cloné par la machine elle-même)' }), brainsRepo),
      h('div', { class: 'field' }, h('label', { text: 'Propriétaires GitHub autorisés à cloner' }), owners),
      h('div', { class: 'field' }, h('label', { text: 'Dépôts du projet à cloner' }), repos),
      chk('pkgs', 'Installer git, jq, curl si absents (Debian/Ubuntu, sudo).', 'Sinon je te donne la commande.'), chk('claude', 'Installer Claude Code si absent.', 'Sinon je te donne la commande.')),
    snap.done ? h('div', { class: 'row' }, h('button', { class: 'primary', text: 'Créer un workflow pour cette machine', onclick: () => openDrawer({ type: 'newwf' }) }), h('button', { text: 'Cloner un dépôt', onclick: () => openDrawer({ type: 'clone', node: d.node }) })) :
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'setup-run', disabled: snap.running, text: snap.running ? 'Installation en cours…' : hasManual ? 'Reprendre' : 'Installer', onclick: () => run() })));
}
function newNodeForm(el, info) {
  const f = (k, label, ph, v = '') => { const i = h('input', { id: `nn-${k}`, placeholder: ph }); i.value = S.drafts[`nn:${k}`] ?? v; i.addEventListener('input', () => { S.drafts[`nn:${k}`] = i.value; }); return h('div', { class: 'field' }, h('label', { text: label }), i); };
  const local = info.localMode ? h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'nn-local', checked: true }), h('span', { text: 'Machine locale (démo / tests): aucun SSH, un dossier sur cette machine.' })) : null;
  const val = (k) => $(`#nn-${k}`).value.trim();
  fill(el, head('Ajouter une machine'),
    h('div', { class: 'note', text: 'Il te faut un compte administrateur sur la machine, joignable en SSH depuis le hub (clé dans ton ssh-agent). Le hub y crée un utilisateur sans droits, installe ses scripts et une clé restreinte, puis te guide pour le reste.' }),
    f('id', 'Nom (ex: mac-build, pc-qa)', 'mac-build'), local,
    f('host', 'Adresse (nom ou IP)', 'mac-build.local'), f('admin_user', 'Ton compte administrateur sur la machine', 'alice'), f('user', 'Utilisateur sans droits à créer', 'agent', 'agent'),
    f('ssh_port', 'Port SSH', '22', '22'), f('caps', 'Capacités (séparées par des virgules)', 'build, qa'), f('max_parallel', 'Runs en parallèle', '2', '2'),
    h('button', { class: 'primary', id: 'nn-go', text: 'Ajouter et préparer', onclick: async () => {
      const isLocal = !!(local && $('#nn-local').checked);
      const body = { id: val('id'), caps: val('caps').split(',').map((x) => x.trim()).filter(Boolean), max_parallel: Number(val('max_parallel') || 2), local: isLocal };
      if (!isLocal) Object.assign(body, { host: val('host'), admin_user: val('admin_user'), user: val('user') || 'agent', ssh_port: Number(val('ssh_port') || 22) });
      const r = await act(() => api('/api/setup/nodes', 'POST', body), 'Machine ajoutée (en pause jusqu\'à la fin de l\'installation).');
      if (r) { for (const k of Object.keys(S.drafts)) if (k.startsWith('nn:')) delete S.drafts[k]; S.setup[body.id] = r; openDrawer({ type: 'setup', node: body.id }); }
    } }));
}
export { logLine };
