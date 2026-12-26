// Mode debug (src/debug.ts): simulateurs, réglages d'une session, application complète avec un vrai Chromium partagé (faux
// docker, faux claude), relevé des erreurs, tours de l'assistant, bugs → tâches, et la page du hub (Playwright).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { makeHub, waitFor, sleep, stubCalls, openTab, type TestHub } from './helpers.ts';
import { pushExample, useChrome } from '../src/sandbox.ts';
import { createServerFor } from '../src/server.ts';
import { createHub } from '../src/hub.ts';
import { AccountReader, actText, DEBUG_LIMITS, parseReport } from '../src/debug.ts';
import { debugPayload, SIM_IDS, simPages } from '../src/sims.ts';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter((p): p is string => !!p && existsSync(p))[0];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 1 }, { id: 'vm', caps: ['docker'], max_parallel: 1 }];

/** Un hub avec une VM Docker, un vrai navigateur et l'application d'essai sur la branche feat/boutique. */
async function debugHub(): Promise<TestHub> {
  const t = makeHub({ nodes: NODES });
  const d = join(t.sb.root, 'nodes', 'qa1', 'hub', 'docker'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=127.0.0.1\n');
  const c = join(t.sb.brains, 'projects', 'demo'); mkdirSync(c, { recursive: true }); writeFileSync(join(c, 'team.yml'), 'hosts: [{ node: vm, mode: test-host }]\n'); t.hub.forgetConf('demo');
  useChrome(t.sb);
  pushExample(t.sb, 'demo', 'feat/boutique', 'debug-app');
  const img = await t.hub.transport.exec(t.hub.nodes().find(n => n.id === 'vm')!, 'docker-browser-image'); assert.equal(img.code, 0, img.stderr);
  return t;
}
const dockerState = (t: TestHub) => JSON.parse(readFileSync(join(t.sb.stubState, 'docker.json'), 'utf8'));
const ready = async (t: TestHub, id: string) => { await waitFor(() => { const s = t.hub.debug.row(id); if (s.state === 'failed') throw new Error(`session en échec : ${s.note}`); return s.state === 'ready'; }, 60_000, 'application prête'); return t.hub.debug.row(id); };
/** La page de l'application, pour savoir où cliquer; les gestes passent par la visionneuse, comme ceux de la personne. */
async function appPage(t: TestHub, run: string): Promise<{ b: Browser; p: Page; click: (sel: string) => Promise<void>; type: (s: string) => Promise<void> }> {
  const c = dockerState(t).containers.find((x: any) => x.Name === `/syshub-browser-${run}`); const b = await chromium.connectOverCDP(`http://127.0.0.1:${c._cdp}`);
  const p = await waitFor(() => b.contexts()[0]?.pages().find(x => /^http/.test(x.url())), 15_000, 'page de l\'application'); const send = (x: object) => t.hub.browsers.call(run, '/input', x);
  return { b, p, click: async (sel) => { await p.locator(sel).scrollIntoViewIfNeeded(); const r = (await p.locator(sel).boundingBox())!; const at = { x: r.x + r.width / 2, y: r.y + r.height / 2 }; await send({ t: 'down', b: 0, ...at }); await send({ t: 'up', b: 0, ...at }); }, type: async (s) => { for (const k of s) await send({ t: 'key', key: k, code: '' }); } };
}

describe('mode debug: réglages et textes', () => {
  it('compte rendu de l\'assistant: dernier bloc json, sinon tout le message; clics en une phrase, jamais la valeur tapée', () => {
    const r = parseReport('Je regarde.\n```json\n{"reply":"Voilà","findings":[{"title":"Prix faux"},3],"noise":["i_000000000001"]}\n```\n');
    assert.deepEqual([r.reply, r.findings, r.noise], ['Voilà', [{ title: 'Prix faux' }], ['i_000000000001']]);
    assert.equal(parseReport('Avant.\n```json\n{"findings":[]}\n```').reply, 'Avant.');
    assert.equal(parseReport('Simple réponse').reply, 'Simple réponse');
    assert.equal(parseReport('```json\n{cassé\n```').findings.length, 0);
    assert.equal(actText({ act: 'click', tag: 'button', name: 'Réserver' }), 'Clic sur le bouton « Réserver »');
    assert.equal(actText({ act: 'fill', tag: 'input', name: 'Mot de passe' }), 'Saisie dans le champ « Mot de passe »');
  });
  it('variables: celles des simulateurs choisis, puis celles de la personne par service', () => {
    const p = debugPayload(['mail', 'didit'], [{ service: '*', name: 'A', value: '1' }, { service: 'back', name: 'B', value: '$x' }], 'syshub-browser-r_abcdef');
    assert.equal(p.sims, true); assert.equal(p.simEnv.SMTP_HOST, 'hub-sim'); assert.equal(p.simEnv.DEV_SIMULATION, undefined); assert.deepEqual(p.hosts, { 'verification.didit.me': '%SIM%/didit' });
    assert.deepEqual(p.env, { '*': { DEV_SIMULATION: 'false', A: '1' }, back: { B: '$x' } }); assert.equal(debugPayload([], [], 'x').sims, false);
    // Mollie et Cal.com simulés ensemble: l'application prend aussi ses propres simulations; l'un en « Réel »: jamais
    const all = debugPayload([...SIM_IDS], [{ service: '*', name: 'SEED_CLINICS', value: '2' }], 'x', 'full'); assert.equal(all.env['*']!.DEV_SIMULATION, 'true'); assert.deepEqual([all.env['*']!.SEED_MODE, all.env['*']!.SEED_CLINICS], ['lots', '2'], 'la personne a le dernier mot');
    assert.equal(all.hosts['api.mollie.com'], '%SIM%/mollie'); assert.equal(all.hosts['api.cal.com'], '%SIM%/calcom'); const real = debugPayload(['calcom'], [], 'x', 'light'); assert.equal(real.env['*']!.DEV_SIMULATION, 'false'); assert.equal(real.env['*']!.SEED_MODE, 'minimal'); assert.equal(real.hosts['api.mollie.com'], undefined);
    assert.deepEqual(simPages(['calcom', 'mail'], 'http://10.0.0.1:9'), { 'app.cal.com': 'http://10.0.0.1:9/calcom' });
  });
  it('comptes de démonstration: lus dans les journaux de l\'application, avec leur rôle; une ligne ordinaire n\'en crée pas', () => {
    const r = new AccountReader(); assert.equal(r.read('Login: system@mail.com | clinic@mail.com | doctor@mail.com | patient@mail.com'), false, 'sans mot de passe, rien à proposer'); assert.equal(r.read('  Password:   123456'), true);
    assert.deepEqual(r.list().map(a => [a.email, a.role, a.pass]), [['system@mail.com', 'Administration', '123456'], ['clinic@mail.com', 'Clinique', '123456'], ['doctor@mail.com', 'Médecin', '123456'], ['patient@mail.com', 'Patient', '123456']]);
    assert.equal(r.read('  - lea@mail.com (PATIENT)'), true); assert.equal(r.list().at(-1)!.role, 'Patient'); for (const l of ['Password reset sent to a@b.ch', 'mail sent to paul@mail.com', 'password: trop court x', 'x'.repeat(600)]) assert.equal(r.read(l), false, l);
    assert.deepEqual(new AccountReader(r.list()).list(), r.list(), 'gardés après un redémarrage du hub');
  });
  it('variables enregistrées: jamais rendues, clé de production refusée, gardées si la valeur n\'est pas renvoyée', async () => {
    const t = makeHub({ nodes: NODES, start: false });
    try {
      const dbg = t.hub.debug; assert.deepEqual(dbg.saveEnv('demo', [{ service: '*', name: 'MOLLIE_API_KEY', value: 'test_abc' }]), [{ service: '*', name: 'MOLLIE_API_KEY' }]);
      assert.deepEqual(dbg.saveEnv('demo', [{ service: '*', name: 'MOLLIE_API_KEY' }, { service: 'back', name: 'X', value: 'y' }]).length, 2);
      const f = join(t.sb.data, 'debug', 'env', 'demo.json'); assert.match(readFileSync(f, 'utf8'), /test_abc/); assert.ok(!JSON.stringify(dbg.setup('demo')).includes('test_abc'));
      for (const [bad, re] of [[{ name: 'K', value: 'live_1234567' }, /clé de production/], [{ name: 'NODE_OPTIONS', value: 'x' }, /refusé/], [{ name: 'A B', value: 'x' }, /refusé/], [{ name: 'K', value: 'a\nb' }, /une seule ligne/], [{ name: 'NEUVE' }, /valeur manquante/]] as const) assert.throws(() => dbg.saveEnv('demo', [{ service: '*', ...bad }]), re);
    } finally { await t.close(); }
    const seul = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }], start: false });
    try { const m = seul.hub.debug.setup('demo').missing!; assert.ok(m); assert.throws(() => seul.hub.debug.start('demo', { branch: 'main' }), (e: Error) => e.message === m); } finally { await seul.close(); }
  });
});

describe('mode debug: jamais sans ses réglages', () => {
  it('réglages absents, illisibles, ou pas de VM Docker: le script refuse, l\'application ne part pas sans simulateurs', () => {
    const d = mkdtempSync(join(tmpdir(), 'syshub-dbg-')); const script = join(import.meta.dirname, '..', 'node', 'scripts', 'preview.sh');
    const run = (debug: string) => spawnSync('bash', [script], { cwd: d, encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH, HOME: d, HUB_DEBUG: debug } });
    try {
      writeFileSync(join(d, 'index.html'), 'ok'); writeFileSync(join(d, 'bad.json'), 'pas du json'); writeFileSync(join(d, 'ok.json'), JSON.stringify(debugPayload(['mail'], [], 'x')));
      for (const [f, re] of [['absent.json', /réglages du mode debug absents ou illisibles/], ['bad.json', /réglages du mode debug absents ou illisibles/], ['ok.json', /a besoin de la VM Docker/]] as const) {
        const r = run(join(d, f)); assert.equal(r.status, 1, r.stdout); assert.match(r.stdout, re); assert.ok(!existsSync(join(d, f)), 'réglages effacés');
      }
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe('mode debug: une session complète', { skip: !CHROME && 'pas de Chrome sur cette machine' }, () => {
  it('application et simulateurs lancés, erreurs relevées, assistant, contrôle de l\'écran, tâches, arrêt propre', async () => {
    const t = await debugHub(); let app: Awaited<ReturnType<typeof appPage>> | null = null;
    try {
      const dbg = t.hub.debug; dbg.saveEnv('demo', [{ service: '*', name: 'COULEUR', value: 'secret-de-test-42' }]);
      const id = dbg.start('demo', { branch: 'feat/boutique', watch: 'errors' }).id;
      assert.throws(() => dbg.start('demo', {}), /déjà ouverte/);
      const s = await ready(t, id); const run = s.app_run; const V = () => dbg.view(id, true);
      const names = () => dockerState(t).containers.map((c: any) => c.Name).sort(); assert.deepEqual(names(), [`/hub-${run}-app`, `/hub-${run}-hub-sim`, `/syshub-browser-${run}`]);
      assert.deepEqual(dockerState(t).connects.map((c: string[]) => c[1]), [`syshub-browser-${run}`], 'le navigateur rejoint le réseau de l\'application');
      app = await appPage(t, run); assert.match(await app.p.title(), /Boutique/);
      // les variables de la session arrivent dans l'application, et nulle part ailleurs
      const port = new URL(s.url!).port; assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/env`)).json(), { couleur: 'secret-de-test-42' });
      const qa = join(t.sb.root, 'nodes', 'qa1'); assert.ok(!existsSync(join(qa, 'hub', 'debug', `${run}.json`))); assert.ok(!existsSync(join(qa, 'hub', 'runs', run, 'debug.json')));
      assert.ok(!readdirSync(join(qa, 'work', '.wt', run, '.hub')).some(f => /debug\.env|preview-compose/.test(f)), 'fichiers de variables effacés');
      assert.ok(!JSON.stringify([V(), dbg.setup('demo'), t.hub.runs.get(run), t.hub.db.all('SELECT * FROM logs')]).includes('secret-de-test-42'));

      // erreur JavaScript: relevée par le hub avec les gestes et une capture, puis expliquée par l'assistant (qui ne peut pas cliquer)
      await app.click('#promo');
      const err = await waitFor(() => V().items.find(i => i.kind === 'error'), 15_000, 'erreur relevée'); assert.match(err.title, /TypeError/); assert.ok(err.steps.includes('Clic sur le bouton « Appliquer le code promo »'), err.steps.join('|'));
      await waitFor(() => V().items.find(i => i.id === err.id)?.explained, 30_000, 'expliquée par l\'assistant'); await waitFor(() => V().items.find(i => i.id === err.id)?.shot, 10_000, 'capture');
      const calls = () => stubCalls(t.sb).filter(c => c.args.some(a => a.includes('RELEVÉ')));
      const deny = (c: { args: string[] }) => c.args[c.args.indexOf('--disallowedTools') + 1]!.split(','); assert.ok(deny(calls()[0]!).includes('mcp__hubbrowser__browser_click')); assert.ok(deny(calls()[0]!).includes('Edit'));
      const all = () => calls().every(c => deny(c).includes('mcp__hubbrowser__browser_resize')); assert.ok(all(), 'la taille suit la fenêtre de la personne');
      assert.ok(!calls()[0]!.args.includes('auto'), 'jamais en mode auto');
      // la même erreur: comptée, pas répétée
      await app.click('#promo'); await waitFor(() => V().items.find(i => i.id === err.id)!.count === 2, 10_000, 'comptée');

      // e-mail: gardé par le simulateur, son lien s'ouvre dans le navigateur de test
      await app.click('#mail'); await app.type("lea.o'neil-2@exemple.test"); await app.click('#f button');
      const m = await waitFor(() => V().box.find((x: any) => x.kind === 'mail') as any, 20_000, 'e-mail dans la boîte d\'envoi'); assert.equal(m.subject, 'Ta réservation est confirmée'); assert.equal(m.to, "lea.o'neil-2@exemple.test", 'ponctuation comprise'); assert.equal(m.links.length, 1);
      await waitFor(() => V().events.some(e => e.text === 'Saisie dans le champ « Adresse e-mail »'), 5000, 'saisie notée'); assert.ok(!V().events.some(e => e.text.includes('neil')), 'jamais ce qui est tapé');
      await dbg.open(id, m.links[0]); await waitFor(async () => (await app!.p.title()) === 'Confirmée', 10_000, 'lien ouvert'); await dbg.open(id, `${s.url}/`); await waitFor(async () => (await app!.p.title()) === 'Boutique de démo', 10_000, 'retour à l\'accueil');
      // API qui plante: la requête et l'erreur du conteneur
      await app.click('#avis'); await waitFor(() => V().items.some(i => i.kind === 'request' && /\/api\/avis échoue \(500\)/.test(i.title)) && V().items.some(i => i.kind === 'container' && /table « avis » introuvable/.test(i.title)), 20_000, 'requête et conteneur');
      // Didit, écrit en dur dans le code: détourné vers le simulateur, la décision revient à l'application
      await app.click('#id'); await waitFor(() => /\/didit\/verify\//.test(app!.p.url()), 15_000, 'page de vérification simulée'); await app.p.click('button[value=ok]');
      await waitFor(() => V().events.some(e => e.text === 'identité : Approved'), 15_000, 'webhook reçu par l\'application'); await waitFor(() => /status=Approved/.test(app!.p.url()), 10_000, 'retour');

      // discussion: l'assistant peut agir, la personne reprend la main
      await waitFor(() => !V().turn, 30_000, 'assistant libre'); dbg.message(id, 'Clique pour moi\nSTUB tool mcp__hubbrowser__browser_click\nSTUB sleep 20');
      await waitFor(() => V().turn?.acting, 20_000, 'l\'assistant contrôle l\'écran'); const last = calls()[calls().length - 1]!; assert.ok(all(), 'même quand il contrôle l\'écran'); assert.ok(!deny(last).includes('mcp__hubbrowser__browser_click')); assert.ok(last.args.includes('--resume'), 'même conversation');
      await waitFor(async () => JSON.parse((await t.hub.browsers.call(run, '/log?after=999999')).data.toString()).held, 5000, 'écran tenu');
      await t.hub.browsers.call(run, '/input', { t: 'take' }); await waitFor(() => !V().turn, 20_000, 'assistant arrêté'); assert.match(V().chat.at(-1)!.text, /La main est à toi/);
      dbg.message(id, 'Que tester ensuite ?'); await waitFor(() => V().chat.some(c => c.by === 'agent' && /Que tester ensuite/.test(c.text)), 30_000, 'réponse');
      await dbg.setDevice(id, 'iphone'); await waitFor(async () => (await app!.p.evaluate('innerWidth').catch(() => 0)) === 393, 10_000, 'taille iPhone');

      // bugs → tâches, ignorer, ajouter le sien
      const r = dbg.createTask(err.id); assert.equal(r.created, true); assert.equal(dbg.createTask(err.id).created, false); const task = t.hub.tasks.get(r.task.id) as any;
      assert.match(task.description, /Comment le reproduire\n1\. /); assert.match(task.description, /Branche feat\/boutique/); assert.equal(t.hub.db.get<{ n: number }>('SELECT COUNT(*) n FROM task_files WHERE task_id=?', task.id)!.n, 1, 'capture jointe');
      // images collées: gardées avec le bug, puis jointes à sa tâche (en premier: c'est la couverture)
      const pic = t.hub.uploads.save(PNG, 'panier.png'); const withPic = dbg.addByUser(id, { title: 'Le total est coupé', images: [pic.id] }); assert.deepEqual(V().items.find(i => i.id === withPic.id)!.images.map(x => x.id), [pic.id]);
      assert.ok(t.hub.db.get('SELECT 1 FROM upload_refs WHERE upload_id=? AND kind=? AND ref=?', pic.id, 'debug', withPic.id), 'gardée même sans tâche'); assert.throws(() => dbg.addByUser(id, { title: 'x', images: ['u_000000000000'] }), /image inconnue/);
      const kt = t.hub.tasks.get(dbg.createTask(withPic.id).task.id) as any; assert.equal(kt.attachments[0].id, pic.id); assert.equal(kt.cover, `/api/uploads/${pic.id}`);
      const own = dbg.addByUser(id, { title: 'Le bouton est trop petit', text: 'Sur iPhone' }); dbg.ignore(own.id, true); assert.equal(V().items.find(i => i.id === own.id)!.state, 'ignored'); assert.throws(() => dbg.ignore(err.id, true), /déjà sa tâche/);
      assert.equal(t.hub.runs.list().some(x => x.purpose === 'debug'), false, 'les tours de l\'assistant ne noient pas les sessions');

      await dbg.stopSession(id); assert.equal(V().state, 'stopped'); await waitFor(() => names().length === 0, 30_000, 'conteneurs supprimés'); await waitFor(() => !t.hub.browsers.row(run), 10_000, 'navigateur rendu');
      assert.equal(V().items.length > 3, true, 'les bugs restent');
    } finally { await app?.b.close().catch(() => {}); await t.close(); }
  });

  it('un service qui plante: noté, redémarré, la session continue; hub redémarré: elle reprend; application introuvable: échec clair', async () => {
    const t = await debugHub(); let h2: ReturnType<typeof createHub> | null = null;
    try {
      // navigateur de test plus lent que l'application (machine chargée): attendu, la session n'échoue pas
      const br = t.hub.browsers as any; const call = br.call.bind(br); let miss = 2; br.call = async (k: string, path: string, body: any, ms?: number) => { if (body?.t === 'nav' && miss-- > 0) throw new Error('socket hang up'); return call(k, path, body, ms); };
      const id = t.hub.debug.start('demo', { branch: 'feat/boutique', watch: 'asked', sims: ['mail'] }).id; const s = await ready(t, id);
      assert.ok(miss < 1, 'réessayé'); br.call = call;
      const ctr = () => dockerState(t).containers.find((c: any) => c.Name === `/hub-${s.app_run}-app`); process.kill(-ctr()._pid, 'SIGKILL');
      await waitFor(() => t.hub.debug.view(id).items.some(i => i.kind === 'down'), 20_000, 'arrêt noté').catch(() => {});
      await waitFor(() => ctr()?.State.Status === 'running', 40_000, 'redémarré'); assert.equal(t.hub.debug.row(id).state, 'ready');
      await t.hub.stop(); h2 = createHub({ ...t.sb.cfg }); h2.reload(); h2.start(); assert.equal(h2.debug.row(id).state, 'ready');
      await waitFor(() => h2!.debug.view(id).page?.title === 'Boutique de démo', 15_000, 'relevé repris'); h2.debug.addByUser(id, { title: 'Encore là' });
      await h2.debug.stopSession(id); await waitFor(() => !dockerState(t).containers.length, 30_000, 'ménage');
      const bad = h2.debug.start('demo', { branch: 'n-existe-pas', sims: [] }).id; await waitFor(() => h2!.debug.row(bad).state === 'failed', 40_000, 'échec'); assert.ok(h2.debug.row(bad).note);
      assert.equal(h2.debug.forget('demo'), 2);
    } finally { if (h2) await h2.stop(); await t.close().catch(() => {}); }
  });

  it('recette front + API: simulateurs à la place des vrais services, variables par service, base laissée telle quelle', async () => {
    const t = await debugHub();
    try {
      writeFileSync(join(t.sb.brains, 'projects', 'demo', 'review.compose.yaml'), `x-hub-open: front
services:
  db: { image: "mysql:8.0", environment: { MYSQL_ROOT_PASSWORD: "\${HUB_SECRET}" } }
  api:
    build: { context: "\${HUB_REPO_DEMO}" }
    ports: ["4000"]
    environment: ["SMTP_HOST=smtp.vrai-service.example", "JWT=\${HUB_SECRET}"]
    depends_on: [db]
  front:
    build: { context: "\${HUB_REPO_DEMO}", args: { COULEUR: rouge, API: "http://\${HUB_DOCKER_ADDR}:\${HUB_PORT_API}" } }
    ports: ["3000"]
    environment: { NODE_OPTIONS: "--max-old-space-size=256" }
`);
      t.hub.debug.saveEnv('demo', [{ service: '*', name: 'COULEUR', value: 'ble$u "x"' }, { service: 'front', name: 'SEUL_FRONT', value: 'oui' }]);
      const id = t.hub.debug.start('demo', { branch: 'feat/boutique', watch: 'asked' }).id;
      const by = await waitFor(() => { const l = dockerState(t).containers.filter((c: any) => c.State.Status === 'running'); const m = Object.fromEntries(l.map((c: any) => [c.Config.Labels['com.docker.compose.service'] ?? 'autre', Object.fromEntries(c.Config.Env.map((x: string) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]))])); return m.front && m.api && m.db && m['hub-sim'] ? m : null; }, 60_000, 'services démarrés') as Record<string, Record<string, string>>;
      assert.match(by.api!.SMTP_HOST!, /^(hub-sim|127\.0\.0\.1)$/, 'jamais le vrai serveur d\'e-mails'); assert.equal(by.api!.DEV_SIMULATION, 'true'); assert.match(by.api!.JWT!, /^[0-9a-f]{48}$/); assert.ok(by.api!.DIDIT_WEBHOOK_SECRET);
      assert.equal(by.front!.COULEUR, 'ble$u "x"'); assert.equal(by.front!.SEUL_FRONT, 'oui'); assert.equal(by.api!.SEUL_FRONT, undefined); assert.match(by.front!.NODE_OPTIONS!, /^--max-old-space-size=256 --import=data:/);
      assert.deepEqual(Object.keys(by.db!), ['MYSQL_ROOT_PASSWORD'], 'une image toute faite ne reçoit rien'); await t.hub.debug.stopSession(id); await waitFor(() => !dockerState(t).containers.length, 30_000, 'tout supprimé');
    } finally { await t.close(); }
  });

  it('projet Laravel sans aucun réglage: simulateurs sous ses noms de variables, appels externes détournés, données et erreurs du projet', async () => {
    const t = await debugHub();
    try {
      const d = join(t.sb.root, 'lv'); const git = (...a: string[]) => execFileSync('git', a, { cwd: d, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' } });
      execFileSync('git', ['clone', '-q', t.sb.origin('demo'), d]); mkdirSync(join(d, 'public')); writeFileSync(join(d, 'artisan'), ''); writeFileSync(join(d, 'public/index.php'), ''); writeFileSync(join(d, 'index.html'), '<title>Boutique</title>');
      writeFileSync(join(d, 'composer.json'), '{"require":{"php":"^8.2","laravel/framework":"^11.0"}}'); writeFileSync(join(d, '.env.example'), 'DB_CONNECTION=mysql\nFILESYSTEM_DISK=s3\nMAIL_HOST=smtp.vrai.example\n'); git('checkout', '-qB', 'feat/laravel'); git('add', '-A'); git('commit', '-qm', 'laravel'); git('push', '-q', 'origin', 'feat/laravel');
      t.hub.db.run(`UPDATE nodes SET last_health=? WHERE id='dev'`, JSON.stringify({ stacks: { demo: 'laravel' } })); assert.deepEqual(t.hub.debug.setup('demo').data.map(x => x.id), ['seed', 'empty']);
      const id = t.hub.debug.start('demo', { branch: 'feat/laravel', watch: 'asked', data: 'empty' }).id; const s = await ready(t, id); const st = dockerState(t);
      const ctr = (n: string) => st.containers.find((c: any) => c.Name === `/hub-${s.app_run}-${n}-1`); const env = (n: string) => Object.fromEntries(ctr(n).Config.Env.map((x: string) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]));
      const e = env('app'); assert.match(e.MAIL_HOST, /^(hub-sim|127\.0\.0\.1)$/); assert.equal(e.MAIL_MAILER, 'smtp'); assert.match(e.AWS_ENDPOINT, /\/s3$/); assert.match(e.MOLLIE_KEY, /^test_/); assert.equal(e.HUB_SEED, '0'); assert.equal(e.HUB_SIM_PORT, '8080'); assert.equal(e.FILESYSTEM_DISK, undefined, 'le disque s3 du projet va au simulateur');
      assert.deepEqual(Object.keys(env('db')).filter(k => /MAIL|AWS|HUB|MOLLIE/.test(k)), [], 'la base ne reçoit rien');
      // un service écrit en dur dans le code: son nom mène aux simulateurs, avec un certificat accepté par le seul service PHP
      const ca = st.lastUp.configs['hub-sim-ca'].content; assert.match(ca, /BEGIN CERTIFICATE/); assert.match(st.lastUp.services.app.configs[0].target, /^\/etc\/ssl\/certs\/[0-9a-f]{8}\.0$/); assert.deepEqual(st.lastUp.services.db.configs, []);
      const sim = env('hub-sim'); assert.equal(sim.SIM_TLS_CERT, ca); assert.equal(sim.SIM_APPS, 'app:8080'); assert.match(sim.SIM_HOSTS, /"api\.mollie\.com":"http/); assert.ok(st.lastUp.services['hub-sim'].networks.default.aliases.includes('api.mollie.com')); assert.ok(!Object.keys(e).some(k => /TLS/.test(k)), 'la clé reste chez les simulateurs');
      // journal de Laravel: une seule erreur, son message pour titre, sa pile dans le détail
      appendFileSync(join(t.sb.stubState, 'ctr', `${ctr('app').Id}.log`), '[2026-01-01 10:00:00] local.INFO: tout va bien\n[2026-01-01 10:00:01] local.ERROR: Panier introuvable {"userId":3,"exception":"[object] (RuntimeException(code: 0): Panier introuvable at /app/app/Panier.php:12)\n[stacktrace]\n#0 /app/routes/web.php(9): Panier->total()\n"}\n');
      const bug = await waitFor(() => t.hub.debug.view(id, true).items.find(i => i.kind === 'container'), 20_000, 'erreur du journal'); assert.equal(bug.title, 'app : Panier introuvable'); assert.match(bug.seen ?? '', /Panier->total/); assert.equal(t.hub.debug.view(id, true).items.filter(i => i.kind === 'container').length, 1);
      await t.hub.debug.stopSession(id); await waitFor(() => !dockerState(t).containers.length, 30_000, 'tout supprimé');
    } finally { await t.close(); }
  });

  it('données de test (Playwright): comptes en un clic, boîte e-mail, argent et IBAN de chaque clinique, retrait, agenda', async () => {
    const t = await debugHub(); const srv = createServerFor(t.hub); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const b = await chromium.launch({ executablePath: CHROME!, headless: true }); let app: Awaited<ReturnType<typeof appPage>> | null = null;
    try {
      const p = await b.newPage({ viewport: { width: 1500, height: 950 } }); const errs: string[] = []; p.on('pageerror', e => errs.push(e.message)); await p.goto(base); await openTab(p as any, 'debug'); await p.waitForSelector('#dbg-start');
      assert.deepEqual(t.hub.debug.setup('demo').data, [], 'recette sans données de départ: rien à choisir'); const full = p.getByRole('button', { name: 'Complètes' }); assert.equal(await full.count(), 0);
      writeFileSync(join(t.sb.brains, 'projects', 'demo', 'review.compose.yaml'), `x-hub-open: app
services:
  app:
    build: { context: "\${HUB_REPO_DEMO}" }
    ports: ["3000"]
    command: ["node", "server.mjs"]
    environment: { SEED_ON_BOOT: "true" }
`);
      t.hub.forgetConf('demo'); await p.reload(); await full.waitFor({ timeout: 10_000 }); assert.equal(await full.getAttribute('aria-pressed'), 'true'); await p.fill('#dbg-branch', 'feat/boutique'); await p.click('#dbg-start'); await p.waitForSelector('#dbg-frame', { timeout: 60_000 });
      const id = await p.evaluate('window.__hub.dbg.id') as string; const run = t.hub.debug.row(id).app_run; app = await appPage(t, run); app.p.setDefaultTimeout(15_000); const V = () => t.hub.debug.view(id, true, true); const env = dockerState(t).containers.find((c: any) => c.Name === `/hub-${run}-app-1`).Config.Env as string[]; assert.ok(env.includes('SEED_MODE=lots') && env.includes('DEV_SIMULATION=true'));

      // comptes: lus dans le journal de l'application; « Utiliser » connecte le navigateur partagé, sans compter ses essais comme des bugs
      await p.click('#dbg-t-acc'); await p.locator('.dbg-accs li').nth(2).waitFor({ timeout: 20_000 }); assert.match((await p.locator('#dbg-accs').textContent())!, /demo-1234[\s\S]*Administration[\s\S]*Clinique[\s\S]*Patient/);
      await p.click('[data-key="use:clinic@boutique.test"]'); await waitFor(async () => (await app!.p.locator('#cnx').textContent({ timeout: 1000 }).catch(() => '')) === 'clinic@boutique.test', 45_000, 'connecté dans l\'application'); await assert.rejects(t.hub.debug.login(id, 'inconnu@boutique.test'), /n'a pas accepté cette connexion/);
      assert.deepEqual(V().items.map(i => i.title), [], 'chercher la page de connexion n\'est pas un bug');

      // boîte e-mail: un e-mail par rendez-vous des exemples; sa mise en page à une adresse à part, sans script
      await p.click('#dbg-t-sims'); await p.locator('.dbg-row').nth(3).waitFor({ timeout: 45_000 }); assert.equal(await p.locator('.dbg-row.new').count(), 4); await p.locator('.dbg-row').first().click(); await p.waitForSelector('.dbg-letter iframe');
      assert.match((await p.frameLocator('.dbg-letter iframe').locator('h1').textContent())!, /Rendez-vous confirmé/); assert.equal(await p.locator('.dbg-row.new').count(), 3); const src = (await p.getAttribute('.dbg-letter iframe', 'src'))!; assert.match(src, /^\/mail\/[a-f0-9]{48}$/);
      const page = await fetch(base + src); assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/); assert.match(page.headers.get('content-security-policy')!, /sandbox/); assert.equal(page.headers.get('cache-control'), 'no-store'); assert.equal((await fetch(`${base}/mail/${'0'.repeat(48)}`)).status, 404);
      await p.click('[data-key="plain:true"]'); assert.match((await p.locator('.dbg-letter .body').textContent())!, /CHF reçus/); await p.click('#dbg-allread'); await waitFor(async () => (await p.locator('.dbg-row.new').count()) === 0, 5000, 'tout lu');

      // argent de chaque clinique: IBAN à vérifier, retrait à accepter; le hub agit avec le compte d'administration de l'application
      await p.click('[data-key="sub:pay"]'); const alpes = p.locator('.dbg-clinic[data-clinic="1"]'), lac = p.locator('.dbg-clinic[data-clinic="2"]'); await alpes.waitFor({ timeout: 20_000 }); const can = (c: typeof alpes) => c.locator('.can strong').textContent().then(x => x!.replace(/[^0-9.,]/g, ''));
      assert.deepEqual([await can(alpes), await can(lac)], ['119.50', '169.50']); assert.match((await lac.textContent())!, /IBAN à vérifier[\s\S]*dès que son IBAN est vérifié[\s\S]*DE89370400440532013000/);
      await p.click('[data-key="ibok:2"]'); await lac.locator('.bdg', { hasText: 'IBAN vérifié' }).waitFor({ timeout: 15_000 }); await alpes.getByRole('button', { name: 'Accepter le retrait' }).click(); await alpes.locator('.bdg', { hasText: 'versé' }).waitFor({ timeout: 15_000 });
      assert.equal(await can(alpes), '119.50'); assert.match((await alpes.textContent())!, /Solde dans l'application\s*119\.50/);

      const home = async () => { await t.hub.debug.open(id, `${t.hub.debug.row(id).url}/`); await waitFor(async () => (await app!.p.title().catch(() => '')) === 'Boutique de démo', 15_000, 'accueil'); };
      // Cal.com refuse l'e-mail du patient: la réservation payée échoue, on le voit dans l'agenda et dans l'e-mail reçu
      await p.click('[data-key="sub:cal"]'); await p.click('[data-key="mode:email"]'); await p.waitForSelector('[data-key="mode:email"].on'); await home(); await app.click('#payer'); await waitFor(() => /\/mollie\/checkout\//.test(app!.p.url()), 15_000, 'page de paiement simulée'); await app.p.click('button[value=paid]');
      await p.locator('.dbg-pays .bdg', { hasText: 'refusé' }).waitFor({ timeout: 25_000 }); assert.match((await p.locator('.dbg-pays li').first().textContent())!, /Attendee email is invalid/); await p.click('[data-key="sub:mail"]'); await p.locator('.dbg-row', { hasText: 'n\'a pas pu être créé' }).waitFor({ timeout: 20_000 });
      // un lien vers le vrai site du service ouvre sa page simulée
      await home(); await app.click('#agenda'); await waitFor(async () => /Connecter un agenda/.test((await app!.p.locator('h1').first().textContent({ timeout: 1000 }).catch(() => '')) ?? ''), 15_000, 'Cal.com simulé');
      assert.deepEqual(errs, []); await t.hub.debug.stopSession(id); await p.click('[data-key="sub:pay"]').catch(() => {}); await waitFor(() => !dockerState(t).containers.length, 30_000, 'tout supprimé');
    } finally { await app?.b.close().catch(() => {}); await b.close(); srv.closeAllConnections(); srv.close(); await t.close(); }
  });

  it('page « Mode debug » (Playwright): formulaire, navigateur partagé, panneau, 2e fenêtre, tâche en un clic', async () => {
    const t = await debugHub(); const srv = createServerFor(t.hub); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const b = await chromium.launch({ executablePath: CHROME!, headless: true }); let app: Awaited<ReturnType<typeof appPage>> | null = null; const every = DEBUG_LIMITS.watchEveryMs; DEBUG_LIMITS.watchEveryMs = 1000;
    try {
      const p = await b.newPage({ viewport: { width: 1440, height: 900 } }); const errs: string[] = []; p.on('pageerror', e => errs.push(e.message)); await p.goto(base); await openTab(p as any, 'debug');
      await p.waitForSelector('#dbg-start'); assert.equal(await p.locator('.dbg-sims li').count(), SIM_IDS.length); await p.fill('#dbg-branch', 'feat/boutique');
      await p.click('#dbg-env-add'); await p.fill('[data-key=env-n0]', 'COULEUR'); await p.fill('[data-key=env-v0]', 'bleu'); assert.equal(await p.getAttribute('[data-key=env-v0]', 'type'), 'password');
      await p.click('#dbg-start'); await p.waitForSelector('#dbg-frame', { timeout: 60_000 }); const id = await p.evaluate('window.__hub.dbg.id') as string; const run = t.hub.debug.row(id).app_run; app = await appPage(t, run);
      const fr = p.frameLocator('#dbg-frame'); await fr.locator('#scr').waitFor({ state: 'visible', timeout: 20_000 }); await fr.locator('body.dbg').waitFor();
      // « Ordinateur »: l'application prend toute la zone libre, sans bande autour, et suit la fenêtre (jamais sous 1280 de large)
      const view = () => app!.p.evaluate('[innerWidth, innerHeight]') as Promise<[number, number]>; const zone = async () => (await fr.locator('main').boundingBox())!; const near = (x: number, y: number) => Math.abs(x - y) <= 2;
      const full = async (what: string) => {
        await waitFor(async () => { const [w, h] = await view(); const z = await zone(); const k = Math.max(1, 1280 / z.width); return near(w, z.width * k) && near(h, z.height * k); }, 15_000, `${what}: la page a la taille de la zone`);
        await waitFor(async () => { const i = (await fr.locator('#scr').boundingBox())!; const z = await zone(); return near(i.width, z.width) && near(i.height, z.height); }, 15_000, `${what}: l'image remplit la zone`);
      };
      await full('à l\'ouverture'); await p.setViewportSize({ width: 2200, height: 1200 }); await full('grande fenêtre'); assert.ok((await view())[0] > 1400); await p.setViewportSize({ width: 1440, height: 900 }); await full('fenêtre réduite');
      // un clic dans l'image du navigateur partagé arrive dans l'application
      const press = async (sel: string) => { await app!.p.locator(sel).scrollIntoViewIfNeeded(); const at = (await app!.p.locator(sel).boundingBox())!; const im = (await fr.locator('#scr').boundingBox())!; const k = im.width / ((await app!.p.evaluate('innerWidth')) as number); await p.mouse.click(im.x + (at.x + at.width / 2) * k, im.y + (at.y + at.height / 2) * k); };
      const vider = app.p.locator('#vider'); app.p.on('dialog', () => {}); await press('#vider'); await fr.locator('#dlg.on').waitFor({ timeout: 10_000 }); assert.equal(await fr.locator('#dt').textContent(), 'Vider le panier ?'); await fr.locator('#dy').click(); await waitFor(async () => (await vider.textContent()) === 'Panier vidé', 10_000, 'réponse à la boîte de dialogue'); await fr.locator('#dlg.on').waitFor({ state: 'hidden' });
      await press('#promo');
      await p.waitForSelector('#dbg-t-bugs .cnt', { timeout: 20_000 }); await p.click('#dbg-t-bugs'); await p.waitForSelector('.dbg-bug.k-found', { timeout: 40_000 });      // surveillance continue: défaut sans erreur technique
      const bug = p.locator('.dbg-bug.k-error').first(); await bug.locator('[data-key^="bo:"]').click(); await bug.locator('.more').waitFor(); await bug.locator('[data-key^="bt:"]').click(); await p.waitForSelector('.dbg-bug.s-task'); assert.equal(t.hub.tasks.list('demo').length, 1);
      // Cmd+V dans « Bugs »: dans un champ, ou sans champ choisi; l'image suit jusqu'à la tâche
      const paste = (sel: string) => p.evaluate(([s, b64]) => { const dt = new DataTransfer(); dt.items.add(new File([Uint8Array.from(atob(b64!), c => c.charCodeAt(0))], 'capture.png', { type: 'image/png' })); const el = document.querySelector(s!)!; if (s === 'body') (document.activeElement as HTMLElement | null)?.blur(); else (el as HTMLElement).focus(); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); }, [sel, PNG.toString('base64')] as [string, string]);
      assert.match((await p.getAttribute('#dbg-bx', 'placeholder'))!, /V pour coller une capture/); assert.equal(await p.getAttribute('#dbg-bt', 'placeholder'), 'Ajouter un bug ou une idée…');
      await paste('#dbg-bt'); await paste('#dbg-bx'); await paste('body'); await p.waitForFunction(() => document.querySelectorAll('.dbg-add .ip-th.ok').length === 3); await p.locator('.dbg-add .ip-x').first().click(); assert.equal(await p.locator('.dbg-add .ip-th').count(), 2);
      await p.fill('#dbg-bt', 'Le total est coupé'); await p.click('#dbg-add-task'); const mine = p.locator('.dbg-bug.k-user.s-task'); await mine.waitFor(); assert.equal(await mine.locator('.thumb').count(), 2); assert.equal(await p.locator('.dbg-add .ip-th').count(), 0, 'le formulaire est vidé');
      const made = t.hub.tasks.list('demo').find(x => x.title === 'Le total est coupé')!; assert.ok((t.hub.tasks.get(made.id) as any).attachments.length >= 2);
      await p.click('#dbg-t-chat'); await p.fill('#dbg-ask', 'Bonjour'); await p.press('#dbg-ask', 'Enter'); await p.waitForSelector('.dbg-msg.user'); await p.locator('.dbg-msg.agent', { hasText: 'Bonjour' }).first().waitFor({ timeout: 40_000 });
      await p.click('#dbg-t-journal'); await p.waitForSelector('.dbg-log .l.me'); await p.click('[data-key="dev:ipad"]'); await p.waitForSelector('[data-key="dev:ipad"].on');
      await waitFor(async () => (await view()).join() === '820,1180', 10_000, 'taille iPad'); await p.setViewportSize({ width: 1500, height: 940 }); await sleep(600); assert.equal((await view()).join(), '820,1180', 'l\'iPad garde sa taille');
      await waitFor(async () => { const i = (await fr.locator('#scr').boundingBox())!; const z = await zone(); return near(i.height, z.height) && i.width < z.width; }, 10_000, 'iPad entier dans la zone');
      await p.click('[data-key="dev:desktop"]'); await p.waitForSelector('[data-key="dev:desktop"].on'); await full('retour à l\'ordinateur');
      // 2e fenêtre: le panneau seul; la page garde le navigateur, et le panneau revient quand elle se ferme
      const [w] = await Promise.all([p.waitForEvent('popup'), p.click('#dbg-win')]); await w.waitForSelector('#dbg-t-bugs'); await w.click('#dbg-t-bugs'); await w.waitForSelector('.dbg-bug'); assert.equal(await w.locator('#side').isVisible(), false); assert.equal(await p.locator('#dbg-panel').isVisible(), false); await full('panneau détaché');
      await w.fill('#dbg-bt', 'Ajouté depuis la 2e fenêtre'); await w.click('#dbg-add'); await w.waitForSelector('.dbg-bug.k-user'); await w.close(); await p.waitForSelector('#dbg-panel', { state: 'visible' }); assert.ok(await p.locator('#dbg-frame').isVisible());
      await p.click('#dbg-stop'); await p.click('#modal .danger'); await p.waitForSelector('#dbg-back:visible', { timeout: 20_000 }); assert.deepEqual(errs, []);
    } finally { DEBUG_LIMITS.watchEveryMs = every; await app?.b.close().catch(() => {}); await b.close(); srv.closeAllConnections(); srv.close(); await sleep(200); await t.close(); }
  });
});
