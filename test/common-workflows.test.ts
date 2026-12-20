// Workflows communs à tous les projets: écrits une fois dans Brains (global/pipelines/<fichier>.yml, identifiant
// « _global/<fichier>.yml »), vus par chaque projet et lancés sur le projet choisi (son dépôt, son équipe, ses serveurs).
// Les workflows d'un projet marchent comme avant; un nom ne sert qu'une fois (les lancements sont rangés par nom), et si
// un projet a quand même le sien du même nom (fichier écrit à la main), le sien gagne dans ce projet.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, settle, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { pipelineToYaml, nameTaken } from '../src/pipefile.ts';
import { listPipelines, pipelinesFor, pipelineIdFor, readPipeline } from '../src/brains.ts';
import { PKG_ROOT } from '../src/install.ts';

const J = { 'content-type': 'application/json' };
const flow = (name: string, extra: Record<string, unknown> = {}) => ({
  name, ...extra,
  steps: [{ id: 'task', type: 'input' }, { id: 'build', type: 'agent', role: 'build', node_cap: 'build', tools: ['Read', 'Edit'] }],
  edges: [{ id: 'e1', from: 'task', to: 'build', label: 'Fais la tâche.', handoff: { task: true } }],
});

describe('workflows communs: Brains (liste, ce que voit un projet, noms)', () => {
  let t: TestHub;
  before(() => { t = makeHub({ start: false, repos: ['demo', 'autre'] }); });
  after(async () => { await t.close(); });
  const put = (rel: string, name: string) => { const f = join(t.sb.brains, rel); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, pipelineToYaml(flow(name) as any)); };

  it('listés avec les workflows des projets: project vide, common, leur nom; jamais un projet', () => {
    put('global/pipelines/equipe.yml', 'equipe-complete');
    put('projects/demo/pipelines/site.yml', 'site');
    const all = listPipelines(t.sb.brains);
    const c = all.find(x => x.common)!;
    assert.deepEqual(c, { id: '_global/equipe.yml', project: '', file: 'equipe.yml', name: 'equipe-complete', common: true });
    assert.equal(all.find(x => x.id === 'demo/site.yml')!.name, 'site');
    assert.equal(readPipeline(t.sb.brains, '_global/equipe.yml').includes('name: equipe-complete'), true);
  });

  it('un projet voit les siens puis les communs; un commun du même nom qu\'un des siens ne compte pas pour lui', () => {
    const demo = pipelinesFor(t.sb.brains, 'demo').map(x => x.id);
    assert.ok(demo.includes('demo/site.yml')); assert.equal(demo.at(-1), '_global/equipe.yml', 'les siens d\'abord, puis les communs');
    assert.deepEqual(pipelinesFor(t.sb.brains, 'autre').map(x => x.id), ['_global/equipe.yml']);
    put('projects/autre/pipelines/equipe-a-moi.yml', 'equipe-complete');           // écrit à la main: même nom
    assert.deepEqual(pipelinesFor(t.sb.brains, 'autre').map(x => x.id), ['autre/equipe-a-moi.yml'], 'le sien gagne');
    // le lancement d'un nom retrouve son workflow: celui du projet d'abord, sinon le commun
    assert.equal(pipelineIdFor(t.sb.brains, 'autre', 'equipe-complete'), 'autre/equipe-a-moi.yml');
    assert.equal(pipelineIdFor(t.sb.brains, 'demo', 'equipe-complete'), '_global/equipe.yml');
    assert.equal(pipelineIdFor(t.sb.brains, 'demo', 'inconnu'), null);
    rmSync(join(t.sb.brains, 'projects', 'autre', 'pipelines'), { recursive: true });
  });

  it('un nom ne sert qu\'une fois entre les communs et les projets (les lancements sont rangés par nom)', () => {
    assert.equal(nameTaken(t.sb.brains, 'demo', 'equipe-complete'), 'le workflow commun equipe.yml');
    assert.equal(nameTaken(t.sb.brains, '_global', 'site'), 'le workflow site.yml du projet demo');
    assert.equal(nameTaken(t.sb.brains, '_global', 'equipe-complete', 'equipe.yml'), null, 'son propre fichier ne compte pas');
    assert.equal(nameTaken(t.sb.brains, '_global', 'equipe-complete'), 'le workflow commun equipe.yml');
    assert.equal(nameTaken(t.sb.brains, 'demo', 'site', 'site.yml'), null);
  });
});

describe('workflows communs: API, réglages et lancements sur le projet choisi', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ repos: ['demo', 'autre'] });
    server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const req = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: J, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
  const file = () => join(t.sb.brains, 'global', 'pipelines', 'equipe.yml');
  const prOf = (id: string) => ({ ...t.hub.db.get<{ repo: string; pipeline: string }>('SELECT repo, pipeline FROM pipeline_runs WHERE id=?', id)! });
  const done = async (prId: string) => { await waitFor(() => t.hub.runs.list(50).find(x => x.pipeline_run_id === prId), 20_000, 'session lancée'); for (const r of t.hub.runs.list(50).filter(x => x.pipeline_run_id === prId)) await settle(t.hub, r.id); };

  it('créé sans projet (global/pipelines), relu, modifié; un « repo » écrit dedans est signalé comme inutile', async () => {
    const c = await req('POST', '/api/pipelines', { common: true, file: 'Equipe', pipeline: flow('equipe', { repo: 'demo' }), description: 'Pour tous les projets.' });
    assert.equal(c.status, 201, JSON.stringify(c.body)); assert.equal(c.body.id, '_global/equipe.yml');
    assert.ok(existsSync(file())); assert.match(readFileSync(file(), 'utf8'), /^# Pour tous les projets\./);
    assert.match(c.body.warnings.join(' '), /ne sert pas dans un workflow commun/);
    assert.equal((await req('POST', '/api/pipelines', { common: true, file: 'equipe', pipeline: flow('equipe') })).status, 409);
    const g = await req('GET', '/api/pipelines/_global/equipe.yml');
    assert.equal(g.status, 200); assert.equal(g.body.description, 'Pour tous les projets.');
    const p = await req('PUT', '/api/pipelines/_global/equipe.yml', { pipeline: flow('equipe'), description: 'Pour tous les projets, sans dépôt.' });
    assert.equal(p.status, 200); assert.deepEqual(p.body.warnings, []);
    assert.doesNotMatch(readFileSync(file(), 'utf8'), /^repo:/m);
  });

  it('état de l\'interface: dans la liste des workflows, jamais comme un projet', async () => {
    const st = (await req('GET', '/api/state')).body;
    assert.ok(st.pipelines.some((x: any) => x.id === '_global/equipe.yml' && x.common && x.project === ''));
    const projects = (await req('GET', '/api/projects')).body.map((x: any) => x.name);
    assert.ok(!projects.includes('') && !projects.includes('_global'), projects.join(','));
  });

  it('un nom déjà pris est refusé dans les deux sens (formulaire et YAML)', async () => {
    // un workflow d'un projet garde son dépôt (repo), comme avant
    const own = await req('POST', '/api/pipelines', { project: 'demo', file: 'a-moi', pipeline: flow('equipe', { repo: 'demo' }) });
    assert.equal(own.status, 422); assert.match(own.body.errors[0], /le workflow commun equipe\.yml s'appelle déjà « equipe »/);
    assert.match((await req('POST', '/api/pipelines', { project: 'demo', file: 'sans-depot', pipeline: flow('sans-depot') })).body.errors[0], /repo requis/);
    assert.equal((await req('POST', '/api/pipelines', { project: 'demo', file: 'site', pipeline: flow('site', { repo: 'demo' }) })).status, 201);
    const common = await req('POST', '/api/pipelines', { common: true, file: 'site', pipeline: flow('site') });
    assert.equal(common.status, 422); assert.match(common.body.errors[0], /le workflow site\.yml du projet demo/);
    const yaml = await req('PUT', '/api/pipelines/demo/site.yml', { yaml: pipelineToYaml(flow('equipe', { repo: 'demo' }) as any) });
    assert.equal(yaml.status, 422); assert.match(yaml.body.errors[0], /s'appelle déjà « equipe »/);
  });

  it('réglages d\'un projet: le commun est un choix de workflow par défaut', async () => {
    const s = (await req('GET', '/api/projects/autre/settings')).body;
    assert.ok(s.options.pipelines.includes('_global/equipe.yml'));
    const { links: _l, ...conf } = s.conf;
    const w = await req('PUT', '/api/projects/autre/settings', { ...conf, workflow: '_global/equipe.yml' });
    assert.equal(w.status, 200, JSON.stringify(w.body)); assert.equal(w.body.conf.workflow, '_global/equipe.yml');
    assert.ok(t.hub.pipelinesOf('autre').includes('_global/equipe.yml'));
    assert.deepEqual(t.hub.ownPipelinesOf('autre'), [], 'supprimer le projet ne touche pas aux workflows communs');
  });

  it('lancé sur le projet choisi: sans projet, refus clair; la session travaille dans le dépôt de ce projet', async () => {
    const no = await req('POST', '/api/pipeline-runs', { pipeline: '_global/equipe.yml', task: 'sans projet' });
    assert.equal(no.status, 400); assert.match(no.body.error, /choisis le projet/);
    const r = await req('POST', '/api/pipeline-runs', { pipeline: '_global/equipe.yml', task: 'page contact', repo: 'autre' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(prOf(r.body.id), { repo: 'autre', pipeline: 'equipe' });
    await done(r.body.id);
    const run = t.hub.runs.list(50).find(x => x.pipeline_run_id === r.body.id)!;
    assert.equal(run.repo, 'autre'); assert.equal(run.state, 'done', run.note ?? '');
  });

  it('une tâche d\'un projet lancée avec le commun: le projet de la tâche', async () => {
    const tk = t.hub.tasks.create('demo', { title: 'Page équipe' });
    const l = await req('POST', `/api/tasks/${tk.id}/launch`, { pipeline: '_global/equipe.yml' });
    assert.equal(l.status, 200, JSON.stringify(l.body));
    assert.equal(prOf(l.body.pipelineRunId).repo, 'demo');
    assert.equal(t.hub.tasks.get(tk.id).pipeline, '_global/equipe.yml');
    await done(l.body.pipelineRunId);
  });

  it('VS Code: le chat lance le commun sur le projet choisi dans le hub, jamais sans', async () => {
    const onRequest = (t.hub.vscode as any).o.onRequest as (node: string, r: object) => Promise<void>;
    await assert.rejects(onRequest('dev', { kind: 'launch', pipeline: '_global/equipe.yml', task: 'depuis vs code' }), /choisis le projet/);
    await onRequest('dev', { kind: 'launch', pipeline: '_global/equipe.yml', task: 'depuis vs code', repo: 'autre' });
    const pr = t.hub.engine.list().find((x: any) => x.task === 'depuis vs code') as any;
    assert.equal(prOf(pr.id).repo, 'autre');
    await done(pr.id);
    // le hook du chat sur la machine: il trouve le fichier commun et envoie le projet avec la demande
    const tmp = mkdtempSync(join(t.sb.root, 'hook-')); mkdirSync(join(tmp, 'vscode'), { recursive: true });
    const hook = (focus: object) => {
      writeFileSync(join(tmp, 'vscode', 'focus'), JSON.stringify(focus));
      return JSON.parse(execFileSync('bash', [join(PKG_ROOT, 'node', 'vscode-prompt.sh')], { input: JSON.stringify({ prompt: 'ajoute la page équipe' }), env: { ...process.env, HUB_HOME: tmp, BRAINS_HOME: t.sb.brains } }).toString());
    };
    assert.match(hook({ mode: 'workflow', wf: '_global/equipe.yml' }).reason, /commun à tous les projets/);
    assert.match(hook({ mode: 'workflow', wf: '_global/equipe.yml', repo: 'autre' }).reason, /Workflow « equipe » lancé/);
    const reqs = readdirSync(join(tmp, 'requests')).map(f => JSON.parse(readFileSync(join(tmp, 'requests', f), 'utf8')));
    assert.deepEqual(reqs.map(q => [q.pipeline, q.repo]), [['_global/equipe.yml', 'autre']]);
  });

  it('supprimé: il disparaît de tous les projets, les lancements passés restent', async () => {
    assert.equal((await req('DELETE', '/api/pipelines/_global/equipe.yml')).status, 200);
    assert.ok(!existsSync(file()));
    assert.ok(!t.hub.pipelinesOf('demo').includes('_global/equipe.yml'));
    assert.ok(t.hub.engine.list().some((x: any) => x.pipeline === 'equipe'));
    assert.equal((await req('DELETE', '/api/pipelines/_global/equipe.yml')).status, 404);
  });
});
