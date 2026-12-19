import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { makeHub, settle, stubCalls, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { pipelineToYaml, headerOf } from '../src/pipefile.ts';
import { parsePipelineText } from '../src/pipeline.ts';
import { ClaudeLogins, loginUrl } from '../src/claudelogin.ts';
import type { Transport } from '../src/transport.ts';
import type { NodeConf } from '../src/types.ts';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const J = { 'content-type': 'application/json' };
const DRAFT = {
  name: 'site', repo: 'demo',
  steps: [
    { id: 'task', type: 'input', ui: { x: 30, y: 170 } },
    { id: 'build', type: 'agent', role: 'build', node_cap: 'build', model: 'sonnet', push: true, tools: ['Read', 'Edit', 'Bash(git commit*)'] },
    { id: 'review', type: 'gate' },
    { id: 'ship', type: 'command', command: 'ship' },
  ],
  edges: [
    { id: 'e1', from: 'task', to: 'build', label: 'Fais la tâche.\nPuis lance les tests.', handoff: { task: true } },
    { id: 'e2', from: 'build', to: 'review' },
    { id: 'e3', from: 'review', to: 'ship', when: 'ok' },
    { id: 'e4', from: 'review', to: 'build', when: 'fix', label: 'Correction : {{human.comment}}', max: 2, then: 'stuck' },
  ],
};

describe('workflows: écriture YAML depuis l\'éditeur', () => {
  it('YAML lisible: description en en-tête, étapes simples sur une ligne, missions multi-lignes en bloc, aller-retour sans perte', () => {
    const y = pipelineToYaml(DRAFT, 'Mon workflow.\nDeuxième ligne.');
    assert.match(y, /^# Mon workflow\.\n# Deuxième ligne\.\n\n?name: site\n/);
    assert.equal(headerOf(y), 'Mon workflow.\nDeuxième ligne.');
    assert.match(y, /- \{ id: ship, type: command, command: ship \}/, 'étape simple en une ligne');
    assert.match(y, /label: \|-?\n\s+Fais la tâche\.\n\s+Puis lance les tests\./, 'mission multi-ligne en bloc littéral');
    assert.match(y, /tools: \[ Read, Edit, "?Bash\(git commit\*\)"? \]/);
    assert.doesNotMatch(y, /type: agent/, 'le type par défaut n\'est pas écrit');
    const v = parsePipelineText(y);
    assert.deepEqual(v.errors, []);
    assert.deepEqual(v.pipeline!.edges.map(e => [e.id, e.label ?? null]), DRAFT.edges.map(e => [e.id, e.label ?? null]));
    assert.equal(v.pipeline!.steps.find(s => s.id === 'build')!.model, 'sonnet');
    assert.deepEqual((parse(y) as any).steps[0].ui, { x: 30, y: 170 });
  });

  it('le modèle est réservé aux agents et doit être un nom simple', () => {
    const bad = (model: unknown, type = 'agent') => parsePipelineText(pipelineToYaml({ ...DRAFT, steps: DRAFT.steps.map(s => s.id === 'build' ? { ...s, type, model } : s) } as any)).errors.join(' ');
    assert.match(bad('sonnet; rm -rf /'), /model/);
    assert.match(bad('opus', 'script'), /model/);
    assert.equal(bad('claude-sonnet-5-5'), '');
  });

  it('connexion Claude: une fois que claude a répondu au code, aucun minuteur ne reste (le hub, ou un test, ne vit pas 90 s de plus)', async () => {
    // un faux « claude auth login »: il affiche le lien, puis se termine dès qu'il reçoit le code
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null,
      stdin: { write: () => { setImmediate(() => { child.exitCode = 0; child.emit('close', 0); }); return true; } }, kill: () => true });
    const transport = { spawn: () => { setImmediate(() => child.stdout.write('Ouvre https://claude.ai/oauth/authorize?code=true\n')); return child; } } as unknown as Transport;
    const logins = new ClaudeLogins({ transport, node: id => ({ id }) as NodeConf, refresh: async () => null, log: () => {} });
    const timers = () => process.getActiveResourcesInfo().filter(x => x === 'Timeout').length;
    const before = timers();
    assert.equal((await logins.start('m1')).phase, 'url');
    assert.equal((await logins.code('m1', 'bon-123#456')).phase, 'done');
    assert.equal(timers(), before, 'le délai d\'attente du code (90 s) et la surveillance de la sortie sont arrêtés');
  });

  it('lien de connexion trouvé dans la sortie de claude (hyperlien OSC 8, couleurs)', () => {
    const u = 'https://claude.ai/oauth/authorize?z-AbC_123';
    assert.equal(loginUrl(`Opening…\r\nvisit:\r\n\x1b]8;;${u}\x07${u}\x1b]8;;\x07\r\nPaste code here if prompted > `), u);
    assert.equal(loginUrl('rien ici'), undefined);
  });
});

describe('workflows: API de l\'éditeur + connexion du compte Claude', () => {
  let t: TestHub; let base = ''; let close: () => Promise<void>;
  const file = () => join(t.sb.brains, 'projects', 'demo', 'pipelines', 'site.yml');
  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }] });
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); };
  });
  after(async () => { rmSync(join(t.sb.stubState, 'auth-out'), { force: true }); await close(); });
  const req = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: J, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };

  it('ce qu\'on peut choisir: rôles de Brains, capacités des machines, scripts autorisés', async () => {
    const m = (await req('GET', '/api/pipelines/meta')).body;
    assert.ok(m.roles.includes('build') && m.roles.includes('qa'));
    assert.deepEqual(m.caps, ['build', 'qa']); assert.deepEqual(m.scripts, ['preview', 'scan']); assert.deepEqual(m.commands, ['ship']);
  });

  it('créer, valider, enregistrer (description gardée), refuser les doublons, supprimer', async () => {
    const c = await req('POST', '/api/pipelines', { project: 'demo', file: 'Site', pipeline: DRAFT, description: 'Un site.' });
    assert.equal(c.status, 201); assert.equal(c.body.id, 'demo/site.yml');
    assert.match(readFileSync(file(), 'utf8'), /^# Un site\.\n\n?name: site/);
    assert.equal((await req('POST', '/api/pipelines', { project: 'demo', file: 'site', pipeline: DRAFT })).status, 409, 'le fichier existe déjà');
    const dupName = await req('POST', '/api/pipelines', { project: 'demo', file: 'autre', pipeline: DRAFT });
    assert.equal(dupName.status, 422); assert.match(dupName.body.errors[0], /s'appelle déjà « site »/);
    assert.equal((await req('POST', '/api/pipelines', { project: '../x', file: 'a', pipeline: DRAFT })).status, 400);
    // validation à la volée (objet ou YAML)
    const v = await req('POST', '/api/pipelines/validate', { pipeline: { ...DRAFT, edges: DRAFT.edges.map(e => e.id === 'e4' ? { ...e, max: undefined } : e) } });
    assert.match(v.body.errors.join(' '), /boucle sans max/);
    assert.match((await req('POST', '/api/pipelines/validate', { yaml: 'name: [' })).body.errors[0], /YAML invalide/);
    // enregistrement depuis le formulaire: invalide refusé (fichier intact), valide écrit
    const before = readFileSync(file(), 'utf8');
    assert.equal((await req('PUT', '/api/pipelines/demo/site.yml', { pipeline: { ...DRAFT, steps: DRAFT.steps.map(s => s.id === 'build' ? { ...s, node_cap: 'gpu' } : s) } })).status, 422);
    assert.equal(readFileSync(file(), 'utf8'), before);
    const next = { ...DRAFT, steps: DRAFT.steps.map(s => s.id === 'build' ? { ...s, model: 'haiku' } : s) };
    assert.equal((await req('PUT', '/api/pipelines/demo/site.yml', { pipeline: next, description: 'Un site, en plus rapide.' })).status, 200);
    const g = (await req('GET', '/api/pipelines/demo/site.yml')).body;
    assert.equal(g.description, 'Un site, en plus rapide.'); assert.equal(g.pipeline.steps.find((s: any) => s.id === 'build').model, 'haiku');
    assert.equal((await req('DELETE', '/api/pipelines/demo/site.yml')).status, 200);
    assert.ok(!existsSync(file()));
    assert.equal((await req('DELETE', '/api/pipelines/demo/site.yml')).status, 404);
  });

  it('le modèle choisi pour une étape arrive à claude (--model)', async () => {
    writeFileSync(join(t.sb.brains, 'projects', 'demo', 'pipelines', 'modele.yml'), pipelineToYaml({ name: 'modele', repo: 'demo', steps: [{ id: 'task', type: 'input' }, { id: 'build', type: 'agent', role: 'build', node_cap: 'build', model: 'haiku', tools: ['Edit'] }], edges: [{ id: 'e1', from: 'task', to: 'build', handoff: { task: true } }] }));
    const r = await req('POST', '/api/pipeline-runs', { pipeline: 'demo/modele.yml', task: 'tâche modèle' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await waitFor(() => stubCalls(t.sb).find(c => c.args.join(' ').includes('tâche modèle')), 20_000, 'session lancée');
    const call = stubCalls(t.sb).find(c => c.args.join(' ').includes('tâche modèle'))!;
    assert.equal(call.args[call.args.indexOf('--model') + 1], 'haiku');
    const run = t.hub.runs.list(20).find(x => x.pipeline_run_id === r.body.id)!; await settle(t.hub, run.id);
  });

  it('connexion du compte Claude: lien, code incomplet redemandé, mauvais code refusé, bon code → connecté (état relu sur la machine)', async () => {
    writeFileSync(join(t.sb.stubState, 'auth-out'), '');                       // machine déconnectée
    await t.hub.runs.health('dev');
    const n0 = (await req('GET', '/api/state')).body.nodes.find((n: any) => n.id === 'dev');
    assert.equal(JSON.parse(n0.last_health).claude_auth.loggedIn, false);
    const s1 = await req('POST', '/api/claude/dev/login', {});
    assert.equal(s1.body.phase, 'url'); assert.match(s1.body.url, /^https:\/\/claude\.ai\/oauth\/authorize\?/);
    const nohash = await req('POST', '/api/claude/dev/login/code', { code: 'abc' });
    assert.equal(nohash.body.phase, 'url', 'on peut recoller le code'); assert.match(nohash.body.error, /avec le # au milieu/);
    const wrong = await req('POST', '/api/claude/dev/login/code', { code: 'mauvais#code' });
    assert.equal(wrong.body.phase, 'failed'); assert.match(wrong.body.error, /Invalid code/);
    assert.doesNotMatch(JSON.stringify(wrong.body), /mauvais#code/, 'le code n\'est jamais renvoyé');
    await req('POST', '/api/claude/dev/login', {});
    const ok = await req('POST', '/api/claude/dev/login/code', { code: 'bon-123#456' });
    assert.equal(ok.body.phase, 'done', JSON.stringify(ok.body));
    const n1 = (await req('GET', '/api/state')).body.nodes.find((n: any) => n.id === 'dev');
    assert.equal(JSON.parse(n1.last_health).claude_auth.loggedIn, true);
    const logs = t.hub.logs.query({ limit: 500 }).map((l: any) => l.text).join('\n');
    assert.doesNotMatch(logs, /bon-123#456|mauvais#code/, 'aucun code dans le journal');
    assert.equal((await req('POST', '/api/claude/inconnu/login', {})).status, 404);
  });
});
