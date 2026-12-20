// Blocs réutilisés partout: actions sur un agent (question, autorisation, porte, interruption), fils conducteurs, lignes de journal.
import { S, api, act, h, fill, toast, draft, WIDE, clock, confirmDialog, tint, splitRule, imagePicker, offWhy, pasteHint } from './core.js';
import { explainStuck } from './flow.js';

// ---- images jointes à ce que tu envoies à un agent (réponse, message, correction) ----
const NO_TEXT = 'Voir les images jointes.';
const imgWord = (n) => (n > 1 ? `${n} images` : 'l\'image');
/** Avant d'envoyer: attend les images encore en route (le bouton le dit), refuse s'il en reste une en échec. → true: on peut envoyer.
 *  Le bouton retrouve ensuite son libellé et son état d'avant; s'il attend déjà (un autre appel), on n'y touche pas: jamais
 *  « Envoi des images… » gardé comme libellé. */
export async function imagesReady(pk, btn) {
  if (pk.busy()) {
    const mine = !!btn && !btn.hasAttribute('aria-busy'); const was = mine ? { text: btn.textContent, off: btn.disabled } : null;
    if (mine) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.textContent = 'Envoi des images…'; }
    try { await pk.settled(); } finally { if (mine) { btn.disabled = was.off; btn.removeAttribute('aria-busy'); btn.textContent = was.text; } }
  }
  const bad = pk.failed();
  if (bad) {
    // refusées pour de bon (type, taille): réessayer ne sert à rien, il faut les retirer
    const final = pk.refused ? pk.refused() : 0;
    toast(final === bad ? (bad > 1 ? 'Des images sont refusées : retire-les (×) avant d\'envoyer.' : 'Une image est refusée : retire-la (×) avant d\'envoyer.')
      : 'Une image n\'est pas partie : retire-la (×) ou clique dessus pour réessayer.');
    return false;
  }
  return true;
}
const withImages = (body, ids) => (ids.length ? { ...body, images: ids } : body);
// Un seul envoi à la fois par champ (sa clé: celle du brouillon et des images). Entrée deux fois, l'autre bouton de la relecture
// ou le même panneau redessiné pendant que les images partent n'envoient pas une deuxième fois le même message (une session
// qui travaille serait interrompue pour le relire): tout reste grisé jusqu'à la fin de cet envoi.
const SENDING = new Map();         // clé → Promise résolue à la fin de l'envoi en cours
export const isSending = (key) => SENDING.has(key);
/** fn() si rien ne part déjà sous cette clé (sinon rien, → false). lock(true) grise les boutons et fige le champ pendant
 *  l'envoi (attente des images comprise), lock(false) les rend. */
export async function sendOnce(key, lock, fn) {
  if (SENDING.has(key)) return false;
  let end; SENDING.set(key, new Promise((r) => { end = r; }));
  try { lock(true); await fn(); return true; } finally { SENDING.delete(key); end(); lock(false); }
}
/** Un panneau (re)construit pendant un envoi sous cette clé: grisé lui aussi jusqu'à la fin de cet envoi. */
export function lockWhileSending(key, lock) { const p = SENDING.get(key); if (p) { lock(true); p.then(() => lock(false)); } }

// Chaque champ et chaque bouton porte une clé stable (data-key): un panneau redessiné (rafraîchissement, flux en direct)
// rend le focus et le curseur au même endroit (voir fill() dans core.js). Les images en attente vivent sous la même clé.
export function questionUI(runId, q, key) {
  const input = draft(key, h('input', { placeholder: 'Ta réponse…', 'data-key': key, 'aria-label': `Ta réponse à : ${String(q.question || '').slice(0, 120)}` }));
  const pk = imagePicker({ key, compact: true }).bind(input);
  const go = h('button', { class: 'primary', 'data-key': `${key}:send`, text: 'Envoyer', onclick: () => send(input.value.trim(), go) });
  const opts = (q.options || []).map((o, i) => { const b = h('button', { 'data-key': `${key}:o${i}`, text: o, onclick: () => send(o, b) }); return b; });
  const lock = (on) => { for (const b of [go, ...opts]) b.disabled = on; input.readOnly = on; };
  const send = (text, btn) => sendOnce(key, lock, async () => {
    if (!(await imagesReady(pk, btn))) return;
    const ids = pk.ids(); const t = text || (ids.length ? NO_TEXT : ''); if (!t) { input.focus(); return; }
    const r = await act(() => api(`/api/runs/${runId}/answer`, 'POST', withImages({ text: t }, ids)), ids.length ? `Réponse envoyée avec ${imgWord(ids.length)}, l'agent reprend.` : 'Réponse envoyée, l\'agent reprend.');
    if (r) { delete S.drafts[key]; input.value = ''; pk.clear(ids); }      // envoyée: brouillon et images partent; en échec, tout reste
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send(input.value.trim(), go); } });
  lockWhileSending(key, lock);
  return h('div', { class: 'act-q' },
    h('div', { class: 'q', text: q.question }), q.context ? h('div', { class: 'hint', text: q.context }) : null,
    opts.length ? h('div', { class: 'row' }, opts) : null,
    // les vignettes au-dessus de la ligne de réponse, qui reste la dernière (le terminal du cockpit la masque: on répond dans son invite)
    pk.el, h('div', { class: 'row' }, input, pk.btn, go));
}
const TOOL_FR = { Bash: 'commande', Edit: 'modification de fichier', MultiEdit: 'modification de fichier', Write: 'écriture de fichier', Read: 'lecture de fichier', WebFetch: 'accès à une page web', WebSearch: 'recherche web' };
// ce qui doit survivre à un panneau redessiné: la commande dépliée, la règle très large déjà « armée » (clé → oui)
const OPEN = new Set(); const ARMED = new Set();
// La commande refusée, repliée sur quelques lignes (elle peut être très longue: script entier) avec « voir tout ».
function ruleBox(rule, key) {
  const { tool, arg } = splitRule(rule); const k = `${key}:${rule}`;
  const code = h('pre', { class: `apr-cmd${OPEN.has(k) ? ' open' : ''}`, text: arg || 'toutes les utilisations de cet outil' });
  const long = arg.length > 240 || arg.split('\n').length > 4;
  const tog = long ? h('button', { class: 'btn-link apr-more', 'data-key': `more:${k}`, text: OPEN.has(k) ? 'réduire' : 'voir toute la commande', onclick: () => { const o = code.classList.toggle('open'); if (o) OPEN.add(k); else OPEN.delete(k); tog.textContent = o ? 'réduire' : 'voir toute la commande'; } }) : null;
  return h('div', { class: 'apr-item' }, h('div', { class: 'apr-h' }, h('span', { class: 'apr-tool', text: tool }), h('span', { class: 'muted', text: TOOL_FR[tool] || 'outil' }), tog), code);
}
export function approvalUI(runId, approvals, key) {
  const wide = approvals.some((a) => WIDE.test(a.rule));
  // armé = ce bouton-ci affiche déjà « confirmer » (redessiné, il le garde): seul ce deuxième clic autorise une règle très large
  let armed = wide && ARMED.has(key);
  const go = h('button', { class: 'primary', 'data-key': `${key}:go`, text: armed ? 'Règle très large: confirmer' : 'Autoriser et reprendre', title: 'Ajoute cette permission à la session : l\'agent reprend là où il s\'était arrêté', onclick: () => {
    if (wide && !armed) { armed = true; ARMED.add(key); go.textContent = 'Règle très large: confirmer'; return; }
    act(() => api(`/api/runs/${runId}/approve`, 'POST', { rules: approvals.map((a) => a.rule) }), 'Autorisé, l\'agent reprend.');
  } });
  const n = approvals.length;
  return h('div', { class: 'act-a' },
    h('div', { class: 'q', text: n > 1 ? `${n} actions refusées : elles ne font pas partie des outils autorisés de cet agent` : 'Action refusée : elle ne fait pas partie des outils autorisés de cet agent' }),
    h('div', { class: 'hint', text: 'Sa session est finie. Lis la fin de sa console : s\'il a trouvé un autre moyen, « Continuer sans » suffit (étape suivante du workflow). Sinon, autorise-le et il reprend avec cette permission.' }),
    h('div', { class: 'apr-list' }, approvals.map((a) => ruleBox(a.rule, key))),
    h('div', { class: 'row apr-btns' }, go, h('button', { 'data-key': `${key}:skip`, text: 'Continuer sans', title: 'Garde son travail tel quel et passe à l\'étape suivante', onclick: () => act(() => api(`/api/runs/${runId}/skip`, 'POST', {}), 'Poursuite sans autorisation.') })));
}
// ---- qui est une étape, et pourquoi un workflow s'est arrêté, en mots simples ----
// Les raisons du moteur citent les étapes par leur identifiant (« review », « build »): on dit qui c'est (« la relecture »,
// « le dev »), d'après la définition du lancement (son instantané, demandé une fois) ou, en attendant, le rôle de ses sessions.
export const WHO = { build: 'le dev', dev: 'le dev', fix: 'le dev', devs: 'un dev', manager: 'le manager', test: 'le testeur', qa: 'le testeur', review: 'le relecteur',
  reviewer: 'le relecteur', architect: 'l\'architecte', security: 'l\'agent sécurité', docs: 'le rédacteur', design: 'le designer' };
export const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
const au = (w) => (w.startsWith('le ') ? `au ${w.slice(3)}` : w.startsWith('les ') ? `aux ${w.slice(4)}` : `à ${w}`);
const du = (w) => (w.startsWith('le ') ? `du ${w.slice(3)}` : w.startsWith('les ') ? `des ${w.slice(4)}` : `de ${w}`);
const SPECS = new Map();          // lancement → ses étapes [{ id, type, role, command }] (elles ne changent plus), ou la demande en cours
const stepsOfSnap = (s) => (s && Array.isArray(s.steps) ? s.steps.map((x) => ({ id: x.id, type: x.type, role: x.role, command: x.command })) : null);
/** Les étapes d'un lancement si on les a déjà (instantané du graphe ouvert, demande passée), sans requête; sinon null. */
export function specKnown(prId) {
  if (!prId) return null;
  if (S.snap && S.snap.id === prId) return stepsOfSnap(S.snap);
  const c = SPECS.get(prId); return Array.isArray(c) ? c : null;
}
/** Les étapes d'un lancement, demandées une fois au hub. → Promise<étapes | null> */
export function specOf(prId) {
  const k = specKnown(prId); if (k || !prId) return Promise.resolve(k);
  if (!SPECS.has(prId)) {
    SPECS.set(prId, api(`/api/pipeline-runs/${prId}`).then((s) => { const st = stepsOfSnap(s); if (st) SPECS.set(prId, st); else SPECS.delete(prId); return st; },
      () => { SPECS.delete(prId); return null; }));
  }
  const c = SPECS.get(prId); return Array.isArray(c) ? Promise.resolve(c) : c;
}
const runsOfStep = (prId, id) => ((S.state && S.state.runs) || []).filter((r) => r.pipelineRunId === prId && r.stepId === id && !r.preview && !r.chat);
/** Qui est cette étape: « la relecture », « le dev », « l'équipe de devs », « la livraison »…; à défaut « l'étape « x » ». */
export function stepName(prId, id) {
  const s = (specKnown(prId) || []).find((x) => x.id === id);
  if (s && s.type === 'gate') return 'la relecture';
  if (s && s.type === 'team') return 'l\'équipe de devs';
  if (s && s.type === 'command') return s.command === 'ship' ? 'la livraison' : `la commande « ${s.command || id} »`;
  if (s && s.type === 'script') return `le script « ${id} »`;
  const role = s ? s.role : (runsOfStep(prId, id)[0] || {}).role;
  return WHO[role || ''] || WHO[id] || (role ? `l'agent « ${role} »` : `l'étape « ${id} »`);
}
const OUTCOME_FR = { ok: 'validé', fix: 'correction demandée', pass: 'réussi', fail: 'échec' };
/** Raison d'arrêt du moteur → { text, step, retry } (step / retry: comme explainStuck, l'étape à relancer). La phrase dit qui
 *  (« le dev », « la relecture »), jamais l'identifiant d'une étape; une raison inconnue est redite telle quelle. */
export function stuckText(reason, prId = null, stuckStep = null) {
  const r = String(reason || ''); const x = explainStuck(r, stuckStep); let m;
  const who = (id) => stepName(prId, id); const Who = (id) => cap(who(id));
  const steps = specKnown(prId) || [];
  // une relecture, c'est toi. Les étapes du lancement le disent; à défaut: une relecture n'a pas de session, alors qu'un agent
  // en a forcément eu une avant de renvoyer le travail
  const isGate = (id) => { const s = steps.find((y) => y.id === id); return s ? s.type === 'gate' : !steps.length && !runsOfStep(prId, id).length; };
  const isStep = (id) => steps.some((y) => y.id === id) || runsOfStep(prId, id).length > 0;
  const say = (text) => ({ ...x, text });
  if ((m = /^relecture (\S+) : (\d+) corrections déjà demandées/.exec(r))) return say(`Tu as déjà demandé ${m[2]} corrections à cette relecture : c'est la limite, le workflow s'arrête ici. Annule-le puis relance la tâche avec tes consignes, ou termine le travail à la main.`);
  if (/^relecture \S+ : aucune étape ne peut recevoir la correction/.test(r)) return say('Personne ne peut recevoir ta correction : ce workflow n\'a pas d\'agent avant cette relecture. Ajoute dans l\'éditeur du workflow une flèche « si tu demandes une correction » qui part de la relecture.');
  if ((m = /^flèche \S+ \((\S+) → (\S+)\) bloquée: (\d+)/.exec(r))) return say(isGate(m[1])
    ? `Tu as déjà renvoyé le travail ${m[3]} fois ${au(who(m[2]))} : c'est la limite de ce workflow, il s'arrête ici. Annule-le puis relance la tâche avec tes consignes, ou termine le travail à la main.`
    : `${Who(m[1])} a renvoyé le travail ${m[3]} fois ${au(who(m[2]))} sans succès : la limite est atteinte. Lis les consoles pour comprendre, puis relance avec une tâche plus précise.`);
  if ((m = /^verdict absent \((.+?)\) à l'étape (\S+)/.exec(r))) return say(`${Who(m[2])} devait finir en écrivant son verdict (réussi ou échec) dans ${m[1]}, et ne l'a pas fait : le workflow ne sait pas s'il doit continuer ou faire corriger, alors il s'arrête.`);
  if ((m = /^verdict illisible à l'étape (\S+): (.*)/.exec(r))) return say(`${Who(m[1])} a écrit un verdict illisible (${m[2]}). Il faut « pass » ou « fail ».`);
  if ((m = /^run (failed|lost) à l'étape (\S+?)(?:: (.*))?$/.exec(r))) return say(m[1] === 'lost' ? `La session ${du(who(m[2]))} ne répond plus (machine redémarrée ou processus arrêté).` : `La session ${du(who(m[2]))} s'est terminée en erreur${m[3] ? ` : ${m[3]}` : '.'}`);
  if ((m = /^run annulé \((\S+)\)/.exec(r))) return say(`La session ${du(who(m[1]))} a été annulée.`);
  if ((m = /^push impossible à l'étape (\S+): (.*)/.exec(r))) return say(`Impossible de pousser la branche ${du(who(m[1]))} sur GitHub : ${m[2]}`);
  if ((m = /^aucune flèche pour le résultat "(.+)" depuis (\S+)/.exec(r))) return say(m[1] === 'ok' && isGate(m[2]) ? 'Tu as validé la relecture, mais le workflow ne prévoit aucune suite après elle : il s\'arrête là.'
    : `${Who(m[2])} a fini avec le résultat « ${OUTCOME_FR[m[1]] || m[1]} », mais le workflow ne prévoit rien pour ce cas.`);
  if ((m = /^(\S+) n'a pas écrit (\S+) \(la liste des tâches de l'équipe (\S+)\)/.exec(r))) return say(`${Who(m[1])} devait écrire la liste des tâches ${du(who(m[3]))} dans ${m[2]}, et ne l'a pas fait. Relance cette étape : elle reprend sa session avec cette consigne.`);
  if ((m = /^fusion des branches de l'équipe (\S+) : (.*)/.exec(r))) return say(`La fusion des branches ${du(who(m[1]))} ne s'est pas terminée (${m[2]}).`);
  if ((m = /^ship: push impossible: (.*)/.exec(r))) return say(`La livraison n'a pas pu pousser la branche sur GitHub : ${m[1]}`);
  if ((m = /^(\S+) : les réglages du projet ne prévoient aucun agent pour cette équipe/.exec(r))) return say(`${Who(m[1])} n'a aucun agent dans les réglages du projet. Mets-en au moins un dans Réglages du projet, puis relance.`);
  if ((m = /^(\S+) : aucun serveur (?:de l'équipe \((.*?)\) )?n'a la capacité « (.+?) »/.exec(r))) return say(m[2] ? `Aucun serveur de l'équipe (${m[2]}) n'a la capacité « ${m[3]} » demandée par ${who(m[1])}. Ajoute-en un dans Réglages du projet, puis relance.`
    : `Aucun serveur n'a la capacité « ${m[3]} » demandée par ${who(m[1])}. Ajoute-la à un serveur, puis relance.`);
  if (x.text !== r) return x;                       // déjà une phrase sans identifiant (liste des tâches illisible, tâche d'un dev…)
  if ((m = /^(\S+) : (.+)$/s.exec(r)) && isStep(m[1])) return say(`${Who(m[1])} n'a pas pu démarrer : ${m[2]}`);
  return say(`Le workflow s'est arrêté : ${r}`);
}
/** Ce qu'une décision de relecture a vraiment donné: le hub le dit dans sa réponse ({ state, stuck }), sinon « À traiter » le
 *  montre (le lancement y est-il bloqué?). → { stuck: raison | null } (null: le workflow a continué) */
export async function decisionOutcome(r, prId) {
  if (r && typeof r === 'object' && ('stuck' in r || 'stuckReason' in r)) return { stuck: r.stuck ?? r.stuckReason ?? null };
  if (r && typeof r === 'object' && r.state && r.state !== 'stuck') return { stuck: null };
  if (!prId) return { stuck: null };
  try { const s = (await api('/api/inbox')).find((x) => x.type === 'stuck' && x.pipelineRunId === prId); return { stuck: s ? String(s.reason || '') : null }; }
  catch { return { stuck: null }; }
}

// ---- relecture humaine: valider, ou renvoyer le travail à un agent avec ton commentaire et tes captures ----
// Où part une correction: fixTarget de la porte ({ stepId, label }, null = personne). Lu là où il est déjà (instantané du
// workflow, « À traiter », dernière réponse de /api/gates/:id), sinon demandé une fois au hub.
const GATES = new Map();          // porte → { at, g } (réponse de /api/gates/:id)
export const rememberGate = (g) => { if (g && g.id) GATES.set(g.id, { at: Date.now(), g }); return g; };
function gateKnown(gateId) {
  const st = (S.snap?.steps || []).find((s) => s.gate && s.gate.id === gateId);
  const inb = (S.state?.inbox || []).find((x) => x.gateId === gateId);
  const g = GATES.get(gateId)?.g;
  // undefined = ce hub ne le dit pas (on cherche ailleurs); null = il dit « personne »
  const pick = (...v) => v.find((x) => x !== undefined);
  return { fixTarget: pick(st?.gate?.fixTarget, st?.fixTarget, inb?.fixTarget, g?.fixTarget), fixWhy: pick(st?.gate?.fixWhy, inb?.fixWhy, g?.fixWhy),
    prId: pick(st ? S.snap.id : undefined, inb?.pipelineRunId, g?.pipelineRunId), stepId: pick(st?.id, inb?.stepId, g?.stepId),
    // une connaissance du projet attend cette relecture (true/false); son texte est dans /api/gates/:id
    knowledge: pick(st?.gate?.knowledge, inb?.knowledge, g ? !!g.knowledge : undefined) };
}
// Les corrections déjà demandées à une relecture: au-delà de la limite de sa flèche « correction » (sinon 3, FIX_MAX du moteur,
// src/pipeline.ts), une correction ne part plus, le workflow s'arrête. Lu dans l'instantané du lancement (passages par flèche):
// tant que la relecture attend, rien d'autre ne les change, la réponse est gardée pour elle.
const FIX_MAX = 3;
const LIMITS = new Map();         // relecture → Promise<{ used, max, to } | null> (null: la limite n'est pas atteinte, ou on ne sait pas)
function fixLimit(gateId, prId, stepId) {
  if (!gateId || !prId || !stepId) return Promise.resolve(null);
  if (!LIMITS.has(gateId)) {
    LIMITS.set(gateId, api(`/api/pipeline-runs/${prId}`).then((s) => {
      const st = stepsOfSnap(s); if (st) SPECS.set(prId, st);
      const it = (s && s.iterations) || {}; const used = (id) => Number(it[id]) || 0;
      const own = ((s && s.spec && s.spec.edges) || []).filter((e) => e.from === stepId && e.when === 'fix');
      if (own.length) { const e = own.find((x) => typeof x.max === 'number' && used(x.id) >= x.max); return e ? { used: used(e.id), max: e.max, to: e.to } : null; }
      return used(`__fix:${stepId}`) >= FIX_MAX ? { used: used(`__fix:${stepId}`), max: FIX_MAX, to: null } : null;
    }, () => { LIMITS.delete(gateId); return null; }));
  }
  return LIMITS.get(gateId);
}
/** « Tu as déjà demandé 3 corrections… »: pourquoi une correction ne partirait plus (limite atteinte), et quoi faire à la place. */
function limitWhy(l, prId, target) {
  const to = l.to ? stepName(prId, l.to) : target && target.label ? String(target.label) : '';
  return `${to ? `Tu as déjà renvoyé le travail ${l.used} fois ${au(to)}` : `Tu as déjà demandé ${l.used} corrections à cette relecture`} : c'est la limite de ce workflow, une correction de plus l'arrêterait. Valide, ou annule le workflow puis relance la tâche avec tes consignes.`;
}
/** Pourquoi une correction de cette relecture ne partirait plus (limite atteinte: le workflow s'arrêterait), en clair; null: elle
 *  peut partir, ou on ne sait pas. Pour un autre panneau qui propose « Demander une correction » (celui d'une tâche): griser son
 *  bouton avec cette raison, et ne rien envoyer. → Promise<string | null> */
export async function fixLimitWhy(gateId) {
  let k = gateKnown(gateId);
  if (!k.prId || !k.stepId) { await askGate(gateId).catch(() => null); k = gateKnown(gateId); }
  const l = await fixLimit(gateId, k.prId, k.stepId);
  return l ? limitWhy(l, k.prId, k.fixTarget || null) : null;
}
/** La dernière réponse connue de /api/gates/:id (sans requête), ou null. */
export const gateInfo = (gateId) => { const c = GATES.get(gateId); return c ? c.g : null; };
const asked = new Map();
/** /api/gates/:id, gardée 30 s (une seule requête à la fois par relecture). */
export async function askGate(gateId) {
  const c = GATES.get(gateId); if (c && Date.now() - c.at < 30_000) return c.g;
  if (!asked.has(gateId)) asked.set(gateId, api(`/api/gates/${gateId}`).then(rememberGate).finally(() => asked.delete(gateId)));
  return asked.get(gateId);
}
const NO_TARGET = 'Aucune étape d\'agent ne mène à cette relecture : personne ne peut recevoir une correction. Valide, ou corrige le workflow.';
/** « au manager », « au dev », « à l'étape « deploy » »: à qui part la correction, en français. */
export function toWhom(t) {
  const l = String((t && (t.label || t.stepId)) || '').trim(); const k = l.toLowerCase();
  const KNOWN = { manager: 'au manager', build: 'au dev', dev: 'au dev', devs: 'aux devs', test: 'au testeur', qa: 'au testeur' };
  if (!l) return 'à l\'agent';
  if (KNOWN[k]) return KNOWN[k];
  if (/^le /i.test(l)) return `au ${l.slice(3)}`;
  if (/^les /i.test(l)) return `aux ${l.slice(4)}`;
  if (/^(la |l['’])/i.test(l)) return `à ${l}`;
  return /^[a-z0-9_-]+$/.test(l) ? `à l'étape « ${l} »` : `à ${l}`;
}
const cardOf = (prId) => (prId && S.tasks && S.tasks.items ? S.tasks.items.find((t) => !t.parentId && t.pipelineRunId === prId) : null) || null;
/** La première phrase d'une raison du hub, avec sa majuscule (la ligne sous les boutons reste courte; le reste est dans l'info-bulle). */
const firstSentence = (s) => { const t = cap(String(s || '').trim()); const m = /^(.+?[.!?])(\s|$)/.exec(t); return m ? m[1] : t; };
/** Le toast après une décision de relecture, d'après ce qu'elle a donné (decisionOutcome), jamais deviné d'avance: une correction
 *  peut ne pas partir (plus d'essai, personne pour la recevoir) et le workflow s'arrête alors. r: la réponse de POST /api/gates/:id;
 *  { target: fixTarget, card: la carte de la tâche, n: nombre d'images }. Exporté: le panneau d'une tâche peut dire la même chose. */
export async function decisionText(decision, r, prId, { target, card, n = 0, know } = {}) {
  const out = await decisionOutcome(r, prId);
  if (out.stuck !== null) {
    await specOf(prId).catch(() => null);                      // pour nommer les étapes (« le dev », jamais « build »)
    const why = stuckText(out.stuck, prId).text;
    return decision === 'fix' ? `La correction n'est pas partie. ${why}` : `Validé, puis le workflow s'est arrêté. ${why}`;
  }
  if (decision === 'ok') return `${n ? `Validé, avec ${imgWord(n)}.` : 'Validé.'}${know === true ? ' Connaissance du projet enregistrée dans les Brains.' : ''}`;
  return `Correction envoyée ${target ? toWhom(target) : 'à l\'agent'}${n ? ` avec ${imgWord(n)}` : ''} : ${card ? `la tâche ${card.key} repasse En cours` : 'le workflow repart'}.`;
}
const FIX_OPEN = new Set();       // relectures (« À traiter ») dont la boîte de correction est ouverte: survit au redessin
const KNOW_OFF = new Set();       // relectures où tu as décoché « Enregistrer la connaissance du projet »: survit au redessin
/** La connaissance du projet qu'une étape a écrite pour cette relecture: le texte (replié) et la case « Enregistrer… ».
 *  Rien tant que le hub n'en signale pas. → { el, keep(): true | false | undefined } (undefined: aucune) */
function knowledgeBox(gateId) {
  const el = h('div', { class: 'g-know', hidden: true }); let box = null;
  const show = (g) => {
    const k = g && g.knowledge; if (!k || !k.text) return;
    box = h('input', { type: 'checkbox', checked: !KNOW_OFF.has(gateId), 'data-key': `${gateId}:know`, onchange: (e) => { if (e.target.checked) KNOW_OFF.delete(gateId); else KNOW_OFF.add(gateId); } });
    fill(el, h('label', { class: 'g-know-c' }, box, h('span', {}, 'Enregistrer la connaissance du projet dans les Brains',
      h('span', { class: 'muted', text: ` (réécrite par l'étape « ${k.step || '?'} » : architecture, commandes, pièges ; les agents du projet la recevront)` }))),
    h('details', {}, h('summary', { text: 'Voir le texte proposé' }), h('pre', { class: 'code', text: k.text })));
    el.hidden = false;
  };
  const k = gateKnown(gateId);
  if (k.knowledge !== false) { const g = gateInfo(gateId); if (g && g.knowledge) show(g); else askGate(gateId).then(show, () => {}); }
  return { el, keep: () => (box && !el.hidden ? box.checked : undefined) };
}
/** Ta décision sur une relecture. opts: { fixTarget, prId } s'ils sont connus; fold: version courte de « À traiter » (Valider,
 *  et la correction qui ne s'ouvre que si tu la choisis); onDone(decision) après un envoi réussi.
 *  Le commentaire, les captures et l'envoi sont rangés sous la relecture elle-même (`<porte>:gate`), quelle que soit la clé
 *  donnée (elle est gardée pour la compatibilité): deux lancements du même workflow ont chacun la leur (le graphe passait
 *  « review:gate » pour tous), et la même relecture ouverte ailleurs (« À traiter », tiroir, graphe) retrouve ce que tu y as mis. */
export function gateUI(gateId, _key, opts = {}) {
  const key = `${gateId}:gate`;
  const fold = !!opts.fold;
  const c = draft(key, h('textarea', { rows: fold ? 1 : 3, 'data-key': key, 'aria-label': 'Ce qu\'il faut corriger (commentaire pour l\'agent)',
    placeholder: fold ? 'Demander une correction…' : 'Commentaire pour l\'agent si tu demandes une correction…' }));
  const pk = imagePicker({ key, onChange: () => openIf() }).bind(c);
  const to = h('div', { class: 'g-to', 'aria-live': 'polite' });
  const ok = h('button', { class: fold ? 'g-ok' : 'primary g-ok', 'data-key': `${key}:ok`, text: 'Valider', title: 'Le travail est bon : la suite du workflow repart' });
  const fix = h('button', { class: fold ? 'primary g-fix' : 'g-fix', 'data-key': `${key}:fix`, text: fold ? 'Envoyer la correction' : 'Demander une correction' });
  // « Annuler »: la boîte se vide et se referme; le focus va sur « Valider » (le bouton cliqué disparaît avec elle)
  const cancel = fold ? h('button', { class: 'ghost g-cancel', 'data-key': `${key}:cancel`, text: 'Annuler', onclick: () => { c.value = ''; delete S.drafts[key]; pk.clear(); FIX_OPEN.delete(gateId); openIf(); ok.focus(); } }) : null;
  const kn = knowledgeBox(gateId);
  const el = h('div', { class: `act-g${fold ? ' fold' : ''}` }, h('div', { class: 'q', text: 'Relecture humaine' }),
    fold ? h('div', { class: 'row g-row' }, opts.lead || null, ok, c) : c, pk.el, kn.el,
    h('div', { class: 'row g-btns' }, fold ? null : ok, fix, cancel, to));
  // version courte: la boîte s'ouvre quand tu choisis de corriger (clic, texte déjà tapé, image collée), se referme vide
  function openIf(force) {
    if (!fold) return;
    const open = force || FIX_OPEN.has(gateId) || !!c.value.trim() || pk.items().length > 0 || pk.busy() || pk.failed() > 0;
    el.classList.toggle('g-open', open); c.rows = open ? 3 : 1; if (open) FIX_OPEN.add(gateId);
    c.placeholder = open ? `Ce qu'il faut corriger… ${pasteHint()}` : 'Demander une correction…';      // fermée: une ligne, sans retour
    if (opts.lead) opts.lead.classList.toggle('primary', !open);     // un seul bouton principal: « Envoyer la correction » quand elle est ouverte
  }
  if (fold) {
    c.addEventListener('focus', () => openIf(true)); c.addEventListener('input', () => openIf(true));
    el.addEventListener('focusout', (e) => { if (!el.contains(e.relatedTarget) && !c.value.trim() && !pk.items().length && !pk.busy() && !pk.failed()) { FIX_OPEN.delete(gateId); openIf(); } });
    openIf();
  }
  let target; let prId = opts.prId; let stepId; let limit = null;
  function showTarget(k) {
    target = k.fixTarget; prId = prId || k.prId; stepId = stepId || k.stepId;
    if (target === undefined) { fill(to); offWhy(fix, ''); return; }   // hub plus ancien: on ne sait pas, la correction part comme avant
    // personne ne la recevrait (aucun agent avant la relecture, ou plus d'essai): la raison du hub, sa première phrase en clair
    if (target === null) { fill(to, h('span', { class: 'muted', text: k.fixWhy ? firstSentence(k.fixWhy) : 'Aucun agent ne peut recevoir de correction.' })); offWhy(fix, k.fixWhy ? cap(k.fixWhy) : NO_TARGET); return; }
    // limite atteinte: la correction ne partirait pas (le workflow s'arrêterait), le bouton le dit avant que tu écrives
    if (limit) { fill(to, h('span', { class: 'muted', text: `Plus de correction possible : ${limit.used} déjà demandée${limit.used > 1 ? 's' : ''}, c'est la limite.` })); offWhy(fix, limitWhy(limit, prId, target)); return; }
    fill(to, h('span', { class: 'muted', text: 'La correction repart vers : ' }), h('b', { text: target.label || target.stepId, title: target.stepId ? `étape « ${target.stepId} »` : null }));
    offWhy(fix, '');
  }
  const known = gateKnown(gateId); let last = { ...known, ...('fixTarget' in opts ? { fixTarget: opts.fixTarget } : {}) };
  showTarget(last);
  const checkLimit = () => fixLimit(gateId, prId, stepId).then((l) => { if (l && !limit) { limit = l; showTarget(last); } }, () => {});
  if (!('fixTarget' in opts) && known.fixTarget === undefined) askGate(gateId).then((g) => { if (el.isConnected || !el.parentNode) { last = gateKnown(gateId); showTarget(last); checkLimit(); } }, () => {});
  else checkLimit();
  // pendant l'envoi (attente des captures comprise), « Valider », « Demander une correction » et « Annuler » attendent
  const lock = (on) => { ok.disabled = on; fix.disabled = on; if (cancel) cancel.disabled = on; c.readOnly = on; };
  async function decide(decision, btn) {
    if (isSending(key)) return;
    const text = c.value.trim();
    if (decision === 'fix' && !text) { toast(pk.items().length ? 'Écris aussi ce qu\'il faut corriger : les images accompagnent ton texte.' : 'Écris ce qu\'il faut corriger.'); openIf(true); c.focus(); return; }
    await sendOnce(key, lock, async () => {
      // la limite pas encore lue (clic rapide, hub lent): on l'attend; une correction de trop ne part pas, ton texte reste
      if (decision === 'fix' && !limit) { await checkLimit(); if (limit) { toast(limitWhy(limit, prId, target)); return; } }
      if (!(await imagesReady(pk, btn))) return;
      const ids = pk.ids(); const card = cardOf(prId);
      let r;
      const keep = kn.keep();
      try { r = await api(`/api/gates/${gateId}`, 'POST', withImages({ decision, comment: decision === 'fix' ? text : c.value, ...(keep === false ? { knowledge: false } : {}) }, ids)); }
      catch (e) { toast(`Erreur: ${e.message}`); return; }                // refusée: le commentaire et les captures restent
      // décidée: la relecture est finie, son brouillon et ses captures partent
      delete S.drafts[key]; c.value = ''; pk.clear(); FIX_OPEN.delete(gateId);
      // le toast dit ce qui s'est vraiment passé: le workflow a pu s'arrêter au lieu de repartir (plus d'essai, personne pour la recevoir)
      if (decision === 'ok') KNOW_OFF.delete(gateId);
      toast(await decisionText(decision, r, prId, { target, card, n: ids.length, know: keep }));
      if (opts.onDone) opts.onDone(decision);
      try { await S.hooks.refresh(); } catch { /* hub injoignable: le bandeau de connexion le dit, le prochain rafraîchissement suivra */ }
    });
  }
  ok.addEventListener('click', () => decide('ok', ok)); fix.addEventListener('click', () => decide('fix', fix));
  lockWhileSending(key, lock);
  return el;
}
export function interruptUI(runId, key) {
  const m = draft(key, h('input', { placeholder: 'Message à l\'agent…', 'data-key': key, 'aria-label': 'Message à l\'agent' }));
  const pk = imagePicker({ key, compact: true }).bind(m);
  const go = h('button', { 'data-key': `${key}:send`, text: 'Interrompre et envoyer', title: 'Arrête son tour en cours (proprement), puis reprend la même session avec ton message', onclick: () => sendOnce(key, lock, async () => {
    if (!(await imagesReady(pk, go))) return;
    const ids = pk.ids(); const text = m.value.trim() || (ids.length ? NO_TEXT : ''); if (!text) { m.focus(); return; }
    const r = await act(() => api(`/api/runs/${runId}/interrupt`, 'POST', withImages({ message: text }, ids)), ids.length ? `Message envoyé avec ${imgWord(ids.length)}.` : 'Message envoyé.');
    if (r) { delete S.drafts[key]; m.value = ''; pk.clear(ids); }
  }) });
  const lock = (on) => { go.disabled = on; m.readOnly = on; };
  lockWhileSending(key, lock);
  return h('div', { class: 'act-i' }, pk.el, h('div', { class: 'row' }, m, pk.btn, go,
    h('button', { class: 'danger', 'data-key': `${key}:cancel`, text: 'Annuler', onclick: async () => { if (await confirmDialog({ title: 'Annuler ce run ?', text: 'La session Claude Code est arrêtée; son travail non commité est perdu.', ok: 'Annuler le run', danger: true })) act(() => api(`/api/runs/${runId}/cancel`, 'POST', {}), 'Run annulé.'); } })));
}
export const retryUI = (runId) => h('div', { class: 'row' }, h('button', { class: 'primary', 'data-key': `retry:${runId}`, text: 'Relancer', onclick: () => act(() => api(`/api/runs/${runId}/retry`, 'POST', {}), 'Relancé.') }));

// ---------- fils conducteurs des sessions ----------
export function feedOf(runId) { return (S.feeds[runId] ||= { items: [], seq: 0 }); }
// f.at: l'heure (hub) du dernier événement connu du fil, valable tant que f.atSeq === f.seq (le flux en direct, lui, ne la donne pas)
function take(f, ev) {
  // le flux en direct a pu livrer les mêmes événements pendant la requête: on ne les ajoute pas deux fois
  for (const e of ev) { if (e.seq <= f.seq) continue; f.items.push(...e.items); f.seq = e.seq; }
  const last = ev[ev.length - 1]; if (last && last.seq === f.seq && Number(last.ts)) { f.at = Number(last.ts); f.atSeq = last.seq; }
}
export async function loadFeed(runId) {
  const f = feedOf(runId); take(f, await api(`/api/runs/${runId}/feed?after=${f.seq}`));
  return f;
}
/** L'heure du dernier événement d'une session, sans requête si on la connaît (null sinon). */
export const lastEventKnown = (runId) => { const f = S.feeds[runId]; return f && f.at && f.atSeq === f.seq ? f.at : null; };
const TAILS = new Map();
/** L'heure du dernier événement d'une session: pour une session qui attend ta réponse, la fin de son tour, donc depuis quand elle
 *  attend (son début dirait l'âge de la session). Seule la fin du fil est demandée quand on le suit déjà. → Promise<ms | null> */
export function lastEventAt(runId) {
  const k = lastEventKnown(runId); if (k) return Promise.resolve(k);
  if (!TAILS.has(runId)) {
    const f = feedOf(runId);
    TAILS.set(runId, api(`/api/runs/${runId}/feed?after=${Math.max(0, f.seq - 1)}`).then((ev) => { take(f, ev); return lastEventKnown(runId); })
      .finally(() => TAILS.delete(runId)));
  }
  return TAILS.get(runId);
}
const PREFIX = { tool: '› ', denied: 'refusé: ' };
export function renderFeed(el, runId) {
  const f = feedOf(runId);
  if (el.dataset.run !== runId) { fill(el); el.dataset.n = '0'; el.dataset.run = runId; }
  const start = Number(el.dataset.n || 0);
  const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
  for (let i = start; i < f.items.length; i++) { const it = f.items[i]; el.append(h('div', { class: `it ${it.kind}`, text: (PREFIX[it.kind] || '') + it.text })); }
  el.dataset.n = String(f.items.length); if (stick) el.scrollTop = el.scrollHeight;
}

// ---------- journal unifié ----------
export function logLine(it, { withNode = true } = {}) {
  const lvl = it.level === 'error' || it.kind === 'error' ? 'error' : it.kind === 'denied' ? 'denied' : it.level === 'warn' ? 'warn' : ['tool', 'tool_result', 'system'].includes(it.kind) ? it.kind : '';
  // pas d'étiquette MACHINE / CLAUDE / HUB: l'origine se lit à la forme (texte courant = Claude, chasse fixe = commandes et machines, gris = hub)
  const nd = withNode && it.node ? tint(h('span', { class: 'nd', title: 'Filtrer sur cette machine', onclick: () => { S.act.filter.node = it.node; S.tab = 'activity'; S.hooks.render(); }, text: it.node }), it.node) : null;
  return h('div', { class: `ll ${lvl}`, 'data-src': it.source }, h('span', { class: 't', text: clock(it.ts) }), h('span', { class: 'm' }, nd, h('span', { class: 'tx', text: (PREFIX[it.kind] || '') + it.text })));
}
export const matches = (it, f) => (!f.source || it.source === f.source) && (!f.node || it.node === f.node) && (!f.level || (f.level === 'warn' ? it.level !== 'info' : it.level === 'error')) && (!f.q || it.text.toLowerCase().includes(f.q.toLowerCase()));
export function pushActivity(it) {
  if (S.act.keys.has(it.key)) return false;
  S.act.keys.add(it.key); S.act.items.push(it);
  if (S.act.items.length > 1500) { const gone = S.act.items.splice(0, 300); for (const g of gone) S.act.keys.delete(g.key); }
  return true;
}
export async function loadActivity() {
  const rows = await api('/api/activity?limit=400');
  for (const r of rows) pushActivity(r);
  S.act.items.sort((a, b) => a.ts - b.ts || a.key.localeCompare(b.key)); S.act.loaded = true;
}
