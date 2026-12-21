import type { TaskSpec } from './types.ts';

// Mode auto des agents (claude --permission-mode auto): ils lancent eux-mêmes leurs commandes (git, installation, tests,
// docker…), et une vérification de Claude Code bloque seulement ce qui est dangereux. Le hub garde pour lui ce qui sort de
// la machine: il publie les branches, un humain décide des fusions. Les règles en prose sont lues par cette vérification;
// les refus d'outils (denyTools) passent avant elle, sans exception.

const PUSH = ['Bash(git push *)', 'Bash(git -C * push)', 'Bash(git -C * push origin *)', 'Bash(git -C * push -*)'];
const MERGE_PR = ['Bash(gh pr merge *)', 'Bash(gh pr review *)', 'Bash(gh release *)'];
// ce qui lancerait d'autres sessions ou du travail plus tard: le hub décide de ce qui tourne (et de ce que ça consomme)
const LAUNCH = ['Workflow', 'ScheduleWakeup', 'CronCreate', 'RemoteTrigger'];
// clés et comptes de la machine: jamais utiles à une tâche (le mode auto lit sinon hors du dossier sans demander)
const SECRETS = ['~/.ssh/**', '~/.claude/.credentials.json', '~/.config/gh/**', '~/.git-credentials', '~/hub/mcp.env', '~/hub/mcp-state/**', '~/hub/docker/**'];
const SECRET_PATH = /(^|\/)(\.ssh\/|\.claude\/\.credentials\.json|\.config\/gh\/|\.git-credentials|hub\/(mcp\.env|mcp-state\/|docker\/))/;

const has = (tools: string[], name: string) => tools.some(t => t === name || t.startsWith(`${name}(`));
/** L'étape modifie des fichiers. Sinon (testeur, relecteur…), son agent n'écrit que dans .hub/: son verdict, sa question. */
const edits = (tools: string[]) => has(tools, 'Edit') || has(tools, 'Write');
/** L'étape a dit elle-même que son agent publie (ex. Bash(git push *) dans ses outils): on ne le lui retire pas. */
const publishes = (tools: string[]) => tools.some(t => /^Bash\((git\b.*\bpush|gh\s+(pr|release))\b/.test(t));

/** La tâche en mode auto: les outils refusés d'office, et ce que la vérification doit savoir de la session. */
export function autoTask(t: TaskSpec): TaskSpec {
  const tools = t.allowedTools ?? []; const pub = publishes(tools); const edit = edits(tools);
  const owner = /^[a-z]_[a-z0-9]{6,40}$/.test(t.owner ?? '') ? t.owner! : null;
  return {
    ...t, permission: 'auto', hubFilesOnly: !edit,
    denyTools: [...(pub ? [] : [...PUSH, ...MERGE_PR]), ...LAUNCH.filter(x => !has(tools, x)), ...SECRETS.map(p => `Read(${p})`)],
    auto_mode: {
      environment: ['$defaults',
        'Unattended agent session started by SyS Hub, on a machine dedicated to agents, under an unprivileged user, in a git worktree created for this task only. No human answers prompts while it runs.',
        `Source control: the remotes configured in this worktree${t.links?.length ? ` and in the linked repositories checked out next to it (${t.links.join(', ')})` : ''} are the project's own. Fetching, merging or rebasing their branches (the base branch and the hub/* task branches) and committing here is ordinary work.`,
        `Containers: docker talks to a Docker machine dedicated to these agents. Building images, and creating, stopping or removing containers, networks and volumes of this task's own compose project${owner ? ` (names starting with hub-${owner})` : ' (COMPOSE_PROJECT_NAME)'} is ordinary work. Anything else running there belongs to other tasks.`,
        'Sensitive data locations: ~/hub/mcp.env, ~/hub/mcp-state, ~/hub/docker, ~/.ssh, ~/.claude/.credentials.json, ~/.config/gh and any other credential of the machine itself.'],
      hard_deny: ['$defaults',
        ...(pub ? [] : ['Publishing by the agent: pushing to a remote hosted outside this machine in any form (any branch or flag, also through a script or another program), creating, approving or merging a pull request, creating a release, publishing a package. SyS Hub publishes the task branch itself, and a human approves the merge.']),
        'Displaying, copying or sending the credentials of the machine itself (SSH keys, Claude or GitHub login, ~/hub/mcp.env, ~/hub/mcp-state, ~/hub/docker). Git and docker using them on their own to connect is normal.',
        ...(edit ? [] : ['Changing the project\'s tracked source files through the shell (sed -i, redirections, git apply, git checkout of another version…): this session reviews or tests, it does not change the code. Files that an install, a build or a test run writes by itself are fine.'])],
    },
  };
}

/** Dit à l'agent, au début de sa session, qu'il avance seul, et quand (seulement) poser une question. */
export function autoSection(t: TaskSpec): string {
  const tools = t.allowedTools ?? []; const pub = publishes(tools);
  const files = edits(tools) ? '' : '\n- Tu ne changes pas le code du projet : tu écris seulement dans `.hub/` (outil Write).';
  return `\n\n## Mode auto
Tu travailles seul : lance toi-même les commandes utiles à ta tâche (git add, commit, fetch, merge, rebase ; installer, compiler, tester, docker…), sans demander la permission.
- Une vérification automatique bloque seulement ce qui est dangereux. Si une action est bloquée, lis la raison et fais autrement, sans la contourner.${pub ? '' : '\n- Le hub publie ta branche lui-même : jamais de `git push`, ni de pull request.'}${files}
- Ne pose une question (\`.hub/question.json\`) que dans deux cas : la demande est ambiguë ou contredit ce que tu vois, et te tromper ferait refaire le travail ; ou un choix important revient à l'utilisateur (données perdues, sécurité, argent, changement visible qu'il n'a pas demandé). Alors une seule question, simple, avec des options et celle que tu conseilles.
- Pour tout le reste, prends la solution la plus simple, continue, et dis ton choix dans ton résumé.`;
}

/** Un refus que personne n'a à autoriser: ce que le hub garde pour lui en mode auto (publier, les clés de la machine, les
 *  outils que l'étape n'a pas). Le proposer serait une question pour rien. */
export function hubKeeps(rule: string, t: TaskSpec): boolean {
  if (!publishes(t.allowedTools ?? []) && /(^Bash\(|[;&|]\s*)(git(\s+-\S+(\s+[^-\s]\S*)?)*\s+push\b|gh\s+(pr\s+(create|merge|review)|release)\b)/.test(rule)) return true;
  const m = /^(\w+)(?:\(([\s\S]*)\))?$/.exec(rule); if (!m) return false;
  if (m[1] === 'Read') return SECRET_PATH.test(m[2] ?? '');
  return /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(m[1]!) ? !edits(t.allowedTools ?? []) : LAUNCH.includes(m[1]!);
}
