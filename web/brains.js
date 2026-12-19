// Page « Brains »: Obsidian (dans son propre conteneur) pour lire et éditer les Brains, les modifications à relire avant
// de les publier aux agents (commit + push), et la recherche. La page est construite une fois: l'éditeur n'est pas
// rechargé à chaque événement du hub.
import { S, $, h, fill, api, toast, confirmDialog } from './core.js';
import { icon } from './flow.js';

const B = () => (S.br ||= { st: null, at: 0, busy: false, changes: [], chAt: 0, sel: {}, open: '', diff: null, msg: '', journal: false });
const picked = (b, c) => b.sel[c.path] ?? !c.byHub;   // le journal écrit par le hub n'est pas coché d'office

export function renderBrainsPage() {
  const b = B();
  if (!$('#brp')) {
    const q = h('input', { id: 'q', placeholder: 'Chercher dans Brains…', value: S.search || '' });
    const go = async () => { S.search = q.value; S.searchRes = S.search ? await api(`/api/search?q=${encodeURIComponent(S.search)}`) : []; drawSearch(); };
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    fill($('#main'), h('div', { class: 'page br-page', id: 'brp' },
      h('div', { class: 'page-head' }, h('h2', { text: 'Brains' }), h('span', { class: 'sub', text: 'Le contexte partagé des agents : rôles, skills, workflows, notes. Les agents le lisent; toi tu l\'édites ici.' })),
      h('section', { class: 'br-obs', id: 'br-obs' },
        h('div', { class: 'br-obh' }, icon('doc'), h('h3', { text: 'Obsidian' }), h('span', { class: 'muted sm', id: 'br-obs-st' }), h('span', { class: 'grow' }),
          h('button', { class: 'primary hidden', id: 'br-obs-start', text: 'Démarrer Obsidian', onclick: () => act('start') }),
          h('a', { class: 'btn ghost hidden', id: 'br-obs-tab', target: '_blank', rel: 'noopener', text: 'Ouvrir dans un onglet ↗' }),
          h('button', { class: 'ghost hidden', id: 'br-obs-stop', text: 'Arrêter', onclick: () => act('stop') })),
        h('div', { class: 'br-frame', id: 'br-frame' })),
      h('section', { class: 'br-ch', id: 'br-ch' }),
      h('section', { class: 'br-search' }, h('h3', { text: 'Chercher' }), h('div', { class: 'row' }, q, h('button', { class: 'primary', text: 'Chercher', onclick: go })), h('div', { id: 'br-res' }))));
    drawSearch();
  }
  load(); loadChanges();
  drawObs(); drawChanges();
}

async function load(force = false) {
  const b = B(); const every = b.st && (b.st.pulling || (b.st.running && !b.st.ready)) ? 2500 : 10000;
  if (!force && b.st && Date.now() - b.at < every) return;
  b.at = Date.now();
  try { b.st = await api('/api/obsidian'); } catch (e) { b.st = { docker: false, error: e.message }; }
  if (S.tab === 'search') drawObs();
  if (b.st && (b.st.pulling || (b.st.running && !b.st.ready))) setTimeout(() => { if (S.tab === 'search') { load(true); } }, 2600);
}
async function act(what) {
  const b = B(); if (b.busy) return; b.busy = true; drawObs();
  try { b.st = await api(`/api/obsidian/${what}`, 'POST', {}); if (what === 'start' && b.st.pulling) toast('Premier lancement : téléchargement de l\'image Obsidian (quelques minutes).'); }
  catch (e) { toast(`Obsidian : ${e.message}`); }
  finally { b.busy = false; b.at = 0; await load(true); }
}

function drawObs() {
  const b = B(); const st = b.st; const fr = $('#br-frame'); if (!fr) return;
  const show = (id, on) => $(id).classList.toggle('hidden', !on);
  const own = !!st && st.managed !== 'compose';      // service de docker compose: ni démarrer ni arrêter depuis le hub
  show('#br-obs-start', own && st.docker && !st.running && !st.pulling); show('#br-obs-stop', own && st.running); show('#br-obs-tab', !!st && st.ready && !!st.url);
  $('#br-obs-start').disabled = b.busy; if (st && st.url) $('#br-obs-tab').href = st.url;
  $('#br-obs-st').textContent = !st ? 'vérification…' : !st.docker ? '' : st.pulling ? `téléchargement de l'image… ${st.progress || ''}` : st.running ? (st.ready ? `coffre : les Brains du hub · ${own ? 'conteneur à part' : 'service obsidian (docker compose)'}` : 'démarre…') : own ? 'arrêté' : 'ne répond pas';
  const want = st && st.ready && st.url ? st.url : '';
  if (fr.dataset.url === want && (want || fr.dataset.sig === sigOf(st))) return;
  fr.dataset.url = want; fr.dataset.sig = sigOf(st);
  if (want) { fill(fr, h('iframe', { id: 'br-iframe', src: want, title: 'Obsidian (Brains)', allow: 'clipboard-read; clipboard-write' })); return; }
  fill(fr, h('div', { class: 'br-empty' },
    !st ? h('p', { class: 'muted', text: 'Vérification…' })
      : !st.docker ? h('div', { class: 'banner', text: st.error || 'Docker ne répond pas.' })
        : st.pulling ? h('p', { text: 'Téléchargement de l\'image Obsidian (une seule fois, environ 1 Go)…' })
          : st.running ? h('p', { text: 'Obsidian démarre…' })
            : !own ? h('div', { class: 'banner', text: st.error || 'Obsidian ne répond pas.' })
            : [h('p', { text: 'Obsidian s\'ouvre ici, sur les Brains du hub : tu lis et modifies les rôles des agents, leurs skills, les workflows et tes notes, avec les liens et la recherche d\'Obsidian.' }),
              h('p', { class: 'muted', text: `Il tourne dans son propre conteneur Docker (${st.imageName}), sur ce Mac, séparé des machines des agents. Tes modifications restent locales jusqu'à ce que tu les publies ci-dessous.` }),
              st.error ? h('div', { class: 'banner', text: st.error }) : null]));
}
const sigOf = (st) => JSON.stringify(st ? [st.docker, st.running, st.ready, st.pulling, st.progress, st.error] : null);

// ---------- modifications à relire, puis publier ----------
async function loadChanges(force = false) {
  const b = B(); if (!force && Date.now() - b.chAt < 4000) return;
  b.chAt = Date.now();
  try { b.changes = await api('/api/brains/changes'); } catch (e) { b.changes = []; }
  for (const p of Object.keys(b.sel)) if (!b.changes.some((c) => c.path === p)) delete b.sel[p];
  if (b.open && !b.changes.some((c) => c.path === b.open)) { b.open = ''; b.diff = null; }
  if (S.tab === 'search') drawChanges();
}
async function openDiff(path) {
  const b = B(); if (b.open === path) { b.open = ''; b.diff = null; drawChanges(); return; }
  b.open = path; b.diff = null; drawChanges();
  try { b.diff = await api(`/api/brains/diff?path=${encodeURIComponent(path)}`); } catch (e) { b.diff = { diff: `Erreur : ${e.message}` }; }
  drawChanges();
}
function diffView(txt) {
  return h('pre', { class: 'br-diff' }, String(txt || '(aucune différence)').split('\n').slice(0, 1500).map((l) =>
    h('span', { class: /^\+(?!\+\+)/.test(l) ? 'add' : /^-(?!--)/.test(l) ? 'del' : /^@@/.test(l) ? 'hunk' : '', text: `${l}\n` })));
}
function drawChanges() {
  const b = B(); const el = $('#br-ch'); if (!el) return;
  const sig = JSON.stringify([b.changes, b.sel, b.open, b.diff && b.diff.diff ? b.diff.diff.length : 0, b.busy, b.journal]);
  if (el.dataset.sig === sig) return; el.dataset.sig = sig;
  const chosen = b.changes.filter((c) => picked(b, c)).map((c) => c.path);
  const mine = b.changes.filter((c) => !c.byHub); const jr = b.changes.filter((c) => c.byHub);
  const msg = h('input', { id: 'br-msg', placeholder: 'Brains : modifications depuis Obsidian', value: b.msg, oninput: (e) => { b.msg = e.target.value; } });
  const publish = async () => {
    if (!chosen.length) { toast('Choisis au moins un fichier.'); return; }
    if (!(await confirmDialog({ title: `Publier ${chosen.length} fichier${chosen.length > 1 ? 's' : ''} aux agents ?`, text: 'Un commit est créé dans les Brains puis poussé : toutes les machines reçoivent ces changements (rôles, skills, workflows…) à leur prochaine synchronisation.', ok: 'Publier' }))) return;
    b.busy = true; drawChanges();
    try {
      const r = await api('/api/brains/publish', 'POST', { paths: chosen, message: b.msg });
      toast(r.error ? `Publié en partie : ${r.error}` : `Publié (${r.commit}). Les machines vont le recevoir.`); b.msg = ''; b.open = ''; b.diff = null;
    } catch (e) { toast(`Publication : ${e.message}`); }
    finally { b.busy = false; await loadChanges(true); S.hooks.refresh(); }
  };
  const revert = async (c) => {
    if (!(await confirmDialog({ title: `Annuler la modification de ${c.path} ?`, text: c.state === 'nouveau' ? 'Ce nouveau fichier est supprimé.' : 'Le fichier revient à la dernière version publiée.', ok: 'Annuler la modification', danger: true }))) return;
    try { await api('/api/brains/revert', 'POST', { path: c.path }); toast('Modification annulée.'); } catch (e) { toast(`Annulation : ${e.message}`); }
    await loadChanges(true);
  };
  const ST = { modifié: 'wait', nouveau: 'ok', supprimé: 'bad', renommé: 'wait' };
  fill(el,
    h('div', { class: 'br-chh' }, h('h3', { text: 'À relire avant de publier' }), h('span', { class: 'muted sm', text: b.changes.length ? `${mine.length} fichier${mine.length > 1 ? 's' : ''} modifié${mine.length > 1 ? 's' : ''} (Obsidian ou autre)${jr.length ? ` · ${jr.length} entrée${jr.length > 1 ? 's' : ''} de journal` : ''}` : 'aucune modification en attente' })),
    b.changes.length ? h('div', { class: 'br-list' }, [...mine, ...(b.journal ? jr : [])].map((c) => h('div', { class: `br-row${b.open === c.path ? ' open' : ''}`, 'data-path': c.path },
      h('div', { class: 'br-rh' },
        h('input', { type: 'checkbox', checked: picked(b, c), 'aria-label': `publier ${c.path}`, onchange: (e) => { b.sel[c.path] = e.target.checked; drawChanges(); } }),
        h('button', { class: 'br-name', title: 'voir les différences', onclick: () => openDiff(c.path) }, h('span', { class: 'mono', text: c.path }), c.from ? h('span', { class: 'muted sm', text: ` (avant : ${c.from})` }) : null),
        h('span', { class: `chip ${ST[c.state] || ''}`, text: c.state }), h('span', { class: 'grow' }),
        h('button', { class: 'ghost sm-btn', text: b.open === c.path ? 'Masquer' : 'Voir', onclick: () => openDiff(c.path) }),
        h('button', { class: 'ghost sm-btn danger', text: 'Annuler', title: 'revenir à la version publiée', onclick: () => revert(c) })),
      b.open === c.path ? (b.diff ? diffView(b.diff.diff) : h('div', { class: 'muted sm', text: 'Chargement…' })) : null)),
      jr.length ? h('button', { class: 'ghost br-jr', id: 'br-journal', onclick: () => { b.journal = !b.journal; drawChanges(); } }, b.journal ? 'Masquer le journal des sessions' : `+ ${jr.length} entrée${jr.length > 1 ? 's' : ''} du journal des sessions (écrit par le hub, non coché)`) : null,
      !mine.length ? h('p', { class: 'hint', text: 'Aucune modification faite à la main : seulement le journal des sessions, que le hub écrit lui-même.' }) : null) : h('p', { class: 'hint', text: 'Quand tu modifies les Brains dans Obsidian, les fichiers apparaissent ici : tu relis les différences, puis tu publies (les agents ne voient rien avant).' }),
    b.changes.length ? h('div', { class: 'row br-pub' }, msg, h('button', { class: 'primary', id: 'br-publish', disabled: b.busy || !chosen.length, text: b.busy ? 'Publication…' : `Publier ${chosen.length} fichier${chosen.length > 1 ? 's' : ''}`, onclick: publish })) : null);
}

function drawSearch() {
  const el = $('#br-res'); if (!el) return;
  fill(el, (S.searchRes || []).map((r) => h('div', { class: 'item' }, h('b', { text: r.title }), h('span', { class: 'muted mono', text: r.path }), h('div', { text: r.snippet }))));
}
