// VM Docker partagée (page Infrastructure): les conteneurs des agents par workflow, le nettoyeur, l'accès des machines de dev.
import { S, h, api, toast, confirmDialog, ago } from './core.js';
import { icon } from './flow.js';

const D = () => (S.docker ||= { at: 0, hosts: {}, clients: {}, errors: {}, log: {}, open: {}, busy: '' });
const isDockerVm = (n) => (n.caps || []).length > 0 && n.caps.every((c) => c === 'docker');

export async function loadDocker(force = false) {
  const d = D(); if (!force && Date.now() - d.at < 15000) return;
  d.at = Date.now();
  const nodes = S.state.nodes || [];
  await Promise.all([
    ...nodes.filter((n) => (n.caps || []).includes('docker')).map(async (n) => { try { d.hosts[n.id] = await api(`/api/docker/${n.id}/stacks`); delete d.errors[n.id]; } catch (e) { d.errors[n.id] = e.message; delete d.hosts[n.id]; } }),
    ...(nodes.some((n) => (n.caps || []).includes('docker')) ? nodes.filter((n) => !isDockerVm(n)).map(async (n) => { try { d.clients[n.id] = await api(`/api/docker/${n.id}/client`); } catch (e) { d.clients[n.id] = { error: e.message }; } }) : []),
  ]);
}
export const dockerSig = () => { const d = D(); return [d.at, d.busy, d.open, d.log]; };

async function act(key, fn, ok) {
  const d = D(); if (d.busy) return; d.busy = key; S.hooks.render();
  try { await fn(); if (ok) toast(ok); } catch (e) { toast(e.message); } finally { d.busy = ''; await loadDocker(true); S.hooks.render(); }
}
const age = (sec) => { const s = Math.max(0, Math.floor(Date.now() / 1000 - sec)); return s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} j`; };

function stackCard(hostId, st) {
  const d = D();
  const pipe = st.kind === 'pipeline';
  return h('div', { class: `dk-stack${st.active ? ' on' : ''}`, 'data-owner': st.owner },
    h('div', { class: 'dk-sh' },
      h('span', { class: `pill ${st.active ? 'ok' : st.kind === 'keep' ? '' : 'wait'}`, text: st.active ? 'utilisé' : st.kind === 'keep' ? 'gardé' : 'plus utilisé' }),
      pipe ? h('button', { class: 'link', title: 'Ouvrir ce lancement', text: st.label, onclick: () => { S.tab = 'canvas'; S.runId = st.owner; S.snap = null; S.hooks.render(); } }) : h('b', { text: st.label }),
      h('span', { class: 'grow' }),
      st.kind !== 'keep' && st.kind !== 'orphan' ? h('button', { class: 'ghost sm', text: 'Arrêter et supprimer', disabled: !!d.busy, onclick: async () => {
        if (await confirmDialog({ title: `Supprimer les conteneurs de ${st.label} ?`, text: `${st.containers.length} conteneur(s) arrêtés et supprimés sur ${hostId}, avec les réseaux et volumes de leur pile. ${st.active ? 'Un agent s\'en sert encore : il pourra les relancer.' : ''}`, ok: 'Supprimer', danger: true }))
          act(`stop:${st.owner}`, () => api(`/api/docker/${hostId}/stop`, 'POST', { owner: st.owner }), 'Conteneurs supprimés.');
      } }) : null),
    h('div', { class: 'dk-cs' }, st.containers.map((c) => h('div', { class: 'dk-c' },
      h('span', { class: `cc-dot ${c.state === 'running' ? 'running' : 'done'}`, text: '●' }),
      h('span', { class: 'mono', text: c.browser ? 'navigateur de test' : c.service || c.name }), h('span', { class: 'muted', text: c.browser ? `session ${c.browser}` : c.image }),
      c.browser && c.state === 'running' ? h('button', { class: 'ghost sm', text: 'Voir', title: 'Le navigateur de cet agent, en direct', onclick: () => openBrowserView(c.browser, c.browser) }) : null,
      c.ports && c.ports.length ? h('span', { class: 'muted mono', text: c.ports.slice(0, 3).join(' ') }) : null,
      h('span', { class: 'grow' }), h('span', { class: 'muted sm', text: `${c.state === 'running' ? 'en marche' : c.state} · ${age(c.created)}` })))));
}

function hostCard(n) {
  const d = D(); const v = d.hosts[n.id]; const err = d.errors[n.id];
  const last = v && v.last;
  const removed = last && last.removed ? last.removed.reduce((a, g) => a + (g.containers || []).length, 0) : 0;
  return h('div', { class: 'dk-host', 'data-docker': n.id },
    h('div', { class: 'mc-h' }, h('span', { class: `mc-ic ${v && !err ? 'ok' : 'bad'}` }, icon('box')),
      h('div', {}, h('b', { class: 'nm', text: n.id }), h('div', { class: 'muted sm', text: v ? `Docker ${v.status.docker} · compose ${v.status.compose} · ${v.status.running} conteneur(s) en marche` : err || 'chargement…' })),
      h('span', { class: 'grow' }),
      h('button', { class: 'ghost sm', id: `dk-reap-${n.id}`, text: d.busy === `reap:${n.id}` ? 'Nettoyage…' : 'Nettoyer maintenant', disabled: !!d.busy || !v, onclick: () => act(`reap:${n.id}`, async () => { const r = await api(`/api/docker/${n.id}/reap`, 'POST'); toast(r.removed.length ? `${r.removed.reduce((a, g) => a + g.containers.length, 0)} conteneur(s) supprimé(s).` : 'Rien à supprimer : tout est utilisé.'); }) }),
      h('button', { class: 'ghost sm', text: d.open[n.id] ? 'Masquer le journal' : 'Journal du nettoyeur', disabled: !v, onclick: async () => { d.open[n.id] = !d.open[n.id]; if (d.open[n.id]) { try { d.log[n.id] = await api(`/api/docker/${n.id}/log`); } catch (e) { d.log[n.id] = [e.message]; } } S.hooks.render(); } })),
    h('p', { class: 'hint', text: `Le hub envoie chaque minute la liste des workflows en cours. Un conteneur dont plus aucun agent ne se sert est arrêté puis supprimé après ${v ? Math.round(v.grace / 60) : 5} min (avec le réseau et les volumes de sa pile).${last ? ` Dernier passage ${ago(last.at)}${last.ok ? `${removed ? ` : ${removed} supprimé(s)` : ' : rien à supprimer'}` : ` : échec (${last.error})`}.` : ''}` }),
    d.open[n.id] ? h('pre', { class: 'dk-log mono', text: (d.log[n.id] || []).slice(-60).join('\n') || 'Journal vide : rien n\'a encore été supprimé.' }) : null,
    v ? (v.stacks.length ? h('div', { class: 'dk-stacks' }, v.stacks.map((st) => stackCard(n.id, st))) : h('div', { class: 'muted sm', text: 'Aucun conteneur sur cette VM.' })) : null);
}

function clientRow(n, host) {
  const d = D(); const c = d.clients[n.id];
  const st = !c ? ['', 'vérification…'] : c.error ? ['bad', c.error] : c.cli === 'absent' ? ['bad', 'docker (le client) n\'est pas installé sur cette machine'] : !c.configured ? ['', 'pas d\'accès'] : c.reach === 'ok' ? ['ok', `accès à ${c.host} (Docker ${c.server})`] : ['bad', `configuré, mais la VM ne répond pas${c.error ? ` : ${c.error}` : ''}`];
  return h('div', { class: 'gh-row', 'data-docker-client': n.id }, h('div', { class: 'gh-h' }, h('span', { class: `dot ${st[0]}` }), h('b', { text: n.id }), h('span', { class: `gh-st ${st[0] === 'bad' ? 'bad' : 'muted'}`, text: st[1] }), h('span', { class: 'grow' }),
    c && c.configured
      ? h('button', { class: 'ghost', text: 'Retirer l\'accès', disabled: !!d.busy, onclick: async () => { if (await confirmDialog({ title: `Retirer l'accès Docker de ${n.id} ?`, text: `Les agents de ${n.id} ne pourront plus lancer de conteneurs sur ${host.id}.`, ok: 'Retirer', danger: true })) act(`revoke:${n.id}`, () => api(`/api/docker/${n.id}/revoke`, 'POST'), 'Accès retiré.'); } })
      : h('button', { class: 'primary', 'data-docker-grant': n.id, text: d.busy === `grant:${n.id}` ? 'Configuration…' : 'Donner l\'accès', disabled: !!d.busy || !c || c.cli === 'absent', title: c && c.cli === 'absent' ? 'Installe d\'abord le client docker sur cette machine (ex. apt-get install docker-cli ou docker.io)' : '', onclick: () => act(`grant:${n.id}`, () => api(`/api/docker/${n.id}/grant`, 'POST'), `Accès Docker donné à ${n.id}.`) })));
}

/** Section de la page Infrastructure. */
export function dockerSection() {
  const nodes = S.state.nodes || []; const hosts = nodes.filter((n) => (n.caps || []).includes('docker'));
  if (!hosts.length) return [h('h3', { class: 'sec', text: 'VM Docker' }), h('p', { class: 'hint', text: 'Aucune VM Docker. Ajoute une machine avec la seule capacité « docker » (page Machines) : les agents de dev y lanceront leurs conteneurs (docker compose), et le hub les supprimera quand plus aucun agent ne s\'en sert.' })];
  const devs = nodes.filter((n) => !isDockerVm(n));
  return [h('h3', { class: 'sec', text: `VM Docker · ${hosts.length}` }),
    h('div', { class: 'dk' }, hosts.map(hostCard),
      devs.length ? h('div', { class: 'gh dk-access' }, h('div', { class: 'gh-head' }, icon('server'), h('h3', { text: 'Accès des machines de dev' })),
        h('p', { class: 'hint', text: `Chaque machine reçoit sa propre clé, que ${hosts[0].id} n'accepte que pour Docker (aucun shell). La machine vérifie l'empreinte de la VM confirmée dans le hub. Ajoute « Bash(docker *) » aux outils des étapes qui en ont besoin.` }),
        h('div', { class: 'gh-rows' }, devs.map((n) => clientRow(n, hosts[0])))) : null)];
}

/** Navigateur de test d'une session, en direct (page de visionnage du conteneur, relayée par le hub sur 127.0.0.1). */
export async function openBrowserView(runId, label) {
  let r; try { r = await api(`/api/runs/${runId}/browser`, 'POST'); } catch (e) { toast(e.message.includes('pas de navigateur') ? 'Le navigateur de test démarre avec l\'agent : il n\'est pas encore prêt.' : e.message); return; }
  const old = document.getElementById('bview'); if (old) old.remove();
  const prev = document.activeElement;
  const frame = h('iframe', { id: 'bview-frame', src: r.url, title: `Navigateur de test · ${label}`, allow: 'clipboard-read; clipboard-write' });
  const close = () => { el.remove(); document.removeEventListener('keydown', key, true); if (prev && prev.focus) prev.focus(); };
  const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const el = h('div', { class: 'bview', id: 'bview', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Navigateur de test · ${label}` },
    h('div', { class: 'bv-box' },
      h('div', { class: 'bv-h' }, icon('globe', 'sm'), h('b', { text: 'Navigateur de test' }), h('span', { class: 'muted', text: `${label} · ${r.host}` }), h('span', { class: 'grow' }),
        h('button', { class: 'ghost sm', text: 'Ouvrir dans un onglet', onclick: () => window.open(r.url, '_blank', 'noopener') }),
        h('button', { class: 'ghost sm', id: 'bview-x', text: 'Fermer', onclick: close })),
      frame,
      h('p', { class: 'hint', text: 'Ce que l\'agent voit, en direct. « Prendre la main » (en haut à droite) te laisse cliquer et taper dans ce navigateur : l\'agent s\'en sert aussi, évite de le gêner pendant qu\'il travaille.' })));
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  document.body.append(el); document.addEventListener('keydown', key, true); el.querySelector('#bview-x').focus();
}
