// Relecture d'un projet qui a une recette de relecture dans les Brains (projects/<projet>/review.compose.yaml): l'application
// COMPLÈTE (front, API, base…) tourne sur la VM Docker, ses services publiés sur l'adresse de la VM (ports choisis par le
// script), le front reçoit l'adresse publique de l'API. Le hub donne le lien direct quand elle répond, et tout est supprimé
// de la VM quand la relecture est décidée.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { makeHub, waitFor, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 1 }, { id: 'vm', caps: ['docker'], max_parallel: 1 }];
const flow = `
name: t-review-stack
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, push: true, tools: [Edit], prompt: "STUB write index.html <h1>Factures de la branche</h1>\\nSTUB write .hub/review.json {\\"summary\\":\\"Factures\\",\\"open\\":\\"/index.html\\"}\\nSTUB commit feat" }
  - { id: review, type: gate }
  - { id: ship, type: command, command: ship }
edges:
  - { id: e1, from: task, to: build, label: "Fais-le." }
  - { id: e2, from: build, to: review }
  - { id: e3, from: review, to: ship, when: ok }
`;
/** Accès à la VM Docker pour la machine de test; la VM du bac à sable a l'adresse 127.0.0.1 (ports publiés joignables). */
const grantDocker = (t: TestHub, node: string) => {
  const d = join(t.sb.root, 'nodes', node, 'hub', 'docker'); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=127.0.0.1\n');
};
const dockerState = (t: TestHub) => { const f = join(t.sb.stubState, 'docker.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { containers: [] }; };
const envOf = (c: any) => Object.fromEntries((c.Config.Env as string[]).map((x) => [x.split('=')[0], x.split('=').slice(1).join('=')]));

describe('relecture: recette du projet dans les Brains, application complète publiée sur la VM', () => {
  it('front + API: ports de la VM choisis, adresse de l\'API donnée au front, lien direct quand il répond, tout supprimé après la décision', async () => {
    const t = makeHub({ nodes: NODES });
    // l'API d'un autre dépôt: un dossier à part (dans un vrai projet, ${HUB_REPO_<DÉPÔT LIÉ>})
    const api = mkdtempSync(join(tmpdir(), 'syshub-api-')); writeFileSync(join(api, 'index.html'), '<p>API en marche</p>');
    try {
      grantDocker(t, 'qa1');
      const p = join(t.sb.brains, 'projects', 'demo'); mkdirSync(p, { recursive: true });
      writeFileSync(join(p, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\n'); t.hub.forgetConf('demo');
      writeFileSync(join(p, 'review.compose.yaml'), `
x-hub-open: front
services:
  db:
    image: mysql:8.0
    environment: { MYSQL_ROOT_PASSWORD: "\${HUB_SECRET}" }
  api:
    build: { context: ${JSON.stringify(api)} }
    ports: ["4000"]
    environment: { FRONTEND_URL: "http://\${HUB_DOCKER_ADDR}:\${HUB_PORT_FRONT}", JWT_SECRET: "\${HUB_SECRET}" }
  front:
    build: { context: "\${HUB_REPO_DEMO}" }
    ports: ["3000"]
    environment: { NEXT_PUBLIC_API_BASE_URL: "http://\${HUB_DOCKER_ADDR}:\${HUB_PORT_API}/api" }
`);
      const pr = await t.hub.engine.start(flow, 'Page des factures');
      const g = await waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture');
      assert.ok(g.preview_run, 'application de la branche lancée');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 90_000, 'application prête');
      assert.equal(info.published, true, 'lien direct sur la VM, sans relais du hub'); assert.equal(info.where, 'docker'); assert.equal(info.host, 'vm');
      assert.match(info.how ?? '', /recette de relecture/); assert.equal(info.open, '/index.html');
      // les conteneurs de la pile: ports publiés sur ceux choisis par le script, variables remplies
      const mine = dockerState(t).containers.filter((c: any) => c.Config.Labels['syshub.owner'] === g.preview_run);
      const by = (s: string) => mine.find((c: any) => c.Config.Labels['com.docker.compose.service'] === s);
      const [front, apiC, db] = [by('front'), by('api'), by('db')]; assert.ok(front && apiC && db, 'front, API et base démarrés');
      const fp = front.NetworkSettings.Ports['3000/tcp'][0].HostPort; const ap = apiC.NetworkSettings.Ports['4000/tcp'][0].HostPort;
      assert.equal(info.url, `http://127.0.0.1:${fp}`, 'le service à ouvrir (x-hub-open), sur son port de la VM');
      assert.equal(envOf(front).NEXT_PUBLIC_API_BASE_URL, `http://127.0.0.1:${ap}/api`, 'le front reçoit l\'adresse publique de l\'API');
      assert.equal(envOf(apiC).FRONTEND_URL, `http://127.0.0.1:${fp}`, 'l\'API connaît l\'origine du front (CORS)');
      assert.match(envOf(apiC).JWT_SECRET, /^[0-9a-f]{48}$/); assert.equal(envOf(db).MYSQL_ROOT_PASSWORD, envOf(apiC).JWT_SECRET, 'un secret par relecture');
      assert.deepEqual(db.NetworkSettings.Ports, {}, 'la base n\'est pas publiée');
      assert.equal(front.Config.Labels['syshub.preview'], t.hub.db.get<{ branch: string }>('SELECT branch FROM pipeline_runs WHERE id=?', pr)!.branch, 'étiquettes du hub');
      // l'humain ouvre le front, qui joint l'API sur la VM
      assert.match(await (await fetch(`${info.url}/index.html`)).text(), /Factures de la branche/);
      assert.match(await (await fetch(`http://127.0.0.1:${ap}/index.html`)).text(), /API en marche/);
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => t.hub.previews.info(g.id)?.state === 'stopped', 30_000, 'aperçu arrêté après la décision');
      await waitFor(() => !dockerState(t).containers.some((c: any) => c.Config.Labels['syshub.owner'] === g.preview_run), 30_000, 'pile supprimée de la VM');
    } finally { await t.close(); rmSync(api, { recursive: true, force: true }); }
  });

  it('construire vite: mêmes ports d\'une relecture à l\'autre du projet (le front garde sa construction), un autre lot si un port est pris; .hub et .git hors de l\'image; dernière image gardée', async () => {
    const t = makeHub({ nodes: NODES });
    const api = mkdtempSync(join(tmpdir(), 'syshub-api-')); writeFileSync(join(api, 'index.html'), '<p>API</p>');
    const port = (svc: string, k: number) => 20000 + Number(execFileSync('cksum', { input: `demo/${svc}/${k}` }).toString().split(' ')[0]) % 10000;
    const lot = (k: number) => ({ front: port('front', k), api: port('api', k) });
    const review = async (what: string) => {
      const pr = await t.hub.engine.start(flow, what);
      return look(await waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture'));
    };
    const look = async (g: { id: string; preview_run: string | null }) => {
      await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.runId === g.preview_run && i?.state === 'ready' && i; }, 90_000, 'application prête');
      const by = (s: string) => dockerState(t).containers.find((c: any) => c.Config.Labels['syshub.owner'] === g.preview_run && c.Config.Labels['com.docker.compose.service'] === s);
      return { g, front: by('front'), ports: { front: Number(by('front').NetworkSettings.Ports['3000/tcp'][0].HostPort), api: Number(by('api').NetworkSettings.Ports['4000/tcp'][0].HostPort) } };
    };
    const decide = async (x: { g: { id: string; preview_run: string | null } }) => {
      await t.hub.engine.decideGate(x.g.id, 'ok', '');
      await waitFor(() => !dockerState(t).containers.some((c: any) => c.Config.Labels['syshub.owner'] === x.g.preview_run), 30_000, 'pile supprimée');
      await waitFor(() => !dockerState(t).images.some((i: string) => i.startsWith(`hub-${x.g.preview_run}-`)), 30_000, 'ses noms d\'images aussi');
    };
    try {
      grantDocker(t, 'qa1');
      const p = join(t.sb.brains, 'projects', 'demo'); mkdirSync(p, { recursive: true });
      writeFileSync(join(p, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\n'); t.hub.forgetConf('demo');
      writeFileSync(join(p, 'review.compose.yaml'), `x-hub-open: front\nservices:\n  api: { build: { context: ${JSON.stringify(api)} }, ports: ["4000"] }\n  front: { build: { context: "\${HUB_REPO_DEMO}", args: { API: "http://\${HUB_DOCKER_ADDR}:\${HUB_PORT_API}" } }, ports: ["3000"] }\n`);
      const a0 = await review('Relecture A');
      assert.deepEqual(a0.ports, lot(0), '1er lot de ports du projet');
      // « Relancer l'application »: la nouvelle attend que l'ancienne rende ses ports et les reprend (front non reconstruit)
      const a = await look({ id: a0.g.id, preview_run: await t.hub.engine.restartPreview(a0.g.id) });
      assert.notEqual(a.g.preview_run, a0.g.preview_run); assert.deepEqual(a.ports, lot(0), 'mêmes ports après « Relancer »');
      assert.ok(!dockerState(t).containers.some((c: any) => c.Config.Labels['syshub.owner'] === a0.g.preview_run), 'l\'ancienne est arrêtée');
      const ign = readFileSync(join(a.front._dir, '.dockerignore'), 'utf8');
      assert.match(ign, /^\.hub$/m, 'fichiers du hub (secret, ports, journaux) hors de l\'image'); assert.match(ign, /^\.git$/m);
      assert.ok(!existsSync(join(api, '.dockerignore')), 'un dossier hors de nos copies de travail n\'est pas touché');
      // en même temps que A: le lot suivant
      const b = await review('Relecture B'); assert.deepEqual(b.ports, lot(1), 'lot 0 pris par A');
      await decide(a); await decide(b);
      const imgs: string[] = dockerState(t).images;
      assert.ok(imgs.includes('syshub-cache/demo-front:last') && imgs.includes('syshub-cache/demo-api:last'), `dernière image de chaque service gardée : ${imgs.join(', ')}`);
      // lot 0 libre d'après docker ps, mais pris entre-temps par autre chose: nouvel essai avec le lot 1
      const st = dockerState(t); st.portTaken = [lot(0).front]; writeFileSync(join(t.sb.stubState, 'docker.json'), JSON.stringify(st));
      const c = await review('Relecture C'); assert.deepEqual(c.ports, lot(1), 'port pris au démarrage: lot suivant');
      assert.ok(t.hub.runs.feed(c.g.preview_run!, 0).some((e: any) => JSON.stringify(e).includes('nouvel essai avec d\'autres ports')), 'dit dans la console');
      await decide(c);
    } finally { await t.close(); rmSync(api, { recursive: true, force: true }); }
  });

  it('front Next.js: son cache de construction gardé d\'une relecture à l\'autre (types vérifiés, code compilé), sans toucher au projet; laissé tel quel au moindre doute', async () => {
    const t = makeHub({ nodes: NODES });
    const NEXT = '{"dependencies":{"next":"16"},"scripts":{"build":"next build"}}';
    const base = 'FROM node:22-alpine AS base\nRUN corepack enable\nWORKDIR /app\n';
    // un dossier par cas (comme un monorepo): Dockerfile, package.json, et la ligne RUN attendue ensuite
    const M = (svc: string, dir = '/app') => `RUN --mount=type=cache,id=syshub-next-demo-${svc},target=${dir}/.next/cache,sharing=private `;
    const cases: Record<string, { df: string; pkg?: string; want: string | null }> = {
      web: { df: `# syntax=docker/dockerfile:1\n${base}FROM base AS builder\nCOPY . .\nRUN pnpm build\nFROM base AS runner\nUSER node\nCMD ["node", "server.js"]\n`, want: `COPY . .\n${M('web')}pnpm build\nFROM base AS runner` },
      lignes: { df: 'FROM --platform=linux/amd64 node:22 AS build\nWORKDIR /srv\nWORKDIR front\nRUN npx prisma generate && \\\n    npm run build\n', want: `${M('lignes', '/srv/front')}npx prisma generate && \\\n    npm run build\n` },
      deja: { df: `${base}RUN --mount=type=cache,target=/app/.next/cache pnpm build\n`, want: null },
      droits: { df: `${base}USER node\nRUN pnpm build\n`, want: null },
      inconnue: { df: 'FROM exemple/node-maison\nWORKDIR /app\nRUN pnpm build\n', want: null },
      variable: { df: 'FROM node:22\nARG D=/app\nWORKDIR $D\nRUN pnpm build\n', want: null },
      vite: { df: `${base}RUN pnpm build\n`, pkg: '{"dependencies":{"vite":"7"},"scripts":{"build":"vite build"}}', want: null },
      // une construction qui efface elle-même .next échouerait sur un cache monté
      efface: { df: `${base}RUN pnpm build\n`, pkg: '{"dependencies":{"next":"16"},"scripts":{"build":"rm -rf .next && next build"}}', want: null },
      avant: { df: `${base}RUN pnpm build\n`, pkg: '{"dependencies":{"next":"16"},"scripts":{"prebuild":"rimraf .next","build":"next build"}}', want: null },
      ligne: { df: `${base}RUN rm -rf .next && pnpm build\n`, want: null },
    };
    const files = Object.entries(cases).flatMap(([k, c]) => [`STUB write ${k}/Dockerfile ${c.df.replace(/\n/g, '\\n')}`, `STUB write ${k}/package.json ${c.pkg ?? NEXT}`, `STUB write ${k}/index.html <p>${k}</p>`]);
    const yml = flow.replace(/prompt: "STUB write index\.html.*?" \}/, () => `prompt: ${JSON.stringify(['STUB write index.html <h1>Monorepo</h1>', ...files, 'STUB commit feat'].join('\n'))} }`);
    assert.notEqual(yml, flow);
    try {
      grantDocker(t, 'qa1');
      const p = join(t.sb.brains, 'projects', 'demo'); mkdirSync(p, { recursive: true });
      writeFileSync(join(p, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\n'); t.hub.forgetConf('demo');
      writeFileSync(join(p, 'review.compose.yaml'), `x-hub-open: web\nservices:\n${Object.keys(cases).map(k => `  ${k}: { build: { context: "\${HUB_REPO_DEMO}/${k}" }${k === 'web' ? ', ports: ["3000"]' : ''} }`).join('\n')}\n`);
      const pr = await t.hub.engine.start(yml, 'Monorepo');
      const g = await waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture');
      await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'ready' && i; }, 90_000, 'application prête');
      const dir = dockerState(t).containers.find((c: any) => c.Config.Labels['syshub.owner'] === g.preview_run && c.Config.Labels['com.docker.compose.service'] === 'web')._dir as string;
      for (const [k, c] of Object.entries(cases)) {
        const got = readFileSync(join(dir, '..', k, 'Dockerfile'), 'utf8');
        if (c.want === null) assert.equal(got, c.df, `${k}: inchangé`); else assert.ok(got.includes(c.want), `${k}:\n${got}`);
        assert.equal((got.match(/syshub-next/g) ?? []).length, c.want === null ? 0 : 1, `${k}: une seule fois`); assert.ok(!existsSync(join(dir, '..', k, 'Dockerfile.syshub')));
      }
      const says = JSON.stringify(t.hub.runs.feed(g.preview_run!, 0));
      assert.match(says, /Front Next\.js \(web\) : son cache de construction est gardé/, 'dit dans la console');
      // la branche du projet, elle, n'a pas bougé
      const br = t.hub.db.get<{ branch: string }>('SELECT branch FROM pipeline_runs WHERE id=?', pr)!.branch;
      const wt = execFileSync('git', ['show', `origin/${br}:web/Dockerfile`], { cwd: join(dir, '..'), encoding: 'utf8' }); assert.equal(wt, cases.web!.df);
      await t.hub.engine.decideGate(g.id, 'ok', '');
      await waitFor(() => t.hub.previews.info(g.id)?.state === 'stopped', 30_000, 'arrêtée');
    } finally { await t.close(); }
  });

  it('front Next.js: compilateur planté (cache abîmé) → un cache neuf, une seule fois, gardé ensuite; erreur du code → rendue tout de suite', async () => {
    const t = makeHub({ nodes: NODES });
    const yml = flow.replace(/prompt: "STUB write index\.html.*?" \}/, () => `prompt: ${JSON.stringify(['STUB write index.html <h1>Front</h1>',
      'STUB write Dockerfile FROM node:22-alpine\\nWORKDIR /app\\nCOPY . .\\nRUN pnpm build\\n', 'STUB write package.json {"dependencies":{"next":"16"},"scripts":{"build":"next build"}}', 'STUB commit feat'].join('\n'))} }`);
    const f = join(t.sb.stubState, 'docker.json'); const set = (x: object) => writeFileSync(f, JSON.stringify({ containers: [], networks: [], volumes: [], images: [], ...dockerState(t), ...x }));
    const review = async (want: 'ready' | 'failed') => {
      const pr = await t.hub.engine.start(yml, 'Front');
      const g = await waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return (i?.state === 'ready' || i?.state === 'failed') && i; }, 90_000, 'application prête ou en échec');
      assert.equal(info.state, want, info.note ?? ''); const says = JSON.stringify(t.hub.runs.feed(g.preview_run!, 0));
      await t.hub.engine.decideGate(g.id, 'ok', ''); await waitFor(() => t.hub.previews.info(g.id)?.state !== 'ready', 30_000, 'arrêtée');
      return { says, note: info.note ?? '' };
    };
    try {
      grantDocker(t, 'qa1');
      const p = join(t.sb.brains, 'projects', 'demo'); mkdirSync(p, { recursive: true });
      writeFileSync(join(p, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\n'); t.hub.forgetConf('demo');
      writeFileSync(join(p, 'review.compose.yaml'), 'services:\n  web:\n    build: { context: "${HUB_REPO_DEMO}" }\n    ports: ["3000"]\n');
      mkdirSync(t.sb.stubState, { recursive: true }); set({ nextCrash: ['syshub-next-demo-web'] });
      const a = await review('ready');
      assert.deepEqual(dockerState(t).ups, ['syshub-next-demo-web', 'syshub-next-demo-web.1']); assert.match(a.says, /nouvel essai avec un cache neuf/);
      const b = await review('ready');                     // la relecture suivante garde le cache neuf, sans repasser par l'abîmé
      assert.deepEqual(dockerState(t).ups.slice(2), ['syshub-next-demo-web.1']); assert.doesNotMatch(b.says, /nouvel essai/);
      set({ nextError: true });
      const c = await review('failed');
      assert.deepEqual(dockerState(t).ups.slice(3), ['syshub-next-demo-web.1'], 'une seule construction'); assert.match(c.note, /docker compose up a échoué/); assert.doesNotMatch(c.says, /nouvel essai/);
      // planté même avec un cache neuf: l'échec est rendu, pas de boucle
      set({ nextError: false, nextCrash: ['syshub-next-demo-web.1', 'syshub-next-demo-web.2'] });
      const d = await review('failed'); assert.deepEqual(dockerState(t).ups.slice(4), ['syshub-next-demo-web.1', 'syshub-next-demo-web.2']); assert.match(d.note, /docker compose up a échoué/);
    } finally { await t.close(); }
  });

  it('Réglages du projet: la recette est vérifiée, publiée dans les Brains (commit + push), relue, et retirée quand elle est vide', async () => {
    const t = makeHub({ nodes: NODES });
    // Brains sous Git avec un dépôt distant, comme sur un vrai hub: la publication doit aller jusqu'au push
    const remote = join(t.sb.root, 'brains-origin.git');
    const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).toString().trim();
    g(t.sb.root, 'init', '-q', '--bare', '-b', 'main', remote);
    g(t.sb.brains, 'init', '-q', '-b', 'main'); g(t.sb.brains, 'add', '-A'); g(t.sb.brains, 'commit', '-q', '-m', 'init');
    g(t.sb.brains, 'remote', 'add', 'origin', remote); g(t.sb.brains, 'push', '-q', '-u', 'origin', 'main');
    const onRemote = () => { try { return g(remote, 'show', 'main:projects/demo/review.compose.yaml'); } catch { return null; } };
    const server = createServerFor(t.hub); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/review-recipe`;
    const put = async (text: string) => { const r = await fetch(base, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }); return { s: r.status, b: await r.json() as any }; };
    try {
      mkdirSync(join(t.sb.brains, 'projects', 'demo'), { recursive: true });
      const f = join(t.sb.brains, 'projects', 'demo', 'review.compose.yaml');
      assert.deepEqual(await (await fetch(base)).json(), { text: '', path: 'projects/demo/review.compose.yaml' });
      for (const [bad, why] of [['services: [', /YAML illisible/], ['image: nginx', /bloc « services »/], ['services:\n  front: { image: nginx }', /aucun service publié/],
        ['x-hub-open: db\nservices:\n  db: { image: mysql }\n  front: { image: nginx, ports: ["80"] }', /x-hub-open/]] as [string, RegExp][]) {
        const r = await put(bad); assert.equal(r.s, 422, bad); assert.match(r.b.errors[0], why); assert.ok(!existsSync(f), 'rien d\'enregistré');
      }
      assert.equal(onRemote(), null);
      const good = 'x-hub-open: front\r\nservices:\r\n  front: { image: nginx, ports: ["80"] }';
      const saved = await put(good); assert.equal(saved.s, 200);
      assert.equal(saved.b.changed, true); assert.equal(saved.b.publish.pushed, true, `publiée : ${saved.b.publish.error ?? ''}`);
      assert.equal(readFileSync(f, 'utf8'), good.replace(/\r\n/g, '\n') + '\n', 'fins de ligne Unix, une fin de ligne finale');
      assert.equal(onRemote(), readFileSync(f, 'utf8').trim(), 'sur le dépôt des Brains, où les machines la prennent');
      assert.match(g(remote, 'log', '-1', '--format=%s', 'main'), /recette de relecture du projet demo/);
      assert.equal((await (await fetch(base)).json() as any).text, readFileSync(f, 'utf8'));
      assert.deepEqual(saved.b.warnings, [], 'rien à signaler');
      const again = await put(good); assert.equal(again.s, 200); assert.equal(again.b.changed, false, 'même texte: rien à publier'); assert.equal(again.b.publish.error, undefined);
      // HUB_SECRET dans « args »: enregistrée quand même, mais le hub dit que chaque relecture reconstruira toute l'image
      const slow = 'x-hub-open: front\nservices:\n  api:\n    build: { context: ., args: { DATABASE_URL: "mysql://app:${HUB_SECRET}@db/x" } }\n'
        + '    environment: { DATABASE_URL: "mysql://app:${HUB_SECRET}@db/x" }\n  front:\n    build: { context: ., args: ["API=http://${HUB_DOCKER_ADDR}:${HUB_PORT_API}"] }\n    ports: ["80"]';
      const warned = await put(slow); assert.equal(warned.s, 200); assert.equal(warned.b.changed, true);
      assert.equal(warned.b.warnings.length, 1, 'seule l\'API (le port du front n\'est pas un secret)'); assert.match(warned.b.warnings[0], /« api » : HUB_SECRET dans « args »/);
      const listed = await put(slow.replace('args: { DATABASE_URL: "mysql://app:${HUB_SECRET}@db/x" }', 'args: ["DATABASE_URL=mysql://app:$HUB_SECRET@db/x"]'));
      assert.equal(listed.b.warnings.length, 1, 'aussi en liste « CLÉ=valeur », sans accolades');
      const fixed = await put(slow.replace('${HUB_SECRET}@db/x" } }', 'build@db/x" } }')); assert.deepEqual(fixed.b.warnings, [], 'valeur fixe: plus rien');
      const gone = await put('  \n'); assert.equal(gone.s, 200); assert.ok(!existsSync(f), 'vide: retirée');
      assert.equal(gone.b.publish.pushed, true); assert.equal(onRemote(), null, 'retirée du dépôt des Brains aussi');
      const none = await put(''); assert.equal(none.s, 200); assert.equal(none.b.changed, false, 'déjà absente: rien à publier'); assert.equal(none.b.publish.error, undefined);
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); }
  });

  it('construction en échec: son journal reste lisible (relecture, console) après le nettoyage de son espace de travail', async () => {
    const t = makeHub({ nodes: NODES });
    const server = createServerFor(t.hub); await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      grantDocker(t, 'qa1');
      const p = join(t.sb.brains, 'projects', 'demo'); mkdirSync(p, { recursive: true });
      writeFileSync(join(p, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\n'); t.hub.forgetConf('demo');
      writeFileSync(join(p, 'review.compose.yaml'), 'services:\n  front:\n    build: { context: "${HUB_REPO_DEMO}" }\n    ports: ["3000"]\n');
      mkdirSync(t.sb.stubState, { recursive: true });
      writeFileSync(join(t.sb.stubState, 'docker.json'), JSON.stringify({ ...dockerState(t), composeFail: true }));
      const pr = await t.hub.engine.start(flow, 'Page des factures');
      const g = await waitFor(() => t.hub.db.get<{ id: string; preview_run: string | null }>(`SELECT id, preview_run FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'failed' && i; }, 60_000, 'échec de la construction');
      assert.match(info.note ?? '', /docker compose up a échoué/);
      const run = info.runId; assert.ok(run, 'le run de l\'application');
      // son espace de travail est nettoyé (le journal n'y est plus)...
      await waitFor(async () => (await t.hub.runs.artifact(run, 'preview-docker.log')) === null || null, 20_000, 'espace de travail nettoyé');
      // ...mais la page le lit encore: gardé par le hub juste avant le nettoyage
      const r = await fetch(`${base}/api/runs/${run}/artifacts/preview-docker.log`);
      assert.equal(r.status, 200);
      assert.match(((await r.json()) as { text: string }).text, /compose up: échec simulé/);
      await t.hub.engine.cancel(pr).catch(() => {});
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); await t.close(); }
  });

  it('recette qui ne publie rien: la relecture dit quoi corriger', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      grantDocker(t, 'qa1');
      const p = join(t.sb.brains, 'projects', 'demo'); mkdirSync(p, { recursive: true });
      writeFileSync(join(p, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\n'); t.hub.forgetConf('demo');
      writeFileSync(join(p, 'review.compose.yaml'), 'services:\n  front:\n    build: { context: "${HUB_REPO_DEMO}" }\n');
      const pr = await t.hub.engine.start(flow, 'Page des factures');
      const g = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, pr), 40_000, 'porte de relecture');
      const info = await waitFor(() => { const i = t.hub.previews.info(g.id); return i?.state === 'failed' && i; }, 60_000, 'échec expliqué');
      assert.match(info.note ?? '', /ne publie aucun service/);
      await t.hub.engine.cancel(pr).catch(() => {});
    } finally { await t.close(); }
  });
});
