import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/redactor.ts';
import { parseLine, toFeed, metaFrom, ruleFor, toolSummary, type Meta } from '../src/stream.ts';
import { assertCommand, SshTransport, knownHostsOption, sshPathArg, controlDirFor } from '../src/transport.ts';
import { spawnSync } from 'node:child_process';
import { parsePipelineText, patchYaml, validatePipeline } from '../src/pipeline.ts';
import { Db } from '../src/db.ts';
import { loadNodes, indexBrains, searchBrains, readPipeline, writePipeline } from '../src/brains.ts';
import { buildSandbox } from '../src/sandbox.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

describe('redactor', () => {
  const cases: [string, string][] = [
    ['sk-ant-api03-' + 'x'.repeat(40), 'sk-ant-api03'],
    ['ghp_' + 'a'.repeat(36), 'ghp_aaaa'],
    ['github_pat_' + 'B'.repeat(40), 'github_pat_BBBB'],
    ['xoxb-1234567890-abcdefghij', 'xoxb-1234'],
    ['AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmno', 'eyJhbGciOi'],
    ['Authorization: Bearer abcdefghijklmnop1234', 'abcdefghijklmnop1234'],
    ['{"password": "SuperSecretPassword12345"}', 'SuperSecretPassword12345'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza\n-----END OPENSSH PRIVATE KEY-----', 'AAAAB3Nza'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEow (coupée, sans fin)', 'MIIEow'],
  ];
  for (const [input, leak] of cases) it(`masque ${input.slice(0, 18)}…`, () => assert.ok(!redact(`avant ${input} après`).includes(leak)));
  it('laisse le texte ordinaire intact', () => {
    const t = 'Je modifie src/app.ts, token = 1 et le mot de passe est demandé à l\'utilisateur.';
    assert.equal(redact(t), t);
  });
});

describe('flux stream-json', () => {
  const line = (o: unknown) => parseLine(JSON.stringify(o));
  it('texte, outils, résultats et fin', () => {
    const a = toFeed(line({ type: 'assistant', message: { content: [{ type: 'text', text: 'salut' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'a.ts' } }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }));
    assert.deepEqual(a.map(i => [i.kind, i.text]), [['text', 'salut'], ['tool', 'Edit a.ts'], ['tool', 'Bash npm test']]);
    assert.equal(toFeed(line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok', is_error: true }] } }))[0]!.meta!.error, true);
    assert.equal(toFeed(line({ type: 'result', total_cost_usd: 1.5, is_error: false }))[0]!.kind, 'final');
    // en erreur: la raison, pas seulement « Terminé avec erreur »
    assert.equal(toFeed(line({ type: 'result', total_cost_usd: 1.5, is_error: true, result: 'API Error: 529 Overloaded' }))[0]!.text, 'Terminé avec erreur : API Error: 529 Overloaded · 1.5000 $');
    assert.equal(toFeed(line({ type: 'result', is_error: true, errors: ['trop de tours', 'fin'] }))[0]!.text, 'Terminé avec erreur : trop de tours ; fin');
    assert.equal(toFeed(line({ type: 'result', is_error: true }))[0]!.text, 'Terminé avec erreur');
  });
  it('lignes inconnues ou non JSON: jamais perdues (texte brut, ou le type d\'un événement JSON inconnu)', () => {
    assert.equal(toFeed(parseLine('pas du json'))[0]!.kind, 'raw');
    const u = toFeed(line({ type: 'nouveau_type_inconnu', x: 1 }))[0]!; assert.equal(u.kind, 'system'); assert.match(u.text, /nouveau_type_inconnu/);
  });
  it('métadonnées: session, coût, résumé, refus (événement + liste finale), rate limit', () => {
    const m: Meta = { denials: [], rateLimited: false };
    metaFrom(line({ type: 'system', subtype: 'init', session_id: 's1' }), m);
    metaFrom(line({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_input: { command: 'ls' } }), m);
    metaFrom(line({ type: 'system', subtype: 'api_retry', error: 'rate_limit' }), m);
    metaFrom(line({ type: 'result', session_id: 's1', total_cost_usd: 0.5, result: 'fini', permission_denials: [{ tool_name: 'Edit', tool_input: { file_path: 'x' } }] }), m);
    assert.equal(m.sessionId, 's1'); assert.equal(m.costUsd, 0.5); assert.equal(m.resultText, 'fini'); assert.equal(m.rateLimited, true);
    assert.deepEqual(m.denials.map(d => d.rule), ['Bash(ls)', 'Edit(x)']);
  });
  it('règles de permission exactes et résumés d\'outils', () => {
    assert.equal(ruleFor('Bash', { command: 'docker compose up' }), 'Bash(docker compose up)');
    assert.equal(ruleFor('WebFetch', { url: 'http://x' }), 'WebFetch');
    assert.equal(toolSummary('Grep', { pattern: 'foo' }), 'Grep foo');
  });
});

describe('transport', () => {
  it('liste blanche: accepte les commandes du hub, refuse le reste', () => {
    for (const ok of ['start r_abcdef123456', 'status r_abcdef123456', 'tail r_abcdef123456 1024', 'artifact r_abcdef123456 verdict.json', 'clone demo me/demo', 'sync', 'health', 'health deep'])
      assert.doesNotThrow(() => assertCommand(ok), ok);
    for (const bad of ['rm -rf /', 'start r_abcdef123456; id', 'start ../../etc', 'artifact r_abcdef123456 ../../x', 'artifact r_abcdef123456 .secret', 'tail r_abcdef123456 -1',
      'clone demo a b', 'clone demo $(id)/x', 'health deep ; ls', 'start short', 'bash', ''])
      assert.throws(() => assertCommand(bad), /refusée/, bad);
  });
  it('SSH: clé restreinte, BatchMode, pas de forwarding, commande après "--"', () => {
    const t = new SshTransport({ controlDir: '/tmp/cm' });
    const a = t.buildArgs({ id: 'n', host: 'h.lan', user: 'agent', key: '/k/id', ssh_port: 2222, caps: [], max_parallel: 1 }, 'status r_abcdef123456');
    assert.ok(a.join(' ').includes('BatchMode=yes') && a.join(' ').includes('StrictHostKeyChecking=yes') && a.join(' ').includes('IdentitiesOnly=yes'));
    assert.deepEqual(a.slice(-3), ['agent@h.lan', '--', 'status r_abcdef123456']);
    assert.equal(a[a.indexOf('-p') + 1], '2222'); assert.equal(a[a.indexOf('-i') + 1], '/k/id');
    assert.ok(!a.includes('-A') && !a.some(x => /ForwardAgent=yes/.test(x)));
    const h = t.buildArgs({ id: 'n', host: 'h.lan', user: 'agent', key: '~/.hub/keys/n', caps: [], max_parallel: 1 }, 'health');
    assert.ok(!h[h.indexOf('-i') + 1]!.startsWith('~'), 'le ~ de la clé est développé par le hub');
    assert.throws(() => t.buildArgs({ id: 'n', caps: [], max_parallel: 1 }, 'sync'), /host et user/);
  });
  it('SSH: dossier avec espaces et apostrophe (« Alice\'s MacBook Pro ») et ControlPath trop long pour une socket', () => {
    const dir = "/Volumes/Alice's MacBook Pro ExtSSD/Dev/Projects/Internal/Agent-Manager-Workflow/sys-hub/data";
    const k = knownHostsOption(`${dir}/known_hosts`);
    assert.equal(k[1], `UserKnownHostsFile="${dir}/known_hosts" "${join(homedir(), '.ssh', 'known_hosts')}"`);
    assert.equal(sshPathArg('/a "b"\\c%d'), '"/a \\"b\\"\\\\c%%d"');
    assert.equal(sshPathArg('/a%b/cm-', '%C'), '"/a%%b/cm-%C"', 'les jetons ssh ne sont pas échappés');
    assert.equal(controlDirFor('/tmp/cm'), '/tmp/cm');
    const home = mkdtempSync('/tmp/h-');   // court exprès: le tmpdir de macOS fait déjà 48 caractères
    try {
      const cd = controlDirFor(`${dir}/ssh`, home);
      assert.equal(cd, join(home, '.ssh', 'syshub'), 'repli sur ~/.ssh/syshub');
      assert.ok(Buffer.byteLength(join(cd!, 'cm-' + 'x'.repeat(40))) + 17 < 104, 'la socket temporaire de ssh tient dans 104 octets');
      assert.equal(controlDirFor(`${dir}/ssh`, '/' + 'x'.repeat(80)), null, 'sinon: pas de multiplexage plutôt qu\'un échec');
    } finally { rmSync(home, { recursive: true, force: true }); }
    const t = new SshTransport({ controlDir: "/tmp/it's a dir", knownHosts: `${dir}/known_hosts` });
    const node = (host: string, port: number) => ({ id: 'n', host, ssh_port: port, user: 'agent', key: `${dir}/keys/n`, caps: [], max_parallel: 1 });
    const a = t.buildArgs(node('h', 22), 'health');
    assert.equal(a[a.indexOf('-i') + 1], `${dir}/keys/n`, '-i n\'est pas re-découpé par ssh: chemin brut');
    assert.ok(a.includes(`UserKnownHostsFile="${dir}/known_hosts" "${join(homedir(), '.ssh', 'known_hosts')}"`));
    // ssh lui-même résout les options (sans se connecter): une socket DIFFÉRENTE par machine, chemins intacts.
    const resolved = (args: string[]) => {
      const r = spawnSync('ssh', ['-G', ...args.slice(0, args.indexOf('--'))], { encoding: 'utf8' });
      if (r.error) return null;
      const get = (k: string) => r.stdout.split('\n').find(l => l.startsWith(k + ' '))?.slice(k.length + 1);
      return { cp: get('controlpath'), kh: get('userknownhostsfile') };
    };
    const r1 = resolved(a); const r2 = resolved(t.buildArgs(node('autre.lan', 2222), 'health'));
    if (r1 && r2) {
      assert.match(r1.cp!, /^\/tmp\/it's a dir\/cm-[0-9a-f]{40}$/, `ControlPath mal résolu: ${r1.cp}`);
      assert.notEqual(r1.cp, r2.cp, 'deux machines ne doivent jamais partager la même connexion');
      assert.equal(r1.kh, `${dir}/known_hosts ${join(homedir(), '.ssh', 'known_hosts')}`);
    }
  });
});

describe('validation des pipelines', () => {
  const ctx = { nodes: [{ id: 'n', caps: ['build', 'qa'], max_parallel: 1 }], roles: new Set(['build', 'qa']), scripts: new Set(['scan']) };
  const base = (extraEdges = '', extraSteps = '') => `name: p
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, role: build, node_cap: build, push: true }
  - { id: test, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json }
${extraSteps}edges:
  - { id: a, from: task, to: build }
  - { id: b, from: build, to: test }
${extraEdges}`;
  const errs = (y: string) => parsePipelineText(y, ctx).errors.join(' | ');
  const exampleYaml = readFileSync(new URL('../examples/brains/projects/demo/pipelines/feature-standard.yml', import.meta.url), 'utf8');

  it('accepte le pipeline d\'exemple et un pipeline simple', () => {
    assert.equal(errs(exampleYaml), ''); assert.equal(errs(base()), '');
  });
  it('refuse: ids inconnus, doublons, types, when mal placés, variables inconnues', () => {
    assert.match(errs(base('  - { id: c, from: test, to: nope }\n')), /to "nope" inconnu/);
    assert.match(errs(base('  - { id: a, from: test, to: build, max: 1 }\n')), /flèche en double/);
    assert.match(errs(base('  - { id: c, from: test, to: build, when: ok, max: 1 }\n')), /ok\/fix réservés aux portes/);
    assert.match(errs(base('  - { id: c, from: task, to: build, when: pass }\n')), /depuis une entrée|pass\/fail réservés/);
    assert.match(errs(base('  - { id: c, from: test, to: build, when: fail, max: 2, label: "{{secret}}" }\n')), /variable \{\{secret\}\} inconnue/);
    assert.match(errs(base('  - { id: c, from: test, to: build, when: fail, max: 2, label: "{{from.ghost.summary}}" }\n')), /étape inconnue/);
    assert.match(errs(base('', '  - { id: x, type: bidule }\n')), /type "bidule" inconnu/);
  });
  it('boucle sans max refusée, avec max acceptée', () => {
    assert.match(errs(base('  - { id: c, from: test, to: build, when: fail }\n')), /boucle sans max/);
    assert.equal(errs(base('  - { id: c, from: test, to: build, when: fail, max: 3 }\n')), '');
    assert.match(errs(base('  - { id: c, from: test, to: build, when: fail, max: 0 }\n')), /max entre 1 et 50/);
    assert.match(errs(base('  - { id: c, from: test, to: build, when: fail, max: 3, then: ignore }\n')), /then/);
  });
  it('capacités, rôles et scripts doivent exister; detach exige un push en amont; commandes limitées', () => {
    assert.match(errs(base().replace('node_cap: qa', 'node_cap: gpu')), /aucun nœud n'a la capacité "gpu"/);
    assert.match(errs(base().replace('role: qa', 'role: pirate')), /rôle "pirate" introuvable/);
    assert.match(errs(base('', '  - { id: s, type: script, script: rm, node_cap: qa }\n').concat('  - { from: test, to: s }\n')), /absent de la liste blanche/);
    assert.match(errs(base().replace('push: true', 'push: false')), /detach exige une étape en amont avec push/);
    assert.match(errs(base('', '  - { id: c, type: command, command: "rm -rf /" }\n')), /command doit être/);
  });
  it('étape inatteignable, entrée absente, verdict hors .hub/', () => {
    assert.match(errs(base('', '  - { id: orph, role: build, node_cap: build }\n')), /orph: inatteignable/);
    assert.match(errs(base().replace('{ id: task, type: input }', '{ id: task, role: build, node_cap: build }')), /au moins une étape de type input|inatteignable/);
    assert.match(errs(base().replace('.hub/verdict.json', '../../etc/passwd')), /verdict: attendu/);
  });
  it('avertit sur les outils très larges', () => {
    const v = parsePipelineText(base().replace('push: true', 'push: true, tools: ["Bash"]'), ctx);
    assert.match(v.warnings.join(' '), /très large/);
  });
  it('YAML invalide ou non-objet: erreur claire, pas d\'exception', () => {
    assert.match(errs('a: [unclosed'), /YAML invalide/); assert.match(errs('- 1\n- 2'), /objet|steps/);
    assert.ok(validatePipeline(null).errors.length);
  });
  it('patchYaml: modifie une flèche et les positions en gardant commentaires et le reste', () => {
    const src = `# commentaire en tête\n${base('  - { id: c, from: test, to: build, when: fail, max: 3, label: "avant" } # boucle\n')}`;
    const out = patchYaml(src, { edge: { id: 'c', set: { label: 'après', max: 5 } } });
    assert.match(out, /# commentaire en tête/); assert.match(out, /# boucle/);
    const v = parsePipelineText(out, ctx); assert.equal(v.errors.join(), '');
    const c = v.pipeline!.edges.find(e => e.id === 'c')!; assert.equal(c.label, 'après'); assert.equal(c.max, 5); assert.equal(c.when, 'fail');
    const out2 = patchYaml(out, { positions: { build: { x: 10.4, y: 20.6 } } });
    assert.deepEqual(parsePipelineText(out2, ctx).pipeline!.steps.find(s => s.id === 'build')!.ui, { x: 10, y: 21 });
    assert.match(out2, /# boucle/);
    const out3 = patchYaml(out2, { positions: { build: { x: 300, y: 40 } }, field: 'ui_live' });
    const b3 = parsePipelineText(out3, ctx).pipeline!.steps.find(s => s.id === 'build')!;
    assert.deepEqual(b3.ui_live, { x: 300, y: 40 }); assert.deepEqual(b3.ui, { x: 10, y: 21 }, 'les deux dispositions sont indépendantes');
    const cleared = patchYaml(out, { edge: { id: 'c', set: { label: '' } } });
    assert.equal(parsePipelineText(cleared, ctx).pipeline!.edges.find(e => e.id === 'c')!.label, undefined);
    assert.throws(() => patchYaml(src, { edge: { id: 'zzz', set: {} } }), /introuvable/);
  });
});

describe('Brains (nœuds, pipelines, recherche)', () => {
  it('nodes.yml: ids validés; pipelines: identifiants sûrs, lecture/écriture; index plein texte et liens', () => {
    const sb = buildSandbox();
    try {
      assert.equal(loadNodes(sb.brains)[0]!.id, 'dev');
      for (const bad of ['../x', 'a/b', 'demo/../../x.yml', 'demo/x.txt', '/etc/passwd'])
        assert.throws(() => readPipeline(sb.brains, bad), /invalide/, bad);
      assert.throws(() => writePipeline(sb.brains, '../evil/x.yml', 'a'), /invalide/);
      writePipeline(sb.brains, 'demo/nouveau.yml', 'name: x'); assert.equal(readPipeline(sb.brains, 'demo/nouveau.yml'), 'name: x');
      const db = new Db(':memory:');
      assert.ok(indexBrains(db, sb.brains) > 0);
      const hits = searchBrains(db, 'worktree');
      assert.ok(hits.length >= 1, JSON.stringify(hits));
      db.close();
    } finally { rmSync(sb.root, { recursive: true, force: true }); }
  });
});

describe('modèle exact d\'une session', () => {
  const line = (o: unknown) => parseLine(JSON.stringify(o));
  it('dit au démarrage, puis par les messages du fil principal; un sous-agent, un message synthétique ou un nom étrange ne le changent pas', () => {
    const m: Meta = { denials: [], rateLimited: false };
    metaFrom(line({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-5[1m]' }), m); assert.equal(m.model, 'claude-opus-5-5[1m]');
    metaFrom(line({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-haiku-5-5', content: [] } }), m);
    metaFrom(line({ type: 'assistant', message: { model: '<synthetic>', content: [] } }), m); assert.equal(m.model, 'claude-opus-5-5[1m]');
    metaFrom(line({ type: 'assistant', message: { model: 'claude-opus-4-8', content: [] } }), m); assert.equal(m.model, 'claude-opus-4-8', 'claude a changé de modèle en route');
  });
  it('les sessions d\'avant cette colonne la retrouvent dans leur premier événement', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-model-')); const path = join(dir, 'hub.sqlite');
    try {
      let db = new Db(path); db.raw.exec('ALTER TABLE runs DROP COLUMN model');
      const ev = (run: string, seq: number, type: string, json: string) => db.run('INSERT INTO run_events(run_id,seq,ts,type,json) VALUES(?,?,?,?,?)', run, seq, 1, type, json);
      for (const id of ['r_a', 'r_b', 'r_c']) db.run('INSERT INTO runs(id,task) VALUES(?,?)', id, '{}');
      ev('r_a', 1, 'raw', 'pas du JSON'); ev('r_a', 2, 'system/init', JSON.stringify({ model: 'claude-opus-5-5' })); ev('r_b', 1, 'system/init', '{coupé'); db.close();
      db = new Db(path); const of = (id: string) => db.get<{ model: string | null }>('SELECT model FROM runs WHERE id=?', id)!.model;
      assert.deepEqual([of('r_a'), of('r_b'), of('r_c')], ['claude-opus-5-5', null, null]);
      db.run(`UPDATE runs SET model=NULL WHERE id='r_a'`); db.close(); db = new Db(path); assert.equal(of('r_a'), null, 'une seule fois, à l\'ajout de la colonne'); db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
