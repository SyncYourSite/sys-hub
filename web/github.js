// Comptes GitHub (page Connexions). Le HUB: un jeton à lecture seule, gardé par le hub, pour lister tes dépôts dans
// « Ajouter un projet ». Les MACHINES: connexion par code (comme pour Claude) ou jeton collé; ce jeton reste sur la
// machine (le hub ne le garde pas) et sert aux agents pour cloner et pousser.
import { S, $, h, fill, api, toast, confirmDialog } from './core.js';
import { icon } from './flow.js';

const G = () => (S.gh ||= { st: {}, at: 0, busy: {}, repos: {}, tokOpen: false, timer: null, hub: null, hubBusy: false });

/** L'encadré, placé en tête de la page Connexions (rempli ensuite, sans bloquer la page). */
export function githubBox() { const el = h('section', { class: 'gh', id: 'gh-box' }); queueMicrotask(() => { draw(); load(); }); return el; }

export async function load(force = false) {
  const g = G(); if (!force && Date.now() - g.at < 4000) { draw(); return; }
  g.at = Date.now();
  try { g.hub = await api('/api/github-hub'); } catch (e) { g.hub = { connected: false, error: e.message }; }
  await Promise.all((S.state.nodes || []).map(async (n) => { try { g.st[n.id] = await api(`/api/github/${n.id}`); } catch (e) { g.st[n.id] = { node: n.id, installed: false, logged: false, error: e.message }; } }));
  draw();
  // une connexion par code est en cours: on suit jusqu'à ta confirmation sur github.com
  clearTimeout(g.timer);
  if (Object.values(g.st).some((s) => s.flow && ['starting', 'code'].includes(s.flow.phase))) g.timer = setTimeout(() => { if (S.tab === 'mcp' && $('#gh-box')) load(true); }, 2500);
}

async function busy(id, fn) { const g = G(); if (g.busy[id]) return; g.busy[id] = true; draw(); try { await fn(); } catch (e) { toast(`GitHub (${id}) : ${e.message}`); } finally { g.busy[id] = false; await load(true); } }

function row(n) {
  const g = G(); const s = g.st[n.id]; const b = !!g.busy[n.id]; const f = s && s.flow;
  const state = !s ? ['', 'vérification…'] : s.logged ? ['ok', `connecté : ${s.login || '?'}`] : s.error ? ['bad', s.error] : ['', s.installed ? 'pas connecté' : 'pas connecté (gh sera installé à la connexion)'];
  const actions = s && s.logged
    ? [h('button', { class: 'ghost', text: 'Ses dépôts', disabled: b, onclick: () => busy(n.id, async () => { g.repos[n.id] = await api(`/api/github/${n.id}/repos`); }) }),
      h('button', { class: 'ghost', text: 'Déconnecter', disabled: b, onclick: async () => {
        if (await confirmDialog({ title: `Déconnecter GitHub de ${n.id} ?`, text: 'Le jeton est supprimé de la machine. Les agents de cette machine ne pourront plus cloner ni pousser avec ce compte.', ok: 'Déconnecter', danger: true })) busy(n.id, () => api(`/api/github/${n.id}/logout`, 'POST', {}));
      } })]
    : [h('button', { class: 'primary', 'data-gh-login': n.id, text: 'Se connecter avec GitHub', disabled: b || (f && ['starting', 'code'].includes(f.phase)), onclick: () => busy(n.id, async () => { const r = await api(`/api/github/${n.id}/login`, 'POST', {}); if (r.phase === 'failed') throw new Error(r.error || 'échec'); }) })];
  let flow = null;
  if (f && f.phase === 'code' && !(s && s.logged)) {
    flow = h('div', { class: 'gh-flow', 'data-gh-flow': n.id },
      h('div', { class: 'gh-step' }, h('span', { class: 'gnum', text: '1' }), h('span', { text: 'Copie ce code :' }), h('code', { class: 'gh-code', text: f.code }),
        h('button', { class: 'ghost', text: 'Copier', onclick: () => navigator.clipboard.writeText(f.code).then(() => toast('Code copié.'), () => toast('Copie impossible : sélectionne le code.')) })),
      h('div', { class: 'gh-step' }, h('span', { class: 'gnum', text: '2' }), h('span', { text: 'Ouvre ' }), h('a', { href: f.url, target: '_blank', rel: 'noopener noreferrer', text: 'github.com/login/device ↗' }), h('span', { text: ', colle le code et autorise.' })),
      h('div', { class: 'gh-step' }, h('span', { class: 'gnum', text: '3' }), h('span', { class: 'muted', text: 'Le hub attend ta confirmation (le code expire au bout de 15 minutes)…' }),
        h('button', { class: 'ghost', text: 'Annuler', onclick: () => busy(n.id, () => api(`/api/github/${n.id}/login`, 'DELETE')) })));
  } else if (f && f.phase === 'failed') flow = h('div', { class: 'bad gh-err', text: `Connexion non terminée : ${f.error || ''}` });
  else if (f && f.phase === 'done' && s && s.logged) flow = null;
  const repos = g.repos[n.id];
  return h('div', { class: 'gh-row', 'data-gh-node': n.id },
    h('div', { class: 'gh-h' }, h('span', { class: `dot ${state[0]}` }), h('b', { text: n.id }), h('span', { class: `gh-st ${state[0] === 'bad' ? 'bad' : 'muted'}`, text: state[1] }),
      s && s.logged && s.scopes ? h('span', { class: 'muted gh-scopes', text: `accès : ${s.scopes}` }) : s && s.logged ? h('span', { class: 'muted gh-scopes', text: 'jeton à accès limité' }) : null,
      h('span', { class: 'grow' }), actions),
    flow,
    repos ? h('div', { class: 'gh-repos' }, repos.length ? repos.slice(0, 30).map((r) => h('span', { class: 'chip', title: r.description || '', text: `${r.nameWithOwner}${r.isPrivate ? ' · privé' : ''}` })) : h('span', { class: 'muted', text: 'Aucun dépôt.' }),
      repos.length > 30 ? h('span', { class: 'muted', text: `… et ${repos.length - 30} autres` }) : null) : null);
}

// Compte GitHub du HUB: un jeton à lecture seule, pour lister tes dépôts dans « Ajouter un projet » sans machine connectée.
function hubBox() {
  const g = G(); const st = g.hub; const b = g.hubBusy;
  const run = async (fn) => { if (g.hubBusy) return; g.hubBusy = true; draw(); try { await fn(); } catch (e) { toast(`GitHub (hub) : ${e.message}`); } finally { g.hubBusy = false; await load(true); } };
  if (st && st.connected) {
    return h('div', { class: 'ghh', id: 'gh-hub' },
      h('div', { class: 'ghh-h' }, h('span', { class: 'dot ok' }), h('b', { text: 'Hub' }), h('span', { class: 'muted', text: `connecté : ${st.login}${st.name ? ` (${st.name})` : ''}` }),
        h('span', { class: 'chip', text: st.kind === 'fine-grained' ? 'jeton fine-grained' : st.kind === 'classic' ? 'jeton classique' : 'jeton' }),
        st.expires ? h('span', { class: 'muted', text: `expire le ${st.expires.slice(0, 10)}` }) : null,
        h('span', { class: 'grow' }),
        h('button', { class: 'ghost', id: 'gh-hub-repos', text: 'Ses dépôts', disabled: b, onclick: () => run(async () => { g.repos.hub = await api('/api/github-hub/repos?refresh=1'); }) }),
        h('button', { class: 'ghost', id: 'gh-hub-off', text: 'Déconnecter', disabled: b, onclick: async () => {
          if (await confirmDialog({ title: 'Déconnecter GitHub du hub ?', text: 'Le jeton est effacé du hub. « Ajouter un projet » ne listera plus tes dépôts (sauf via une machine connectée). Pense à révoquer le jeton sur github.com.', ok: 'Déconnecter', danger: true })) run(() => api('/api/github-hub', 'DELETE'));
        } })),
      st.warning ? h('div', { class: 'ghh-warn', text: st.warning }) : null,
      st.error ? h('div', { class: 'bad', text: st.error }) : null,
      g.repos.hub ? h('div', { class: 'gh-repos' }, g.repos.hub.length ? g.repos.hub.slice(0, 30).map((r) => h('span', { class: 'chip', title: r.description || '', text: `${r.nameWithOwner}${r.isPrivate ? ' · privé' : ''}` })) : h('span', { class: 'muted', text: 'Aucun dépôt.' }),
        g.repos.hub.length > 30 ? h('span', { class: 'muted', text: `… et ${g.repos.hub.length - 30} autres` }) : null) : null);
  }
  const tok = h('input', { type: 'password', id: 'gh-hub-token', placeholder: 'github_pat_…', autocomplete: 'off', spellcheck: 'false' });
  return h('div', { class: 'ghh', id: 'gh-hub' },
    h('div', { class: 'ghh-h' }, h('span', { class: 'dot' }), h('b', { text: 'Hub' }), h('span', { class: 'muted', text: 'pas connecté' })),
    h('p', { class: 'hint', text: 'Pour choisir tes dépôts dans « Ajouter un projet ». Colle un jeton fine-grained à lecture seule (GitHub → Settings → Developer settings → Fine-grained tokens, permission Metadata en lecture). Le hub le garde dans ses données, ne le renvoie jamais à la page et ne le donne à aucune machine.' }),
    st && st.error ? h('div', { class: 'bad', text: st.error }) : null,
    h('div', { class: 'row' }, tok, h('button', { class: 'primary', id: 'gh-hub-connect', text: 'Connecter le hub', disabled: b, onclick: () => {
      const v = tok.value.trim(); if (!v) { toast('Colle d\'abord le jeton.'); return; }
      tok.value = ''; run(async () => { const r = await api('/api/github-hub', 'POST', { token: v }); toast(`Compte GitHub ${r.login} connecté au hub.`); });
    } })));
}

function draw() {
  const el = $('#gh-box'); if (!el) return; const g = G();
  const nodes = S.state.nodes || [];
  const tok = h('input', { type: 'password', id: 'gh-token', placeholder: 'github_pat_…', autocomplete: 'off', spellcheck: 'false' });
  const where = h('select', { id: 'gh-token-node' }, h('option', { value: '*', text: 'toutes les machines' }), nodes.map((n) => h('option', { value: n.id, text: n.id })));
  const sendTok = async () => {
    const v = tok.value.trim(); if (!v) { toast('Colle d\'abord le jeton.'); return; }
    const ids = where.value === '*' ? nodes.map((n) => n.id) : [where.value];
    tok.value = '';
    for (const id of ids) await busy(id, async () => { const r = await api(`/api/github/${id}/token`, 'POST', { token: v }); toast(`GitHub connecté sur ${id}${r.login ? ` (${r.login})` : ''}.`); });
  };
  fill(el,
    h('div', { class: 'gh-head' }, icon('repo'), h('h3', { text: 'Compte GitHub' }), h('span', { class: 'grow' }),
      h('button', { class: 'ghost', id: 'gh-token-toggle', text: g.tokOpen ? 'Masquer' : 'Coller un jeton plutôt', onclick: () => { g.tokOpen = !g.tokOpen; draw(); } })),
    h('p', { class: 'hint', text: 'Deux usages séparés. Le hub : un jeton à lecture seule pour lister tes dépôts dans « Ajouter un projet ». Les machines : les agents clonent et poussent avec le compte connecté sur chacune (git en https) ; ce jeton-là reste sur la machine, le hub ne le garde pas.' }),
    hubBox(),
    h('div', { class: 'gh-rows' }, nodes.map(row)),
    g.tokOpen ? h('div', { class: 'gh-tok' },
      h('p', { class: 'hint', text: 'Conseillé : un jeton « fine-grained » limité aux dépôts du projet (droits Contents et Pull requests en lecture/écriture), créé dans GitHub → Settings → Developer settings. Il est transmis directement à la machine.' }),
      h('div', { class: 'row' }, tok, where, h('button', { class: 'primary', id: 'gh-token-send', text: 'Connecter', onclick: sendTok }))) : null,
    h('p', { class: 'hint gh-warn', text: 'Les agents d\'une machine agissent avec le compte connecté (ils tournent sous le même utilisateur) : la connexion par code donne accès à tous tes dépôts, un jeton fine-grained limite aux dépôts choisis.' }));
}

/** Pour « Ajouter un projet »: les dépôts du compte GitHub connecté (sur la première machine qui l'est). */
export async function connectedRepos() {
  try { const st = await api('/api/github-hub'); if (st.connected) return { node: 'hub', login: st.login, repos: await api('/api/github-hub/repos') }; } catch { /* les machines ensuite */ }
  for (const n of S.state.nodes || []) {
    try { const s = await api(`/api/github/${n.id}`); if (s.logged) return { node: n.id, login: s.login, repos: await api(`/api/github/${n.id}/repos`) }; } catch { /* machine suivante */ }
  }
  return null;
}
