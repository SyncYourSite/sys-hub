// La page du hub est un ensemble de modules (web/*.js) servis par le hub d'après une liste. Un module ajouté sans être
// dans cette liste répond 404: le module qui l'importe ne se charge pas, et toute la page reste vide.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { makeHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { PKG_ROOT } from '../src/install.ts';

const WEB = join(PKG_ROOT, 'web');

describe('page du hub: fichiers servis', () => {
  it('chaque module de web/ (et chaque module qu\'ils importent) est servi, avec le bon type', async () => {
    const t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 1 }] });
    const server = createServerFor(t.hub); await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const files = readdirSync(WEB).filter((f) => /\.(js|css|html)$/.test(f));
      // les modules importés par la page (statiques et dynamiques): tous doivent exister dans web/
      const imported = new Set<string>();
      for (const f of files.filter((x) => x.endsWith('.js'))) {
        for (const m of readFileSync(join(WEB, f), 'utf8').matchAll(/(?:from\s+|import\(\s*)['"]\.\/([a-z0-9_-]+\.js)['"]/g)) imported.add(m[1]!);
      }
      for (const m of imported) assert.ok(files.includes(m), `${m} est importé mais absent de web/`);
      for (const f of files) {
        const r = await fetch(`${base}/${f}`);
        assert.equal(r.status, 200, `${f} doit être servi par le hub (liste STATIC de src/server.ts)`);
        assert.match(r.headers.get('content-type') ?? '', f.endsWith('.js') ? /javascript/ : f.endsWith('.css') ? /css/ : /html/);
        await r.arrayBuffer();
      }
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); await t.close(); }
  });
});
