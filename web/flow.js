// Le workflow expliqué: une icône par type d'étape, une phrase simple pour chacune, et la frise « circuit » d'un lancement.
// Le courant (vert) montre le chemin déjà parcouru, le jaune celui qui alimente l'étape en cours. Tout est construit en
// DOM/SVG avec textContent: aucun texte venu d'un agent ou d'un YAML n'est interprété comme du HTML.
import { S, h, svg, fill } from './core.js';

/** Le lancement « Rapide » d'une petite tâche, dit pareil partout. */
// Les modèles Claude (claude --model) et les niveaux d'effort (claude --effort): plus il est haut, plus l'agent réfléchit (et
// consomme) avant d'agir. Sans l'entrée vide: elle dit autre chose selon l'endroit (étape: le compte, tâche: le workflow)
export const MODELS = [['sonnet', 'Sonnet · équilibré'], ['opus', 'Opus · très capable'], ['fable', 'Fable · demande un Claude Code récent'], ['haiku', 'Haiku · rapide et économique']];
export const EFFORTS = [['low', 'Bas · rapide, pour les petites tâches'], ['medium', 'Moyen'], ['high', 'Élevé'], ['xhigh', 'Très élevé'], ['max', 'Max · le plus poussé, le plus lent']];
/** Le nom court d'un modèle ou d'un effort (un nom complet de modèle reste tel quel). */
export const tuneName = (list, v) => { const x = list.find(([k]) => k === v); return x ? x[1].split(' · ')[0] : v; };
export const FAST_TIP = 'Petite tâche : un seul dev, puis ta relecture. Le manager, le test et la sécurité sont sautés.';
// icônes 24×24 au trait (dessinées pour le hub)
const ICONS = {
  task: ['M5 4h10l4 4v12H5z', 'M15 4v4h4', 'M8 12h8', 'M8 16h5'],
  code: ['M8 7l-5 5 5 5', 'M16 7l5 5-5 5', 'M13.5 4l-3 16'],
  test: ['M9 3h6', 'M10 3v6l-5.5 9.5A1.6 1.6 0 0 0 5.9 21h12.2a1.6 1.6 0 0 0 1.4-2.5L14 9V3', 'M7.5 15h9'],
  design: ['M12 3v3', 'M12 6l-6 15', 'M12 6l6 15', 'M8 15h8'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
  doc: ['M4 5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2z', 'M4 21V5', 'M8 7h6'],
  agent: ['M12 3v3', 'M6 8h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z', 'M9 13h.01', 'M15 13h.01', 'M2 13h2', 'M20 13h2'],
  shield: ['M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z', 'M9 12l2 2 4-4'],
  play: ['M4 4h16v16H4z', 'M10 9l5 3-5 3z'],
  term: ['M4 5h16v14H4z', 'M7.5 9.5l3 2.5-3 2.5', 'M12.5 15h4'],
  person: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M4 21c0-4 3.6-6 8-6s8 2 8 6'],
  ship: ['M3 11.5L21 3l-8.5 18-2.2-7.3z', 'M10.3 13.7L21 3'],
  gear: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M12 2v3', 'M12 19v3', 'M2 12h3', 'M19 12h3', 'M4.9 4.9l2.1 2.1', 'M17 17l2.1 2.1', 'M4.9 19.1L7 17', 'M17 7l2.1-2.1'],
  repo: ['M6 3h11a1 1 0 0 1 1 1v14H7a2 2 0 0 0-2 2V4a1 1 0 0 1 1-1z', 'M5 20a2 2 0 0 0 2 2h11v-4', 'M9 7h5'],
  globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3.5 9h17', 'M3.5 15h17', 'M12 3c2.6 2.6 3.9 5.6 3.9 9s-1.3 6.4-3.9 9c-2.6-2.6-3.9-5.6-3.9-9s1.3-6.4 3.9-9z'],
  box: ['M12 2l9 5v10l-9 5-9-5V7z', 'M3 7l9 5 9-5', 'M12 12v10'],
  server: ['M4 4h16v6H4z', 'M4 14h16v6H4z', 'M8 7h.01', 'M8 17h.01'],
  laptop: ['M5 5h14v10H5z', 'M2 19h20'],
  merge: ['M8.5 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0', 'M8.5 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0', 'M20.5 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0', 'M6 8.5v7', 'M6 8.5c.4 2.6 3.6 3.5 9.5 3.5'],
  team: ['M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6', 'M3 20c0-3.3 2.7-5.6 6-5.6s6 2.3 6 5.6', 'M16 5.2a3 3 0 0 1 0 5.6', 'M18 14.6c1.9.6 3 2.6 3 5.4'],
  // coque et cockpit (traits de 24 px, même épaisseur que les autres)
  layout: ['M4 4h16v16H4z', 'M4 10h16', 'M10 10v10'],
  kanban: ['M4 4h16v16H4z', 'M9.3 4v16', 'M14.7 4v16', 'M6 7h1.5', 'M11.3 7h1.5', 'M16.7 7h1.5'],
  pulse: ['M3 12h4l2-6 4 12 2-6h6'],
  bell: ['M6 16V11a6 6 0 0 1 12 0v5l2 2H4z', 'M10 21h4'],
  branch: ['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6', 'M18 9a9 9 0 0 1-9 9'],
  commit: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6', 'M3 12h6', 'M15 12h6'],
  pr: ['M6 3a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5', 'M6 8v13', 'M18 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5', 'M18 16V9a3 3 0 0 0-3-3h-4', 'M13 3l-2.5 3L13 9'],
  plus: ['M12 5v14', 'M5 12h14'],
  chevron: ['M8 10l4 4 4-4'],
  chevrons: ['M8 9l4-4 4 4', 'M8 15l4 4 4-4'],
  right: ['M10 7l5 5-5 5'],
  plug: ['M9 3v5', 'M15 3v5', 'M6 8h12v3a6 6 0 0 1-12 0z', 'M12 17v4'],
  brain: ['M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 3 3h0a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z', 'M15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-3 3h0a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z'],
  stop: ['M7 7h10v10H7z'],
  bolt: ['M13 3L5 13.5h6L10 21l9-11h-6z'],
  refresh: ['M20 11a8 8 0 0 0-14.6-4.5L4 8', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.6 4.5L20 16', 'M20 20v-4h-4'],
  expand: ['M14 4h6v6', 'M20 4l-7 7', 'M10 20H4v-6', 'M4 20l7-7'],
  phone: ['M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z', 'M11 18h2'],
  cpu: ['M7 7h10v10H7z', 'M10 10h4v4h-4z', 'M10 3v4', 'M14 3v4', 'M10 17v4', 'M14 17v4', 'M3 10h4', 'M3 14h4', 'M17 10h4', 'M17 14h4'],
  folder: ['M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z'],
  file: ['M6 3h8l4 4v14H6z', 'M14 3v4h4'],
  copy: ['M9 9h11v11H9z', 'M15 9V4H4v11h5'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  x: ['M6 6l12 12', 'M18 6L6 18'],
  trash: ['M4 7h16', 'M9 7V4.5h6V7', 'M6.5 7l1 12.5h9l1-12.5', 'M10 11v5', 'M14 11v5'],
  search: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14', 'M20 20l-4-4'],
  upload: ['M12 16V4', 'M7 9l5-5 5 5', 'M4 20h16'],
  tool: ['M14.7 6.3a4 4 0 0 0-5.4 5.2L3 17.8V21h3.2l6.3-6.3a4 4 0 0 0 5.2-5.4l-2.6 2.6-2.4-.6-.6-2.4z'],
  // tâches (cartes, panneau, activité)
  paperclip: ['M20.5 11.2l-8.4 8.4a5.2 5.2 0 0 1-7.4-7.4l8.4-8.4a3.5 3.5 0 0 1 4.9 4.9l-8.4 8.4a1.7 1.7 0 0 1-2.5-2.5l7.8-7.8'],
  comment: ['M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H10l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z'],
  flag: ['M5 21V4', 'M5 4h12l-2.5 4.5L17 13H5'],
  lines: ['M4 6h16', 'M4 12h16', 'M4 18h10'],
  cloud: ['M7 18.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.6 1.6 3.7 3.7 0 0 1-.5 7.4z'],
  dots: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  image: ['M4 5h16v14H4z', 'M4 16l5-5 4 4 3-3 4 4', 'M15.5 9h.01'],
  pencil: ['M4 20h4L19 9l-4-4L4 16z', 'M13.5 6.5l4 4'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3 2'],
  send: ['M4 12l16-8-5 16-3-7z', 'M12 13L20 4'],
};
export function icon(name, cls = '') {
  const el = svg('svg', { class: `ico ${cls}`.trim(), viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  for (const d of ICONS[name] || ICONS.agent) el.append(svg('path', { d }));
  return el;
}
const ROLE_ICON = { build: 'code', fix: 'code', qa: 'test', test: 'test', architect: 'design', review: 'eye', reviewer: 'eye', docs: 'doc', security: 'shield' };
const SCRIPT_ICON = { scan: 'shield', preview: 'play' };
export function iconOf(s) {
  if (s.type === 'input') return 'task';
  if (s.type === 'agent') return ROLE_ICON[s.role] || 'agent';
  if (s.type === 'script') return SCRIPT_ICON[s.script] || 'term';
  if (s.type === 'gate') return 'person';
  if (s.type === 'team') return 'team';
  if (s.type === 'command') return s.command === 'ship' ? 'ship' : 'gear';
  return 'agent';
}

// ce que fait chaque étape, en mots simples
const ROLE = { build: 'écrit le code', fix: 'corrige un défaut', qa: 'teste et rend un verdict', test: 'teste et rend un verdict', architect: 'conçoit la solution', review: 'relit le code', reviewer: 'relit le code', docs: 'écrit la documentation', security: 'audit de sécurité' };
const SCRIPT = { scan: 'cherche des secrets', preview: 'démarre l\'application' };
const CMD = { ship: 'livre la branche' };
export function purpose(s) {
  if (s.type === 'input') return 'ta tâche';
  if (s.type === 'agent') return ROLE[s.role] || `agent « ${s.role} »`;
  if (s.type === 'script') return SCRIPT[s.script] || `script « ${s.script} »`;
  if (s.type === 'gate') return 'ta relecture';
  if (s.type === 'command') return CMD[s.command] || s.command;
  if (s.type === 'team') return `une équipe de ${s.agents ?? 3} dev${(s.agents ?? 3) > 1 ? 's' : ''}`;
  return s.type;
}
export function explain(s) {
  const where = s.node ? ` sur la machine « ${s.node} »` : s.node_cap ? ` sur une machine « ${s.node_cap} »` : '';
  if (s.type === 'input') return 'Ta tâche, écrite au lancement : c\'est la mission de départ.';
  if (s.type === 'agent') return `Une session Claude Code (rôle « ${s.role} »)${where} reçoit sa mission et travaille dans sa propre copie du projet.${s.browser ? ' Elle a un navigateur de test (Chromium sur la VM Docker) : tu le regardes en direct.' : ''}${s.verdict ? ' Elle doit finir par un verdict, réussi ou échec, qui décide de la suite.' : ''}`;
  if (s.type === 'script') return `Un script automatique, sans IA${where}. Il réussit ou il échoue.`;
  if (s.type === 'team') return `Le manager découpe la demande en tâches ; jusqu'à ${s.agents ?? 3} sessions Claude Code (rôle « ${s.role} »)${where} les font en même temps, une par tâche, chacune dans sa propre branche. Quand tout est fait, le hub fusionne leurs branches${s.merge === false ? ' (fusion désactivée ici)' : ''}.`;
  if (s.type === 'gate') return 'C\'est toi : tu testes le résultat dans l\'application de test, puis tu valides (livraison) ou tu demandes une correction.';
  if (s.type === 'command') return s.command === 'ship' ? 'Le hub pousse la branche du projet sur GitHub : le travail est livré.' : `Commande du hub : ${s.command}.`;
  return '';
}
export const COND_SHORT = { pass: 'si réussi', fail: 'si échec', ok: 'si validé', fix: 'si correction' };
const COND = { pass: 'réussit', fail: 'échoue', ok: 'est validée', fix: 'demande une correction' };
export function loopText(e) {
  if (e.when === 'fix') return `Si tu demandes une correction, « ${e.to} » reprend avec ton commentaire`;
  if (e.when === 'fail') return `Si « ${e.from} » échoue, « ${e.to} » reprend pour corriger`;
  return `Après « ${e.from} », retour à « ${e.to} »`;
}
export function startsWhen(P, id, depth) {
  const inc = P.edges.filter((e) => e.to === id && (depth[e.from] ?? 0) < (depth[id] ?? 0));
  if (!inc.length) return '';
  return `Démarre quand ${inc.map((e) => `« ${e.from} » ${COND[e.when] || 'a fini'}`).join(' ou ')}.`;
}

/** Ordre de lecture: profondeur depuis la tâche en suivant les flèches vers l'avant; les autres sont des retours (boucles). */
export function order(P) {
  const depth = {}; const q = P.steps.filter((s) => s.type === 'input').map((s) => s.id); q.forEach((id) => (depth[id] = 0));
  for (let i = 0; i < q.length; i++) for (const e of P.edges.filter((x) => x.from === q[i])) if (depth[e.to] === undefined) { depth[e.to] = depth[q[i]] + 1; q.push(e.to); }
  const steps = [...P.steps].sort((a, b) => (depth[a.id] ?? 99) - (depth[b.id] ?? 99));
  const back = P.edges.filter((e) => (depth[e.to] ?? 0) <= (depth[e.from] ?? 0));
  return { steps, depth, back, fwd: P.edges.filter((e) => !back.includes(e)) };
}

/** Raison de blocage du moteur → phrase compréhensible, l'étape concernée et si « relancer l'étape » a du sens. */
export function explainStuck(reason, stuckStep = null) {
  // une ligne: l'erreur d'une machine en a parfois plusieurs (« Preparing worktree…⏎fatal: … »), et « . » s'arrête à la
  // première: la raison n'était plus reconnue, et le bouton « Relancer » disparaissait
  const r = String(reason || '').replace(/\s*\n\s*/g, ' ').trim(); let m;
  if ((m = /^(\S+) n'a pas écrit (\S+) \(la liste des tâches de l'équipe (\S+)\)/.exec(r))) return { step: m[1], retry: true, text: `« ${m[1]} » devait écrire la liste des tâches de l'équipe « ${m[3]} » dans ${m[2]}, et ne l'a pas fait. Relance-le : il reprend sa session avec cette consigne.` };
  if ((m = /^liste des tâches illisible \((\S+)\) : (.*)/.exec(r))) return { step: stuckStep, retry: true, text: `La liste des tâches (${m[1]}) est illisible : ${m[2]}. Relance le manager pour qu'il la corrige.` };
  if ((m = /^tâche (\S+) \(« (.*) »\) : run (\S+)(?: \((.*)\))?$/.exec(r))) return { step: stuckStep, retry: true, text: `Le dev de la tâche « ${m[2]} » ${m[3] === 'lost' ? 'ne répond plus' : m[3] === 'cancelled' ? 'a été annulé' : 's\'est arrêté en erreur'}${m[4] ? ` (${m[4]})` : ''}. Les autres devs continuent ; « Relancer » ne refait que les tâches en échec, puis le hub fusionne.` };
  if ((m = /^tâche (\S+) : push impossible \((.*)\)/.exec(r))) return { step: stuckStep, retry: true, text: `La branche de la tâche « ${m[1]} » n'a pas pu être poussée : ${m[2]}` };
  if ((m = /^fusion des branches de l'équipe (\S+) : (.*)/.exec(r))) return { step: m[1], retry: true, text: `La fusion des branches de l'équipe « ${m[1]} » ne s'est pas terminée (${m[2]}).` };
  if ((m = /^push impossible après la fusion \((\S+)\) : (.*)/.exec(r))) return { step: m[1], retry: true, text: `Les branches sont fusionnées, mais la branche du workflow n'a pas pu être poussée : ${m[2]}` };
  if ((m = /^verdict absent \((.+?)\) à l'étape (\S+)/.exec(r))) return { step: m[2], retry: true, text: `L'étape « ${m[2]} » devait finir en écrivant son verdict (réussi ou échec) dans ${m[1]}. Elle ne l'a pas fait : le workflow ne sait pas s'il doit continuer ou faire corriger, alors il s'arrête.` };
  if ((m = /^verdict illisible à l'étape (\S+): (.*)/.exec(r))) return { step: m[1], retry: true, text: `L'étape « ${m[1]} » a écrit un verdict illisible (${m[2]}). Il faut « pass » ou « fail ».` };
  if ((m = /^run (failed|lost) à l'étape (\S+?)(?:: (.*))?$/.exec(r))) return { step: m[2], retry: true, text: m[1] === 'lost' ? `La session de « ${m[2]} » ne répond plus (machine redémarrée ou processus arrêté).` : `La session de « ${m[2]} » s'est terminée en erreur${m[3] ? ` : ${m[3]}` : ''}.` };
  if ((m = /^run annulé \((\S+)\)/.exec(r))) return { step: m[1], retry: true, text: `La session de « ${m[1]} » a été annulée.` };
  if ((m = /^flèche \S+ \((\S+) → (\S+)\) bloquée: (\d+)/.exec(r))) return { step: m[1], retry: false, text: `« ${m[1]} » a renvoyé le travail à « ${m[2]} » ${m[3]} fois sans succès : la limite est atteinte. Lis les consoles pour comprendre, puis relance avec une tâche plus précise.` };
  if ((m = /^push impossible à l'étape (\S+): (.*)/.exec(r))) return { step: m[1], retry: false, text: `Impossible de pousser la branche de « ${m[1]} » sur GitHub : ${m[2]}` };
  if ((m = /^aucune flèche pour le résultat "(.+)" depuis (\S+)/.exec(r))) return { step: m[2], retry: false, text: `« ${m[2]} » a fini avec le résultat « ${m[1]} », mais le workflow ne prévoit rien pour ce cas.` };
  // étape qui n'a pas pu partir (rien n'a tourné): « Relancer » la fait partir une fois les réglages corrigés
  if ((m = /^(\S+) : les réglages du projet ne prévoient aucun agent pour cette équipe/.exec(r))) return { step: stuckStep || m[1], retry: true, text: `L'équipe « ${m[1]} » n'a aucun agent dans les réglages du projet. Mets-en au moins un dans Réglages du projet, puis relance.` };
  if ((m = /^(\S+) : aucun serveur (?:de l'équipe \((.*?)\) )?n'a la capacité « (.+?) »/.exec(r))) return { step: stuckStep || m[1], retry: true, text: m[2] ? `Aucun serveur de l'équipe (${m[2]}) n'a la capacité « ${m[3]} » demandée par « ${m[1]} ». Ajoute-en un dans Réglages du projet, puis relance.` : `Aucun serveur n'a la capacité « ${m[3]} » demandée par « ${m[1]} ». Ajoute-la à un serveur, puis relance.` };
  return { step: null, retry: false, text: r };
}

/** Machine qui fait tourner le faux claude du labo (démo): ses agents ne font rien de réel. */
export const isStub = (nodeId) => { const n = S.state && S.state.nodes.find((x) => x.id === nodeId); return !!(n && /lab-stub/.test(n.claude_version || '')); };
export const stubNodes = () => (S.state ? S.state.nodes.filter((n) => /lab-stub/.test(n.claude_version || '')).map((n) => n.id) : []);

/** Workflows communs à tous les projets: identifiant « _global/<fichier>.yml » (Brains global/pipelines/), project vide.
 *  Ils travaillent sur le projet choisi au lancement (son dépôt, son équipe, ses serveurs). */
export const COMMON = '_global';
export const isCommon = (id) => String(id || '').startsWith(`${COMMON}/`);
/** Les workflows qu'un projet peut lancer: les siens, puis les communs. Un commun qui porte le nom d'un des siens ne compte
 *  pas pour ce projet (le sien gagne: les lancements sont rangés par nom). */
export function pipesOf(project) {
  const all = (S.state && S.state.pipelines) || [];
  const own = all.filter((x) => !x.common && x.project === project); const taken = new Set(own.map((x) => x.name));
  return [...own, ...all.filter((x) => x.common && !taken.has(x.name))];
}
/** Nom court d'un workflow dans une liste (« site », « equipe-complete (commun) »). */
export const pipeLabel = (x) => `${x.file.replace(/\.ya?ml$/, '')}${x.common ? ' (commun)' : ''}`;
/** Les lancements d'un workflow dans un projet: ceux de son nom, et pour un commun seulement ceux de ce projet. */
export const runsOfPipe = (runs, pipe, name, project) => runs.filter((r) => r.pipeline === name && (!pipe || !pipe.common || r.repo === project));
/** Projets GitHub disponibles: les dépôts clonés sur les machines (d'après leur dernier contrôle de santé). */
/** Dépôts liés (front, back…) de chaque projet, d'après ses réglages: { projet: [{ name, slug }] }. */
export const projectLinks = () => (S.state && S.state.links) || {};
/** Le projet auquel un dépôt est lié (ex. mon-app-front → mon-app), sinon null. */
export function linkedTo(name) { for (const [p, ls] of Object.entries(projectLinks())) if (ls.some((l) => l.name === name)) return p; return null; }
export function projects() {
  const out = new Map();
  for (const n of (S.state && S.state.nodes) || []) {
    let hl = {}; try { hl = typeof n.last_health === 'string' ? JSON.parse(n.last_health) : n.last_health || {}; } catch { /* santé illisible */ }
    for (const [name, st] of Object.entries(hl.repos || {})) { if (!out.has(name)) out.set(name, []); out.get(name).push({ node: n.id, ok: st === 'ok' }); }
  }
  return [...out.entries()].map(([name, nodes]) => ({ name, nodes })).sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- la frise « circuit » ----------
const COLW = 158, ROWH = 104, R = 21, LANE = 20;
const ACTIVE = ['running', 'starting', 'waiting_human', 'waiting_gate'];
function nodeState(s, stuckStep) {
  if (stuckStep === s.id) return { cls: 'bad', badge: '!' };
  if (s.state === 'done') return { cls: 'done', badge: '✓' };
  if (s.state === 'running' || s.state === 'starting') return { cls: 'run', badge: '' };
  if (s.state === 'waiting_human' || s.state === 'waiting_gate') return { cls: 'attn', badge: '?' };
  if (s.state === 'failed' || s.state === 'lost') return { cls: 'bad', badge: '✕' };
  if (s.state === 'cancelled') return { cls: 'off', badge: '–' };
  if (s.state === 'skip') return { cls: 'skip', badge: '–' };
  return { cls: 'idle', badge: '' };
}
/**
 * Dessine (ou met à jour) la frise d'un lancement dans el. snap = instantané du moteur.
 * opts.onPick(stepId): clic sur une étape.
 */
export function renderFlow(el, snap, opts = {}) {
  const P = { steps: snap.steps, edges: snap.spec.edges };
  const { steps, depth, back } = order(P);
  const events = snap.edgeEvents || []; const now = Date.now();
  const sig = JSON.stringify([steps.map((s) => [s.id, s.state, s.gate && s.gate.state]), events.length, snap.state, snap.stuckReason, snap.iterations, Math.floor(now / 5000), opts.sig || '', opts.sel || '']);
  if (el.dataset.sig === sig) return; el.dataset.sig = sig;
  const stuckStep = snap.state === 'stuck' ? explainStuck(snap.stuckReason, snap.stuckStep).step : null;
  // placement: une colonne par profondeur, les étapes parallèles l'une sous l'autre; les boucles passent au-dessus
  const cols = {}; for (const s of steps) (cols[depth[s.id] ?? 0] ||= []).push(s);
  const rows = Math.max(1, ...Object.values(cols).map((c) => c.length));
  const top = 14 + back.length * LANE + 12;
  const pos = {}; for (const [d, list] of Object.entries(cols)) list.forEach((s, i) => { pos[s.id] = { x: 24 + COLW / 2 + Number(d) * COLW, y: top + R + i * ROWH }; });
  const width = 48 + Object.keys(cols).length * COLW, height = top + rows * ROWH - 6;
  // flèche « sous tension »: la dernière tirée vers une étape active, ou tirée il y a moins de 5 s
  const last = (id) => { const ev = events.filter((x) => x.edge_id === id); return ev.length ? Math.max(...ev.map((x) => x.ts)) : 0; };
  const live = new Set();
  for (const s of steps.filter((x) => ACTIVE.includes(x.state))) { const inc = P.edges.filter((e) => e.to === s.id && last(e.id)); if (inc.length) live.add(inc.sort((a, b) => last(b.id) - last(a.id))[0].id); }
  let recent = false; for (const e of P.edges) if (now - last(e.id) < 5000) { live.add(e.id); recent = true; }
  // un courant « tout frais » repasse au vert après 5 s, même sans nouvel événement
  if (recent && !el.__t) el.__t = setTimeout(() => { el.__t = null; if (S.snap && S.snap.id === snap.id && document.contains(el)) renderFlow(el, S.snap, opts); }, 5200);

  const g = svg('svg', { class: 'flow-svg', width, height, viewBox: `0 0 ${width} ${height}` });
  const defs = svg('defs');
  for (const [id, cls] of [['fa-idle', 'idle'], ['fa-ok', 'ok'], ['fa-live', 'live']]) { const m = svg('marker', { id, viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' }); m.append(svg('path', { d: 'M0,0 L10,5 L0,10 z', class: `fm ${cls}` })); defs.append(m); }
  g.append(defs);
  const draw = (e, d, lx, ly, label) => {
    const n = events.filter((x) => x.edge_id === e.id).length; const cls = live.has(e.id) ? 'live' : n ? 'taken' : 'idle';
    g.append(svg('path', { d, class: `e ${cls}`, 'marker-end': `url(#${cls === 'live' ? 'fa-live' : cls === 'taken' ? 'fa-ok' : 'fa-idle'})` }));
    if (cls !== 'idle') g.append(svg('path', { d, class: `cur ${cls}` }));   // le courant qui défile sur le chemin pris
    if (label) { const t = svg('text', { x: lx, y: ly, class: `el ${cls}`, 'text-anchor': 'middle' }); t.textContent = label; g.append(t); }
  };
  for (const e of P.edges.filter((x) => !back.includes(x))) {
    const a = pos[e.from], b = pos[e.to]; if (!a || !b) continue;
    const x1 = a.x + R + 4, x2 = b.x - R - 7;
    const d = a.y === b.y ? `M${x1},${a.y} L${x2},${b.y}` : `M${x1},${a.y} C${x1 + 50},${a.y} ${x2 - 50},${b.y} ${x2},${b.y}`;
    draw(e, d, (x1 + x2) / 2, Math.min(a.y, b.y) - 8 + (a.y === b.y ? 0 : Math.abs(a.y - b.y) / 2), COND_SHORT[e.when] || '');
  }
  back.forEach((e, k) => {
    const a = pos[e.from], b = pos[e.to]; if (!a || !b) return;
    const y = 14 + k * LANE + 8, r = 8; const xa = a.x + 6 - k * 4, xb = b.x + 6 + k * 5;
    const d = `M${xa},${a.y - R - 2} L${xa},${y + r} Q${xa},${y} ${xa - r},${y} L${xb + r},${y} Q${xb},${y} ${xb},${y + r} L${xb},${b.y - R - 7}`;
    const n = (snap.iterations || {})[e.id] || 0;
    const why = e.when === 'fix' ? 'si tu demandes une correction' : e.when === 'fail' ? `si ${e.from} échoue` : e.when === 'pass' ? `si ${e.from} réussit` : `après ${e.from}`;
    draw(e, d, (xa + xb) / 2, y - 4, `↺ ${why} → ${e.to}${e.max ? ` · ${n}/${e.max}` : ''}`);
  });
  const task = (S.state.pipelineRuns.find((r) => r.id === snap.id) || {}).task || '';
  const nodes = steps.map((s, i) => {
    const st = nodeState(s, stuckStep);
    const b = h('button', { class: `fnode ${st.cls}${opts.sel === s.id ? ' sel' : ''}`, 'data-step': s.id, title: `${explain(s)}${s.node ? `\nMachine : ${s.node}` : ''}`, onclick: () => opts.onPick && opts.onPick(s.id) },
      h('span', { class: 'disc' }, icon(iconOf(s)), st.badge ? h('span', { class: 'bdg', text: st.badge }) : null),
      h('b', { text: s.type === 'input' ? 'Ta tâche' : `${i + 1}. ${s.id}` }),
      h('span', { class: 'fp', text: s.type === 'input' ? (task.length > 34 ? `${task.slice(0, 33)}…` : task) : purpose(s) }),
      s.node ? h('span', { class: 'fm', text: s.node }) : null);
    b.style.left = `${pos[s.id].x - COLW / 2 + 4}px`; b.style.top = `${pos[s.id].y - R}px`; b.style.width = `${COLW - 8}px`;
    return b;
  });
  const box = h('div', { class: 'flowc' }, g, nodes); box.style.width = `${width}px`; box.style.height = `${height}px`;
  const legend = opts.legend ? h('div', { class: 'flow-leg' }, h('b', { text: 'Aperçu du chemin' }), h('span', { class: 'muted', text: opts.legend })) : h('div', { class: 'flow-leg' }, h('b', { text: 'Le chemin du workflow' }),
    h('span', { class: 'lg ok', text: 'déjà parcouru' }), h('span', { class: 'lg volt', text: 'courant vers l\'étape en cours' }), h('span', { class: 'lg idle', text: 'pas encore' }),
    h('span', { class: 'muted', text: 'Clique une étape pour voir sa console.' }));
  fill(el, legend, box);
}
