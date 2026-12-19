// Conteneurs d'une machine (page Machines → « Conteneurs »): tous les conteneurs Docker de la machine, avec démarrer,
// arrêter, redémarrer, supprimer, le redémarrage automatique et le journal. Ceux d'un workflow en cours sont signalés.
import { S, h, fill, api, toast, ago, confirmDialog, emptyState } from './core.js';

const POLICY = [['no', 'Jamais'], ['unless-stopped', 'Sauf si arrêté'], ['always', 'Toujours'], ['on-failure', 'Après un échec']];
const FILTERS = [['all', 'Tous'], ['running', 'En marche'], ['stopped', 'Arrêtés']];
const ACT_FR = { start: 'démarré', stop: 'arrêté', restart: 'redémarré', rm: 'supprimé' };

const stateOf = (c) => c.state === 'running' ? (c.health === 'unhealthy' ? ['bad', 'en marche, en mauvaise santé'] : ['ok', `en marche${c.started ? ` depuis ${ago(c.started * 1000)}` : ''}`])
  : c.state === 'restarting' ? ['wait', 'redémarre en boucle'] : c.state === 'paused' ? ['wait', 'en pause']
    : c.state === 'created' ? ['off', 'créé, jamais démarré'] : ['off', `arrêté${c.exit ? ` (code ${c.exit})` : ''}`];
const hubTag = (c) => c.browser ? 'navigateur de test' : c.preview ? 'application de relecture' : c.owner ? 'agent du hub' : null;

export async function containersPanel(el, d, head) {
  const node = d.node; d.filter ||= 'all'; d.q ??= ''; d.logs ||= {}; d.busy ||= {};
  const draw = () => {
    if (S.drawer !== d) return;
    const r = d.data;
    const q = d.q.trim().toLowerCase();
    const list = !r || !r.available ? [] : r.containers.filter((c) => (d.filter === 'all' || (d.filter === 'running') === (c.state === 'running'))
      && (!q || [c.name, c.image, c.project, c.service].some((x) => x && String(x).toLowerCase().includes(q))));
    const run = async (c, action) => {
      if (action === 'rm' || (action === 'stop' && c.usedBy)) {
        const ok = await confirmDialog({
          title: action === 'rm' ? `Supprimer le conteneur ${c.name} ?` : `Arrêter ${c.name} ?`,
          text: `${action === 'rm' ? 'Il est arrêté puis supprimé (docker rm -f). Ses volumes nommés restent sur la machine. ' : ''}${c.usedBy ? 'Un workflow en cours s\'en sert : il risque d\'échouer. ' : ''}${c.keep ? 'Il est marqué « à garder » (syshub.keep). ' : ''}`.trim() || 'Le conteneur s\'arrête.',
          ok: action === 'rm' ? 'Supprimer' : 'Arrêter', danger: true });
        if (!ok) return;
      }
      d.busy[c.name] = action; draw();
      try { await api(`/api/nodes/${node}/containers/${encodeURIComponent(c.name)}/${action}`, 'POST', {}); toast(`${c.name} ${ACT_FR[action]}.`); if (action === 'rm') delete d.logs[c.name]; }
      catch (e) { toast(`${c.name} : ${e.message}`); }
      delete d.busy[c.name]; await load();
    };
    const policy = async (c, p) => {
      d.busy[c.name] = 'policy'; draw();
      try { await api(`/api/nodes/${node}/containers/${encodeURIComponent(c.name)}/policy`, 'PUT', { policy: p }); toast(`${c.name} : redémarrage automatique « ${POLICY.find((x) => x[0] === p)[1].toLowerCase()} ».`); }
      catch (e) { toast(`${c.name} : ${e.message}`); }
      delete d.busy[c.name]; await load();
    };
    const logs = async (c, open) => {
      if (!open) { delete d.logs[c.name]; draw(); return; }
      d.logs[c.name] = { loading: true }; draw();
      try { d.logs[c.name] = await api(`/api/nodes/${node}/containers/${encodeURIComponent(c.name)}/logs?n=300`); }
      catch (e) { d.logs[c.name] = { error: e.message }; }
      draw();
    };
    const row = (c) => {
      const [tone, label] = stateOf(c); const busy = d.busy[c.name]; const lg = d.logs[c.name]; const tag = hubTag(c);
      const sel = h('select', { class: 'ctr-pol', 'aria-label': `Redémarrage automatique de ${c.name}`, disabled: !!busy, onchange: (e) => policy(c, e.target.value) },
        POLICY.map(([v, t]) => h('option', { value: v, text: t, selected: (c.restart || 'no') === v })));
      return h('div', { class: `ctr ${tone}`, 'data-ctr': c.name },
        h('div', { class: 'ctr-main' },
          h('span', { class: `ctr-dot ${tone}`, 'aria-hidden': 'true' }),
          h('div', { class: 'ctr-id' }, h('b', { text: c.name }), h('span', { class: 'muted mono', text: c.image })),
          h('div', { class: 'ctr-acts' },
            c.state === 'running'
              ? h('button', { 'data-act': 'stop', disabled: !!busy, text: busy === 'stop' ? 'Arrêt…' : 'Arrêter', onclick: () => run(c, 'stop') })
              : h('button', { class: 'primary', 'data-act': 'start', disabled: !!busy, text: busy === 'start' ? 'Démarrage…' : 'Démarrer', onclick: () => run(c, 'start') }),
            h('button', { 'data-act': 'restart', disabled: !!busy, text: busy === 'restart' ? 'Redémarrage…' : 'Redémarrer', onclick: () => run(c, 'restart') }),
            h('button', { class: lg ? 'on' : '', 'data-act': 'logs', 'aria-expanded': String(!!lg), text: 'Journal', onclick: () => logs(c, !lg) }),
            h('button', { class: 'ghost danger', 'data-act': 'rm', disabled: !!busy, title: 'Supprimer le conteneur', text: busy === 'rm' ? 'Suppression…' : 'Supprimer', onclick: () => run(c, 'rm') }))),
        h('div', { class: 'ctr-meta' },
          h('span', { class: `chip ${tone === 'ok' ? 'ok' : tone === 'bad' ? 'ko' : ''}`, text: label }),
          c.usedBy ? h('span', { class: 'chip wait', title: `Propriétaire ${c.usedBy}`, text: 'workflow en cours' }) : tag ? h('span', { class: 'chip', text: tag }) : null,
          c.keep ? h('span', { class: 'chip', text: 'à garder' }) : null,
          c.project ? h('span', { class: 'chip', title: 'Projet docker compose', text: c.service ? `${c.project} · ${c.service}` : c.project }) : null,
          (c.ports || []).map((p) => h('span', { class: 'chip mono', title: 'Port publié (machine:conteneur)', text: p })),
          h('label', { class: 'ctr-pol-l' }, h('span', { class: 'muted', text: 'Redémarrage auto' }), sel)),
        lg ? h('div', { class: 'ctr-logs' },
          lg.loading ? h('div', { class: 'muted', text: 'Chargement du journal…' })
            : lg.error ? h('div', { class: 'banner', text: lg.error })
              : h('pre', { class: 'code', text: lg.lines.length ? lg.lines.join('\n') : '(journal vide)' }),
          lg.loading ? null : h('button', { class: 'ghost', text: 'Actualiser le journal', onclick: () => logs(c, true) })) : null);
    };
    const counts = r && r.available ? { all: r.containers.length, running: r.containers.filter((c) => c.state === 'running').length } : null;
    if (counts) counts.stopped = counts.all - counts.running;
    // la recherche redessine la liste: le champ retrouve le focus et la position du curseur
    const search = h('input', { type: 'search', id: 'ctr-q', placeholder: 'Chercher (nom, image, projet)', 'aria-label': 'Chercher un conteneur', value: d.q,
      oninput: (e) => { const p = e.target.selectionStart; d.q = e.target.value; draw(); const i = el.querySelector('#ctr-q'); if (i) { i.focus(); i.setSelectionRange(p, p); } } });
    fill(el, head(`Conteneurs de ${node}`, true),
      h('div', { class: 'hint', text: `Tous les conteneurs Docker de la machine${r && r.docker ? ` (Docker ${r.docker})` : ''}. Ceux d'un workflow en cours sont signalés : les arrêter ou les supprimer peut le faire échouer.` }),
      !r ? h('div', { class: 'muted', text: 'Chargement…' })
        : !r.available ? h('div', { class: 'item' }, h('div', { class: 'banner', text: r.error || 'Docker ne répond pas sur cette machine.' }),
          h('div', { class: 'hint', text: 'Docker doit être installé sur la machine, et son utilisateur sans droits (celui des agents) doit pouvoir s\'en servir (groupe docker).' }))
          : [h('div', { class: 'ctr-bar' },
            h('div', { class: 'seg', role: 'group', 'aria-label': 'Filtrer' }, FILTERS.map(([v, t]) => h('button', { type: 'button', class: d.filter === v ? 'on' : '', 'data-f': v, text: `${t} ${counts[v]}`, onclick: () => { d.filter = v; draw(); } }))),
            search,
            h('button', { class: 'ghost', id: 'ctr-reload', text: 'Actualiser', onclick: () => load() })),
          list.length ? h('div', { class: 'ctr-list', id: 'ctr-list' }, list.map(row))
            : emptyState(r.containers.length ? 'Aucun conteneur ne correspond.' : 'Aucun conteneur sur cette machine.', r.containers.length ? 'Change le filtre ou la recherche.' : null)]);
    for (const pre of el.querySelectorAll('.ctr-logs pre')) pre.scrollTop = pre.scrollHeight;     // les lignes les plus récentes
  };
  const load = async () => {
    try { d.data = await api(`/api/nodes/${node}/containers`); } catch (e) { d.data = { available: false, error: e.message, containers: [] }; }
    draw();
  };
  draw();
  await load();
}
