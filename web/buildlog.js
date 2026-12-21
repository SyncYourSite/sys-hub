// Journal de construction d'une application de test (relecture): la sortie de « docker compose … up --build » (ou, sur
// une machine sans Docker, celle de npm install puis de l'application), lue sur la machine qui la construit et montrée en
// direct dans la console de l'application de test et dans la carte « Application à tester » de la relecture.
// Lu toutes les 3 s tant que l'application démarre ou tourne et qu'un journal est à l'écran, une dernière fois à la fin.
import { S, h, api } from './core.js';

const ACTIVE = ['pending', 'starting', 'running'];
const EVERY = 3000;
const LOGS = new Map();           // run → { text, at, busy, files, final }
const SHOWN = new Map();          // « run:où » → déplié ou replié à la main (gardé quand la console se redessine)
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;
let timer = null;

const runOf = (id) => ((S.state && S.state.runs) || []).find((r) => r.id === id);
const isActive = (id) => { const r = runOf(id); return !r || ACTIVE.includes(r.state); };     // inconnu (pas encore chargé): on lit
const tail = (text, max) => { const ls = text.replace(/\n+$/, '').split('\n'); return (ls.length > max ? ['…', ...ls.slice(-max)] : ls).join('\n'); };
const fileText = async (id, f) => {
  try { const a = await api(`/api/runs/${id}/artifacts/${f}`); return typeof a?.text === 'string' ? a.text : typeof a === 'string' ? a : ''; }
  catch (e) { return e.status === 404 ? null : undefined; }             // null: absent; undefined: machine injoignable (on garde l'ancien)
};

/** Lit le journal du run: celui de Docker s'il existe, sinon l'installation puis l'application (machine sans Docker). */
async function read(id) {
  const c = LOGS.get(id) || { text: '', at: 0, busy: false, files: null, final: false };
  LOGS.set(id, c);
  if (c.busy) return false;
  c.busy = true; const was = c.text; const ended = !isActive(id);
  try {
    let docker = c.files === 'node' ? null : await fileText(id, 'preview-docker.log');
    if (docker === undefined) return false;
    if (docker !== null) { c.files = 'docker'; c.text = docker.replace(ANSI, ''); }
    else {
      const [inst, app] = await Promise.all([fileText(id, 'preview-install.log'), fileText(id, 'preview.log')]);
      if (inst || app) {
        c.files = 'node';
        c.text = [inst ? `── npm install ──\n${inst}` : '', app ? `── application ──\n${app}` : ''].filter(Boolean).join('\n').replace(ANSI, '');
      }
    }
    if (ended) c.final = true;
    return c.text !== was;
  } finally { c.busy = false; c.at = Date.now(); }
}

function paint(id) {
  const c = LOGS.get(id); if (!c) return;
  for (const pre of document.querySelectorAll(`pre[data-build-log="${id}"]`)) {
    const feed = pre.closest('.feed'); const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    pre.textContent = c.text ? tail(c.text, Number(pre.dataset.max) || 400)
      : isActive(id) ? 'Pas encore de sortie : la construction démarre…' : 'Journal plus disponible (application arrêtée avant un redémarrage du hub).';
    if (atEnd) pre.scrollTop = pre.scrollHeight;                         // il suivait la fin: il la suit encore
    if (feed && feed.__cc && feed.__cc.pinned) feed.scrollTop = feed.scrollHeight;
    const n = pre.closest('details')?.querySelector('.blog-n');
    if (n) n.textContent = c.text ? `${c.text.split('\n').length} lignes` : '';
  }
}

async function tick() {
  const ids = [...new Set([...document.querySelectorAll('pre[data-build-log]')].map((p) => p.dataset.buildLog))];
  if (!ids.length) { clearInterval(timer); timer = null; return; }
  for (const id of ids) {
    const c = LOGS.get(id);
    if (c && (c.final || c.busy || Date.now() - c.at < EVERY - 200)) continue;   // fini et déjà relu, ou lu il y a un instant
    if (await read(id)) paint(id); else if (!c) paint(id);
  }
}

/** Le journal de construction du run d'une application de test, à jour tout seul. max: lignes montrées (les dernières);
 *  open: déplié d'emblée (la console) ou replié (la carte de la relecture); where: l'endroit, pour garder ton choix. */
export function buildLog(id, { max = 400, open = true, where = 'console' } = {}) {
  const c = LOGS.get(id); const k = `${id}:${where}`;
  const pre = h('pre', { class: 'blog-pre mono', 'data-build-log': id, 'data-max': String(max), text: c && c.text ? tail(c.text, max) : 'Lecture du journal de construction…' });
  const el = h('details', { class: 'blog', open: SHOWN.has(k) ? SHOWN.get(k) : open, ontoggle: (e) => SHOWN.set(k, e.currentTarget.open) },
    h('summary', {}, h('span', { text: 'Journal de construction' }), h('span', { class: 'blog-n muted', text: c && c.text ? `${c.text.split('\n').length} lignes` : '' })), pre);
  if (!timer) timer = setInterval(() => { void tick(); }, EVERY);
  if (!c || (!c.final && Date.now() - c.at > 1000)) queueMicrotask(() => { void read(id).then(() => paint(id)); });
  return el;
}
/** Ce run est-il une application de test (celle d'une relecture)? */
export const isAppRun = (id) => !!runOf(id)?.preview;
