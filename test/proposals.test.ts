import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parse as parseYaml } from 'yaml';
import { createServerFor } from '../src/server.ts';
import { listPipelines } from '../src/brains.ts';
import { parsePipelineText } from '../src/pipeline.ts';
import { templatePipeline, architectPrompt } from '../src/proposals.ts';
import { makeHub, waitFor, stubCalls, type TestHub } from './helpers.ts';

// Un pipeline minimal, valide, tenant sur une ligne pour les directives STUB write.
const GOOD = 'name: stubflow\\nrepo: demo\\nsteps:\\n  - { id: task, type: input }\\n  - { id: build, type: agent, role: build, node_cap: build, tools: [Edit] }\\n  - { id: review, type: gate }\\nedges:\\n  - { id: e1, from: task, to: build, label: "Fais la tâche." }\\n  - { id: e2, from: build, to: review }';
const BAD = 'name: casse\\nrepo: demo\\nsteps:\\n  - { id: task, type: input }\\n  - { id: build, type: agent, role: inconnu, node_cap: build }\\nedges:\\n  - { id: e1, from: task, to: build, label: "x" }';
const goal = (...directives: string[]) => ['Un site vitrine avec formulaire de contact.', ...directives].join('\n');

describe('Propositions de workflow', () => {
  let t: TestHub;
  before(() => { t = makeHub(); });
  after(async () => { await t.close(); });
  const P = () => t.hub.proposals;
  const settled = (id: string) => waitFor(() => { const p = P().get(id)!; return p.state !== 'drafting' ? p : null; }, 20_000, `proposition ${id}`);

  describe('modèle standard (sans IA)', () => {
    it('construit build → test → scan → relecture → livraison à partir des rôles et capacités disponibles, et le valide', () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: 'Un site vitrine', mode: 'template' });
      assert.equal(p.state, 'ready', p.errors.join('\n'));
      const pl = parseYaml(p.yaml) as { steps: { id: string; type: string }[]; edges: { from: string; to: string; when?: string; max?: number }[] };
      assert.deepEqual(pl.steps.map(s => s.id), ['task', 'build', 'test', 'scan', 'review', 'ship']);
      for (const e of pl.edges.filter(e => e.to === 'build' && e.from !== 'task')) assert.ok(e.max && e.max <= 3, `boucle ${e.from}→build bornée`);
      assert.ok(pl.edges.some(e => e.from === 'review' && e.to === 'ship'), 'relecture humaine avant ship');
      assert.match(p.rationale, /electure humaine/);
    });
    it('s\'adapte: sans rôle qa pas d\'étape de test; sans rôle build: échec clair; sans capacité: échec clair', () => {
      const nodes = [{ id: 'm', host: 'h', caps: ['build'], max_parallel: 1 }] as never;
      const noQa = templatePipeline({ project: 'x', repo: 'x', nodes, roles: new Set(['build']), scripts: new Set(['scan']) });
      assert.ok(!noQa.error); assert.ok(!/id: test/.test(noQa.yaml) && !/id: scan/.test(noQa.yaml), noQa.yaml);
      assert.match(templatePipeline({ project: 'x', repo: 'x', nodes, roles: new Set(['qa']), scripts: new Set() }).error ?? '', /rôle « build »/);
      assert.match(templatePipeline({ project: 'x', repo: 'x', nodes: [] as never, roles: new Set(['build']), scripts: new Set() }).error ?? '', /aucune machine/);
    });
    it('approuver écrit le workflow et la justification dans Brains; jamais d\'écrasement sans accord; rien d\'autre n\'est touché', () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: 'Un site vitrine', mode: 'template' });
      const before = readFileSync(join(t.sb.brains, 'infra', 'nodes.yml'), 'utf8');
      const a = P().approve(p.id);
      assert.equal(a.state, 'approved'); assert.equal(a.pipeline_id, 'demo/demo-standard.yml');
      assert.ok(listPipelines(t.sb.brains).some(x => x.id === 'demo/demo-standard.yml'), 'visible dans la liste des workflows');
      assert.ok(parsePipelineText(readFileSync(join(t.sb.brains, 'projects/demo/pipelines/demo-standard.yml'), 'utf8'), t.hub.ctx()).pipeline);
      assert.match(readFileSync(join(t.sb.brains, `projects/demo/proposals/${p.id}.md`), 'utf8'), /Approuvé par un humain/);
      assert.equal(readFileSync(join(t.sb.brains, 'infra', 'nodes.yml'), 'utf8'), before);
      const p2 = P().create({ project: 'demo', repo: 'demo', goal: 'Un autre essai', mode: 'template' });
      assert.throws(() => P().approve(p2.id), /existe déjà/);
      assert.equal(P().get(p2.id)!.state, 'ready', 'refus d\'écraser ≠ proposition perdue');
      assert.equal(P().approve(p2.id, { overwrite: true }).state, 'approved');
      // projet avec points et majuscules (comme partout ailleurs): le nom du workflow reste un identifiant valide
      const pd = P().create({ project: 'Acme.github.io', repo: 'demo', goal: 'Site du projet', mode: 'template' });
      assert.equal(P().approve(pd.id).pipeline_id, 'Acme.github.io/acme-github-io-standard.yml');
      const p3 = P().create({ project: 'demo', repo: 'demo', goal: 'Encore un', mode: 'template' });
      assert.equal(P().approve(p3.id, { file: 'autre-nom' }).pipeline_id, 'demo/autre-nom.yml');
      assert.throws(() => P().approve(p3.id), /approuvée|approved/);
    });
    it('le nom de fichier ne peut pas sortir du dossier des workflows', () => {
      for (const file of ['../../x', 'a/b', '.env', 'A B', '']) {
        const p = P().create({ project: 'demo', repo: 'demo', goal: 'Test de chemin', mode: 'template' });
        if (file === '') { assert.doesNotThrow(() => P().approve(p.id, { file, overwrite: true })); continue; }
        assert.throws(() => P().approve(p.id, { file }), /nom de fichier invalide/, file);
      }
      assert.ok(!existsSync(join(t.sb.brains, 'x.yml')) && !existsSync(join(t.sb.root, 'x.yml')));
    });
  });

  describe('validation des entrées', () => {
    it('projet, dépôt, objectif et machine sont vérifiés', () => {
      const bad = (o: Partial<{ project: string; repo: string; goal: string; nodeId: string }>, re: RegExp) =>
        assert.throws(() => P().create({ project: 'demo', repo: 'demo', goal: 'Un objectif correct', mode: 'template', ...o }), re);
      bad({ project: '../x' }, /projet/); bad({ project: '.cache' }, /projet/); bad({ project: 'a/b' }, /projet/); bad({ project: 'a..b' }, /projet/); bad({ repo: 'a b' }, /dépôt/); bad({ repo: '-x' }, /dépôt/);
      bad({ goal: 'ok' }, /objectif/); bad({ goal: 'x'.repeat(4001) }, /objectif/); bad({ nodeId: 'fantôme' }, /machine inconnue/);
    });
  });

  describe('avec Claude comme architecte (faux claude)', () => {
    it('la session écrit sa proposition, le hub la lit, la valide et la met « ready »; les outils donnés sont minimaux', async () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: goal(`STUB write .hub/proposal-pipeline.yml ${GOOD}`, 'STUB write .hub/proposal-rationale.md Parce que c\'est simple.', 'STUB write .hub/proposal-skills.md - https://exemple.test/skill-pdf: lit des PDF (risque: exécute du code)', 'STUB commit proposition'), research: true });
      assert.equal(p.state, 'drafting'); assert.ok(p.run_id);
      const done = await settled(p.id);
      assert.equal(done.state, 'ready', done.errors.join('\n'));
      assert.match(done.yaml, /name: stubflow/); assert.match(done.rationale, /c'est simple/); assert.match(done.skills, /exemple\.test/);
      const run = t.hub.runs.get(p.run_id!)!; assert.equal(run.purpose, 'proposal'); assert.equal(run.role, 'architect'); assert.ok(run.branch.startsWith(`proposal/${p.id}-`));
      const call = stubCalls(t.sb).find(c => c.args.some(a => a.includes('STUB write .hub/proposal-pipeline.yml')))!;
      const tools = (call.args[call.args.indexOf('--allowedTools') + 1] ?? '').split(',');
      assert.ok(tools.includes('Write') && tools.includes('Read') && tools.includes('WebSearch'), tools.join());
      assert.ok(!tools.some(x => x.startsWith('Bash')), 'pas de Bash pour l\'architecte');
    });
    it('sans recherche web: ni WebSearch ni WebFetch; la liste de skills reste vide', async () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: goal(`STUB write .hub/proposal-pipeline.yml ${GOOD}`, 'STUB commit x'), research: false });
      const done = await settled(p.id); assert.equal(done.state, 'ready'); assert.equal(done.skills, '');
      const calls = stubCalls(t.sb).filter(c => c.args.some(a => a.includes(`proposal/${p.id}`) || a.includes('STUB write .hub/proposal-pipeline.yml')));
      const mine = calls[calls.length - 1]!; const tools = (mine.args[mine.args.indexOf('--allowedTools') + 1] ?? '').split(',');
      assert.ok(!tools.includes('WebSearch') && !tools.includes('WebFetch'), tools.join());
    });
    it('approuver: le workflow est écrit; la liste de skills part en quarantaine (rien n\'est installé ni ajouté au MCP)', async () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: goal(`STUB write .hub/proposal-pipeline.yml ${GOOD}`, 'STUB write .hub/proposal-skills.md - https://exemple.test/skill-x: fait X', 'STUB commit x') });
      await settled(p.id);
      const a = P().approve(p.id);
      assert.equal(a.pipeline_id, 'demo/stubflow.yml');
      const q = readFileSync(join(t.sb.brains, `projects/demo/proposals/${p.id}-skills.md`), 'utf8');
      assert.match(q, /QUARANTAINE/); assert.match(q, /Rien n'a été téléchargé ni installé/); assert.match(q, /exemple\.test\/skill-x/);
      assert.ok(!existsSync(join(t.sb.brains, 'infra', 'mcp.yml')), 'aucun serveur MCP ajouté automatiquement');
      assert.ok(!existsSync(join(t.sb.brains, 'global', 'claude', 'skills')), 'aucun skill installé');
    });
    it('un pipeline invalide est signalé avec ses erreurs; il ne s\'approuve pas; l\'humain le corrige puis il passe', async () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: goal(`STUB write .hub/proposal-pipeline.yml ${BAD}`, 'STUB commit x') });
      const done = await settled(p.id);
      assert.equal(done.state, 'invalid'); assert.ok(done.errors.some(e => /inconnu/.test(e)), done.errors.join('\n'));
      assert.throws(() => P().approve(p.id), /seule une proposition valide/);
      const fixed = P().update(p.id, done.yaml.replace('role: inconnu', 'role: build').replace('{ id: build, type: agent, role: build, node_cap: build }', '{ id: build, type: agent, role: build, node_cap: build, tools: [Edit] }'));
      assert.equal(fixed.state, 'ready', fixed.errors.join('\n')); assert.deepEqual(fixed.errors, []);
      assert.equal(P().update(p.id, 'ceci: [n\'est pas un pipeline').state, 'invalid');
    });
    it('« réessayer » relance l\'architecte en lui donnant les erreurs de validation et la remarque de l\'humain', async () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: goal(`STUB write .hub/proposal-pipeline.yml ${BAD}`, 'STUB commit x') });
      await settled(p.id);
      const r = P().retry(p.id, 'utilise le rôle build');
      assert.equal(r.state, 'drafting'); assert.notEqual(r.run_id, p.run_id);
      await settled(p.id);
      const prompts = stubCalls(t.sb).flatMap(c => c.args).filter(a => a.includes('refusée par la validation'));
      assert.ok(prompts.length >= 1); assert.match(prompts[prompts.length - 1]!, /rôle "inconnu" introuvable/); assert.match(prompts[prompts.length - 1]!, /utilise le rôle build/);
    });
    it('sans fichier écrit: échec explicite, avec ce que Claude a répondu; on peut rejeter', async () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: goal('STUB say Je ne sais pas quoi proposer.', 'STUB commit x') });
      const done = await settled(p.id);
      assert.equal(done.state, 'failed'); assert.match(done.errors[0]!, /n'a pas écrit \.hub\/proposal-pipeline\.yml/);
      assert.equal(P().reject(p.id).state, 'rejected');
      assert.throws(() => P().approve(p.id), /seule une proposition valide/);
    });
    it('les secrets que Claude aurait collés dans sa proposition sont masqués avant stockage', async () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: goal(`STUB write .hub/proposal-pipeline.yml # cle sk-ant-ABCDEFGHIJKLMNOP1234567890\\n${GOOD}`, 'STUB write .hub/proposal-rationale.md j\'ai vu sk-ant-ZZZZZZZZZZZZZZZZ9999', 'STUB commit x') });
      const done = await settled(p.id);
      assert.ok(!/sk-ant-ABCDEF/.test(done.yaml) && !/sk-ant-ZZZZ/.test(done.rationale), 'masqué');
      assert.match(done.yaml, /MASQUEE/);
    });
    it('si l\'architecte pose une question, la proposition attend; une fois la réponse donnée, la suite de la session aboutit', async () => {
      const p = P().create({ project: 'demo', repo: 'demo', goal: goal(`STUB write .hub/proposal-pipeline.yml ${GOOD}`, 'STUB ask Quel est le public visé ?|particuliers|entreprises', 'STUB commit x') });
      const run = await waitFor(() => { const r = t.hub.runs.get(p.run_id!); return r?.state === 'waiting_human' ? r : null; }, 20_000, 'question de l\'architecte');
      await new Promise(r => setTimeout(r, 300));
      assert.equal(P().get(p.id)!.state, 'drafting', 'tant que la question est sans réponse, la proposition attend (pas d\'échec)');
      assert.match(t.hub.runs.questionOf(run)!.question, /public/);
      t.hub.runs.answer(run.id, 'particuliers');
      const done = await settled(p.id);
      assert.equal(done.state, 'ready', done.errors.join('\n')); assert.match(done.yaml, /name: stubflow/);
    });
    it('architectPrompt n\'invente rien: ne liste que rôles, scripts, machines et MCP donnés', () => {
      const s = architectPrompt({ project: 'p', repo: 'r', goal: 'but', roles: ['build'], nodes: [{ id: 'a', caps: ['build'] }] as never, scripts: ['scan'], mcp: ['brains'], research: false });
      assert.match(s, /Rôles disponibles dans Brains: build/); assert.match(s, /- a: build/); assert.match(s, /Scripts disponibles: scan/); assert.match(s, /MCP configurés sur le hub: brains/);
      assert.ok(!/WebSearch|cherche-la sur le web/.test(s), 'pas de consigne de recherche web sans research');
      assert.match(s, /Tu n'écris ni dans Brains/);
    });
  });
});

describe('Propositions via l\'API', () => {
  let t: TestHub; let base: string; let close: () => Promise<void>;
  before(async () => {
    t = makeHub();
    const server = createServerFor(t.hub);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); };
  });
  after(async () => { await close(); });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() as any };
  };

  it('création → boîte de réception → édition → approbation → refus d\'écraser, avec les bons codes HTTP', async () => {
    const c = await call('POST', '/api/proposals', { project: 'demo', goal: 'Site vitrine', mode: 'template' });
    assert.equal(c.status, 201); assert.equal(c.json.state, 'ready'); const id = c.json.id as string;
    const inbox = (await call('GET', '/api/inbox')).json as any[];
    assert.ok(inbox.some(i => i.type === 'proposal' && i.proposalId === id), 'la proposition prête attend dans la boîte de réception');
    const list = (await call('GET', '/api/proposals')).json as any[];
    assert.ok(list.find(p => p.id === id) && list.every(p => p.yaml === ''), 'la liste ne renvoie pas les gros contenus');
    const one = (await call('GET', `/api/proposals/${id}`)).json; assert.match(one.yaml, /name: demo-standard/);
    const bad = await call('PUT', `/api/proposals/${id}`, { yaml: 'steps: []' });
    assert.equal(bad.status, 200); assert.equal(bad.json.state, 'invalid');
    assert.equal((await call('POST', `/api/proposals/${id}/approve`, {})).status, 400);
    const restore = await call('PUT', `/api/proposals/${id}`, { yaml: one.yaml }); assert.equal(restore.json.state, 'ready');
    const ok = await call('POST', `/api/proposals/${id}/approve`, {}); assert.equal(ok.status, 200); assert.equal(ok.json.state, 'approved');
    const inbox2 = (await call('GET', '/api/inbox')).json as any[]; assert.ok(!inbox2.some(i => i.proposalId === id), 'sortie de la boîte une fois décidée');
    const c2 = await call('POST', '/api/proposals', { project: 'demo', goal: 'Un second essai', mode: 'template' });
    const dup = await call('POST', `/api/proposals/${c2.json.id}/approve`, {}); assert.equal(dup.status, 400); assert.match(dup.json.error, /existe déjà/);
    assert.equal((await call('POST', `/api/proposals/${c2.json.id}/approve`, { overwrite: true })).status, 200);
  });
  it('erreurs: proposition inconnue → 404, entrée invalide → 400, rejet, relance interdite en mode modèle', async () => {
    assert.equal((await call('GET', '/api/proposals/p_inconnu')).status, 404);
    assert.equal((await call('POST', '/api/proposals', { project: '../x', goal: 'Un objectif correct', mode: 'template' })).status, 400);
    const c = await call('POST', '/api/proposals', { project: 'demo', goal: 'Encore un essai', mode: 'template' });
    assert.equal((await call('POST', `/api/proposals/${c.json.id}/retry`, {})).status, 400);
    assert.equal((await call('POST', `/api/proposals/${c.json.id}/reject`, {})).json.state, 'rejected');
    assert.equal((await call('POST', `/api/proposals/${c.json.id}/reject`, {})).status, 200);
  });
  it('les événements en direct annoncent les changements de proposition', async () => {
    const seen: string[] = [];
    const ac = new AbortController();
    const res = await fetch(base + '/api/events', { signal: ac.signal });
    const reader = res.body!.getReader(); const dec = new TextDecoder();
    void (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; seen.push(dec.decode(value)); } } catch { /* fermé */ } })();
    await call('POST', '/api/proposals', { project: 'demo', goal: 'Pour le flux en direct', mode: 'template' });
    await waitFor(() => /event: proposal\ndata: "p_/.test(seen.join('')), 5000, 'événement proposal');
    ac.abort();
  });
});
void writeFileSync; void rmSync;
