import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { assertCommand } from '../src/transport.ts';
import { buildSandbox, type Sandbox } from '../src/sandbox.ts';
import { loadNodes } from '../src/brains.ts';
import { createServerFor } from '../src/server.ts';
import { makeHub, settle, waitFor, agentTask, type TestHub } from './helpers.ts';

describe('Journal unifié: machines + sessions Claude Code', () => {
  it('la liste blanche accepte logs/stderr/mcp-* et refuse le reste', () => {
    for (const ok of ['logs', 'logs 50', 'logs 999', 'stderr r_abcdef123456 0', 'mcp-apply', 'mcp-status']) assert.doesNotThrow(() => assertCommand(ok), ok);
    for (const ko of ['logs abc', 'logs 1000', 'logs 5; id', 'logs -1', 'stderr r_abcdef123456', 'stderr ../x 0', 'mcp-apply x', 'mcp-status; id', 'mcp']) assert.throws(() => assertCommand(ko), /refusée/, ko);
  });

  describe('côté nœud (entry.sh)', () => {
    let sb: Sandbox; let env: NodeJS.ProcessEnv; let hubHome: string;
    before(() => {
      sb = buildSandbox(); const n = loadNodes(sb.brains)[0]!; hubHome = n.local!.hub_home;
      env = { ...process.env, ...n.local!.env, HUB_HOME: hubHome, WORK_HOME: n.local!.work_home, BRAINS_HOME: n.local!.brains_home, PATH: `${n.local!.path_prepend}:${process.env.PATH}` };
    });
    after(() => { rmSync(sb.root, { recursive: true, force: true }); });
    const ssh = (cmd: string, stdin = '') => {
      const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, input: stdin, encoding: 'utf8' });
      return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
    };

    it('audit.log note les commandes, pas le suivi de routine; `logs N` rend les N dernières lignes', () => {
      ssh('status r_inconnu0001'); ssh('health');
      assert.ok(!existsSync(join(hubHome, 'audit.log')) || !/status|health/.test(readFileSync(join(hubHome, 'audit.log'), 'utf8')), 'status/health ne sont pas journalisés');
      ssh('sync'); ssh('cleanup r_inconnu0001'); ssh('clone zz not/a/slug');
      const all = ssh('logs').out.split('\n');
      assert.ok(all.some(l => /Z sync$/.test(l)) && all.some(l => /cleanup r_inconnu0001$/.test(l)), all.join('\n'));
      assert.ok(all.every(l => /^\d{4}-\d\d-\d\dT[\d:]+Z /.test(l)), 'horodatage ISO au début de chaque ligne');
      assert.equal(ssh('logs 2').out.split('\n').length, 2);
    });
    it('`logs` refuse un argument non numérique ou trop long (code 64) et ne laisse pas injecter de ligne', () => {
      for (const c of ['logs abc', 'logs 1000', 'logs 5 6 7;id']) assert.equal(ssh(c).code, c === 'logs 5 6 7;id' ? 0 : 64, c);
      ssh('sync\ninjecte 2099-01-01T00:00:00Z fausse-ligne');
      const lines = readFileSync(join(hubHome, 'audit.log'), 'utf8').trim().split('\n');
      assert.ok(lines.every(l => /^\d{4}-\d\d-\d\dT[\d:]+Z /.test(l)), 'chaque ligne commence par un horodatage réel');
    });
    it('les commandes refusées sont quand même tracées (preuve de tentative) et `stderr` ignore un run inconnu', () => {
      assert.equal(ssh('rm -rf /').code, 64);
      assert.match(ssh('logs 5').out, /rm -rf \//);
      assert.equal(ssh('stderr r_inconnu0001 0').code, 0);
    });
  });

  describe('côté hub', () => {
    let t: TestHub; let base: string; let close: () => Promise<void>;
    before(async () => {
      t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }] });
      const server = createServerFor(t.hub);
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); };
    });
    after(async () => { await close(); });

    it('un run produit: journal des échanges SSH, états du run, stderr de la session, et le flux de session dans l\'activité', async () => {
      const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('go\nSTUB say Je travaille\nSTUB stderr MCP server brains failed: ENOENT\nSTUB write a.txt x\nSTUB commit un') });
      await settle(t.hub, id);
      await waitFor(() => t.hub.logs.query({ run: id }).some(l => l.kind === 'stderr'), 10_000, 'stderr capturé');
      const logs = t.hub.logs.query({ run: id });
      assert.ok(logs.some(l => l.source === 'machine' && l.kind === 'ssh' && l.text.startsWith(`start ${id}`)), 'échange SSH de démarrage');
      assert.ok(logs.some(l => l.source === 'hub' && l.kind === 'run' && /→ done/.test(l.text)), 'fin du run');
      const err = logs.find(l => l.kind === 'stderr')!;
      assert.equal(err.level, 'warn'); assert.equal(err.node_id, 'dev'); assert.match(err.text, /MCP server brains failed/);
      assert.ok(!logs.some(l => /^(status|tail|stderr) /.test(l.text)), 'le suivi de routine ne pollue pas le journal');

      const act = t.hub.logs.activity({ run: id });
      assert.ok(act.some(i => i.source === 'session' && i.kind === 'text' && /Je travaille/.test(i.text)), 'texte de la session');
      assert.ok(act.some(i => i.source === 'session' && i.kind === 'tool' || i.source === 'machine'), 'mélange machine + session');
      assert.ok(act.every((i, k) => k === 0 || act[k - 1]!.ts <= i.ts), 'ordre chronologique');
      assert.ok(act.every(i => i.run === id));
    });

    it('le journal masque les secrets avant stockage', async () => {
      const e = t.hub.logs.add({ source: 'hub', kind: 'test', text: 'clé sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV et ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' });
      assert.doesNotMatch(e.text, /sk-ant-api03|ghp_ABC/); assert.match(e.text, /MASQUEE|MASQUE/);
      assert.doesNotMatch(JSON.stringify(t.hub.db.all('SELECT text FROM logs')), /sk-ant-api03/);
    });

    it('une commande refusée par la liste blanche du hub n\'atteint jamais la machine et lève une erreur journalisée', async () => {
      const n = t.hub.nodes().find(x => x.id === 'qa1')!;
      const before = t.hub.logs.query({ node: 'qa1' }).length;
      await assert.rejects(() => t.hub.transport.exec(n, 'rm -rf /'), /refusée/);
      const l = t.hub.logs.query({ node: 'qa1' });
      assert.ok(l.length > before && l.some(x => x.level === 'error' && /rm -rf/.test(x.text)), JSON.stringify(l.slice(-2)));
    });

    it('GET /api/logs et /api/activity filtrent par machine, source, niveau et texte', async () => {
      const get = async (p: string) => (await fetch(base + p)).json() as Promise<any[]>;
      const all = await get('/api/logs?limit=500');
      assert.ok(all.length > 3);
      assert.ok((await get('/api/logs?node=dev')).every(l => l.node_id === 'dev'));
      assert.ok((await get('/api/logs?source=hub')).every(l => l.source === 'hub'));
      assert.ok((await get('/api/logs?level=warn')).every(l => l.level === 'warn'));
      assert.ok((await get('/api/logs?q=MCP%20server')).every(l => /MCP server/i.test(l.text)));
      assert.equal((await get('/api/logs?limit=2')).length, 2);
      const before = all[all.length - 1]!.id;
      assert.ok((await get(`/api/logs?before=${before}&limit=500`)).every(l => l.id < before), 'pagination par curseur');
      const act = await get('/api/activity?source=session');
      assert.ok(act.length > 0 && act.every(i => i.source === 'session'));
      assert.ok((await get('/api/activity?node=qa1')).every(i => i.node === 'qa1'));
    });

    it('GET /api/nodes/:id/audit rend l\'audit local de la machine; machine inconnue → 404', async () => {
      const r = await (await fetch(base + '/api/nodes/dev/audit')).json() as any;
      assert.ok(Array.isArray(r.lines) && r.lines.some((l: string) => /start r_/.test(l)), JSON.stringify(r).slice(0, 300));
      assert.equal((await fetch(base + '/api/nodes/nope/audit')).status, 404);
    });

    it('le flux SSE pousse les nouvelles lignes de journal en direct', async () => {
      const ctl = new AbortController(); const got: string[] = [];
      const res = await fetch(base + '/api/events', { signal: ctl.signal });
      const reader = res.body!.getReader(); const dec = new TextDecoder();
      const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; got.push(dec.decode(value)); } } catch { /* abort */ } })();
      await new Promise(r => setTimeout(r, 100));
      t.hub.logs.add({ source: 'hub', kind: 'live', text: 'ligne-en-direct-42' });
      await waitFor(() => got.join('').includes('ligne-en-direct-42'), 5000, 'SSE log');
      assert.match(got.join(''), /event: log\ndata: \{/);
      ctl.abort(); await pump;
    });

    it('les anciennes bases sont migrées (colonnes ajoutées sans perdre les données)', async () => {
      const names = (tbl: string) => (t.hub.db.all<{ name: string }>(`PRAGMA table_info(${tbl})`)).map(c => c.name);
      assert.ok(names('runs').includes('purpose') && names('runs').includes('err_offset'));
      assert.ok(names('nodes').includes('mcp_state') && names('nodes').includes('mcp_hash'));
    });
  });
});
