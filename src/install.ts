import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Les scripts d'une machine: node/*.sh → bin, node/scripts/*.sh → scripts, node/mcp/*.mjs → mcp, et node/browser, node/sim
 *  tels quels (navigateur de test, faux services externes du mode debug: images construites sur la VM Docker). */
function shipped(): { dir: string; file: string; src: string; exec: boolean }[] {
  const root = join(PKG_ROOT, 'node'); const out: { dir: string; file: string; src: string; exec: boolean }[] = [];
  const add = (from: string, dir: string, ext: string | null) => {
    if (!existsSync(from)) return;
    // un fichier caché (« ._x » qu'un Mac pose sur un disque externe, .DS_Store) ne part jamais
    for (const f of readdirSync(from).sort()) if (!f.startsWith('.') && (ext === null || f.endsWith(ext))) out.push({ dir, file: f, src: join(from, f), exec: ext !== null });
  };
  add(root, 'bin', '.sh'); add(join(root, 'scripts'), 'scripts', '.sh'); add(join(root, 'mcp'), 'mcp', '.mjs'); add(join(root, 'browser'), 'browser', null); add(join(root, 'sim'), 'sim', null);
  return out;
}

/** Version des scripts de machine de ce hub: elle change dès qu'un seul d'entre eux change. */
export function scriptsVersion(): string {
  const h = createHash('sha256');
  for (const x of shipped()) { h.update(`${x.dir}/${x.file}\0`); h.update(readFileSync(x.src)); h.update('\0'); }
  return h.digest('hex').slice(0, 12);
}

/** Installe les scripts de machine dans <dest> (bin, scripts, mcp, browser, sim), avec leur VERSION. */
export function installNodeScripts(dest: string): void {
  for (const d of ['bin', 'scripts']) mkdirSync(join(dest, d), { recursive: true });
  for (const x of shipped()) {
    mkdirSync(join(dest, x.dir), { recursive: true }); const to = join(dest, x.dir, x.file);
    cpSync(x.src, to); if (x.exec) chmodSync(to, 0o755);
  }
  writeFileSync(join(dest, 'VERSION'), scriptsVersion() + '\n');
}

/** Les mêmes, en archive tar.gz (installation d'une machine, mise à jour par la clé du hub), et leur version. */
export async function scriptsArchive(): Promise<{ version: string; tgz: Buffer }> {
  const tmp = mkdtempSync(join(tmpdir(), 'syshub-scripts-'));
  try {
    installNodeScripts(tmp);
    const dirs = readdirSync(tmp).filter(d => d !== 'VERSION').sort();
    const tgz = await new Promise<Buffer>((res, rej) => {
      // COPYFILE_DISABLE: le tar de macOS n'ajoute pas ses fichiers « ._x »
      const c = spawn('tar', ['-czf', '-', '-C', tmp, ...dirs, 'VERSION'], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
      const b: Buffer[] = []; c.stdout!.on('data', d => b.push(d)); c.on('error', rej); c.on('close', code => code === 0 ? res(Buffer.concat(b)) : rej(new Error('tar a échoué')));
    });
    return { version: readFileSync(join(tmp, 'VERSION'), 'utf8').trim(), tgz };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
