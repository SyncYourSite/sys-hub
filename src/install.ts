import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Installe les scripts de nœud (node/*.sh → bin, node/scripts/*.sh → scripts, node/mcp/*.mjs → mcp, node/browser → browser, node/sim → sim) dans <dest>. */
export function installNodeScripts(dest: string): void {
  const src = join(PKG_ROOT, 'node');
  mkdirSync(join(dest, 'bin'), { recursive: true }); mkdirSync(join(dest, 'scripts'), { recursive: true });
  for (const f of readdirSync(src)) if (f.endsWith('.sh')) { cpSync(join(src, f), join(dest, 'bin', f)); chmodSync(join(dest, 'bin', f), 0o755); }
  const md = join(src, 'mcp');
  if (existsSync(md)) {
    mkdirSync(join(dest, 'mcp'), { recursive: true });
    for (const f of readdirSync(md)) if (f.endsWith('.mjs')) { cpSync(join(md, f), join(dest, 'mcp', f)); chmodSync(join(dest, 'mcp', f), 0o755); }
  }
  // navigateur de test, faux services externes du mode debug (images construites sur la VM Docker)
  for (const d of ['browser', 'sim']) {
    const bd = join(src, d);
    if (existsSync(bd)) { mkdirSync(join(dest, d), { recursive: true }); for (const f of readdirSync(bd)) cpSync(join(bd, f), join(dest, d, f)); }
  }
  const sd = join(src, 'scripts');
  if (existsSync(sd)) for (const f of readdirSync(sd)) if (f.endsWith('.sh')) { cpSync(join(sd, f), join(dest, 'scripts', f)); chmodSync(join(dest, 'scripts', f), 0o755); }
}
