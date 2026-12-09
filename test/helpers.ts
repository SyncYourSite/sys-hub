import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { buildSandbox, type Sandbox, type SandboxOpts } from '../src/sandbox.ts';
import { createHub, type Hub } from '../src/hub.ts';
import type { RunRow, RunState } from '../src/types.ts';

export interface TestHub { sb: Sandbox; hub: Hub; close: () => Promise<void> }

export function makeHub(o: SandboxOpts & { start?: boolean; token?: string } = {}): TestHub {
  const sb = buildSandbox(o);
  const hub = createHub({ ...sb.cfg, token: o.token });
  hub.reload();
  if (o.start !== false) hub.start();
  return { sb, hub, close: async () => { await hub.stop(); rmSync(sb.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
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

export function agentTask(prompt: string, o: Partial<{ branch: string; role: string; repo: string; tools: string[] }> = {}) {
  return { kind: 'agent' as const, repo: o.repo ?? 'demo', branch: o.branch ?? `t/${Math.random().toString(36).slice(2, 8)}`, role: o.role ?? 'build', prompt, allowedTools: o.tools ?? [] };
}

export const gitOut = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).toString().trim();
export const branchExists = (originDir: string, b: string) => { try { gitOut(originDir, 'rev-parse', '--verify', `refs/heads/${b}`); return true; } catch { return false; } };
export const stubCalls = (sb: Sandbox): { cwd: string; args: string[]; mcpenv?: string | null }[] => existsSync(sb.stubLog) ? readFileSync(sb.stubLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
export const events = (h: Hub, runId: string) => h.runs.feed(runId).flatMap(f => f.items);
