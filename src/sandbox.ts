import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { PKG_ROOT, installNodeScripts } from './install.ts';
import type { HubConfig } from './hub.ts';

/** Met un dossier de l'exemple (examples/…) sur une branche d'un dépôt du bac à sable (démo, tests du mode debug). */
export function pushExample(sb: Sandbox, repo: string, branch: string, example: string) {
  const d = mkdtempSync(join(sb.root, 'ex-')); git(sb.root, 'clone', sb.origin(repo), d); git(d, 'checkout', '-B', branch);
  cpSync(join(PKG_ROOT, 'examples', example), d, { recursive: true }); git(d, 'add', '-A'); git(d, 'commit', '-m', `Exemple ${example}`); git(d, 'push', 'origin', branch);
}
/** Démo et tests: le vrai Chrome de cet ordinateur sert de navigateur partagé au mode debug (sans fenêtre). null: aucun trouvé. */
export function useChrome(sb: Sandbox): string | null {
  const c = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p): p is string => !!p && existsSync(p)) ?? null;
  const f = join(sb.stubState, 'docker.json'); const st = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { containers: [], networks: [], volumes: [] };
  if (c) writeFileSync(f, JSON.stringify({ ...st, chrome: c })); return c;
}
/** Ferme les navigateurs du mode debug lancés par le faux docker (détachés: ils survivraient à la démo ou au test). */
export function stopChrome(sb: Sandbox) {
  try {
    for (const c of JSON.parse(readFileSync(join(sb.stubState, 'docker.json'), 'utf8')).containers ?? []) {
      const p = Number(c._pid); if (!c._cdp || !(p > 1)) continue;
      if (execFileSync('ps', ['-o', 'command=', '-p', String(p)], { encoding: 'utf8' }).includes('viewer.mjs')) process.kill(-p, 'SIGTERM');
    }
  } catch { /* déjà fermés, ou aucun */ }
}
/** Environnement jetable: dépôts Git (origine + clones par nœud), nœuds locaux, Brains d'exemple, faux `claude`. */
export interface SandboxOpts {
  root?: string;
  nodes?: { id: string; caps: string[]; max_parallel?: number }[];
  repos?: string[];
  pollMs?: number;
  /** variables en plus pour les nœuds (ex. STUB_ECHO=0 dans la démo) */
  env?: Record<string, string>;
  /** le faux gh des nœuds déjà connecté à GitHub (pull requests de la livraison, démo) */
  github?: boolean;
}
export interface Sandbox {
  root: string; brains: string; data: string; stubState: string; stubLog: string; cfg: HubConfig;
  origin: (repo: string) => string; work: (nodeId: string, repo: string) => string;
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'hub-test', GIT_AUTHOR_EMAIL: 'hub@example.test', GIT_COMMITTER_NAME: 'hub-test', GIT_COMMITTER_EMAIL: 'hub@example.test',
  GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: 'pipe' }).toString();

export function buildSandbox(o: SandboxOpts = {}): Sandbox {
  const root = o.root ?? mkdtempSync(join(tmpdir(), 'syshub-'));
  const nodes = o.nodes ?? [{ id: 'dev', caps: ['build', 'qa', 'architect'], max_parallel: 2 }];
  const repos = o.repos ?? ['demo'];
  const brains = join(root, 'brains'); const data = join(root, 'data');
  const stubState = join(root, 'stub-state'); const stubLog = join(root, 'stub.log');
  mkdirSync(stubState, { recursive: true }); mkdirSync(data, { recursive: true });
  if (o.github) { mkdirSync(join(stubState, 'gh'), { recursive: true }); writeFileSync(join(stubState, 'gh', 'hosts'), 'token'); }
  cpSync(join(PKG_ROOT, 'examples', 'brains'), brains, { recursive: true });
  chmodSync(join(PKG_ROOT, 'test', 'stub', 'claude'), 0o755); chmodSync(join(PKG_ROOT, 'test', 'stub', 'gh'), 0o755);

  const origin = (repo: string) => join(root, 'origin', `${repo}.git`);
  const work = (nodeId: string, repo: string) => join(root, 'nodes', nodeId, 'work', repo);
  for (const repo of repos) {
    mkdirSync(join(root, 'origin'), { recursive: true });
    git(root, 'init', '--bare', '-b', 'main', origin(repo));
    const seed = join(root, 'seed', repo);
    git(root, 'clone', origin(repo), seed);
    writeFileSync(join(seed, 'README.md'), `# ${repo}\n`);
    git(seed, 'checkout', '-B', 'main'); git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'init'); git(seed, 'push', '-u', 'origin', 'main');
  }
  const nodeConfs = nodes.map(n => {
    const hub_home = join(root, 'nodes', n.id, 'hub'); const work_home = join(root, 'nodes', n.id, 'work');
    installNodeScripts(hub_home); mkdirSync(work_home, { recursive: true });
    for (const repo of repos) git(root, 'clone', origin(repo), work(n.id, repo));
    return {
      id: n.id, caps: n.caps, max_parallel: n.max_parallel ?? 2,
      local: {
        hub_home, work_home, brains_home: brains, path_prepend: join(PKG_ROOT, 'test', 'stub'),
        // CLAUDE_CONFIG_DIR: sessions de claude (faux claude, reprise des sessions par run.sh) dans le bac à sable, jamais
        // dans le vrai ~/.claude de la machine qui fait tourner les tests ou la démo
        env: { ...GIT_ENV, ...(o.env ?? {}), HUB_LOGIN_NOPTY: '1', STUB_STATE: stubState, STUB_LOG: stubLog, CLAUDE_HOME_DIR: join(root, 'nodes', n.id, 'claude-home'), CLAUDE_CONFIG_DIR: join(root, 'nodes', n.id, 'claude-config'), HUB_VSCODE_DATA: join(root, 'nodes', n.id, 'vscode-data'), GIT_CLONE_PREFIX: `${join(root, 'origin')}/` },
      },
    };
  });
  mkdirSync(join(brains, 'infra'), { recursive: true });
  writeFileSync(join(brains, 'infra', 'nodes.yml'), stringify({ nodes: nodeConfs }));
  const cfg: HubConfig = { brains, data, port: 0, host: '127.0.0.1', transport: 'local', pollMs: o.pollMs ?? 50, healthMs: 0, scripts: ['scan', 'preview'] };
  if (!existsSync(join(brains, 'global', 'claude', 'roles', 'build.md'))) throw new Error('Brains d\'exemple incomplet (roles)');
  return { root, brains, data, stubState, stubLog, cfg, origin, work };
}
