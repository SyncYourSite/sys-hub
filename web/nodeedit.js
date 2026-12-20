// Modifier ou retirer une machine (page Serveurs). Modifier: adresse, port, utilisateurs, capacités, sessions en
// parallèle; une nouvelle adresse fait refaire l'empreinte et l'installation. Retirer: du hub seulement (clé restreinte,
// empreinte, état d'installation); rien n'est effacé SUR la machine, on donne les commandes pour le faire.
import { S, h, fill, api, toast, showModal, copyBlock } from './core.js';
import { icon } from './flow.js';

const enc = encodeURIComponent;
const field = (id, label, input, hint) => h('div', { class: 'field' }, h('label', { for: id, text: label }), input, hint ? h('div', { class: 'hint', text: hint }) : null);

export function openEditNode(n) {
  const local = !n.host;
  const inp = (id, value, o = {}) => { const i = h('input', { id, autocomplete: 'off', spellcheck: 'false', ...o }); i.value = value ?? ''; return i; };
  const host = inp('ne-host', n.host, { placeholder: '10.0.0.5 ou serveur.exemple.fr' });
  const port = inp('ne-port', n.ssh_port ?? 22, { type: 'number', min: 1, max: 65535 });
  const user = inp('ne-user', n.user || 'agent');
  const admin = inp('ne-admin', n.admin_user || '', { placeholder: 'root' });
  const caps = inp('ne-caps', (n.caps || []).join(', '), { placeholder: 'build, qa' });
  const par = inp('ne-par', n.max_parallel ?? 2, { type: 'number', min: 1, max: 16 });
  // VM Docker: l'application d'une relecture publiée sur l'adresse de la machine (lien direct, sans jeton)
  const pub = h('input', { id: 'ne-pub', type: 'checkbox' }); pub.checked = !!n.publish_previews;
  const docker = () => caps.value.split(/[,\s]+/).includes('docker');
  const warn = h('div', { class: 'ne-warn', id: 'ne-warn', 'aria-live': 'polite' });
  const err = h('div', { class: 'bad', id: 'ne-err', 'aria-live': 'polite' });
  const changed = () => ({ moved: !local && (host.value.trim() !== (n.host || '') || Number(port.value || 22) !== Number(n.ssh_port ?? 22)), newUser: !local && user.value.trim() !== (n.user || 'agent') });
  const showWarn = () => {
    const c = changed();
    fill(warn, c.moved ? h('div', {}, h('b', { text: 'Nouvelle adresse : ' }), 'c\'est peut-être une autre machine. L\'empreinte SSH et toute l\'installation seront à refaire, et la machine reste en pause d\'ici là.')
      : c.newUser ? h('div', {}, h('b', { text: 'Nouvel utilisateur des agents : ' }), 'l\'installation reprend à la création de cet utilisateur (clé du hub, scripts, outils, login claude).') : null);
    warn.classList.toggle('on', c.moved || c.newUser);
  };
  for (const i of [host, port, user]) i.addEventListener('input', showWarn);
  const pubBox = h('label', { class: 'ne-pub', for: 'ne-pub' }, pub, h('span', {},
    h('b', { text: 'Publier les applications des relectures sur l\'adresse de cette machine' }),
    h('span', { class: 'hint', text: ` « Ouvrir l'application » va alors directement à ${n.host || 'cette machine'}, sur un port choisi par Docker : lien rapide, websockets compris, mais visible sans jeton par toute machine de ton réseau qui la joint, tant que la relecture est ouverte. Sinon le lien passe par le hub, avec un secret.` })));
  const showPub = () => pubBox.classList.toggle('hidden', !docker());
  caps.addEventListener('input', showPub); showPub();
  const save = h('button', { class: 'primary', id: 'ne-save', text: 'Enregistrer', onclick: async () => {
    const list = caps.value.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
    const body = { caps: list, max_parallel: Number(par.value), ...(list.includes('docker') ? { publish_previews: pub.checked } : {}) };
    if (!local) Object.assign(body, { host: host.value.trim(), ssh_port: Number(port.value || 22), user: user.value.trim(), admin_user: admin.value.trim() });
    save.disabled = true; fill(err);
    try {
      const r = await api(`/api/setup/${enc(n.id)}`, 'PATCH', body);
      close(); toast(r.reset ? `${n.id} modifiée : installation à reprendre.` : `${n.id} modifiée.`);
      await S.hooks.refresh();
      if (r.reset) S.hooks.openDrawer({ type: 'setup', node: n.id });
    } catch (e) { fill(err, e.message); save.disabled = false; }
  } });
  const close = showModal(h('div', { class: 'modal-card ne', role: 'dialog', 'aria-labelledby': 'ne-title' },
    h('h3', { id: 'ne-title' }, icon('server', 'xs'), h('span', {}, 'Modifier ', h('b', { class: 'mono', text: n.id }))),
    local ? h('p', { class: 'hint', text: 'Machine locale (démo / tests) : seules ses capacités et ses sessions se modifient.' }) : h('div', { class: 'ne-grid' },
      field('ne-host', 'Adresse', host), field('ne-port', 'Port SSH', port),
      field('ne-user', 'Utilisateur des agents', user, 'Sans droits, créé par l\'installation.'), field('ne-admin', 'Compte administrateur', admin, 'Sert seulement pendant l\'installation.')),
    h('div', { class: 'ne-grid' }, field('ne-caps', 'Capacités', caps, 'Séparées par des virgules : build, qa, architect…'), field('ne-par', 'Sessions en parallèle', par, 'De 1 à 16.')),
    pubBox, warn, err,
    h('div', { class: 'row end' }, h('button', { id: 'ne-cancel', text: 'Annuler', onclick: () => close() }), save)));
  (local ? caps : host).focus();
}

export function openDeleteNode(n) {
  const st = { typed: '', closed: false };
  const body = h('div', { class: 'pdel-body' }); const foot = h('div', { class: 'row end pdel-foot' });
  const close = showModal(h('div', { class: 'modal-card pdel', role: 'dialog', 'aria-labelledby': 'nd-title' },
    h('h3', { id: 'nd-title' }, h('span', { class: 'pdel-ic', 'aria-hidden': 'true' }, icon('trash', 'xs')), h('span', {}, 'Retirer la machine ', h('b', { class: 'pdel-name', text: n.id }), ' du hub ?')),
    body, foot), () => { st.closed = true; });
  const cancel = (t = 'Annuler') => h('button', { id: 'nd-cancel', onclick: () => close() }, t);
  (async () => {
    fill(body, h('div', { class: 'pdel-load' }, h('span', { class: 'pdel-spin', 'aria-hidden': 'true' }), 'Lecture des projets qui l\'utilisent…'));
    fill(foot, cancel());
    let uses = []; try { uses = await api(`/api/setup/${enc(n.id)}/uses`); } catch { /* on continue sans */ }
    if (st.closed) return;
    const busy = Number(n.running || 0);
    const input = h('input', { id: 'nd-confirm', class: 'mono', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' });
    const go = h('button', { class: 'primary danger solid', id: 'nd-go', disabled: true, onclick: () => remove() }, icon('trash', 'xs'), 'Retirer du hub');
    input.addEventListener('input', () => { go.disabled = busy > 0 || input.value !== n.id; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); remove(); } });
    fill(body,
      busy ? h('div', { class: 'pdel-block' }, h('b', { text: `${busy} session(s) tournent encore sur ${n.id}.` }), h('div', { class: 'hint', text: 'Arrête-les (ou attends qu\'elles finissent) avant de retirer la machine.' })) : null,
      h('section', { class: 'pdel-sec gone' }, h('h4', { text: 'Ce qui est retiré du hub' }), h('ul', { class: 'pdel-list' },
        h('li', { text: 'la machine dans infra/nodes.yml (Brains)' }), h('li', { text: 'la clé SSH restreinte du hub pour cette machine' }),
        n.host ? h('li', { text: `l'empreinte SSH épinglée de ${n.host}` }) : null, h('li', { text: 'son état d\'installation et l\'accès admin en mémoire' }))),
      h('section', { class: 'pdel-sec keep' }, h('h4', { text: 'Ce qui ne bouge pas' }), h('ul', { class: 'pdel-list' },
        h('li', { text: 'l\'historique des sessions et leurs coûts' }),
        n.host ? h('li', { text: 'tout ce qui est SUR la machine (utilisateur des agents, dépôts, conteneurs) : les commandes pour l\'effacer s\'affichent après' }) : null)),
      uses.length ? h('div', { class: 'pdel-warn', id: 'nd-uses' }, h('b', {}, icon('flag', 'xs'), 'Réglages de projet à revoir ensuite'),
        h('ul', {}, uses.map((u) => h('li', {}, h('b', { text: u.project }), ` : ${u.where.join(', ')}`)))) : null,
      busy ? null : h('div', { class: 'field pdel-field' }, h('label', { for: 'nd-confirm' }, 'Tape ', h('b', { class: 'mono', text: n.id }), ' pour confirmer'), input));
    fill(foot, cancel(), go);
    if (!busy) input.focus();
    async function remove() {
      go.disabled = true;
      try {
        const r = await api(`/api/setup/${enc(n.id)}`, 'DELETE', { confirm: n.id });
        await S.hooks.refresh();
        if (st.closed) return;
        fill(body, h('div', { class: 'pdel-ok' }, icon('check', 'xs'), h('span', {}, h('b', { text: `${n.id} est retirée du hub.` }))),
          r.cleanup ? h('div', { class: 'field' }, h('div', { class: 'hint', text: 'Pour aussi tout effacer sur la machine (optionnel) :' }), copyBlock(r.cleanup)) : null);
        const ok = cancel('Fermer'); fill(foot, ok); ok.focus();
        toast(`${n.id} retirée du hub.`);
      } catch (e) { toast(`Erreur : ${e.message}`); go.disabled = false; }
    }
  })();
}
