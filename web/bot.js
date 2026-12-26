// Petit robot qui représente un agent: sa couleur dit son rôle, son allure dit ce qu'il fait.
//  work = il travaille (les yeux balaient, l'antenne pulse) · wait = il attend ta réponse (antenne orange, « ? »)
//  idle = prêt (clignement lent) · fail = en échec (yeux en croix) · off = espace supprimé (éteint).
// Dessiné en CSS (style.css, « .bot »), sans image; immobile si le système demande moins d'animations.
import { h } from './core.js';

const ROLES = ['build', 'fix', 'qa', 'test', 'analyse', 'architect', 'security', 'review', 'reviewer', 'preview', 'docs', 'scan'];
export const BOT_STATES = ['work', 'wait', 'idle', 'fail', 'off'];

/** state: une valeur de BOT_STATES; role: le rôle de l'agent (couleur); size: 'sm' | '' | 'lg'. */
export function bot(state = 'idle', role = '', size = '') {
  const r = ROLES.includes(role) ? role : 'other';
  return h('span', { class: `bot s-${BOT_STATES.includes(state) ? state : 'idle'} r-${r}${size ? ` ${size}` : ''}`, 'aria-hidden': 'true' },
    h('span', { class: 'bot-ant' }, h('i')),
    h('span', { class: 'bot-head' }, h('span', { class: 'bot-eye l' }), h('span', { class: 'bot-eye r' }), h('span', { class: 'bot-mouth' })),
    state === 'wait' ? h('span', { class: 'bot-bub', text: '?' }) : null);
}

/** L'allure du robot pour un espace de travail (état de l'espace + état de son dernier passage). */
export function botStateOf(w) {
  if (w.state === 'supprimé' || w.state === 'jamais créé') return 'off';
  if ((w.passes || []).some((p) => p.state === 'waiting_human') || w.runState === 'waiting_human') return 'wait';
  if (w.state === 'actif') return 'work';
  if (['failed', 'lost'].includes(w.runState)) return 'fail';
  return 'idle';
}

// ---------- la dernière action, en clair ----------
const ACTIONS = [
  [/^(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|^node\s+--test\b|^(npx\s+)?(vitest|jest|mocha)\b|^pytest\b|^go\s+test\b|^cargo\s+test\b|^php\s+artisan\s+test\b|^(php\s+)?(\.\/)?(vendor\/bin\/)?(phpunit|pest)\b|^composer\s+(run(-script)?\s+)?test\b/, 'a lancé les tests'],
  [/^(npm|pnpm|yarn|bun)\s+(ci|install|i|add)\b|^pip3?\s+install\b|^composer\s+(install|require|update)\b/, 'a installé les dépendances'],
  [/^(npm|pnpm|yarn|bun)\s+run\s+(build|compile)\b|^(npx\s+)?(tsc|vite\s+build)\b/, 'a construit le projet'],
  [/^(npm|pnpm|yarn|bun)\s+run\s+(lint|format)\b|^(npx\s+)?(eslint|prettier)\b|^(php\s+)?(\.\/)?(vendor\/bin\/)?(pint|phpstan|larastan|php-cs-fixer)\b/, 'a vérifié le style du code'],
  [/^(npm|pnpm|yarn|bun)\s+(run\s+)?(start|dev|serve)\b|^php\s+artisan\s+serve\b/, 'a démarré l\'application'],
  [/^php\s+artisan\s+(migrate|db:)/, 'a préparé la base de données'],
  [/^(npx\s+)?playwright\b/, 'a testé dans un navigateur'],
  [/^git\s+commit\b/, 'a enregistré ses modifications (commit)'],
  [/^git\s+push\b/, 'a envoyé sa branche (push)'],
  [/^git\s+(add|rm|mv)\b/, 'a préparé des fichiers pour le commit'],
  [/^git\s+(status|diff|log|show|blame)\b/, 'a regardé l\'état du dépôt'],
  [/^git\s+(checkout|switch|branch|merge|rebase|pull|fetch|stash|reset|restore)\b/, 'a manipulé les branches'],
  [/^(cat|head|tail|less|more|bat|wc|file|stat)\b|^sed\s+-n\b/, 'a lu des fichiers'],
  [/^(grep|rg|ag|find|fd|ls|tree|du)\b/, 'a cherché dans le projet'],
  [/^(mkdir|touch|cp|mv|rm|chmod|ln|sed\s+-i|tee)\b/, 'a modifié des fichiers'],
  [/^(curl|wget|http)\b/, 'a appelé une adresse web'],
  [/^(python3?|node|deno|bash|sh|ruby|perl)\b/, 'a lancé un script'],
  [/^(docker|podman)\b/, 'a utilisé un conteneur'],
  [/^(semgrep|trivy|gitleaks|npm\s+audit|composer\s+audit|osv-scanner)\b/, 'a cherché des failles de sécurité'],
];
/** « cd x && npm test 2>&1 | tail » -> « a lancé les tests ». La commande brute reste visible à côté. */
export function humanCommand(cmd) {
  if (!cmd) return '';
  // les commandes enchaînées (&&, ;, ||): la première qui compte, sans ce qui suit un « | » (tail, grep… ne font qu'afficher)
  const parts = String(cmd).replace(/\s+/g, ' ').trim().split(/\s*(?:&&|;|\|\|)\s*/)
    .map((p) => p.split(/\s\|\s?/)[0].replace(/^(sudo|env\s+\S+=\S+|timeout\s+\d+[smh]?)\s+/, '').trim())
    .filter((p) => p && !/^(cd|export|set|source|echo|printf|true|\.)\b/.test(p));
  const first = parts[0] || String(cmd).trim();
  for (const [re, txt] of ACTIONS) if (re.test(first)) return txt;
  const word = first.split(' ')[0].replace(/^.*\//, '').slice(0, 24);
  return `a lancé « ${word} »`;
}
