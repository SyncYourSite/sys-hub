// Projets PHP et Laravel: reconnus sans réglage, lancés dans la VM Docker (relecture et mode debug) sans jamais toucher aux
// vraies valeurs du projet, et PHP installé sur les machines des agents avec la clé du hub, sans mot de passe.
// Avec de vrais conteneurs: test/real/laravel.sh (GitHub Actions).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { debugPayload, LARAVEL_DATA, SIM_IDS } from '../src/sims.ts';
import { MachinePhp } from '../src/machinephp.ts';
import { assertCommand } from '../src/transport.ts';
import { templatePipeline } from '../src/proposals.ts';
import type { NodeConf } from '../src/types.ts';
import { makeHub, waitFor, type TestHub } from './helpers.ts';

const NODE = join(import.meta.dirname, '..', 'node'); const STUB = join(import.meta.dirname, 'stub');
type Files = Record<string, string>;
const put = (d: string, files: Files) => { for (const [f, x] of Object.entries(files)) { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), x); } };
const LARAVEL = (php = '^8.2', more: Files = {}): Files => ({
  artisan: '#!/usr/bin/env php\n', 'composer.json': JSON.stringify({ require: { php, 'laravel/framework': '^11.0' } }), 'public/index.php': '<?php\n',
  'config/database.php': "<?php return ['default' => env('DB_CONNECTION', 'sqlite')];\n", ...more,
});
const under = (dir: string, files: Files): Files => Object.fromEntries(Object.entries(files).map(([k, v]) => [`${dir}/${k}`, v]));

/** La pile que node/laravel.sh écrit pour un projet (sans rien construire): le vrai script, avec les fonctions de preview.sh dont il se sert. */
const HARNESS = `
set -uo pipefail; SIM=\${SIM:-0}; pkg="\${PKG:-}"; project=x; SIMDIR="$NODE_DIR/sim"; mkdir -p .hub
say() { echo "SAY $*"; }; step() { :; }; fail() { echo "FAIL $*"; exit 1; }; to() { shift; "$@"; }; last() { tail -n 3 "$1" | tr '\\n' ' '; }
slug() { printf '%s' "$1" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9' '-'; }; upname() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9' '_'; }
docker_stack() { echo "HOW $2"; }
. "$NODE_DIR/php.sh"; . "$NODE_DIR/laravel.sh"
cf=""; for f in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do [[ -f "$f" ]] && { cf="$f"; break; }; done
lv_here || { echo NONE; exit 0; }; lv_stack "$cf"
`;
interface Stack { out: string; how: string; stack: any; read: (f: string) => string; has: (f: string) => boolean; all: string }
function stackOf(files: Files, fn: (s: Stack) => void, env: Record<string, string> = {}): void {
  const root = mkdtempSync(join(tmpdir(), 'lv-')); const d = join(root, 'projet'); mkdirSync(d); mkdirSync(join(root, 'stub'));
  try {
    put(d, files);
    const r = spawnSync('bash', ['-c', HARNESS], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, NODE_DIR: NODE, HUB_HOME: join(root, 'hub'), HUB_PROJECT: 'demo', STUB_STATE: join(root, 'stub'), ...env } });
    const f = join(d, '.hub', 'laravel.compose.json'); const read = (x: string) => readFileSync(join(d, x), 'utf8');
    const text = existsSync(f) ? readFileSync(f, 'utf8') : 'null';
    fn({ out: r.stdout + r.stderr, how: /^HOW (.*)$/m.exec(r.stdout)?.[1] ?? '', stack: JSON.parse(text), read, has: x => existsSync(join(d, x)), all: text });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const lib = (code: string, ...args: string[]) => execFileSync('bash', ['-c', `. "$PHP_SH"; ${code}`, 'essai', ...args], { encoding: 'utf8', env: { ...process.env, PHP_SH: join(NODE, 'php.sh') } }).trim();
const inDir = <T>(files: Files, fn: (d: string) => T): T => { const d = mkdtempSync(join(tmpdir(), 'lv-')); try { put(d, files); return fn(d); } finally { rmSync(d, { recursive: true, force: true }); } };

describe('PHP et Laravel: reconnaître le projet', () => {
  it('Laravel à la racine ou dans un sous-dossier, PHP simple, rien d\'autre', () => {
    const where = (f: Files) => inDir(f, d => lib('php_where "$1"', d));
    assert.equal(where(LARAVEL()), 'laravel\t.'); assert.equal(where(under('apps/api', LARAVEL())), 'laravel\tapps/api');
    assert.equal(where({ 'index.php': '<?php' }), 'php\t.'); assert.equal(where({ 'public/index.php': '<?php' }), 'php\t.');
    assert.equal(where({ 'package.json': '{}', 'index.html': '' }), ''); assert.equal(where(under('vendor/x', LARAVEL())), '', 'un paquet dans vendor/ n\'est pas le projet');
    assert.equal(where({ artisan: '', 'composer.json': '{"require":{"illuminate/support":"^11"}}' }), '', 'un paquet pour Laravel n\'est pas une application');
  });
  it('version de PHP: celle que composer.json et composer.lock acceptent; aucune si le projet refuse PHP 8', () => {
    const v = (php: string | undefined, lock: string[] = [], platform?: string) => inDir({
      'composer.json': JSON.stringify({ require: { ...(php ? { php } : {}) }, ...(platform ? { config: { platform: { php: platform } } } : {}) }),
      ...(lock.length ? { 'composer.lock': JSON.stringify({ packages: lock.map(p => ({ name: 'a/b', require: { php: p } })) }) } : {}),
    }, d => lib('php_version "$1"', d));
    assert.equal(v('^8.2'), '8.4'); assert.equal(v(undefined), '8.4'); assert.equal(v('~8.2.0'), '8.2'); assert.equal(v('^7.4|^8.0'), '8.4'); assert.equal(v('^8.1', ['>=8.1 <8.4']), '8.3');
    assert.equal(v('8.1.*'), '8.1'); assert.equal(v('^8.1', [], '8.2.10'), '8.2', 'config.platform.php l\'emporte'); assert.equal(v('^7.4'), ''); assert.equal(v('>=8.1, <8.3'), '8.2');
  });
  it('« npm run demo » garde la priorité sur un simple site PHP, pas sur Laravel à la racine', () => {
    stackOf({ 'index.php': '<?php', 'package.json': '{}' }, s => assert.match(s.out, /NONE/), { PKG: 'demo' });
    stackOf(LARAVEL(), s => assert.match(s.how, /^Laravel/), { PKG: 'demo' });
  });
});

describe('PHP et Laravel: la pile lancée sur la VM Docker', () => {
  it('sans aucun fichier Docker: image du hub, base et Redis à côté, file d\'attente; le .env.example sert de départ', () => stackOf(LARAVEL('^8.2', {
    '.env.example': 'APP_NAME="Ma boutique"\nAPP_KEY=\nDB_CONNECTION=mysql\nDB_HOST=127.0.0.1\n# DB_PORT=3306\nDB_PASSWORD=\nCACHE_STORE=redis\nFILESYSTEM_DISK=s3\nSTRIPE_KEY=pk_live_abc\nFLAG=1\n',
    'composer.json': JSON.stringify({ require: { php: '^8.2', 'laravel/framework': '^11.0', 'ext-gd': '*' } }),
  }), s => {
    assert.equal(s.how, 'Laravel, PHP 8.4 et MySQL'); const { app, db, redis } = s.stack.services; assert.equal(s.stack['x-hub-open'], 'app');
    assert.equal(app.build.args.PHP, '8.4'); assert.deepEqual(app.build.args.EXTS.split(' '), ['bcmath', 'gd', 'pcntl', 'pdo_mysql', 'redis']);
    assert.deepEqual(app.ports, [{ target: 8080 }]); assert.ok(!db.ports && !redis.ports, 'base et Redis jamais publiés'); assert.match(db.image, /^mysql:/);
    assert.deepEqual(app.depends_on, { db: { condition: 'service_healthy' }, redis: { condition: 'service_healthy' } });
    assert.equal(app.environment.DB_HOST, 'db'); assert.equal(app.environment.DB_PASSWORD, db.environment.MYSQL_PASSWORD); assert.equal(app.environment.APP_URL, 'http://${HUB_DOCKER_ADDR}:${HUB_PORT_APP}');
    assert.match(app.command[2], /queue:work/);
    const env = s.read('.hub/laravel.env'); assert.match(env, /^APP_NAME="Ma boutique"$/m); assert.match(env, /^FLAG=1$/m); assert.match(env, /^APP_KEY=base64:.{40,}$/m); assert.match(env, /^STRIPE_KEY=$/m, 'une clé de production est vidée');
    assert.equal(env.match(/^APP_KEY=/gm)!.length, 1); assert.match(env, /^FILESYSTEM_DISK=public$/m, 's3 sans simulateur: les fichiers restent dans le conteneur');
    assert.match(s.read('.hub/laravel.Dockerfile.dockerignore'), /^\.env$/m); assert.doesNotMatch(s.read('.hub/laravel.Dockerfile'), /%[A-Z_]+%/);
  }));
  it('rien du tout: SQLite, sans service à côté; clé et mot de passe gardés d\'une relecture à l\'autre (sinon tout est reconstruit)', () => {
    const root = mkdtempSync(join(tmpdir(), 'lv-')); const keys: string[] = [];
    try { for (let i = 0; i < 2; i++) stackOf(LARAVEL(), s => { assert.match(s.how, /SQLite$/); assert.deepEqual(Object.keys(s.stack.services), ['app']); assert.equal(s.stack.services.app.environment.DB_CONNECTION, 'sqlite'); keys.push(s.stack.services.app.environment.APP_KEY); }, { HUB_HOME: root }); }
    finally { rmSync(root, { recursive: true, force: true }); }
    assert.equal(keys[0], keys[1]);
  });
  it('un .env de production dans Git: son serveur de base, ses clés et son mot de passe n\'entrent ni dans l\'image ni dans la pile', () => stackOf(LARAVEL('^8.2', {
    '.env': 'APP_KEY=base64:VRAIE\nDB_CONNECTION=pgsql\nDB_HOST=db.prod.example.com\nDB_USERNAME=vrai\nDB_PASSWORD=vraimotdepasse\nREPORT_DB_HOST=rapports.example.com\nPAY_KEY=live_abcdef\nSTRIPE="sk_live_abc"\nCOULEUR=bleu\n',
    '.env.production': 'PAY_KEY=live_autre\nDB_HOST=db.prod.example.com\n',
    Dockerfile: 'FROM php:8.3-apache\nRUN composer install --no-dev\nCOPY --chown=www-data:www-data . .\n',
  }), s => {
    assert.equal(s.how, 'Laravel, avec le Dockerfile du projet et PostgreSQL'); const { app, db } = s.stack.services;
    assert.equal(app.build.dockerfile, 'Dockerfile'); assert.deepEqual(app.ports, [{ target: 80 }]); assert.ok(!app.command, 'sa propre commande'); assert.match(db.image, /^postgres:/);
    assert.equal(app.environment.APP_ENV, 'staging', 'sans les paquets de développement, « local » planterait');
    const seen = s.all + s.read('.env') + s.read('.env.production') + s.read('.hub/laravel.env');
    assert.deepEqual(seen.split('\n').filter(l => /prod\.example|rapports\.example|live_|VRAIE|vraimotdepasse/.test(l)), []); assert.match(s.read('.env'), /^COULEUR=bleu$/m); assert.match(s.read('.env'), /^DB_HOST=db$/m);
    assert.ok(!s.has('.hub/laravel.base'), 'la copie de travail du vrai .env est supprimée');
  }));
  const FRONT = { 'front/Dockerfile': 'FROM node:22\nCOPY . .\nEXPOSE 3000\n', 'front/package.json': '{}' };
  it('le fichier compose du projet: API et front, base du projet, adresses du navigateur, clés vidées, .env manquant créé', () => stackOf({
    ...under('api', LARAVEL('^8.2', { Dockerfile: 'FROM php:8.2-cli\nCOPY . .\nEXPOSE 8000\nCMD php artisan serve --host=0.0.0.0\n', '.env.example': 'DB_CONNECTION=mysql\nDB_HOST=localhost\n' })), ...FRONT,
    'docker-compose.yml': `services:
  api: { build: ./api, image: "boutique:latest", ports: ["8000:8000"], environment: { DB_HOST: db, APP_ENV: production, PAY_KEY: live_abc } }
  file: { image: "boutique:latest", command: php artisan queue:work }
  front: { build: ./front, ports: ["3000:3000"], environment: { API_URL: "http://localhost:8000/api" } }
  db: { image: "mysql:8.0", ports: ["3306:3306"], environment: { MYSQL_ROOT_PASSWORD: racine, MYSQL_DATABASE: boutique } }
`,
  }, s => {
    assert.equal(s.how, 'Laravel, avec le docker-compose.yml du projet', s.out); const { api, file, front, db } = s.stack.services; assert.equal(s.stack['x-hub-open'], 'front', 'c\'est le front qu\'on regarde');
    for (const x of [api, file]) { assert.equal(x.environment.DB_HOST, 'db'); assert.equal(x.environment.DB_DATABASE, 'boutique'); assert.equal(x.environment.DB_USERNAME, 'root'); assert.equal(x.environment.DB_PASSWORD, 'racine'); assert.equal(x.environment.APP_ENV, 'local'); }
    assert.equal(api.environment.PAY_KEY, ''); assert.equal(front.environment.API_URL, 'http://${HUB_DOCKER_ADDR}:${HUB_PORT_API}/api'); assert.ok(!front.environment.DB_HOST, 'le front ne reçoit rien de la base');
    assert.equal(api.environment.FRONTEND_URL, 'http://${HUB_DOCKER_ADDR}:${HUB_PORT_FRONT}'); assert.ok(!db.ports && db.expose.includes('3306'), 'la base reste dans la pile');
    assert.match(s.read('api/.env'), /^DB_HOST=db$/m);
  }));
  it('fichier compose avec une base, exemple de Laravel resté sur « sqlite » et mots de passe vides: la vraie base, avec un mot de passe de test', () => {
    const of = (db: string, env = '.env.example', app = '', at = 'DB_CONNECTION=sqlite\n') => LARAVEL('^8.2', { Dockerfile: 'FROM php:8.3-cli\nCOPY . .\n', [env]: at, 'docker-compose.yml': `services:\n  app: { build: ., ports: ["8000:8000"]${app} }\n  base: ${db}\n` });
    const same = (s: Stack, conn: string, user: string) => { const { app, base } = s.stack.services; assert.equal(app.environment.DB_CONNECTION, conn, s.out); assert.equal(app.environment.DB_HOST, 'base'); assert.equal(app.environment.DB_USERNAME, user); assert.match(app.environment.DB_PASSWORD, /^[0-9a-f]{32}$/); return base.environment; };
    const blank = '{ image: "mysql:8.4", environment: { MYSQL_DATABASE: "", MYSQL_USER: "", MYSQL_PASSWORD: "", MYSQL_ROOT_PASSWORD: "" } }';
    stackOf(of(blank), s => { const e = same(s, 'mysql', 'root'); assert.deepEqual(e, { MYSQL_DATABASE: 'laravel', MYSQL_ROOT_PASSWORD: s.stack.services.app.environment.DB_PASSWORD }); assert.match(s.read('.env'), /^DB_CONNECTION=mysql$/m); });
    // l'image de MySQL refuse un compte nommé « root »
    stackOf(of('{ image: "mariadb:11", environment: { MARIADB_USER: root, MARIADB_PASSWORD: "", MARIADB_DATABASE: boutique } }'), s => { const e = same(s, 'mariadb', 'root'); assert.ok(!('MARIADB_USER' in e) && !('MYSQL_USER' in e)); assert.equal(e.MYSQL_DATABASE, 'boutique'); });
    stackOf(of('{ image: "mysql:8.4", environment: { MYSQL_USER: moi, MYSQL_ALLOW_EMPTY_PASSWORD: "yes" } }'), s => { const e = same(s, 'mysql', 'moi'); assert.equal(e.MYSQL_PASSWORD, s.stack.services.app.environment.DB_PASSWORD); assert.ok(!e.MYSQL_ROOT_PASSWORD); });
    stackOf(of('{ image: "postgres:17", environment: { POSTGRES_USER: moi, POSTGRES_PASSWORD: "" } }'), s => { assert.equal(same(s, 'pgsql', 'moi').POSTGRES_PASSWORD, s.stack.services.app.environment.DB_PASSWORD); assert.equal(s.stack.services.app.environment.DB_DATABASE, 'moi'); });
    // un vrai .env qui dit « sqlite » est cru, sauf si le fichier compose dit autre chose à l'application
    stackOf(of(blank, '.env'), s => assert.equal(s.stack.services.app.environment.DB_CONNECTION, 'sqlite'));
    stackOf(of(blank, '.env', ', environment: { DB_CONNECTION: mysql }'), s => { same(s, 'mysql', 'root'); });
    stackOf(of(blank, '.env.example', '', 'DB_CONNECTION=mysql\n'), s => { same(s, 'mysql', 'root'); });
  });
  it('clé de chiffrement propre au projet, que rien ne donne: une valeur de test (sinon les données de départ échouent); pas celles des services externes', () => {
    const conf = "<?php return ['hash' => env('APPLICATION_HASH_KEY'), 'sweet' => env('CIPHERSWEET_KEY', null), 'given' => env(\"FIELD_ENCRYPTION_KEY\"), 'empty' => env('DATA_CIPHER_KEY', ''), 'fixed' => env('OLD_HASH_KEY', 'deja'),"
      + " 'pay' => env('MOLLIE_KEY'), 's3' => env('AWS_SSE_ENCRYPTION_KEY'), 'hook' => env('PAY_WEBHOOK_SECRET')];\n";
    const files = LARAVEL('^8.2', { 'config/services.php': conf, '.env.example': 'FIELD_ENCRYPTION_KEY=la-mienne\nDATA_CIPHER_KEY=\n' });
    const check = (s: Stack, dotenv: string) => {
      const e = s.stack.services.app.environment; assert.match(e.APPLICATION_HASH_KEY, /^[0-9a-f]{32}$/, s.out); assert.match(e.CIPHERSWEET_KEY, /^[0-9a-f]{64}$/); assert.match(e.DATA_CIPHER_KEY, /^[0-9a-f]{32}$/);
      for (const k of ['FIELD_ENCRYPTION_KEY', 'OLD_HASH_KEY', 'MOLLIE_KEY', 'AWS_SSE_ENCRYPTION_KEY', 'PAY_WEBHOOK_SECRET']) assert.ok(!(k in e) || e[k] === 'la-mienne', k);
      assert.match(s.read(dotenv), /^FIELD_ENCRYPTION_KEY=la-mienne$/m); assert.match(s.read(dotenv), new RegExp(`^APPLICATION_HASH_KEY=${e.APPLICATION_HASH_KEY}$`, 'm'));
      assert.equal(s.read(dotenv).match(/^DATA_CIPHER_KEY=/gm)!.length, 1);
    };
    stackOf(files, s => check(s, '.hub/laravel.env'));
    // avec le fichier compose du projet: aussi pour la file d'attente, qui reprend la même image
    stackOf({ ...files, Dockerfile: 'FROM php:8.3-cli\nCOPY . .\n', 'compose.yaml': 'services:\n  app: { build: ., image: "moi:latest", ports: ["8000:8000"] }\n  queue: { image: "moi:latest", command: "php artisan queue:work" }\n' }, s => {
      check(s, '.env'); assert.equal(s.stack.services.queue.environment.APPLICATION_HASH_KEY, s.stack.services.app.environment.APPLICATION_HASH_KEY);
    });
  });
  it('Sail, ou php-fpm derrière nginx avec le code monté: ce fichier ne peut pas servir, l\'image du hub le remplace avec la même base', () => {
    stackOf(LARAVEL('^8.2', { 'compose.yaml': 'services:\n  laravel.test: { build: { context: ./vendor/laravel/sail/runtimes/8.4 }, ports: ["80:80"], volumes: [".:/var/www/html"] }\n  pgsql: { image: "postgres:16-alpine" }\n  redis: { image: "redis:alpine" }\n' }), s => {
      assert.equal(s.how, 'Laravel, PHP 8.4 et PostgreSQL'); assert.equal(s.stack.services.db.image, 'postgres:16-alpine'); assert.ok(s.stack.services.redis);
    });
    stackOf(LARAVEL('^8.2', { Dockerfile: 'FROM php:8.3-fpm\nCOPY . .\n', 'docker-compose.yml': 'services:\n  app: { build: ., volumes: ["./:/var/www"] }\n  web: { image: "nginx:alpine", ports: ["8080:80"] }\n  database: { image: "mariadb:10.11", environment: { MARIADB_ROOT_PASSWORD: x } }\n' }), s => {
      assert.equal(s.how, 'Laravel, PHP 8.4 et MariaDB'); assert.equal(s.stack.services.db.image, 'mariadb:10.11'); assert.ok(s.stack.services.app.build.args, 'image du hub, pas php-fpm seul');
    });
  });
  it('sans accès à la VM Docker: refusé avec la raison, jamais servi comme un site de fichiers', () => {
    const root = mkdtempSync(join(tmpdir(), 'lv-')); const run = (files: Files) => {
      const d = mkdtempSync(join(root, 'p-')); put(d, files); mkdirSync(join(root, 'hub'), { recursive: true }); cpSync(NODE, join(root, 'hub', 'bin'), { recursive: true });
      const env: Record<string, string | undefined> = { ...process.env, HUB_HOME: join(root, 'hub'), HUB_PREVIEW_APP: 'app', HUB_PROJECT: 'demo' }; delete env.DOCKER_HOST;
      return spawnSync('bash', [join(NODE, 'scripts', 'preview.sh')], { cwd: d, encoding: 'utf8', timeout: 20_000, env }).stdout;
    };
    try {
      for (const [name, f] of [['Laravel', LARAVEL('^8.2', { 'package.json': '{"scripts":{"dev":"vite","build":"vite build"}}' })], ['PHP', { 'index.php': '<?php' }]] as [string, Files][]) {
        const out = run(f); assert.match(out, new RegExp(`une application ${name} se lance dans des conteneurs, et cette machine n'a pas accès à la VM Docker`), out); assert.doesNotMatch(out, /site statique/); assert.match(out, /"is_error":true/);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('PHP simple: un seul service; un projet limité à PHP 7, ou une base inconnue: dit clairement', () => {
    stackOf({ 'index.php': '<?php' }, s => { assert.equal(s.how, 'PHP 8.4'); assert.deepEqual(Object.keys(s.stack.services), ['app']); assert.ok(!s.stack.services.app.env_file); });
    stackOf(LARAVEL('^7.4'), s => assert.match(s.out, /FAIL .*plus ancienne que PHP 8/));
    stackOf(LARAVEL('^8.2', { '.env.example': 'DB_CONNECTION=sqlsrv\n' }), s => assert.match(s.out, /FAIL .*« sqlsrv » pas prise en charge/));
  });
});

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 1 }, { id: 'vm', caps: ['docker'], max_parallel: 1 }];
const W = (f: string, x: string) => `STUB write ${f} ${x}`;
const flow = `
name: t-laravel
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: ${JSON.stringify([W('artisan', 'php'), W('composer.json', '{"require":{"php":"^8.2","laravel/framework":"^11.0"}}'), W('public/index.php', 'page'), W('index.html', '<h1>Boutique</h1>'), 'STUB commit feat'].join('\n'))} }
  - { id: review, type: gate }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e1, from: task, to: build, label: "Fais-le." }
  - { id: e2, from: build, to: review }
  - { id: e3, from: review, to: ship, when: ok }
`;
const dockerState = (t: TestHub) => JSON.parse(readFileSync(join(t.sb.stubState, 'docker.json'), 'utf8'));

describe('PHP et Laravel: la relecture', () => {
  it('sans recette ni Dockerfile: lancée, base préparée, comptes dits dans la console, tout supprimé après', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const d = join(t.sb.root, 'nodes', 'qa1', 'hub', 'docker'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=127.0.0.1\n');
      const p = join(t.sb.brains, 'projects', 'demo'); mkdirSync(p, { recursive: true }); writeFileSync(join(p, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\n'); t.hub.forgetConf('demo');
      const pr = await t.hub.engine.start(flow, 'La boutique');
      const g = await waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return (i?.state === 'ready' || i?.state === 'failed') && i; }, 90_000, 'application prête');
      const feed = JSON.stringify(t.hub.runs.feed(g.preview_run!, 0));
      assert.equal(info.state, 'ready', feed.slice(-1500)); assert.match(info.how ?? '', /Laravel, PHP 8\.4 et SQLite/); assert.match(feed, /admin@exemple\.test \/ secret-demo \(admin\)/);
      const mine = dockerState(t).containers.filter((c: any) => c.Config.Labels['syshub.owner'] === g.preview_run); assert.equal(mine.length, 1);
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => !dockerState(t).containers.some((c: any) => c.Config.Labels['syshub.owner'] === g.preview_run), 30_000, 'pile supprimée');
    } finally { await t.close(); }
  });
});

describe('PHP et Laravel: le mode debug', () => {
  it('les simulateurs sous les noms de Laravel, et ses propres données de départ', () => {
    const d = debugPayload(SIM_IDS, [], '', 'empty'); assert.equal(d.phpEnv.MAIL_HOST, 'hub-sim'); assert.equal(d.phpEnv.AWS_USE_PATH_STYLE_ENDPOINT, 'true'); assert.match(d.phpEnv.MOLLIE_KEY!, /^test_/);
    assert.equal(d.env['*']!.HUB_SEED, '0'); assert.ok(!('MAIL_HOST' in d.simEnv), 'pas donnés aux services qui ne sont pas en PHP');
    const mail = debugPayload(SIM_IDS.filter(x => x !== 'mail'), [], '', 'seed'); assert.ok(!('MAIL_HOST' in mail.phpEnv), 'e-mail « Réel »: rien de simulé'); assert.equal(mail.env['*']!.HUB_SEED, '1');
    assert.deepEqual(LARAVEL_DATA.map(x => x.id), ['seed', 'empty']);
  });
});

describe('PHP sur les machines des agents', () => {
  it('commande forcée exacte, rien de plus', () => { assert.doesNotThrow(() => assertCommand('php-install')); for (const c of ['php-install x', 'php-install;id', 'php-install\nid']) assert.throws(() => assertCommand(c), /refusée/); });

  const machine = (h: Record<string, unknown> | null, exec: () => Promise<{ code: number; stdout: string; stderr: string }>, busy = false) => {
    const st = { h, n: 0, logs: [] as string[] };
    const php = new MachinePhp({ transport: { exec: () => { st.n++; return exec(); } } as never, node: id => ({ id, caps: ['build'], max_parallel: 1 }) as NodeConf, health: () => st.h, refresh: async () => { st.h = { ...st.h, php: '8.3.6', composer: '2.11.4', php_want: false }; }, busy: () => busy, log: (_n, _l, x) => { st.logs.push(x); }, onChange: () => { /* rien */ } });
    return { st, php };
  };
  const want = { stacks: { boutique: 'laravel' }, php: 'absent', composer: 'absent', php_want: true };
  it('un projet PHP y est cloné et PHP manque: installé tout seul, une seule fois', async () => {
    const { st, php } = machine(want, async () => ({ code: 0, stdout: 'x\n8.3.6\n', stderr: '' })); assert.equal(php.view('m').state, 'wanted');
    php.onHealth('m'); php.onHealth('m'); assert.equal(php.view('m').state, 'installing'); await waitFor(() => php.view('m').state === 'ok', 2000, 'installé');
    assert.equal(st.n, 1); assert.deepEqual(php.view('m'), { state: 'ok', php: '8.3.6', composer: '2.11.4', projects: ['boutique'], error: null }); assert.match(st.logs[0]!, /PHP 8\.3\.6/);
  });
  it('échec: la raison est gardée et l\'essai suivant attend; rien sur une machine occupée, sans projet PHP, ou aux vieux scripts', async () => {
    const { st, php } = machine(want, async () => ({ code: 75, stdout: '', stderr: 'bla\nPHP pas installé : moins de 600 Mo libres sur le disque\n' }));
    php.onHealth('m'); await waitFor(() => php.view('m').state === 'failed', 2000, 'échec noté'); assert.equal(php.view('m').error, 'moins de 600 Mo libres sur le disque'); php.onHealth('m'); assert.equal(st.n, 1);
    for (const [h, busy] of [[want, true], [{ stacks: {}, php_want: false }, false], [{}, false], [null, false]] as const) { const x = machine(h, async () => ({ code: 0, stdout: '8.3.6', stderr: '' }), busy); x.php.onHealth('m'); assert.equal(x.st.n, 0); }
  });
  it('php.sh install: refusé si la machine l\'interdit, sans rien écrire d\'autre', () => inDir({ 'hub/no-php': '' }, d => {
    const r = spawnSync('bash', [join(NODE, 'php.sh'), 'install'], { encoding: 'utf8', env: { ...process.env, HUB_HOME: join(d, 'hub') } }); assert.equal(r.status, 77); assert.match(r.stderr, /interdit sur cette machine/); assert.ok(!existsSync(join(d, 'hub/php/bin')));
  }));
  it('la consigne de l\'agent dit la version, vendor/, les tests et la base; un workflow proposé permet composer et artisan', () => {
    const b = inDir(LARAVEL('~8.2.0'), d => lib('php_brief boutique "$1" laravel .', d)); assert.match(b, /## Projet Laravel : boutique/); assert.match(b, /composer install/); assert.match(b, /php artisan test/); assert.match(b, /Jamais une vraie base/);
    assert.doesNotMatch(inDir({ 'index.php': '' }, d => lib('php_brief site "$1" php .', d)), /artisan/);
    const y = (stack?: string) => templatePipeline({ project: 'x', repo: 'x', nodes: [{ id: 'a', caps: ['build', 'qa'], max_parallel: 1 }], roles: new Set(['build', 'qa']), scripts: new Set(), stack }).yaml;
    assert.match(y('laravel'), /php artisan \*/); assert.match(y('laravel'), /composer install/); assert.doesNotMatch(y(), /composer|artisan/); assert.match(y(), /npm test/);
  });
});
