import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.ts';
import type { NodeConf } from './types.ts';
import type { ExecResult } from './transport.ts';
import { knownHostsOption } from './transport.ts';
import { scriptsArchive } from './install.ts';
import { addNodeToYaml, removeNodeFromYaml, updateNodeInYaml } from './brains.ts';
import { redact } from './redactor.ts';

// ─────────────────────────────────────────────────────────────────────────────
// Installation automatique d'une machine depuis le hub.
//
// Sécurité (non négociable):
//  • La clé d'ADMIN n'est jamais stockée par le hub: l'accès admin passe par le ssh-agent / la config SSH du processus
//    qui fait tourner le hub (typiquement ton Mac). Sans agent (hub dans un conteneur sur un serveur), un mot de passe ou
//    une clé privée donnés dans la page, gardés EN MÉMOIRE seulement le temps de l'installation (jamais en base, sur le
//    disque ou dans les journaux; une clé passe par un fichier temporaire 0600 effacé dès que ssh a fini).
//  • Le seul secret du hub: une clé SSH dédiée par machine (data/keys/<id>), restreinte côté machine (commande forcée).
//  • Une machine déjà installée n'a plus besoin de l'admin: par cette clé, le hub y remplace ses propres scripts (compte sans
//    droits, ~/hub seulement, src/selfupdate.ts). Seul ce qui demande sudo (un paquet manquant) redemande un accès admin.
//  • Le login `claude` et l'accès Git de chaque machine restent ceux de la machine: le hub ne les voit pas.
//  • L'empreinte SSH d'une machine inconnue doit être confirmée par un humain avant tout (pas de confiance au premier contact).
// ─────────────────────────────────────────────────────────────────────────────

export type StepState = 'pending' | 'running' | 'ok' | 'manual' | 'failed' | 'skipped';
export interface StepResult { state: Exclude<StepState, 'pending' | 'running'>; detail: string; output?: string; data?: Record<string, unknown> }
export interface SetupStepView { id: string; title: string; state: StepState; detail: string; output: string; data: Record<string, unknown>; updated_at: number | null }
export interface SetupOptions {
  /** Empreinte SHA256:… que l'humain a vérifiée sur la machine. */
  confirmFingerprint?: string;
  /** Installer `claude` (installeur officiel) et/ou git/jq/curl (apt-get) sur la machine, avec accord explicite. */
  installClaude?: boolean; installPackages?: boolean;
  /** Donner à la machine l'accès à la VM Docker pendant l'installation (le client docker s'installe avec sudo s'il manque):
   *  le mot de passe admin donné pour l'installation sert une seule fois, pour tout. */
  installDocker?: boolean;
  /** URL Git des Brains (clone par les accès Git de la machine). */
  brainsRepo?: string; owners?: string[];
  /** Dépôts du projet à cloner sur la machine (propriétaire/nom), avec les accès Git de la machine. */
  repos?: string[];
}
export interface NewNode { id: string; host?: string; ssh_port?: number; user?: string; admin_user?: string; caps: string[]; max_parallel?: number }

export const STEPS: { id: string; title: string }[] = [
  { id: 'hostkey', title: 'Empreinte SSH de la machine' },
  { id: 'reach', title: 'Accès administrateur' },
  { id: 'user', title: 'Utilisateur sans droits et dossiers' },
  { id: 'key', title: 'Clé dédiée hub → machine (commande forcée)' },
  { id: 'scripts', title: 'Scripts du moteur sur la machine' },
  { id: 'tools', title: 'Outils: git, jq, node, claude' },
  { id: 'login', title: 'Connexion de claude (faite par toi)' },
  { id: 'brains', title: 'Brains sur la machine (accès Git de la machine)' },
  { id: 'repos', title: 'Dépôts du projet sur la machine' },
  { id: 'verify', title: 'Vérification par la clé restreinte' },
  { id: 'mcp', title: 'Connexions MCP du hub' },
  { id: 'enable', title: 'Machine activée' },
];

// ───────── accès administrateur ─────────
export interface Admin {
  run(node: NodeConf, script: string, o?: { stdin?: Buffer | string; timeoutMs?: number; agent: string; cred?: AdminCred }): Promise<ExecResult>;
}
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Accès administrateur donné dans la page (quand le hub n'a pas ton ssh-agent): mot de passe, ou clé privée (et sa phrase
 *  de passe). sudo: le mot de passe sudo s'il en faut un (par défaut, celui de connexion). Gardé en mémoire seulement. */
export interface AdminCred { method: 'password' | 'key'; user?: string; password?: string; key?: string; passphrase?: string; sudo?: string }
const ADMIN_USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const oneLine = (v: unknown, what: string, max = 1024) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max || /[\r\n\0]/.test(v)) throw new Error(`${what} invalide`);
  return v;
};
/** Vérifie et normalise un accès admin reçu de la page (rien n'est gardé si c'est invalide). */
export function adminCredOf(x: unknown): AdminCred {
  const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  const method = o.method === 'password' || o.method === 'key' ? o.method : null;
  if (!method) throw new Error('accès administrateur : méthode « password » ou « key » attendue');
  const user = oneLine(o.user, 'compte administrateur', 32);
  if (user !== undefined && !ADMIN_USER.test(user)) throw new Error('compte administrateur invalide');
  const c: AdminCred = { method, ...(user ? { user } : {}) };
  const sudo = oneLine(o.sudo, 'mot de passe sudo'); if (sudo) c.sudo = sudo;
  if (method === 'password') {
    const pw = oneLine(o.password, 'mot de passe'); if (!pw) throw new Error('mot de passe manquant');
    c.password = pw;
  } else {
    const k = typeof o.key === 'string' ? o.key.replace(/\r\n?/g, '\n').trim() : '';
    if (!k || k.length > 16384 || !/^-----BEGIN (OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----\n[\s\S]+\n-----END (OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----$/.test(k))
      throw new Error('clé privée invalide (colle tout le fichier, de « -----BEGIN … PRIVATE KEY----- » à « -----END … ----- »)');
    c.key = k + '\n';
    const pp = oneLine(o.passphrase, 'phrase de passe'); if (pp) c.passphrase = pp;
  }
  return c;
}
/** Mot de passe donné à sudo sur la machine: celui pour sudo s'il est donné, sinon celui de connexion. */
const sudoPassword = (c?: AdminCred) => c?.sudo ?? (c?.method === 'password' ? c.password : undefined);
/** Programme que ssh appelle pour le mot de passe (ou la phrase de passe de la clé), lu dans SON environnement. */
export const ASKPASS = fileURLToPath(new URL('./askpass.sh', import.meta.url));

const PREFACE = (agent: string, agentHome: string) => `set -euo pipefail
export AGENT=${shq(agent)}
AH=${shq(agentHome)}
[ -n "$AH" ] || AH="$(eval echo "~$AGENT")"
as_agent() { if [ "$(id -un)" = "$AGENT" ]; then bash -c "$1"; else sudo -n -u "$AGENT" bash -c "$1"; fi; }
# root sans sudo (Debian minimale, conteneur LXC): les commandes « sudo » tournent directement, « -u » par runuser
if [ "$(id -u)" = 0 ] && ! command -v sudo >/dev/null 2>&1; then
  sudo() {
    local u=''; while [ $# -gt 0 ]; do case "$1" in -u) u="$2"; shift 2 ;; --) shift; break ;; -*) shift ;; *) break ;; esac; done
    if [ -n "$u" ] && [ "$u" != root ]; then runuser -u "$u" -- env HOME="$(getent passwd "$u" | cut -d: -f6)" USER="$u" LOGNAME="$u" "$@"; else "$@"; fi
  }
fi
`;
/** Mot de passe sudo donné dans la page: lu sur la 1re ligne de stdin (jamais dans la ligne de commande), puis donné à sudo
 *  par un petit programme SUDO_ASKPASS qui le lit dans l'environnement (le fichier ne contient pas le mot de passe). */
export const SUDO_PW = `IFS= read -r SYSHUB_PW || true; export SYSHUB_PW
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then
  __apd=$(mktemp -d "\${HOME:-/tmp}/.syshub-ap.XXXXXX" 2>/dev/null || mktemp -d)
  printf '#!/bin/sh\nprintf "%%s\\n" "$SYSHUB_PW"\n' >"$__apd/ap"; chmod 700 "$__apd" "$__apd/ap"
  trap 'rm -rf "$__apd"' EXIT
  sudo() { if [ "\${1:-}" = -n ]; then shift; fi; SUDO_ASKPASS="$__apd/ap" command sudo -A "$@"; }
fi
`;

function collectChild(child: ReturnType<typeof spawn>, stdin: Buffer | string | undefined, timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = []; const err: Buffer[] = [];
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('délai dépassé')); }, timeoutMs);
    child.stdout!.on('data', d => out.push(d)); child.stderr!.on('data', d => err.push(d));
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }); });
    child.stdin!.on('error', () => { /* le processus a pu se terminer avant de lire */ });
    if (stdin !== undefined) child.stdin!.write(stdin); child.stdin!.end();
  });
}

/** SSH avec TON identité (ssh-agent / ~/.ssh), jamais une clé stockée par le hub. */
export class SshAdmin implements Admin {
  private knownHosts?: string; constructor(knownHosts?: string) { this.knownHosts = knownHosts; }
  /** cred: accès donné dans la page (mot de passe, ou clé dans keyFile); sans lui, ton ssh-agent / ~/.ssh. */
  args(node: NodeConf, script: string, agent: string, agentHome = '', cred?: AdminCred, keyFile?: string): string[] {
    if (!node.host) throw new Error(`machine ${node.id}: host requis`);
    const admin = cred?.user || (node.admin_user ?? node.user ?? '');
    if (!ADMIN_USER.test(admin)) throw new Error(`machine ${node.id}: admin_user requis pour l'installation`);
    const auth = !cred ? ['-o', 'BatchMode=yes']
      : cred.method === 'password'
        ? ['-o', 'BatchMode=no', '-o', 'IdentityAgent=none', '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=keyboard-interactive,password', '-o', 'NumberOfPasswordPrompts=1']
        : ['-o', `BatchMode=${cred.passphrase ? 'no' : 'yes'}`, '-o', 'IdentityAgent=none', '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey', '-i', keyFile ?? ''];
    if (cred?.method === 'key' && !keyFile) throw new Error('clé privée: fichier temporaire manquant');
    return [...auth, '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', ...knownHostsOption(this.knownHosts),
      '-p', String(node.ssh_port ?? 22), `${admin}@${node.host}`, '--', `bash -c ${shq(PREFACE(agent, agentHome) + (sudoPassword(cred) !== undefined ? SUDO_PW : '') + script)}`];
  }
  async run(node: NodeConf, script: string, o: { stdin?: Buffer | string; timeoutMs?: number; agent: string; cred?: AdminCred }) {
    const cred = o.cred; let dir: string | null = null; let keyFile: string | undefined;
    try {
      // la clé: un fichier 0600 dans un dossier 0700 à soi, effacé dès que ssh a fini (même en cas d'erreur)
      if (cred?.method === 'key') { dir = mkdtempSync(join(tmpdir(), 'syshub-admin-')); chmodSync(dir, 0o700); keyFile = join(dir, 'key'); writeFileSync(keyFile, cred.key ?? '', { mode: 0o600 }); }
      const secret = cred?.method === 'password' ? cred.password : cred?.passphrase;
      // le secret ne vit que dans l'environnement de CE processus ssh; sans terminal (detached), ssh passe par SSH_ASKPASS
      const env = secret ? { ...process.env, SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: 'force', SYSHUB_ASKPASS: secret } : process.env;
      const pw = sudoPassword(cred);
      const stdin = pw !== undefined ? Buffer.concat([Buffer.from(`${pw}\n`), Buffer.from(o.stdin ?? '')]) : o.stdin;
      const child = spawn('ssh', this.args(node, script, o.agent, '', cred, keyFile), { stdio: ['pipe', 'pipe', 'pipe'], env });
      return await collectChild(child, stdin, o.timeoutMs ?? 120_000);
    } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
  }
}
/** Mode local (démo, tests): mêmes scripts, exécutés ici avec HOME = dossier de la machine simulée. */
export class LocalAdmin implements Admin {
  async run(node: NodeConf, script: string, o: { stdin?: Buffer | string; timeoutMs?: number; agent: string }) {
    const l = node.local; if (!l) throw new Error(`machine ${node.id}: pas de configuration locale`);
    const home = dirname(l.hub_home);
    const child = spawn('bash', ['-c', PREFACE(o.agent, home) + script], {
      env: { ...process.env, ...(l.env ?? {}), HOME: home, HUB_HOME: l.hub_home, WORK_HOME: l.work_home, BRAINS_HOME: l.brains_home, PATH: `${l.path_prepend ? l.path_prepend + ':' : ''}${process.env.PATH}` },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return collectChild(child, o.stdin, o.timeoutMs ?? 120_000);
  }
}

// ───────── empreintes d'hôte ─────────
export interface HostKeys { scan(node: NodeConf): Promise<{ fp: string; type: string; line: string }[]> }
const exec = (cmd: string, args: string[], stdin?: string, timeoutMs = 15_000) => new Promise<ExecResult>((resolve, reject) => {
  const c = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
    if (e && (e as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error(`${cmd} introuvable sur la machine du hub`));
    resolve({ code: e ? ((e as any).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
  });
  if (stdin !== undefined) c.stdin!.end(stdin);
});
export async function fingerprintsOf(lines: string[]): Promise<{ fp: string; type: string; line: string }[]> {
  const out: { fp: string; type: string; line: string }[] = [];
  for (const line of lines) {
    const r = await exec('ssh-keygen', ['-lf', '-'], line + '\n').catch(() => null);
    const m = r && /(SHA256:[A-Za-z0-9+/=]+)\s.*\((\w+)\)/.exec(r.stdout);
    if (m) out.push({ fp: m[1]!, type: m[2]!, line });
  }
  return out;
}
export class SshKeyscan implements HostKeys {
  async scan(node: NodeConf) {
    const port = String(node.ssh_port ?? 22);
    const r = await exec('ssh-keyscan', ['-T', '5', '-t', 'ed25519,ecdsa,rsa', '-p', port, node.host!]);
    const lines = r.stdout.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (!lines.length) throw new Error(`aucune réponse SSH de ${node.host}:${port}`);
    return fingerprintsOf(lines);
  }
}

// ───────── validation des entrées ─────────
/** Une VM Docker (capacité « docker » seule) n'accueille pas d'agent: pas de claude, de Brains ni de dépôts, mais Docker et son nettoyeur. */
export const dockerOnly = (n: NodeConf) => n.caps.length > 0 && n.caps.every(c => c === 'docker');
const REAPER_UNITS = (home: string, agent: string) => `[Unit]
Description=sys-hub : nettoyage des conteneurs dont plus aucun agent ne se sert
[Service]
Type=oneshot
User=${agent}
ExecStart=${home}/hub/bin/docker-host.sh reap timer
`;
const REAPER_TIMER = `[Unit]
Description=sys-hub : nettoyage des conteneurs, chaque minute
[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
`;

const RE = {
  id: /^[a-z0-9][a-z0-9_-]{0,31}$/, host: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/, user: /^[a-z_][a-z0-9_-]{0,31}$/,
  cap: /^[a-z0-9][a-z0-9_-]{0,31}$/, owner: /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, fp: /^SHA256:[A-Za-z0-9+/=]{20,}$/,
  slug: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
  repoUrl: /^(git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+|ssh:\/\/git@[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._/-]+|https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+)$/,
};
/** Ce que la machine essaie, avec SA clé SSH, pour lire les Brains: l'URL donnée, puis sa forme SSH si elle est en https://
 *  (en https la clé ne sert pas: un dépôt privé y reste fermé), et pour GitHub le port 443 (ssh.github.com) si le 22 ne passe pas. */
export function brainsUrls(repo: string): { urls: string[]; fallback?: string; host: string; port: string; ssh: string } {
  let m: RegExpExecArray | null; let host = '', port = '', path = '';
  if ((m = /^git@([A-Za-z0-9.-]+):(.+)$/.exec(repo))) [host, path] = [m[1]!, m[2]!];
  else if ((m = /^ssh:\/\/git@([A-Za-z0-9.-]+)(?::(\d+))?\/(.+)$/.exec(repo))) [host, port, path] = [m[1]!, m[2] ?? '', m[3]!];
  else if ((m = /^https:\/\/([A-Za-z0-9.-]+)\/(.+?)\/?$/.exec(repo))) [host, path] = [m[1]!, m[2]!];
  const ssh = /^https:\/\//.test(repo) && host && path ? `git@${host}:${path}` : repo;
  const fallback = host === 'github.com' && (!port || port === '22') && path ? `ssh://git@ssh.github.com:443/${path}` : undefined;
  return { urls: [...new Set([repo, ssh])], ...(fallback ? { fallback } : {}), host, port, ssh };
}
export function validateNewNode(n: NewNode): string[] {
  const e: string[] = [];
  if (!RE.id.test(n.id ?? '')) e.push('id: a-z, 0-9, _ ou -, 32 caractères max');
  if (!RE.host.test(n.host ?? '')) e.push('host: nom ou adresse IP valide (ne commence pas par un tiret)');
  if (n.ssh_port !== undefined && !(Number.isInteger(n.ssh_port) && n.ssh_port > 0 && n.ssh_port < 65536)) e.push('ssh_port invalide');
  if (n.user !== undefined && !RE.user.test(n.user)) e.push('user invalide');
  if (!RE.user.test(n.admin_user ?? '')) e.push('admin_user requis (ton compte administrateur sur la machine)');
  if (!Array.isArray(n.caps) || !n.caps.length || !n.caps.every(c => RE.cap.test(c))) e.push('caps: au moins une capacité (ex. build, qa, architect)');
  if (n.max_parallel !== undefined && !(Number.isInteger(n.max_parallel) && n.max_parallel >= 1 && n.max_parallel <= 16)) e.push('max_parallel: entre 1 et 16');
  return e;
}

// ───────── moteur ─────────
export interface SetupDeps {
  db: Db; brains: string; data: string; localMode: boolean;
  nodes: () => NodeConf[]; reload: () => void;
  /** Transport restreint (la clé dédiée) + actions du hub sur une machine déjà joignable. */
  clone: (id: string, name: string, slug: string) => Promise<{ state?: string; error?: string }>;
  health: (id: string, deep?: boolean) => Promise<any>; sync: (id: string) => Promise<any>; setPaused: (id: string, p: boolean) => void;
  mcpPush: (id: string) => Promise<{ servers: Record<string, string>; env_missing: string[] }>; mcpConfigured: () => boolean;
  /** VM Docker: état de docker par la clé restreinte (« docker-status »). */
  dockerStatus: (id: string) => Promise<any>;
  /** Une machine déjà installée, par la clé du hub (src/selfupdate.ts): ce qu'elle dit d'elle-même, ses scripts remplacés,
   *  l'image du navigateur de test d'une VM Docker. Sans lui, tout passe par l'accès administrateur. */
  own?: { status: (n: NodeConf, docker?: boolean) => Promise<Record<string, string> | null>; update: (id: string) => Promise<string>; view: (id: string) => { state: string }; browserImage: (n: NodeConf) => Promise<ExecResult> };
  admin: Admin; hostKeys: HostKeys; log: (node: string, level: 'info' | 'warn' | 'error', text: string) => void;
  brainsRepo?: string; owners?: string[];
}

const pick = (x: Record<string, string>, keys: string[]): Record<string, string> => Object.fromEntries(keys.map(k => [k, x[k] ?? 'absent']));

const DOCKER_CLIENT = `if as_agent 'command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1'; then echo client=présent; exit 0; fi
pre=0; command -v docker >/dev/null 2>&1 && pre=1
command -v apt-get >/dev/null 2>&1 || { echo "apt-get absent : installe le client docker et son plugin compose sur cette machine" >&2; exit 3; }
sudo -n apt-get update -qq
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends docker.io docker-compose-v2 docker-buildx >/dev/null
if [ "$pre" = 0 ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then sudo -n systemctl disable --now docker.socket docker.service containerd.service >/dev/null 2>&1 || true; fi
as_agent 'docker compose version >/dev/null 2>&1' || { echo "docker compose introuvable après l'installation" >&2; exit 4; }
echo client=installé`;

type Cloned = Awaited<ReturnType<SetupDeps['clone']>>;
export class SetupEngine extends EventEmitter {
  private d: SetupDeps; private running = new Set<string>();
  /** Accès admin donné dans la page, par machine: en mémoire seulement, oublié après ADMIN_TTL_MS sans s'en servir, à la
   *  fin de l'installation, par « Oublier » ou au redémarrage du hub. */
  private creds = new Map<string, { cred: AdminCred; until: number }>();
  static ADMIN_TTL_MS = 30 * 60_000;
  /** Un projet supprimé dans le hub, ajouté de nouveau par l'étape « Dépôts du projet » (src/projectdel.ts s'y branche): une
   *  suppression de sa copie déjà en route est attendue avant de cloner, puis le projet n'est plus caché. Sans lui: le clonage. */
  readd: (name: string, clone: () => Promise<Cloned>) => Promise<Cloned> = (_name, clone) => clone();
  /** Accès de la machine à la VM Docker (src/docker.ts grant: client docker installé par l'admin s'il manque, clé réduite à
   *  docker sur la VM), pour l'option installDocker. Branché par le hub une fois la VM Docker connue. */
  grantDocker: ((id: string) => Promise<unknown>) | null = null;
  constructor(d: SetupDeps) { super(); this.d = d; }

  private get knownHosts() { return join(this.d.data, 'known_hosts'); }
  private keyPath(id: string) { return join(this.d.data, 'keys', id); }
  isRunning(id: string) { return this.running.has(id); }
  /** Garde (cred) ou oublie (null) l'accès admin d'une machine donné dans la page. */
  setAdmin(id: string, cred: AdminCred | null) {
    if (cred) this.creds.set(id, { cred, until: Date.now() + SetupEngine.ADMIN_TTL_MS }); else this.creds.delete(id);
    this.emit('change', id);
  }
  private adminOf(id: string): AdminCred | undefined {
    const c = this.creds.get(id); if (!c) return undefined;
    if (c.until < Date.now()) { this.creds.delete(id); return undefined; }
    c.until = Date.now() + SetupEngine.ADMIN_TTL_MS; return c.cred;
  }
  /** Ce que la page peut savoir de l'accès gardé (jamais le secret). */
  adminInfo(id: string): { method: AdminCred['method']; user: string | null; sudo: boolean; until: number } | null {
    const c = this.creds.get(id); if (!c || c.until < Date.now()) return null;
    return { method: c.cred.method, user: c.cred.user ?? null, sudo: !!c.cred.sudo, until: c.until };
  }

  // ----- VS Code (Remote-SSH) -----
  // Une clé à part, pour toi: shell normal sur le compte des agents (pour relire le code, lancer hub-console, reprendre
  // une session Claude), sans transfert d'agent SSH ni X11. La clé du hub, elle, reste limitée à sa commande forcée.
  get vscodeConfig() { return join(this.d.data, 'vscode', 'ssh_config'); }
  private get vscodeKey() { return join(this.d.data, 'keys', 'vscode'); }
  private userSshConfig() { return join(homedir(), '.ssh', 'config'); }
  vscodeStatus() {
    const cfgText = existsSync(this.userSshConfig()) ? readFileSync(this.userSshConfig(), 'utf8') : '';
    const nodes: Record<string, { enabled: boolean; host: string; home: string | null; local: boolean }> = {};
    for (const n of this.d.nodes()) { const f = this.facts(n.id); nodes[n.id] = { enabled: !!f.vscode, host: `syshub-${n.id}`, home: (f.agent_home as string) ?? null, local: !!n.local }; }
    return { config: this.vscodeConfig, included: cfgText.includes(this.vscodeConfig), nodes };
  }
  private writeVscodeConfig() {
    const q = (s: string) => `"${s.replace(/"/g, '')}"`;
    const blocks = this.d.nodes().filter(n => !n.local && this.facts(n.id).vscode).map(n => [
      `Host syshub-${n.id}`, `  HostName ${n.host}`, `  Port ${n.ssh_port ?? 22}`, `  User ${this.agentOf(n)}`, `  IdentityFile ${q(this.vscodeKey)}`,
      '  IdentitiesOnly yes', `  UserKnownHostsFile ${q(this.knownHosts)}`, '  StrictHostKeyChecking yes', '  ForwardAgent no', ''].join('\n'));
    mkdirSync(dirname(this.vscodeConfig), { recursive: true, mode: 0o700 });
    writeFileSync(this.vscodeConfig, `# Écrit par sys-hub: machines ouvrables dans VS Code (Remote-SSH). Régénéré à chaque activation.\n\n${blocks.join('\n')}`);
  }
  /** Machine de dev: le client docker et son plugin compose, pour joindre la VM Docker. Pas de démon local: s'il est installé ici
   *  (paquet docker.io), il est arrêté et désactivé, les conteneurs tournent sur la VM. Une machine qui avait déjà docker n'est pas touchée. */
  async dockerClient(id: string): Promise<{ installed: boolean }> {
    const node = this.d.nodes().find(n => n.id === id); if (!node) throw new Error('machine inconnue');
    const r = await this.adminRun(node, DOCKER_CLIENT, { timeoutMs: 900_000 });
    if (r.code !== 0) throw new Error(`client docker non installé sur ${id} : ${(r.stderr + r.stdout).trim().split('\n').filter(Boolean).pop() ?? `code ${r.code}`}`);
    const installed = /^client=installé$/m.test(r.stdout);
    if (installed) this.d.log(id, 'info', 'client docker et compose installés (démon local désactivé : les conteneurs tournent sur la VM Docker)');
    return { installed };
  }
  async enableVscode(id: string) {
    const node = this.d.nodes().find(n => n.id === id); if (!node) throw new Error('machine inconnue');
    if (node.local) throw new Error('machine locale : ouvre simplement le dossier dans VS Code');
    if (!this.facts(id).agent_home) throw new Error('installation de la machine incomplète (étape « utilisateur »)');
    const key = this.vscodeKey; mkdirSync(dirname(key), { recursive: true, mode: 0o700 });
    if (!existsSync(key)) { const g = await exec('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'syshub-vscode', '-f', key]); if (g.code !== 0) throw new Error(`ssh-keygen : ${g.stderr.trim().slice(0, 200)}`); }
    chmodSync(key, 0o600);
    const pub = readFileSync(`${key}.pub`, 'utf8').trim();
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( [A-Za-z0-9._@-]+)?$/.test(pub)) throw new Error('clé publique illisible');
    const line = `no-agent-forwarding,no-X11-forwarding ${pub}`;
    const r = await this.adminRun(node, `read -r l; printf '%s\\n' "$l" | as_agent 'mkdir -p ~/.ssh && chmod 700 ~/.ssh; f=~/.ssh/authorized_keys; touch "$f"; chmod 600 "$f"; read -r l; grep -qxF -- "$l" "$f" || printf "%s\\n" "$l" >> "$f"; mkdir -p ~/.local/bin; if [ -f ~/hub/bin/hub-console.sh ]; then ln -sf ~/hub/bin/hub-console.sh ~/.local/bin/hub-console; fi; true'`, { stdin: line + '\n' });
    if (r.code !== 0) throw new Error(`authorized_keys : ${r.stderr.trim().split('\n').pop()}`);
    this.setFacts(id, { vscode: true }); this.writeVscodeConfig();
    const t = await exec('ssh', ['-F', this.vscodeConfig, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', `syshub-${id}`, 'echo ok; command -v hub-console || ls ~/.local/bin/hub-console'], undefined, 20_000);
    this.d.log(id, t.code === 0 ? 'info' : 'warn', `accès VS Code ${t.code === 0 ? 'activé' : 'installé mais la connexion de test échoue'} (syshub-${id})`);
    if (t.code !== 0) throw new Error(`clé installée, mais la connexion de test échoue : ${t.stderr.trim().split('\n').pop()}`);
    return this.vscodeStatus();
  }
  /** Ajoute « Include <config du hub> » en tête de ~/.ssh/config (sauvegarde avant), pour que VS Code voie les machines. */
  includeVscode() {
    const f = this.userSshConfig(); const cur = existsSync(f) ? readFileSync(f, 'utf8') : '';
    if (cur.includes(this.vscodeConfig)) return this.vscodeStatus();
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    if (cur && !existsSync(`${f}.avant-syshub`)) writeFileSync(`${f}.avant-syshub`, cur, { mode: 0o600 });
    writeFileSync(f, `# sys-hub : machines du hub pour VS Code (Remote-SSH). Retire ces deux lignes pour annuler.\nInclude "${this.vscodeConfig}"\n\n${cur}`, { mode: 0o600 });
    return this.vscodeStatus();
  }

  // ----- machines -----
  addNode(n: NewNode, opts: { local?: boolean } = {}): NodeConf {
    const errs = this.d.localMode && opts.local ? validateNewNode({ ...n, host: n.host ?? 'localhost', admin_user: n.admin_user ?? 'local' }) : validateNewNode(n);
    if (errs.length) throw new Error(errs.join(' · '));
    if (this.d.nodes().some(x => x.id === n.id)) throw new Error(`la machine "${n.id}" existe déjà`);
    const rec: Record<string, unknown> = { id: n.id, caps: n.caps, max_parallel: n.max_parallel ?? 2 };
    if (opts.local) {
      if (!this.d.localMode) throw new Error('machine locale: seulement en mode local (démo/tests)');
      const root = join(this.d.data, 'nodes', n.id);
      for (const s of ['hub', 'work']) mkdirSync(join(root, s), { recursive: true });
      rec.local = { hub_home: join(root, 'hub'), work_home: join(root, 'work'), brains_home: this.d.brains, env: {} };
    } else {
      Object.assign(rec, { host: n.host, ssh_port: n.ssh_port ?? 22, user: n.user ?? 'agent', admin_user: n.admin_user, key: this.keyPath(n.id) });
    }
    addNodeToYaml(this.d.brains, rec as Record<string, unknown> & { id: string });
    this.d.reload();
    for (const s of STEPS) this.d.db.run(`INSERT OR IGNORE INTO setup_steps(node_id,step_id,state,detail,output,data,updated_at) VALUES(?,?,'pending','','','{}',?)`, n.id, s.id, Date.now());
    this.d.setPaused(n.id, true);                    // pas de run envoyé tant que l'installation n'est pas terminée
    this.d.log(n.id, 'info', `machine ${n.id} ajoutée (installation à faire)`);
    this.emit('change', n.id);
    return this.d.nodes().find(x => x.id === n.id)!;
  }

  /** Sessions d'agent en cours sur la machine (on ne la change pas ni ne la retire sous leurs pieds). */
  private busy(id: string) { return this.d.db.get<{ n: number }>(`SELECT COUNT(*) n FROM runs WHERE node_id=? AND state IN ('starting','running','waiting_human')`, id)?.n ?? 0; }
  private hostTag(n: { host?: string; ssh_port?: number }) { return (n.ssh_port ?? 22) === 22 ? n.host! : `[${n.host}]:${n.ssh_port}`; }
  /** Oublie l'empreinte épinglée d'une adresse, si plus aucune machine ne l'utilise. */
  private forgetHostKey(tag: string, except?: string) {
    if (this.d.nodes().some(n => n.id !== except && n.host && this.hostTag(n) === tag)) return;
    const file = this.knownHosts; if (!existsSync(file)) return;
    const lines = readFileSync(file, 'utf8').split('\n');
    const kept = lines.filter(l => l && !l.startsWith(`${tag} `));
    if (kept.length !== lines.filter(Boolean).length) writeFileSync(file, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 });
  }

  /** Modifie une machine. Adresse ou port changés: l'empreinte et toute l'installation sont à refaire (c'est peut-être
   *  une autre machine). Utilisateur des agents changé: à refaire depuis sa création. Le reste s'applique tout de suite. */
  editNode(id: string, p: Partial<Omit<NewNode, 'id'>> & { publish_previews?: boolean }): { node: NodeConf; reset: string | null } {
    const cur = this.d.nodes().find(n => n.id === id); if (!cur) throw new Error('machine inconnue');
    const isLocal = !!cur.local;
    const next: NewNode = { id, host: p.host ?? cur.host, ssh_port: p.ssh_port ?? cur.ssh_port, user: p.user ?? cur.user, admin_user: p.admin_user ?? cur.admin_user,
      caps: p.caps ?? cur.caps, max_parallel: p.max_parallel ?? cur.max_parallel };
    const errs = isLocal ? validateNewNode({ ...next, host: 'localhost', admin_user: 'local' }) : validateNewNode(next);
    if (errs.length) throw new Error(errs.join(' · '));
    const moved = !isLocal && (next.host !== cur.host || (next.ssh_port ?? 22) !== (cur.ssh_port ?? 22));
    const newUser = !isLocal && (next.user ?? 'agent') !== (cur.user ?? 'agent');
    if ((moved || newUser) && this.busy(id)) throw new Error(`${this.busy(id)} session(s) tournent sur ${id} : attends qu'elles finissent (ou arrête-les) avant de changer son adresse ou son utilisateur`);
    if (this.running.has(id)) throw new Error('installation en cours sur cette machine : attends qu\'elle s\'arrête');
    const fields: Record<string, unknown> = { caps: next.caps, max_parallel: next.max_parallel ?? 2 };
    // VM Docker: applications des relectures publiées sur son adresse (null: le champ est retiré, relais du hub)
    if (p.publish_previews !== undefined) fields.publish_previews = p.publish_previews ? true : null;
    if (!isLocal) Object.assign(fields, { host: next.host, ssh_port: next.ssh_port ?? 22, user: next.user ?? 'agent', admin_user: next.admin_user });
    const oldTag = cur.host ? this.hostTag(cur) : null;
    updateNodeInYaml(this.d.brains, id, fields);
    this.d.reload();
    let reset: string | null = null;
    if (moved) { reset = 'hostkey'; this.creds.delete(id); if (oldTag) this.forgetHostKey(oldTag, id); }
    else if (newUser) reset = 'user';
    if (reset) { this.reset(id, reset); this.d.setPaused(id, true); }
    const was: Record<string, unknown> = { host: cur.host, ssh_port: cur.ssh_port ?? 22, user: cur.user ?? 'agent', admin_user: cur.admin_user, caps: cur.caps, max_parallel: cur.max_parallel, publish_previews: cur.publish_previews ? true : null };
    const what = Object.keys(fields).filter(k => JSON.stringify(fields[k]) !== JSON.stringify(was[k])).join(', ') || 'rien de changé';
    this.d.log(id, 'info', `machine ${id} modifiée (${what})${reset ? ` : installation à refaire depuis « ${STEPS.find(s => s.id === reset)!.title} »` : ''}`);
    this.emit('change', id);
    return { node: this.d.nodes().find(n => n.id === id)!, reset };
  }

  /** Retire une machine du hub: infra/nodes.yml, son état d'installation, la clé restreinte du hub pour elle, son
   *  empreinte épinglée et l'accès admin en mémoire. L'historique des sessions reste. Rien n'est effacé SUR la machine:
   *  on renvoie les commandes pour le faire (utilisateur des agents, clé du hub). */
  removeNode(id: string): { removed: string; cleanup: string | null } {
    const cur = this.d.nodes().find(n => n.id === id); if (!cur) throw new Error('machine inconnue');
    const n = this.busy(id); if (n) throw new Error(`${n} session(s) tournent encore sur ${id} : arrête-les d'abord`);
    if (this.running.has(id)) throw new Error('installation en cours sur cette machine : attends qu\'elle s\'arrête');
    removeNodeFromYaml(this.d.brains, id);
    this.d.reload();
    this.d.db.run('DELETE FROM setup_steps WHERE node_id=?', id);
    this.d.db.run('DELETE FROM nodes WHERE id=?', id);
    this.creds.delete(id);
    for (const f of [this.keyPath(id), `${this.keyPath(id)}.pub`]) rmSync(f, { force: true });
    if (cur.host) this.forgetHostKey(this.hostTag(cur));
    if (cur.local && cur.local.hub_home.startsWith(join(this.d.data, 'nodes', id))) rmSync(join(this.d.data, 'nodes', id), { recursive: true, force: true });
    const agent = cur.user ?? 'agent';
    const cleanup = cur.local ? null : [
      `# sur ${cur.host}, avec ton compte administrateur, si tu veux aussi tout effacer sur la machine :`,
      `sudo pkill -u ${agent} || true`,
      `sudo userdel -r ${agent}    # l'utilisateur des agents, son dossier, ses dépôts et la clé du hub`,
    ].join('\n');
    this.d.log(id, 'warn', `machine ${id} retirée du hub (clé restreinte du hub et empreinte effacées)`);
    this.emit('change', id);
    return { removed: id, cleanup };
  }

  private row(id: string, step: string) { return this.d.db.get<{ state: StepState; detail: string; output: string; data: string; updated_at: number }>('SELECT * FROM setup_steps WHERE node_id=? AND step_id=?', id, step); }
  private put(id: string, step: string, state: StepState, r?: Partial<StepResult>) {
    this.d.db.run(`INSERT INTO setup_steps(node_id,step_id,state,detail,output,data,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(node_id,step_id) DO UPDATE SET state=excluded.state, detail=excluded.detail, output=excluded.output, data=excluded.data, updated_at=excluded.updated_at`,
    id, step, state, redact(r?.detail ?? ''), redact((r?.output ?? '').slice(-4000)), JSON.stringify(r?.data ?? {}), Date.now());
    this.emit('change', id);
  }
  private facts(id: string): Record<string, any> { try { return JSON.parse(this.row(id, '_facts')?.data ?? '{}'); } catch { return {}; } }
  private setFacts(id: string, f: Record<string, unknown>) { this.d.db.run(`INSERT INTO setup_steps(node_id,step_id,state,detail,output,data,updated_at) VALUES(?,'_facts','ok','','',?,?) ON CONFLICT(node_id,step_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`, id, JSON.stringify({ ...this.facts(id), ...f }), Date.now()); }

  snapshot(id: string): { node: string; running: boolean; done: boolean; steps: SetupStepView[]; facts: Record<string, unknown>; admin: ReturnType<SetupEngine['adminInfo']>; own: boolean } | null {
    if (!this.d.nodes().some(n => n.id === id)) return null;
    const steps = STEPS.map(s => {
      const r = this.row(id, s.id);
      let data: Record<string, unknown> = {}; try { data = JSON.parse(r?.data ?? '{}'); } catch { /* ignoré */ }
      return { id: s.id, title: s.title, state: (r?.state ?? 'pending') as StepState, detail: r?.detail ?? '', output: r?.output ?? '', data, updated_at: r?.updated_at ?? null };
    });
    const f = this.facts(id); delete f.fingerprints;
    return { node: id, running: this.running.has(id), done: steps.every(s => s.state === 'ok' || s.state === 'skipped'), steps, facts: f, admin: this.adminInfo(id), own: this.ownKnown(id) };
  }

  // ----- exécution -----
  /** Vérifie tout ce qui peut l'être avant de lancer (pour répondre tout de suite à l'API, sans attendre la fin). */
  check(id: string, o: SetupOptions = {}) {
    if (!this.d.nodes().some(n => n.id === id)) throw new Error('machine inconnue');
    if (this.running.has(id)) throw new Error('installation déjà en cours sur cette machine');
    if (o.brainsRepo !== undefined && !RE.repoUrl.test(o.brainsRepo)) throw new Error('URL Git invalide (git@hôte:chemin, ssh:// ou https:// sans identifiants)');
    if (o.owners?.some(x => !RE.owner.test(x))) throw new Error('propriétaire GitHub invalide');
    if (o.repos?.some(x => !RE.slug.test(x))) throw new Error('dépôt invalide (attendu: propriétaire/nom)');
    if (o.confirmFingerprint !== undefined && !RE.fp.test(o.confirmFingerprint)) throw new Error('empreinte invalide (format SHA256:…)');
  }

  /** Déroule les étapes dans l'ordre jusqu'à la première qui demande une action humaine ou échoue. Reprendre = relancer. */
  async run(id: string, o: SetupOptions = {}): Promise<NonNullable<ReturnType<SetupEngine['snapshot']>>> {
    this.check(id, o);
    this.running.add(id); this.emit('change', id);
    try {
      for (const s of STEPS) {
        const cur = this.row(id, s.id);
        if (cur?.state === 'ok' || cur?.state === 'skipped') continue;
        this.put(id, s.id, 'running', { detail: 'en cours…' }); this.d.log(id, 'info', `installation ${id}: ${s.title}…`);
        let r: StepResult;
        try { r = await this.step(s.id, this.d.nodes().find(n => n.id === id)!, o); }
        catch (e) { r = { state: 'failed', detail: (e as Error).message.slice(0, 400) }; }
        this.put(id, s.id, r.state, r);
        this.d.log(id, r.state === 'ok' || r.state === 'skipped' ? 'info' : r.state === 'manual' ? 'warn' : 'error', `installation ${id}: ${s.title} → ${r.state}${r.detail ? ` (${r.detail.split('\n')[0]!.slice(0, 160)})` : ''}`);
        if (r.state === 'manual' || r.state === 'failed') break;
      }
    } finally {
      this.running.delete(id);
      // installation finie: l'accès admin donné dans la page ne sert plus, il est oublié tout de suite
      if (this.snapshot(id)?.done) this.creds.delete(id);
      this.emit('change', id);
    }
    return this.snapshot(id)!;
  }

  /** Remet une étape (et les suivantes) à « à faire » pour la rejouer. */
  reset(id: string, from: string) {
    const i = STEPS.findIndex(s => s.id === from); if (i < 0) throw new Error('étape inconnue');
    for (const s of STEPS.slice(i)) this.put(id, s.id, 'pending');
  }

  private agentOf(n: NodeConf) { return n.local ? userInfo().username : (n.user ?? 'agent'); }
  private adminRun(n: NodeConf, script: string, o: { stdin?: Buffer | string; timeoutMs?: number } = {}) {
    const cred = this.adminOf(n.id);
    return this.d.admin.run(n, script, { ...o, agent: this.agentOf(n), ...(cred ? { cred } : {}) });
  }
  /** Une machine déjà installée, par la clé du hub: aucun mot de passe. null: pas encore installée, scripts trop anciens,
   *  interdit sur la machine (~/hub/no-update), ou un accès admin vient d'être donné dans la page (il passe devant). */
  private async own(n: NodeConf, docker = false): Promise<Record<string, string> | null> {
    if (!this.d.own || this.adminOf(n.id) || (!n.local && !existsSync(this.keyPath(n.id)))) return null;
    const s = await this.d.own.status(n, docker); return s?.update === 'yes' ? s : null;
  }
  /** D'après la dernière santé (pour la page, sans appeler la machine): elle se met à jour avec la clé du hub. */
  private ownKnown(id: string): boolean { const v = this.d.own?.view(id).state; return v === 'ok' || v === 'late' || v === 'updating' || v === 'failed'; }
  /** Ce qui manque demande un compte administrateur: la page montre où le donner. */
  private needAdmin(detail: string, output = ''): StepResult {
    return { state: 'failed', detail, output, data: { needs: 'admin', instructions: 'Donne un accès administrateur dans « Accès administrateur » (gardé en mémoire le temps de l\'installation, jamais enregistré), puis relance.' } };
  }
  /** VM Docker: docker + compose utilisables par l'utilisateur sans droits (groupe docker), jq, et le minuteur du nettoyeur. */
  private async dockerTools(node: NodeConf, o: SetupOptions): Promise<StepResult> {
    const agent = this.agentOf(node);
    // « docker version » sans accès au démon échoue ET écrit une ligne vide: grep . en fait un « absent » (sinon une VM
    // où docker est déjà là, mais pas ouvert à cet utilisateur, passait pour prête)
    const probe = `as_agent 'for t in jq; do if command -v $t >/dev/null 2>&1; then echo "$t=$($t --version 2>/dev/null | head -1)"; else echo "$t=absent"; fi; done; echo "docker=$(docker version --format "{{.Server.Version}}" 2>/dev/null | grep . || echo absent)"; echo "compose=$(docker compose version --short 2>/dev/null | grep . || echo absent)"'; if [ -d /run/systemd/system ]; then echo systemd=yes; else echo systemd=no; fi; if systemctl is-enabled syshub-docker-reap.timer >/dev/null 2>&1; then echo timer=yes; else echo timer=no; fi`;
    const own = await this.own(node, true); let r: ExecResult = own ? { code: 0, stdout: '', stderr: '' } : await this.adminRun(node, probe); let t = own ? pick(own, ['jq', 'docker', 'compose', 'systemd', 'timer']) : this.kv(r.stdout);
    if (o.installPackages && [t.jq, t.docker, t.compose].includes('absent')) {
      // nouveau groupe: les connexions du hub déjà ouvertes ne le verraient jamais (il les garde et les partage), on les ferme
      const inst = await this.adminRun(node, `command -v apt-get >/dev/null 2>&1 || { echo "ERR: apt-get absent (installe Docker Engine, son plugin compose et jq avec le gestionnaire de ta machine)"; exit 4; }
sudo -n apt-get update -qq && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq jq docker.io docker-compose-v2 >/dev/null && { id -nG "$AGENT" | tr ' ' '\\n' | grep -qx docker || { sudo -n usermod -aG docker "$AGENT" && { [ "$(id -un)" = "$AGENT" ] || sudo -n pkill -u "$AGENT" '^sshd' || true; }; }; } && sudo -n systemctl enable --now docker >/dev/null 2>&1; echo done=$?`, { timeoutMs: 600_000 });
      if (inst.code !== 0) return { state: 'manual', detail: `Installation de Docker impossible : ${(inst.stdout + inst.stderr).trim().split('\n').pop()}`, output: inst.stdout + inst.stderr, data: { instructions: `Sur la VM : installe Docker Engine et son plugin compose (ex. sudo apt-get install docker.io docker-compose-v2 jq), puis sudo usermod -aG docker ${agent}.` } };
      r = await this.adminRun(node, probe); t = this.kv(r.stdout);
    }
    this.setFacts(node.id, { tools: t });
    const missing = ['jq', 'docker', 'compose'].filter(x => t[x] === 'absent');
    if (missing.length) return { state: 'manual', detail: `Manquent sur la VM (ou ${agent} n'est pas dans le groupe docker) : ${missing.join(', ')}`, output: r.stdout, data: { needs: 'packages', tools: t, instructions: `Sur la VM : sudo apt-get install docker.io docker-compose-v2 jq && sudo usermod -aG docker ${agent}` } };
    // nettoyeur de secours: tourne chaque minute même si le hub est arrêté (il ne supprime alors que les conteneurs très anciens)
    if (t.timer !== 'yes') {
      if (t.systemd !== 'yes') return { state: 'ok', detail: `Docker ${t.docker} · compose ${t.compose} · pas de systemd : le nettoyage ne passe que par le hub`, data: t };
      const home = (this.facts(node.id).agent_home as string | undefined) ?? `/home/${agent}`;
      const units = JSON.stringify({ svc: REAPER_UNITS(home, agent), timer: REAPER_TIMER });
      const inst = await this.adminRun(node, `read -r j; printf '%s' "$j" | jq -r .svc | sudo -n tee /etc/systemd/system/syshub-docker-reap.service >/dev/null && printf '%s' "$j" | jq -r .timer | sudo -n tee /etc/systemd/system/syshub-docker-reap.timer >/dev/null && sudo -n systemctl daemon-reload && sudo -n systemctl enable --now syshub-docker-reap.timer >/dev/null 2>&1; echo timer=$?`, { stdin: units + '\n' });
      if (inst.code !== 0 || !/timer=0/.test(inst.stdout)) return { state: 'manual', detail: `Minuteur du nettoyeur non installé : ${(inst.stdout + inst.stderr).trim().split('\n').pop()}`, output: inst.stdout + inst.stderr };
    }
    // image du navigateur de test (Chromium + Playwright MCP): construite maintenant pour que le 1er agent n'attende pas
    const img = own ? await this.d.own!.browserImage(node) : await this.adminRun(node, `as_agent '~/hub/bin/docker-host.sh browser-image'`, { timeoutMs: 1_200_000 });
    const browser = img.code === 0 ? `image du navigateur de test prête (${img.stdout.trim().split('\n').pop()})` : `image du navigateur de test pas construite (${(img.stderr || img.stdout).trim().split('\n').pop()}) : elle le sera au 1er usage`;
    return { state: 'ok', detail: `Docker ${t.docker} · compose ${t.compose} · nettoyeur chaque minute (systemd) · ${browser}`, data: t };
  }
  private kv(out: string) { const m: Record<string, string> = {}; for (const l of out.split('\n')) { const x = /^([a-z_]+)=(.*)$/.exec(l.trim()); if (x) m[x[1]!] = x[2]!; } return m; }

  private async step(stepId: string, node: NodeConf, o: SetupOptions): Promise<StepResult> {
    const id = node.id; const agent = this.agentOf(node); const adminHint = `${node.admin_user ?? 'admin'}@${node.host ?? '?'}`;
    switch (stepId) {
      case 'hostkey': {
        if (node.local) return { state: 'skipped', detail: 'machine locale' };
        const scanned = await this.d.hostKeys.scan(node);
        const file = this.knownHosts; const known = existsSync(file) ? readFileSync(file, 'utf8') : '';
        const hostTag = (node.ssh_port ?? 22) === 22 ? node.host! : `[${node.host}]:${node.ssh_port}`;
        const lines = known.split('\n'); const old = lines.filter(l => l.startsWith(`${hostTag} `));
        if (scanned.some(k => lines.includes(k.line))) return { state: 'ok', detail: 'empreinte déjà confirmée' };
        const hit = o.confirmFingerprint ? scanned.filter(k => k.fp === o.confirmFingerprint) : [];
        if (hit.length) {
          mkdirSync(this.d.data, { recursive: true });
          const kept = lines.filter(l => l && !l.startsWith(`${hostTag} `));          // une empreinte confirmée remplace l'ancienne
          writeFileSync(file, [...kept, ...hit.map(k => k.line)].join('\n') + '\n', { mode: 0o600 });
          return { state: 'ok', detail: `empreinte confirmée (${hit[0]!.type} ${hit[0]!.fp})${old.length ? ' — remplace l\'ancienne empreinte enregistrée' : ''}` };
        }
        const mismatch = o.confirmFingerprint ? 'L\'empreinte donnée ne correspond à aucune clé actuellement présentée par la machine. ' : '';
        return {
          state: 'manual', detail: `${mismatch}${old.length ? 'ATTENTION: une autre empreinte est déjà enregistrée pour cette machine (réinstallation ? ou interception). ' : ''}Vérifie l'empreinte sur la machine, puis confirme.`,
          data: { needs: 'fingerprint', changed: old.length > 0, fingerprints: scanned.map(k => ({ type: k.type, fp: k.fp })), check: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub   # à lancer sur ${node.host}` },
        };
      }
      case 'reach': {
        // déjà installée: la clé du hub suffit, aucun mot de passe
        const own = await this.own(node);
        if (own) {
          this.setFacts(id, { os: own.os, agent_exists: true, ...(!node.local && /^\/[A-Za-z0-9._/-]+$/.test(own.home ?? '') ? { agent_home: own.home } : {}) });
          return { state: 'ok', detail: `clé du hub acceptée par ${node.host ?? 'la machine'} · aucun mot de passe nécessaire`, data: { own: true, os: own.os } };
        }
        const r = await this.adminRun(node, `echo who=$(id -un); echo os=$(uname -s); if sudo -n true 2>/dev/null; then echo sudo=yes; else echo sudo=no; fi; if id "$AGENT" >/dev/null 2>&1; then echo agent=exists; else echo agent=missing; fi`);
        const cred = this.adminInfo(id); const who = `${cred?.user ?? node.admin_user ?? 'admin'}@${node.host ?? '?'}`;
        if (r.code !== 0) {
          const last = r.stderr.trim().split('\n').pop() ?? '';
          const how = cred ? (cred.method === 'password' ? 'avec le mot de passe donné' : 'avec la clé donnée') : 'avec ton ssh-agent';
          return { state: 'failed', detail: `Pas d'accès administrateur à ${who} depuis le hub (${how}). ${last}`.trim(), output: r.stderr,
            data: { needs: 'admin', instructions: `Donne un accès administrateur dans « Accès administrateur » (mot de passe ou clé privée : gardé en mémoire le temps de l'installation, jamais enregistré). Ou lance le hub là où ton ssh-agent a accès, et vérifie : ssh ${who} true` } };
        }
        const f = this.kv(r.stdout); this.setFacts(id, { os: f.os, admin_sudo: f.sudo === 'yes', agent_exists: f.agent === 'exists' });
        // un mot de passe sudo a été donné mais sudo refuse: il est faux (sans, la suite explique quoi faire à la main)
        if (f.sudo !== 'yes' && f.who !== 'root' && (cred?.sudo || cred?.method === 'password'))
          return { state: 'failed', detail: `${f.who}@${node.host ?? '?'} se connecte, mais sudo refuse le mot de passe donné.`, data: { ...f, needs: 'admin', instructions: `Vérifie le mot de passe sudo de ${f.who} dans « Accès administrateur » (ou connecte-toi en root).` } };
        const sudoHow = f.who === 'root' ? 'root' : f.sudo !== 'yes' ? 'indisponible (mot de passe sudo à donner dans « Accès administrateur »)' : cred?.sudo || cred?.method === 'password' ? 'avec ton mot de passe (en mémoire)' : 'sans mot de passe';
        return { state: 'ok', detail: `${f.who}@${node.host ?? 'local'} · ${f.os} · sudo ${sudoHow} · utilisateur ${agent} ${f.agent === 'exists' ? 'présent' : 'à créer'}`, data: f };
      }
      case 'user': {
        const owners = (o.owners ?? this.d.owners ?? []).filter(x => RE.owner.test(x));
        const own = await this.own(node);
        if (own) {
          // la liste des propriétaires protège la machine: la clé du hub ne la change pas
          const have = (own.owners ?? '').split(/\s+/).filter(Boolean); const more = (o.owners ?? []).filter(x => RE.owner.test(x) && !have.includes(x));
          if (more.length) return this.needAdmin(`Autoriser ${more.join(', ')} à être cloné sur cette machine demande un accès administrateur (autorisés aujourd'hui : ${have.join(', ') || 'aucun'}).`);
          return { state: 'ok', detail: `utilisateur ${own.who || agent} déjà en place${have.length ? `, propriétaires GitHub autorisés: ${have.join(', ')}` : ''}` };
        }
        const script = `
if ! id "$AGENT" >/dev/null 2>&1; then
  [ "$(uname -s)" = Linux ] || { echo "ERR: crée l'utilisateur $AGENT à la main (macOS: Réglages > Utilisateurs et groupes, compte standard)"; exit 3; }
  sudo -n useradd -m -s /bin/bash "$AGENT"
fi
if command -v loginctl >/dev/null 2>&1 && [ "$(id -un)" != "$AGENT" ]; then sudo -n loginctl enable-linger "$AGENT" 2>/dev/null || true; fi
as_agent 'mkdir -p ~/.ssh ~/hub/bin ~/hub/scripts ~/hub/mcp ~/hub/mcp-state ~/hub/runs ~/work && chmod 700 ~/.ssh ~/hub/mcp-state'
${owners.length ? `as_agent 'umask 077; printf "%s\\n" ${owners.join(' ')} > ~/hub/owners.allow'` : ':'}
as_agent '[ -f ~/hub/mcp.allow ] || printf "%s\\n" "# <nom> cmd <commande> | <nom> host <hôte>   (le serveur brains est toujours autorisé)" > ~/hub/mcp.allow'
echo home="$(as_agent 'echo $HOME')"
`;
        const r = await this.adminRun(node, script);
        if (r.code !== 0) return { state: 'failed', detail: `Création impossible: ${(r.stdout + r.stderr).trim().split('\n').pop() ?? ''}`, output: r.stdout + r.stderr, data: { instructions: `Avec un compte administrateur sur ${node.host ?? 'la machine'}:\n  sudo useradd -m -s /bin/bash ${agent}\n  sudo loginctl enable-linger ${agent}\npuis relance l'installation. (sudo sans mot de passe est requis pour que le hub le fasse seul.)` } };
        const home = this.kv(r.stdout).home; if (home) this.setFacts(id, { agent_home: home });
        return { state: 'ok', detail: `utilisateur ${agent} prêt${owners.length ? `, propriétaires GitHub autorisés: ${owners.join(', ')}` : ''}`, data: { home } };
      }
      case 'key': {
        if (node.local) return { state: 'skipped', detail: 'machine locale: pas de SSH' };
        if (await this.own(node)) return { state: 'ok', detail: 'clé du hub déjà en place, avec commande forcée' };
        const home = this.facts(id).agent_home as string | undefined; if (!home) return { state: 'failed', detail: 'dossier personnel de l\'utilisateur inconnu: relance l\'étape « utilisateur »' };
        const key = this.keyPath(id); mkdirSync(dirname(key), { recursive: true, mode: 0o700 });
        if (!existsSync(key)) {
          const g = await exec('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', `hub-${id}`, '-f', key]);
          if (g.code !== 0) return { state: 'failed', detail: `ssh-keygen: ${g.stderr.trim().slice(0, 200)}` };
        }
        chmodSync(key, 0o600);
        const pub = readFileSync(`${key}.pub`, 'utf8').trim();
        if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( [A-Za-z0-9._@-]+)?$/.test(pub)) return { state: 'failed', detail: 'clé publique illisible' };
        const line = `restrict,command="${home}/hub/bin/entry.sh" ${pub}`;
        const r = await this.adminRun(node, `read -r l; printf '%s\\n' "$l" | as_agent 'f=~/.ssh/authorized_keys; touch "$f"; chmod 600 "$f"; read -r l; grep -qxF -- "$l" "$f" || printf "%s\\n" "$l" >> "$f"'`, { stdin: line + '\n' });
        if (r.code !== 0) return { state: 'failed', detail: `authorized_keys: ${r.stderr.trim().split('\n').pop()}`, output: r.stderr };
        return { state: 'ok', detail: 'clé installée avec commande forcée (aucun shell, aucun forwarding)', data: { public_key: pub } };
      }
      case 'scripts': {
        if (await this.own(node)) return { state: 'ok', detail: `scripts installés avec la clé du hub, sans mot de passe (version ${await this.d.own!.update(id)})` };
        const { tgz } = await scriptsArchive();
        const r = await this.adminRun(node, `as_agent 'mkdir -p ~/hub && tar -xzf - -C ~/hub && chmod +x ~/hub/bin/*.sh ~/hub/scripts/*.sh ~/hub/mcp/*.mjs 2>/dev/null; cat ~/hub/VERSION'`, { stdin: tgz });
        // 255: ssh n'a pas pu se connecter (pas d'accès donné, ou refusé)
        if (r.code === 255) return this.needAdmin(`Pas d'accès administrateur à ${adminHint} : il en faut un une dernière fois. Ensuite, le hub mettra ses scripts à jour avec sa clé. ${r.stderr.trim().split('\n').pop() ?? ''}`.trim(), r.stderr);
        if (r.code !== 0) return { state: 'failed', detail: `copie des scripts: ${r.stderr.trim().split('\n').pop()}`, output: r.stderr };
        return { state: 'ok', detail: `scripts installés (version ${r.stdout.trim().split('\n').pop()})` };
      }
      case 'tools': {
        if (dockerOnly(node)) return this.dockerTools(node, o);
        const probe = `as_agent 'export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"; for t in git jq curl node claude; do if command -v $t >/dev/null 2>&1; then echo "$t=$($t --version 2>/dev/null | head -1)"; else echo "$t=absent"; fi; done'`;
        const own = await this.own(node); let r: ExecResult = own ? { code: 0, stdout: '', stderr: '' } : await this.adminRun(node, probe); let t = own ? pick(own, ['git', 'jq', 'curl', 'node', 'claude']) : this.kv(r.stdout);
        if (o.installPackages && ['git', 'jq', 'curl'].some(x => t[x] === 'absent')) {
          const inst = await this.adminRun(node, `command -v apt-get >/dev/null 2>&1 || { echo "ERR: apt-get absent (installe git jq curl avec le gestionnaire de ta machine)"; exit 4; }; sudo -n apt-get install -y git jq curl`, { timeoutMs: 300_000 });
          if (inst.code !== 0) return { state: 'manual', detail: `Installation des paquets impossible: ${(inst.stdout + inst.stderr).trim().split('\n').pop()}`, output: inst.stdout + inst.stderr, data: { instructions: 'Installe git, jq et curl sur la machine, puis relance.' } };
          r = await this.adminRun(node, probe); t = this.kv(r.stdout);
        }
        if (o.installClaude && t.claude === 'absent') {
          const inst = await this.adminRun(node, `as_agent 'export PATH="$HOME/.local/bin:$PATH"; curl -fsSL https://claude.ai/install.sh | bash'`, { timeoutMs: 300_000 });
          if (inst.code !== 0) return { state: 'manual', detail: `Installation de claude impossible depuis le hub: ${(inst.stdout + inst.stderr).trim().split('\n').pop()}`, output: inst.stdout + inst.stderr, data: { instructions: `Sur la machine, en tant que ${agent}:\n  curl -fsSL https://claude.ai/install.sh | bash` } };
          r = await this.adminRun(node, probe); t = this.kv(r.stdout);
        }
        this.setFacts(id, { tools: t });
        const missing = ['git', 'jq'].filter(x => t[x] === 'absent');
        if (missing.length) return { state: 'manual', detail: `Manquent sur la machine: ${missing.join(', ')}`, output: r.stdout, data: { needs: 'packages', tools: t, instructions: `Installe ${missing.join(' ')} sur la machine (ex. sudo apt-get install -y ${missing.join(' ')}), ou autorise l'installation automatique (Debian/Ubuntu).` } };
        if (t.claude === 'absent') return { state: 'manual', detail: 'claude n\'est pas installé sur la machine', output: r.stdout, data: { needs: 'claude', tools: t, instructions: `Sur la machine, en tant que ${agent}:\n  curl -fsSL https://claude.ai/install.sh | bash\nou autorise l'installation depuis le hub.` } };
        const warn = t.node === 'absent' ? ' · node absent: le serveur MCP « brains » restera bloqué sur cette machine' : '';
        // accès à la VM Docker demandé: maintenant, tant que l'accès admin de l'installation est là (client docker par sudo)
        let dock = '';
        if (o.installDocker) {
          if (!this.grantDocker) return { state: 'manual', detail: 'accès à la VM Docker indisponible ici : donne-le dans Infrastructure', data: { needs: 'docker', tools: t } };
          try { await this.grantDocker(id); dock = ' · accès à la VM Docker donné'; }
          catch (e) { return { state: 'manual', detail: `accès à la VM Docker : ${(e as Error).message.slice(0, 300)}`, data: { needs: 'docker', tools: t } }; }
        }
        return { state: 'ok', detail: `git ${t.git?.replace(/^git version /, '')} · jq ${t.jq} · claude ${t.claude}${warn}${dock}`, data: t };
      }
      case 'login': {
        if (dockerOnly(node)) return { state: 'skipped', detail: 'VM Docker : pas de session Claude ici' };
        const h = await this.d.health(id, true).catch(e => ({ claude_login: 'ko', error: (e as Error).message }));
        if (h.claude_login === 'ok') return { state: 'ok', detail: 'claude répond sur la machine (compte de la machine, jamais vu par le hub)' };
        return {
          state: 'manual', detail: 'Connecte claude sur la machine avec TON compte (le hub ne le fait pas et ne le voit pas).',
          data: { needs: 'login', instructions: node.local ? 'Lance `claude` dans le dossier de la machine et connecte-toi.' : `Depuis ton Mac:\n  ssh -t ${adminHint} sudo -iu ${agent} claude\n(connexion à ton compte, puis /exit). Le test ci-dessous relance claude -p « réponds ok » en SSH non interactif.`, error: h.error ?? null },
        };
      }
      case 'brains': {
        if (dockerOnly(node)) return { state: 'skipped', detail: 'VM Docker : sans objet' };
        if (node.local) return { state: 'ok', detail: `Brains partagés: ${node.local.brains_home}` };
        const own = await this.own(node); if (own && /^[0-9a-f]{4,40}$/.test(own.brains ?? '')) return { state: 'ok', detail: `Brains présents (commit ${own.brains})` };
        const check = await this.adminRun(node, `as_agent '[ -d ~/brains/.git ] && git -C ~/brains rev-parse --short HEAD || echo none'`);
        const head = check.stdout.trim().split('\n').pop();
        if (check.code === 0 && head && head !== 'none') return { state: 'ok', detail: `Brains présents (commit ${head})` };
        const repo = o.brainsRepo ?? this.d.brainsRepo;
        if (!repo) return { state: 'manual', detail: 'Indique l\'URL Git de tes Brains.', data: { needs: 'brains_repo' } };
        if (!RE.repoUrl.test(repo)) return { state: 'failed', detail: 'URL Git invalide (pas d\'identifiants dans l\'URL)' };
        const u = brainsUrls(repo);
        // known_hosts note « [hôte]:port » un serveur Git hors du port 22
        const fpHost = u.port && u.port !== '22' ? `[${u.host}]:${u.port}` : u.host;
        const script = `as_agent 'export GIT_TERMINAL_PROMPT=0
K=~/.ssh/id_ed25519_hub_brains
SSHC="ssh -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new"
[ -f "$K" ] && SSHC="$SSHC -i $K -o IdentitiesOnly=yes"
U=; E=
probe() { E=$(GIT_SSH_COMMAND="$SSHC" git ls-remote "$1" 2>&1 >/dev/null) && U=$1; }
${u.urls.map(x => `probe ${shq(x)}`).join(' || ')}${u.fallback ? ` || { printf "%s" "$E" | grep -qiE "timed out|refused|unreachable|no route to host" && probe ${shq(u.fallback)}; }` : ''} || true
if [ -n "$U" ]; then
  if [ -d ~/brains/.git ]; then
    git -C ~/brains remote set-url origin "$U" && C=$(GIT_SSH_COMMAND="$SSHC" git -C ~/brains fetch -q origin 2>&1)
  else
    rmdir ~/brains 2>/dev/null; C=$(GIT_SSH_COMMAND="$SSHC" git clone -q "$U" ~/brains 2>&1)
  fi; S=$?
  if [ "$S" = 0 ]; then
    [ -f "$K" ] && git -C ~/brains config core.sshCommand "$SSHC"
    echo cloned=yes; echo url="$U"
  else
    echo cloned=no; echo stage=clone; echo err="$(printf "%s" "$C" | tail -n 3 | tr "\\n" " " | cut -c1-300)"
  fi
else
  [ -f "$K" ] || ssh-keygen -q -t ed25519 -N "" -C "brains-$(hostname)" -f "$K"
  echo cloned=no; echo pub="$(cat "$K.pub")"
  echo err="$(printf "%s" "$E" | grep -v "^Warning: Permanently added" | tail -n 3 | tr "\\n" " " | cut -c1-300)"
fi
${u.host ? `echo gitfp="$(ssh-keygen -F "${fpHost}" 2>/dev/null | grep -v "^#" | ssh-keygen -lf - 2>/dev/null | awk "{print \\$4\\" \\"\\$2}" | tr "\\n" ";")"` : ':'}'`;
        const r = await this.adminRun(node, script, { timeoutMs: 180_000 });
        const f = this.kv(r.stdout);
        const gitfp = (f.gitfp ?? '').replace(/;$/, '');
        const fpNote = gitfp ? ` · empreinte du serveur Git acceptée à la première connexion: ${gitfp} (compare-la à celle publiée par ton hébergeur Git)` : '';
        const err = (f.err ?? '').trim(); const why = err ? `\nErreur de git sur la machine : ${err}` : '';
        if (f.cloned === 'yes') return { state: 'ok', detail: `Brains clonés avec les accès Git de la machine${f.url && f.url !== repo ? ` (par ${f.url})` : ''}${fpNote}`, data: { git_host_fingerprints: gitfp, ...(f.url ? { url: f.url } : {}) } };
        // le dépôt se lit, mais git clone échoue (~/brains déjà là et pas vide, disque plein…): pas une affaire de clé
        if (f.cloned === 'no' && f.stage === 'clone') return { state: 'failed', detail: `La machine lit bien le dépôt, mais le clonage dans ~/brains a échoué.${why}`, data: { git_error: err } };
        if (f.cloned === 'no' && f.pub) {
          // la vraie raison, d'après git: la clé n'est pas autorisée, le dépôt n'est pas vu, ou le réseau bloque
          const net = /Could not resolve hostname|timed out|Connection refused|Network is unreachable|No route to host/i.test(err);
          const via443 = net && !!u.fallback;
          // à lancer sur la machine: GitHub répond « Hi <dépôt>! You've successfully authenticated » si la deploy key est bien posée.
          // Chemin absolu de la clé: un « ~ » serait développé par le shell de l'administrateur, avant sudo.
          const home = this.facts(id).agent_home as string | undefined;
          const keyArg = home ? `${home}/.ssh/id_ed25519_hub_brains` : '.ssh/id_ed25519_hub_brains';
          const [tHost, tPort] = via443 ? ['ssh.github.com', '443'] : [u.host, u.port && u.port !== '22' ? u.port : ''];
          const test_cmd = tHost ? `sudo -${home ? '' : 'i'}u ${agent} ssh -T -i ${keyArg} -o IdentitiesOnly=yes${tPort ? ` -p ${tPort}` : ''} git@${tHost}` : undefined;
          const data = { needs: 'deploy_key', public_key: f.pub, repo, git_host_fingerprints: gitfp, ...(err ? { git_error: err } : {}), ...(test_cmd ? { test_cmd } : {}) };
          const viaSsh = u.ssh !== repo ? ` La machine passe par SSH (${u.ssh}) : en https://, sa clé ne sert pas.` : '';
          if (net) return { state: 'failed', detail: `La machine ne joint pas ${u.host || 'le serveur Git'} en SSH (port 22 bloqué, DNS ou pare-feu ?)${via443 ? ', ni par le port 443 (ssh.github.com)' : ''}. Ouvre la sortie SSH de la machine vers ${u.host || 'le serveur Git'}, puis relance.${why}`, data };
          if (/Host key verification failed/i.test(err)) return { state: 'failed', detail: `La machine refuse l'empreinte de ${u.host || 'du serveur Git'} : une autre clé est déjà notée pour lui dans ~/.ssh/known_hosts de l'utilisateur des agents (${agent}). Retire l'ancienne ligne (ssh-keygen -R ${u.host}) si tu sais pourquoi elle a changé, puis relance.${why}`, data };
          if (/Repository not found|does not appear to be a git repository|repository '[^']*' not found/i.test(err))
            return { state: 'manual', detail: `La clé est acceptée mais ce dépôt ne lui est pas ouvert : vérifie le nom exact du dépôt (${repo}) et que la « deploy key » est ajoutée sur CE dépôt (Settings → Deploy keys), puis relance.${viaSsh}${why}`, data };
          return { state: 'manual', detail: `La machine ne peut pas lire le dépôt : ajoute sa clé publique comme « deploy key » en lecture seule sur ${repo}, puis relance.${viaSsh}${why}${fpNote}`, data };
        }
        return { state: 'failed', detail: `clone impossible: ${(r.stdout + r.stderr).trim().split('\n').pop()}`, output: r.stdout + r.stderr };
      }
      case 'repos': {
        if (dockerOnly(node)) return { state: 'skipped', detail: 'VM Docker : sans objet' };
        const repos = [...new Set(o.repos ?? [])]; if (!repos.length) return { state: 'ok', detail: 'aucun dépôt demandé (tu peux en cloner plus tard depuis la machine)' };
        const done: string[] = [];
        for (const slug of repos) {
          const name = slug.split('/')[1]!;
          // un projet supprimé dans le hub, ajouté de nouveau ici: plus caché, sa copie gardée (readd, src/projectdel.ts)
          const r: { state?: string; error?: string; busy?: boolean } = await this.readd(name, () => this.d.clone(id, name, slug))
            .catch(e => ({ error: (e as Error).message, busy: (e as { status?: number }).status === 409 }));
          if (r.state === 'cloned' || r.state === 'exists') { done.push(`${slug} (${r.state === 'cloned' ? 'cloné' : 'déjà là'})`); continue; }
          // sa suppression est en cours dans le hub: ni un problème d'accès, ni un échec muet
          if (r.busy) return { state: 'manual', detail: `${slug} : ${r.error}`, data: { slug } };
          if (/non autorise/.test(r.error ?? '')) return { state: 'manual', detail: `Le propriétaire de ${slug} n'est pas autorisé sur cette machine: ajoute-le aux propriétaires GitHub autorisés puis relance.`, data: { needs: 'owners', slug } };
          return { state: 'manual', detail: `${slug}: la machine n'arrive pas à cloner (accès Git de la machine ? clé de déploiement ?). Ajoute sa clé à ce dépôt (lecture) puis relance.${r.error ? ' ' + r.error.slice(0, 160) : ''}`, data: { needs: 'repo_access', slug } };
        }
        return { state: 'ok', detail: `${done.join(' · ')}` };
      }
      case 'verify': {
        if (dockerOnly(node)) {
          const r = await this.d.dockerStatus(id).catch(e => ({ error: (e as Error).message }) as any);
          if (r.error || !r.docker || /absent/.test(r.docker)) return { state: 'failed', detail: `docker ne répond pas par la clé restreinte : ${r.error ?? `démon arrêté, ou ${this.agentOf(node)} n'est pas dans le groupe docker`}` };
          return { state: 'ok', detail: `Docker ${r.docker} · compose ${r.compose} · ${r.running} conteneur(s) en marche`, data: r };
        }
        const h = await this.d.health(id);
        const s = await this.d.sync(id).catch(e => ({ error: (e as Error).message }));
        if ((s as any).error) return { state: 'failed', detail: `synchronisation: ${(s as any).error}`, data: { health: h } };
        return { state: 'ok', detail: `santé ok · Brains ${h.brains_commit ?? '?'} · claude ${h.claude_version ?? '?'} · synchronisés`, data: { health: h, sync: s } };
      }
      case 'mcp': {
        if (dockerOnly(node)) return { state: 'skipped', detail: 'VM Docker : pas d\'agent, pas de MCP' };
        if (!this.d.mcpConfigured()) return { state: 'skipped', detail: 'aucune config MCP sur le hub (infra/mcp.yml)' };
        const st = await this.d.mcpPush(id); const bad = Object.entries(st.servers).filter(([, v]) => v !== 'ok');
        return { state: 'ok', detail: `${Object.keys(st.servers).length - bad.length} serveur(s) appliqué(s)${bad.length ? ` · ${bad.map(([k, v]) => `${k}: ${v}`).join(' · ')}` : ''}${st.env_missing.length ? ` · à renseigner dans ~/hub/mcp.env: ${st.env_missing.join(', ')}` : ''}`, data: st as unknown as Record<string, unknown> };
      }
      case 'enable': {
        this.d.setPaused(id, false); await this.d.health(id).catch(() => {});
        return { state: 'ok', detail: dockerOnly(node) ? 'VM Docker active : le hub lui envoie chaque minute les workflows en cours' : 'la machine peut recevoir des runs' };
      }
    }
    throw new Error(`étape inconnue: ${stepId}`);
  }
}
