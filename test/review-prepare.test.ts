// L'application d'une relecture se construit pendant le test, plus à l'ouverture de la relecture: quand la relecture
// s'ouvre, elle tourne déjà (ou elle finit de se construire), et le testeur peut s'en servir au lieu d'en lancer une 2e.
// Si une correction change le code entre-temps, celle d'avant est arrêtée et une nouvelle part avec le test suivant.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, waitFor, type TestHub } from './helpers.ts';
import { appBrief } from '../src/pipeline.ts';

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 1 }, { id: 'vm', caps: ['docker'], max_parallel: 1 }];
const flow = (test: string) => `
name: t-review-prepare
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write index.html <h1>Factures</h1>\\nSTUB commit feat" }
  - { id: test, type: agent, role: qa, node_cap: qa, verdict: .hub/verdict.json, prompt: "${test}" }
  - { id: fix, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write index.html <h1>Factures corrigées</h1>\\nSTUB commit fix" }
  - { id: review, type: gate }
  - { id: ship, type: command, command: ship }
edges:
  - { from: task, to: build, label: "Fais-le." }
  - { from: build, to: test }
  - { from: test, to: review, when: pass }
  - { from: test, to: fix, when: fail, max: 2 }
  - { from: fix, to: test }
  - { from: review, to: ship, when: ok }
`;
const grantDocker = (t: TestHub, node: string) => {
  const d = join(t.sb.root, 'nodes', node, 'hub', 'docker'); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=vm\n');
};
const setup = (t: TestHub) => {
  grantDocker(t, 'qa1');
  const d = join(t.sb.brains, 'projects', 'demo'); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\napps: [{ name: site, server: vm }]\n'); t.hub.forgetConf('demo');
};
type Row = { id: string; step_id: string; state: string; created_at: number };
const previews = (t: TestHub, pr: string) => t.hub.db.all<Row>(`SELECT id, step_id, state, created_at FROM runs WHERE pipeline_run_id=? AND purpose='preview' ORDER BY created_at`, pr);
const appRun = (t: TestHub, pr: string) => t.hub.db.get<{ app_run: string | null }>('SELECT app_run FROM pipeline_runs WHERE id=?', pr)!.app_run;

describe('relecture: application lancée dès le test', () => {
  it('lancée quand le test démarre, reprise telle quelle par la relecture (aucune 2e construction), prête', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      setup(t);
      const pr = await t.hub.engine.start(flow('STUB sleep 4\\nSTUB verdict v1 pass'), 'Page des factures');
      // le test tourne: l'application de la relecture se construit déjà
      const test = await waitFor(() => t.hub.db.get<Row>(`SELECT id, step_id, state, created_at FROM runs WHERE pipeline_run_id=? AND step_id='test' AND state='running'`, pr), 40_000, 'test en cours');
      const pv = await waitFor(() => previews(t, pr)[0], 10_000, 'application lancée pendant le test');
      assert.equal(pv.step_id, 'review', 'pour la relecture qui suit');
      assert.equal(appRun(t, pr), pv.id);
      // sans cela, la VM Docker supprimait ses conteneurs après quelques minutes (« plus aucun agent actif »): la relecture
      // devait tout reconstruire
      assert.ok(t.hub.docker.activeOwners().includes(pv.id), 'protégée du nettoyage de la VM dès le test, avant sa relecture');
      assert.ok(pv.created_at >= test.created_at - 1000, 'lancée avec le test, pas avant');
      // la relecture s'ouvre: elle reprend cette application, sans en lancer une autre
      const g = await waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'relecture ouverte');
      assert.equal(g.preview_run, pv.id, 'la relecture reprend l\'application lancée pendant le test');
      assert.equal(appRun(t, pr), null, 'plus en attente: elle appartient à la relecture');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 60_000, 'application prête');
      assert.equal(info.runId, pv.id);
      assert.equal(previews(t, pr).length, 1, 'une seule construction');
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => t.hub.runs.get(pv.id)!.state !== 'running' || null, 30_000, 'arrêtée après la décision');
      assert.ok(!t.hub.docker.activeOwners().includes(pv.id), 'relecture décidée: la VM peut la supprimer');
    } finally { await t.close(); }
  });

  it('test échoué → correction (le code change): l\'application d\'avant est arrêtée, une nouvelle part avec le test suivant', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      setup(t);
      const pr = await t.hub.engine.start(flow('STUB sleep 3\\nSTUB verdict v2 fail,pass'), 'Page des factures');
      const first = await waitFor(() => previews(t, pr)[0], 40_000, '1re application (1er test)');
      // la correction démarre: la 1re application n'est plus la bonne
      await waitFor(() => t.hub.db.get(`SELECT 1 FROM runs WHERE pipeline_run_id=? AND step_id='fix'`, pr), 40_000, 'correction lancée');
      await waitFor(() => !['pending', 'starting', 'running'].includes(t.hub.runs.get(first.id)!.state) || null, 30_000, '1re application arrêtée');
      assert.ok(!t.hub.docker.activeOwners().includes(first.id), 'remplacée: la VM peut la supprimer');
      // 2e test: une nouvelle application, que la relecture reprend
      const second = await waitFor(() => previews(t, pr)[1], 40_000, '2e application (2e test)');
      assert.notEqual(second.id, first.id);
      const g = await waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'relecture ouverte');
      assert.equal(g.preview_run, second.id, 'la relecture reprend l\'application du dernier test');
      assert.equal(previews(t, pr).length, 2, 'aucune 3e construction');
      await t.hub.engine.decideGate(g.id, 'ok', '');
    } finally { await t.close(); }
  });

  it('le testeur au navigateur sait où est l\'application (même pile que la relecture) et qu\'il ne doit pas en lancer une autre', () => {
    const b = appBrief('r_abcdef123456');
    assert.match(b, /docker compose -p hub-r_abcdef123456 ps/);
    assert.match(b, /hub-r_abcdef123456_default/);
    assert.match(b, /pas de `docker compose up`/);
  });
});
