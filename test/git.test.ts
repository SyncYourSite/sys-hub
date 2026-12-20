import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { makeHub, settle, waitFor, agentTask, gitOut, branchExists, sleep, type TestHub } from './helpers.ts';
import { parseGraph, parseDiff, GitView, okBranch } from '../src/gitview.ts';
import { assertCommand, type ExecResult, type Transport } from '../src/transport.ts';
import { createServerFor } from '../src/server.ts';
import { buildSandbox, type Sandbox } from '../src/sandbox.ts';
import { loadNodes } from '../src/brains.ts';
import { Db } from '../src/db.ts';
import type { NodeConf, RunRow } from '../src/types.ts';

// Git d'un projet vu du hub: sorties de git.sh, liste blanche, GitView (faux transport puis vrai nœud local),
// scripts de nœud, API. Un comportement faux connu = test « todo » (BUG: …) qui décrit le bon comportement.

const T = (...f: (string | number)[]) => f.join('\t');
const SHA = (c: string) => c.repeat(40);
const isAncestor = (cwd: string, a: string, b: string) => { try { gitOut(cwd, 'merge-base', '--is-ancestor', a, b); return true; } catch { return false; } };
const fakeRun = (o: Partial<RunRow>): RunRow => ({ id: 'r_abcdef123456', node_id: 'dev1', state: 'done', repo: 'demo', branch: 'feat/x', ...o }) as RunRow;
const ghLogin = (sb: Sandbox) => { mkdirSync(join(sb.stubState, 'gh'), { recursive: true }); writeFileSync(join(sb.stubState, 'gh', 'hosts'), 'token'); };
/** git avec une identité (commits faits par le test dans le dépôt « seed », hors des serveurs). */
const gitAs = (cwd: string, extra: Record<string, string>, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'hub-test', GIT_AUTHOR_EMAIL: 'hub@example.test', GIT_COMMITTER_NAME: 'hub-test', GIT_COMMITTER_EMAIL: 'hub@example.test', ...extra } }).toString().trim();
const gitId = (cwd: string, ...a: string[]) => gitAs(cwd, {}, ...a);

describe('parseGraph / parseDiff (sorties de git.sh fabriquées)', () => {
  const GRAPH = [
    '#warn fetch impossible: branches distantes peut-être pas à jour',
    '#base origin/main',
    '#branches',
    T('refs/remotes/origin/feat/a', SHA('b'), 1700000300, '', 'version poussée'),
    T('refs/heads/feat/a', SHA('a'), 1700000200, '[ahead 2, behind 1]', 'travail local'),
    T('refs/heads/main', SHA('m'), 1700000100, '', 'init'),
    T('refs/remotes/origin/main', SHA('m'), 1700000100, '', 'init'),
    T('refs/remotes/origin/HEAD', SHA('m'), 1700000100, '', 'init'),
    T('refs/remotes/origin/feat/b', SHA('c'), 1700000400, '', 'seulement sur origin'),
    T('refs/heads/fix/c', SHA('d'), 1700000050, '[behind 3]', 'sujet\tavec tabulation'),
    T('refs/heads/vieille', SHA('e'), 1700000010, '[gone]', 'distante supprimée'),
    T('refs/remotes/upstream/x', SHA('f'), 1700000500, '', 'autre remote'),
    '#commits',
    T(SHA('3'), `${SHA('1')} ${SHA('2')}`, 'Alice', 1700000300, 'Merge branch feat/a'),
    T(SHA('2'), SHA('0'), 'Bob', 1700000200, 'feat: a'),
    T(SHA('1'), SHA('0'), 'Alice', 1700000100, 'fix\tb'),
    T(SHA('0'), '', 'hub-test', 1700000000, 'init'),
    '',
  ].join('\n');

  it('locale + origin = une seule entrée, la copie locale prime même listée après origin', () => {
    const g = parseGraph(GRAPH);
    assert.deepEqual(g.branches.map(b => b.name), ['main', 'feat/b', 'feat/a', 'fix/c', 'vieille'], 'base en tête puis la plus récente; HEAD et autres remotes ignorés');
    assert.deepEqual(g.branches.find(b => b.name === 'feat/a'), { name: 'feat/a', local: true, remote: true, sha: SHA('a'), at: 1700000200 * 1000, subject: 'travail local', ahead: 2, behind: 1, base: false, remoteSha: SHA('b') });
    assert.deepEqual(g.branches.find(b => b.name === 'feat/b'), { name: 'feat/b', local: false, remote: true, sha: SHA('c'), at: 1700000400 * 1000, subject: 'seulement sur origin', ahead: 0, behind: 0, base: false, remoteSha: SHA('c') });
    assert.equal(g.branches.find(b => b.name === 'fix/c')!.remoteSha, undefined, 'pas sur origin: pas de position distante');
    const m = g.branches[0]!;
    assert.deepEqual([m.local, m.remote, m.base, m.sha], [true, true, true, SHA('m')]);
    assert.equal(g.branches.find(b => b.name === 'fix/c')!.subject, 'sujet\tavec tabulation');
  });

  it('avance / retard: [ahead 2, behind 1], [behind 3], [gone], vide', () => {
    const ab = Object.fromEntries(parseGraph(GRAPH).branches.map(b => [b.name, [b.ahead, b.behind]]));
    assert.deepEqual(ab, { main: [0, 0], 'feat/b': [0, 0], 'feat/a': [2, 1], 'fix/c': [0, 3], vieille: [0, 0] });
  });

  it('#warn gardé; #base origin/master → master est la base; sans #base → origin/main', () => {
    const g = parseGraph(GRAPH);
    assert.equal(g.warn, 'fetch impossible: branches distantes peut-être pas à jour'); assert.equal(g.base, 'origin/main');
    const m = parseGraph(['#base origin/master', '#branches', T('refs/heads/main', SHA('1'), 20, '', 'x'), T('refs/heads/master', SHA('2'), 10, '', 'y'), '#commits', ''].join('\n'));
    assert.equal(m.warn, null); assert.equal(m.base, 'origin/master');
    assert.deepEqual(m.branches.map(b => [b.name, b.base]), [['master', true], ['main', false]]);
    const d = parseGraph(['#branches', T('refs/heads/main', SHA('1'), 20, '', 'x'), ''].join('\n'));
    assert.equal(d.base, 'origin/main'); assert.equal(d.branches[0]!.base, true);
  });

  it('commits: fusion à plusieurs parents, racine sans parent, sujet avec tabulation', () => {
    const c = parseGraph(GRAPH).commits;
    assert.equal(c.length, 4);
    // sortie d'un ancien git.sh (sans « #unpushed »): aucune branche d'origin listée n'atteint ces commits
    assert.deepEqual(c[0], { sha: SHA('3'), parents: [SHA('1'), SHA('2')], author: 'Alice', at: 1700000300 * 1000, subject: 'Merge branch feat/a', pushed: false });
    assert.deepEqual(c[1]!.parents, [SHA('0')]); assert.equal(c[2]!.subject, 'fix\tb'); assert.deepEqual(c[3]!.parents, []);
  });

  it('#unpushed: chaque commit poussé ou non; #fetched et des lignes inconnues après les commits ne gênent pas', () => {
    const out = ['#fetched 1700000500', '#base origin/main', '#branches',
      T('refs/heads/main', SHA('1'), 1700000100, '', 'init'), T('refs/remotes/origin/main', SHA('1'), 1700000100, '', 'init'),
      T('refs/heads/feat/a', SHA('a'), 1700000300, '[ahead 1]', 'local'), T('refs/remotes/origin/feat/a', SHA('b'), 1700000200, '', 'poussé'),
      T('refs/heads/hub/x', SHA('c'), 1700000250, '[ahead 1]', 'jamais poussé'),
      '#commits',
      T(SHA('a'), SHA('b'), 'Alice', 1700000300, 'local'), T(SHA('c'), SHA('1'), 'Bob', 1700000250, 'jamais poussé'),
      T(SHA('b'), SHA('1'), 'Alice', 1700000200, 'poussé'), T(SHA('1'), '', 'hub-test', 1700000100, 'init'),
      '#unpushed', SHA('a'), SHA('c'), 'pas-un-sha', '#plus-tard', 'x\ty', ''].join('\n');
    const g = parseGraph(out);
    assert.deepEqual(g.commits.map(c => [c.subject, c.pushed]), [['local', false], ['jamais poussé', false], ['poussé', true], ['init', true]]);
    assert.equal(g.warn, null);
    assert.deepEqual(g.branches.map(b => [b.name, b.local, b.remote, b.ahead, b.behind, b.remoteSha ?? null]),
      [['main', true, true, 0, 0, SHA('1')], ['feat/a', true, true, 1, 0, SHA('b')], ['hub/x', true, false, 1, 0, null]]);
    assert.ok(g.commits.every(c => !('nodes' in c)) && g.branches.every(b => !('node' in b)), 'le serveur est mis par GitView, pas par parseGraph');
  });

  it('#unpushed et la fenêtre se corrigent: un commit atteint par une branche d\'origin listée, ou que git dit poussé, est poussé', () => {
    // git rev-list --not se trompe quand les dates ne suivent pas l'histoire (« init » daté après ses descendants): il le
    // donne pas poussé alors que origin/main l'atteint. Et une branche d'origin hors des 60 listées (pas dans #branches):
    // la fenêtre seule croirait « vieux » pas poussé, git sait qu'il l'est.
    const out = ['#base origin/main', '#branches',
      T('refs/heads/main', SHA('1'), 90, '[behind 1]', 'init'), T('refs/remotes/origin/main', SHA('2'), 10, '', 'suite'),
      T('refs/heads/hub/x', SHA('c'), 50, '[ahead 1]', 'jamais poussé'), '#commits',
      T(SHA('c'), SHA('2'), 'B', 50, 'jamais poussé'), T(SHA('9'), SHA('2'), 'B', 40, 'vieux'), T(SHA('2'), SHA('1'), 'A', 10, 'suite'), T(SHA('1'), '', 'A', 90, 'init'),
      '#unpushed', SHA('c'), SHA('1'), ''].join('\n');
    assert.deepEqual(parseGraph(out).commits.map(c => [c.subject, c.pushed]), [['jamais poussé', false], ['vieux', true], ['suite', true], ['init', true]]);
  });

  it('↑n d\'une branche absente d\'origin compté comme les commits de l\'arbre (dates en désordre: git compte en trop)', () => {
    // origin/main: « init du jour » (daté maintenant) puis deux commits datés un an plus tôt; hub/z part du main du serveur
    // (resté à « init du jour ») avec un commit. git dit [ahead 2] (il s'arrête trop tôt), un seul n'est pas sur origin
    const out = ['#fetched 1700000900', '#base origin/main', '#branches',
      T('refs/heads/main', SHA('1'), 900, '[behind 2]', 'init du jour'), T('refs/remotes/origin/main', SHA('3'), 20, '', 'vieux 2'),
      T('refs/heads/hub/z', SHA('f'), 950, '[ahead 2]', 'Z'), '#commits',
      T(SHA('f'), SHA('1'), 'B', 950, 'Z'), T(SHA('3'), SHA('2'), 'A', 20, 'vieux 2'), T(SHA('2'), SHA('1'), 'A', 10, 'vieux 1'), T(SHA('1'), '', 'A', 900, 'init du jour'),
      '#unpushed', SHA('f'), SHA('1'), ''].join('\n');
    const g = parseGraph(out);
    assert.deepEqual(g.commits.filter(c => !c.pushed).map(c => c.subject), ['Z']);
    assert.deepEqual(g.branches.map(b => [b.name, b.ahead, b.behind]), [['main', 0, 2], ['hub/z', 1, 0]], '↑1 comme les rangées');
    // ses commits au-delà de l'arbre lu (un parent hors des 160, que git dit pas encore poussé): le compte de git reste
    const far = ['#base origin/main', '#branches', T('refs/remotes/origin/main', SHA('1'), 10, '', 'init'), T('refs/heads/hub/y', SHA('e'), 50, '[ahead 7]', 'Y'), '#commits',
      T(SHA('e'), SHA('d'), 'B', 50, 'Y'), T(SHA('1'), '', 'A', 10, 'init'), '#unpushed', SHA('e'), SHA('d'), ''].join('\n');
    assert.equal(parseGraph(far).branches.find(b => b.name === 'hub/y')!.ahead, 7);
    // parent hors de l'arbre que git ne dit pas « pas encore poussé »: il est sur origin, le compte de l'arbre est exact
    assert.equal(parseGraph(far.replace(`#unpushed\n${SHA('e')}\n${SHA('d')}`, `#unpushed\n${SHA('e')}`).replace('[ahead 7]', '[ahead 3]')).branches.find(b => b.name === 'hub/y')!.ahead, 1);
  });

  it('#unpushed coupé à 500 (git.sh sans #origin): les commits de l\'arbre absents de la liste restent « pas encore poussés », ↑n gardé', () => {
    // la liste garde les 500 plus récents par date (feat/b); les 3 commits de feat/a, plus vieux, n'y sont pas: ce n'est
    // pas qu'ils sont poussés. Le hub les disait sur origin et ramenait feat/a à ↑0 (le « Pousser » sous-comptait)
    const fill = Array.from({ length: 499 }, (_, i) => `e${i.toString(16).padStart(39, '0')}`);
    const out = ['#base origin/main', '#branches', T('refs/heads/main', SHA('1'), 10, '', 'init'), T('refs/remotes/origin/main', SHA('1'), 10, '', 'init'),
      T('refs/heads/feat/b', SHA('b'), 90, '[ahead 600]', 'B'), T('refs/heads/feat/a', SHA('a'), 40, '[ahead 3]', 'A 3'), '#commits',
      T(SHA('b'), SHA('9'), 'B', 90, 'B'), T(SHA('a'), SHA('5'), 'A', 40, 'A 3'), T(SHA('5'), SHA('4'), 'A', 30, 'A 2'), T(SHA('4'), SHA('1'), 'A', 20, 'A 1'), T(SHA('1'), '', 'A', 10, 'init'),
      '#unpushed', SHA('b'), ...fill, ''].join('\n');
    const g = parseGraph(out);
    assert.deepEqual(g.commits.map(c => [c.subject, c.pushed]), [['B', false], ['A 3', false], ['A 2', false], ['A 1', false], ['init', true]]);
    assert.deepEqual(g.branches.map(b => [b.name, b.ahead]), [['main', 0], ['feat/b', 600], ['feat/a', 3]], 'le compte de git, que l\'arbre confirme');
    // la même liste complète (moins de 500): elle fait foi, un commit qu'elle ne donne pas est poussé (dates en désordre)
    const done = parseGraph(out.replace(`${fill.join('\n')}\n`, `${SHA('a')}\n${SHA('5')}\n`));
    assert.deepEqual(done.commits.map(c => [c.subject, c.pushed]), [['B', false], ['A 3', false], ['A 2', false], ['A 1', true], ['init', true]]);
  });

  it('#origin (toutes les branches d\'origin de l\'arbre): la fenêtre est exacte, ni la liste coupée ni les 60 noms ne la trompent', () => {
    // origin/vieille au-delà des 60 branches listées pointe sur « vieux »; #unpushed est plein (500) sans « A 1 » et donne
    // « init » (dates en désordre: git compte en trop). Avec #origin, rien de cela ne compte
    const fill = Array.from({ length: 498 }, (_, i) => `e${i.toString(16).padStart(39, '0')}`);
    const out = ['#base origin/main', '#branches', T('refs/heads/main', SHA('1'), 10, '', 'init'), T('refs/remotes/origin/main', SHA('1'), 10, '', 'init'),
      T('refs/heads/feat/a', SHA('a'), 40, '[ahead 2]', 'A 2'), '#commits',
      T(SHA('a'), SHA('4'), 'A', 40, 'A 2'), T(SHA('9'), SHA('1'), 'B', 35, 'vieux'), T(SHA('4'), SHA('1'), 'A', 20, 'A 1'), T(SHA('1'), '', 'A', 10, 'init'),
      '#origin', SHA('1'), SHA('9'), 'pas-un-sha', '#unpushed', SHA('a'), SHA('1'), ...fill, ''].join('\n');
    const g = parseGraph(out);
    assert.deepEqual(g.commits.map(c => [c.subject, c.pushed]), [['A 2', false], ['vieux', true], ['A 1', false], ['init', true]]);
    assert.equal(g.branches.find(b => b.name === 'feat/a')!.ahead, 2);
    // sans #origin (git.sh du tour d'avant), liste pleine: la fenêtre seule, qui ne voit pas origin/vieille (en trop, jamais en moins)
    assert.deepEqual(parseGraph(out.replace(/#origin\n[^#]*/, '')).commits.map(c => [c.subject, c.pushed]), [['A 2', false], ['vieux', false], ['A 1', false], ['init', true]]);
  });

  it('↑n / ↓n d\'une branche qui est sur origin recomptés dans l\'arbre (dates en désordre: git compte en trop), jamais à la hausse', () => {
    // origin/main: « init » puis r1..r3 datés un an plus tôt; le main du serveur reste à « init » (git: [behind 4], 3 en
    // vrai). hub/w: W1 poussé (sur r3); la copie locale: Wb (sur « init ») puis la fusion de W1. git: [ahead 3] (il prend
    // « init » pour un commit de la branche), 2 en vrai: la fusion et Wb, les deux rangées « pas encore poussé »
    const out = ['#fetched 1700000900', '#base origin/main', '#branches',
      T('refs/heads/main', SHA('1'), 900, '[behind 4]', 'init'), T('refs/remotes/origin/main', SHA('4'), 13, '', 'r3'),
      T('refs/heads/hub/w', SHA('m'), 990, '[ahead 3]', 'fusion'), T('refs/remotes/origin/hub/w', SHA('w'), 960, '', 'W1'),
      T('refs/heads/hub/loin', SHA('f'), 980, '[ahead 7, behind 1]', 'F'), T('refs/remotes/origin/hub/loin', SHA('6'), 970, '', 'G'), '#commits',
      T(SHA('m'), `${SHA('b')} ${SHA('w')}`, 'B', 990, 'fusion'), T(SHA('f'), SHA('e'), 'B', 980, 'F'), T(SHA('6'), SHA('1'), 'A', 970, 'G'),
      T(SHA('b'), SHA('1'), 'B', 930, 'Wb'), T(SHA('w'), SHA('4'), 'A', 960, 'W1'),
      T(SHA('4'), SHA('3'), 'A', 13, 'r3'), T(SHA('3'), SHA('2'), 'A', 12, 'r2'), T(SHA('2'), SHA('1'), 'A', 11, 'r1'), T(SHA('1'), '', 'A', 900, 'init'),
      '#origin', SHA('4'), SHA('w'), SHA('6'), '#unpushed', SHA('m'), SHA('b'), SHA('f'), SHA('e'), SHA('1'), ''].join('\n');
    const g = parseGraph(out); const ab = Object.fromEntries(g.branches.map(b => [b.name, [b.ahead, b.behind]]));
    assert.deepEqual(g.commits.filter(c => !c.pushed).map(c => c.subject), ['fusion', 'F', 'Wb']);
    assert.deepEqual(ab['hub/w'], [2, 0], '↑2 comme les rangées');
    assert.deepEqual(ab.main, [0, 3], 'r1..r3: ↓3');
    // hub/loin: sa ligne sort de l'arbre (le parent de F est au-delà des 160): son avance reste celle de git; son retard,
    // que l'arbre compterait plus haut que git, aussi (jamais à la hausse)
    assert.deepEqual(ab['hub/loin'], [7, 1]);
    // git.sh sans #unpushed (suivi réglé, pas origin/<même nom>): ses comptes tels quels
    const old = parseGraph(out.replace(/#origin\n[\s\S]*$/, ''));
    assert.deepEqual(Object.fromEntries(old.branches.map(b => [b.name, [b.ahead, b.behind]]))['hub/w'], [3, 0]);
  });

  it('ancien git.sh (sans #unpushed): poussé = atteint depuis une branche d\'origin listée', () => {
    const out = ['#base origin/main', '#branches',
      T('refs/heads/feat/a', SHA('a'), 30, '[ahead 1]', 'local'), T('refs/remotes/origin/feat/a', SHA('b'), 20, '', 'poussé'),
      T('refs/remotes/origin/main', SHA('1'), 10, '', 'init'), '#commits',
      T(SHA('a'), SHA('b'), 'A', 30, 'local'), T(SHA('b'), SHA('1'), 'A', 20, 'poussé'), T(SHA('1'), '', 'A', 10, 'init'), ''].join('\n');
    assert.deepEqual(parseGraph(out).commits.map(c => [c.subject, c.pushed]), [['local', false], ['poussé', true], ['init', true]]);
  });

  it('parseDiff: intervalle, fichiers (+/−), binaire sans compte, chemin avec espace, patch', () => {
    const d = parseDiff(['#range 1a2b3c4..5d6e7f8', '#files', T(3, 1, 'src/app.ts'), T('-', '-', 'logo.png'), T(0, 2, 'docs/mon fichier.md'), '#patch', 'diff --git a/src/app.ts b/src/app.ts', '+ligne', ''].join('\n'));
    assert.equal(d.range, '1a2b3c4..5d6e7f8');
    assert.deepEqual(d.files, [{ path: 'src/app.ts', add: 3, del: 1 }, { path: 'logo.png', add: null, del: null }, { path: 'docs/mon fichier.md', add: 0, del: 2 }]);
    assert.equal(d.patch, 'diff --git a/src/app.ts b/src/app.ts\n+ligne\n'); assert.equal(d.truncated, false);
  });

  it('parseDiff: diff vide, sortie sans patch, patch coupé à 600 000', () => {
    assert.deepEqual(parseDiff('#range a1..a1\n#files\n#patch\n'), { range: 'a1..a1', files: [], patch: '', truncated: false });
    assert.deepEqual(parseDiff('#range a1..b2\n#files\n1\t0\ta.txt\n'), { range: 'a1..b2', files: [{ path: 'a.txt', add: 1, del: 0 }], patch: '', truncated: false });
    assert.equal(parseDiff(`#range a..b\n#files\n1\t0\tx\n#patch\n${'x'.repeat(600_000)}`).truncated, true);
    assert.equal(parseDiff(`#range a..b\n#files\n1\t0\tx\n#patch\n${'x'.repeat(599_999)}`).truncated, false);
  });

  it('parseDiff: le « #cut » de git.sh fait foi (patch pas en UTF-8: plus long une fois décodé, mais complet)', () => {
    const latin1 = '\uFFFD'.repeat(210_000);     // octets Latin-1 décodés en UTF-8: 630 000 octets une fois réencodés
    assert.equal(parseDiff(`#range a..b\n#cut 0\n#files\n1\t0\tx\n#patch\n${latin1}`).truncated, false);
    assert.equal(parseDiff('#range a..b\n#cut 1\n#files\n1\t0\tx\n#patch\n+x\n').truncated, true);
    assert.deepEqual(parseDiff('#range a..b\n#cut 0\n#files\n1\t0\tx\n#patch\n+x\n'), { range: 'a..b', files: [{ path: 'x', add: 1, del: 0 }], patch: '+x\n', truncated: false });
  });

  it('parseDiff: coupe comptée en octets (patch accentué, caractère coupé en deux) et au-delà de 400 fichiers', () => {
    const P = '#range a..b\n#files\n1\t0\tx\n#patch\n';
    assert.equal(parseDiff(P + 'é'.repeat(300_000)).truncated, true, '600 000 octets mais 300 000 caractères');
    assert.equal(parseDiff(P + 'é'.repeat(299_999) + 'x').truncated, false, '599 999 octets');
    const cutMid = Buffer.concat([Buffer.from(P), Buffer.from('é'.repeat(300_000)).subarray(0, 599_999)]).toString('utf8');
    assert.equal(parseDiff(cutMid).truncated, true, 'coupé par « head -c » au milieu d\'un « é »');
    const files = (n: number) => Array.from({ length: n }, (_, i) => T(1, 0, `f${i}.txt`)).join('\n');
    const d = parseDiff(`#range a..b\n#files\n${files(401)}\n#patch\n+x\n`);
    assert.equal(d.files.length, 400); assert.equal(d.truncated, true, 'git.sh envoie 401 lignes quand la liste est coupée');
    assert.equal(parseDiff(`#range a..b\n#files\n${files(400)}\n#patch\n+x\n`).truncated, false);
  });

  it('okBranch: refuse ce qui masquerait une référence (origin/…, refs/…, remotes/…, HEAD); noms courants acceptés', () => {
    for (const b of ['origin/main', 'origin/feat/x', 'refs/heads/x', 'remotes/origin/main', 'HEAD', 'feat/HEAD', 'HEAD/x', 'a/HEAD/b']) assert.equal(okBranch(b), false, b);
    for (const b of ['feat/x', 'fix/demo-2-ecran', 'hub/abc123', 'main', 'feat/HEADER', 'origine/x', 'my-origin/x', 'feat/origin/x']) assert.equal(okBranch(b), true, b);
  });
});

describe('liste blanche du hub (assertCommand)', () => {
  it('accepte les commandes Git du projet et commit <run>', () => {
    for (const c of ['git-graph demo', 'git-diff demo feat/a-b', 'git-branch demo feat/demo-1-ecran', 'git-push demo hub/1a2b3c4d', 'git-pr demo feat/x.y_z', 'commit r_abcdef123456'])
      assert.doesNotThrow(() => assertCommand(c), c);
  });
  it('refuse traversée, « .. », arguments en trop ou en moins, caractères de shell', () => {
    // dernier argument facultatif: la branche de base (« git-graph demo v3 », « git-pr demo feat/x v3 »), jamais deux
    for (const c of ['git-diff demo ../x', 'git-pr demo a..b', 'git-graph demo a b', 'git-branch demo a;b', 'git-diff demo', 'git-diff demo -x', 'git-push demo a b c',
      'git-diff demo a ../b', 'git-pr demo a origin/main', 'git-pr demo a HEAD', 'git-branch demo a b;c', 'git-branches demo x', 'git-branches ../x',
      'git-diff ../demo main', 'git-log demo', 'git-pr demo feat/$(id)', 'git-branch demo a|b', 'commit r_ab', 'commit r_abcdef123456 extra',
      'git-branch demo origin/main', 'git-diff demo refs/heads/x', 'git-push demo remotes/origin/x', 'git-pr demo feat/HEAD', 'git-diff demo HEAD'])
      assert.throws(() => assertCommand(c), /commande refusée par le hub/, c);
    for (const c of ['git-diff demo feat/HEADER', 'git-branch demo origine/x', 'git-push demo feat/origin/x', 'git-graph demo v3', 'git-pr demo feat/x v3', 'git-diff demo feat/x release/2.0', 'git-branches demo'])
      assert.doesNotThrow(() => assertCommand(c), c);
  });
});

/** Faux transport: note chaque commande (validée par la liste blanche); la réponse est prise à l'appel, rendue après un délai.
 *  reply et delay reçoivent aussi le serveur (plusieurs serveurs DEV répondent chacun leur arbre). */
class FakeTransport implements Transport {
  calls: { node: string; cmd: string; stdin?: string }[] = [];
  reply: (cmd: string, node: string) => ExecResult = () => ({ code: 0, stdout: '', stderr: '' });
  delay: (cmd: string, node: string) => number = () => 5;
  async exec(node: NodeConf, command: string, stdin?: string): Promise<ExecResult> {
    assertCommand(command);
    this.calls.push({ node: node.id, cmd: command, stdin });
    const r = this.reply(command, node.id);
    await sleep(this.delay(command, node.id));
    return r;
  }
}

describe('GitView (faux transport): serveur de référence, commandes, erreurs, cache', () => {
  const NODES: NodeConf[] = [{ id: 'vm', caps: ['docker'], max_parallel: 1 }, { id: 'qa1', caps: ['qa'], max_parallel: 1 }, { id: 'dev1', caps: ['build'], max_parallel: 1 }, { id: 'dev2', caps: ['build'], max_parallel: 1 }];
  let db: Db; let tr: FakeTransport; let gv: GitView; let pref: string[] = []; let nodes: NodeConf[] = NODES; let logs: string[] = [];
  const health = (repos: Record<string, Record<string, string>>) => { for (const n of NODES) db.run('INSERT OR REPLACE INTO nodes(id, last_health) VALUES(?, ?)', n.id, JSON.stringify({ repos: repos[n.id] ?? {} })); };
  const fresh = () => { tr = new FakeTransport(); pref = ['dev1', 'dev2']; nodes = NODES; logs = []; gv = new GitView({ transport: tr, nodes: () => nodes, db, log: m => { logs.push(m); }, devServers: () => pref }); };
  before(() => { db = new Db(':memory:'); });
  after(() => db.close());

  it('référence: un DEV qui a le dépôt, sinon un serveur qui l\'a, sinon le premier DEV; jamais la VM Docker', () => {
    fresh();
    health({ qa1: { demo: 'ok' }, dev2: { demo: 'ok' } }); assert.equal(gv.nodeFor('demo').id, 'dev2');
    health({ qa1: { demo: 'ok' }, dev1: { demo: 'ko' } }); assert.equal(gv.nodeFor('demo').id, 'qa1');
    health({}); assert.equal(gv.nodeFor('demo').id, 'dev1');
    pref = []; assert.equal(gv.nodeFor('demo').id, 'qa1', 'sans DEV réglé: le premier serveur d\'agents');
    assert.throws(() => gv.nodeFor('../x'), /projet invalide/);
    nodes = [NODES[0]!]; assert.throws(() => gv.nodeFor('demo'), /aucun serveur d'agents/);
  });

  it('commandes fixes au serveur de référence (commit: au serveur de la session), stdin compris', async () => {
    fresh(); health({ dev1: { demo: 'ok' } });
    tr.reply = c => c.startsWith('git-pr') ? { code: 0, stdout: 'Creating pull request for feat/x into main\n\nhttps://github.com/o/demo/pull/42\n', stderr: '' }
      : c.startsWith('git-diff') ? { code: 0, stdout: '#range a1..b2\n#files\n1\t0\tx.txt\n#patch\n+x\n', stderr: '' }
      : c.startsWith('commit') ? { code: 0, stdout: 'bruit\n{"committed":true,"sha":"abc1234"}\n', stderr: '' }
      : { code: 0, stdout: '', stderr: '' };
    assert.deepEqual(await gv.createBranch('demo', 'feat/x'), { node: 'dev1', branch: 'feat/x' });
    assert.deepEqual(await gv.push('demo', 'feat/x'), { node: 'dev1', branch: 'feat/x', pushed: true });
    assert.deepEqual(await gv.diff('demo', 'feat/x'), { node: 'dev1', branch: 'feat/x', range: 'a1..b2', files: [{ path: 'x.txt', add: 1, del: 0 }], patch: '+x\n', truncated: false });
    assert.deepEqual(await gv.pr('demo', 'feat/x', '  Titre \n sur deux   lignes ', 'é'.repeat(20_000)), { node: 'dev1', branch: 'feat/x', url: 'https://github.com/o/demo/pull/42' });
    assert.deepEqual(await gv.commit(fakeRun({ node_id: 'dev2' }), '  Message  '), { committed: true, sha: 'abc1234', reason: null, branch: 'feat/x' });
    assert.deepEqual(tr.calls.map(x => [x.node, x.cmd]), [['dev1', 'git-branch demo feat/x'], ['dev1', 'git-push demo feat/x'], ['dev1', 'git-diff demo feat/x'], ['dev1', 'git-pr demo feat/x'], ['dev2', 'commit r_abcdef123456']]);
    const j = JSON.parse(tr.calls[3]!.stdin!);
    assert.equal(j.title, 'Titre sur deux lignes'); assert.equal(j.body.length, 16_000, 'texte coupé à 16 000 caractères');
    assert.equal(tr.calls[4]!.stdin, 'Message');
    assert.ok(logs.includes('branche feat/x créée sur dev1 (demo)')); assert.ok(logs.includes('commit abc1234 dans la branche feat/x (demo)'));
    tr.reply = () => ({ code: 0, stdout: 'pas du json', stderr: '' });
    assert.deepEqual(await gv.commit(fakeRun({}), 'm'), { committed: false, sha: null, reason: null, branch: 'feat/x' });
    assert.equal((await gv.pr('demo', 'feat/x', 't', '')).url, null, 'pas d\'URL dans la sortie');
  });

  it('valide avant tout envoi: branche, main/master, titre, état de la session, message', async () => {
    fresh();
    await assert.rejects(gv.diff('demo', '../x'), /branche invalide/);
    for (const b of ['main', 'master', 'HEAD', 'a..b', '-x', 'feat/', 'a//b', 'x.lock', 'a b', 'é', 'origin/main', 'refs/heads/x', 'remotes/origin/x', 'feat/HEAD']) await assert.rejects(gv.createBranch('demo', b), /nom de branche invalide/, b);
    for (const b of ['origin/feat/x', 'HEAD']) { await assert.rejects(gv.push('demo', b), Error, b); await assert.rejects(gv.diff('demo', b), /branche invalide/, b); }
    for (const b of ['main', 'master']) await assert.rejects(gv.push('demo', b), /pas de push direct sur main/, b);
    // un nom que le hub refuse n'est pas « main »: la vraie raison
    for (const b of ['hub/été', 'feat/a..b']) await assert.rejects(gv.push('demo', b), /^Error: nom de branche refusé par le hub/, b);
    await assert.rejects(gv.pr('demo', 'feat/x', ' \n ', ''), /titre requis/);
    await assert.rejects(gv.pr('demo', 'a..b', 't', ''), /branche invalide/);
    for (const state of ['pending', 'starting', 'running'] as const) await assert.rejects(gv.commit(fakeRun({ state }), 'm'), /l'agent travaille encore/, state);
    await assert.rejects(gv.commit(fakeRun({ node_id: 'fantome' }), 'm'), /serveur de la session inconnu/);
    await assert.rejects(gv.commit(fakeRun({}), ' \n '), /message requis/);
    assert.equal(tr.calls.length, 0, 'aucune commande envoyée');
  });

  it('titre de PR et message de commit coupés en caractères: jamais la moitié d\'un emoji', async () => {
    fresh(); health({});
    tr.reply = c => ({ code: 0, stdout: c.startsWith('commit') ? '{"committed":true,"sha":"abc1234"}' : '', stderr: '' });
    await gv.pr('demo', 'feat/x', `MS-4 ${'😀'.repeat(300)}`, 'a😀'.repeat(9_000));
    const j = JSON.parse(tr.calls[0]!.stdin!);
    assert.equal(j.title, `MS-4 ${'😀'.repeat(235)}`, '240 caractères (points de code), pas 240 unités UTF-16');
    assert.equal(j.body, 'a😀'.repeat(8_000), '16 000 caractères');
    assert.doesNotMatch(tr.calls[0]!.stdin!, /\\ud8/i, 'aucune moitié d\'emoji échappée');
    await gv.commit(fakeRun({}), '😀'.repeat(2_500));
    assert.equal(tr.calls[1]!.stdin, '😀'.repeat(2_000));
  });

  it('erreur d\'un serveur: dernière ligne de stderr, sinon de stdout, sinon un message par défaut', async () => {
    fresh(); health({});
    tr.reply = () => ({ code: 3, stdout: '', stderr: 'avertissement\nbranche inconnue : feat/zz\n' });
    await assert.rejects(gv.diff('demo', 'feat/zz'), { message: 'branche inconnue : feat/zz' });
    tr.reply = () => ({ code: 128, stdout: 'ligne 1\nfatal: dernière ligne\n\n', stderr: '  \n' });
    await assert.rejects(gv.push('demo', 'feat/zz'), { message: 'fatal: dernière ligne' });
    // les conseils de git (« hint: … », en dernier) ne sont pas la raison (ancien git.sh: git push tel quel)
    tr.reply = () => ({ code: 1, stdout: '', stderr: "error: failed to push some refs to 'o.git'\nhint: Updates were rejected because the tip of your current branch is behind\nhint: See the 'Note about fast-forwards' in 'git push --help' for details.\n" });
    await assert.rejects(gv.push('demo', 'feat/zz'), { message: "error: failed to push some refs to 'o.git'" });
    tr.reply = () => ({ code: 1, stdout: '', stderr: '' });
    await assert.rejects(gv.graph('demo', true), { message: 'git-graph : échec' });
  });

  it('arbre en cache 15 s (force pour relire), vidé par branche, push ou commit; appels simultanés partagés', async () => {
    fresh(); health({});
    tr.reply = c => c.startsWith('git-graph') ? { code: 0, stdout: `#base origin/main\n#branches\n${T('refs/heads/main', SHA('1'), 10, '', 'init')}\n#commits\n`, stderr: '' } : { code: 0, stdout: '{"committed":false,"reason":"rien à enregistrer"}', stderr: '' };
    const graphs = () => tr.calls.filter(c => c.cmd === 'git-graph demo').length;
    const g1 = await gv.graph('demo'); const g2 = await gv.graph('demo');
    assert.equal(g2, g1); assert.equal(graphs(), 1);
    assert.equal(g1.node, 'dev1'); assert.deepEqual(g1.branches.map(b => b.name), ['main']);
    assert.notEqual(await gv.graph('demo', true), g1); assert.equal(graphs(), 2);
    await gv.createBranch('demo', 'feat/c'); await gv.graph('demo'); assert.equal(graphs(), 3);
    await gv.push('demo', 'feat/c'); await gv.graph('demo'); assert.equal(graphs(), 4);
    await gv.commit(fakeRun({}), 'm'); await gv.graph('demo'); assert.equal(graphs(), 5);
    const [a, b] = await Promise.all([gv.graph('demo', true), gv.graph('demo', true)]);
    assert.equal(a, b); assert.equal(graphs(), 6);
  });

  it('une branche créée pendant une lecture de l\'arbre apparaît à la lecture suivante', async () => {
    fresh(); health({});
    const refs = [T('refs/heads/main', SHA('1'), 10, '', 'init')];
    tr.reply = c => {
      if (c.startsWith('git-branch')) refs.push(T('refs/heads/feat/n', SHA('1'), 11, '', 'init'));
      return { code: 0, stdout: c.startsWith('git-graph') ? `#base origin/main\n#branches\n${refs.join('\n')}\n#commits\n` : '', stderr: '' };
    };
    tr.delay = c => (c.startsWith('git-graph') ? 80 : 5);
    const lente = gv.graph('demo', true);                  // lecture lente (fetch) partie avant la création
    await sleep(10);
    await gv.createBranch('demo', 'feat/n');
    await lente;
    assert.ok((await gv.graph('demo')).branches.some(b => b.name === 'feat/n'), 'la nouvelle branche est dans l\'arbre');
  });
});

describe('GitView: plusieurs serveurs DEV (faux transport): arbres fusionnés, push et diff depuis le bon serveur', () => {
  const NODES: NodeConf[] = [{ id: 'vm', caps: ['docker'], max_parallel: 1 }, { id: 'dev1', caps: ['build'], max_parallel: 1 }, { id: 'dev2', caps: ['build'], max_parallel: 1 }];
  let db: Db; let tr: FakeTransport; let gv: GitView;
  const graphOf: Record<string, string> = {};
  /** sortie de « git.sh graph » d'un serveur: lignes de branches et de commits, commits pas encore poussés */
  const out = (o: { warn?: boolean; fetched?: number; branches: (string | number)[][]; commits: (string | number)[][]; unpushed?: string[] }) => [
    o.warn ? '#warn fetch impossible: branches distantes peut-être pas à jour' : `#fetched ${o.fetched ?? 1700000900}`, '#base origin/main', '#branches',
    ...o.branches.map(b => T(...b)), '#commits', ...o.commits.map(c => T(...c)), '#unpushed', ...(o.unpushed ?? []), ''].join('\n');
  // dev1 (référence): main en retard, feat/shared à jour avec origin. dev2: hub/x jamais poussée (2 commits), feat/shared
  // avec un commit de plus pas encore poussé
  const DEV1 = out({ branches: [['refs/heads/main', SHA('1'), 100, '[behind 1]', 'init'], ['refs/remotes/origin/main', SHA('2'), 200, '', 'main 2'],
    ['refs/heads/feat/shared', SHA('a'), 300, '', 'partagée'], ['refs/remotes/origin/feat/shared', SHA('a'), 300, '', 'partagée']],
  commits: [[SHA('a'), SHA('2'), 'Alice', 300, 'partagée'], [SHA('2'), SHA('1'), 'Alice', 200, 'main 2'], [SHA('1'), '', 'hub-test', 100, 'init']] });
  const DEV2 = out({ fetched: 1700000950, branches: [['refs/heads/main', SHA('1'), 100, '[behind 1]', 'init'], ['refs/remotes/origin/main', SHA('2'), 200, '', 'main 2'],
    ['refs/heads/hub/x', SHA('d'), 500, '[ahead 2]', 'x 2'], ['refs/heads/feat/shared', SHA('b'), 400, '[ahead 1]', 'suite sur dev2'], ['refs/remotes/origin/feat/shared', SHA('a'), 300, '', 'partagée']],
  commits: [[SHA('d'), SHA('c'), 'Bob', 500, 'x 2'], [SHA('c'), SHA('2'), 'Bob', 450, 'x 1'], [SHA('b'), SHA('a'), 'Bob', 400, 'suite sur dev2'],
    [SHA('a'), SHA('2'), 'Alice', 300, 'partagée'], [SHA('2'), SHA('1'), 'Alice', 200, 'main 2'], [SHA('1'), '', 'hub-test', 100, 'init']], unpushed: [SHA('d'), SHA('c'), SHA('b')] });
  const health = (repos: Record<string, Record<string, string>>) => { for (const n of NODES) db.run('INSERT OR REPLACE INTO nodes(id, last_health) VALUES(?, ?)', n.id, JSON.stringify({ repos: repos[n.id] ?? {} })); };
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const fresh = (waitMs?: number) => {
    tr = new FakeTransport(); graphOf.dev1 = DEV1; graphOf.dev2 = DEV2;
    tr.reply = (c, n) => (c.startsWith('git-graph') ? ok(graphOf[n]) : c.startsWith('git-diff') ? ok(`#range a..b\n#files\n1\t0\t${n}.txt\n#patch\n+x\n`) : ok());
    gv = new GitView({ transport: tr, nodes: () => NODES, db, log: () => {}, devServers: () => ['dev1', 'dev2'], waitMs });
    health({ dev1: { demo: 'ok' }, dev2: { demo: 'ok' } });
  };
  const graphCalls = () => tr.calls.filter(c => c.cmd.startsWith('git-graph')).map(c => c.node).sort();
  before(() => { db = new Db(':memory:'); });
  after(() => db.close());

  it('lit chaque serveur qui a le dépôt (jamais la VM Docker) et fusionne: branches locales avec leur serveur, union des commits', async () => {
    fresh();
    const g = await gv.graph('demo');
    assert.deepEqual(graphCalls(), ['dev1', 'dev2']);
    assert.deepEqual([g.node, g.nodes, g.warn, g.base], ['dev1', ['dev1', 'dev2'], null, 'origin/main']);
    const by = (n: string) => g.branches.find(b => b.name === n)!;
    assert.deepEqual(g.branches.map(b => b.name), ['main', 'hub/x', 'feat/shared'], 'base en tête, puis les plus récentes');
    assert.deepEqual(by('hub/x'), { name: 'hub/x', local: true, remote: false, sha: SHA('d'), at: 500_000, subject: 'x 2', ahead: 2, behind: 0, base: false, node: 'dev2' });
    const s = by('feat/shared');
    assert.deepEqual([s.sha, s.remoteSha, s.node, s.ahead, s.behind], [SHA('b'), SHA('a'), 'dev2', 1, 0], 'la copie qui a du travail pas encore poussé est montrée');
    assert.deepEqual(s.copies, [{ node: 'dev1', sha: SHA('a'), at: 300_000, ahead: 0, behind: 0 }, { node: 'dev2', sha: SHA('b'), at: 400_000, ahead: 1, behind: 0 }]);
    assert.deepEqual([by('main').node, by('main').remoteSha, by('main').behind], ['dev1', SHA('2'), 1]);
    // union dans l'ordre topologique: jamais un parent avant ses enfants
    assert.deepEqual(g.commits.map(c => c.subject), ['x 2', 'x 1', 'suite sur dev2', 'partagée', 'main 2', 'init']);
    const pos = new Map(g.commits.map((c, i) => [c.sha, i]));
    for (const c of g.commits) for (const p of c.parents) assert.ok(pos.get(p)! > pos.get(c.sha)!, `${c.subject} avant son parent`);
    assert.deepEqual(g.commits.map(c => [c.subject, c.pushed, c.nodes ?? null]),
      [['x 2', false, ['dev2']], ['x 1', false, ['dev2']], ['suite sur dev2', false, ['dev2']], ['partagée', true, null], ['main 2', true, null], ['init', true, null]]);
  });

  it('origin vu par le serveur dont le fetch vient de réussir: une branche supprimée ne revient pas, son commit vu sur origin est poussé', async () => {
    fresh();
    // dev1: fetch impossible (vue d'origin périmée: feat/old supprimée depuis, feat/y pas encore vue sur origin)
    graphOf.dev1 = out({ warn: true, branches: [['refs/heads/main', SHA('1'), 100, '', 'init'], ['refs/remotes/origin/main', SHA('1'), 100, '', 'init'],
      ['refs/remotes/origin/feat/old', SHA('e'), 50, '', 'vieille'], ['refs/heads/feat/y', SHA('f'), 600, '[ahead 1]', 'y']],
    commits: [[SHA('f'), SHA('1'), 'Alice', 600, 'y'], [SHA('e'), SHA('1'), 'Alice', 50, 'vieille'], [SHA('1'), '', 'hub-test', 100, 'init']], unpushed: [SHA('f')] });
    graphOf.dev2 = out({ branches: [['refs/heads/main', SHA('1'), 100, '[behind 1]', 'init'], ['refs/remotes/origin/main', SHA('2'), 200, '', 'main 2'],
      ['refs/remotes/origin/feat/y', SHA('f'), 600, '', 'y']],
    commits: [[SHA('f'), SHA('1'), 'Alice', 600, 'y'], [SHA('2'), SHA('1'), 'Alice', 200, 'main 2'], [SHA('1'), '', 'hub-test', 100, 'init']] });
    const g = await gv.graph('demo', true);
    assert.equal(g.warn, 'dev1 : fetch impossible: branches distantes peut-être pas à jour', 'le serveur est nommé');
    assert.ok(!g.branches.some(b => b.name === 'feat/old'), 'feat/old n\'est plus sur origin');
    assert.equal(g.branches.find(b => b.name === 'main')!.remoteSha, SHA('2'), 'origin/main à jour');
    const y = g.branches.find(b => b.name === 'feat/y')!;
    assert.deepEqual([y.local, y.remote, y.remoteSha, y.node], [true, true, SHA('f'), 'dev1']);
    assert.equal(g.commits.find(c => c.subject === 'y')!.pushed, true, 'le serveur à jour le voit sur origin');
  });

  it('un serveur qui ne répond pas: avertissement en français, les autres sont montrés; tous en échec → erreur de la référence', async () => {
    fresh();
    tr.reply = (c, n) => (n === 'dev2' ? { code: 255, stdout: '', stderr: 'ssh: connect to host dev2 port 22: Connection refused\n' } : ok(graphOf[n]));
    const g = await gv.graph('demo', true);
    assert.deepEqual([g.node, g.nodes], ['dev1', ['dev1']]);
    assert.equal(g.warn, 'dev2 ne répond pas (ssh: connect to host dev2 port 22: Connection refused) : ses branches locales ne sont pas montrées');
    assert.deepEqual(g.branches.map(b => b.name), ['main', 'feat/shared']);
    assert.ok(g.commits.every(c => c.pushed));
    // la référence en panne: l'arbre de dev2, avec l'avertissement pour dev1
    tr.reply = (c, n) => (n === 'dev1' ? { code: 255, stdout: '', stderr: 'ssh: connect to host dev1 port 22: Connection refused' } : ok(graphOf[n]));
    const g2 = await gv.graph('demo', true);
    assert.deepEqual([g2.node, g2.nodes], ['dev2', ['dev2']]); assert.match(g2.warn!, /^dev1 ne répond pas/);
    assert.equal(g2.branches.find(b => b.name === 'hub/x')!.node, 'dev2');
    tr.reply = (c, n) => ({ code: 1, stdout: '', stderr: `panne ${n}` });
    await assert.rejects(gv.graph('demo', true), { message: 'panne dev1' });
  });

  it('un serveur trop lent n\'est pas attendu; un serveur hors ligne (dernière santé) n\'est pas appelé', async () => {
    fresh(50);
    tr.delay = (c, n) => (n === 'dev2' ? 400 : 5);
    const t0 = Date.now(); const g = await gv.graph('demo', true);
    assert.ok(Date.now() - t0 < 300, `arbre rendu sans attendre dev2 (${Date.now() - t0} ms)`);
    assert.equal(g.warn, 'dev2 ne répond pas (pas de réponse en 0.05 s) : ses branches locales ne sont pas montrées');
    fresh(); db.run(`UPDATE nodes SET state='down' WHERE id='dev2'`);
    try {
      const d = await gv.graph('demo', true);
      assert.deepEqual(graphCalls(), ['dev1']); assert.equal(d.warn, 'dev2 hors ligne : ses branches locales ne sont pas montrées');
    } finally { db.run(`UPDATE nodes SET state='unknown' WHERE id='dev2'`); }
    // seul serveur avec le dépôt: lu comme avant, sans avertissement ni attente
    fresh(); health({ dev1: { demo: 'ok' } });
    const s = await gv.graph('demo', true);
    assert.deepEqual([graphCalls(), s.nodes, s.warn], [['dev1'], ['dev1'], null]);
    assert.equal(s.branches.find(b => b.name === 'feat/shared')!.node, 'dev1');
  });

  it('cache, lecture partagée et génération: plusieurs serveurs comme un seul', async () => {
    fresh();
    const [a, b] = await Promise.all([gv.graph('demo', true), gv.graph('demo', true)]);
    assert.equal(a, b); assert.deepEqual(graphCalls(), ['dev1', 'dev2'], 'une lecture par serveur');
    assert.equal(await gv.graph('demo'), a, 'en cache');
    tr.delay = c => (c.startsWith('git-graph') ? 80 : 5);
    const lente = gv.graph('demo', true); await sleep(10);
    await gv.createBranch('demo', 'feat/n'); await lente;
    const before = graphCalls().length; await gv.graph('demo');
    assert.equal(graphCalls().length, before + 2, 'lecture partie avant la création: pas gardée, relue sur les deux serveurs');
  });

  it('push depuis le serveur qui a la branche: d\'après l\'arbre, ou le suivant quand elle est absente; jamais après un refus', async () => {
    fresh(); await gv.graph('demo');
    tr.calls = [];
    assert.deepEqual(await gv.push('demo', 'hub/x'), { node: 'dev2', branch: 'hub/x', pushed: true });
    assert.deepEqual(tr.calls.map(c => [c.node, c.cmd]), [['dev2', 'git-push demo hub/x']], 'directement sur dev2');
    // serveur demandé qui ne l'a pas (« absente de ce serveur »): le suivant qui l'a
    await gv.graph('demo'); tr.calls = [];
    tr.reply = (c, n) => (c.startsWith('git-push') && n === 'dev1' ? { code: 3, stdout: '', stderr: 'branche hub/x absente de ce serveur (rien à pousser d\'ici)' } : ok(graphOf[n]));
    assert.equal((await gv.push('demo', 'hub/x', 'dev1')).node, 'dev2');
    assert.deepEqual(tr.calls.map(c => c.node), ['dev1', 'dev2']);
    // refus d'origin (pas en avance rapide): l'erreur, sans essayer ailleurs
    await gv.graph('demo'); tr.calls = [];
    tr.reply = (c, n) => (c.startsWith('git-push') ? { code: 1, stdout: '', stderr: ' ! [rejected] hub/x -> hub/x (non-fast-forward)' } : ok(graphOf[n]));
    await assert.rejects(gv.push('demo', 'hub/x'), /non-fast-forward/);
    assert.deepEqual(tr.calls.map(c => c.node), ['dev2']);
    // absente partout
    tr.calls = []; tr.reply = () => ({ code: 3, stdout: '', stderr: 'branche feat/zz absente de ce serveur (rien à pousser d\'ici)' });
    await assert.rejects(gv.push('demo', 'feat/zz'), { message: 'branche feat/zz absente des serveurs dev1, dev2 : rien à pousser' });
  });

  it('push: le serveur demandé d\'abord, même quand le dernier arbre (périmé) dit que sa copie n\'a rien à pousser', async () => {
    // dernier arbre lu: feat/shared à jour sur dev1, ↑1 sur dev2. Depuis, l'agent de dev1 a commité: l'arbre ne le sait pas
    fresh(); await gv.graph('demo'); tr.calls = [];
    const pushed = (changed: boolean) => ok(`{"branch":"feat/shared","pushed":true,"changed":${changed}}\n`);
    tr.reply = (c, n) => (c.startsWith('git-push') ? pushed(true) : ok(graphOf[n]));
    assert.deepEqual(await gv.push('demo', 'feat/shared', 'dev1'), { node: 'dev1', branch: 'feat/shared', pushed: true });
    assert.deepEqual(tr.calls.map(c => c.node), ['dev1'], 'la copie de dev1 part, pas celle de dev2');
    // dev1 vraiment à jour (git.sh: changed false): il le dit; la copie de dev2, un autre travail, ne part pas à sa place
    await gv.graph('demo'); tr.calls = [];
    tr.reply = (c, n) => (c.startsWith('git-push') ? pushed(n !== 'dev1') : ok(graphOf[n]));
    assert.deepEqual(await gv.push('demo', 'feat/shared', 'dev1'), { node: 'dev1', branch: 'feat/shared', pushed: true, upToDate: true });
    assert.deepEqual(tr.calls.map(c => c.node), ['dev1']);
    // sans serveur demandé: les copies que l'arbre dit en avance, l'une après l'autre tant qu'elles sont déjà à jour
    graphOf.dev1 = DEV1.replace(T('refs/heads/feat/shared', SHA('a'), 300, '', 'partagée'), T('refs/heads/feat/shared', SHA('e'), 350, '[ahead 1]', 'suite sur dev1'))
      .replace('#commits\n', `#commits\n${T(SHA('e'), SHA('a'), 'Alice', 350, 'suite sur dev1')}\n`).replace('#unpushed\n', `#unpushed\n${SHA('e')}\n`);
    await gv.graph('demo', true); tr.calls = [];
    assert.deepEqual((await gv.graph('demo')).branches.find(b => b.name === 'feat/shared')!.copies!.map(c => [c.node, c.ahead]), [['dev1', 1], ['dev2', 1]]);
    tr.reply = (c, n) => (c.startsWith('git-push') ? pushed(n !== 'dev2') : ok(graphOf[n]));
    assert.equal((await gv.push('demo', 'feat/shared')).node, 'dev1');
    assert.deepEqual(tr.calls.map(c => c.node), ['dev2', 'dev1'], 'la copie montrée (dev2) d\'abord, à jour: la suivante en avance');
    // ancien git.sh (sans « changed »): le premier push réussi fait foi
    await gv.graph('demo'); tr.calls = []; tr.reply = (c, n) => ok(c.startsWith('git-push') ? '{"branch":"feat/shared","pushed":true}' : graphOf[n]);
    assert.deepEqual(await gv.push('demo', 'feat/shared', 'dev1'), { node: 'dev1', branch: 'feat/shared', pushed: true });
  });

  it('diff: lu sur le serveur qui a la copie locale (d\'après l\'arbre), sinon le suivant', async () => {
    fresh(); await gv.graph('demo');
    tr.calls = [];
    assert.equal((await gv.diff('demo', 'hub/x')).node, 'dev2');
    assert.deepEqual((await gv.diff('demo', 'hub/x')).files, [{ path: 'dev2.txt', add: 1, del: 0 }]);
    assert.equal((await gv.diff('demo', 'feat/shared')).node, 'dev2', 'la copie en avance');
    tr.reply = (c, n) => (c.startsWith('git-diff') && n === 'dev2' ? { code: 255, stdout: '', stderr: 'délai dépassé' } : ok(`#range a..b\n#files\n1\t0\t${n}.txt\n#patch\n+x\n`));
    assert.equal((await gv.diff('demo', 'hub/x')).node, 'dev1', 'dev2 ne répond pas: la référence');
  });
});

describe('GitView sur un nœud local (git.sh, run.sh, origine Git)', () => {
  let t: TestHub; let work = ''; let origin = '';
  before(() => { t = makeHub({}); work = t.sb.work('dev', 'demo'); origin = t.sb.origin('demo'); });
  after(async () => { await t.close(); });
  const wtOf = (runId: string) => join(t.sb.root, 'nodes', 'dev', 'work', '.wt', runId);
  const run = async (prompt: string, branch: string) => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask(prompt, { branch }) });
    const r = await settle(t.hub, id, 60_000); assert.equal(r.state, 'done', r.note ?? ''); return r;
  };

  it('graph: la base main, locale et sur origin, lue sur le serveur dev', async () => {
    const g = await t.hub.git.graph('demo', true); const main = gitOut(origin, 'rev-parse', 'main');
    assert.equal(g.node, 'dev'); assert.equal(g.base, 'origin/main'); assert.equal(g.warn, null);
    assert.deepEqual(g.branches.map(b => ({ ...b, at: 0 })), [{ name: 'main', local: true, remote: true, sha: main, at: 0, subject: 'init', ahead: 0, behind: 0, base: true, remoteSha: main, node: 'dev' }]);
    assert.deepEqual(g.commits.map(c => [c.sha, c.parents, c.subject, c.pushed]), [[main, [], 'init', true]]);
    assert.deepEqual(g.nodes, ['dev'], 'un seul serveur');
  });

  it('createBranch: part de main et va sur origin; refuse main, a..b, -x et une branche existante', async () => {
    assert.deepEqual(await t.hub.git.createBranch('demo', 'feat/x'), { node: 'dev', branch: 'feat/x' });
    assert.ok(branchExists(origin, 'feat/x'), 'branche poussée sur origin');
    assert.equal(gitOut(origin, 'rev-parse', 'feat/x'), gitOut(origin, 'rev-parse', 'main'));
    const x = (await t.hub.git.graph('demo')).branches.find(b => b.name === 'feat/x');
    assert.ok(x?.local && x.remote, 'arbre relu après la création (cache vidé)');
    for (const b of ['main', 'a..b', '-x']) await assert.rejects(t.hub.git.createBranch('demo', b), /nom de branche invalide/, b);
    await assert.rejects(t.hub.git.createBranch('demo', 'feat/x'), /la branche feat\/x existe déjà/);
    assert.ok(!branchExists(origin, '-x') && !branchExists(origin, 'a..b'));
  });

  it('push: main et master refusés (origin intacte); branche absente du serveur → message clair', async () => {
    const main0 = gitOut(origin, 'rev-parse', 'main');
    for (const b of ['main', 'master']) await assert.rejects(t.hub.git.push('demo', b), /pas de push direct sur main/, b);
    await assert.rejects(t.hub.git.push('demo', 'feat/absente'), /branche feat\/absente absente de ce serveur/);
    assert.equal(gitOut(origin, 'rev-parse', 'main'), main0); assert.ok(!branchExists(origin, 'master') && !branchExists(origin, 'feat/absente'));
  });

  it('un run commit puis pousse sa branche: graph la liste (locale + origin), diff donne fichiers et +/−', async () => {
    const r = await run('STUB write src/app.txt l1\\nl2\\nl3\nSTUB edit README.md # demo|# demo v2\nSTUB commit feat: app', 'feat/run-1');
    await t.hub.runs.push(r.id);
    assert.ok(branchExists(origin, 'feat/run-1'));
    const head = gitOut(origin, 'rev-parse', 'feat/run-1'); const main = gitOut(origin, 'rev-parse', 'main');
    const g = await t.hub.git.graph('demo', true);
    assert.deepEqual({ ...g.branches.find(b => b.name === 'feat/run-1')!, at: 0 }, { name: 'feat/run-1', local: true, remote: true, sha: head, at: 0, subject: 'feat: app', ahead: 0, behind: 0, base: false, remoteSha: head, node: 'dev' });
    assert.deepEqual(g.commits.find(c => c.sha === head)?.parents, [main]);
    assert.equal(g.commits.find(c => c.sha === head)?.pushed, true);
    const d = await t.hub.git.diff('demo', 'feat/run-1');
    assert.equal(d.node, 'dev'); assert.equal(d.branch, 'feat/run-1');
    assert.equal(d.range, `${gitOut(work, 'rev-parse', '--short', main)}..${gitOut(work, 'rev-parse', '--short', head)}`);
    assert.deepEqual(d.files, [{ path: 'README.md', add: 1, del: 1 }, { path: 'src/app.txt', add: 3, del: 0 }]);
    assert.match(d.patch, /^\+l1$/m); assert.match(d.patch, /^-# demo$/m); assert.equal(d.truncated, false);
  });

  it('pr: gh déconnecté → message clair; connecté → URL et appel noté par le faux gh', async () => {
    await assert.rejects(t.hub.git.pr('demo', 'feat/x', 'Ma PR', 'Corps'), /gh auth login/);
    ghLogin(t.sb);
    assert.deepEqual(await t.hub.git.pr('demo', 'feat/x', 'Ma PR', 'Corps'), { node: 'dev', branch: 'feat/x', url: 'https://github.com/octo-stub/demo/pull/1' });
    assert.match(readFileSync(join(t.sb.stubState, 'gh', 'pr-calls'), 'utf8'), /^pr create --head feat\/x --base main --title Ma PR --body Corps$/m);
  });

  it('commit: fichier non commité → committed + sha; deuxième appel → rien à enregistrer; puis push', async () => {
    const r = await run('STUB write notes.txt brouillon', 'feat/commit'); const wt = wtOf(r.id);
    assert.equal(gitOut(wt, 'status', '--porcelain'), '?? notes.txt');
    const c1 = await t.hub.git.commit(t.hub.runs.get(r.id)!, 'Enregistre les notes');
    assert.deepEqual(c1, { committed: true, sha: gitOut(wt, 'rev-parse', '--short', 'HEAD'), reason: null, branch: 'feat/commit' });
    assert.equal(gitOut(wt, 'log', '-1', '--format=%s'), 'Enregistre les notes'); assert.equal(gitOut(wt, 'status', '--porcelain'), '');
    assert.deepEqual(await t.hub.git.commit(t.hub.runs.get(r.id)!, 'encore'), { committed: false, sha: null, reason: 'rien à enregistrer', branch: 'feat/commit' });
    await t.hub.git.push('demo', 'feat/commit');
    assert.equal(gitOut(origin, 'show', 'feat/commit:notes.txt'), 'brouillon');
  });

  it('commit refusé tant que l\'agent travaille; message vide refusé', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB write en-cours.txt x\nSTUB sleep 2', { branch: 'feat/occupe' }) });
    try {
      const row = await waitFor(() => { const x = t.hub.runs.get(id)!; return x.state === 'running' && x; }, 20_000, 'run en cours');
      await assert.rejects(t.hub.git.commit(row, 'trop tôt'), /l'agent travaille encore dans cet espace/);
    } finally { await settle(t.hub, id); }
    const done = t.hub.runs.get(id)!; assert.equal(done.state, 'done');
    await assert.rejects(t.hub.git.commit(done, ' \n '), /message requis/);
    assert.equal(gitOut(wtOf(id), 'rev-list', '--count', 'HEAD'), '1', 'rien commité pendant le travail');
  });

  it('commit refusé quand la reprise de la session travaille dans le même espace', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB write brouillon.txt v1\nSTUB ask Quelle couleur ?|bleu|rouge', { branch: 'feat/reprise' }) });
    assert.equal((await settle(t.hub, a)).state, 'waiting_human');
    const b = t.hub.runs.answer(a, 'bleu\nSTUB sleep 3');
    try {
      await waitFor(() => t.hub.runs.get(b)!.state === 'running', 20_000, 'reprise en cours');
      const rowA = t.hub.runs.get(a)!;
      assert.equal(rowA.state, 'done'); assert.equal(t.hub.runs.get(b)!.wt_owner, rowA.wt_owner, 'même espace de travail');
      await assert.rejects(t.hub.git.commit(rowA, 'pendant le travail'), /l'agent travaille encore/);
    } finally { await settle(t.hub, b); }
  });

  it('commit refusé quand l\'agent a laissé une fusion en plan (conflits, ou fusion pas encore commitée)', async () => {
    const seed = join(t.sb.root, 'seed', 'demo');
    gitId(seed, 'checkout', '-q', '-b', 'feat/conflit-a', 'main'); writeFileSync(join(seed, 'page.txt'), 'version A\n');
    gitId(seed, 'add', '-A'); gitId(seed, 'commit', '-qm', 'A'); gitId(seed, 'push', '-q', 'origin', 'feat/conflit-a'); gitId(seed, 'checkout', '-q', 'main');
    const r = await run('STUB write page.txt version B\nSTUB commit B\nSTUB bash git fetch -q origin && git merge origin/feat/conflit-a', 'feat/conflit-b');
    const wt = wtOf(r.id); assert.notEqual(gitOut(wt, 'ls-files', '-u'), '', 'conflit laissé dans l\'espace');
    await assert.rejects(t.hub.git.commit(t.hub.runs.get(r.id)!, 'Fusion'), /fusion ou rebase en cours dans cet espace \(conflits à régler\) : rien n'est commité/);
    gitOut(wt, 'merge', '--abort');
    gitId(wt, 'merge', '--no-commit', '--no-ff', '-s', 'ours', 'origin/feat/conflit-a');   // fusion sans conflit, pas encore commitée
    await assert.rejects(t.hub.git.commit(t.hub.runs.get(r.id)!, 'Fusion'), /fusion ou rebase en cours/);
    assert.equal(gitOut(wt, 'rev-list', '--count', 'HEAD'), '2', 'rien de commité (init + B)');
    gitOut(wt, 'merge', '--abort');
    assert.deepEqual(await t.hub.git.commit(t.hub.runs.get(r.id)!, 'Rien'), { committed: false, sha: null, reason: 'rien à enregistrer', branch: 'feat/conflit-b' });
  });

  it('base absente d\'origin (branche de tâche jamais poussée): l\'agent part de main au lieu d\'échouer au démarrage', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('STUB say ok', { branch: 'feat/base-absente-dev' }), base: 'feat/jamais-poussee' } });
    const r = await settle(t.hub, id, 60_000); assert.equal(r.state, 'done', r.note ?? '');
    assert.equal(gitOut(wtOf(id), 'rev-parse', 'HEAD'), gitOut(origin, 'rev-parse', 'main'));
  });

  it('commit: une branche nommée MERGE_HEAD ne passe pas pour une fusion en cours', async () => {
    const r = await run('STUB write page.txt version C', 'feat/g5m');
    gitId(wtOf(r.id), 'branch', 'MERGE_HEAD');
    const c = await t.hub.git.commit(t.hub.runs.get(r.id)!, 'Page C');
    assert.equal(c.committed, true, JSON.stringify(c));
  });

  it('diff d\'un fichier de 2 Mo: patch tronqué au lieu d\'une erreur', async () => {
    await run('STUB bash seq 1 300000 > gros.txt\nSTUB commit gros fichier', 'feat/gros');
    const d = await t.hub.git.diff('demo', 'feat/gros');
    assert.deepEqual(d.files, [{ path: 'gros.txt', add: 300_000, del: 0 }]);
    assert.equal(d.truncated, true); assert.ok(d.patch.length <= 600_000);
  });

  it('diff de plus de 400 fichiers: liste limitée au lieu d\'une erreur', async () => {
    await run('STUB bash mkdir -p gen && for i in $(seq 1 6000); do echo $i > gen/fichier-genere-$i.txt; done\nSTUB commit beaucoup de fichiers', 'feat/nombreux');
    const d = await t.hub.git.diff('demo', 'feat/nombreux');
    assert.ok(d.files.length > 0 && d.files.length <= 400, `${d.files.length} fichiers`);
  });

  it('pr avec un long texte accentué (sous la limite de 16 000 caractères du hub): la PR est ouverte', async () => {
    ghLogin(t.sb);
    assert.equal((await t.hub.git.pr('demo', 'feat/x', 'Longue description', 'é'.repeat(12_000))).url, 'https://github.com/octo-stub/demo/pull/1');
  });
});

describe('scripts de nœud: entry.sh et git.sh', () => {
  let sb: Sandbox; let n: NodeConf; let env: NodeJS.ProcessEnv; let hubHome = '';
  before(() => {
    sb = buildSandbox(); n = loadNodes(sb.brains)[0]!; hubHome = n.local!.hub_home;
    env = { ...process.env, ...n.local!.env, HUB_HOME: hubHome, WORK_HOME: n.local!.work_home, BRAINS_HOME: n.local!.brains_home, PATH: `${n.local!.path_prepend}:${process.env.PATH}` };
  });
  after(() => { rmSync(sb.root, { recursive: true, force: true }); });
  const ssh = (cmd: string, stdin = '') => {
    const r = spawnSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...env, SSH_ORIGINAL_COMMAND: cmd }, input: stdin, encoding: 'utf8' });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };

  it('entry.sh refuse les arguments Git mal formés (code 64)', () => {
    for (const c of ['git-graph demo a b', 'git-graph demo ../x', 'git-branches demo x', 'git-diff demo a ../b', 'git-pr demo a HEAD', 'git-push demo a origin/x',
      'git-graph', 'git-graph ../x', 'git-graph -rf', 'git-diff demo', 'git-diff demo ../x', 'git-diff demo a..b', 'git-diff demo -x',
      'git-diff ../demo main', 'git-branch demo a;b', 'git-branch demo $(id)', 'git-push demo a|b', 'git-pr demo feat/`id`', 'git-pr demo .cache',
      'git-branch demo origin/main', 'git-diff demo refs/heads/main', 'git-push demo remotes/origin/x', 'git-pr demo feat/HEAD', 'git-diff demo HEAD']) {
      const r = ssh(c); assert.equal(r.code, 64, `"${c}" → ${r.code} ${r.err}`); assert.match(r.err, /arguments invalides/, c);
    }
    assert.equal(ssh('git-log demo').code, 64);
  });

  it('git.sh: pas de push de main/master, noms réservés, branches mal formées, dépôt ou branche absents', () => {
    const main = gitOut(sb.origin('demo'), 'rev-parse', 'main');
    for (const b of ['main', 'master']) { const r = ssh(`git-push demo ${b}`); assert.equal(r.code, 64, b); assert.match(r.err, new RegExp(`pas de push direct sur ${b}`)); }
    { const r = ssh('git-branch demo main'); assert.equal(r.code, 64); assert.match(r.err, /nom de branche réservé/); }
    for (const c of ['git-diff demo feat/x.lock', 'git-branch demo a//b', 'git-push demo feat/', 'git-branch demo HEAD']) { const r = ssh(c); assert.equal(r.code, 64, c); assert.match(r.err, /arguments invalides/, c); }
    assert.deepEqual(ssh('git-graph inconnu'), { code: 3, out: '', err: 'dépôt inconnu absent de ce serveur' });
    const abs = ssh('git-push demo feat/absente'); assert.equal(abs.code, 3); assert.match(abs.err, /absente de ce serveur/);
    const pr = ssh('git-pr demo feat/x', '{}'); assert.equal(pr.code, 64); assert.match(pr.err, /titre requis/);
    assert.equal(gitOut(sb.origin('demo'), 'rev-parse', 'main'), main, 'origin intacte');
    assert.ok(!branchExists(sb.origin('demo'), 'master'));
    assert.match(ssh('logs 50').out, /git-push demo main/, 'tentative notée au journal du nœud');
  });

  it('graph sur une machine sans « timeout » (macOS sans coreutils): le fetch a lieu quand même', () => {
    const bin = join(sb.root, 'bin-sans-timeout'); mkdirSync(bin, { recursive: true });
    for (const tool of ['bash', 'git']) symlinkSync(execFileSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), join(bin, tool));
    gitOut(join(sb.root, 'seed', 'demo'), 'push', '-q', 'origin', 'HEAD:refs/heads/feat/distante');
    const r = spawnSync(join(bin, 'bash'), [join(hubHome, 'bin', 'git.sh'), 'graph', 'demo'], { env: { ...n.local!.env, HOME: process.env.HOME, WORK_HOME: n.local!.work_home, PATH: bin }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /^#warn/m);
    assert.match(r.stdout, /^refs\/remotes\/origin\/feat\/distante\t/m);
  });

  it('origin/…, refs/…, remotes/…, HEAD refusés aussi par git.sh et run.sh (appelés sans entry.sh): rien n\'est créé', () => {
    const work = sb.work(n.id, 'demo');
    for (const [c, b] of [['branch', 'origin/main'], ['branch', 'refs/heads/x'], ['diff', 'remotes/origin/main'], ['push', 'feat/HEAD'], ['pr', 'HEAD']]) {
      const r = spawnSync('bash', [join(hubHome, 'bin', 'git.sh'), c!, 'demo', b!], { env, input: '{"title":"t"}', encoding: 'utf8' });
      assert.equal(r.status, 64, `${c} ${b}`); assert.match(r.stderr, /arguments invalides/, `${c} ${b}`);
    }
    const st = spawnSync('bash', [join(hubHome, 'bin', 'run.sh'), 'start', 'r_g1origin01'], { env, input: JSON.stringify({ kind: 'agent', repo: 'demo', branch: 'origin/main', role: 'build', prompt: '' }), encoding: 'utf8' });
    assert.equal(st.status, 65); assert.match(st.stdout, /branche invalide/);
    assert.ok(!branchExists(work, 'origin/main') && !branchExists(sb.origin('demo'), 'origin/main'));
  });

  it('diff complet d\'un fichier Latin-1 (plus long une fois décodé): pas marqué coupé; au-delà de 600 000 octets: coupé', () => {
    const seed = join(sb.root, 'seed', 'demo');
    gitId(seed, 'checkout', '-q', '-b', 'feat/latin1', 'main');
    const lines: Buffer[] = []; for (let i = 1; i <= 27_000; i++) lines.push(Buffer.from(`ligne \xe9\xe0\xfc ${i}\n`, 'latin1'));
    writeFileSync(join(seed, 'ancien.txt'), Buffer.concat(lines));
    gitId(seed, 'add', '-A'); gitId(seed, 'commit', '-qm', 'latin1'); gitId(seed, 'push', '-q', 'origin', 'feat/latin1');
    writeFileSync(join(seed, 'gros.txt'), Array.from({ length: 120_000 }, (_, i) => `ligne ${i}`).join('\n'));
    gitId(seed, 'checkout', '-q', '-b', 'feat/gros-latin1'); gitId(seed, 'add', '-A'); gitId(seed, 'commit', '-qm', 'gros'); gitId(seed, 'push', '-q', 'origin', 'feat/gros-latin1');
    gitId(seed, 'checkout', '-q', 'main');
    const r = ssh('git-diff demo feat/latin1'); assert.equal(r.code, 0, r.err);
    const d = parseDiff(r.out);
    assert.ok(Buffer.byteLength(d.patch) > 600_000, 'plus de 600 000 octets une fois décodé');
    assert.equal(d.truncated, false); assert.match(d.patch, /27000$/);
    const g = parseDiff(ssh('git-diff demo feat/gros-latin1').out);
    assert.equal(g.truncated, true);
  });

  it('branch: nom déjà pris sur le dépôt distant (poussé d\'ailleurs) → le dire, sans rien laisser sur le serveur', () => {
    const seed = join(sb.root, 'seed', 'demo');        // un commit à elle: le push d'une nouvelle branche depuis main est refusé
    gitId(seed, 'checkout', '-q', '-b', 'feat/prise', 'main'); writeFileSync(join(seed, 'prise.txt'), 'x\n');
    gitId(seed, 'add', '-A'); gitId(seed, 'commit', '-qm', 'prise'); gitId(seed, 'push', '-q', 'origin', 'feat/prise'); gitId(seed, 'checkout', '-q', 'main');
    const work = sb.work(n.id, 'demo');
    for (const known of [false, true]) {                 // suivi distant pas encore à jour, puis à jour (après un fetch)
      if (known) gitOut(work, 'fetch', '-q', 'origin');
      const r = ssh('git-branch demo feat/prise');
      assert.equal(r.code, 3, r.err); assert.match(r.err, /la branche feat\/prise existe déjà sur le dépôt distant : choisis un autre nom/);
      assert.ok(!branchExists(work, 'feat/prise'), 'pas de branche locale laissée');
    }
  });

  it('diff: base relue sur origin, sinon main fusionné ailleurs dans la branche passe pour son travail', () => {
    const seed = join(sb.root, 'seed', 'demo');
    gitId(seed, 'checkout', '-q', '-b', 'feat/g4', 'main'); writeFileSync(join(seed, 'feature.txt'), 'f\n');
    gitId(seed, 'add', '-A'); gitId(seed, 'commit', '-qm', 'feature'); gitId(seed, 'push', '-q', 'origin', 'feat/g4');
    gitId(seed, 'checkout', '-q', 'main');                 // main avance sur origin, puis est fusionné dans feat/g4 (« Update branch »)
    for (const i of [1, 2, 3]) { writeFileSync(join(seed, `main-${i}.txt`), `${i}\n`); gitId(seed, 'add', '-A'); gitId(seed, 'commit', '-qm', `main ${i}`); }
    gitId(seed, 'push', '-q', 'origin', 'main');
    gitId(seed, 'checkout', '-q', 'feat/g4'); gitId(seed, 'merge', '-q', '--no-edit', 'main'); gitId(seed, 'push', '-q', 'origin', 'feat/g4'); gitId(seed, 'checkout', '-q', 'main');
    const r = ssh('git-diff demo feat/g4'); assert.equal(r.code, 0, r.err);
    assert.deepEqual(parseDiff(r.out).files.map(f => f.path), ['feature.txt'], 'pas les fichiers de main');
  });

  it('branch: push refusé → la branche locale est retirée; un nouvel essai la crée et la pousse', () => {
    const hook = join(sb.origin('demo'), 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "refusé (GitHub pas encore connecté)" >&2\nexit 1\n', { mode: 0o755 });
    try {
      const r = ssh('git-branch demo feat/demo-2-ecran');
      assert.equal(r.code, 5); assert.match(r.err, /push impossible : branche pas créée/);
      assert.ok(!branchExists(sb.work(n.id, 'demo'), 'feat/demo-2-ecran'), 'rien ne reste sur le serveur');
    } finally { rmSync(hook, { force: true }); }
    const again = ssh('git-branch demo feat/demo-2-ecran');
    assert.equal(again.code, 0, again.err); assert.ok(branchExists(sb.origin('demo'), 'feat/demo-2-ecran'));
  });

  it('pr: titre de 240 caractères non latins gardé entier; plus long, coupé à 240 sans casser un caractère', () => {
    ghLogin(sb); const calls = join(sb.stubState, 'gh', 'pr-calls');
    const title = `MS-4 ${'Ж'.repeat(235)}`;                // 240 caractères, 475 octets
    assert.equal(ssh('git-pr demo feat/x', JSON.stringify({ title, body: 'x' })).code, 0);
    assert.ok(readFileSync(calls, 'utf8').endsWith(`--title ${title} --body x\n`), 'titre entier');
    assert.equal(ssh('git-pr demo feat/x', JSON.stringify({ title: '漢'.repeat(300), body: '😀'.repeat(17_000) })).code, 0);
    assert.ok(readFileSync(calls, 'utf8').endsWith(`--title ${'漢'.repeat(240)} --body ${'😀'.repeat(16_000)}\n`), '240 et 16 000 caractères, sans �');
  });

  it('graph: main et origin/main toujours listées, même derrière plus de 60 branches plus récentes', () => {
    const work = sb.work(n.id, 'demo'); const tree = gitId(work, 'rev-parse', 'refs/remotes/origin/main^{tree}');
    const later = `${Math.floor(Date.now() / 1000) + 86_400} +0000`;   // plus récentes que main
    for (let i = 1; i <= 31; i++) gitId(work, 'update-ref', `refs/heads/hub/g9-${i}`, gitAs(work, { GIT_COMMITTER_DATE: later }, 'commit-tree', tree, '-p', 'refs/remotes/origin/main', '-m', `travail ${i}`));
    gitId(work, 'push', '-q', 'origin', 'refs/heads/hub/g9-*:refs/heads/hub/g9-*');
    const r = ssh('git-graph demo'); assert.equal(r.code, 0, r.err);
    const g = parseGraph(r.out); const main = g.branches[0]!;
    assert.deepEqual([main.name, main.base, main.local, main.remote], ['main', true, true, true], 'la base en tête de l\'arbre');
    assert.equal(g.branches.filter(b => b.name.startsWith('hub/g9-')).length, 31);
  });

  it('graph: avance / retard sur origin/<même nom> même sans suivi réglé (branche d\'agent qui suit origin/main); #unpushed exact', () => {
    const work = sb.work(n.id, 'demo'); const seed = join(sb.root, 'seed', 'demo'); const wt = join(sb.root, 'wt-g10');
    gitId(work, 'fetch', '-q', 'origin');
    gitId(work, 'worktree', 'add', '-q', '-b', 'hub/g10', wt, 'refs/remotes/origin/main');      // comme run.sh: elle suit origin/main
    try {
      assert.equal(gitId(work, 'rev-parse', '--abbrev-ref', 'hub/g10@{upstream}'), 'origin/main');
      // datés après les 31 branches « hub/g9-* » du test précédent: listés parmi les 60 plus récentes
      let tick = 0; const later = () => `${Math.floor(Date.now() / 1000) + 2 * 86_400 + ++tick} +0000`;
      const commit = (dir: string, f: string, m: string) => { writeFileSync(join(dir, f), `${m}\n`); gitId(dir, 'add', '-A'); gitAs(dir, { GIT_COMMITTER_DATE: later(), GIT_AUTHOR_DATE: later() }, 'commit', '-qm', m); };
      commit(wt, 'g10-1.txt', 'g10 1'); commit(wt, 'g10-2.txt', 'g10 2');
      let r = ssh('git-graph demo'); assert.equal(r.code, 0, r.err);
      let b = parseGraph(r.out).branches.find(x => x.name === 'hub/g10')!;
      assert.deepEqual([b.local, b.remote, b.ahead, b.behind], [true, false, 2, 0], 'jamais poussée: ses 2 commits');
      // poussée sans -u (le suivi reste origin/main), un commit de plus ici; main avance sur origin, et hub/g10 aussi d'ailleurs
      gitId(wt, 'push', '-q', 'origin', 'hub/g10'); commit(wt, 'g10-3.txt', 'g10 3');
      commit(seed, 'g10-main.txt', 'main g10'); gitId(seed, 'push', '-q', 'origin', 'main');
      gitId(seed, 'fetch', '-q', 'origin'); gitId(seed, 'checkout', '-q', '-b', 'g10-ailleurs', 'origin/hub/g10'); commit(seed, 'g10-x.txt', 'g10 ailleurs');
      gitId(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/hub/g10'); gitId(seed, 'checkout', '-q', 'main');
      r = ssh('git-graph demo'); assert.equal(r.code, 0, r.err);
      const g = parseGraph(r.out); b = g.branches.find(x => x.name === 'hub/g10')!;
      assert.deepEqual([b.ahead, b.behind, b.remoteSha], [1, 1, gitId(seed, 'rev-parse', 'refs/heads/g10-ailleurs')], 'par rapport à origin/hub/g10, pas à main');
      assert.deepEqual(g.commits.filter(c => !c.pushed).map(c => c.subject), ['g10 3'], 'seul le commit resté ici n\'est pas sur origin');
      assert.equal(g.commits.find(c => c.subject === 'g10 ailleurs')?.pushed, true);
      // un hub plus ancien lit section par section les lignes d'au moins 5 colonnes: rien à lire de travers après les commits
      // (« #origin » avant « #unpushed »: lu comme des commits illisibles, pas comme des commits pas encore poussés)
      const o = r.out.indexOf('\n#origin\n'); const u = r.out.indexOf('\n#unpushed\n');
      assert.ok(r.out.indexOf('\n#commits\n') < o && o < u, 'ordre des sections');
      assert.ok(r.out.slice(o).split('\n').every(l => l.split('\t').length < 5));
      const tips = r.out.slice(o + 9, u).split('\n').filter(Boolean);
      assert.ok(tips.length > 0 && tips.length <= 160 && tips.every(l => /^[0-9a-f]{40}$/.test(l)), JSON.stringify(tips));
      assert.ok(tips.includes(gitId(work, 'rev-parse', 'refs/remotes/origin/hub/g10')), 'la pointe d\'origin/hub/g10');
      assert.match(r.out, /^#fetched \d{10}$/m);
    } finally { gitId(work, 'worktree', 'remove', '--force', wt); }
  });

  it('push: dit si quelque chose est parti (changed); refusé par origin (copie divergée): la raison en français, jamais de push forcé', () => {
    const work = sb.work(n.id, 'demo'); const wt = join(sb.root, 'wt-push');
    gitId(work, 'fetch', '-q', 'origin');
    gitId(work, 'worktree', 'add', '-q', '-b', 'feat/pp', wt, 'refs/remotes/origin/main');
    try {
      writeFileSync(join(wt, 'pp.txt'), 'pp\n'); gitId(wt, 'add', '-A'); gitId(wt, 'commit', '-qm', 'pp');
      let r = ssh('git-push demo feat/pp'); assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { branch: 'feat/pp', pushed: true, changed: true });
      r = ssh('git-push demo feat/pp'); assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { branch: 'feat/pp', pushed: true, changed: false }, 'déjà à jour: rien n\'est parti');
      gitId(wt, 'commit', '-q', '--amend', '-m', 'pp amendé');                  // la version poussée réécrite ici: ↑1 ↓1
      r = ssh('git-push demo feat/pp'); assert.equal(r.code, 6, r.err);
      assert.match(r.err.split('\n').pop()!, /^push refusé : origin a sur feat\/pp des commits que la copie de ce serveur n'a pas \(en retard ou divergée\)/);
      assert.doesNotMatch(r.err, /hint:/);
      assert.equal(gitOut(sb.origin('demo'), 'log', '-1', '--format=%s', 'feat/pp'), 'pp', 'origin intacte');
    } finally { gitId(work, 'worktree', 'remove', '--force', wt); }
  });

  it('graph: une branche poussée reste « sur origin » au-delà des 60 références les plus récentes (60 noms, chacun avec ses deux copies)', () => {
    // 35 branches poussées (70 références), puis un commit local de plus sur la plus ancienne: sa locale passe en tête et
    // sa copie d'origin, plus vieille, sortait des 60 références: le hub la disait « pas encore poussée »
    const dir = join(sb.root, 'cap'); const work = join(dir, 'work'); mkdirSync(work, { recursive: true });
    let s = 1_760_000_000; const at = () => { s += 60; return { GIT_COMMITTER_DATE: `${s} +0000`, GIT_AUTHOR_DATE: `${s} +0000` }; };
    gitId(dir, 'init', '-q', '--bare', '-b', 'main', 'o.git'); gitId(work, 'clone', '-q', join(dir, 'o.git'), 'cap'); const r = join(work, 'cap');
    const ci = (m: string) => { writeFileSync(join(r, `${m.replace(/\W/g, '-')}.txt`), `${m}\n`); gitId(r, 'add', '-A'); gitAs(r, at(), 'commit', '-qm', m); };
    ci('init'); gitId(r, 'push', '-q', 'origin', 'main');
    const names = Array.from({ length: 35 }, (_, i) => `hub/t${String(i).padStart(2, '0')}`);
    for (const b of names) { gitId(r, 'checkout', '-q', '-b', b, 'main'); ci(`travail ${b}`); }
    gitId(r, 'push', '-q', 'origin', ...names);
    gitId(r, 'checkout', '-q', 'hub/t00'); ci('hub/t00 encore'); gitId(r, 'checkout', '-q', '--detach');
    const out = spawnSync('bash', [join(hubHome, 'bin', 'git.sh'), 'graph', 'cap'], { encoding: 'utf8', env: { ...env, WORK_HOME: work } });
    assert.equal(out.status, 0, out.stderr);
    const g = parseGraph(out.stdout);
    assert.deepEqual(g.branches.filter(b => b.name.startsWith('hub/') && !(b.local && b.remote)).map(b => b.name), [], 'toutes locales et sur origin');
    const t00 = g.branches.find(b => b.name === 'hub/t00')!;
    assert.deepEqual([t00.local, t00.remote, t00.ahead, t00.behind], [true, true, 1, 0]);
    assert.ok(out.stdout.slice(out.stdout.indexOf('#branches'), out.stdout.indexOf('#commits')).split('\n').length <= 2 * 60 + 5, 'sortie bornée: 60 noms');
  });

  it('graph: commits datés en désordre (horloge d\'un serveur en retard): un commit sur origin n\'est jamais « pas encore poussé »', () => {
    // « git rev-list --branches --not --remotes » s'arrête trop tôt quand un vieux commit est daté après ses descendants:
    // il le donne pas poussé. Le hub ne garde que ce que la fenêtre de commits confirme.
    const dir = join(sb.root, 'skew'); const work = join(dir, 'work'); mkdirSync(work, { recursive: true });
    const at = (s: number) => ({ GIT_COMMITTER_DATE: `${s} +0000`, GIT_AUTHOR_DATE: `${s} +0000` }); const now = Math.floor(Date.now() / 1000);
    gitId(dir, 'init', '-q', '--bare', '-b', 'main', 'o.git'); gitId(dir, 'clone', '-q', 'o.git', 'seed'); const seed = join(dir, 'seed');
    writeFileSync(join(seed, 'a.txt'), 'a\n'); gitId(seed, 'add', '-A'); gitAs(seed, at(now), 'commit', '-qm', 'init du jour'); gitId(seed, 'push', '-q', 'origin', 'main');
    gitId(work, 'clone', '-q', join(dir, 'o.git'), 'skew');                    // la copie du serveur: son main reste là
    for (let i = 1; i <= 8; i++) { writeFileSync(join(seed, `f${i}.txt`), `${i}\n`); gitId(seed, 'add', '-A'); gitAs(seed, at(now - 365 * 86_400 + i), 'commit', '-qm', `en retard ${i}`); }
    gitId(seed, 'push', '-q', 'origin', 'main');
    const r = spawnSync('bash', [join(hubHome, 'bin', 'git.sh'), 'graph', 'skew'], { encoding: 'utf8', env: { ...env, WORK_HOME: work } });
    assert.equal(r.status, 0, r.stderr);
    const g = parseGraph(r.stdout);
    assert.equal(g.commits.length, 9);
    assert.deepEqual(g.commits.filter(c => !c.pushed).map(c => c.subject), [], 'tout est sur origin');
    const m = g.branches.find(b => b.name === 'main')!;
    assert.deepEqual([m.local, m.remote, m.ahead, m.behind], [true, true, 0, 8], 'le main du serveur: 8 commits en retard, rien à pousser');
    // une branche partie de ce main en retard, un commit à elle: ↑1 (git en compte 2: « init du jour » aussi)
    const clone = join(work, 'skew');
    gitId(clone, 'checkout', '-q', '-b', 'hub/z', 'main'); writeFileSync(join(clone, 'z.txt'), 'z\n'); gitId(clone, 'add', '-A'); gitAs(clone, at(now + 60), 'commit', '-qm', 'Z seul');
    gitId(clone, 'checkout', '-q', '--detach');
    const r2 = spawnSync('bash', [join(hubHome, 'bin', 'git.sh'), 'graph', 'skew'], { encoding: 'utf8', env: { ...env, WORK_HOME: work } });
    assert.equal(r2.status, 0, r2.stderr);
    const g2 = parseGraph(r2.stdout); const z = g2.branches.find(b => b.name === 'hub/z')!;
    assert.deepEqual(g2.commits.filter(c => !c.pushed).map(c => c.subject), ['Z seul']);
    assert.deepEqual([z.local, z.remote, z.ahead, z.behind], [true, false, 1, 0], '↑1, comme les rangées');
    // hub/w poussée (sur le main d'origin), puis sur ce serveur: une copie partie du main resté à « init du jour » et la
    // fusion de origin/hub/w. git: [ahead 2] (« init du jour » compté avec), 1 en vrai: la fusion, seule rangée à pousser
    gitId(seed, 'checkout', '-qb', 'hub/w', 'main'); writeFileSync(join(seed, 'w.txt'), 'w\n'); gitId(seed, 'add', '-A'); gitAs(seed, at(now + 120), 'commit', '-qm', 'W poussé');
    gitId(seed, 'push', '-q', 'origin', 'hub/w'); gitId(clone, 'fetch', '-q', 'origin');
    gitId(clone, 'checkout', '-q', '-b', 'hub/w', 'main'); gitAs(clone, at(now + 180), 'merge', '-q', '--no-ff', '-m', 'fusion de W', 'origin/hub/w'); gitId(clone, 'checkout', '-q', '--detach');
    assert.equal(gitId(clone, 'rev-list', '--left-right', '--count', 'refs/heads/hub/w...refs/remotes/origin/hub/w'), '2\t0', 'git compte en trop (sinon ce test ne prouve rien)');
    const r3 = spawnSync('bash', [join(hubHome, 'bin', 'git.sh'), 'graph', 'skew'], { encoding: 'utf8', env: { ...env, WORK_HOME: work } });
    assert.equal(r3.status, 0, r3.stderr);
    const g3 = parseGraph(r3.stdout); const w = g3.branches.find(b => b.name === 'hub/w')!;
    assert.deepEqual(g3.commits.filter(c => !c.pushed).map(c => c.subject), ['fusion de W', 'Z seul']);
    assert.deepEqual([w.local, w.remote, w.ahead, w.behind], [true, true, 1, 0], '↑1, comme les rangées');
  });

  it('graph: plus de 500 commits pas encore poussés (#unpushed coupé): ceux de l\'arbre ne passent pas pour poussés, ↑n exact', () => {
    // feat/a: 200 commits, un toutes les 3 h (sa pointe la plus récente: l'arbre, en ordre topologique, la suit); feat/b:
    // 600 commits, un toutes les 10 min, ces 4 derniers jours. git.sh ne liste que les 500 plus récents par date (surtout
    // feat/b): le hub disait poussés les commits de feat/a de l'arbre absents de la liste, et feat/a ↑27 au lieu de ↑200
    const dir = join(sb.root, 'cap500'); const work = join(dir, 'work'); mkdirSync(work, { recursive: true });
    gitId(dir, 'init', '-q', '--bare', '-b', 'main', 'o.git'); gitId(work, 'clone', '-q', join(dir, 'o.git'), 'big'); const r = join(work, 'big');
    writeFileSync(join(r, 'a.txt'), 'a\n'); gitId(r, 'add', '-A'); gitId(r, 'commit', '-qm', 'init'); gitId(r, 'push', '-q', 'origin', 'main');
    const from = gitId(r, 'rev-parse', 'HEAD'); const t0 = Math.floor(Date.now() / 1000) - 3600; let fi = '';
    const chain = (ref: string, n: number, tip: number, step: number, msg: string) => {
      for (let i = 0; i < n; i++) {
        const m = `${msg} ${i}`; const f = `${ref.replace(/\W/g, '_')}-${i}.txt`;
        fi += `commit ${ref}\ncommitter D <d@example.test> ${tip - (n - 1 - i) * step} +0000\ndata ${Buffer.byteLength(m)}\n${m}\n${i ? '' : `from ${from}\n`}M 644 inline ${f}\ndata 1\nx\n\n`;
      }
    };
    chain('refs/heads/feat/a', 200, t0, 3 * 3600, 'A lent'); chain('refs/heads/feat/b', 600, t0 - 3600, 600, 'B rapide');
    execFileSync('git', ['fast-import', '--quiet'], { cwd: r, input: fi, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    gitId(r, 'checkout', '-q', '--detach', 'main');
    const out = spawnSync('bash', [join(hubHome, 'bin', 'git.sh'), 'graph', 'big'], { encoding: 'utf8', env: { ...env, WORK_HOME: work } });
    assert.equal(out.status, 0, out.stderr);
    const listed = new Set(out.stdout.slice(out.stdout.indexOf('\n#unpushed\n') + 11).split('\n').filter(Boolean));
    const g = parseGraph(out.stdout); const truth = new Set(gitId(r, 'rev-list', '--branches', '--not', '--remotes=origin').split('\n'));
    assert.equal(listed.size, 500, 'liste coupée');
    assert.equal(g.commits.length, 160);
    assert.ok(g.commits.filter(c => truth.has(c.sha) && !listed.has(c.sha)).length > 100, 'des commits de l\'arbre pas encore poussés absents de la liste (sinon ce test ne prouve rien)');
    assert.deepEqual(g.commits.filter(c => c.pushed !== !truth.has(c.sha)).map(c => c.subject), [], 'chaque commit de l\'arbre: poussé ou non comme le dit git sans limite');
    assert.deepEqual(g.branches.map(b => [b.name, b.ahead]), [['main', 0], ['feat/a', 200], ['feat/b', 600]]);
  });
});

describe('API Git et tâches', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({}); ghLogin(t.sb);
    server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const req = async (method: string, path: string, body?: unknown, type = 'application/json') => {
    const r = await fetch(base + path, { method, headers: { 'content-type': type }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const entry = (g: any, name: string) => g.branches.find((b: any) => b.name === name);
  const pipe = (steps: object[], edges: object[]) => JSON.stringify({ name: 'git-api', repo: 'demo', steps, edges });
  const prState = (id: string) => t.hub.db.get<{ state: string; branch: string }>('SELECT state, branch FROM pipeline_runs WHERE id=?', id)!;

  it('GET /api/git/demo: arbre annoté (tâche, agents), main en tête; projet ou branche invalides → 400', async () => {
    const g = await req('GET', '/api/git/demo');
    assert.equal(g.status, 200); assert.equal(g.body.node, 'dev'); assert.equal(g.body.base, 'origin/main');
    const m = g.body.branches[0];
    assert.deepEqual([m.name, m.base, m.local, m.remote, m.task, m.agents], ['main', true, true, true, null, []]);
    const bad = await req('GET', '/api/git/demo..x'); assert.equal(bad.status, 400); assert.match(bad.body.error, /projet invalide/);
    const d1 = await req('GET', '/api/git/demo/diff?branch=..%2Fx'); assert.equal(d1.status, 400); assert.match(d1.body.error, /branche invalide/);
    const d2 = await req('GET', '/api/git/demo/diff?branch=inconnue'); assert.equal(d2.status, 400); assert.match(d2.body.error, /branche inconnue : inconnue/);
  });

  it('POST /api/git/demo/branch crée et pousse; main refusée; JSON exigé; push de main refusé', async () => {
    const r = await req('POST', '/api/git/demo/branch', { name: 'feat/api' });
    assert.equal(r.status, 200); assert.deepEqual(r.body, { node: 'dev', branch: 'feat/api' });
    assert.ok(branchExists(t.sb.origin('demo'), 'feat/api'));
    assert.equal(entry((await req('GET', '/api/git/demo')).body, 'feat/api')?.remote, true, 'visible sans forcer: cache vidé');
    const m = await req('POST', '/api/git/demo/branch', { name: 'main' }); assert.equal(m.status, 400); assert.match(m.body.error, /nom de branche invalide/);
    assert.equal((await req('POST', '/api/git/demo/branch', { name: 'feat/texte' }, 'text/plain')).status, 415);
    assert.ok(!branchExists(t.sb.origin('demo'), 'feat/texte'));
    const p = await req('POST', '/api/git/demo/push', { branch: 'main' }); assert.equal(p.status, 400); assert.match(p.body.error, /pas de push direct sur main/);
  });

  it('projet supprimé: nouvelle branche, push et pull request refusés (409, la raison), rien ne part; l\'arbre se lit encore', async () => {
    const calls = join(t.sb.stubState, 'gh', 'pr-calls'); const prs = () => { try { return readFileSync(calls, 'utf8'); } catch { return ''; } };
    const before = prs(); const tip = gitOut(t.sb.origin('demo'), 'rev-parse', 'feat/api');
    t.hub.db.run('INSERT INTO removed_projects(name, at, pending) VALUES(?, ?, ?)', 'demo', Date.now(), '[]');
    try {
      for (const [c, body] of [['branch', { name: 'feat/fantome' }], ['push', { branch: 'feat/api' }], ['pr', { branch: 'feat/api', title: 'Fantôme' }]] as const) {
        const r = await req('POST', `/api/git/demo/${c}`, body);
        assert.equal(r.status, 409, `${c}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.error, 'le projet demo est supprimé : ajoute-le de nouveau (Projets → Ajouter un projet) pour y travailler', c);
      }
      assert.ok(!branchExists(t.sb.origin('demo'), 'feat/fantome'), 'aucune branche créée sur origin');
      assert.equal(gitOut(t.sb.origin('demo'), 'rev-parse', 'feat/api'), tip, 'rien poussé');
      assert.equal(prs(), before, 'aucune pull request ouverte');
      assert.equal((await req('GET', '/api/git/demo')).status, 200, 'lecture seule: permise');
    } finally { t.hub.db.run('DELETE FROM removed_projects WHERE name=?', 'demo'); }
    assert.equal((await req('POST', '/api/git/demo/push', { branch: 'feat/api' })).status, 200, 'ajouté de nouveau: le push repasse');
  });

  it('workflow avec push: true → sa branche dans l\'arbre avec sa carte et son agent en direct, puis sur origin; GET diff', async () => {
    const prId = await t.hub.engine.start(pipe([
      { id: 'task', type: 'input' },
      { id: 'build', type: 'agent', role: 'build', node_cap: 'build', push: true, prompt: "STUB sleep 2\nSTUB write page.html <h1>Accueil</h1>\nSTUB edit README.md # demo|# demo (accueil)\nSTUB commit page d'accueil" },
    ], [{ id: 's', from: 'task', to: 'build', handoff: { task: true } }]), "Ajoute la page d'accueil");
    const branch = prState(prId).branch;
    const run = await waitFor(() => t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND step_id='build' AND state='running'`, prId), 20_000, 'build en cours');
    const live = entry((await req('GET', '/api/git/demo?force=1')).body, branch);
    assert.equal(live?.local, true, `branche ${branch} visible pendant le travail`);
    assert.deepEqual(live.agents.map((a: any) => [a.runId, a.role, a.nodeId, a.stepId]), [[run.id, 'build', 'dev', 'build']]);
    assert.equal(live.task?.title, "Ajoute la page d'accueil", 'la carte du workflow est reliée à sa branche');
    await waitFor(() => prState(prId).state === 'done', 30_000, 'workflow terminé');
    assert.ok(branchExists(t.sb.origin('demo'), branch), 'poussée par l\'étape (push: true)');
    const done = entry((await req('GET', '/api/git/demo?force=1')).body, branch);
    assert.deepEqual([done.remote, done.agents, done.subject], [true, [], "page d'accueil"]);
    const d = await req('GET', `/api/git/demo/diff?branch=${encodeURIComponent(branch)}`);
    assert.equal(d.status, 200); assert.equal(d.body.branch, branch);
    assert.deepEqual(d.body.files, [{ path: 'README.md', add: 1, del: 1 }, { path: 'page.html', add: 1, del: 0 }]);
  });

  it('POST /api/tasks/:id/branch: feat/<clé>-<titre> poussée et reliée à la tâche; sa PR la passe à relire', async () => {
    const c = await req('POST', '/api/tasks', { project: 'demo', title: "Écran d'accueil & menu" });
    assert.equal(c.status, 201); const task = c.body;
    const nob = await req('POST', `/api/tasks/${task.id}/push`, {}); assert.equal(nob.status, 400); assert.match(nob.body.error, /pas encore de branche/);
    const name = `feat/${task.key.toLowerCase()}-ecran-d-accueil-menu`;
    const r = await req('POST', `/api/tasks/${task.id}/branch`, {});
    assert.equal(r.status, 200); assert.deepEqual(r.body, { node: 'dev', branch: name });
    assert.ok(branchExists(t.sb.origin('demo'), name));
    assert.equal((await req('GET', `/api/tasks/${task.id}`)).body.branch, name);
    assert.deepEqual(entry((await req('GET', '/api/git/demo')).body, name)?.task, { id: task.id, key: task.key, title: "Écran d'accueil & menu", status: 'todo' });
    const pr = await req('POST', `/api/tasks/${task.id}/pr`, {});
    assert.equal(pr.status, 200); assert.equal(pr.body.url, 'https://github.com/octo-stub/demo/pull/1');
    assert.equal((await req('GET', `/api/tasks/${task.id}`)).body.status, 'review');
    assert.ok(readFileSync(join(t.sb.stubState, 'gh', 'pr-calls'), 'utf8').includes(`--head ${name} --base main --title ${task.key} Écran d'accueil & menu`));
  });

  it('agents d\'une branche: pas ceux d\'une branche voisine au nom plus long (feat/login, feat/login-v2)', async () => {
    assert.equal((await req('POST', '/api/git/demo/branch', { name: 'feat/login' })).status, 200);
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB sleep 2.5', { branch: 'feat/login-v2' }) });
    try {
      await waitFor(() => t.hub.runs.get(id)!.state === 'running', 20_000, 'run en cours');
      const g = (await req('GET', '/api/git/demo?force=1')).body;
      assert.deepEqual(entry(g, 'feat/login-v2')?.agents.map((a: any) => a.runId), [id]);
      assert.deepEqual(entry(g, 'feat/login')?.agents, [], 'personne ne travaille sur feat/login');
    } finally { await t.hub.runs.cancel(id).catch(() => {}); await settle(t.hub, id).catch(() => {}); }
  });

  it('POST /api/tasks/:id/commit: l\'espace de la dernière session qui a tourné, pas une reprise refusée au démarrage ni une session annulée avant', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB write notes-g6.txt brouillon', { branch: 'feat/g6' }) });
    assert.equal((await settle(t.hub, a)).state, 'done');
    const b = t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('reprise', { branch: 'feat/g6', role: 'inconnu' }), wt_of: a } });
    const rb = await settle(t.hub, b); assert.equal(rb.state, 'failed'); assert.match(rb.note ?? '', /démarrage refusé: rôle inconnu/);
    t.hub.db.run('UPDATE nodes SET paused=1 WHERE id=?', 'dev');                  // en attente, jamais démarrée, puis annulée
    const c = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('jamais lancée', { branch: 'feat/g6' }) });
    try { await t.hub.runs.cancel(c); } finally { t.hub.db.run('UPDATE nodes SET paused=0 WHERE id=?', 'dev'); }
    assert.equal(t.hub.runs.get(c)!.state, 'cancelled');
    const task = (await req('POST', '/api/tasks', { project: 'demo', title: 'Notes du dev' })).body; t.hub.tasks.update(task.id, { branch: 'feat/g6' });
    const r = await req('POST', `/api/tasks/${task.id}/commit`, { message: 'Notes du dev' });
    assert.equal(r.status, 200, r.body?.error); assert.equal(r.body.committed, true);
    assert.equal(gitOut(join(t.sb.root, 'nodes', 'dev', 'work', '.wt', a), 'log', '-1', '--format=%s'), 'Notes du dev', 'commit dans l\'espace de la session qui a tourné');
  });

  it('POST /api/tasks/:id/commit à la relecture: le commit va dans la branche de la tâche, pas dans l\'espace détaché du testeur', async () => {
    const prId = await t.hub.engine.start(pipe([
      { id: 'task', type: 'input' },
      { id: 'build', type: 'agent', role: 'build', node_cap: 'build', push: true, prompt: 'STUB write page.txt v1\nSTUB commit page\nSTUB write brouillon.txt à garder' },
      { id: 'test', type: 'agent', role: 'qa', node_cap: 'qa', detach: true, verdict: '.hub/verdict.json', prompt: 'STUB write rapport.txt notes du testeur\nSTUB verdict gitapi pass' },
      { id: 'review', type: 'gate' },
    ], [{ id: 's', from: 'task', to: 'build', handoff: { task: true } }, { id: 'b', from: 'build', to: 'test' }, { id: 'r', from: 'test', to: 'review', when: 'pass' }]), 'Page avec brouillon');
    await waitFor(() => t.hub.db.get(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId), 30_000, 'porte de relecture');
    const task = t.hub.tasks.list('demo').find(x => x.pipelineRunId === prId)!;
    const c = await req('POST', `/api/tasks/${task.id}/commit`, { message: 'Brouillon du dev' });
    assert.equal(c.status, 200); assert.equal(c.body.committed, true);
    const work = t.sb.work('dev', 'demo');
    assert.ok(isAncestor(work, c.body.sha, task.branch!), `le commit ${c.body.sha} est dans ${task.branch}`);
    assert.equal(gitOut(work, 'show', '--name-only', '--format=', c.body.sha), 'brouillon.txt');
  });
});

describe('deux serveurs DEV: la référence Git est le premier', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev1', caps: ['build'], max_parallel: 2 }, { id: 'dev2', caps: ['build'], max_parallel: 2 }] });
    server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const post = async (path: string, body: unknown) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const runOn = async (nodeId: string, prompt: string, branch: string, push = true) => {
    const id = t.hub.runs.launch({ nodeId, task: agentTask(prompt, { branch }) });
    const r = await settle(t.hub, id); assert.equal(r.state, 'done', r.note ?? ''); if (push) await t.hub.runs.push(id); return r;
  };

  it('branche poussée depuis l\'autre serveur: seulement distante dans l\'arbre, diff lu sur origin', async () => {
    await runOn('dev2', 'STUB write autre.txt de dev2\nSTUB commit depuis dev2', 'feat/autre');
    const g = await t.hub.git.graph('demo', true);
    assert.equal(g.node, 'dev1');
    const e = g.branches.find(b => b.name === 'feat/autre');
    assert.deepEqual([e?.local, e?.remote, e?.subject], [false, true, 'depuis dev2']);
    const d = await t.hub.git.diff('demo', 'feat/autre');
    assert.equal(d.node, 'dev1'); assert.deepEqual(d.files, [{ path: 'autre.txt', add: 1, del: 0 }]);
  });

  it('branche créée depuis le hub puis travaillée sur l\'autre serveur: le diff montre ce travail', async () => {
    await t.hub.git.createBranch('demo', 'feat/partagee');
    await runOn('dev2', 'STUB write page.txt de dev2\nSTUB commit page', 'feat/partagee');
    await t.hub.git.graph('demo', true);
    assert.deepEqual((await t.hub.git.diff('demo', 'feat/partagee')).files, [{ path: 'page.txt', add: 1, del: 0 }]);
  });

  it('tâche travaillée sur l\'autre serveur: Commit puis Push mettent le commit sur origin', async () => {
    const task = (await post('/api/tasks', { project: 'demo', title: 'Note de dev2' })).body;
    const name = (await post(`/api/tasks/${task.id}/branch`, {})).body.branch;
    await runOn('dev2', 'STUB write note.txt de dev2', name, false);
    const c = await post(`/api/tasks/${task.id}/commit`, { message: 'Note de dev2' });
    assert.equal(c.status, 200); assert.equal(c.body.committed, true);
    const p = await post(`/api/tasks/${task.id}/push`, {});
    assert.equal(p.status, 200, p.body?.error);
    assert.match(gitOut(t.sb.origin('demo'), 'ls-tree', '--name-only', name), /^note\.txt$/m, 'le commit fait sur dev2 est sur origin');
  });

  it('fenêtre d\'une branche: Push part du serveur où elle a été travaillée; sa PR passe la tâche liée « À relire »', async () => {
    ghLogin(t.sb);
    const task = (await post('/api/tasks', { project: 'demo', title: 'Page de dev2' })).body;
    const name = (await post(`/api/tasks/${task.id}/branch`, {})).body.branch;                  // créée et poussée par dev1 (référence)
    await runOn('dev2', 'STUB write page-dev2.txt de dev2\nSTUB commit page de dev2', name, false);   // commit resté sur dev2
    const p = await post('/api/git/demo/push', { branch: name });
    assert.equal(p.status, 200, p.body?.error); assert.equal(p.body.node, 'dev2');
    assert.match(gitOut(t.sb.origin('demo'), 'ls-tree', '--name-only', name), /^page-dev2\.txt$/m, 'le commit fait sur dev2 est sur origin');
    const pr = await post('/api/git/demo/pr', { branch: name, title: 'Page de dev2' });
    assert.equal(pr.status, 200, pr.body?.error); assert.equal(pr.body.url, 'https://github.com/octo-stub/demo/pull/1');
    assert.equal(t.hub.tasks.get(task.id).status, 'review');
  });
});

describe('deux serveurs DEV qui ont le dépôt: arbres fusionnés, push depuis le serveur qui a la branche (vrais nœuds locaux)', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ nodes: [{ id: 'dev1', caps: ['build'], max_parallel: 2 }, { id: 'dev2', caps: ['build'], max_parallel: 2 }] });
    // dernière santé connue: les deux serveurs ont cloné le dépôt
    for (const id of ['dev1', 'dev2']) t.hub.db.run('INSERT INTO nodes(id, last_health) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET last_health=excluded.last_health', id, JSON.stringify({ repos: { demo: 'ok' } }));
    server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const req = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const entry = (g: any, name: string) => g.branches.find((b: any) => b.name === name);
  const runOn = async (nodeId: string, prompt: string, branch: string, push = false) => {
    const id = t.hub.runs.launch({ nodeId, task: agentTask(prompt, { branch }) });
    const r = await settle(t.hub, id, 60_000); assert.equal(r.state, 'done', r.note ?? ''); if (push) await t.hub.runs.push(id); return id;
  };

  it('branche jamais poussée sur dev2: dans l\'arbre avec son serveur, ses commits « pas encore poussés »; poussée depuis dev2 sans espace de travail', async () => {
    const id = await runOn('dev2', 'STUB write a.txt a\nSTUB commit dev2 a\nSTUB write b.txt b\nSTUB commit dev2 b', 'feat/seul-dev2');
    await runOn('dev1', 'STUB write c.txt c\nSTUB commit dev1 c', 'feat/dev1', true);
    const g = (await req('GET', '/api/git/demo?force=1')).body;
    assert.deepEqual([g.node, g.nodes, g.warn], ['dev1', ['dev1', 'dev2'], null]);
    const b = entry(g, 'feat/seul-dev2');
    assert.deepEqual([b.local, b.remote, b.node, b.ahead, b.behind], [true, false, 'dev2', 2, 0]);
    assert.deepEqual(g.commits.filter((c: any) => !c.pushed).map((c: any) => [c.subject, c.nodes]), [['dev2 b', ['dev2']], ['dev2 a', ['dev2']]]);
    const d1 = entry(g, 'feat/dev1');
    assert.deepEqual([d1.local, d1.remote, d1.node, d1.ahead, d1.behind, d1.remoteSha === d1.sha], [true, true, 'dev1', 0, 0, true]);
    assert.equal(g.commits.find((c: any) => c.subject === 'dev1 c').pushed, true);
    // l'espace de travail de l'agent nettoyé: la session ne dit plus où est la branche, l'arbre le sait
    await t.hub.runs.cleanup(id);
    const p = await req('POST', '/api/git/demo/push', { branch: 'feat/seul-dev2' });
    assert.equal(p.status, 200, p.body?.error); assert.equal(p.body.node, 'dev2');
    assert.ok(branchExists(t.sb.origin('demo'), 'feat/seul-dev2'));
    const g2 = (await req('GET', '/api/git/demo')).body;                                 // cache vidé par le push
    const b2 = entry(g2, 'feat/seul-dev2');
    assert.deepEqual([b2.local, b2.remote, b2.ahead, b2.remoteSha === b2.sha], [true, true, 0, true]);
    assert.ok(g2.commits.every((c: any) => c.pushed), 'tout est sur origin');
  });

  it('branche sur les deux serveurs (à jour sur dev1, en avance sur dev2): montrée depuis dev2; Push sans serveur part de dev2, le serveur demandé pousse sa copie', async () => {
    assert.equal((await req('POST', '/api/git/demo/branch', { name: 'feat/deux' })).body.node, 'dev1', 'créée et poussée depuis la référence');
    const id = await runOn('dev2', 'STUB write deux.txt de dev2\nSTUB commit suite sur dev2', 'feat/deux');
    await t.hub.runs.cleanup(id);
    const g = (await req('GET', '/api/git/demo?force=1')).body; const b = entry(g, 'feat/deux');
    assert.deepEqual([b.node, b.ahead, b.copies.map((c: any) => [c.node, c.ahead])], ['dev2', 1, [['dev1', 0], ['dev2', 1]]]);
    const d = await req('GET', `/api/git/demo/diff?branch=feat%2Fdeux&node=dev2`);
    assert.equal(d.status, 200, d.body?.error); assert.equal(d.body.node, 'dev2'); assert.deepEqual(d.body.files, [{ path: 'deux.txt', add: 1, del: 0 }]);
    // le serveur demandé (dev1) n'a rien à pousser: il le dit; le commit de dev2 ne part pas à la place de sa copie
    const p = await req('POST', '/api/git/demo/push', { branch: 'feat/deux', node: 'dev1' });
    assert.equal(p.status, 200, p.body?.error); assert.deepEqual([p.body.node, p.body.upToDate], ['dev1', true]);
    assert.doesNotMatch(gitOut(t.sb.origin('demo'), 'ls-tree', '--name-only', 'feat/deux'), /^deux\.txt$/m, 'le commit de dev2 attend son propre push');
    // sans serveur: la copie qui a le travail (dev2)
    const q = await req('POST', '/api/git/demo/push', { branch: 'feat/deux' });
    assert.equal(q.status, 200, q.body?.error); assert.deepEqual([q.body.node, q.body.upToDate], ['dev2', undefined]);
    assert.match(gitOut(t.sb.origin('demo'), 'ls-tree', '--name-only', 'feat/deux'), /^deux\.txt$/m, 'le commit de dev2 est sur origin');
    const again = await req('POST', '/api/git/demo/push', { branch: 'feat/deux', node: 'dev2' });
    assert.equal(again.status, 200, again.body?.error); assert.deepEqual([again.body.node, again.body.upToDate], ['dev2', true], 'serveur demandé, déjà à jour');
  });

  it('push demandé à un serveur que le dernier arbre (périmé) dit à jour: c\'est sa copie, avec le commit de la tâche, qui part', async () => {
    const w1 = t.sb.work('dev1', 'demo'); const w2 = t.sb.work('dev2', 'demo'); const origin = t.sb.origin('demo');
    const ci = (w: string, f: string, m: string) => { writeFileSync(join(w, f), `${m}\n`); gitId(w, 'add', '-A'); gitId(w, 'commit', '-qm', m); };
    await t.hub.git.createBranch('demo', 'feat/perime');                                     // créée et poussée par dev1
    gitId(w2, 'fetch', '-q', 'origin'); gitId(w2, 'checkout', '-qb', 'feat/perime', 'origin/feat/perime'); ci(w2, 'c2.txt', 'c2 sur dev2'); gitId(w2, 'checkout', '-q', '--detach');
    const b = (await t.hub.git.graph('demo', true)).branches.find(x => x.name === 'feat/perime')!;
    assert.deepEqual(b.copies!.map(c => [c.node, c.ahead]), [['dev1', 0], ['dev2', 1]], 'dernier arbre: dev1 à jour, dev2 ↑1');
    // sans relire l'arbre: dev2 pousse (une étape « push: true »), dev1 récupère ce travail puis committe (la tâche)
    gitId(w2, 'push', '-q', 'origin', 'feat/perime');
    gitId(w1, 'fetch', '-q', 'origin'); gitId(w1, 'checkout', '-q', 'feat/perime'); gitId(w1, 'merge', '-q', '--ff-only', 'origin/feat/perime');
    ci(w1, 'c1.txt', 'c1 sur dev1 (la tâche)'); gitId(w1, 'checkout', '-q', '--detach');
    assert.deepEqual(await t.hub.git.push('demo', 'feat/perime', 'dev1'), { node: 'dev1', branch: 'feat/perime', pushed: true });
    assert.equal(gitOut(origin, 'log', '-1', '--format=%s', 'feat/perime'), 'c1 sur dev1 (la tâche)', 'le commit demandé est sur origin');
  });

  it('un serveur sans réponse: l\'arbre de l\'autre, avec un avertissement', async () => {
    const hub = join(t.sb.root, 'nodes', 'dev2', 'hub', 'bin', 'entry.sh'); const keep = readFileSync(hub, 'utf8');
    writeFileSync(hub, '#!/usr/bin/env bash\necho "connexion refusée" >&2\nexit 255\n');
    try {
      const g = (await req('GET', '/api/git/demo?force=1')).body;
      assert.deepEqual([g.node, g.nodes], ['dev1', ['dev1']]);
      assert.equal(g.warn, 'dev2 ne répond pas (connexion refusée) : ses branches locales ne sont pas montrées');
      assert.ok(entry(g, 'main') && entry(g, 'feat/dev1'), 'les branches de dev1 et d\'origin restent');
    } finally { writeFileSync(hub, keep); }
  });
});
