// Journal lisible: chaque ligne technique devient une phrase (« build a démarré », « branche envoyée sur GitHub »), avec
// la machine, le projet et la branche. Les vérifications de routine qui réussissent (santé, suivi, fichiers absents…) sont
// masquées; les erreurs restent toujours visibles. Le mode « Technique » de la page Activité montre tout, tel quel.
import { S, h, tint } from './core.js';
import { icon } from './flow.js';

const ROLE_ICON = { build: 'code', qa: 'test', test: 'test', architect: 'design', review: 'eye', docs: 'doc' };
const clock = (ts) => new Date(ts).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function runOf(id) {
  const r = id && S.state && S.state.runs.find((x) => x.id === id); if (!r) return null;
  const pr = r.pipelineRunId && S.state.pipelineRuns.find((p) => p.id === r.pipelineRunId);
  const who = r.preview ? 'L\'application de test' : `${r.stepId || r.role || 'La session'}${r.chat ? ' (discussion)' : ''}`;
  const ico = r.preview ? 'play' : ROLE_ICON[r.role] || (r.stepId === 'scan' ? 'shield' : r.role ? 'agent' : 'term');
  return { r, who, ico, pipeline: pr ? pr.pipeline : null };
}
// « Agent {"description":"Repérer…"} » → « Agent · Repérer… » (l'entrée JSON des outils est souvent tronquée: on lit le champ utile)
function tool(t) {
  const m = /^(\S+) (\{.*)$/s.exec(String(t || '')); if (!m) return t;
  let v = null; try { const j = JSON.parse(m[2]); v = j.description || j.command || j.file_path || j.pattern || j.url || j.prompt || null; } catch { /* tronqué */ }
  if (!v) { const f = /"(description|command|file_path|pattern|url|prompt)":"((?:[^"\\]|\\.)*)/.exec(m[2]); v = f ? f[2].replace(/\\n/g, ' ').replace(/\\"/g, '"') : null; }
  return v ? `${m[1]} · ${v}` : m[1];
}
const say = (t, n = 220) => { const s = String(t || '').replace(/\S*\/\.wt\/[^/\s]+\//g, '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/** Ligne du journal → { tone, ico, text, quote?, run } ou null quand c'est du bruit de routine. */
export function humanize(it) {
  const ctx = runOf(it.run); const who = ctx ? ctx.who : 'Une session';
  const bad = it.level === 'error' || it.level === 'warn';
  if (it.source === 'machine' && it.kind === 'ssh') {
    const cmd = it.text.split(' ')[0];
    if (bad) return { tone: 'bad', ico: 'server', text: `${it.node} : la commande « ${cmd} » a échoué`, quote: say(it.text.replace(/^.*?→ /, '')), run: it.run };
    if (cmd === 'push') return { tone: 'ok', ico: 'repo', text: `Branche ${ctx && ctx.r.branch ? ctx.r.branch : ''} envoyée sur GitHub`.replace('  ', ' '), run: it.run };
    return null;                                                     // santé, démarrage, suivi, fichiers absents, relais…: routine
  }
  if (it.source === 'machine' && it.kind === 'stderr') return null;  // déjà visible dans la console de la session
  if (it.source === 'hub' && it.kind === 'run') {
    const st = (/→ (\w+)/.exec(it.text) || [])[1];
    const note = (/: (.*)$/.exec(it.text.replace(/^run \S+ → \w+( \([^)]*\))?/, '')) || [])[1];
    if (ctx && ctx.r.preview) {
      if (st === 'running') return { tone: 'info', ico: 'play', text: 'L\'application de test démarre pour ta relecture', run: it.run };
      if (st === 'failed' || st === 'lost') return { tone: 'bad', ico: 'play', text: 'L\'application de test n\'a pas démarré', quote: say(note), run: it.run };
      if (st === 'done' || st === 'cancelled') return { tone: 'muted', ico: 'play', text: 'Application de test arrêtée', run: it.run };
      return null;
    }
    const ico = ctx ? ctx.ico : 'agent';
    if (st === 'running') return { tone: 'info', ico, text: ctx && ctx.r.parentRunId ? `${who} reprend` : `${who} a démarré`, run: it.run };
    if (st === 'waiting_human') return { tone: 'warn', ico, text: `${who} attend ta réponse`, run: it.run };
    if (st === 'done') return { tone: 'ok', ico, text: `${who} a terminé${ctx && ctx.r.cost ? ` · ${ctx.r.cost.toFixed(2)} $` : ''}`, run: it.run };
    if (st === 'failed') return { tone: 'bad', ico, text: `${who} a échoué`, quote: say(note), run: it.run };
    if (st === 'lost') return { tone: 'bad', ico, text: `${who} ne répond plus`, quote: say(note), run: it.run };
    if (st === 'cancelled') return { tone: 'muted', ico, text: `${who} a été arrêté`, run: it.run };
    return null;                                                     // starting: suivi aussitôt de « a démarré »
  }
  if (it.source === 'hub' && it.kind === 'node') {
    const st = it.text.split(': ').pop();
    return st === 'ok' ? { tone: 'ok', ico: 'server', text: `${it.node} est joignable` } : { tone: st === 'degraded' ? 'warn' : 'bad', ico: 'server', text: `${it.node} : ${st === 'down' ? 'injoignable' : st === 'degraded' ? 'à vérifier (Claude pas connecté, ou un dépôt injoignable)' : st}` };
  }
  if (it.source === 'hub' && it.kind === 'mcp') return bad ? { tone: 'bad', ico: 'gear', text: `${it.node} : connexions MCP à vérifier`, quote: say(it.text) } : null;   // rappel à chaque contrôle
  if (it.source === 'hub' && it.kind === 'setup') {
    const m = /^installation (\S+): (.*?)(…| → (ok|skipped|manual|failed|pending|running)(?: \((.*)\))?)$/s.exec(it.text);   // un titre d'étape peut contenir « → »
    if (!m) return { tone: bad ? 'bad' : 'muted', ico: 'server', text: say(it.text, 160) };
    if (m[3] === '…') return null;                                   // « en cours… »: le résultat suit
    const ok = m[4] === 'ok' || m[4] === 'skipped';
    if (ok && !/^Machine activée/.test(m[2])) return null;            // étapes réussies: visibles en mode Technique
    if (ok) return { tone: 'ok', ico: 'server', text: /^VM Docker/.test(m[5] || '') ? `Installation de ${m[1]} terminée : la VM Docker est prête` : `Installation de ${m[1]} terminée : la machine reçoit des sessions` };
    return { tone: ok ? 'muted' : m[4] === 'manual' ? 'warn' : 'bad', ico: 'server', text: `Installation de ${m[1]} · ${m[2]}${ok ? ' ✓' : m[4] === 'manual' ? ' : action de ta part' : ' : échec'}`, quote: ok ? null : say(m[5]) };
  }
  if (it.source === 'hub' && it.kind === 'review') return { tone: 'info', ico: 'person', text: it.text.startsWith('aperçu prêt') ? 'Application de test prête pour ta relecture' : say(it.text) };
  if (it.source === 'hub') return { tone: bad ? 'bad' : 'muted', ico: it.kind === 'setup' ? 'server' : it.kind === 'proposal' ? 'doc' : 'gear', text: say(it.text, 160) };
  if (it.source === 'session') {
    const ico = ctx ? ctx.ico : 'agent';
    if (it.kind === 'text') return { tone: 'say', ico, text: `${who} :`, quote: say(it.text, 260), run: it.run };
    if (it.kind === 'tool') return { tone: 'tool', ico, text: `${who} › ${say(tool(it.text), 120)}`, run: it.run };
    if (it.kind === 'error' || it.kind === 'denied') return { tone: 'bad', ico, text: it.kind === 'denied' ? `${who} : action refusée` : `${who} : erreur`, quote: say(it.text), run: it.run };
    if (it.kind === 'agent') return { tone: 'info', ico: 'agent', text: `${who} lance un sous-agent`, quote: say(it.text, 160), run: it.run };
    if (it.kind === 'agent_end') return { tone: 'ok', ico: 'agent', text: 'Sous-agent terminé', quote: say(it.text, 160), run: it.run };
    return null;                                                     // résultats d'outils, début/fin de session: dans la console
  }
  return { tone: 'muted', ico: 'gear', text: say(it.text) };
}

/** Une ligne lisible. prev = la ligne précédente affichée: le contexte (machine · projet · branche) n'est répété que s'il change. */
export function storyLine(it, prev) {
  const x = humanize(it); if (!x) return null;
  const ctx = runOf(x.run);
  const key = x.run || (it.node ? `n:${it.node}` : '');
  const same = !!(prev && prev.key && prev.key === key);
  const chips = !same && (it.node || ctx) ? h('div', { class: 'st-c' },
    it.node ? tint(h('span', { class: 'nd', title: 'Machine', text: it.node }), it.node) : null,
    ctx && ctx.r.repo ? h('span', { class: 'st-repo', title: 'Projet' }, icon('repo', 'xs'), ctx.r.repo) : null,
    ctx && ctx.r.branch ? h('span', { class: 'st-br', title: 'Branche', text: ctx.r.branch }) : null,
    ctx && ctx.pipeline ? h('span', { class: 'st-wf', title: 'Workflow', text: ctx.pipeline }) : null) : null;
  const el = h('div', { class: `st ${x.tone}${same ? ' cont' : ''}`, 'data-run': x.run || '' },
    h('span', { class: 'st-ic' }, icon(x.ico)),
    h('div', { class: 'st-b' }, h('div', { class: 'st-t' }, h('span', { text: x.text }), h('span', { class: 'st-time', text: clock(it.ts) })),
      x.quote ? h('div', { class: 'st-q', text: x.quote }) : null, chips));
  el.__story = { run: x.run, key };
  return el;
}
/** Remplit el avec les lignes lisibles de items (les plus récentes en bas). */
export function fillStory(el, items, max = 200) {
  const out = []; let prev = null;
  for (const it of items) { const l = storyLine(it, prev); if (l) { out.push(l); prev = l.__story; } }
  el.replaceChildren(...out.slice(-max));
  el.__prev = prev;
  if (!out.length) el.append(h('div', { class: 'empty', text: 'Rien de notable pour l\'instant : tes agents apparaîtront ici dès qu\'ils travaillent.' }));
}
/** Ajoute un élément en direct à el (sans tout redessiner). */
export function appendStory(el, it, max = 200) {
  const l = storyLine(it, el.__prev); if (!l) return false;
  const e = el.querySelector(':scope > .empty'); if (e) e.remove();
  el.append(l); el.__prev = l.__story;
  while (el.children.length > max) el.firstChild.remove();
  return true;
}
