// L'agent observateur de la relecture: ce qu'il a vu pendant ton test (erreurs, requêtes en échec, tes actions, captures)
// et les tâches qu'il propose. Bloc du tiroir « Relecture ». Tout texte vient de la page testée: inséré en textContent.
import { S, h, svg, fill, api, toast, ago, token, typing, confirmDialog } from './core.js';
import { icon } from './flow.js';

// une icône par genre de problème (traits 24 px, comme celles du hub)
const KIND_ICON = {
  error: ['M9 9a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z', 'M12 12v3', 'M9.5 5.5L8 4', 'M14.5 5.5L16 4', 'M4 12h5', 'M15 12h5', 'M5 18l4-2', 'M19 18l-4-2', 'M5 7l4 2', 'M19 7l-4 2'],
  console: ['M4 5h16v14H4z', 'M7.5 9.5l3 2.5-3 2.5', 'M12.5 15h4'],
  request: ['M9 15l-1.8 1.8a3.5 3.5 0 0 1-5-5L4 10', 'M15 9l1.8-1.8a3.5 3.5 0 0 1 5 5L20 14', 'M8 3.5l1 3', 'M16 20.5l-1-3', 'M3.5 8l3 1', 'M20.5 16l-3-1'],
  slow: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3 2'],
  report: ['M4 5h16v11H9l-5 4z', 'M8 9h8', 'M8 12h5'],
};
const KIND_FR = { error: 'Erreur JavaScript', console: 'Erreur dans la console', request: 'Requête en échec', slow: 'Requête lente', report: 'Ton signalement' };
function kindIcon(kind) {
  const el = svg('svg', { class: 'ico', viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  for (const d of KIND_ICON[kind] || KIND_ICON.error) el.append(svg('path', { d }));
  return el;
}
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

// ───────────── captures: chargées avec le jeton du hub s'il y en a un (une <img src> ne peut pas l'envoyer) ─────────────
const blobs = new Map(); const ready = new Map();
function blobUrl(url) {
  if (!blobs.has(url)) {
    blobs.set(url, fetch(url, { headers: { 'x-hub-token': token() } })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); })
      .then((b) => { const u = URL.createObjectURL(b); ready.set(url, u); return u; })
      .catch((e) => { blobs.delete(url); throw e; }));
  }
  return blobs.get(url);
}
/** Miniature d'une capture (image du hub: /api/observations/…/shot ou /api/tasks/…/files/…). */
export function shotImg(url, alt, cls = '') {
  const img = h('img', { class: cls, alt, loading: 'lazy', decoding: 'async' });
  if (!token()) img.src = url;
  else if (ready.has(url)) img.src = ready.get(url);
  else blobUrl(url).then((u) => { img.src = u; }, () => img.classList.add('broken'));
  return img;
}
/** L'image en grand, dans un nouvel onglet. */
export function openImage(url) {
  if (!token()) { window.open(url, '_blank', 'noopener'); return; }
  if (ready.has(url)) { window.open(ready.get(url), '_blank', 'noopener'); return; }
  blobUrl(url).then((u) => window.open(u, '_blank', 'noopener'), () => toast('Capture introuvable.'));
}
/** Bouton-miniature: un clic ouvre la capture en grand. */
export function shotButton(url, label, cls = 'obs-shot') {
  return h('button', { class: cls, type: 'button', 'data-key': `shot:${url}`, title: 'Voir la capture en grand (nouvel onglet)', 'aria-label': label, onclick: () => openImage(url) },
    shotImg(url, '', 'obs-thumb'));
}

// ───────────── actions ─────────────
async function createTask(p, gateId) {
  try {
    const r = await api(`/api/observations/${p.id}/task`, 'POST', {});
    toast(r.created ? `Tâche ${r.task.key} créée${p.shot ? ' avec sa capture' : ''}.` : `Tâche ${r.task.key} déjà créée.`);
    await onObserver(gateId);
  } catch (e) { toast(`Erreur: ${e.message}`); }
}
async function createAll(gateId) {
  try {
    const r = await api(`/api/gates/${gateId}/observer/tasks`, 'POST', {});
    toast(r.created ? `${plural(r.created, 'tâche créée', 'tâches créées')}.` : 'Rien de nouveau : chaque problème a déjà sa tâche.');
    await onObserver(gateId);
  } catch (e) { toast(`Erreur: ${e.message}`); }
}
async function analyze(p, g) {
  const ok = await confirmDialog({
    title: 'Analyser avec un agent ?',
    text: `L'agent de test du projet lit le code de la branche ${g.branch || ''} sur un serveur de test pour trouver où et pourquoi ce problème se produit, puis il complète la tâche avec la cause et la correction proposée. Il ne modifie rien. Cela lance une session Claude : elle consomme ton usage Claude.`,
    ok: 'Lancer l\'analyse',
  });
  if (!ok) return;
  try {
    const r = await api(`/api/observations/${p.id}/analyze`, 'POST', {});
    toast(`Analyse lancée sur ${r.node} : son résumé complétera la tâche ${r.taskKey}.`);
    await onObserver(g.id);
  } catch (e) { toast(`Erreur: ${e.message}`); }
}
const openTask = (id) => S.hooks.openDrawer({ type: 'task', id });
const RUNNING = ['pending', 'starting', 'running', 'waiting_human'];

function problemItem(p, g, lone) {
  const where = [p.url ? `page ${p.url}` : null, p.after ? `après ${p.after}` : null, p.count > 1 ? `vu ${p.count} fois` : null, `il y a ${ago(p.last || p.at)}`].filter(Boolean).join(' · ');
  const a = p.analysis; const running = a && RUNNING.includes(a.state);
  // signalement: la première ligne sert de titre, la suite s'affiche dessous (sans répéter le titre)
  const rest = p.kind === 'report' && p.text ? p.text.split('\n').map((l) => l.trim()).filter(Boolean).slice(1).join('\n') : '';
  // « Créer la tâche » devient « Voir la tâche », « Analyser » devient « L'agent analyse… »: même clé, le focus clavier suit
  const acts = h('div', { class: 'obs-acts' },
    p.task ? h('button', { class: 'sm', type: 'button', 'data-key': `obs-task:${p.id}`, onclick: () => openTask(p.task.id) }, icon('task', 'xs'), `Voir la tâche ${p.task.key}`)
      : h('button', { class: `sm${lone ? ' primary' : ''}`, type: 'button', 'data-key': `obs-task:${p.id}`, onclick: () => createTask(p, g.id) }, icon('plus', 'xs'), 'Créer la tâche'),
    running ? h('button', { class: 'sm ghost', type: 'button', 'data-key': `obs-an:${p.id}`, onclick: () => S.hooks.openDrawer({ type: 'run', id: a.runId }) }, h('span', { class: 'obs-spin', 'aria-hidden': 'true' }), 'L\'agent analyse… suivre')
      : a && a.done ? h('span', { class: `bdg ${a.state === 'done' ? 'ok' : 'bad'}` }, icon(a.state === 'done' ? 'check' : 'x', 'xs'), a.state === 'done' ? 'Analyse ajoutée à la tâche' : 'Analyse sans résultat')
      : h('button', { class: 'sm ghost', type: 'button', 'data-key': `obs-an:${p.id}`, onclick: () => analyze(p, g) }, icon('search', 'xs'), 'Analyser avec un agent'),
    a && a.done && a.state !== 'done' ? h('button', { class: 'sm ghost', type: 'button', 'data-key': `obs-an:${p.id}`, onclick: () => analyze(p, g) }, 'Réessayer') : null);
  return h('li', { class: `obs-item k-${p.kind}`, 'data-obs': p.id },
    h('span', { class: 'obs-ico', title: KIND_FR[p.kind] || '' }, kindIcon(p.kind)),
    h('div', { class: 'obs-main' },
      h('div', { class: 'obs-kind', text: KIND_FR[p.kind] || 'Problème' }),
      h('div', { class: 'obs-msg', text: p.message }),
      p.kind === 'report' && rest ? h('div', { class: 'obs-text', text: rest.length > 280 ? `${rest.slice(0, 280)}…` : rest }) : null,
      h('div', { class: 'obs-meta', text: where }),
      acts),
    p.shot ? shotButton(p.shot, `Voir la capture en grand : ${p.message}`) : null);
}

/** g: réponse de /api/gates/:id; rerender: redessine le tiroir. null quand il n'y a rien à observer. */
export function observerBlock(g, rerender) {
  void rerender;
  const o = g.observer; if (!o) return null;
  const pv = g.preview; const open = g.state === 'pending';
  // pas d'application de test (ou plus): rien à observer tant que l'observateur n'a rien vu
  if (!o.active && !o.problems.length && (!open || !pv || !['ready', 'starting'].includes(pv.state))) return null;
  const n = o.problems.length; const todo = o.problems.filter((p) => !p.task).length;
  const state = !o.active ? (pv && pv.state === 'ready' ? 'Ouvre l\'application : l\'observateur démarre avec elle.' : 'L\'observateur démarrera avec l\'application de test.')
    : `${open ? 'Il regarde ton test' : 'Pendant ton test'} : ${n ? plural(n, 'problème', 'problèmes') : 'aucun problème'}, ${plural(o.actions, 'action', 'actions')}.`;
  return h('section', { class: `obs${o.active ? ' on' : ''}${n ? ' has' : ''}`, id: 'obs-block', 'aria-labelledby': 'obs-title' },
    h('div', { class: 'obs-head' }, h('span', { class: 'obs-dot', 'aria-hidden': 'true' }), h('h3', { id: 'obs-title', text: 'Agent observateur' }),
      n ? h('span', { class: 'bdg wait', text: plural(n, 'problème', 'problèmes') }) : o.active ? h('span', { class: 'bdg ok', text: 'rien à signaler' }) : null),
    h('p', { class: 'obs-state', role: 'status', text: state }),
    o.blocked ? h('div', { class: 'obs-warn' }, h('b', { text: 'Observateur bloqué par la CSP de l\'application. ' }), 'Sa politique de sécurité interdit le script de l\'observateur : il ne voit que les requêtes en échec, sans tes clics ni les erreurs de la page.') : null,
    n ? h('ul', { class: 'obs-list', 'aria-label': 'Problèmes vus pendant ton test' }, o.problems.map((p) => problemItem(p, g, todo === 1))) : null,
    todo > 1 ? h('div', { class: 'row' }, h('button', { class: 'primary', type: 'button', id: 'obs-all', onclick: () => createAll(g.id) }, icon('plus', 'xs'), `Créer toutes les tâches (${todo})`)) : null,
    h('p', { class: 'hint', text: open
      ? 'Il note les erreurs de la page, les requêtes en échec et tes clics, jamais ce que tu tapes. Dans l\'application, son bouton « Observateur » (en bas à droite) sert à signaler un problème et à activer les captures de l\'onglet.'
      : 'Chaque tâche reprend où et comment le problème est arrivé, avec sa capture.' }));
}

// ───────────── en direct: le bus du hub annonce une nouveauté pour une relecture ─────────────
let busy = null; let again = false;
/** Redessine seulement le bloc de l'observateur (ni le focus ni un brouillon de commentaire ne bougent). */
export async function onObserver(gateId) {
  const d = S.drawer; if (!d || d.type !== 'gate' || d.id !== gateId) return;
  if (busy) { again = true; return busy; }
  busy = (async () => {
    try {
      const g = await api(`/api/gates/${gateId}`);
      if (S.drawer !== d) return;
      const cur = document.getElementById('obs-block'); const next = observerBlock(g, () => S.hooks.renderDrawer());
      if (cur && next) {
        const had = cur.contains(document.activeElement);
        cur.className = next.className; fill(cur, [...next.childNodes]);
        // le bouton qui avait le focus a disparu (« Créer toutes les tâches »…): le clavier reste dans le bloc, jamais en haut de la page
        if (had && !cur.contains(document.activeElement)) { const f = cur.querySelector('.obs-list button') || cur.querySelector('h3'); if (f) { if (f.tagName === 'H3') f.tabIndex = -1; f.focus({ preventScroll: true }); } }
      }
      else if (cur && !next) cur.remove();
      else if (!cur && next && !typing(document.getElementById('drawer'))) await S.hooks.renderDrawer();
    } catch { /* hub momentanément injoignable: la prochaine nouveauté redessinera */ } finally {
      busy = null; if (again) { again = false; void onObserver(gateId); }
    }
  })();
  return busy;
}
