import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { NodeConf } from './types.ts';

export interface ExecResult { code: number; stdout: string; stderr: string }
export interface Transport {
  exec(node: NodeConf, command: string, stdin?: string): Promise<ExecResult>;
  /** Commande interactive (stdin/stdout ouverts, sans délai): seulement pour la connexion du compte Claude. */
  spawn?(node: NodeConf, command: string): ChildProcess;
}

const ID = '[A-Za-z0-9_-]{8,64}';
const NAME = '[A-Za-z0-9][A-Za-z0-9._-]*';
// un nom de branche: ni « .. », ni « origin/… », « refs/… », « remotes/… », ni HEAD en composant (git.sh et entry.sh les
// refusent aussi)
const BR = '(?!\\S*\\.\\.)(?!(?:origin|refs|remotes)/)(?!(?:\\S*/)?HEAD(?:/|\\s|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,120}';
// Défense en profondeur: le hub n'envoie que ces commandes (entry.sh les revalide côté nœud).
const WHITELIST = [
  new RegExp(`^(start|status|cancel|push|cleanup|preview-http|commit) ${ID}$`),
  // Git d'un projet (arbre, branches d'origin, diff, nouvelle branche, push, pull request): nom de dépôt, nom de branche,
  // puis la branche de base (facultative)
  new RegExp(`^git-graph ${NAME}( ${BR})?$`), new RegExp(`^git-branches ${NAME}$`),
  new RegExp(`^git-(diff|branch|push|pr) ${NAME} ${BR}( ${BR})?$`),
  // branches d'une tâche supprimée (une par ligne sur stdin): vérification (lecture seule), puis suppression
  new RegExp(`^git-(drop-check|drop) ${NAME}( ${BR})?$`),
  new RegExp(`^(tail|stderr) ${ID} [0-9]+$`),
  new RegExp(`^artifact ${ID} [a-z0-9][a-z0-9._-]*$`),
  // image jointe par l'humain (base64 sur stdin), déposée pour le prochain start du run: nom choisi par le hub
  new RegExp(`^attach ${ID} [0-9]{1,2}-[a-z0-9]{4,16}\\.(png|jpg|gif|webp)$`),
  new RegExp(`^clone ${NAME} ${NAME}/${NAME}$`),
  // copie d'un projet supprimé dans le hub: vérification (lecture seule) puis suppression du clone et de ses worktrees
  new RegExp(`^repo-(check|remove) (?!.*\\.\\.)${NAME}$`),
  /^sync$/, /^health( deep)?$/, /^claude-login$/, /^vscode-(install|start|stop|status|pipe|focus|requests)$/, /^github-(install|status|login|cancel|token|logout|repos)$/,
  // les scripts du hub sur la machine: leur état, et leur remplacement (archive en base64 sur stdin)
  /^scripts-status( docker)?$/, /^scripts-update [0-9a-f]{12}$/, /^php-install$/,
  /^logs( [0-9]{1,3})?$/, /^mcp-apply$/, /^mcp-status$/,
  /^docker-(active|reap|stacks|status|allow|revoke|watch)$/, /^docker-stop [pr]_[a-z0-9]{6,40}$/, /^docker-log( [0-9]{1,4})?$/, /^docker-client-(key|config|status|remove)$/, /^docker-browser-start [pr]_[a-z0-9]{6,40} r_[a-z0-9]{6,40}$/, /^docker-browser-(pipe|stop) r_[a-z0-9]{6,40}$/, /^docker-browser-image$/,
  // relecture: relais HTTP vers l'application de la branche, dans un conteneur du hub sur la VM Docker
  /^docker-http [A-Za-z0-9][A-Za-z0-9_.-]{0,127} [1-9][0-9]{0,4}$/,
  // …ou publiée sur l'adresse de la VM (réglage de la VM): un relais TCP dans un conteneur à côté, port choisi par Docker
  /^docker-publish [A-Za-z0-9][A-Za-z0-9_.-]{0,127} [1-9][0-9]{0,4}$/,
  // mode debug: réglages de la session (simulateurs, variables) déposés avant le démarrage, et journaux de ses conteneurs
  /^debug-env r_[a-z0-9]{6,40}$/, /^docker-tail [pr]_[a-z0-9]{6,40} [1-9][0-9]{9}$/,
  // conteneurs d'une machine depuis l'interface (bouton « Conteneurs »): liste, actions, redémarrage auto, journal
  /^docker-ps$/, /^docker-ctl (start|stop|restart|rm) [A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/,
  /^docker-policy [A-Za-z0-9][A-Za-z0-9_.-]{0,127} (no|always|unless-stopped|on-failure)$/, /^docker-clogs [A-Za-z0-9][A-Za-z0-9_.-]{0,127}( [0-9]{1,4})?$/,
];

export function assertCommand(cmd: string): void {
  if (!WHITELIST.some(re => re.test(cmd))) throw new Error(`commande refusée par le hub: ${JSON.stringify(cmd.slice(0, 80))}`);
}

/** Copie d'un projet supprimé (src/projectdel.ts): la supprimer (gros dépôt, espaces de travail avec node_modules, disque
 *  lent) peut durer plus que le délai du transport; la vérifier juste avant, une minute. Le hub donne les mêmes délais. */
export const REPO_REMOVE_MS = 180_000; export const REPO_CHECK_MS = 60_000;
const LONGER: [RegExp, number][] = [[/^repo-remove /, REPO_REMOVE_MS], [/^repo-check /, REPO_CHECK_MS],
  // branches d'une tâche supprimée: une question à GitHub par branche, puis des espaces de travail à effacer
  [/^git-drop-check /, 120_000], [/^git-drop /, 180_000],
  [/^scripts-update /, 180_000], [/^docker-browser-image$/, 1_200_000], [/^php-install$/, 600_000],
  [/^docker-publish /, 180_000]];   // la première fois, la VM télécharge l'image du relais (node:22-alpine)
/** Délai d'une commande: celui du transport, au moins le sien pour celles qui durent plus. */
export function timeoutFor(command: string, base: number): number {
  const x = LONGER.find(([re]) => re.test(command)); return x ? Math.max(base, x[1]) : base;
}

function collect(child: ReturnType<typeof spawn>, stdin: string | undefined, timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = []; const err: Buffer[] = [];
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('délai dépassé')); }, timeoutMs);
    child.stdout!.on('data', d => out.push(d));
    child.stderr!.on('data', d => err.push(d));
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    // une commande qui se termine sans lire son entrée (refusée par un nœud plus ancien…): EPIPE ignoré, son code fait foi
    child.stdin!.on('error', () => {});
    if (stdin !== undefined) child.stdin!.write(stdin);
    child.stdin!.end();
  });
}

/** Exécute entry.sh sur cette machine, comme le ferait sshd avec la commande forcée. Pour les tests et la démo. */
export class LocalTransport implements Transport {
  private timeoutMs: number;
  constructor(timeoutMs = 60_000) { this.timeoutMs = timeoutMs; }
  async exec(node: NodeConf, command: string, stdin?: string): Promise<ExecResult> {
    assertCommand(command);
    const l = node.local;
    if (!l) throw new Error(`nœud ${node.id}: pas de configuration locale`);
    const env: NodeJS.ProcessEnv = {
      ...process.env, ...(l.env ?? {}),
      HUB_HOME: l.hub_home, WORK_HOME: l.work_home, BRAINS_HOME: l.brains_home,
      SSH_ORIGINAL_COMMAND: command,
    };
    if (l.path_prepend) env.PATH = `${l.path_prepend}:${process.env.PATH}`;
    const child = spawn('bash', [join(l.hub_home, 'bin', 'entry.sh')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    return collect(child, stdin, timeoutFor(command, this.timeoutMs));
  }
  private env(node: NodeConf, command: string): NodeJS.ProcessEnv {
    const l = node.local; if (!l) throw new Error(`nœud ${node.id}: pas de configuration locale`);
    const env: NodeJS.ProcessEnv = { ...process.env, ...(l.env ?? {}), HUB_HOME: l.hub_home, WORK_HOME: l.work_home, BRAINS_HOME: l.brains_home, SSH_ORIGINAL_COMMAND: command };
    if (l.path_prepend) env.PATH = `${l.path_prepend}:${process.env.PATH}`;
    return env;
  }
  spawn(node: NodeConf, command: string): ChildProcess {
    assertCommand(command);
    return spawn('bash', [join(node.local!.hub_home, 'bin', 'entry.sh')], { env: this.env(node, command), stdio: ['pipe', 'pipe', 'pipe'] });
  }
}

export interface SshOptions { controlDir: string; defaultKey?: string; timeoutMs?: number; knownHosts?: string }

/** Chemin passé dans une option `-o` de ssh: ssh re-découpe la valeur (espaces, guillemets ' et ") et développe les %.
 *  Sans ça, un dossier comme « Alice's MacBook Pro » fait échouer toute connexion (« invalid quotes »).
 *  `tokens` est ajouté tel quel (non échappé): c'est là que vont les jetons ssh comme %C. */
export function sshPathArg(p: string, tokens = ''): string {
  return `"${p.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}${tokens}"`;
}

/** known_hosts du hub (empreintes confirmées par l'humain) puis celui de l'utilisateur, sans casser les installations existantes. */
export function knownHostsOption(file: string | undefined): string[] {
  if (!file) return [];
  const user = join(homedir(), '.ssh', 'known_hosts');
  return ['-o', `UserKnownHostsFile=${sshPathArg(file)} ${sshPathArg(user)}`];
}

// Une socket Unix tient en 104 octets sur macOS (108 sous Linux); ssh y ajoute « .<16 caractères> » le temps de la créer.
// %C (hachage hôte/port/utilisateur, 40 caractères) donne UNE socket par machine: s'il n'est pas développé, toutes les
// machines partagent la même connexion et les commandes partent sur la mauvaise machine.
const SUN_PATH_MAX = 104; const MUX_NAME_LEN = 'cm-'.length + 40 + 17;
const muxFits = (dir: string) => Buffer.byteLength(dir) + 1 + MUX_NAME_LEN < SUN_PATH_MAX;
/** Dossier des sockets: celui demandé s'il est assez court, sinon ~/.ssh/syshub (privé), sinon null (pas de multiplexage). */
export function controlDirFor(dir: string, home = homedir()): string | null {
  if (muxFits(dir)) return dir;
  const alt = join(home, '.ssh', 'syshub');
  if (!muxFits(alt)) return null;
  mkdirSync(alt, { recursive: true, mode: 0o700 });
  return alt;
}

/** SSH avec clé restreinte (commande forcée côté nœud). Non testé contre un vrai sshd: voir README. */
export class SshTransport implements Transport {
  private o: SshOptions;
  constructor(o: SshOptions) { this.o = o; }
  buildArgs(node: NodeConf, command: string): string[] {
    if (!node.host || !node.user) throw new Error(`nœud ${node.id}: host et user requis pour SSH`);
    const key = node.key ?? this.o.defaultKey;
    const cd = controlDirFor(this.o.controlDir);
    const mux = cd ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${sshPathArg(join(cd, 'cm-'), '%C')}`, '-o', 'ControlPersist=60'] : ['-o', 'ControlMaster=no'];
    const args = [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes',
      ...mux, '-o', 'IdentitiesOnly=yes', ...knownHostsOption(this.o.knownHosts), '-p', String(node.ssh_port ?? 22),
    ];
    if (key) args.push('-i', key === '~' || key.startsWith('~/') ? join(homedir(), key.slice(1)) : key);
    args.push(`${node.user}@${node.host}`, '--', command);
    return args;
  }
  async exec(node: NodeConf, command: string, stdin?: string): Promise<ExecResult> {
    assertCommand(command);
    const child = spawn('ssh', this.buildArgs(node, command), { stdio: ['pipe', 'pipe', 'pipe'] });
    return collect(child, stdin, timeoutFor(command, this.o.timeoutMs ?? 60_000));
  }
  spawn(node: NodeConf, command: string): ChildProcess {
    assertCommand(command);
    return spawn('ssh', this.buildArgs(node, command), { stdio: ['pipe', 'pipe', 'pipe'] });
  }
}
