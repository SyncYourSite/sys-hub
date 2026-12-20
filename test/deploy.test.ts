import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parse as parseYaml } from 'yaml';
import { createServerFor } from '../src/server.ts';
import { makeHub, type TestHub } from './helpers.ts';

// Ce que le déploiement Docker (Dockerfile, compose.yaml, compose.demo.yaml, docs/deploy.md) attend du hub lui-même:
// une sonde de santé sans jeton qui ne dit rien d'autre, une sauvegarde sûre hub en marche, une démo qui ne s'ouvre
// jamais au réseau sans jeton.

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const NODE_ARGS = ['--disable-warning=ExperimentalWarning', CLI];

/** hubctl comme dans l'image (node src/cli.ts), lancé dans un dossier sans hub.yml, sans réglage HUB_* hérité. */
function hubctl(args: string[], o: { cwd: string; env?: Record<string, string | undefined> }) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('HUB_')) delete env[k];
  for (const [k, v] of Object.entries(o.env ?? {})) { if (v === undefined) delete env[k]; else env[k] = v; }
  const r = spawnSync(process.execPath, [...NODE_ARGS, ...args], { cwd: o.cwd, env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}
const mode = (p: string) => statSync(p).mode & 0o777;
const integrity = (db: DatabaseSync) => String(Object.values(db.prepare('PRAGMA integrity_check').get() ?? {})[0]);

describe('hubctl backup: copie cohérente, privée, vérifiée, jamais par-dessus un fichier', () => {
  let root: string; let data: string; let writer: DatabaseSync;
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'syshub-backup-')); data = join(root, 'data'); mkdirSync(data);
    // une base comme celle du hub (journal WAL), dont les lignes validées sont encore dans le WAL (pas de checkpoint)
    writer = new DatabaseSync(join(data, 'hub.sqlite'));
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (x TEXT)');
    for (const x of ['un', 'deux', 'trois']) writer.prepare('INSERT INTO t (x) VALUES (?)').run(x);
  });
  after(() => { try { writer.close(); } catch { /* déjà fermée */ } rmSync(root, { recursive: true, force: true }); });

  it('sans fichier: l\'usage, code 2', () => {
    const r = hubctl(['backup'], { cwd: root, env: { HUB_DATA: data } });
    assert.equal(r.code, 2, r.err); assert.match(r.err, /usage: hubctl backup <fichier>/);
  });

  it('sans base: code 1, et rien n\'est créé', () => {
    const r = hubctl(['backup', join(root, 'vide', 'copie.sqlite')], { cwd: root, env: { HUB_DATA: join(root, 'nulle-part') } });
    assert.equal(r.code, 1, r.err); assert.match(r.err, /Aucune base à sauvegarder/);
    assert.ok(!existsSync(join(root, 'vide')));
  });

  it('pendant une écriture: les lignes validées (même encore dans le WAL), jamais celles en cours; dossiers 700, fichier 600, intégrité vérifiée', () => {
    assert.ok(statSync(join(data, 'hub.sqlite-wal')).size > 0, 'les lignes validées sont encore dans le WAL');
    writer.exec('BEGIN IMMEDIATE'); writer.prepare('INSERT INTO t (x) VALUES (?)').run('pas validée');
    try {
      const dest = join(root, 'sauvegardes', 'jour', 'hub.sqlite');
      const r = hubctl(['backup', dest], { cwd: root, env: { HUB_DATA: data } });
      assert.equal(r.code, 0, r.err); assert.match(r.out, /Sauvegarde: .*intégrité ok/);
      assert.equal(mode(dest), 0o600, 'la copie contient tout l\'historique: lisible par son propriétaire seulement');
      assert.equal(mode(dirname(dest)), 0o700); assert.equal(mode(join(root, 'sauvegardes')), 0o700);
      const copy = new DatabaseSync(dest, { readOnly: true });
      try {
        assert.deepEqual(copy.prepare('SELECT x FROM t ORDER BY rowid').all().map(row => (row as { x: string }).x), ['un', 'deux', 'trois']);
        assert.equal(integrity(copy), 'ok');
      } finally { copy.close(); }
    } finally { writer.exec('ROLLBACK'); }
  });

  it('n\'écrase jamais un fichier existant: code 1, contenu intact', () => {
    const dest = join(root, 'existant.sqlite'); writeFileSync(dest, 'ne pas toucher');
    const r = hubctl(['backup', dest], { cwd: root, env: { HUB_DATA: data } });
    assert.equal(r.code, 1, r.err); assert.match(r.err, /existe déjà: rien n'est écrasé/);
    assert.equal(readFileSync(dest, 'utf8'), 'ne pas toucher');
  });
});

describe('GET /healthz: la sonde de santé du conteneur (HEALTHCHECK, proxy)', () => {
  const TOKEN = 'jeton-de-test-healthz';
  let t: TestHub; let server: Server; let base: string; let stopped = false;
  before(async () => {
    t = makeHub({ token: TOKEN });
    server = createServerFor(t.hub);
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.closeAllConnections(); await new Promise<void>(ok => server.close(() => ok()));
    if (!stopped) await t.hub.stop();
    rmSync(t.sb.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('sans jeton: 200 et seulement {"ok":true}, jamais en cache, avec les en-têtes de sécurité; le reste exige toujours le jeton', async () => {
    const r = await fetch(`${base}/healthz`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '{"ok":true}');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.headers.get('content-type') ?? '', /^application\/json/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'x-hub-token': TOKEN } })).status, 200);
  });

  it('HEAD: 200 sans corps; toute autre méthode: 404', async () => {
    const h = await fetch(`${base}/healthz`, { method: 'HEAD' });
    assert.equal(h.status, 200); assert.equal(await h.text(), '');
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await fetch(`${base}/healthz`, { method })).status, 404, method);
  });

  it('hubctl backup pendant que ce hub tourne: copie complète et vérifiée de sa vraie base', async () => {
    const dest = join(t.sb.root, 'sauvegardes', 'hub.sqlite');
    const env: NodeJS.ProcessEnv = { ...process.env, HUB_DATA: t.hub.cfg.data }; delete env.HUB_TOKEN;
    const { stdout } = await promisify(execFile)(process.execPath, [...NODE_ARGS, 'backup', dest], { cwd: t.sb.root, env });
    assert.match(stdout, /Sauvegarde: .* \d+ tables, intégrité ok/);
    const copy = new DatabaseSync(dest, { readOnly: true });
    try { assert.ok(copy.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'`).get(), 'la table des runs est dans la copie'); }
    finally { copy.close(); }
  });

  it('base fermée: 503 et {"ok":false}', async () => {
    stopped = true; await t.hub.stop();
    const r = await fetch(`${base}/healthz`);
    assert.equal(r.status, 503); assert.equal(await r.text(), '{"ok":false}');
  });
});

describe('hubctl demo ailleurs que sur 127.0.0.1: jamais sans jeton, sauf --insecure-no-token', () => {
  let root: string;
  before(() => { root = mkdtempSync(join(tmpdir(), 'syshub-demo-host-')); });
  after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it('--host 0.0.0.0 sans HUB_TOKEN: refus, code 2, avant de créer quoi que ce soit', () => {
    const dir = join(root, 'refus');
    const r = hubctl(['demo', '--host', '0.0.0.0', '--port', '0', '--dir', dir, '--no-demo'], { cwd: root });
    assert.equal(r.code, 2, r.err); assert.match(r.err, /Refus: la démo écouterait sur 0\.0\.0\.0 sans HUB_TOKEN/);
    assert.ok(!existsSync(dir));
  });

  it('un HUB_TOKEN vide ne compte pas comme un jeton', () => {
    const r = hubctl(['demo', '--host', '192.0.2.10', '--port', '0', '--dir', join(root, 'vide'), '--no-demo'], { cwd: root, env: { HUB_TOKEN: '' } });
    assert.equal(r.code, 2, r.err); assert.match(r.err, /Refus: la démo écouterait sur 192\.0\.2\.10 sans HUB_TOKEN/);
  });

  it('--insecure-no-token (le conteneur de compose.demo.yaml) lève ce refus', () => {
    // 192.0.2.10 (TEST-NET-1) n'appartient à aucune machine: la démo passe le contrôle, se prépare, puis ne peut pas écouter.
    // Rien n'écoute donc pendant le test, ni ici ni ailleurs.
    const r = hubctl(['demo', '--host', '192.0.2.10', '--port', '0', '--dir', join(root, 'sans-jeton'), '--no-demo', '--insecure-no-token'], { cwd: root });
    assert.doesNotMatch(r.err, /Refus/);
    assert.equal(r.code, 1, r.err); assert.match(r.err, /listen E[A-Z]+/);
  });
});

describe('compose.yaml et compose.demo.yaml: un premier lancement sans erreur affichée, une démo à part', () => {
  // Aucun registre ne publie d'image sys-hub. Sans consigne, Compose cherche d'abord l'image sur Docker Hub, affiche
  // « pull access denied … may require 'docker login' », puis la construit: la commande réussit, mais un inconnu croit
  // qu'elle a échoué. Le CI (job docker) vérifie ce premier lancement avec le vrai Docker; ici, la configuration qui l'assure.
  type Service = { build?: { target?: string }; image?: string; pull_policy?: string; ports?: string[]; profiles?: string[]; volumes?: unknown[]; environment?: Record<string, string> };
  type ComposeFile = { name?: string; services: Record<string, Service>; volumes?: Record<string, unknown> };
  const ROOT = join(import.meta.dirname, '..');
  const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');
  const hub = { text: read('compose.yaml'), file: parseYaml(read('compose.yaml')) as ComposeFile };
  const demo = parseYaml(read('compose.demo.yaml')) as ComposeFile;
  /** Le premier bloc ```sh de la section 3 d'un guide: le démarrage rapide du hub. */
  function quickStart(guide: string) {
    const md = read(guide); const from = md.search(/^## 3\. /m); assert.ok(from >= 0, `${guide}: section 3`);
    const section = md.slice(from, from + md.slice(from).search(/^## 4\. /m));
    return section.match(/```sh\n([\s\S]*?)```/)?.[1] ?? '';
  }

  it('la démo est toujours construite depuis ce dossier, jamais cherchée sur Docker Hub (pull_policy: build)', () => {
    const d = demo.services.demo;
    assert.ok(d.build, 'construite ici'); assert.equal(d.image, 'sys-hub:demo');
    assert.equal(d.pull_policy, 'build');
  });

  it('le hub: la première commande documentée le construit (--build); jamais pull_policy: build, qui casserait les sauvegardes', () => {
    const h = hub.file.services.hub;
    assert.ok(h.build, 'construit ici'); assert.equal(h.image, 'sys-hub:local');
    // Avec pull_policy: build, chaque « docker compose run » reconstruit l'image, et Compose écrit le journal du build sur
    // sa sortie standard: la sauvegarde complète de docs/deploy.md (run … tar -czf - … > sauvegarde.tgz) serait illisible.
    assert.notEqual(h.pull_policy, 'build');
    assert.match(hub.text, /^#\s+docker compose up -d --build\s/m, 'le mode d\'emploi en tête de compose.yaml');
    for (const guide of ['docs/deploy.md', 'docs/deploy.fr.md']) assert.match(quickStart(guide), /^docker compose up -d --build$/m, guide);
  });

  it('sans jeton, l\'erreur de Compose donne la commande de la démo; la démo est un projet à part, sans volume, sur 127.0.0.1', () => {
    // « docker compose --profile demo up » (une ancienne version de la consigne) ou « docker compose up » sans .env
    // s'arrêtent sur le jeton manquant: le message doit mener à la démo, qui n'en demande pas.
    assert.match(String(hub.file.services.hub.environment?.HUB_TOKEN), /^\$\{HUB_TOKEN:\?[^}]*docker compose -f compose\.demo\.yaml up\}$/);
    // Un projet Compose à part: « down -v » sur la démo ne peut pas supprimer les volumes du hub.
    assert.ok(demo.name && hub.file.name && demo.name !== hub.file.name, 'deux noms de projet différents');
    assert.equal(demo.volumes, undefined); assert.equal(demo.services.demo.volumes, undefined);
    for (const [name, s] of Object.entries(hub.file.services)) {
      assert.equal(s.profiles, undefined, `compose.yaml: ${name} sans profil`);
      assert.notEqual(s.build?.target, 'demo', `compose.yaml: ${name} n'est pas la démo`);
    }
    // Ni le hub ni la démo (qui n'a pas de jeton) n'écoutent hors du 127.0.0.1 de l'hôte. Seuls les ports des relais du hub
    // (VS Code, application d'une relecture, navigateur en direct: chacun son propre verrou) peuvent être publiés ailleurs,
    // et seulement si .env le demande (HUB_RELAY_BIND): 127.0.0.1 par défaut, mêmes numéros dedans et dehors.
    const RELAY = '${HUB_RELAY_BIND:-127.0.0.1}:${HUB_RELAY_PORTS:-8800-8819}:${HUB_RELAY_PORTS:-8800-8819}';
    for (const [name, s] of [...Object.entries(hub.file.services), ...Object.entries(demo.services)]) {
      for (const p of s.ports ?? []) if (!(name === 'hub' && p === RELAY)) assert.match(p, /^127\.0\.0\.1:/, `${name}: ${p}`);
    }
    assert.ok(hub.file.services.hub?.ports?.includes(RELAY), 'ports des relais publiés');
    assert.equal(hub.file.services.hub?.environment?.HUB_RELAY_PORTS, '${HUB_RELAY_PORTS:-8800-8819}', 'le hub connaît la même plage');
  });
});

describe('.env (qui contient HUB_TOKEN) est privé dès sa création, quelle que soit la consigne suivie', () => {
  // HUB_TOKEN ouvre tout. Avec l'umask par défaut (022), « cp .env.example .env » crée un fichier que tous les utilisateurs
  // de la machine peuvent lire (644). Chaque consigne qui crée .env le rend donc privé, du README (que le lead complète)
  // jusqu'au message d'erreur de Compose: « cp .env.example .env && chmod 600 .env », ou une redirection sous « umask 077 »,
  // comme le démarrage rapide de docs/deploy.md.
  const ROOT = join(import.meta.dirname, '..');
  const FILES = ['README.md', 'README.fr.md', 'docs/deploy.md', 'docs/deploy.fr.md', '.env.example',
    'compose.yaml', 'compose.demo.yaml', 'compose.override.example.yaml'];
  const ENV = String.raw`(?:\./)?\.env(?![\w.-])`;
  const CP = new RegExp(String.raw`\bcp(?:\s+-[A-Za-z]+)*\s+(?:\./)?\.env\.example\s+${ENV}`, 'g');
  const CHMOD_AFTER = new RegExp(String.raw`^\s*&&\s*chmod\s+0?600\s+${ENV}`);
  // une redirection du shell vers .env, pas la fin d'une balise HTML comme <code>.env</code>
  const REDIRECT = new RegExp(String.raw`(?<![\w"'/])>{1,2}\s*${ENV}`, 'g');

  it('« cp .env.example .env » est toujours suivi de « && chmod 600 .env »; une redirection vers .env suit « umask 077 » sur sa ligne', () => {
    const open: string[] = []; let cps = 0; let redirects = 0;
    for (const f of FILES) {
      if (!existsSync(join(ROOT, f))) continue;
      const text = readFileSync(join(ROOT, f), 'utf8');
      const at = (i: number) => `${f}:${text.slice(0, i).split('\n').length}`;
      for (const m of text.matchAll(CP)) {
        cps++;
        if (!CHMOD_AFTER.test(text.slice(m.index + m[0].length))) open.push(`${at(m.index)}: « ${m[0]} » sans « && chmod 600 .env »`);
      }
      for (const m of text.matchAll(REDIRECT)) {
        redirects++;
        if (!/\bumask\s+0?077\b/.test(text.slice(text.lastIndexOf('\n', m.index) + 1, m.index))) open.push(`${at(m.index)}: « ${m[0]} » sans « umask 077 » avant`);
      }
    }
    assert.ok(cps > 0 && redirects > 0, 'les consignes de compose.yaml, .env.example et docs/deploy*.md sont bien lues');
    assert.deepEqual(open, [], '.env lisible par tous les utilisateurs de la machine');
  });
});
