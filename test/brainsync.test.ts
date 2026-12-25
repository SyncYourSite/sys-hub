// Les Brains suivent GitHub: le hub reprend ce qui y arrive (avance simple ou fusion, jamais de perte), envoie ses commits
// restés en attente, et synchronise les machines d'agents. Vrai dépôt distant (nu) dans le bac à sable, jamais GitHub.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitOut, makeHub, waitFor, type TestHub } from './helpers.ts';
import { publishBrains, pullBrains } from '../src/brainsgit.ts';
import { publishAgents, saveRole } from '../src/agents.ts';
import { listPipelines, listRoles } from '../src/brains.ts';
import { BrainsSync } from '../src/brainsync.ts';

const ID = [['user.name', 'test'], ['user.email', 'test@example.test'], ['commit.gpgsign', 'false']] as const;
const put = (dir: string, f: string, text: string) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); };

describe('Brains: le hub reprend ce qui arrive sur GitHub', () => {
  let t: TestHub; let b = ''; let remote = ''; let other = '';
  /** Quelqu'un ajoute des fichiers aux Brains depuis un autre poste. */
  const elsewhere = (files: Record<string, string>, msg: string) => {
    gitOut(other, 'pull', '-q', '--no-rebase', 'origin', 'main');
    for (const [f, x] of Object.entries(files)) put(other, f, x);
    gitOut(other, 'add', '-A'); gitOut(other, 'commit', '-q', '-m', msg); gitOut(other, 'push', '-q', 'origin', 'HEAD:main');
  };
  const onRemote = (f: string) => gitOut(remote, 'show', `main:${f}`);
  before(() => {
    t = makeHub({ start: false }); b = t.sb.brains; remote = join(t.sb.root, 'brains-origin.git'); other = join(t.sb.root, 'autre-poste');
    gitOut(t.sb.root, 'init', '-q', '--bare', '-b', 'main', remote); gitOut(b, 'init', '-q', '-b', 'main');
    for (const [k, v] of ID) gitOut(b, 'config', k, v);
    gitOut(b, 'add', '-A'); gitOut(b, 'commit', '-q', '-m', 'init'); gitOut(b, 'remote', 'add', 'origin', remote); gitOut(b, 'push', '-q', 'origin', 'HEAD:main');
    gitOut(t.sb.root, 'clone', '-q', remote, other); for (const [k, v] of ID) gitOut(other, 'config', k, v);
  });
  after(async () => { await t.close(); });

  it('un skill, un rôle et un workflow ajoutés ailleurs arrivent dans le hub, sans toucher à ce qui attend ta relecture', async () => {
    put(b, 'projects/demo/journal/2026-12-25-r_1.md', 'journal du hub, pas publié');                                   // nouveau, pas suivi
    writeFileSync(join(b, 'infra', 'nodes.yml'), `${readFileSync(join(b, 'infra', 'nodes.yml'), 'utf8')}\n# à relire\n`);   // modifié, pas publié
    elsewhere({ 'global/claude/library/perf/SKILL.md': '---\nname: perf\n---\n', 'global/claude/roles/perf-lead.md': '# Rôle: perf-lead\n',
      'global/pipelines/perf.yml': 'name: perf\nsteps:\n  - { id: task, type: input }\nedges: []\n' }, 'skill perf');
    assert.ok(!listRoles(b).has('perf-lead'));
    const r = await t.hub.brainsSync.pull();
    assert.equal(r.error, undefined); assert.equal(r.changed, true); assert.equal(r.files.length, 3);
    assert.ok(listRoles(b).has('perf-lead'), 'le rôle est là'); assert.ok(listPipelines(b).some(p => p.id === '_global/perf.yml'), 'le workflow aussi');
    assert.match(readFileSync(join(b, 'infra', 'nodes.yml'), 'utf8'), /# à relire/);
    assert.match(gitOut(b, 'status', '--porcelain'), /infra\/nodes\.yml[\s\S]*journal/, 'toujours à relire, rien n\'a été publié tout seul');
    assert.equal((await t.hub.brainsSync.pull()).changed, false, 'rien de neuf: rien à faire');
  });

  it('GitHub a avancé pendant que le hub publiait: l\'envoi passe quand même, avec les deux modifications', async () => {
    elsewhere({ 'global/claude/roles/sec-lead.md': '# Rôle: sec-lead\n' }, 'rôle sec-lead');
    put(b, 'projects/demo/context.md', '# Contexte\n');
    const p = await publishBrains(b, ['projects/demo/context.md'], 'contexte du projet demo');
    assert.deepEqual([p.pushed, p.error], [true, undefined]);
    assert.match(onRemote('projects/demo/context.md'), /# Contexte/); assert.match(onRemote('global/claude/roles/sec-lead.md'), /sec-lead/);
    elsewhere({ 'global/claude/roles/sec-fix.md': '# Rôle: sec-fix\n' }, 'rôle sec-fix');                                // la page « Agents & skills » publie par un autre chemin
    saveRole(b, 'relecteur', { instructions: '# Rôle: relecteur' }, { create: true });
    const a = await publishAgents(b, 'nouvel agent relecteur'); assert.deepEqual([a.pushed, a.error], [true, undefined]);
    assert.ok(listRoles(b).has('sec-fix')); assert.match(onRemote('global/claude/roles/relecteur.md'), /relecteur/);
  });

  it('commits du hub refusés par une version d\'avant: ils partent à la mise à jour suivante', async () => {
    put(b, 'projects/demo/notes.md', 'une note\n'); gitOut(b, 'add', 'projects/demo/notes.md'); gitOut(b, 'commit', '-q', '-m', 'note en attente', '--', 'projects/demo/notes.md');
    elsewhere({ 'README.md': 'Brains\n' }, 'readme');
    const r = await pullBrains(b);
    assert.deepEqual([r.error, r.changed, r.sent], [undefined, true, 1]);
    assert.match(onRemote('projects/demo/notes.md'), /une note/); assert.equal(r.head, gitOut(remote, 'rev-parse', 'main'));
  });

  it('même fichier changé des deux côtés: rien n\'est touché ni perdu, et l\'erreur nomme le fichier, une seule fois au journal', async () => {
    const said = () => t.hub.logs.query({ q: 'pas à jour avec GitHub', limit: 50 }).length;
    // modifié ici, pas publié
    elsewhere({ 'global/claude/roles/build.md': '# Rôle: build, vu de GitHub\n' }, 'build'); writeFileSync(join(b, 'global/claude/roles/build.md'), '# Rôle: build, vu du hub\n');
    const r1 = await t.hub.brainsSync.pull(); await t.hub.brainsSync.pull();
    assert.match(r1.error ?? '', /pas encore publié : global\/claude\/roles\/build\.md/); assert.equal(said(), 1);
    assert.equal(readFileSync(join(b, 'global/claude/roles/build.md'), 'utf8'), '# Rôle: build, vu du hub\n');
    // publié ici: vrai conflit, le commit du hub reste, la fusion est annulée proprement
    const p = await publishBrains(b, ['global/claude/roles/build.md'], 'build'); assert.equal(p.pushed, false); assert.match(p.error ?? '', /conflit entre le hub et GitHub dans global\/claude\/roles\/build\.md/);
    assert.equal(readFileSync(join(b, 'global/claude/roles/build.md'), 'utf8'), '# Rôle: build, vu du hub\n');
    assert.throws(() => gitOut(b, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'), 'aucune fusion laissée à moitié');
    assert.match(onRemote('global/claude/roles/build.md'), /vu de GitHub/);
    // réglé sur GitHub: tout repart
    elsewhere({ 'global/claude/roles/build.md': '# Rôle: build, vu du hub\n' }, 'accord'); const r2 = await t.hub.brainsSync.pull();
    assert.equal(r2.error, undefined); assert.equal(t.hub.brainsSync.error, null);
  });

  it('le hub vient de publier: une machine qui a déjà ce commit n\'est pas synchronisée pour rien; une en retard, si', async () => {
    let have = ''; const calls: string[] = [];
    const s = new BrainsSync({ brains: b, node: id => ({ id, caps: ['build'], max_parallel: 1 }), health: () => ({ brains_commit: have }), busy: () => false, reload: () => {},
      sync: async id => { calls.push(id); }, log: () => {} });
    await s.pull(); const before = s.head!; put(b, 'projects/demo/suite.md', 'suite\n');
    assert.equal((await publishBrains(b, ['projects/demo/suite.md'], 'suite')).pushed, true); const now = gitOut(remote, 'rev-parse', 'main'); assert.notEqual(now, before);
    have = now.slice(0, 7); await s.onHealth('m'); assert.deepEqual(calls, []); assert.equal(s.head, now);
    have = before.slice(0, 7); await s.onHealth('m'); assert.deepEqual(calls, ['m']);
  });

  it('hub arrêté pendant qu\'il lit GitHub: rien n\'est écrit dans sa base fermée', async () => {
    const seen: string[] = []; const s = new BrainsSync({ brains: b, node: () => undefined, health: () => null, busy: () => false, sync: async () => {},
      reload: () => { seen.push('reload'); }, log: (_n, _l, x) => { seen.push(x); } });
    elsewhere({ 'global/claude/roles/tard.md': '# Rôle: tard\n' }, 'pendant l\'arrêt');
    const p = s.pull(); await s.stop(); assert.equal((await p).changed, true, 'la fusion commencée va au bout');
    assert.deepEqual(seen, []); assert.equal((await s.pull()).changed, false, 'arrêté: plus de lecture');
  });

  it('sans dépôt distant, ou GitHub injoignable: jamais d\'exception', async () => {
    const bare = makeHub({ start: false }); try { assert.deepEqual(await pullBrains(bare.sb.brains), { changed: false, head: null, files: [] }); } finally { await bare.close(); }
    gitOut(b, 'remote', 'set-url', 'origin', join(t.sb.root, 'absent.git'));
    try { assert.match((await pullBrains(b)).error ?? '', /GitHub injoignable/); } finally { gitOut(b, 'remote', 'set-url', 'origin', remote); }
  });
});

describe('Brains: les machines suivent', () => {
  const H = 'a'.repeat(40);
  const make = (have: string | undefined, sync: () => Promise<unknown>, caps = ['build']) => {
    const calls: string[] = []; const logs: string[] = [];
    const s = new BrainsSync({ brains: '/nulle-part', node: id => ({ id, caps, max_parallel: 1 }), health: () => ({ brains_commit: have }), busy: () => false, reload: () => {},
      sync: async id => { calls.push(id); return sync(); }, log: (_n, level, text) => { logs.push(`${level} ${text}`); } });
    s.head = H; return { s, calls, logs };
  };
  it('en retard: synchronisée une fois; à jour, sans Brains ou VM Docker: laissée tranquille', async () => {
    const late = make('bbbbbbb', async () => {}); await Promise.all([late.s.onHealth('m'), late.s.onHealth('m')]); await waitFor(() => late.logs.length);
    assert.deepEqual(late.calls, ['m']); assert.match(late.logs[0]!, /info Brains à jour sur m \(aaaaaaa\)/);
    for (const x of [make('aaaaaaa', async () => {}), make('none', async () => {}), make(undefined, async () => {}), make('bbbbbbb', async () => {}, ['docker'])]) { await x.s.onHealth('m'); assert.deepEqual(x.calls, []); }
  });
  it('échec: dit dans le journal, réessayé plus tard, et tout de suite si GitHub avance encore', async () => {
    const x = make('bbbbbbb', async () => { throw new Error('Brains pas synchronisés sur m : panne'); });
    await x.s.onHealth('m'); await waitFor(() => x.logs.length); assert.match(x.logs[0]!, /warn .*panne/);
    await x.s.onHealth('m'); assert.equal(x.calls.length, 1, 'pas de nouvel essai à chaque contrôle');
    x.s.head = 'c'.repeat(40); await x.s.onHealth('m'); assert.equal(x.calls.length, 2);
  });
  it('sur une vraie machine de test: sync raté = erreur, jamais « Synchronisé »', async () => {
    const t = makeHub({ start: false });
    try {
      assert.equal((await t.hub.runs.sync('dev')).fetch, 'ok');
      const real = t.hub.transport.exec.bind(t.hub.transport);
      t.hub.transport.exec = async (n, c, i) => c === 'sync' ? { code: 1, stdout: '', stderr: 'comm: file 2 is not in sorted order\n' } : real(n, c, i);
      await assert.rejects(t.hub.runs.sync('dev'), /pas synchronisés sur dev : comm: file 2/);
      t.hub.transport.exec = async (n, c, i) => c === 'sync' ? { code: 0, stdout: '{"brains_commit":"abc","fetch":"ko"}\n', stderr: '' } : real(n, c, i);
      await assert.rejects(t.hub.runs.sync('dev'), /n'arrive pas à lire le dépôt des Brains/);
    } finally { await t.close(); }
  });
});

describe('contrôles de santé qui se croisent', () => {
  it('une réponse partie avant ne remet pas en ligne un serveur tombé depuis, ni l\'inverse', async () => {
    const t = makeHub({ start: false }); const state = () => t.hub.db.get<{ state: string }>('SELECT state FROM nodes WHERE id=?', 'dev')?.state;
    try {
      await t.hub.runs.health('dev'); assert.equal(state(), 'ok');
      const real = t.hub.transport.exec.bind(t.hub.transport); let slow: () => void = () => {}; let mode = '';
      t.hub.transport.exec = async (n, c, i) => {
        const m = mode; if (m === 'lent' || m === 'lent puis panne') await new Promise<void>(r => { slow = r; });
        if (m.endsWith('panne')) throw new Error('ssh: Connection refused'); return real(n, c, i);
      };
      mode = 'lent'; const old = t.hub.runs.health('dev'); mode = 'panne'; await assert.rejects(t.hub.runs.health('dev')); assert.equal(state(), 'down');
      slow(); assert.ok((await old).claude_version); assert.equal(state(), 'down', 'la vieille réponse est ignorée');
      mode = ''; await t.hub.runs.health('dev'); assert.equal(state(), 'ok', 'un contrôle plus récent le remet en ligne');
      mode = 'lent puis panne'; const late = t.hub.runs.health('dev'); mode = ''; await t.hub.runs.health('dev');
      slow(); await assert.rejects(late); assert.equal(state(), 'ok', 'un vieux délai dépassé ne le fait pas passer hors ligne');
    } finally { await t.close(); }
  });
});
