// Relecture humaine: l'application de la branche, lancée pour toi par le hub (bloc « Application à tester » du tiroir).
// Par défaut elle tourne dans un conteneur du serveur « Test et hébergement » du projet (VM Docker). Le bloc est toujours
// là et dit où elle en est: rien à lancer (et quoi régler), démarrage (étape en cours), prête (son lien), échec (la raison).
import { h, act, api, S, copyText, reducedMotion } from './core.js';
import { icon } from './flow.js';
import { buildLog } from './buildlog.js';
import { openDebug } from './debug.js';

// pourquoi il n'y a pas d'application, en mots simples; ask: un réglage du projet manque (bouton vers les réglages)
const NONE = {
  'no-host': { ask: true, title: 'Pas encore de serveur pour lancer l\'application', text: 'Choisis un serveur « Test et hébergement » dans les réglages du projet : à chaque relecture, le hub y lancera l\'application de la branche et te donnera son lien.' },
  'no-node': { ask: true, title: 'Aucune machine pour lancer l\'application', text: 'Le projet n\'a ni serveur de test ni serveur de dev pour construire l\'application. Choisis-en un dans les réglages du projet.' },
  'no-access': { ask: true, title: 'Aucune machine n\'a accès au serveur de test', text: 'Les machines du projet lancent leurs conteneurs sur une autre VM Docker que celle de ses réglages. Choisis leur VM en « Test et hébergement » dans les réglages du projet, ou change leur accès (Infrastructure → VM Docker).' },
  disabled: { title: 'Pas d\'application pour cette relecture', text: 'Le workflow l\'a désactivée pour cette étape (preview: false).' },
  'no-repo': { title: 'Pas d\'application pour cette relecture', text: 'Ce workflow ne travaille sur aucun projet : il n\'y a pas d\'application à lancer.' },
  'no-script': { title: 'Application désactivée par le hub', text: 'Le script « preview » n\'est pas autorisé sur ce hub (hub.yml, liste « scripts »).' },
  'not-started': { title: 'L\'application n\'est pas lancée', text: 'Lance-la pour tester la branche dans ton navigateur.' },
};
const BADGE = { ready: 'En ligne', starting: 'Démarre…', failed: 'Échec', stopped: 'Arrêtée', none: 'Pas lancée' };

// les réglages du projet, ouverts sur la carte « Hébergement » (où l'on choisit le serveur « Test et hébergement »)
function openSettings(project) {
  S.hooks.closeDrawer();
  if (project && project !== S.project) S.hooks.switchProject(project);
  S.hooks.goTab('settings');
  const t0 = Date.now();
  const find = () => {
    const card = document.querySelector('#main section[data-team=host], section[data-team=host]');
    if (!card) { if (Date.now() - t0 < 4000) setTimeout(find, 150); return; }
    card.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
    card.querySelector('button, input')?.focus({ preventScroll: true });
  };
  setTimeout(find, 150);
}
const restart = (g, rerender, label) => h('button', { class: label ? 'primary' : 'ghost sm', id: 'pv-restart', 'data-key': 'pv-restart',
  ...(label ? {} : { title: 'Arrêter l\'application et la relancer de zéro', 'aria-label': 'Relancer l\'application' }),
  onclick: () => act(() => api(`/api/gates/${g.id}/preview`, 'POST', {}), label && label.startsWith('Lancer') ? 'Application lancée.' : 'Application relancée.').then(() => rerender()) },
  icon(label && label.startsWith('Lancer') ? 'play' : 'refresh', 'xs'), label || 'Relancer');

/** Où tourne l'application: « sur docker-vm · conteneur … », ou sur la machine (sans Docker). */
function whereLine(pv) {
  if (pv.where === 'docker' && pv.host) {
    return h('p', { class: 'rva-where' }, icon('box', 'xs'), h('span', {}, 'sur ', h('b', { text: pv.host }),
      pv.container ? [' · conteneur ', h('span', { class: 'mono', text: pv.container })] : pv.node ? ` · construite par ${pv.node}` : null));
  }
  if (pv.node) return h('p', { class: 'rva-where' }, icon('server', 'xs'), h('span', {}, 'sur la machine ', h('b', { text: pv.node }), ' · sans Docker'));
  return null;
}

/** g: réponse de /api/gates/:id (g.preview: état de l'application); rerender: redessine le tiroir. */
export function previewBlock(g, rerender) {
  const pv = g.preview || { state: 'none' };
  const open = g.state === 'pending';
  const st = !open && pv.state !== 'none' ? 'stopped' : pv.state;
  const none = st === 'none' ? (NONE[pv.reason] || NONE['not-started']) : null;
  const box = h('section', { class: `rva ${st}${none?.ask && open ? ' ask' : ''}`, 'aria-labelledby': `rva-t-${g.id}` },
    h('div', { class: 'rva-head' }, h('span', { class: 'rva-dot', 'aria-hidden': 'true' }), h('h3', { id: `rva-t-${g.id}`, text: 'Application à tester' }),
      h('span', { class: 'rva-badge', text: BADGE[st] || st })));
  const body = h('div', { class: 'rva-body', role: 'status', 'aria-live': 'polite' }); box.append(body);

  if (st === 'ready') {
    const url = pv.url + (pv.open || '/');
    body.append(h('div', { class: 'rva-acts' },
      h('a', { class: 'btn primary rva-open', id: 'pv-open', href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Ouvrir l\'application ↗'),
      h('button', { 'data-key': 'pv-copy', id: 'pv-copy', onclick: () => copyText(url) }, 'Copier le lien'),
      h('span', { class: 'grow' }), restart(g, rerender)),
      whereLine(pv), h('p', { class: 'rva-url mono', text: url }));
    if (pv.where === 'node' && pv.why) body.append(h('p', { class: 'rva-warn' }, h('b', { text: 'Pas de conteneur : ' }), `${pv.why}. L'application tourne directement sur ${pv.node || 'la machine'}.`));
    if (pv.publishError) body.append(h('p', { class: 'rva-warn', id: 'pv-puberr' }, h('b', { text: 'Pas publiée sur la VM : ' }), `${pv.publishError}. Le lien passe par le hub à la place.`));
    const how = pv.how ? `${pv.how[0].toUpperCase()}${pv.how.slice(1)}. ` : '';
    body.append(h('p', { class: 'hint', id: pv.reused ? 'pv-reused' : pv.published ? 'pv-published' : null, text: pv.reused
      ? `${how}C'est l'application que le test a vérifiée, publiée sur la VM Docker ${pv.host || ''} : ce lien marche sans jeton depuis tout ton réseau. Les erreurs de la page ne sont pas enregistrées pour la relecture. Ses conteneurs sont supprimés à la fin du workflow ; « Relancer » reconstruit l'application de la branche.`
      : pv.published
      ? `${how}Publiée sur la VM Docker ${pv.host || ''} : ce lien marche sans jeton depuis tout ton réseau, tant que la relecture est ouverte. Les erreurs de la page ne sont pas enregistrées pour la relecture. L'application s'arrête quand tu décides.`
      : `${how}Le lien marche depuis cet ordinateur ; l'application s'arrête quand tu décides.` }));
  } else if (st === 'starting') {
    body.append(h('p', { class: 'rva-step' }, h('span', { class: 'rva-spin', 'aria-hidden': 'true' }), pv.step || 'L\'application de la branche démarre…'),
      whereLine(pv),
      h('p', { class: 'hint', text: pv.where === 'docker' ? 'Le lien apparaît ici dès qu\'elle répond. Construire une image peut prendre quelques minutes.' : 'Le lien apparaît ici dès qu\'elle répond.' }),
      pv.runId ? buildLog(pv.runId, { max: 60, open: false, where: 'review' }) : null);
  } else if (st === 'failed') {
    body.append(h('p', { class: 'rva-why' }, h('b', { text: 'Échec : ' }), pv.note || 'raison inconnue (voir le journal de la machine, page Activité).'),
      whereLine(pv), pv.runId ? buildLog(pv.runId, { max: 60, open: true, where: 'review' }) : null, h('div', { class: 'rva-acts' }, restart(g, rerender, 'Relancer l\'application')));
  } else if (st === 'stopped') {
    body.append(h('p', { class: 'muted', text: open ? 'L\'application est arrêtée.' : 'Application arrêtée : la relecture est décidée.' }));
    if (open) body.append(h('div', { class: 'rva-acts' }, restart(g, rerender, 'Relancer l\'application')));
  } else {
    body.append(h('p', { class: 'rva-title', text: open ? none.title : 'Pas d\'application pour cette relecture.' }));
    if (open) {
      body.append(h('p', { class: 'rva-text', text: none.text }));
      if (none.ask) body.append(h('div', { class: 'rva-acts' }, h('button', { class: 'primary', id: 'pv-settings', 'data-key': 'pv-settings', onclick: () => openSettings(pv.project) }, icon('gear', 'xs'), 'Ouvrir les réglages du projet')));
      else if (pv.reason === 'not-started') body.append(h('div', { class: 'rva-acts' }, restart(g, rerender, 'Lancer l\'application')));
    }
  }
  if (open && g.branch && g.project) box.append(h('div', { class: 'rva-acts rva-dbg' }, h('button', { class: 'ghost sm', 'data-key': 'pv-debug', title: 'Services externes simulés, assistant à côté, bugs transformés en tâches', onclick: () => openDebug(g.project, g.branch) }, icon('test', 'xs'), 'Tester en mode debug')));
  return box;
}
