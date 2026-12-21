// Relecture: l'application que le testeur a lancée sur la VM Docker (front, API, base…) et laissée en marche sert telle
// quelle, sans rien reconstruire: son adresse est dans le guide (.hub/review.json « app »). Seulement si elle tourne sur une
// VM Docker du hub, si le code n'a pas changé depuis le test et si elle répond; sinon celle que le hub a lancée pendant le test
// (ou, à défaut, l'application de la branche est lancée).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, waitFor, type TestHub } from './helpers.ts';
import { appOrigin, sanitizeGuide } from '../src/preview.ts';

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }, { id: 'vm', caps: ['docker'], max_parallel: 2 }];
const grantDocker = (t: TestHub, node: string) => {
  const d = join(t.sb.root, 'nodes', node, 'hub', 'docker'); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=vm\n');
};
const teamYml = (t: TestHub, body: string) => { const d = join(t.sb.brains, 'projects', 'demo'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'team.yml'), body); t.hub.forgetConf('demo'); };
const gateOf = (t: TestHub, pr: string) => waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture');
/** build → test (le testeur laisse l'application en marche: « app » dans son guide) → audit (sans push) ou fix (push)
 *  → relecture → livraison */
const flow = (name: string, app: string, fix = false, auditTools = '[Read]') => {
  const guide = JSON.stringify({ summary: 'Factures', open: '/dashboard', app }).replace(/"/g, '\\"');
  return `
name: ${name}
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write index.html <h1>Factures</h1>\\nSTUB commit feat" }
  - { id: test, type: agent, role: qa, node_cap: qa, tools: [Write], prompt: "STUB write .hub/review.json ${guide}" }
${fix ? '  - { id: fix, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write fix.txt corrige\\nSTUB commit fix" }\n'
    : '  - { id: audit, type: agent, role: qa, node_cap: qa, tools: ' + auditTools + ', prompt: "STUB say Rien à signaler." }\n'}  - { id: review, type: gate }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e1, from: task, to: build, label: "Fais-le." }
  - { id: e2, from: build, to: test, label: "Teste." }
${fix ? '  - { id: e3, from: test, to: fix, label: "Corrige." }\n  - { id: e4, from: fix, to: review }\n'
    : '  - { id: e3, from: test, to: audit, label: "Audite." }\n  - { id: e4, from: audit, to: review }\n'}  - { id: e5, from: review, to: ship, when: ok }
`;
};

describe('relecture: l\'application du test réutilisée', () => {
  it('guide: « app » garde seulement http(s)://hôte:port', () => {
    assert.equal(appOrigin('http://10.0.0.5:32768/dashboard?x=1'), 'http://10.0.0.5:32768');
    assert.equal(appOrigin('https://vm.local'), 'https://vm.local');
    for (const bad of ['ftp://vm:21', 'http://u:p@vm:80', 'javascript:alert(1)', 'pas une adresse', 42, 'http://' + 'a'.repeat(400)]) assert.equal(appOrigin(bad), undefined, String(bad));
    assert.equal(sanitizeGuide({ app_url: 'http://vm:3000/' })!.app, 'http://vm:3000');
  });

  let t: TestHub; let app: Server; let url = ''; let hits = 0;
  before(async () => {
    t = makeHub({ nodes: NODES });
    grantDocker(t, 'qa1'); teamYml(t, 'hosts: [{ node: vm, mode: test-host }]\n');
    // « l'application du testeur »: un serveur local (la VM du bac à sable a l'adresse 127.0.0.1)
    app = createServer((_q, s) => { hits++; s.writeHead(200, { 'content-type': 'text/html' }); s.end('<h1>Factures</h1>'); });
    await new Promise<void>(r => app.listen(0, '127.0.0.1', r)); url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  });
  after(async () => { app.closeAllConnections(); await new Promise(r => app.close(r)); await t.close(); });

  it('elle répond et le code n\'a pas changé: son lien tout de suite, celle préparée par le hub pendant le test est arrêtée; décidée, plus de lien', async () => {
    const pr = await t.hub.engine.start(flow('reutilise', url), 'Factures');
    const g = await gateOf(t, pr);
    const i = await waitFor(() => { const x = t.hub.previews.info(g.id); return x?.state === 'ready' && x; }, 20_000, 'application du test prête');
    assert.equal(i.url, url); assert.equal(i.open, '/dashboard'); assert.deepEqual(i.reused, { from: 'test' }); assert.equal(i.host, 'vm');
    assert.match(i.how ?? '', /conteneurs du test réutilisés/);
    assert.ok(hits > 0, 'le hub a vérifié qu\'elle répond');
    assert.equal(t.hub.db.get<{ p: string | null }>('SELECT preview_run p FROM gates WHERE id=?', g.id)!.p, null, 'aucun run « preview » pour la relecture');
    // le hub avait lancé l'application de la branche dès le test: celle du testeur sert, la sienne est arrêtée (plus utilisée)
    const prepared = t.hub.runs.list(100).filter(r => r.pipeline_run_id === pr && r.purpose === 'preview');
    assert.equal(prepared.length, 1, 'une seule, lancée pendant le test');
    await waitFor(() => !['pending', 'starting', 'running'].includes(t.hub.runs.get(prepared[0]!.id)!.state) || null, 20_000, 'application préparée arrêtée');
    assert.equal(t.hub.db.get<{ a: string | null }>('SELECT app_run a FROM pipeline_runs WHERE id=?', pr)!.a, null);
    await t.hub.engine.decideGate(g.id, 'ok');
    assert.equal(t.hub.previews.info(g.id)!.state, 'stopped');
  });

  it('une étape a changé le code depuis le test: l\'application de la branche est lancée comme avant', async () => {
    const pr = await t.hub.engine.start(flow('change', url, true), 'Factures corrigées');
    const g = await gateOf(t, pr);
    const run = await waitFor(() => t.hub.db.get<{ p: string | null }>('SELECT preview_run p FROM gates WHERE id=?', g.id)!.p, 20_000, 'application de la branche lancée');
    assert.match(run, /^r_/);
    assert.equal(t.hub.previews.info(g.id)!.reused, undefined, 'pas l\'application du test');
    await t.hub.engine.cancel(pr).catch(() => {});
  });

  it('un agent sans push mais qui peut pousser lui-même (git push) après le test: l\'application de la branche est lancée', async () => {
    const pr = await t.hub.engine.start(flow('pousse', url, false, '[Read, "Bash(git push*)"]'), 'Factures poussées');
    const g = await gateOf(t, pr);
    const run = await waitFor(() => t.hub.db.get<{ p: string | null }>('SELECT preview_run p FROM gates WHERE id=?', g.id)!.p, 20_000, 'application de la branche lancée');
    assert.match(run, /^r_/);
    assert.equal(t.hub.previews.info(g.id)!.reused, undefined, 'pas l\'application du test');
    await t.hub.engine.cancel(pr).catch(() => {});
  });

  it('elle ne répond plus, ou n\'est pas sur une VM Docker du hub: l\'application de la branche est lancée', async () => {
    for (const [name, a] of [['eteinte', 'http://127.0.0.1:9'], ['ailleurs', 'http://192.0.2.10:3000']] as const) {
      const pr = await t.hub.engine.start(flow(name, a), `Factures ${name}`);
      const g = await gateOf(t, pr);
      await waitFor(() => t.hub.db.get<{ p: string | null }>('SELECT preview_run p FROM gates WHERE id=?', g.id)!.p, 20_000, `${name}: application de la branche lancée`);
      await t.hub.engine.cancel(pr).catch(() => {});
    }
  });
});
