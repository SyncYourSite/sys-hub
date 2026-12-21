// VM Docker partagée (page Infrastructure): les conteneurs des agents par workflow, le nettoyeur, l'accès des machines de dev.
import { S, h, api, toast, confirmDialog, ago } from './core.js';
import { icon } from './flow.js';

const D = () => (S.docker ||= { at: 0, hosts: {}, clients: {}, errors: {}, log: {}, open: {}, busy: '', live: {}, watchAt: 0, watchOk: {}, pick: {} });
const isDockerVm = (n) => (n.caps || []).length > 0 && n.caps.every((c) => c === 'docker');

export async function loadDocker(force = false) {
  const d = D(); watchLive();
  if (!force && Date.now() - d.at < 15000) return;
  d.at = Date.now();
  const nodes = S.state.nodes || [];
  await Promise.all([
    ...nodes.filter((n) => (n.caps || []).includes('docker')).map(async (n) => { try { d.hosts[n.id] = await api(`/api/docker/${n.id}/stacks`); delete d.errors[n.id]; } catch (e) { d.errors[n.id] = e.message; delete d.hosts[n.id]; } }),
    ...(nodes.some((n) => (n.caps || []).includes('docker')) ? nodes.filter((n) => !isDockerVm(n)).map(async (n) => { try { d.clients[n.id] = await api(`/api/docker/${n.id}/client`); } catch (e) { d.clients[n.id] = { error: e.message }; } }) : []),
  ]);
}
/** Colonne de gauche: la liste des conteneurs de chaque VM Docker, rechargée au plus toutes les 30 s (page visible). Vrai si
 *  elle vient d'être rechargée. La page Infrastructure garde son propre rechargement (loadDocker), plus fréquent. */
export async function loadSideStacks() {
  const d = D(); const nodes = ((S.state && S.state.nodes) || []).filter((n) => (n.caps || []).includes('docker'));
  if (!nodes.length || document.visibilityState === 'hidden' || Date.now() - Math.max(d.at, d.sideAt || 0) < 30000) return false;
  d.sideAt = Date.now();
  await Promise.all(nodes.map(async (n) => { try { d.hosts[n.id] = await api(`/api/docker/${n.id}/stacks`); delete d.errors[n.id]; } catch (e) { d.errors[n.id] = e.message; delete d.hosts[n.id]; } }));
  return true;
}
/** Les conteneurs en marche d'une VM Docker, avec leur pile (workflow, session, gardé…); null si la liste n'est pas encore lue. */
export function runningContainers(nodeId) {
  const v = D().hosts[nodeId]; if (!v) return null;
  return v.stacks.flatMap((st) => st.containers.filter((c) => c.state === 'running').map((c) => ({ ...c, stack: st })));
}
export const dockerSig = () => { const d = D(); return [d.at, d.busy, d.open, d.log, d.pick, Object.entries(d.live).map(([k, l]) => [k, (l.events || []).length, ((l.events || [])[0] || {}).time])]; };

// ---------- direct: tant que la page Infrastructure est ouverte, le hub garde un flux vers chaque VM Docker ----------
function watchLive() {
  const d = D(); if (S.tab !== 'infra' || Date.now() - d.watchAt < 20000) return;
  d.watchAt = Date.now();
  for (const n of (S.state.nodes || []).filter((x) => (x.caps || []).includes('docker'))) {
    api(`/api/docker/${n.id}/watch`, 'POST').then((r) => {
      d.watchOk[n.id] = Date.now();
      if (r && r.live) { const L = (d.live[n.id] ||= { events: [], stats: [], at: 0 }); if (!L.events.length) L.events = r.live.events || []; if (!L.at && r.live.stats) { L.stats = r.live.stats; L.at = r.live.at; } }
    }).catch(() => { delete d.watchOk[n.id]; });
  }
}
/** Événement « docker-live » du hub: un conteneur a changé (la liste se recharge), ou nouvelles mesures (peintes sur place). */
export function onDockerLive(p) {
  const d = D(); if (!p || !p.host) return;
  const L = (d.live[p.host] ||= { events: [], stats: [], at: 0 });
  if (p.event) {
    L.events = [p.event, ...(L.events || [])].slice(0, 30);
    clearTimeout(d.evT); d.evT = setTimeout(async () => { await loadDocker(true); if (S.tab === 'infra') S.hooks.render(); }, 400);
  }
  if (p.stats) { L.stats = p.stats; L.at = Date.now(); paintStats(p.host); }
}
const UNITS = { KiB: 'Kio', MiB: 'Mio', GiB: 'Gio', kB: 'ko', MB: 'Mo', GB: 'Go', B: 'o' };
const fr = (s) => String(s || '').replace(/(\d)\.(\d)/g, '$1,$2').replace(/([\d,]+)\s*(KiB|MiB|GiB|kB|MB|GB|B)\b/g, (_, n, u) => `${n} ${UNITS[u]}`).replace(/([\d,]+)%/g, '$1 %');
const statOf = (host, name) => { const L = D().live[host]; return L && Date.now() - L.at < 10000 ? (L.stats || []).find((s) => s.name === name) : null; };
const statText = (s) => (s ? `${fr(s.cpu)} CPU · ${fr(s.mem.split(' / ')[0])}` : '');
const statTitle = (s) => (s ? `Processeur ${fr(s.cpu)} · mémoire ${fr(s.mem)} (${fr(s.memp)}) · réseau entrée / sortie ${fr(s.net)} · ${s.pids} processus` : '');
const toMiB = (m) => { const x = /([\d.]+)\s*(KiB|MiB|GiB|kB|MB|GB|B)/.exec(m || ''); if (!x) return 0; const v = parseFloat(x[1]); return { KiB: v / 1024, kB: v / 1024, MiB: v, MB: v, GiB: v * 1024, GB: v * 1024, B: v / 1048576 }[x[2]] || 0; };
function liveBadge(host) {
  const d = D(); const L = d.live[host]; const on = d.watchOk[host] && Date.now() - d.watchOk[host] < 45000;
  const fresh = L && Date.now() - L.at < 10000 && (L.stats || []).length;
  const cpu = fresh ? L.stats.reduce((a, s) => a + (parseFloat(s.cpu) || 0), 0) : 0;
  const mem = fresh ? L.stats.reduce((a, s) => a + toMiB(s.mem), 0) : 0;
  return h('span', { class: `dk-live${on ? ' on' : ''}`, title: on ? 'Mis à jour en direct : conteneurs qui démarrent ou s\'arrêtent, et mesures chaque seconde' : 'Pas de flux en direct pour l\'instant (la liste se recharge toutes les 15 s)' },
    h('span', { class: 'dk-pulse' }), on ? (fresh ? `en direct · ${fr(cpu.toFixed(1))} % CPU · ${fr(mem >= 1024 ? `${(mem / 1024).toFixed(2)} Gio` : `${Math.round(mem)} Mio`)}` : 'en direct') : 'connexion…');
}
function paintStats(host) {
  const card = document.querySelector(`[data-docker="${host}"]`); if (!card) return;
  card.querySelectorAll('[data-ctr]').forEach((el) => { const s = statOf(host, el.dataset.ctr); const t = el.querySelector('.dk-st'); if (t) { t.textContent = statText(s); t.title = statTitle(s); } });
  const b = card.querySelector('.dk-live'); if (b) b.replaceWith(liveBadge(host));
}
const EV = { create: ['', 'créé'], start: ['ok', 'démarré'], die: ['wait', 'arrêté'], destroy: ['', 'supprimé'], pause: ['wait', 'en pause'], unpause: ['ok', 'repris'], oom: ['bad', 'mémoire épuisée'] };
function evLine(ev) {
  const hs = /^health_status: (\w+)/.exec(ev.action || '');
  const [tone, label] = hs ? [hs[1] === 'healthy' ? 'ok' : 'bad', hs[1] === 'healthy' ? 'en bonne santé' : `santé : ${hs[1]}`] : EV[ev.action] || ['', ev.action];
  const t = new Date((ev.time || 0) * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return h('div', { class: 'dk-evl' }, h('span', { class: 'muted mono', text: t }), h('span', { class: `dk-evk ${tone}`, text: ev.action === 'die' && ev.exit && ev.exit !== '0' ? `${label} (code ${ev.exit})` : label }), h('span', { class: 'mono', text: ev.name }));
}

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
    h('div', { class: 'dk-cs' }, st.containers.map((c) => h('div', { class: 'dk-c', 'data-ctr': c.name },
      h('span', { class: `cc-dot ${c.state === 'running' ? 'running' : 'done'}`, text: '●' }),
      h('span', { class: 'mono', text: c.browser ? 'navigateur de test' : c.service || c.name }), h('span', { class: 'muted', text: c.browser ? `session ${c.browser}` : c.image }),
      c.browser && c.state === 'running' ? h('button', { class: 'ghost sm', text: 'Voir', title: 'Le navigateur de cet agent, en direct', onclick: () => openBrowserView(c.browser, c.browser) }) : null,
      c.ports && c.ports.length ? h('span', { class: 'muted mono', text: c.ports.slice(0, 3).join(' ') }) : null,
      h('span', { class: 'grow' }), h('span', { class: 'muted sm mono dk-st', text: statText(statOf(hostId, c.name)), title: statTitle(statOf(hostId, c.name)) }),
      h('span', { class: 'muted sm', text: `${c.state === 'running' ? 'en marche' : c.state} · ${age(c.created)}` })))));
}

function hostCard(n) {
  const d = D(); const v = d.hosts[n.id]; const err = d.errors[n.id];
  const last = v && v.last;
  const removed = last && last.removed ? last.removed.reduce((a, g) => a + (g.containers || []).length, 0) : 0;
  return h('div', { class: 'dk-host', 'data-docker': n.id },
    h('div', { class: 'mc-h' }, h('span', { class: `mc-ic ${v && !err ? 'ok' : 'bad'}` }, icon('box')),
      h('div', {}, h('b', { class: 'nm', text: n.id }), h('div', { class: 'muted sm', text: v ? `Docker ${v.status.docker} · compose ${String(v.status.compose).replace(/[+~-].*$/, '')} · ${v.status.running} conteneur(s) en marche` : err || 'chargement…' })),
      h('span', { class: 'grow' }), liveBadge(n.id),
      h('button', { class: 'ghost sm', id: `dk-reap-${n.id}`, text: d.busy === `reap:${n.id}` ? 'Nettoyage…' : 'Nettoyer maintenant', disabled: !!d.busy || !v, onclick: () => act(`reap:${n.id}`, async () => { const r = await api(`/api/docker/${n.id}/reap`, 'POST'); toast(r.removed.length ? `${r.removed.reduce((a, g) => a + g.containers.length, 0)} conteneur(s) supprimé(s).` : 'Rien à supprimer : tout est utilisé.'); }) }),
      h('button', { class: 'ghost sm', text: d.open[n.id] ? 'Masquer le journal' : 'Journal du nettoyeur', disabled: !v, onclick: async () => { d.open[n.id] = !d.open[n.id]; if (d.open[n.id]) { try { d.log[n.id] = await api(`/api/docker/${n.id}/log`); } catch (e) { d.log[n.id] = [e.message]; } } S.hooks.render(); } })),
    h('p', { class: 'hint', text: `Le hub envoie chaque minute la liste des workflows en cours. Un conteneur dont plus aucun agent ne se sert est arrêté puis supprimé après ${v ? Math.round(v.grace / 60) : 5} min (avec le réseau et les volumes de sa pile).${last ? ` Dernier passage ${ago(last.at)}${last.ok ? `${removed ? ` : ${removed} supprimé(s)` : ' : rien à supprimer'}` : ` : échec (${last.error})`}.` : ''}` }),
    (d.live[n.id] && d.live[n.id].events.length) ? h('div', { class: 'dk-ev' }, h('div', { class: 'muted sm', text: 'Derniers changements, en direct' }), d.live[n.id].events.slice(0, 5).map(evLine)) : null,
    d.open[n.id] ? h('pre', { class: 'dk-log mono', text: (d.log[n.id] || []).slice(-60).join('\n') || 'Journal vide : rien n\'a encore été supprimé.' }) : null,
    v ? (v.stacks.length ? h('div', { class: 'dk-stacks' }, v.stacks.map((st) => stackCard(n.id, st))) : h('div', { class: 'muted sm', text: 'Aucun conteneur sur cette VM.' })) : null);
}

/** Les machines d'agents qui lancent leurs conteneurs sur cette VM Docker (d'après ce qu'elles disent). */
const usersOf = (vm) => Object.entries(D().clients).filter(([, c]) => c && c.configured && c.vm === vm).map(([id]) => id).sort();
/** Accès d'une machine à sa VM Docker. Plusieurs VM: elle en choisit une (celle déjà donnée, sinon celle à la même adresse
 *  qu'elle, sinon la 1re); en changer retire l'accès à l'ancienne. */
function clientRow(n, hosts) {
  const d = D(); const c = d.clients[n.id]; const many = hosts.length > 1;
  const cur = c && c.configured ? c.vm : null;
  const near = hosts.find((x) => x.host && x.host === n.host);
  const pick = hosts.find((x) => x.id === d.pick[n.id]) || hosts.find((x) => x.id === cur) || near || hosts[0];
  const host = hosts.find((x) => x.id === cur) || pick;
  const give = () => act(`grant:${n.id}`, async () => { await api(`/api/docker/${n.id}/grant`, 'POST', { host: pick.id }); delete d.pick[n.id]; S.pconfAt = {}; }, `${n.id} lance maintenant ses conteneurs sur ${pick.id}.`);
  const vmSel = many && c && !c.error ? h('select', { 'data-docker-vm': n.id, 'aria-label': `VM Docker de ${n.id}`, title: 'Où les agents de cette machine lancent leurs conteneurs', disabled: !!d.busy,
    onchange: (e) => { d.pick[n.id] = e.target.value; S.hooks.render(); } }, hosts.map((x) => h('option', { value: x.id, text: x.id, selected: x.id === pick.id }))) : null;
  const st = !c ? ['', 'vérification…'] : c.error ? ['bad', c.error] : c.cli === 'absent' ? ['', 'pas d\'accès (le client docker sera installé)'] : !c.configured ? ['', 'pas d\'accès'] : c.reach === 'ok' ? ['ok', `accès à ${c.vm && c.vm !== c.host ? `${c.vm} · ${c.host}` : c.host} (Docker ${c.server})`] : ['bad', `configuré, mais la VM ne répond pas${c.error ? ` : ${c.error}` : ''}`];
  return h('div', { class: 'gh-row', 'data-docker-client': n.id }, h('div', { class: 'gh-h' }, h('span', { class: `dot ${st[0]}` }), h('b', { text: n.id }), h('span', { class: `gh-st ${st[0] === 'bad' ? 'bad' : 'muted'}`, text: st[1] }), h('span', { class: 'grow' }), vmSel,
    cur && pick.id !== cur ? h('button', { class: 'primary', 'data-docker-move': n.id, text: d.busy === `grant:${n.id}` ? 'Changement…' : `Passer sur ${pick.id}`, disabled: !!d.busy, onclick: async () => {
      if (await confirmDialog({ title: `${n.id} : lancer les conteneurs sur ${pick.id} ?`, text: `Les prochains conteneurs de ses agents (tests, navigateur de test, applications des relectures) tourneront sur ${pick.id}, plus sur ${cur}. Son accès à ${cur} est retiré. Une application de relecture déjà en marche sur ${cur} devra être relancée.`, ok: `Passer sur ${pick.id}` })) give(); } }) : null,
    c && c.configured
      ? h('button', { class: 'ghost', text: 'Retirer l\'accès', disabled: !!d.busy, onclick: async () => { if (await confirmDialog({ title: `Retirer l'accès Docker de ${n.id} ?`, text: `Les agents de ${n.id} ne pourront plus lancer de conteneurs sur ${host.id}.`, ok: 'Retirer', danger: true })) act(`revoke:${n.id}`, () => api(`/api/docker/${n.id}/revoke`, 'POST'), 'Accès retiré.'); } })
      : h('button', { class: 'primary', 'data-docker-grant': n.id, text: d.busy === `grant:${n.id}` ? (c && c.cli === 'absent' ? 'Installation de docker…' : 'Configuration…') : (c && c.cli === 'absent' ? 'Installer docker et donner l\'accès' : 'Donner l\'accès'), disabled: !!d.busy || !c, title: c && c.cli === 'absent' ? 'Le hub installe le client docker et compose sur cette machine (avec ta clé d\'admin), sans démon local : les conteneurs tournent sur la VM.' : '', onclick: give })));
}

/** Section de la page Infrastructure. */
export function dockerSection() {
  const nodes = S.state.nodes || []; const hosts = nodes.filter((n) => (n.caps || []).includes('docker'));
  if (!hosts.length) return [h('h3', { class: 'sec', text: 'VM Docker' }), h('p', { class: 'hint', text: 'Aucune VM Docker. Ajoute une machine avec la seule capacité « docker » (page Machines) : les agents de dev y lanceront leurs conteneurs (docker compose), et le hub les supprimera quand plus aucun agent ne s\'en sert.' })];
  const devs = nodes.filter((n) => !isDockerVm(n));
  return [h('h3', { class: 'sec', text: `VM Docker · ${hosts.length}` }),
    h('div', { class: 'dk' }, hosts.map(hostCard),
      devs.length ? h('div', { class: 'gh dk-access' }, h('div', { class: 'gh-head' }, icon('server'), h('h3', { text: 'Accès des machines de dev' })),
        hosts.length > 1 ? h('p', { class: 'hint', 'data-docker-choice': '', text: `Chaque machine lance ses conteneurs sur une seule VM Docker : choisis laquelle. ${hosts.map((x) => { const u = usersOf(x.id); return `${x.id} : ${u.length ? u.join(', ') : 'personne pour l\'instant'}`; }).join(' · ')}.` }) : null,
        h('p', { class: 'hint', text: `Chaque machine reçoit sa propre clé, que ${hosts.length > 1 ? 'la VM' : hosts[0].id} n'accepte que pour Docker (aucun shell). La machine vérifie l'empreinte de la VM confirmée dans le hub. Ajoute « Bash(docker *) » aux outils des étapes qui en ont besoin.` }),
        h('div', { class: 'gh-rows' }, devs.map((n) => clientRow(n, hosts)))) : null)];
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
