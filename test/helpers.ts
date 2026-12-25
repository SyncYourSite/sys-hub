import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { buildSandbox, stopChrome, type Sandbox, type SandboxOpts } from '../src/sandbox.ts';
import { createHub, type Hub } from '../src/hub.ts';
import type { RunRow, RunState } from '../src/types.ts';

export interface TestHub { sb: Sandbox; hub: Hub; close: () => Promise<void> }

export function makeHub(o: SandboxOpts & { start?: boolean; token?: string } = {}): TestHub {
  const sb = buildSandbox(o);
  const hub = createHub({ ...sb.cfg, token: o.token });
  hub.reload();
  if (o.start !== false) hub.start();
  return { sb, hub, close: async () => { await hub.stop(); await stopLeftovers(sb); rmSync(sb.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}

/** Ce qui tourne encore dans ce bac à sable une fois le hub arrêté: les runs détachés (l'application d'une relecture survit
 *  au hub, comme sur une vraie machine) et les conteneurs du faux docker. Arrêtés, et attendus, avant de supprimer le
 *  dossier: sinon ils y écrivent encore pendant la suppression (ENOTEMPTY, vu sur la CI). Jamais le groupe de ce test. */
export async function stopLeftovers(sb: Sandbox): Promise<void> {
  const out = (cmd: string, args: string[]) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  const own = Number(out('ps', ['-o', 'pgid=', '-p', String(process.pid)]).trim());
  const pids = new Set<number>(); const groups = new Set<number>();
  // scripts lancés dans ce bac à sable: leur ligne de commande porte son chemin; leur groupe (set -m de run.sh) avec eux
  for (const l of out('pgrep', ['-f', sb.root]).split('\n')) {
    const p = Number(l.trim()); if (!(p > 1) || p === process.pid) continue;
    pids.add(p); const g = Number(out('ps', ['-o', 'pgid=', '-p', String(p)]).trim()); if (g > 1 && g !== own) groups.add(g);
  }
  // conteneurs du faux docker de ce bac à sable (processus « __keep », chacun dans son groupe)
  try {
    for (const c of JSON.parse(readFileSync(join(sb.stubState, 'docker.json'), 'utf8')).containers ?? []) {
      const p = Number(c._pid); if (p > 1 && out('ps', ['-o', 'command=', '-p', String(p)]).includes('__keep')) { pids.add(p); groups.add(p); }
    }
  } catch { /* pas de faux docker dans ce test */ }
  stopChrome(sb);
  if (!pids.size) return;
  for (const g of groups) { try { process.kill(-g, 'SIGTERM'); } catch { /* déjà fini */ } }
  for (const p of pids) { try { process.kill(p, 'SIGTERM'); } catch { /* déjà fini */ } }
  const alive = (p: number) => { try { process.kill(p, 0); return true; } catch { return false; } };
  for (const t0 = Date.now(); [...pids].some(alive) && Date.now() - t0 < 5000;) await sleep(50);
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 20_000, what = 'condition'): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn(); if (v) return v as T;
    if (Date.now() - t0 > ms) throw new Error(`délai dépassé: ${what}`);
    await sleep(25);
  }
}

export const SETTLED: RunState[] = ['done', 'failed', 'lost', 'cancelled', 'waiting_human'];
export const settle = (h: Hub, id: string, ms = 20_000): Promise<RunRow> => h.runs.waitState(id, s => SETTLED.includes(s), ms);

/** Une tâche d'agent lancée directement. Session neuve par défaut (reuse: false): ces tests regardent la consigne et les
 *  arguments exacts de claude, qu'une reprise de la session précédente change (préambule, --resume … --fork-session).
 *  reuse: true, comme une session lancée à la main: elle prend part à la reprise des sessions du projet (le hub décide). */
export function agentTask(prompt: string, o: Partial<{ branch: string; role: string; repo: string; tools: string[]; reuse: boolean }> = {}) {
  return { kind: 'agent' as const, repo: o.repo ?? 'demo', branch: o.branch ?? `t/${Math.random().toString(36).slice(2, 8)}`, role: o.role ?? 'build', prompt, allowedTools: o.tools ?? [], reuse: !!o.reuse };
}

export const gitOut = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).toString().trim();
export const branchExists = (originDir: string, b: string) => { try { gitOut(originDir, 'rev-parse', '--verify', `refs/heads/${b}`); return true; } catch { return false; } };
export const stubCalls = (sb: Sandbox): { cwd: string; args: string[]; mcpenv?: string | null }[] => existsSync(sb.stubLog) ? readFileSync(sb.stubLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
export const events = (h: Hub, runId: string) => h.runs.feed(runId).flatMap(f => f.items);

/** Ouvre un onglet de la barre latérale. Ceux du groupe « Administration » (réglages, serveurs, connexions…) sont
 *  repliés par défaut pour laisser la place à l'équipe: on déplie le groupe d'abord. */
export async function openTab(page: { waitForSelector(s: string): Promise<unknown>; locator(s: string): { isVisible(): Promise<boolean> }; click(s: string): Promise<void> }, id: string) {
  const sel = `#tabs button[data-tab=${id}]`;
  await page.waitForSelector('#tabs .nav-i');
  if (!(await page.locator(sel).isVisible())) await page.click('#tabs .nav-fold[aria-expanded=false]');
  await page.click(sel);
}
