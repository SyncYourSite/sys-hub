// Ce que l'agent a le droit de lancer, dit au début de sa session. Personne ne peut autoriser une commande pendant qu'il
// travaille (--permission-prompts none): sans cette liste, il découvre les refus un par un, cherche des détours, puis
// s'arrête pour demander. Rien n'est accordé ici: ce sont ses outils autorisés, écrits en clair.

/** Une règle Bash comme l'agent doit l'écrire: « npm test* » → `npm test …`. */
const form = (rule: string) => `\`${rule.replace(/\s*\*\s*/g, ' … ').replace(/\s+/g, ' ').trim()}\``;

/** La section ajoutée à la fin de la consigne d'une nouvelle session, d'après ses outils autorisés. Vide: rien à dire
 *  (toutes les commandes sont permises). */
export function toolsSection(tools: string[]): string {
  if (tools.some(t => /^Bash(\(\*\))?$/.test(t.trim()))) return '';
  const bash = [...new Set(tools.map(t => /^Bash\(([\s\S]+)\)$/.exec(t.trim())?.[1]).filter((x): x is string => !!x))];
  const has = (name: string) => tools.some(t => t === name || t.startsWith(`${name}(`));
  const files = has('Edit') && has('Write') ? 'Modifier un fichier : Edit ou Write.'
    : has('Write') ? 'Écrire un fichier : Write seulement (pas Edit). Pour en changer un, réécris-le en entier.'
    : has('Edit') ? 'Modifier un fichier : Edit seulement (pas Write).' : 'Aucune modification de fichier.';
  return `\n\n## Commandes permises
Personne ne peut autoriser une commande pendant que tu travailles : hors de cette liste, elle est refusée tout de suite.
- Lire : Read, Glob, Grep, et \`ls\`, \`cat\`, \`head\`, \`tail\`, \`grep\`, \`find\`, \`wc\`, \`git status\`, \`git log\`, \`git diff\`, \`git show\` dans tes dossiers.
${bash.length ? `- Lancer : ${bash.map(form).join(', ')}.\n` : ''}- ${files}${has('WebFetch') || has('WebSearch') ? '' : '\n- Pas d\'accès au web.'}
Une commande simple par appel, écrite comme dans la liste. Sont refusés même pour lire : \`cd … && …\`, les boucles, \`X=…\`, \`$(…)\`, un script dans la commande (\`node -e\`, \`python -c\`), \`sed -i\`. Pour un autre dossier, donne son chemin (\`ls <chemin>\`, \`git -C <chemin> …\` si la liste le permet).
Une commande refusée ne passera pas sous une autre forme : fais sans elle. Ne pose une question que si tu ne peux vraiment pas finir autrement.`;
}
