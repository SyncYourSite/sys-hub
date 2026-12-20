// Images envoyées par l'humain (src/uploads.ts): envoi (POST /api/uploads, types reconnus à leurs octets, 5 Mo, jeton et
// origine), lecture (GET /api/uploads/:id et ses en-têtes), images jointes aux agents (réponse, discussion, interruption,
// correction d'une relecture): déposées dans .hub/attachments/ du worktree par la commande « attach », citées dans la
// consigne. Ménage des images que plus rien ne cite, migration d'une base existante. Faux claude, machines locales.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { makeHub, settle, waitFor, agentTask, events, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { Db } from '../src/db.ts';
import { sniffImage, attachmentsSection, UPLOAD_MAX, UPLOAD_KEEP_MS, Uploads } from '../src/uploads.ts';
import { chainEntry, NO_FIX_WHY } from '../src/pipeline.ts';
import { readPipeline, writePipeline } from '../src/brains.ts';
import type { RunRow, TaskSpec } from '../src/types.ts';

const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 3 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0'), Buffer.alloc(40, 7)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(30, 1)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(30, 2)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
/** Une image PNG unique (contenu différent: autre sha256). */
const png = (n: number) => Buffer.concat([PNG, Buffer.from(`#${n}#${Math.random()}`)]);

async function boot(token?: string) {
  const t = makeHub({ nodes: NODES, token });
  const server = createServerFor(t.hub);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { t, base, close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); } };
}
const up = (base: string, data: Buffer, type = 'image/png', headers: Record<string, string> = {}) =>
  fetch(base + '/api/uploads', { method: 'POST', headers: { 'content-type': type, ...headers }, body: new Uint8Array(data) });
const J = { 'content-type': 'application/json' };
const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method: 'POST', headers: { ...J, ...headers }, body: JSON.stringify(body) });
/** Le dossier du run sur la machine (bac à sable): la consigne vraiment donnée à claude. */
const nodeRun = (t: TestHub, node: string, runId: string) => join(t.sb.root, 'nodes', node, 'hub', 'runs', runId);
const said = (t: TestHub, runId: string) => events(t.hub, runId).filter(e => e.kind === 'text').map(e => e.text).join('\n');
const wtOf = (t: TestHub, node: string, r: RunRow) => readFileSync(join(nodeRun(t, node, r.wt_owner ?? r.id), 'wt'), 'utf8').trim();

describe('uploads: types reconnus à leurs octets', () => {
  it('PNG, JPEG, GIF, WEBP oui; SVG, texte, octets au hasard non', () => {
    assert.equal(sniffImage(PNG), 'image/png'); assert.equal(sniffImage(JPEG), 'image/jpeg');
    assert.equal(sniffImage(GIF), 'image/gif'); assert.equal(sniffImage(Buffer.concat([Buffer.from('GIF87a'), Buffer.alloc(4)])), 'image/gif');
    assert.equal(sniffImage(WEBP), 'image/webp');
    for (const b of [SVG, Buffer.from('hello'), Buffer.alloc(0), Buffer.from('GIF89b'), Buffer.from('RIFF\0\0\0\0WAVE'), Buffer.from([0x89, 0x50, 0x4e])]) assert.equal(sniffImage(b), null);
  });
  it('la section de la consigne cite chaque image, à ouvrir avec Read', () => {
    assert.equal(attachmentsSection([]), '');
    const s = attachmentsSection(['1-abcdef012345.png', '2-0123456789ab.jpg']);
    assert.match(s, /^\n\n## Images jointes\nL'humain a joint ces captures\. Ouvre-les avec l'outil Read avant de commencer :\n- \.hub\/attachments\/1-abcdef012345\.png\n- \.hub\/attachments\/2-0123456789ab\.jpg$/);
  });
});

describe('POST /api/uploads et GET /api/uploads/:id', () => {
  let c: Awaited<ReturnType<typeof boot>>;
  before(async () => { c = await boot(); });
  after(async () => { await c.close(); });

  it('une image envoyée: identifiant, adresse, vrai type, taille, nom d\'origine', async () => {
    const r = await up(c.base, PNG, 'image/png', { 'x-file-name': encodeURIComponent('capture écran.png') });
    assert.equal(r.status, 200); const j = await r.json() as any;
    assert.match(j.id, /^u_[0-9a-f]{12}$/); assert.equal(j.url, `/api/uploads/${j.id}`); assert.equal(j.type, 'image/png'); assert.equal(j.size, PNG.length);
    assert.equal(j.name, 'capture écran.png');
    assert.ok(existsSync(join(c.t.sb.data, 'uploads', `${j.id}.png`)), 'fichier dans <data>/uploads');
    // le type vient des octets, pas de l'en-tête; un nom absent ou dangereux est remplacé
    for (const [data, type, ext] of [[JPEG, 'image/jpeg', 'jpg'], [GIF, 'image/gif', 'gif'], [WEBP, 'image/webp', 'webp']] as const) {
      const x = await (await up(c.base, data, 'image/png', { 'x-file-name': '..%2F..%2Fetc%2Fpasswd' })).json() as any;
      assert.equal(x.type, type); assert.ok(existsSync(join(c.t.sb.data, 'uploads', `${x.id}.${ext}`)));
      assert.ok(!x.name.includes('/'), 'jamais un chemin');
    }
    const g = await fetch(c.base + j.url);
    assert.equal(g.status, 200); assert.deepEqual(Buffer.from(await g.arrayBuffer()), PNG);
    assert.equal(g.headers.get('content-type'), 'image/png'); assert.equal(g.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(g.headers.get('content-security-policy'), "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    assert.equal(g.headers.get('cache-control'), 'private, max-age=86400');
  });

  it('refusés: autre type annoncé (415), SVG ou octets inconnus (415), vide (415), plus de 5 Mo (413), autre origine (403)', async () => {
    for (const type of ['text/plain', 'image/svg+xml', 'application/json', 'application/octet-stream', '']) assert.equal((await up(c.base, PNG, type)).status, 415, type);
    const svg = await up(c.base, SVG, 'image/png'); assert.equal(svg.status, 415); assert.match((await svg.json() as any).error, /PNG, JPEG, GIF ou WEBP/);
    assert.equal((await up(c.base, Buffer.from('pas une image du tout'), 'image/jpeg')).status, 415);
    assert.equal((await up(c.base, Buffer.alloc(0), 'image/png')).status, 415);
    const big = Buffer.concat([PNG, Buffer.alloc(UPLOAD_MAX + 1 - PNG.length)]);
    const r = await up(c.base, big, 'image/png'); assert.equal(r.status, 413); assert.match((await r.json() as any).error, /5 Mo/);
    assert.equal((await up(c.base, Buffer.concat([PNG, Buffer.alloc(UPLOAD_MAX - PNG.length)]))).status, 200, '5 Mo tout juste: accepté');
    assert.equal((await up(c.base, PNG, 'image/png', { origin: 'http://evil.example' })).status, 403);
    assert.equal((await up(c.base, PNG, 'image/png', { origin: c.base })).status, 200);
    const n = c.t.hub.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM uploads')!.n;
    assert.equal((await up(c.base, SVG, 'image/png')).status, 415); assert.equal(c.t.hub.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM uploads')!.n, n, 'rien d\'enregistré');
  });

  it('GET: inconnu ou mal formé → 404', async () => {
    for (const id of ['u_000000000000', 'u_zz', '..%2Fhub.sqlite', 'u_000000000000.png']) assert.equal((await fetch(`${c.base}/api/uploads/${id}`)).status, 404, id);
  });
});

describe('uploads: jeton exigé', () => {
  let c: Awaited<ReturnType<typeof boot>>;
  before(async () => { c = await boot('s3cret-jeton'); });
  after(async () => { await c.close(); });
  it('sans jeton: ni envoi ni lecture (401); avec: oui', async () => {
    assert.equal((await up(c.base, PNG)).status, 401);
    assert.equal((await up(c.base, PNG, 'image/png', { 'x-hub-token': 'mauvais' })).status, 401);
    const r = await up(c.base, PNG, 'image/png', { 'x-hub-token': 's3cret-jeton' }); assert.equal(r.status, 200);
    const { url } = await r.json() as any;
    assert.equal((await fetch(c.base + url)).status, 401);
    assert.equal((await fetch(c.base + url, { headers: { 'x-hub-token': 's3cret-jeton' } })).status, 200);
  });
});

describe('images jointes aux agents: déposées dans le worktree, citées dans la consigne', () => {
  let c: Awaited<ReturnType<typeof boot>>; let t: TestHub;
  before(async () => {
    c = await boot(); t = c.t;
    // une relecture sans flèche « fix »: la correction repart vers build (route implicite)
    writePipeline(t.sb.brains, 'demo/relu.yml', `
name: t-relu
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, prompt: "STUB say je construis" }
  - { id: review, type: gate, preview: false }
edges:
  - { id: e_start, from: task, to: build, label: "Fais-le.", handoff: { task: true } }
  - { id: e_review, from: build, to: review }
`);
  });
  after(async () => {
    for (const p of t.hub.engine.list()) if (['running', 'waiting', 'stuck'].includes(p.state)) await t.hub.engine.cancel(p.id).catch(() => {});
    await c.close();
  });
  const upload = async (b = png(Math.random())) => (await (await up(c.base, b)).json() as any) as { id: string; url: string; name: string };

  it('réponse à une question (API): l\'image arrive dans .hub/attachments, la consigne la cite, la console la montre', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB ask Quelle couleur ?|bleu|vert') });
    assert.equal((await settle(t.hub, id)).state, 'waiting_human');
    const img = await upload(PNG);
    const r = await post(c.base, `/api/runs/${id}/answer`, { text: 'Comme sur la capture', images: [img.id] });
    assert.equal(r.status, 200); const child = (await r.json() as any).id as string;
    const done = await settle(t.hub, child); assert.equal(done.state, 'done');
    const name = `1-${img.id.slice(2)}.png`;
    assert.match(said(t, child), new RegExp(`\\(images reçues : ${name}\\)`), 'le faux agent a vu le fichier');
    assert.deepEqual(readFileSync(join(wtOf(t, 'dev', done), '.hub', 'attachments', name)), PNG, 'le fichier est l\'image envoyée');
    const sent = readFileSync(join(nodeRun(t, 'dev', child), 'prompt.txt'), 'utf8');
    assert.match(sent, /Comme sur la capture/); assert.ok(sent.includes(`## Images jointes\nL'humain a joint ces captures. Ouvre-les avec l'outil Read avant de commencer :\n- .hub/attachments/${name}`));
    const task = JSON.parse(done.task) as TaskSpec;
    assert.deepEqual(task.attachments, [{ id: img.id, name, title: img.name }]);
    assert.ok(!task.prompt!.includes('## Images jointes'), 'la base garde la consigne propre (la section est ajoutée à l\'envoi)');
    assert.deepEqual(chainEntry(done).attachments, [{ id: img.id, url: img.url, name: img.name }]);
    const det = await (await fetch(`${c.base}/api/runs/${child}`)).json() as any;
    assert.deepEqual(det.attachments, [{ id: img.id, url: img.url, name: img.name }]);
    const chain = await (await fetch(`${c.base}/api/runs/${child}/chain`)).json() as any[];
    assert.deepEqual(chain.at(-1).attachments.map((x: any) => x.id), [img.id]); assert.deepEqual(chain[0].attachments, []);
    assert.ok(t.hub.db.get('SELECT 1 FROM upload_refs WHERE upload_id=? AND kind=? AND ref=?', img.id, 'run', child), 'l\'image est gardée avec le run');
    assert.ok(!existsSync(join(t.sb.root, 'nodes', 'dev', 'hub', 'attach', child)), 'dépôt temporaire nettoyé');
  });

  it('discussion après la fin (images seules), puis interruption d\'un agent qui travaille: les images suivent', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say fini') });
    assert.equal((await settle(t.hub, id)).state, 'done');
    const a = await upload(); const b = await upload();
    const m = await post(c.base, `/api/runs/${id}/message`, { text: '', images: [a.id, b.id] });
    assert.equal(m.status, 200); const res = await m.json() as any; assert.equal(res.mode, 'chat');
    const chat = await settle(t.hub, res.id); assert.equal(chat.state, 'done');
    assert.match(said(t, res.id), /reçu: Regarde les images jointes\./, 'un message fait d\'images: une consigne simple');
    assert.match(said(t, res.id), new RegExp(`images reçues : 1-${a.id.slice(2)}\\.png, 2-${b.id.slice(2)}\\.png`));
    // agent qui travaille: « Interrompre et envoyer » avec une image
    const long = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB sleep 6\nSTUB say long fini') });
    await t.hub.runs.waitState(long, s => s === 'running', 20_000);
    const x = await upload();
    const ir = await post(c.base, `/api/runs/${long}/interrupt`, { message: 'Regarde ça', images: [x.id] });
    const irj = await ir.json() as any; assert.equal(ir.status, 200, JSON.stringify(irj)); const kid = irj.id as string;
    assert.equal((await settle(t.hub, kid)).state, 'done');
    assert.match(said(t, kid), new RegExp(`images reçues : .*1-${x.id.slice(2)}\\.png`));
    assert.match(readFileSync(join(nodeRun(t, 'dev', kid), 'prompt.txt'), 'utf8'), /Regarde ça[\s\S]*## Images jointes/);
  });

  it('images inconnues, en trop ou mal formées: refusées en français (400), rien n\'est lancé', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB ask Oui ?|oui|non') });
    assert.equal((await settle(t.hub, id)).state, 'waiting_human');
    const cases: [unknown, RegExp][] = [[['u_000000000000'], /image inconnue/], [['../../etc/passwd'], /image inconnue/], ['u_000000000000', /liste/],
      [[1, 2, 3, 4, 5, 6, 7].map(n => `u_${String(n).padStart(12, '0')}`), /6 images au plus/]];
    for (const [images, re] of cases) {
      for (const path of ['answer', 'message']) {
        const r = await post(c.base, `/api/runs/${id}/${path}`, { text: 'oui', images });
        assert.equal(r.status, 400, `${path} ${JSON.stringify(images)}`); assert.match((await r.json() as any).error, re);
      }
      assert.equal(t.hub.runs.get(id)!.state, 'waiting_human', 'toujours en attente de réponse');
      assert.equal(t.hub.runs.get(id)!.resolved_by, null, 'rien de lancé');
    }
    const ok = await upload();
    const r = await post(c.base, `/api/runs/${id}/answer`, { text: 'oui', images: Array.from({ length: 7 }, () => ok.id) });
    assert.equal(r.status, 200, 'la même image répétée ne compte qu\'une fois');
    const kid = await settle(t.hub, (await r.json() as any).id);
    assert.equal((JSON.parse(kid.task) as TaskSpec).attachments!.length, 1);
  });

  it('correction d\'une relecture sans flèche « fix »: l\'agent build repart avec le commentaire et les images', async () => {
    const prId = await t.hub.engine.start(readPipeline(t.sb.brains, 'demo/relu.yml'), 'Page contact');
    const gate = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId), 30_000, 'relecture');
    // une image inconnue: refusée, la relecture reste ouverte
    const nope = await post(c.base, `/api/gates/${gate.id}`, { decision: 'fix', comment: 'x', images: ['u_000000000000'] });
    assert.equal(nope.status, 400); assert.match((await nope.json() as any).error, /image inconnue/);
    assert.equal(t.hub.db.get<{ state: string }>('SELECT state FROM gates WHERE id=?', gate.id)!.state, 'pending');
    const snap = t.hub.engine.snapshot(prId)!;
    assert.deepEqual(snap.steps.find(s => s.id === 'review')!.gate.fixTarget, { stepId: 'build', label: 'le dev' });
    const gv = await (await fetch(`${c.base}/api/gates/${gate.id}`)).json() as any;
    assert.deepEqual(gv.fixTarget, { stepId: 'build', label: 'le dev' }); assert.equal(gv.fixWhy, null);
    const inbox = await (await fetch(`${c.base}/api/inbox`)).json() as any[];
    assert.deepEqual(inbox.find(i => i.gateId === gate.id).fixTarget, { stepId: 'build', label: 'le dev' }); assert.equal(inbox.find(i => i.gateId === gate.id).fixWhy, null);
    const img = await upload();
    const r = await post(c.base, `/api/gates/${gate.id}`, { decision: 'fix', comment: 'Le bouton est trop petit', images: [img.id] });
    assert.equal(r.status, 200);
    const runs = () => t.hub.db.all<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND step_id='build' ORDER BY created_at, rowid`, prId);
    const again = await waitFor(() => runs().length === 2 && runs()[1], 10_000, 'build relancé');
    const done = await settle(t.hub, again.id); assert.equal(done.state, 'done');
    const prompt = (JSON.parse(done.task) as TaskSpec).prompt!;
    assert.match(prompt, /^Correction demandée à la relecture : Le bouton est trop petit/);
    assert.match(said(t, again.id), new RegExp(`images reçues : 1-${img.id.slice(2)}\\.png`));
    assert.equal(done.wt_owner, runs()[0]!.id, 'même worktree'); assert.ok((JSON.parse(done.task) as TaskSpec).resume, 'même session');
    const g = t.hub.db.get<{ images: string; decision: string; comment: string }>('SELECT images, decision, comment FROM gates WHERE id=?', gate.id)!;
    assert.deepEqual(JSON.parse(g.images), [img.id]); assert.equal(g.decision, 'fix');
    assert.ok(t.hub.db.get('SELECT 1 FROM upload_refs WHERE upload_id=? AND kind=? AND ref=?', img.id, 'gate', gate.id));
    assert.ok(t.hub.db.get(`SELECT 1 FROM edge_events WHERE pipeline_run_id=? AND edge_id='__fix:review'`, prId), 'la route implicite est notée');
    // la relecture se rouvre; ses images s'affichent avec la décision précédente
    const g2 = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId), 20_000, 'relecture rouverte');
    assert.notEqual(g2.id, gate.id);
    const old = await (await fetch(`${c.base}/api/gates/${gate.id}`)).json() as any;
    assert.deepEqual(old.images, [{ id: img.id, url: img.url, name: img.name }]);
    assert.deepEqual(t.hub.engine.snapshot(prId)!.iterations, {}, 'une correction de relecture n\'est pas comptée : elle n\'a pas de limite');
  });

  it('relecture que personne ne peut corriger: la raison (fixWhy) part avec la relecture, la vue du workflow et « À traiter »', async () => {
    const prId = await t.hub.engine.start('name: t-seule\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: review, type: gate, preview: false }\nedges:\n  - { id: e_r, from: task, to: review }\n', 'Relire seulement');
    const gate = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId), 30_000, 'relecture');
    const gv = await (await fetch(`${c.base}/api/gates/${gate.id}`)).json() as any;
    assert.equal(gv.fixTarget, null); assert.equal(gv.fixWhy, NO_FIX_WHY);
    const inbox = (await (await fetch(`${c.base}/api/inbox`)).json() as any[]).find(i => i.gateId === gate.id);
    assert.equal(inbox.fixTarget, null); assert.equal(inbox.fixWhy, NO_FIX_WHY);
    const snap = await (await fetch(`${c.base}/api/pipeline-runs/${prId}`)).json() as any;
    assert.equal(snap.steps.find((s: any) => s.id === 'review').gate.fixWhy, NO_FIX_WHY);
    const r = await post(c.base, `/api/gates/${gate.id}`, { decision: 'fix', comment: 'à revoir' });
    assert.equal(r.status, 400); assert.equal((await r.json() as any).error, NO_FIX_WHY, 'le refus dit la même chose');
    await t.hub.engine.decideGate(gate.id, 'ok', '');
  });

  it('lancement d\'une tâche: ses images vont au premier agent même derrière un script ou une relecture, jamais perdues en route', async () => {
    const agent = '  - { id: build, type: agent, role: build, node_cap: build, prompt: "STUB say je construis" }';
    writePipeline(t.sb.brains, 'demo/script-first.yml', `name: t-script-first\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: scan, type: script, script: scan, node_cap: build }\n${agent}\nedges:\n  - { id: e1, from: task, to: scan }\n  - { id: e2, from: scan, to: build }\n`);
    writePipeline(t.sb.brains, 'demo/gate-first.yml', `name: t-gate-first\nrepo: demo\nsteps:\n  - { id: task, type: input }\n  - { id: plan, type: gate, preview: false }\n${agent}\nedges:\n  - { id: e1, from: task, to: plan }\n  - { id: e2, from: plan, to: build, when: ok }\n`);
    for (const wf of ['demo/script-first.yml', 'demo/gate-first.yml']) {
      const task = t.hub.tasks.create('demo', { title: `Images ${wf}` });
      const att = await upload(); const shot = await upload();
      t.hub.tasks.addAttachments(task.id, [att.id]);
      await t.hub.tasks.comment(task.id, { text: 'regarde la maquette', images: [shot.id] });
      const { pipelineRunId: prId } = await t.hub.tasks.launch(task.id, wf);
      if (wf === 'demo/gate-first.yml') {
        const g = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, prId), 20_000, 'relecture');
        // pendant que la relecture attend ta décision, retirer la pièce jointe de la tâche ne la retire pas du lancement
        t.hub.tasks.removeAttachment(task.id, att.id);
        assert.ok(t.hub.uploads.file(att.id), 'gardée tant qu\'elle attend avec la relecture');
        await t.hub.engine.decideGate(g.id, 'ok', '');
      }
      const run = await waitFor(() => t.hub.db.get<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND step_id='build'`, prId), 30_000, `agent après l'entrée (${wf})`);
      const done = await settle(t.hub, run.id); assert.equal(done.state, 'done', wf);
      assert.deepEqual(((JSON.parse(done.task) as TaskSpec).attachments ?? []).map(a => a.id).sort(), [att.id, shot.id].sort(), `${wf}: pièce jointe et image du commentaire`);
      assert.match(said(t, run.id), /images reçues : 1-[0-9a-f]{12}\.png, 2-[0-9a-f]{12}\.png/, `${wf}: déposées dans son worktree`);
      await waitFor(() => t.hub.db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', prId)!.state === 'done', 20_000, `${wf} terminé`);
    }
  });

  it('image non transmise (machine sans « attach »): le run démarre quand même; « Relancer » garde son worktree, même si le titre de l\'image dit « absent »', async () => {
    const tr = t.hub.transport; const real = tr.exec;
    // une machine aux scripts d'avant les images: elle refuse « attach »
    tr.exec = (async (n, cmd, stdin) => cmd.startsWith('attach ') ? { code: 2, stdout: '', stderr: 'commande refusée: attach' } : real.call(tr, n, cmd, stdin)) as typeof real;
    try {
      const u = t.hub.uploads.save(png(4242), 'bouton absent.png');
      const branch = `hub/retry-img-${Math.random().toString(36).slice(2, 8)}`;
      const id = t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('STUB write a.txt A\nSTUB commit a\nSTUB exitonce retry-img 1', { branch }), attachments: t.hub.runs.attachmentsOf([u.id]) } });
      const first = await settle(t.hub, id);
      assert.equal(first.state, 'failed'); assert.equal(first.note, 'image(s) non transmise(s) à l\'agent : bouton absent.png');
      const child = t.hub.runs.retry(id);
      assert.equal((JSON.parse(t.hub.runs.get(child)!.task) as TaskSpec).wt_of, id, 'le run avait démarré: la relance reprend son worktree (et sa branche)');
      const again = await settle(t.hub, child);
      assert.equal(again.state, 'done', again.note ?? ''); assert.equal(again.wt_owner, id);
    } finally { tr.exec = real; }
  });
});

describe('commande « attach » sur la machine: nom et image vérifiés', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: NODES, start: false }); });
  after(async () => { await t.close(); });
  it('liste blanche du hub et entry.sh: noms sûrs seulement; l\'image est décodée et plafonnée', async () => {
    const node = t.hub.nodes().find(n => n.id === 'dev')!;
    for (const name of ['../x.png', 'x.png', '1-abc.png', '1-abcdef.svg', '123-abcdef.png', '1-ABCDEF.png', '1-abcdef.png;rm']) {
      await assert.rejects(() => t.hub.transport.exec(node, `attach r_aaaaaaaaaaaa ${name}`, PNG.toString('base64')), /commande refusée/, name);
    }
    const ok = await t.hub.transport.exec(node, 'attach r_aaaaaaaaaaaa 1-abcdef012345.png', PNG.toString('base64'));
    assert.equal(ok.code, 0, ok.stderr); assert.deepEqual(JSON.parse(ok.stdout), { attached: true, size: PNG.length });
    assert.deepEqual(readFileSync(join(t.sb.root, 'nodes', 'dev', 'hub', 'attach', 'r_aaaaaaaaaaaa', '1-abcdef012345.png')), PNG);
    const bad = await t.hub.transport.exec(node, 'attach r_aaaaaaaaaaaa 2-abcdef012345.png', '!!!pas du base64!!!');
    assert.notEqual(bad.code, 0);
    assert.ok(!existsSync(join(t.sb.root, 'nodes', 'dev', 'hub', 'attach', 'r_aaaaaaaaaaaa', '2-abcdef012345.png')));
    // entry.sh refuse aussi (appel direct, sans le hub)
    const hubHome = join(t.sb.root, 'nodes', 'dev', 'hub');
    let code = 0;
    try { execFileSync('bash', [join(hubHome, 'bin', 'entry.sh')], { env: { ...process.env, SSH_ORIGINAL_COMMAND: 'attach r_aaaaaaaaaaaa ../../evil.png', HUB_HOME: hubHome }, input: 'AAAA', stdio: 'pipe' }); }
    catch (e) { code = (e as { status: number }).status; }
    assert.notEqual(code, 0, 'entry.sh refuse un nom dangereux');
  });
});

describe('ménage des images et migration de la base', () => {
  it('après 24 h: les images que rien ne cite partent; celles d\'un commentaire, d\'une relecture, d\'un run ou d\'une tâche restent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'syshub-up-'));
    try {
      const db = new Db(join(dir, 'hub.sqlite')); const u = new Uploads({ db, dir: join(dir, 'uploads') });
      const mk = () => u.save(png(Math.random()), 'x.png');
      const [free, com, gate, run, task, fresh] = [mk(), mk(), mk(), mk(), mk(), mk()];
      u.link([com.id], 'comment', 'c_1'); u.link([gate.id], 'gate', 'g_1'); u.link([run.id], 'run', 'r_1');
      db.run('INSERT INTO task_attachments(task_id, upload_id, added_at) VALUES(?,?,?)', 't_1', task.id, Date.now());
      const old = Date.now() - UPLOAD_KEEP_MS - 60_000;
      for (const x of [free, com, gate, run, task]) db.run('UPDATE uploads SET created_at=? WHERE id=?', old, x.id);
      // un fichier orphelin (écrit, jamais enregistré) et un .tmp abandonné, vieux d'un jour
      const orphan = join(dir, 'uploads', 'u_0123456789ab.png'); writeFileSync(orphan, PNG);
      const tmp = join(dir, 'uploads', 'u_ba9876543210.png.42.tmp'); writeFileSync(tmp, PNG);
      for (const f of [orphan, tmp]) utimesSync(f, new Date(old), new Date(old));
      assert.equal(u.sweep(), 3);
      assert.equal(u.get(free.id), undefined); assert.ok(!existsSync(join(dir, 'uploads', `${free.id}.png`)));
      for (const x of [com, gate, run, task, fresh]) { assert.ok(u.file(x.id), x.id); }
      assert.ok(!existsSync(orphan) && !existsSync(tmp));
      // plus rien ne le cite: il part au ménage suivant
      u.unlink('comment', 'c_1'); assert.equal(u.sweep(), 1); assert.equal(u.get(com.id), undefined);
      // tout de suite quand on le demande (tâche supprimée), seulement si plus rien ne le cite
      u.dropIfUnused([task.id, fresh.id]); assert.ok(u.get(task.id), 'pièce jointe: gardée'); assert.equal(u.get(fresh.id), undefined);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('une base d\'avant ces images se met à jour toute seule, sans rien perdre (et deux fois de suite)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'syshub-mig-')); const path = join(dir, 'hub.sqlite');
    try {
      const raw = new DatabaseSync(path);
      raw.exec(`CREATE TABLE gates(id TEXT PRIMARY KEY, pipeline_run_id TEXT, step_id TEXT, state TEXT, decision TEXT, comment TEXT, created_at INT, decided_at INT);
        CREATE TABLE team_rounds(pipeline_run_id TEXT, step_id TEXT, round INT, mission TEXT, state TEXT, merge_run TEXT, created_at INT, PRIMARY KEY(pipeline_run_id, step_id, round));
        CREATE TABLE task_files(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, name TEXT, mime TEXT, path TEXT, created_at INT);
        INSERT INTO gates(id, pipeline_run_id, step_id, state, decision, comment, created_at) VALUES('g_old', 'p_old', 'review', 'decided', 'fix', 'ancien', 1);
        INSERT INTO task_files(id, task_id, name, mime, path, created_at) VALUES('f_old', 't_old', 'a.png', 'image/png', '/nulle/part.png', 1);`);
      raw.close();
      for (let i = 0; i < 2; i++) {
        const db = new Db(path);
        const cols = (t: string) => db.all<{ name: string }>(`PRAGMA table_info(${t})`).map(x => x.name);
        assert.ok(cols('gates').includes('images')); assert.ok(cols('team_rounds').includes('images')); assert.ok(cols('task_files').includes('upload_id'));
        for (const t of ['uploads', 'upload_refs', 'task_attachments', 'task_comments', 'task_events']) assert.doesNotThrow(() => db.all(`SELECT * FROM ${t}`), t);
        assert.equal(db.get<{ comment: string }>(`SELECT comment FROM gates WHERE id='g_old'`)!.comment, 'ancien');
        assert.equal(db.get<{ name: string }>(`SELECT name FROM task_files WHERE id='f_old'`)!.name, 'a.png');
        db.close();
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
