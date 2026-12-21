// Console façon Claude Code: la session d'un agent (et toutes ses reprises) redessinée comme dans le terminal.
//   ● texte de Claude     ● Outil(argument)  ⎿ résultat     diff rouge/vert des modifications     sous-agents dans leur propre fil
// Tout est construit avec h() (textContent): rien de ce que dit un agent n'est interprété comme du HTML.
import { S, h, fill, api, toast, draft, imagePicker, thumbs, pasteHint, pendingImages } from './core.js';
import { feedOf, imagesReady, sendOnce, isSending, lockWhileSending } from './blocks.js';
import { buildLog, isAppRun } from './buildlog.js';

const ACTIVE = ['running', 'starting', 'pending'];
const NAMES = { Edit: 'Update', MultiEdit: 'Update', Write: 'Write', Read: 'Read', Bash: 'Bash', Grep: 'Search', Glob: 'Search', TodoWrite: 'Update Todos', WebFetch: 'Fetch', WebSearch: 'Web Search', NotebookEdit: 'Update', LS: 'List' };
const lines = (s) => String(s ?? '').replace(/\n+$/, '').split('\n');
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
// chemins des worktrees du hub (…/.wt/<run>/src/app.ts) → chemin dans le dépôt (src/app.ts)
export function shortPath(p) {
  const s = String(p || ''); const i = s.indexOf('/.wt/');
  if (i < 0) return s;
  const rest = s.slice(i + 5); const j = rest.indexOf('/'); return j >= 0 ? rest.slice(j + 1) : rest;
}

// ---------- arbre: tours (lancement, reprises), messages, outils, sous-agents ----------
export function buildTree(chain) {
  const root = { kids: [] }; const tools = new Map(); const agents = [];
  const agentNode = (id, info = {}) => {
    let a = tools.get(id);
    if (!a) { a = { t: 'tool', name: 'Agent', id, agent: true, input: {}, kids: [], tools: 0, state: 'running', run: null }; tools.set(id, a); root.kids.push(a); agents.push(a); }
    if (info.description && !a.input.description) a.input.description = info.description;
    if (info.subagent_type && !a.input.subagent_type) a.input.subagent_type = info.subagent_type;
    return a;
  };
  chain.forEach((r, ri) => {
    root.kids.push({ t: 'turn', run: r, index: ri });
    const open = new Map();                 // dernier outil sans résultat par fil (vieux flux sans identifiants)
    for (const it of feedOf(r.id).items) {
      const m = it.meta || {};
      const scope = m.parent ? agentNode(m.parent) : root;
      const add = (n) => { scope.kids.push(n); return n; };
      switch (it.kind) {
        case 'text': add({ t: 'text', text: it.text }); break;
        case 'tool': {
          const name = m.tool || String(it.text).split(' ')[0];
          if (m.agent && m.id && tools.has(m.id)) { const a = tools.get(m.id); Object.assign(a.input, m.input || {}); a.run = a.run || r.id; break; }
          const n = { t: 'tool', name, id: m.id, input: m.input || null, text: it.text, res: null, agent: !!m.agent, kids: [], tools: 0, state: 'running', run: r.id };
          if (n.agent) { n.input = n.input || {}; agents.push(n); }
          if (m.id) tools.set(m.id, n);
          add(n); open.set(scope, n);
          if (scope !== root) scope.tools++;
          break;
        }
        case 'tool_result': {
          const target = (m.id && tools.get(m.id)) || open.get(scope);
          if (target && !target.res) {
            target.res = { text: it.text, error: !!m.error, patch: m.patch, lines: m.lines };
            if (target.agent && !(target.input && target.input.background)) target.state = m.error ? 'failed' : 'done';
            else if (!target.agent) target.state = m.error ? 'failed' : 'done';
            if (open.get(scope) === target) open.delete(scope);
          } else add({ t: 'orphan', text: it.text, error: !!m.error });
          break;
        }
        case 'agent': { const a = agentNode(m.id, m); a.run = a.run || r.id; if (a.state !== 'done') a.state = 'running'; if (m.background) a.input.background = true; break; }
        case 'agent_end': { const a = tools.get(m.id); if (a) { a.state = /fail|error|kill|stop/i.test(m.status || '') ? 'failed' : 'done'; a.summary = m.summary; } break; }
        case 'denied': add({ t: 'denied', text: it.text }); break;
        case 'final': root.kids.push({ t: 'final', text: it.text }); break;
        case 'error': add({ t: 'error', text: it.text }); break;
        case 'raw': { const last = scope.kids[scope.kids.length - 1]; if (last && last.t === 'raw') last.lines.push(it.text); else add({ t: 'raw', lines: [it.text] }); break; }
        case 'system': if (!/^session .* démarrée$/.test(it.text)) add({ t: 'sys', text: it.text }); break;
        default: add({ t: 'sys', text: it.text });
      }
    }
  });
  // un sous-agent dont la session s'est arrêtée sans notification de fin a été interrompu
  const stateOf = new Map(chain.map((r) => [r.id, r.state]));
  for (const n of tools.values()) if (n.state === 'running' && n.run && !ACTIVE.includes(stateOf.get(n.run))) n.state = 'stopped';
  return { root, agents };
}

// ---------- rendu ----------
function toolArg(n) {
  const i = n.input || {}; const rest = String(n.text || '').split(' ').slice(1).join(' ');
  if (n.agent) return i.description || rest;
  switch (n.name) {
    case 'Bash': return lines(i.command || rest)[0].slice(0, 120);
    case 'Edit': case 'MultiEdit': case 'Write': case 'Read': case 'NotebookEdit': return shortPath(i.file_path || rest);
    case 'Grep': case 'Glob': return `pattern: "${(rest || '').slice(0, 80)}"`;
    case 'TodoWrite': return '';
    default: return shortPath(rest).slice(0, 120);
  }
}
// diff minimal ligne à ligne (LCS) quand Claude n'a pas fourni de structuredPatch
function lineDiff(a, b) {
  const A = lines(a).slice(0, 300), B = lines(b).slice(0, 300); const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { out.push(` ${A[i]}`); i++; j++; }
    else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) { out.push(`-${A[i]}`); i++; }
    else { out.push(`+${B[j]}`); j++; }
  }
  return [{ oldStart: 1, newStart: 1, lines: out }];
}
function diffRows(hunks) {
  const rows = [];
  for (const hk of hunks) {
    let o = hk.oldStart || 1, w = hk.newStart || 1;
    for (const l of hk.lines) {
      const c = l[0]; const text = l.slice(1);
      if (c === '+') rows.push({ k: 'add', no: w++, text });
      else if (c === '-') rows.push({ k: 'del', no: o++, text });
      else if (c === '\\') continue;
      else { rows.push({ k: 'ctx', no: w, text }); o++; w++; }
    }
    rows.push({ k: 'gap' });
  }
  rows.pop();
  // ne garder que 2 lignes de contexte autour des changements, comme le terminal
  const near = rows.map((r, i) => r.k === 'add' || r.k === 'del' || rows.slice(Math.max(0, i - 2), i + 3).some((x) => x.k === 'add' || x.k === 'del'));
  const out = []; let skipped = false;
  rows.forEach((r, i) => { if (near[i] && r.k !== 'gap') { if (skipped && out.length) out.push({ k: 'gap' }); out.push(r); skipped = false; } else skipped = true; });
  return out;
}
function more(ctx, key, total, shown) {
  if (total <= shown) return null;
  const open = ctx.open.has(key);
  const tog = (e) => { e.stopPropagation(); open ? ctx.open.delete(key) : ctx.open.add(key); ctx.redraw(); };
  // aussi au clavier: Tab y arrive, Entrée ou Espace déplie ou replie (et le focus reste dessus après le redessin)
  return h('div', { class: 'cc-more', role: 'button', tabindex: '0', 'aria-expanded': String(open), 'data-key': `cc-more:${key}`, text: open ? 'réduire' : `… +${plural(total - shown, 'ligne', 'lignes')}`, onclick: tog,
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tog(e); } } });
}
function clipLines(ctx, key, arr, max, cls) {
  const all = ctx.open.has(key); const shown = all ? arr : arr.slice(0, max);
  return [h('div', { class: `cc-out ${cls || ''}` }, shown.map((l) => h('div', { text: l || ' ' }))), more(ctx, key, arr.length, max)];
}
const elbow = (...kids) => h('div', { class: 'cc-res' }, h('span', { class: 'cc-el', text: '⎿' }), h('div', { class: 'cc-rb' }, kids));

function resultOf(n, ctx) {
  const key = n.id || `${n.name}:${n.text}`; const r = n.res; const i = n.input || {};
  if (!r) return elbow(h('span', { class: n.state === 'stopped' ? 'muted' : 'cc-wait', text: n.state === 'stopped' ? 'interrompu' : 'en cours…' }));
  if (r.error && /Permission for this tool use was denied|requires approval|haven't granted it yet/i.test(r.text)) {
    // refus de Claude Code: un long paragraphe en anglais → une ligne claire (et les morceaux refusés quand il les cite)
    const parts = (/following parts require approval:\s*([\s\S]*?)(?:\n|$)/i.exec(r.text) || [])[1];
    return elbow(h('span', { class: 'bad', text: 'Refusé : pas dans les outils autorisés de cet agent.' }), parts ? h('div', { class: 'muted cc-why', text: `Parties à autoriser : ${parts.slice(0, 200)}${parts.length > 200 ? '…' : ''}` }) : null);
  }
  if (r.error) return elbow(clipLines(ctx, key, lines(r.text.replace(/<\/?tool_use_error>/g, '')), ctx.compact ? 2 : 8, 'bad'));
  switch (n.name) {
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': {
      const hunks = r.patch && r.patch.length ? r.patch : i.old_string !== undefined ? lineDiff(i.old_string, i.new_string || '') : null;
      if (!hunks) return elbow(h('span', { text: r.text.split('\n')[0] }));
      const rows = diffRows(hunks); const add = rows.filter((x) => x.k === 'add').length, del = rows.filter((x) => x.k === 'del').length;
      const max = ctx.compact ? 6 : 40; const shown = ctx.open.has(key) ? rows : rows.slice(0, max);
      return elbow(h('div', { text: `${shortPath(i.file_path)} modifié : ${plural(add, 'ajout', 'ajouts')}, ${plural(del, 'suppression', 'suppressions')}` }),
        h('div', { class: 'cc-diff' }, shown.map((x) => (x.k === 'gap' ? h('div', { class: 'gap', text: '⋯' })
          : h('div', { class: x.k }, h('span', { class: 'no', text: String(x.no) }), h('span', { class: 'sg', text: x.k === 'add' ? '+' : x.k === 'del' ? '-' : ' ' }), h('span', { class: 'tx', text: x.text || ' ' }))))),
        more(ctx, key, rows.length, max));
    }
    case 'Write': {
      const c = i.content !== undefined ? lines(i.content) : null;
      return elbow(h('div', { text: `${plural(c ? c.length : i.lines || 0, 'ligne écrite', 'lignes écrites')} dans ${shortPath(i.file_path)}` }),
        c ? clipLines(ctx, key, c.map((l, k) => `${String(k + 1).padStart(3)}  ${l}`), ctx.compact ? 3 : 10, 'code') : null);
    }
    case 'Read': return elbow(h('span', { text: plural(r.lines || lines(r.text).length, 'ligne lue', 'lignes lues') }));
    case 'Grep': case 'Glob': { const ls = r.text ? lines(r.text) : []; return elbow(h('div', { text: plural(ls.length, 'résultat', 'résultats') }), ctx.compact ? null : clipLines(ctx, key, ls, 8)); }
    case 'TodoWrite': {
      const todos = i.todos || [];
      return elbow(todos.map((t) => h('div', { class: `cc-todo ${t.status}`, text: `${t.status === 'completed' ? '☒' : t.status === 'in_progress' ? '◼' : '☐'} ${t.content}` })));
    }
    default: { const ls = r.text ? lines(r.text) : ['(aucune sortie)']; return elbow(clipLines(ctx, key, ls, ctx.compact ? 3 : 20)); }
  }
}

const AGENT_STATE = { running: 'en cours', done: 'terminé', failed: 'échec', stopped: 'interrompu' };
export const agentLabel = (a) => a.input.subagent_type || 'Agent';
function agentBlock(n, ctx) {
  const open = !ctx.compact || ctx.open.has(`ag:${n.id}`);
  const kids = n.kids; const shown = ctx.compact ? kids.slice(-3) : kids;
  const status = `${AGENT_STATE[n.state] || n.state} (${plural(n.tools, 'outil', 'outils')})${n.input.background ? ' · arrière-plan' : ''}`;
  return h('div', { class: `cc-node cc-agent ${n.state}`, 'data-agent': n.id },
    h('div', { class: 'cc-head' }, h('span', { class: `cc-dot ${n.state}`, text: '●' }), h('b', { text: agentLabel(n) }), h('span', { class: 'cc-arg', text: `(${toolArg(n)})` }),
      ctx.onAgent ? h('button', { class: 'cc-focus ghost', text: 'ouvrir le fil', title: 'Voir seulement ce sous-agent', onclick: (e) => { e.stopPropagation(); ctx.onAgent(n.id); } }) : null),
    open && shown.length ? h('div', { class: 'cc-thread' }, kids.length > shown.length ? h('div', { class: 'cc-more', text: `… ${plural(kids.length - shown.length, 'élément plus haut', 'éléments plus haut')}` }) : null, shown.map((k) => nodeEl(k, ctx))) : null,
    elbow(h('span', { class: n.state === 'running' ? 'cc-wait' : n.state === 'failed' ? 'bad' : '', text: status }), !ctx.compact && n.summary ? h('div', { class: 'cc-sum', text: n.summary }) : null));
}

// ce que l'utilisateur (ou le hub) a envoyé pour démarrer ce tour, débarrassé de l'enrobage ajouté par le hub (dont la liste
// « ## Images jointes » ajoutée à la fin quand tu joins des captures: elles s'affichent en vignettes sous ton message)
const IMAGES_PART = /\n*## Images jointes\n[\s\S]*$/;
export function turnLabel(r, index) {
  const p = String(r.prompt || '').replace(IMAGES_PART, '');
  let m = /^Réponse de l'utilisateur à ta question « ([\s\S]*?) »:\n([\s\S]*?)\n\nContinue ta tâche\.$/.exec(p);
  if (m) return { who: `Ta réponse à « ${m[1].slice(0, 80)} »`, text: m[2] };
  m = /^Message de l'utilisateur \(tu avais été interrompu\):\n([\s\S]*?)\n\nPrends-le en compte et continue\.$/.exec(p);
  if (m) return { who: 'Ton message (agent interrompu)', text: m[1] };
  m = /^L'utilisateur t'autorise maintenant: (.*?)\. Reprends/.exec(p);
  if (m) return { who: 'Autorisation accordée', text: m[1] };
  if (r.chat) return { who: 'Toi', text: p };
  if (r.kind === 'script') return { who: index === 0 ? 'Script' : 'Script relancé', text: p || '' };
  if (/^Correction demandée/.test(p)) return { who: 'Ta correction (relecture)', text: p };
  return { who: index === 0 ? 'Mission envoyée par le workflow' : r.parent ? 'Relance' : `Nouveau passage (${index + 1})`, text: p };
}
function turnEl(n, ctx) {
  const { who, text } = turnLabel(n.run, n.index); const key = `turn:${n.run.id}`;
  const ls = lines(text); const max = ctx.compact ? 1 : 4;
  // les images envoyées avec ce message (contrat: attachments de l'entrée de la session), en vignettes sous le texte
  const att = (n.run.attachments || []).filter((a) => a && a.url);
  return h('div', { class: `cc-turn${n.run.chat || /^Ta|^Ton/.test(who) ? ' me' : ''}${att.length ? ' has-img' : ''}` }, h('div', { class: 'cc-who', text: who }),
    text ? h('div', { class: 'cc-prompt' }, h('span', { class: 'cc-gt', text: '>' }), h('div', {}, (ctx.open.has(key) ? ls : ls.slice(0, max)).map((l) => h('div', { text: l || ' ' })), more(ctx, key, ls.length, max))) : null,
    att.length ? thumbs(att, { size: ctx.compact ? 40 : 56 }) : null);
}
function nodeEl(n, ctx) {
  switch (n.t) {
    case 'turn': return turnEl(n, ctx);
    case 'text': return h('div', { class: 'cc-node cc-text' }, h('span', { class: 'cc-dot txt', text: '●' }), h('div', { class: 'cc-body', text: n.text }));
    case 'tool':
      if (n.agent) return agentBlock(n, ctx);
      return h('div', { class: `cc-node cc-tool ${n.state}` },
        h('div', { class: 'cc-head' }, h('span', { class: `cc-dot ${n.state}`, text: '●' }), h('b', { text: NAMES[n.name] || n.name }), toolArg(n) ? h('span', { class: 'cc-arg', text: `(${toolArg(n)})` }) : null),
        resultOf(n, ctx));
    case 'orphan': return elbow(h('span', { class: n.error ? 'bad' : 'muted', text: lines(n.text).slice(0, 3).join('\n') }));
    case 'denied': return h('div', { class: 'cc-node cc-denied' }, h('span', { class: 'cc-dot failed', text: '●' }), h('div', { class: 'cc-body', text: n.text }));
    case 'error': return h('div', { class: 'cc-node cc-error' }, h('span', { class: 'cc-dot failed', text: '●' }), h('div', { class: 'cc-body', text: n.text }));
    case 'final': return h('div', { class: 'cc-final', text: `✻ ${n.text}` });
    case 'raw': return h('div', { class: 'cc-raw' }, clipLines(ctx, `raw:${n.lines[0]}:${n.lines.length}`, n.lines, ctx.compact ? 4 : 60));
    default: return h('div', { class: 'cc-sys', text: n.text });
  }
}

/** Dessine la console d'une session dans el. chain = [{id, prompt, state, chat, parent, kind}] (une étape: tous ses passages et reprises).
 *  opts: { compact, focus (id d'un sous-agent), onAgent(id) }. Ne redessine que si quelque chose a changé. */
export function renderConsole(el, chain, opts = {}) {
  const ctx = (el.__cc ||= { open: new Set(), pinned: true });
  // « collé en bas » comme un terminal: ne change que quand on fait défiler soi-même. Mesurer avant chaque rendu ne
  // marche pas: un premier rendu hors de la page (hauteur 0) ou une grosse arrivée de sortie laissait la vue en haut.
  if (!ctx.watching) {
    ctx.watching = true;
    const atEnd = () => el.scrollTop + el.clientHeight >= el.scrollHeight - 40;
    el.addEventListener('scroll', () => { ctx.pinned = atEnd(); }, { passive: true });
    // affiché, agrandi ou rétréci: s'il suivait la fin, il la suit encore
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => { if (ctx.pinned) el.scrollTop = el.scrollHeight; }).observe(el);
    ctx.atEnd = atEnd;
  }
  ctx.compact = !!opts.compact; ctx.onAgent = opts.onAgent;
  // ouvrir ou replier un bloc à la main: la vue reste où on lit
  ctx.redraw = () => { ctx.sig = ''; ctx.keep = true; try { renderConsole(el, chain, opts); } finally { ctx.keep = false; } ctx.pinned = ctx.atEnd(); };
  const sig = JSON.stringify([chain.map((r) => [r.id, r.state, feedOf(r.id).items.length]), opts.focus || '', ctx.compact, [...ctx.open]]);
  if (sig === ctx.sig) return ctx.tree; ctx.sig = sig;
  const tree = ctx.tree = buildTree(chain);
  let nodes = tree.root.kids;
  const focus = opts.focus && tree.agents.find((a) => a.id === opts.focus);
  if (focus) nodes = [{ t: 'turn', run: { id: focus.id, prompt: focus.input.prompt || focus.input.description || '', kind: 'agent' }, index: 0 }, ...focus.kids];
  // compact: les 30 derniers blocs. Tant que tu lis plus haut (pas collé en bas), la fenêtre ne glisse plus: les nouveaux blocs
  // s'ajoutent en dessous sans faire bouger ce que tu lis; revenu en bas, elle reprend les 30 derniers
  if (ctx.compact && nodes.length > 30) {
    const k = opts.focus || ''; const keep = !ctx.pinned && ctx.from !== undefined && ctx.fromOf === k && ctx.from <= nodes.length - 30;
    ctx.from = keep ? ctx.from : nodes.length - 30; ctx.fromOf = k; nodes = nodes.slice(ctx.from);
  } else ctx.from = undefined;
  const body = nodes.length ? nodes.map((n) => (focus && n.t === 'turn' ? h('div', { class: 'cc-turn' }, h('div', { class: 'cc-who', text: `Sous-agent ${agentLabel(focus)} : sa mission` }), h('div', { class: 'cc-prompt' }, h('span', { class: 'cc-gt', text: '>' }), h('div', { text: n.run.prompt }))) : nodeEl(n, ctx)))
    : h('div', { class: 'hint', text: 'en attente de la première sortie…' });
  // l'application de test d'une relecture: son journal de construction, en direct, sous ses étapes
  const app = !focus && chain.find((r) => r.preview || isAppRun(r.id));
  fill(el, body, app ? buildLog(app.id, { max: ctx.compact ? 14 : 400 }) : null);
  if (ctx.pinned && !ctx.keep) el.scrollTop = el.scrollHeight;
  return tree;
}

/** Liste des sous-agents d'une session: état, type, mission, nombre d'outils. Clic = ouvrir son fil. */
export function agentList(agents, { onPick, focus } = {}) {
  if (!agents.length) return h('div', { class: 'hint', text: 'Aucun sous-agent lancé dans cette session.' });
  return h('div', { class: 'cc-agents' }, agents.map((a) => h('button', { class: `cc-ag ${a.state}${focus === a.id ? ' on' : ''}`, 'data-agent': a.id, onclick: () => onPick && onPick(a.id) },
    h('span', { class: `cc-dot ${a.state}`, text: '●' }), h('span', { class: 'cc-agt' }, h('b', { text: agentLabel(a) }), h('span', { text: a.input.description || '' })),
    h('span', { class: 'cc-agn', text: `${AGENT_STATE[a.state] || a.state} · ${plural(a.tools, 'outil', 'outils')}` }))));
}

// ---------- invite: écrire à un agent (ou lancer le workflow) comme dans Claude Code ----------
// target: { kind: 'run', runId, state, waitingFor, label } | { kind: 'launch', pipeline, label } | { kind: 'none', label }
const HOW = {
  answer: 'Ta réponse part directement à l\'agent, qui reprend sa session.',
  approval: 'Cet agent attend une autorisation : utilise « Autoriser » ou « Continuer sans » au-dessus.',
  interrupt: 'L\'agent travaille : il s\'arrête proprement, lit ton message et continue dans la même session.',
  chat: 'La session est finie : ton message la reprend (sans relancer la suite du workflow).',
  resume: 'Le workflow est bloqué sur cette étape : ton message relance l\'agent, puis la suite du workflow repart (jusqu\'à ta relecture).',
  launch: 'Entrée lance un nouveau passage de ce workflow avec ta tâche.',
};
export function modeOf(t) {
  if (!t || t.kind === 'none') return 'none';
  if (t.kind === 'launch') return 'launch';
  if (t.state === 'waiting_human') return t.waitingFor === 'question' ? 'answer' : 'approval';
  if (['running', 'starting', 'pending'].includes(t.state)) return 'interrupt';
  return t.canChat === false ? 'none' : t.stuck ? 'resume' : 'chat';
}
// les images partent avec un message à un agent (réponse, interruption, discussion, reprise), pas avec un lancement
const WITH_IMAGES = ['answer', 'interrupt', 'chat', 'resume'];
const NO_LAUNCH_IMG = 'Les images partent avec un message à un agent, pas avec un lancement.';
export function composer(key, { onSent, picker } = {}) {
  let target = null;
  const ta = draft(key, h('textarea', { class: 'cmp-in', rows: 1, placeholder: '' }));
  const who = h('div', { class: 'cmp-who' }); const how = h('div', { class: 'cmp-how hint' });
  const go = h('button', { class: 'primary cmp-go', text: 'Envoyer', title: 'Entrée pour envoyer, Maj+Entrée pour aller à la ligne' });
  // images collées (Cmd+V), déposées ou jointes: au-dessus de la ligne d'envoi, gardées sous la clé du brouillon. Un lancement
  // (ou une fenêtre où l'on ne peut pas écrire) n'en prend pas: collées, déposées, elles sont refusées en le disant, rien ne part
  // ni n'est gardé. Celles déjà jointes à un message restent visibles quel que soit le destinataire: jamais rien de caché.
  const pk = imagePicker({ key, compact: true, onChange: () => hint(),
    refuse: () => { const m = modeOf(target); return WITH_IMAGES.includes(m) ? null : m === 'launch' ? NO_LAUNCH_IMG : how.textContent || 'Choisis d\'abord l\'agent à qui écrire.'; } }).bind(ta);
  const el = h('div', { class: 'composer' }, h('div', { class: 'cmp-top' }, who, picker || null), pk.el, h('div', { class: 'cmp-row' }, h('span', { class: 'cmp-gt', text: '>' }), ta, pk.btn, go), how);
  pk.el.classList.add('cmp-imgs');
  const grow = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(180, ta.scrollHeight)}px`; };
  // un envoi à la fois sous cette clé (blocks.js): Entrée deux fois pendant que les images partent n'envoie pas deux fois; le
  // destinataire est celui de l'instant où tu as appuyé, même si la fenêtre choisie change pendant l'attente
  function send() {
    const t = target; const mode = modeOf(t);
    if (mode === 'none' || mode === 'approval') return;
    const imgs = WITH_IMAGES.includes(mode);
    return sendOnce(key, () => set(target), async () => {
      if (imgs && !(await imagesReady(pk, go))) return;
      const ids = imgs ? pk.ids() : []; const text = ta.value.trim() || (ids.length ? 'Voir les images jointes.' : '');
      if (!text) return;
      const withImg = ids.length ? ` (avec ${ids.length > 1 ? `${ids.length} images` : 'l\'image'})` : '';
      try {
        let r;
        if (mode === 'launch') { r = await api('/api/pipeline-runs', 'POST', { pipeline: t.pipeline, task: text, repo: t.repo }); toast(`Workflow lancé${t.repo ? ` sur ${t.repo}` : ''}.`); }
        else { r = await api(`/api/runs/${t.runId}/message`, 'POST', ids.length ? { text, images: ids } : { text }); toast(r.mode === 'resume' ? `Message envoyé${withImg} : l'agent reprend, puis la suite du workflow repart.` : r.mode === 'answer' ? `Réponse envoyée${withImg}, l'agent reprend.` : r.mode === 'interrupt' ? `Message envoyé${withImg} : l'agent s'arrête puis reprend avec ton message.` : `Message envoyé${withImg}, l'agent reprend la session.`); }
        ta.value = ''; delete S.drafts[key]; if (ids.length) pk.clear(ids); grow();      // envoyé: texte et images partent; en échec, tout reste
        if (onSent) await onSent(r, mode); else await S.hooks.refresh();
      } catch (e) { toast(`Erreur: ${e.message}`); }
    });
  }
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  ta.addEventListener('input', grow); go.addEventListener('click', send);
  // la ligne sous l'invite: ce qui se passera; pour un lancement avec des images déjà jointes, ce qu'elles deviennent
  function hint() {
    const mode = modeOf(target);
    how.textContent = mode === 'none' ? (target && target.why) || 'Choisis une fenêtre d\'agent.'
      : HOW[mode] + (mode === 'launch' && pendingImages(key) ? ' Les images jointes ne partent pas avec un lancement : elles attendent ton prochain message à un agent (× pour les retirer).' : '');
  }
  function set(t) {
    target = t; const mode = modeOf(t); const busy = isSending(key);
    fill(who, h('span', { class: 'muted', text: mode === 'launch' ? 'Nouvelle tâche : ' : 'À : ' }), h('b', { text: t ? t.label : '' }));
    // le nom de l'agent dans le nom accessible (la ligne « À : » est masquée dans les terminaux du cockpit)
    if (t && t.label && mode !== 'launch') { ta.setAttribute('aria-label', `Message à ${t.label}`); go.setAttribute('aria-label', `Envoyer à ${t.label}`); }
    else { ta.removeAttribute('aria-label'); go.removeAttribute('aria-label'); }
    hint();
    const imgs = WITH_IMAGES.includes(mode);
    ta.placeholder = { resume: 'Dis à l\'agent ce qu\'il doit corriger pour débloquer le workflow…', answer: 'Réponds à l\'agent…', interrupt: 'Écris à l\'agent…', chat: 'Continue la discussion avec cet agent…', launch: 'Décris la tâche à faire…', approval: 'En attente de ton autorisation', none: '' }[mode] + (imgs ? ` ${pasteHint()}` : '');
    // pendant un envoi le champ est figé (le focus y reste) et « Envoyer » attend; fermé, les deux sont grisés
    const off = mode === 'none' || mode === 'approval'; ta.disabled = off; ta.readOnly = busy; go.disabled = off || busy;
    go.title = off ? how.textContent : 'Entrée pour envoyer, Maj+Entrée pour aller à la ligne';       // grisé: l'info-bulle dit pourquoi
    pk.btn.hidden = !imgs;              // les vignettes restent (vides, elles ne prennent aucune place)
    el.dataset.mode = mode;
  }
  set(null);
  lockWhileSending(key, () => set(target));         // reconstruite pendant un envoi (panneau redessiné): grisée jusqu'à sa fin
  return { el, set, focus: () => ta.focus(), images: pk };
}
