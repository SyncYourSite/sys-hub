import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { validateMcp, MCP_CATALOG } from './mcp.ts';
import { validateProjectConf, writeProjectConf, writeProjectLinks, validateLinks, PROJECT_RE, PIPE_RE, brainsAlias, aliasError, COMMON, isCommonPipe, baseOfRepo, reviewRecipeFile, checkReviewRecipe, reviewRecipeWarnings, writeReviewRecipe } from './projectconf.ts';
import { keyPrefix } from './tasks.ts';
import { readdirSync } from 'node:fs';
import { STEPS, dockerOnly, adminCredOf } from './setup.ts';
import type { Hub } from './hub.ts';
import { summary } from './hub.ts';
import { listPipelines, readPipeline, writePipeline, searchBrains, indexBrains } from './brains.ts';
import { parsePipelineText, patchYaml, chainEntry, validatePipeline } from './pipeline.ts';
import { pipelineToYaml, headerOf, nameTaken, deletePipelineFile, type PipelineDraft } from './pipefile.ts';
import { listWorkspaces } from './workspaces.ts';
import { brainsChanges, brainsDiff, publishBrains, revertBrains } from './brainsgit.ts';
import { roleConfigs, listSkills, sharedSkills, saveRole, fetchSkills, installSkill, removeSkill, publishAgents } from './agents.ts';
import type { RunRow, TaskSpec } from './types.ts';
import { redact } from './redactor.ts';
import { ProjectApps } from './apps.ts';
import { projectDeleter, DeleteError } from './projectdel.ts';
import { IMAGE_TYPES, UPLOAD_MAX, runAttachments } from './uploads.ts';
import { OBS_PREFIX } from './obsidian.ts';

const WEB = join(fileURLToPath(new URL('..', import.meta.url)), 'web');
const STATIC: Record<string, string> = { '/': 'index.html', '/index.html': 'index.html', '/style.css': 'style.css', '/ui.css': 'ui.css', '/cockpit.css': 'cockpit.css', '/debug.css': 'debug.css' };
for (const m of ['app', 'core', 'blocks', 'canvas', 'drawer', 'pages', 'console', 'buildlog', 'notify', 'flow', 'story', 'infra', 'agents', 'projects', 'workflows', 'claude', 'vsweb', 'github', 'bot', 'brains', 'plane', 'docker', 'shell', 'team', 'cockpit', 'tasks', 'gitview', 'settings', 'preview', 'observer', 'apps', 'containers', 'nodeedit', 'debug', 'debugsims', 'models']) STATIC[`/${m}.js`] = `${m}.js`;
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const SEC = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
};

class HttpError extends Error { code: number; constructor(code: number, m: string) { super(m); this.code = code; } }
const bad = (m: string) => new HttpError(400, m);

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { ...SEC, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(code === 413 ? { Connection: 'close' } : {}) });
  res.end(JSON.stringify(body));
}
/** Une capture (observateur, pièce jointe d'une tâche): image seule, jamais interprétée autrement, aucun chemin divulgué. */
function sendImage(res: ServerResponse, f: { path: string; mime: string } | null | undefined) {
  if (!f || !/^image\/(png|jpeg)$/.test(f.mime) || !existsSync(f.path)) throw new HttpError(404, 'image absente');
  const b = readFileSync(f.path);
  res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': String(b.length), 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox", 'Cache-Control': 'private, max-age=3600',
    'Content-Disposition': `inline; filename="capture.${f.mime === 'image/png' ? 'png' : 'jpg'}"` });
  res.end(b);
}

/** Une image envoyée par l'humain (GET /api/uploads/:id): son vrai type (reconnu à l'envoi), jamais interprétée autrement. */
function sendUpload(res: ServerResponse, f: { path: string; mime: string } | undefined) {
  if (!f || !(IMAGE_TYPES as string[]).includes(f.mime) || !existsSync(f.path)) throw new HttpError(404, 'image inconnue');
  const b = readFileSync(f.path);
  res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': String(b.length), 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox", 'Cache-Control': 'private, max-age=86400',
    'Content-Disposition': `inline; filename="image.${f.mime.slice(6).replace('jpeg', 'jpg')}"` });
  res.end(b);
}
/** Le corps brut d'un envoi d'image: 5 Mo au plus (lu jusqu'à 5 Mo + 1 octet, puis 413). */
async function readImage(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req) { n += (c as Buffer).length; if (n > UPLOAD_MAX) throw new HttpError(413, 'image trop grosse : 5 Mo au plus'); chunks.push(c as Buffer); }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req) { n += (c as Buffer).length; if (n > 1_000_000) throw new HttpError(413, 'corps trop gros'); chunks.push(c as Buffer); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('JSON invalide'); }
}

function tokenOk(req: IncomingMessage, token: string): boolean {
  const h = String(req.headers['x-hub-token'] ?? (req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
  const a = Buffer.from(h), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createServerFor(hub: Hub): Server {
  const { runs, engine, db, cfg, bus } = hub;
  // applications des projets (HÉBERGEMENT): état en direct, un appel par VM Docker gardé quelques secondes
  const apps = new ProjectApps({ db, transport: hub.transport, nodes: () => hub.nodes(), confOf: p => hub.confOf(p), docker: hub.docker, previews: hub.previews, bus });
  // suppression d'un projet (src/projectdel.ts): ce qui serait perdu, la suppression, les copies reprises au retour d'un serveur
  const deleter = projectDeleter(hub, apps);
  /** Après une publication des Brains: chaque machine d'agents récupère la nouvelle version (rôles, workflows, skills). */
  const syncNodes = async () => {
    const synced: Record<string, string> = {};
    await Promise.all(hub.nodes().filter(n => !dockerOnly(n)).map(async n => { try { await runs.sync(n.id); synced[n.id] = 'ok'; } catch (e) { synced[n.id] = (e as Error).message.slice(0, 160); } }));
    return synced;
  };
  const clients = new Set<ServerResponse>();
  hub.bus.on('push', (m: { type: string; data: unknown }) => {
    const payload = `event: ${m.type}\ndata: ${JSON.stringify(m.data ?? null)}\n\n`;
    for (const c of clients) c.write(payload);
  });
  const keepAlive = setInterval(() => { for (const c of clients) c.write(': ka\n\n'); }, 15_000);
  keepAlive.unref();

  const inbox = () => {
    const out: any[] = [];
    for (const r of db.all<RunRow>(`SELECT * FROM runs WHERE state='waiting_human' ORDER BY created_at`)) {
      if (r.waiting_for === 'question') out.push({ type: 'question', runId: r.id, stepId: r.step_id, pipelineRunId: r.pipeline_run_id, question: runs.questionOf(r), approvals: runs.pendingApprovals(r.id) });
      else out.push({ type: 'approval', runId: r.id, stepId: r.step_id, pipelineRunId: r.pipeline_run_id, approvals: runs.pendingApprovals(r.id) });
    }
    for (const g of db.all(`SELECT * FROM gates WHERE state='pending' ORDER BY created_at`)) out.push({ type: 'gate', gateId: g.id, stepId: g.step_id, pipelineRunId: g.pipeline_run_id, ...engine.fixInfo(g.id), knowledge: !!engine.pendingKnowledge(g.pipeline_run_id) });
    for (const p of db.all(`SELECT id, pipeline, stuck_reason FROM pipeline_runs WHERE state='stuck'`)) out.push({ type: 'stuck', pipelineRunId: p.id, pipeline: p.pipeline, reason: p.stuck_reason });
    const since = Date.now() - 86_400_000;
    for (const r of db.all<RunRow>(`SELECT * FROM runs WHERE state IN ('lost','failed') AND resolved_by IS NULL AND created_at>? ORDER BY created_at DESC LIMIT 20`, since)) {
      if (deleter.isRemoved(r.repo)) continue;                        // projet supprimé: plus rien à relancer (l'historique reste)
      const pr = r.pipeline_run_id ? db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', r.pipeline_run_id) : undefined;
      if (!r.pipeline_run_id || pr?.state === 'stuck') out.push({ type: 'run_problem', runId: r.id, state: r.state, note: r.note, stepId: r.step_id });
    }
    for (const p of hub.proposals.list()) if (['ready', 'invalid', 'failed'].includes(p.state)) out.push({ type: 'proposal', proposalId: p.id, project: p.project, state: p.state, goal: p.goal, errors: p.errors.slice(0, 3) });
    return out;
  };

  // attachments: les images du message humain qui a lancé ce run (la console les montre sous ce message)
  const detail = (r: RunRow) => ({ ...summary(r), question: runs.questionOf(r), denials: runs.denials(r), approvals: runs.pendingApprovals(r.id), attachments: runAttachments(r.task) });
  const need = (id: string) => { const r = runs.get(id); if (!r) throw new HttpError(404, 'run inconnu'); return r; };

  /** Où une machine sert dans les réglages des projets (équipes, hébergement, applications): à revoir si on la retire. */
  const nodeUses = (id: string) => {
    const out: { project: string; where: string[] }[] = [];
    for (const { name: p } of projectList()) {
      const c = hub.confOf(p); if (!c.exists) continue;
      const where = [
        ...(c.dev.servers.includes(id) ? ['équipe DEV'] : []), ...(c.test.servers.includes(id) ? ['équipe TEST'] : []),
        ...(c.security.servers.includes(id) ? ['équipe SÉCURITÉ'] : []), ...c.hosts.filter(x => x.node === id).map(x => x.mode === 'host' ? 'hébergement' : 'Test & hébergement'),
        ...c.apps.filter(x => x.server === id).map(x => `application ${x.name}`)];
      if (where.length) out.push({ project: p, where });
    }
    return out;
  };
  /** Les projets connus: dossiers des Brains, workflows, dépôts clonés sur les serveurs. Sauf les projets supprimés. */
  const projectList = () => {
    const set = new Set<string>();
    try { for (const d of readdirSync(join(cfg.brains, 'projects'))) if (PROJECT_RE.test(d)) set.add(d); } catch { /* pas encore de projets */ }
    for (const p of listPipelines(cfg.brains)) if (!p.common) set.add(p.project);   // un workflow commun n'est pas un projet
    for (const n of db.all<{ last_health: string | null }>('SELECT last_health FROM nodes')) { try { for (const r of Object.keys(JSON.parse(n.last_health ?? '{}').repos ?? {})) if (PROJECT_RE.test(r)) set.add(r); } catch { /* santé illisible */ } }
    for (const gone of deleter.removedNames()) set.delete(gone);
    return [...set].sort().map(name => { const c = hub.confOf(name); return { name, key: keyPrefix(name), configured: c.exists, workflow: c.workflow || null, links: c.links }; });
  };
  /** Les dépôts liés de chaque projet qui en a (Brains: projects/<projet>/team.yml), pour l'interface. */
  const projectLinks = () => {
    const out: Record<string, { name: string; slug: string }[]> = {};
    let dirs: string[] = []; try { dirs = readdirSync(join(cfg.brains, 'projects')).filter(d => PROJECT_RE.test(d)); } catch { /* pas encore de projets */ }
    for (const p of dirs) { const l = hub.confOf(p).links; if (l.length && !deleter.blocked(p)) out[p] = l; }
    return out;
  };
  /** Les machines, et où en sont les scripts du hub sur chacune. */
  const nodeRows = () => runs.nodeRows().map(n => ({ ...n, scripts: hub.scripts.view(String(n.id)), php: hub.php.view(String(n.id)) }));
  /** Le projet d'un dépôt: lui-même, ou celui qui le lie (le back d'un front…). */
  const ownerOf = (repo: string) => hub.confOf(repo).exists ? repo : Object.entries(projectLinks()).find(([, l]) => l.some(x => x.name === repo))?.[0] ?? repo;
  /** Projet supprimé (ou en train de l'être): rien ne lui redonne du travail ni ne recrée son dossier (tâche, session,
   *  workflow, proposition). 409 avec la raison; « Ajouter un projet » le rend de nouveau utilisable. */
  const notRemoved = (p: unknown) => { const why = deleter.refusal(String(p ?? '')); if (why) throw new HttpError(409, why); };
  const settingsOptions = (p: string) => {
    const rows = new Map(db.all<{ id: string; state: string | null; last_health: string | null }>('SELECT id, state, last_health FROM nodes').map(r => [r.id, r]));
    const ov = new Map(hub.mcp.overview().nodes.map(x => [x.id, x]));
    return {
      nodes: hub.nodes().map(n => { const r = rows.get(n.id); let h: any = {}; try { h = JSON.parse(r?.last_health ?? '{}'); } catch { /* illisible */ }
        return { id: n.id, caps: n.caps, dockerOnly: dockerOnly(n), dockerVm: dockerOnly(n) ? null : hub.docker.vmOf(n.id)?.id ?? null, state: r?.state ?? 'unknown', os: h.os ?? null, hasRepo: h.repos?.[p] === 'ok', auto: h.auto_mode === true, mcp: ov.get(n.id)?.servers ?? {} }; }),
      roles: [...(hub.ctx().roles ?? [])].sort(), mcp: Object.entries(hub.mcp.cur.servers).map(([name, x]) => ({ name, nodes: x.nodes ?? null, note: x.note ?? null, preset: x.preset ?? null })),
      pipelines: hub.pipelinesOf(p), catalog: Object.entries(MCP_CATALOG).map(([key, x]) => ({ key, label: x.label, note: x.note, needs: x.needs ?? null, allow: x.allow })),
      file: `projects/${p}/team.yml`,
    };
  };
  /** L'espace de travail d'agent le plus récent pour une branche (pour le bouton « Commit » d'une tâche). */
  /** L'espace de travail (worktree) qui porte une branche: celui d'un agent du projet (pas la copie détachée d'un testeur,
   *  pas un script), pas encore nettoyé. busy: une session de ce même espace tourne (reprise après une réponse, discussion
   *  dans le cockpit, relance…): un commit à ce moment prendrait des fichiers à moitié écrits.
   *  Seulement une session qui a vraiment tourné (sortie lue, session ou code de fin) et dont le dossier est encore là: une
   *  session jamais démarrée (en attente, sans serveur, refusée au démarrage, annulée avant) n'a pas d'espace à elle. */
  const workspaceOf = (project: string, prId: string | null, branch: string): { run: RunRow; busy: boolean } | undefined => {
    const all = db.all<RunRow>(`SELECT * FROM runs WHERE repo=? AND branch=? ${prId ? 'AND pipeline_run_id=?' : ''} AND cleaned_at IS NULL AND node_id IS NOT NULL
      AND state NOT IN ('pending','starting') AND (stream_offset > 0 OR session_id IS NOT NULL OR exit_code IS NOT NULL)
      AND (note IS NULL OR note NOT LIKE 'dossier de run absent%') ORDER BY created_at DESC LIMIT 50`, ...(prId ? [project, branch, prId] : [project, branch]));
    const run = all.find(r => { try { const t = JSON.parse(r.task) as TaskSpec; return (t.kind ?? 'agent') === 'agent' && !t.detach; } catch { return false; } });
    if (!run) return undefined;
    const g = run.wt_owner ?? run.id;
    return { run, busy: !!db.get(`SELECT 1 FROM runs WHERE (id=? OR wt_owner=?) AND state IN ('pending','starting','running')`, g, g) };
  };
  /** L'arbre Git annoté: la tâche de chaque branche et l'agent qui y travaille en ce moment. */
  const gitOverview = (project: string, g: Awaited<ReturnType<Hub['git']['graph']>>) => {
    const tasks = hub.tasks.byBranch(project);
    const live = db.all<RunRow>(`SELECT * FROM runs WHERE repo=? AND state IN ('pending','starting','running','waiting_human') AND (purpose IS NULL OR purpose NOT IN ('chat','preview','debug','debug-app'))`, project);
    // la branche d'un workflow montre aussi les devs de son équipe (chacun dans sa propre branche): par le lancement, pas
    // par le nom (feat/login-v2 n'a rien à voir avec feat/login)
    const prIds = [...new Set(live.map(r => r.pipeline_run_id).filter((x): x is string => !!x))];
    const prBranch = new Map(prIds.length ? db.all<{ id: string; branch: string }>(`SELECT id, branch FROM pipeline_runs WHERE id IN (${prIds.map(() => '?').join(',')})`, ...prIds).map(x => [x.id, x.branch]) : []);
    return { ...g, branches: g.branches.map(br => ({ ...br, task: tasks.get(br.name) ?? null,
      agents: live.filter(r => r.branch === br.name || (!!r.pipeline_run_id && prBranch.get(r.pipeline_run_id) === br.name)).map(r => ({ runId: r.id, role: r.role, nodeId: r.node_id, state: r.state, stepId: r.step_id })) })) };
  };

  async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
    const m = req.method ?? 'GET'; const path = url.pathname;
    // envoi d'une image (coller, glisser, joindre): le corps est l'image elle-même, seule exception au JSON. Origine et jeton
    // vérifiés comme partout; type reconnu à ses octets (jamais à l'en-tête seul), 5 Mo au plus.
    if (m === 'POST' && path === '/api/uploads') {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw new HttpError(403, 'origine refusée');
      if (cfg.token && !tokenOk(req, cfg.token)) throw new HttpError(401, 'jeton requis');
      const ct = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (!(IMAGE_TYPES as string[]).includes(ct)) throw new HttpError(415, 'seules les images PNG, JPEG, GIF ou WEBP sont acceptées');
      const data = await readImage(req);
      try { return send(res, 200, hub.uploads.view(hub.uploads.save(data, req.headers['x-file-name']))); }
      catch (e) { const err = e as Error & { code?: number }; throw new HttpError(err.code === 413 || err.code === 415 ? err.code : 400, err.message); }
    }
    if (m !== 'GET') {
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'Content-Type: application/json requis');
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw new HttpError(403, 'origine refusée');
    }
    if (cfg.token && !tokenOk(req, cfg.token)) throw new HttpError(401, 'jeton requis');
    const seg = path.split('/').filter(Boolean).slice(1);           // après "api"
    const body = m === 'GET' ? {} : await readJson(req);
    const [a, b, c, d] = seg;

    if (m === 'GET' && a === 'events') {
      res.writeHead(200, { ...SEC, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': ok\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (m === 'GET' && a === 'state') {
      return send(res, 200, { nodes: nodeRows(), runs: runs.list(60).map(summary), pipelineRuns: engine.list(), inbox: inbox(), pipelines: listPipelines(cfg.brains), links: projectLinks(), config: { transport: cfg.transport } });
    }
    if (m === 'GET' && a === 'inbox') return send(res, 200, inbox());
    if (m === 'GET' && a === 'uploads' && b && !c) return sendUpload(res, hub.uploads.file(b));
    if (m === 'GET' && a === 'search') return send(res, 200, searchBrains(db, String(url.searchParams.get('q') ?? '')));
    if (m === 'GET' && a === 'logs') {
      const q = url.searchParams; const num = (k: string) => (q.get(k) ? Number(q.get(k)) : undefined);
      return send(res, 200, hub.logs.query({ node: q.get('node') ?? undefined, run: q.get('run') ?? undefined, source: q.get('source') ?? undefined, level: q.get('level') ?? undefined, q: q.get('q') ?? undefined, before: num('before'), limit: num('limit') }));
    }
    if (m === 'GET' && a === 'activity') {
      const q = url.searchParams;
      return send(res, 200, hub.logs.activity({ node: q.get('node') ?? undefined, run: q.get('run') ?? undefined, source: q.get('source') ?? undefined, q: q.get('q') ?? undefined, limit: q.get('limit') ? Number(q.get('limit')) : undefined }));
    }
    if (m === 'POST' && a === 'reindex') return send(res, 200, { files: indexBrains(db, cfg.brains) });

    // ---- runs ----
    if (a === 'runs') {
      if (m === 'GET' && !b) return send(res, 200, runs.list(200).map(summary));
      if (m === 'POST' && !b) {
        const { nodeId, repo, branch, role, prompt, tools } = body;
        if (!nodeId || !repo || !role) throw bad('nodeId, repo et role requis');
        notRemoved(repo);
        // session lancée à la main: elle prend part à la reprise des sessions du projet, comme un agent de workflow
        const id = runs.launch({ nodeId, task: { kind: 'agent', repo, branch: branch || `adhoc/${Date.now().toString(36)}`, role, prompt: String(prompt ?? ''), allowedTools: Array.isArray(tools) ? tools.map(String) : [], reuse: true } });
        return send(res, 201, { id });
      }
      if (b) {
        const r = need(b);
        if (m === 'GET' && !c) return send(res, 200, detail(r));
        if (m === 'GET' && c === 'feed') return send(res, 200, runs.feed(b, Number(url.searchParams.get('after') ?? 0)));
        if (m === 'GET' && c === 'chain') return send(res, 200, runs.chain(b).map(id => chainEntry(runs.get(id)!)));
        if (m === 'GET' && c === 'artifacts' && d) { if (!/^[a-z0-9][a-z0-9._-]*$/.test(d)) throw bad('nom invalide'); const t = await runs.artifact(b, d) ?? hub.previews.endedLog(b, d); if (t === null) throw new HttpError(404, 'artefact absent'); return send(res, 200, { name: d, text: t }); }
        if (c === 'browser' && m === 'POST') return send(res, 200, await hub.browsers.open(b, req.headers.host));   // visionneuse en direct (port relayé)
        if (c === 'browser' && m === 'DELETE') { await hub.browsers.stopBrowser(b); return send(res, 200, { ok: true }); }
        if (m === 'POST') {
          if (c === 'cancel') { await runs.cancel(b); return send(res, 200, { ok: true }); }
          notRemoved(r.repo);                                          // relancer, répondre, discuter: plus pour un projet supprimé
          // images: identifiants d'uploads (6 au plus), déposés dans le worktree de l'agent et cités dans sa consigne
          if (c === 'answer') return send(res, 200, { id: runs.answer(b, body.text ?? body.option, body.images, Array.isArray(body.allow) ? body.allow.map(String) : undefined) });
          if (c === 'approve') return send(res, 200, { id: runs.approve(b, Array.isArray(body.rules) ? body.rules.map(String) : undefined) });
          if (c === 'skip') { runs.skipApprovals(b); return send(res, 200, { ok: true }); }
          if (c === 'interrupt') return send(res, 200, { id: await runs.interruptAndSend(b, body.message, body.images) });
          if (c === 'message') return send(res, 200, engine.messageIfStuck(b, String(body.text ?? ''), body.images) ?? await runs.message(b, String(body.text ?? ''), body.images));
          if (c === 'retry') return send(res, 200, { id: runs.retry(b) });
        }
      }
    }
    // ---- pipelines (définitions) ----
    if (a === 'pipelines') {
      if (m === 'GET' && !b) return send(res, 200, listPipelines(cfg.brains));
      // éditeur (onglet Workflows): ce qu'on peut choisir, validation à la volée, création, enregistrement, suppression
      if (m === 'GET' && b === 'meta' && !c) {
        const x = hub.ctx();
        return send(res, 200, { roles: [...(x.roles ?? [])].sort(), caps: [...new Set((x.nodes ?? []).flatMap(n => n.caps))].sort(), scripts: [...(x.scripts ?? [])].sort(), mcp: [...(x.mcp ?? [])].sort(), commands: ['ship'] });
      }
      // un workflow commun n'a pas de dépôt: celui du projet choisi au lancement (common: l'éditeur le dit)
      const vctx = (scope: string | boolean) => ({ ...hub.ctx(), ...(scope === true || scope === COMMON ? { repoAtLaunch: true } : {}) });
      if (m === 'POST' && b === 'validate' && !c) { const ctx = vctx(body.common === true); const v = typeof body.yaml === 'string' ? parsePipelineText(body.yaml, ctx) : validatePipeline(body.pipeline, ctx); return send(res, 200, { errors: v.errors, warnings: v.warnings }); }
      // workflow commun (tous les projets): body.common à la création, « _global/<fichier> » ensuite (global/pipelines/)
      const scopeOf = () => String(m === 'POST' && !b ? (body.common === true ? COMMON : body.project ?? '') : b && c ? b : '');
      // un projet supprimé ne retrouve pas de workflow par l'éditeur (création, enregistrement, YAML brut, flèches)
      if (m !== 'GET' && scopeOf() !== COMMON) notRemoved(scopeOf());
      // projects/Demo serait le dossier de demo (disque qui ignore la casse): la vraie raison avant toute validation
      if (m !== 'GET') { const pj = scopeOf(); const other = pj && pj !== COMMON && PROJECT_RE.test(pj) ? brainsAlias(cfg.brains, pj) : null; if (other) throw bad(aliasError(pj, other)); }
      // un workflow commun travaille sur le projet choisi au lancement: un « repo » écrit dans son fichier ne sert pas
      const commonRepo = (scope: string, p: { repo?: string } | undefined) => scope === COMMON && p?.repo ? [`repo: « ${p.repo} » ne sert pas dans un workflow commun : il travaille sur le projet choisi au lancement`] : [];
      const saveDraft = (project: string, file: string, create: boolean) => {
        const draft = body.pipeline as PipelineDraft; const v = validatePipeline(draft, vctx(project));
        if (!v.pipeline) return send(res, 422, { errors: v.errors, warnings: v.warnings });
        const other = nameTaken(cfg.brains, project, v.pipeline.name, file);
        if (other) return send(res, 422, { errors: [`name: ${other} s'appelle déjà « ${v.pipeline.name} » (les lancements sont rangés par nom)`], warnings: v.warnings });
        const id = `${project}/${file}`; let exists = true; try { readPipeline(cfg.brains, id); } catch { exists = false; }
        if (create && exists) throw new HttpError(409, project === COMMON ? `${file} existe déjà dans les workflows communs` : `${file} existe déjà dans le projet ${project}`);
        if (!create && !exists) throw new HttpError(404, 'workflow introuvable');
        writePipeline(cfg.brains, id, pipelineToYaml(draft, typeof body.description === 'string' ? body.description : ''));
        return send(res, create ? 201 : 200, { ok: true, id, warnings: [...v.warnings, ...commonRepo(project, v.pipeline)] });
      };
      if (m === 'POST' && !b) {
        const project = scopeOf(); let file = String(body.file ?? '').trim().toLowerCase();
        if (file && !/\.ya?ml$/.test(file)) file += '.yml';
        if (!/^(?!.*\.\.)(?:_global|[A-Za-z0-9][A-Za-z0-9._-]{0,99})\/[a-z0-9][a-z0-9._-]*\.ya?ml$/.test(`${project}/${file}`)) throw bad('projet ou nom de fichier invalide (fichier : minuscules, chiffres, ., - et _)');
        return saveDraft(project, file, true);
      }
      if (b && c) {
        const id = `${b}/${c}`;
        // « ../ » et compagnie: refusés avant tout (même avant la règle des noms, qui lit les dossiers de workflows)
        if (!PIPE_RE.test(id)) throw bad('identifiant de workflow invalide');
        if (m === 'GET' && !d) { const yaml = readPipeline(cfg.brains, id); const v = parsePipelineText(yaml, vctx(b)); let raw: unknown = null; try { raw = parseYaml(yaml); } catch { /* YAML cassé: l'éditeur passe en mode texte */ } return send(res, 200, { id, yaml, description: headerOf(yaml), pipeline: v.pipeline ?? null, raw, errors: v.errors, warnings: v.warnings }); }
        if (m === 'PUT' && !d && body.pipeline) return saveDraft(b, c, false);
        if (m === 'DELETE' && !d) {
          let name = ''; try { name = String((parseYaml(readPipeline(cfg.brains, id)) as { name?: string })?.name ?? ''); } catch { throw new HttpError(404, 'workflow introuvable'); }
          const live = engine.list().filter(r => r.pipeline === name && ['running', 'waiting'].includes(r.state));
          if (live.length) throw new HttpError(409, `${live.length} lancement(s) de ce workflow en cours : annule-les d'abord`);
          deletePipelineFile(cfg.brains, b, c); return send(res, 200, { ok: true });
        }
        if (m === 'PUT' && !d) {
          const yaml = String(body.yaml ?? ''); const v = parsePipelineText(yaml, vctx(b));
          if (!v.pipeline) return send(res, 422, { errors: v.errors, warnings: v.warnings });
          // même règle de nom que le formulaire: deux workflows du même nom se mélangeraient dans les lancements
          const other = nameTaken(cfg.brains, b, v.pipeline.name, c);
          if (other) return send(res, 422, { errors: [`name: ${other} s'appelle déjà « ${v.pipeline.name} » (les lancements sont rangés par nom)`], warnings: v.warnings });
          writePipeline(cfg.brains, id, yaml); return send(res, 200, { ok: true, warnings: [...v.warnings, ...commonRepo(b, v.pipeline)] });
        }
        if (m === 'PATCH' && (d === 'edge' || d === 'layout')) {
          const old = readPipeline(cfg.brains, id);
          const patch = d === 'edge'
            ? { edge: { id: String(body.id ?? ''), set: { label: body.label, when: body.when, max: body.max === '' || body.max === undefined ? undefined : Number(body.max) } as Record<string, unknown> } }
            : { positions: body.positions as Record<string, { x: number; y: number }>, field: body.field === 'ui_live' ? 'ui_live' as const : 'ui' as const };
          let next: string; try { next = patchYaml(old, patch); } catch (e) { throw bad((e as Error).message); }
          const v = parsePipelineText(next, vctx(b));
          if (!v.pipeline) return send(res, 422, { errors: v.errors, warnings: v.warnings });
          writePipeline(cfg.brains, id, next); return send(res, 200, { ok: true, pipeline: v.pipeline, warnings: v.warnings });
        }
      }
    }
    // ---- connexion du compte Claude d'une machine (lien + code, les jetons restent sur la machine) ----
    if (a === 'claude' && b && c === 'login') {
      if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'machine inconnue');
      if (m === 'GET' && !d) return send(res, 200, hub.logins.status(b) ?? { node: b, phase: 'none' });
      if (m === 'POST' && !d) { try { return send(res, 200, await hub.logins.start(b)); } catch (e) { throw bad((e as Error).message); } }
      if (m === 'POST' && d === 'code') { try { return send(res, 200, await hub.logins.code(b, String(body.code ?? ''))); } catch (e) { throw bad((e as Error).message); } }
      if (m === 'DELETE' && !d) { hub.logins.cancel(b); return send(res, 200, { ok: true }); }
    }
    // ---- VS Code dans le navigateur (serveur sur la machine, relayé par le hub) ----
    // ---- Obsidian (son propre conteneur Docker) et les modifications des Brains à relire avant publication ----
    if (a === 'obsidian') {
      try {
        if (m === 'GET' && !b) return send(res, 200, await hub.obsidian.status());
        if (m === 'POST' && b === 'start') return send(res, 200, await hub.obsidian.start());
        if (m === 'POST' && b === 'stop') { await hub.obsidian.stop(); return send(res, 200, await hub.obsidian.status()); }
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    if (a === 'brains') {
      try {
        if (m === 'GET' && b === 'changes') return send(res, 200, await brainsChanges(cfg.brains));
        if (m === 'GET' && b === 'diff') return send(res, 200, await brainsDiff(cfg.brains, String(url.searchParams.get('path') ?? '')));
        if (m === 'POST' && b === 'publish') {
          const r = await publishBrains(cfg.brains, Array.isArray(body.paths) ? body.paths.map(String) : [], String(body.message ?? ''));
          indexBrains(db, cfg.brains); hub.reload();
          const synced = r.pushed ? await syncNodes() : {};
          hub.logs.add({ source: 'hub', node: null, level: r.error ? 'warn' : 'info', kind: 'brains', text: r.error ? `Brains publiés en partie: ${r.error}` : `Brains publiés (${r.commit ?? 'rien à publier'})` });
          return send(res, 200, { ...r, synced });
        }
        if (m === 'POST' && b === 'revert') { await revertBrains(cfg.brains, String(body.path ?? '')); indexBrains(db, cfg.brains); return send(res, 200, { ok: true }); }
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    if (a === 'vsweb' && b) {
      if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'machine inconnue');
      try {
        if (m === 'GET' && !c) return send(res, 200, await hub.vscode.status(b, req.headers.host));
        if (m === 'POST' && c === 'install') { hub.vscode.install(b); return send(res, 202, await hub.vscode.status(b, req.headers.host)); }
        if (m === 'POST' && c === 'start') return send(res, 200, await hub.vscode.start(b, req.headers.host));
        if (m === 'POST' && c === 'stop') { await hub.vscode.stop(b); return send(res, 200, { ok: true }); }
        // à qui parle le chat Claude de VS Code: une session d'agent de cette machine, sinon l'agent de la machine (rôle)
        if (m === 'PUT' && c === 'focus') {
          const runId = typeof body.run === 'string' ? body.run : '';
          const mode = body.mode === 'chat' ? 'chat' as const : 'workflow' as const;
          const wf = typeof body.wf === 'string' && /^[\w.-]+\/[\w.-]+\.ya?ml$/.test(body.wf) ? body.wf : '';
          // workflow commun: le projet sur lequel le chat le lance (celui choisi dans le hub)
          const repo = isCommonPipe(wf) && typeof body.repo === 'string' && PROJECT_RE.test(body.repo) ? body.repo : '';
          let f: { run: string; role: string; step?: string; pipeline?: string; task?: string; mode: 'workflow' | 'chat'; wf: string; repo?: string } = { run: '', role: typeof body.role === 'string' && body.role ? body.role : 'build', mode, wf, repo };
          if (runId) {
            const r = hub.runs.get(runId); if (!r || r.node_id !== b) throw bad('session inconnue sur cette machine');
            const snap = r.pipeline_run_id ? hub.engine.snapshot(r.pipeline_run_id) : null;
            f = { run: r.id, role: r.role ?? 'build', step: r.step_id ?? '', pipeline: snap?.pipeline ?? '', task: String(snap?.task ?? r.task ?? '').slice(0, 300), mode, wf, repo };
          }
          return send(res, 200, await hub.vscode.focus(b, f));
        }
        // étapes à sauter quand le chat Claude lance ce workflow (choisies en haut de l'onglet VS Code)
        if (m === 'PUT' && c === 'skip') { hub.vscode.setSkip(String(body.pipeline ?? ''), Array.isArray(body.skip) ? body.skip.map(String) : []); return send(res, 200, { skip: hub.vscode.skipOf(String(body.pipeline)) }); }
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    // ---- compte GitHub des machines (jeton gardé sur la machine, jamais par le hub) ----
    // ---- compte GitHub du HUB (lecture de tes dépôts pour « Ajouter un projet »); le jeton ne revient jamais à la page ----
    if (a === 'github-hub') {
      try {
        if (m === 'GET' && !b) return send(res, 200, hub.ghHub.status());
        if (m === 'POST' && !b) return send(res, 200, await hub.ghHub.connect(String(body.token ?? '')));
        if (m === 'DELETE' && !b) { hub.ghHub.disconnect(); return send(res, 200, { ok: true }); }
        if (m === 'GET' && b === 'repos' && !c) return send(res, 200, await hub.ghHub.repos(url.searchParams.get('refresh') === '1'));
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
      throw new HttpError(404, 'inconnu');
    }
    if (a === 'github' && b) {
      if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'machine inconnue');
      try {
        if (m === 'GET' && !c) return send(res, 200, await hub.github.status(b));
        if (m === 'POST' && c === 'login') return send(res, 200, await hub.github.login(b));
        if (m === 'DELETE' && c === 'login') { hub.github.cancel(b); return send(res, 200, { ok: true }); }
        if (m === 'POST' && c === 'token') return send(res, 200, await hub.github.token(b, String(body.token ?? '')));
        if (m === 'POST' && c === 'logout') { await hub.github.logout(b); return send(res, 200, { ok: true }); }
        if (m === 'GET' && c === 'repos') return send(res, 200, await hub.github.repos(b));
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    // ---- applications d'un projet: en ligne ou non, qui s'en sert (fresh=1: sans attendre la fin du cache) ----
    if (m === 'GET' && a === 'apps' && !b) {
      const p = String(url.searchParams.get('project') ?? '');
      if (!PROJECT_RE.test(p)) throw bad('projet invalide');
      return send(res, 200, await apps.list(p, { fresh: url.searchParams.get('fresh') === '1', host: req.headers.host }));
    }
    // ---- VM Docker partagée: conteneurs des agents, nettoyeur, accès des machines de dev ----
    if (a === 'docker') {
      try {
        if (m === 'GET' && !b) return send(res, 200, { hosts: hub.docker.hosts().map(n => ({ id: n.id, last: hub.docker.last[n.id] ?? null })), active: hub.docker.activeOwners() });
        if (b && !hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'machine inconnue');
        if (m === 'GET' && b && c === 'stacks') return send(res, 200, await hub.docker.stacks(b));
        if (m === 'POST' && b && c === 'reap') return send(res, 200, await hub.docker.reap(b));
        if (m === 'POST' && b && c === 'stop') return send(res, 200, await hub.docker.stopOwner(b, String(body.owner ?? '')));
        if (m === 'GET' && b && c === 'log') return send(res, 200, await hub.docker.reaperLog(b));
        if (m === 'POST' && b && c === 'watch') return send(res, 200, hub.docker.watch(b));
        if (m === 'GET' && b && c === 'client') return send(res, 200, await hub.docker.clientStatus(b));
        // host: la VM Docker choisie (sinon celle de la machine, sinon la 1re)
        if (m === 'POST' && b && c === 'grant') return send(res, 200, await hub.docker.grant(b, typeof body.host === 'string' && body.host ? body.host : undefined));
        if (m === 'POST' && b && c === 'revoke') return send(res, 200, await hub.docker.revoke(b));
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    // ---- projets: liste, réglages de l'équipe (Brains: projects/<p>/team.yml), mémoire (notes.md, context.md) ----
    if (a === 'projects') {
      try {
        if (m === 'GET' && !b) return send(res, 200, projectList());
        if (!PROJECT_RE.test(b ?? '')) throw bad('projet invalide');
        const p = b!;
        // suppression (src/projectdel.ts): ce qui serait perdu, la progression, puis la suppression. Jamais le dépôt GitHub.
        // ?only=active: seulement ce qui bloque (sans interroger les serveurs), pour suivre « Tout arrêter »
        if (c === 'delete-check' && m === 'GET' && !d) return send(res, 200, url.searchParams.get('only') === 'active' ? { active: deleter.active(p) } : await deleter.check(p));
        if (c === 'delete-progress' && m === 'GET' && !d) return send(res, 200, deleter.progress(p));
        if (!c && m === 'DELETE') {
          try { return send(res, 200, await deleter.remove(p, body.confirm)); }
          catch (e) { if (e instanceof DeleteError) return send(res, e.status, { error: e.message, ...(e.active ? { active: e.active } : {}) }); throw e; }
        }
        // projet supprimé (ou en train de l'être): plus rien n'écrit dans son dossier des Brains. Le changement de projet
        // enregistre le contexte du projet quitté: sans effet ici.
        if (deleter.blocked(p) && m === 'POST' && c === 'memory') return send(res, 200, { changed: false, commit: null, pushed: false, removed: true });
        if (deleter.blocked(p) && (m === 'PUT' || m === 'POST') && (c === 'settings' || c === 'notes' || c === 'links' || c === 'review-recipe')) throw new HttpError(409, `le projet ${p} est supprimé`);
        if (c === 'settings' && m === 'GET') return send(res, 200, { conf: hub.confOf(p), options: settingsOptions(p) });
        if (c === 'settings' && m === 'PUT') {
          // projects/Demo serait le dossier de demo (disque qui ignore la casse): la vraie raison avant toute validation
          const other = brainsAlias(cfg.brains, p); if (other) throw bad(aliasError(p, other));
          // sans « links » ni « base » (page qui ne les montre pas): les dépôts liés (et leur branche de base) et la branche
          // de base déjà enregistrés restent; sans « permissions » (page d'avant ce réglage), l'autonomie choisie aussi
          const cur = hub.confOf(p);
          const input = { ...body, ...(body.links === undefined ? { links: cur.links.map(l => ({ slug: l.slug, base: l.base })) } : {}), ...(body.base === undefined ? { base: cur.base } : {}), ...(body.permissions === undefined ? { permissions: cur.permissions } : {}) };
          const v = validateProjectConf(input, p, { nodes: hub.nodes(), roles: hub.ctx().roles ?? new Set(), mcp: new Set(Object.keys(hub.mcp.cur.servers)), pipelines: hub.pipelinesOf(p) });
          if (!v.conf) return send(res, 422, { errors: v.errors });
          const file = writeProjectConf(cfg.brains, v.conf); hub.forgetConf(p);
          const pub = await hub.publish([file], `réglages de l'équipe du projet ${p}`);
          hub.logs.add({ source: 'hub', node: null, level: 'info', kind: 'brains', text: `réglages du projet ${p} enregistrés${pub.error ? ` (${pub.error})` : pub.pushed ? ' et publiés' : ''}` });
          bus.emit('push', { type: 'project', data: p });
          return send(res, 200, { ok: true, conf: hub.confOf(p), publish: pub });
        }
        // dépôts liés seuls (front, back…): l'équipe n'est pas touchée (un projet sans réglages garde ceux par défaut)
        if (c === 'links' && m === 'PUT') {
          const other = brainsAlias(cfg.brains, p); if (other) throw bad(aliasError(p, other));
          const v = validateLinks(body.links, p); if (v.errors.length) return send(res, 422, { errors: v.errors });
          const file = writeProjectLinks(cfg.brains, p, v.links); hub.forgetConf(p);
          const pub = await hub.publish([file], `dépôts liés du projet ${p}`);
          hub.logs.add({ source: 'hub', node: null, level: 'info', kind: 'brains', text: `dépôts liés du projet ${p} : ${v.links.map(l => l.slug).join(', ') || 'aucun'}${pub.error ? ` (${pub.error})` : pub.pushed ? ' (publiés)' : ''}` });
          bus.emit('push', { type: 'project', data: p });
          return send(res, 200, { ok: true, links: hub.confOf(p).links, publish: pub });
        }
        // recette de relecture: l'application complète (front, API, base) que le hub lance pour chaque relecture
        if (c === 'review-recipe' && m === 'GET') {
          const f = reviewRecipeFile(cfg.brains, p);
          return send(res, 200, { text: existsSync(f) ? readFileSync(f, 'utf8') : '', path: `projects/${p}/review.compose.yaml` });
        }
        if (c === 'review-recipe' && m === 'PUT') {
          const other = brainsAlias(cfg.brains, p); if (other) throw bad(aliasError(p, other));
          const text = typeof body.text === 'string' ? body.text : '';
          const err = checkReviewRecipe(text); if (err) return send(res, 422, { errors: [err] });
          const file = writeReviewRecipe(cfg.brains, p, text);
          // publiée seulement si elle a changé (même texte, ou retirée sans jamais avoir existé: rien à publier); les
          // machines la lisent au lancement de chaque relecture: synchronisées tout de suite, comme depuis la page Brains
          const changed = !existsSync(join(cfg.brains, '.git')) || (await brainsChanges(cfg.brains).catch(() => [{ path: file }])).some(c => c.path === file);
          const pub = changed ? await hub.publish([file], text.trim() ? `recette de relecture du projet ${p}` : `recette de relecture du projet ${p} retirée`) : { commit: null, pushed: false };
          const synced = pub.pushed ? await syncNodes() : {};
          hub.logs.add({ source: 'hub', node: null, level: pub.error ? 'warn' : 'info', kind: 'brains', text: `recette de relecture du projet ${p} ${text.trim() ? 'enregistrée' : 'retirée'}${pub.error ? ` (${pub.error})` : pub.pushed ? ' et publiée' : changed ? '' : ' (inchangée)'}` });
          bus.emit('push', { type: 'project', data: p });
          return send(res, 200, { ok: true, changed, publish: pub, synced, warnings: reviewRecipeWarnings(text) });
        }
        // branche de base: les branches d'origin du dépôt du projet et de chacun de ses dépôts liés, leur branche par défaut et
        // celle réglée (lues sur un serveur qui a le dépôt; un dépôt illisible dit pourquoi, les autres sont donnés)
        if (c === 'branches' && m === 'GET' && !d) {
          const conf = hub.confOf(p);
          return send(res, 200, await Promise.all([p, ...conf.links.map(l => l.name)].map(async repo => {
            const base = baseOfRepo(conf, repo);
            try { return { ...(await hub.git.branches(repo)), base }; }
            catch (e) { return { repo, node: null, default: null, branches: [], warn: null, base, error: (e as Error).message }; }
          })));
        }
        if (c === 'memory' && m === 'GET') return send(res, 200, hub.memory.file(p));
        if (c === 'memory' && m === 'POST') { const r = await hub.memory.save(p, String(body.why ?? 'changement de projet').slice(0, 60)); bus.emit('push', { type: 'project', data: p }); return send(res, 200, r); }
        if (c === 'notes' && m === 'PUT') { const r = await hub.memory.setNotes(p, String(body.text ?? '')); return send(res, 200, r); }
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    // ---- tâches (tableau du projet), reliées aux workflows et aux branches ----
    if (a === 'tasks') {
      try {
        if (m === 'GET' && !b) return send(res, 200, { project: String(url.searchParams.get('project') ?? ''), items: hub.tasks.list(String(url.searchParams.get('project') ?? '')) });
        // seulement ce qu'un humain écrit: les champs internes (sous-tâche d'équipe, branche…) ne viennent jamais d'une requête
        if (m === 'POST' && !b) { notRemoved(body.project); return send(res, 201, hub.tasks.create(String(body.project ?? ''), { title: body.title, description: body.description, priority: body.priority, status: body.status, model: body.model, effort: body.effort })); }
        if (b) {
          if (m === 'GET' && !c) return send(res, 200, { ...hub.tasks.get(b), subtasks: hub.tasks.list(hub.tasks.get(b).project).filter(t => t.parentId === b), files: hub.tasks.files(b) });
          // pièce jointe (capture de l'observateur): l'image seule, par son identifiant
          if (m === 'GET' && c === 'files' && d) return sendImage(res, hub.tasks.file(b, d));
          // discussion: commentaires (envoyés à l'agent si tu le demandes), réponses des agents, historique; pièces jointes
          if (m === 'GET' && c === 'activity' && !d) return send(res, 200, hub.tasks.activity(b));
          if (m === 'POST' && c === 'comments' && !d) return send(res, 200, await hub.tasks.comment(b, { text: body.text, images: body.images, send: body.send }));
          if (m === 'DELETE' && c === 'comments' && d) { hub.tasks.deleteComment(b, d); return send(res, 200, { ok: true }); }
          if (m === 'POST' && c === 'attachments' && !d) return send(res, 200, hub.tasks.addAttachments(b, body.images));
          if (m === 'DELETE' && c === 'attachments' && d) return send(res, 200, hub.tasks.removeAttachment(b, d));
          if (m === 'PATCH' && !c) return send(res, 200, hub.tasks.update(b, body, 'toi'));
          // ce que « Supprimer » emporterait (workflow, branches), puis la suppression. stop=1: arrête d'abord son workflow;
          // branches=1: ses branches Git aussi, si rien d'autre ne s'en sert. Sans ces options: la tâche seule
          if (m === 'GET' && c === 'removal' && !d) return send(res, 200, await hub.taskDel.preview(b));
          if (m === 'DELETE' && !c) return send(res, 200, await hub.taskDel.remove(b, { stop: url.searchParams.get('stop') === '1', branches: url.searchParams.get('branches') === '1' }));
          if (m === 'POST' && c === 'launch') {
            const t = hub.tasks.get(b); const pipeline = String(body.pipeline ?? '') || hub.confOf(t.project).workflow;
            if (!pipeline) throw bad('choisis un workflow');
            return send(res, 200, await hub.tasks.launch(b, pipeline, { fast: body.fast === true }));
          }
          if (m === 'POST' && c === 'branch') {
            const t = hub.tasks.get(b);
            const slug = t.title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
            const name = String(body.name ?? '').trim() || `feat/${t.key.toLowerCase()}${slug ? `-${slug}` : ''}`;
            const r = await hub.git.createBranch(t.project, name, t.base); hub.tasks.madeBranch(b, name);
            return send(res, 200, r);
          }
          if (m === 'POST' && (c === 'push' || c === 'pr' || c === 'commit')) {
            const t = hub.tasks.get(b); if (!t.branch) throw bad('la tâche n\'a pas encore de branche');
            // poussée depuis le serveur où la tâche a été travaillée (son commit y est), sinon depuis la référence
            // dépôts liés du projet (front, back…): la même branche, poussée et proposée dans chacun
            const links = hub.confOf(t.project).links.map(l => l.name);
            if (c === 'push') return send(res, 200, await hub.git.pushAll(t.project, links, t.branch, workspaceOf(t.project, t.pipelineRunId, t.branch)?.run.node_id));
            if (c === 'pr') {
              // texte publié sur GitHub: celui que tu as écrit, sinon le minimum (jamais la description complète de la tâche)
              // vers la branche de base de la tâche (choisie pour elle), sinon celle du projet
              const r = await hub.git.prAll(t.project, links, t.branch, redact(String(body.title ?? '') || `${t.key} ${t.title}`), redact(String(body.body ?? '') || `Tâche ${t.key} : ${t.title}\n\nOuverte depuis SyS Hub.`), t.base);
              hub.tasks.notePrs(b, (r as { repos?: { repo: string; url?: string | null }[] }).repos ?? [{ repo: t.project, url: r.url }], 'toi');
              if (t.status !== 'done') hub.tasks.update(b, { status: 'review' }, 'hub');
              return send(res, 200, r);
            }
            const ws = workspaceOf(t.project, t.pipelineRunId, t.branch); if (!ws) throw bad('aucun espace de travail d\'agent pour cette branche sur les serveurs');
            if (ws.busy) throw bad('un agent travaille encore dans cet espace : attends qu\'il ait fini');
            return send(res, 200, await hub.git.commit(ws.run, String(body.message ?? '') || `${t.key} ${t.title}`));
          }
        }
      } catch (e) { if (e instanceof HttpError) throw e; const err = e as Error & { code?: number }; if (err.code === 404) throw new HttpError(404, err.message); throw bad(err.message); }
    }
    // ---- Git d'un projet: arbre, diff, branche, push, pull request ----
    if (a === 'git' && b) {
      try {
        if (!PROJECT_RE.test(b)) throw bad('projet invalide');
        // projet supprimé (ou en train de l'être): ni branche, ni push, ni pull request (409, la raison); l'arbre se lit encore
        if (m !== 'GET') notRemoved(b);
        // arbre illisible (aucun serveur n'a le dépôt, serveur hors ligne…): un état normal, pas une erreur de requête
        if (m === 'GET' && !c) {
          const g = await hub.git.graph(b, url.searchParams.get('force') === '1').catch((e: Error) => ({ unavailable: e.message }));
          return send(res, 200, 'unavailable' in g ? g : gitOverview(b, g));
        }
        // node (facultatif): le serveur qui a la copie locale de la branche, tel que l'arbre le montre (plusieurs serveurs DEV)
        if (m === 'GET' && c === 'diff') { const br = String(url.searchParams.get('branch') ?? ''); return send(res, 200, await hub.git.diff(b, br, url.searchParams.get('node') || workspaceOf(b, null, br)?.run.node_id)); }
        if (m === 'POST' && c === 'branch') return send(res, 200, await hub.git.createBranch(b, String(body.name ?? '')));
        // supprimer des branches choisies: d'abord ce que chacune emporterait (lecture seule), puis la suppression, revérifiée
        if (m === 'POST' && c === 'drop-check') return send(res, 200, await hub.taskDel.checkBranches(b, body.branches, ownerOf(b)));
        if (m === 'POST' && c === 'drop') return send(res, 200, await hub.taskDel.removeBranches(b, body.branches, ownerOf(b)));
        // poussée depuis le serveur où la branche a été travaillée (comme le diff: ses commits y sont), sinon la référence
        if (m === 'POST' && c === 'push') { const br = String(body.branch ?? ''); return send(res, 200, await hub.git.push(b, br, (typeof body.node === 'string' && body.node) || workspaceOf(b, null, br)?.run.node_id)); }
        if (m === 'POST' && c === 'pr') {
          // dépôt lié d'un projet (le back d'un front…): la branche de base réglée par ce projet, et ses tâches
          const owner = ownerOf(b);
          const br = String(body.branch ?? ''); const r = await hub.git.pr(b, br, redact(String(body.title ?? '')), redact(String(body.body ?? '')), null, owner);
          // la tâche liée à la branche passe « À relire », comme depuis la tâche (la fenêtre de la branche l'annonce aussi)
          const t = hub.tasks.byBranch(owner).get(br) ?? (owner !== b ? hub.tasks.byBranch(b).get(br) : undefined);
          if (t) { if (t.status !== 'done') hub.tasks.update(t.id, { status: 'review' }, 'hub'); hub.tasks.notePrs(t.id, [{ repo: b, url: r.url }], 'toi'); }
          return send(res, 200, r);
        }
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    // ---- Plane: tâches d'un projet (clé d'API gardée sur le hub, jamais renvoyée) ----
    if (a === 'plane') {
      try {
        if (m === 'GET' && !b) return send(res, 200, hub.plane.status());
        if (m === 'POST' && b === 'test') return send(res, 200, await hub.plane.test(body));
        if (m === 'PUT' && !b) return send(res, 200, await hub.plane.save(body));
        if (m === 'DELETE' && !b) { hub.plane.disconnect(); return send(res, 200, { ok: true }); }
        if (m === 'GET' && b === 'items') return send(res, 200, await hub.plane.openItems());
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    // ---- connexions MCP (config faite une fois sur le hub, appliquée sur toutes les machines) ----
    if (a === 'mcp') {
      if (m === 'GET' && !b) return send(res, 200, hub.mcp.overview());
      if (m === 'GET' && b === 'catalog') return send(res, 200, Object.entries(MCP_CATALOG).map(([key, x]) => ({ key, label: x.label, note: x.note, needs: x.needs ?? null, allow: x.allow, installed: !!hub.mcp.cur.servers[key] })));
      if (m === 'POST' && b === 'preset') { const r = await hub.mcp.addPreset(String(body.key ?? ''), Array.isArray(body.nodes) ? body.nodes.map(String) : []); return send(res, r.errors.length ? 422 : 200, r); }
      if (m === 'PUT' && b === 'servers' && c && d === 'nodes') { const r = await hub.mcp.setNodes(c, Array.isArray(body.nodes) ? body.nodes.map(String) : null); return send(res, r.errors.length ? 422 : 200, r); }
      if (m === 'POST' && b === 'validate') {
        let raw: unknown; try { raw = parseYaml(String(body.yaml ?? '')); } catch (e) { return send(res, 422, { errors: [`YAML invalide: ${(e as Error).message.split('\n')[0]}`], warnings: [] }); }
        const v = validateMcp(raw, hub.nodes().map(n => n.id));
        return send(res, v.errors.length ? 422 : 200, { errors: v.errors, warnings: v.warnings, servers: Object.keys(v.servers) });
      }
      if (m === 'PUT' && !b) {
        const r = await hub.mcp.put(String(body.yaml ?? ''));
        return send(res, r.errors.length ? 422 : 200, r);
      }
      if (m === 'POST' && b === 'apply') {
        if (body.node) { if (!hub.nodes().some(n => n.id === body.node)) throw new HttpError(404, 'nœud inconnu'); return send(res, 200, { [String(body.node)]: await hub.mcp.push(String(body.node)).catch(e => ({ error: (e as Error).message })) }); }
        hub.mcp.reload(); return send(res, 200, await hub.mcp.pushAll());
      }
    }
    // ---- installation automatique des machines ----
    if (a === 'setup') {
      if (m === 'GET' && !b) return send(res, 200, { steps: STEPS, localMode: cfg.transport === 'local', brainsRepo: cfg.brainsRepo ?? null, owners: cfg.owners ?? [], nodes: hub.nodes().map(n => ({ id: n.id, snapshot: hub.setup.snapshot(n.id) })) });
      if (m === 'POST' && b === 'nodes') {
        try { hub.setup.addNode({ id: String(body.id ?? ''), host: body.host, ssh_port: body.ssh_port === undefined ? undefined : Number(body.ssh_port), user: body.user, admin_user: body.admin_user, caps: Array.isArray(body.caps) ? body.caps.map(String) : [], max_parallel: body.max_parallel === undefined ? undefined : Number(body.max_parallel) }, { local: !!body.local }); }
        catch (e) { throw bad((e as Error).message); }
        return send(res, 201, hub.setup.snapshot(String(body.id)));
      }
      if (b && b !== 'nodes') {
        if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'machine inconnue');
        if (m === 'GET' && !c) return send(res, 200, hub.setup.snapshot(b));
        if (m === 'POST' && c === 'run') {
          const o = { confirmFingerprint: body.confirmFingerprint, installClaude: body.installClaude === true, installPackages: body.installPackages === true, installDocker: body.installDocker === true, brainsRepo: body.brainsRepo, owners: Array.isArray(body.owners) ? body.owners.map(String) : undefined, repos: Array.isArray(body.repos) ? body.repos.map(String) : undefined };
          // accès admin donné dans la page (hub sans ssh-agent): vérifié, puis gardé en mémoire seulement
          let cred: ReturnType<typeof adminCredOf> | null = null;
          if (body.admin !== undefined && body.admin !== null) { try { cred = adminCredOf(body.admin); } catch (e) { throw bad((e as Error).message); } }
          try { hub.setup.check(b, o); } catch (e) { throw new HttpError(/déjà en cours/.test((e as Error).message) ? 409 : 400, (e as Error).message); }
          if (cred) hub.setup.setAdmin(b, cred);
          const p = hub.setup.run(b, o);
          if (body.wait === true) return send(res, 200, await p);
          p.catch(() => {}); return send(res, 202, hub.setup.snapshot(b));      // la progression arrive par le flux d'événements
        }
        if (c === 'admin' && m === 'DELETE') { hub.setup.setAdmin(b, null); return send(res, 200, hub.setup.snapshot(b)); }
        // ---- modifier / retirer une machine ----
        if (m === 'GET' && c === 'uses') return send(res, 200, nodeUses(b));
        if (m === 'PATCH' && !c) {
          const num = (v: unknown) => v === undefined || v === null || v === '' ? undefined : Number(v);
          const str = (v: unknown) => v === undefined || v === null || v === '' ? undefined : String(v).trim();
          try {
            const r = hub.setup.editNode(b, { host: str(body.host), ssh_port: num(body.ssh_port), user: str(body.user), admin_user: str(body.admin_user),
              caps: Array.isArray(body.caps) ? body.caps.map(String) : undefined, max_parallel: num(body.max_parallel),
              publish_previews: typeof body.publish_previews === 'boolean' ? body.publish_previews : undefined });
            return send(res, 200, { ...r, snapshot: hub.setup.snapshot(b) });
          } catch (e) { throw new HttpError(/session\(s\) tournent|installation en cours/.test((e as Error).message) ? 409 : 400, (e as Error).message); }
        }
        if (m === 'DELETE' && !c) {
          if (String(body.confirm ?? '') !== b) throw bad(`pour confirmer, tape le nom de la machine (${b})`);
          try { return send(res, 200, { ...hub.setup.removeNode(b), uses: nodeUses(b) }); }
          catch (e) { throw new HttpError(/session\(s\) tournent|installation en cours/.test((e as Error).message) ? 409 : 400, (e as Error).message); }
        }
        if (m === 'POST' && c === 'reset') {
          if (hub.setup.isRunning(b)) throw new HttpError(409, 'installation en cours');
          hub.setup.reset(b, String(body.from ?? '')); return send(res, 200, hub.setup.snapshot(b));
        }
      }
    }
    // ---- workflows proposés (Claude architecte ou modèle standard), validés par un humain ----
    if (a === 'proposals') {
      if (m === 'GET' && !b) return send(res, 200, hub.proposals.list());
      if (m === 'POST' && !b) { notRemoved(body.project); notRemoved(body.repo); return send(res, 201, hub.proposals.create({ project: String(body.project ?? ''), repo: String(body.repo ?? body.project ?? ''), goal: String(body.goal ?? ''), mode: body.mode === 'template' ? 'template' : 'claude', nodeId: body.nodeId, research: body.research !== false })); }
      if (b) {
        const p = hub.proposals.get(b); if (!p) throw new HttpError(404, 'proposition inconnue');
        if (m === 'GET' && !c) return send(res, 200, p);
        if (m === 'PUT' && !c) return send(res, 200, hub.proposals.update(b, String(body.yaml ?? '')));
        if (m === 'POST' && c === 'approve') return send(res, 200, hub.proposals.approve(b, { file: body.file, overwrite: body.overwrite === true }));
        if (m === 'POST' && c === 'reject') return send(res, 200, hub.proposals.reject(b));
        if (m === 'POST' && c === 'retry') return send(res, 200, hub.proposals.retry(b, String(body.note ?? '')));
      }
    }
    // ---- espaces de travail (infrastructure) ----
    // ---- agents: consignes, skills (bibliothèque Brains) et dépôts par rôle ----
    const agentsView = () => ({ roles: roleConfigs(cfg.brains), library: listSkills(cfg.brains), shared: sharedSkills(cfg.brains) });
    const publish = async (msg: string) => {
      const p = await publishAgents(cfg.brains, msg);
      const synced = p.pushed ? await syncNodes() : {};
      hub.logs.add({ source: 'hub', node: null, level: p.error ? 'warn' : 'info', kind: 'setup', text: `agents : ${msg}${p.commit ? ` (Brains ${p.commit})` : ''}${p.error ? ` · ${p.error}` : ''}` });
      return { ...p, synced };
    };
    if (a === 'agents') {
      if (m === 'GET' && !b) return send(res, 200, agentsView());
      if (m === 'POST' && !b) {
        const role = String(body.role ?? '');
        try { saveRole(cfg.brains, role, { instructions: String(body.instructions ?? ''), skills: [], repos: [] }, { create: true }); } catch (e) { throw bad((e as Error).message); }
        indexBrains(db, cfg.brains); return send(res, 200, { ...agentsView(), publish: await publish(`nouvel agent ${role}`) });
      }
      if (m === 'PUT' && b) {
        const patch: { instructions?: string; skills?: string[]; repos?: string[] } = {};
        if (body.instructions !== undefined) patch.instructions = String(body.instructions);
        if (body.skills !== undefined) patch.skills = Array.isArray(body.skills) ? body.skills.map(String) : [];
        if (body.repos !== undefined) patch.repos = Array.isArray(body.repos) ? body.repos.map(String) : [];
        try { saveRole(cfg.brains, b, patch); } catch (e) { throw bad((e as Error).message); }
        return send(res, 200, { ...agentsView(), publish: await publish(`agent ${b} modifié (${Object.keys(patch).join(', ')})`) });
      }
    }
    if (a === 'skills') {
      if (m === 'POST' && b === 'fetch') { try { return send(res, 200, await fetchSkills(cfg.data, String(body.url ?? ''))); } catch (e) { throw bad((e as Error).message); } }
      if (m === 'POST' && b === 'install') {
        let s; try { s = installSkill(cfg.brains, cfg.data, String(body.id ?? ''), String(body.path ?? ''), String(body.name ?? ''), { overwrite: !!body.overwrite }); } catch (e) { throw bad((e as Error).message); }
        const role = body.role ? String(body.role) : '';
        if (role) { const cur = roleConfigs(cfg.brains).find(r => r.role === role); if (cur) { try { saveRole(cfg.brains, role, { skills: [...new Set([...cur.skills, s.name])] }); } catch (e) { throw bad((e as Error).message); } } }
        return send(res, 200, { ...agentsView(), installed: s.name, publish: await publish(`skill ${s.name} ajouté depuis ${s.source?.repo ?? '?'}@${s.source?.commit ?? '?'}${role ? ` pour ${role}` : ''}`) });
      }
      if (m === 'DELETE' && b) { try { removeSkill(cfg.brains, b); } catch (e) { throw bad((e as Error).message); } return send(res, 200, { ...agentsView(), publish: await publish(`skill ${b} retiré`) }); }
    }
    // ---- VS Code (Remote-SSH) ----
    if (a === 'vscode') {
      if (m === 'GET' && !b) return send(res, 200, hub.setup.vscodeStatus());
      if (m === 'POST' && b === 'include') return send(res, 200, hub.setup.includeVscode());
      if (m === 'POST' && b) { if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'machine inconnue'); try { return send(res, 200, await hub.setup.enableVscode(b)); } catch (e) { throw bad((e as Error).message); } }
    }
    if (a === 'workspaces') {
      if (m === 'GET' && !b) return send(res, 200, listWorkspaces(hub.db));
      if (m === 'POST' && b && c === 'cleanup') {
        const ws = listWorkspaces(hub.db, 1000).find(w => w.id === b); if (!ws) throw new HttpError(404, 'espace inconnu');
        if (ws.state === 'actif') throw bad('une session travaille encore dans cet espace');
        if (ws.state === 'supprimé') return send(res, 200, { ok: true });
        await runs.cleanup(b); return send(res, 200, { ok: true });
      }
    }
    // ---- pipeline runs ----
    if (a === 'pipeline-runs') {
      if (m === 'GET' && !b) return send(res, 200, engine.list());
      if (m === 'POST' && !b) {
        const id = String(body.pipeline ?? ''); if (!id) throw bad('pipeline requis');
        // un workflow commun travaille sur le projet choisi: sans lui, il ne saurait pas quel dépôt prendre
        if (isCommonPipe(id) && !(typeof body.repo === 'string' && body.repo)) throw bad('workflow commun : choisis le projet sur lequel le lancer');
        if (!isCommonPipe(id)) notRemoved(id.split('/')[0]);
        notRemoved(body.repo);                                              // projet supprimé: pas de nouveau lancement
        let yaml: string; try { yaml = readPipeline(cfg.brains, id); } catch (e) { throw bad((e as Error).message); }
        try {
          const external = Array.isArray(body.plane) && body.plane.length ? await hub.plane.pick(body.plane) : undefined;
          // base: la branche de base de ce lancement seulement (vide: celle du projet)
          const prId = await engine.start(yaml, String(body.task ?? ''), { repo: body.repo, skip: body.skip, fast: body.fast === true, external, ...(typeof body.base === 'string' && body.base ? { base: body.base } : {}) });
          if (external) hub.plane.onLaunch(prId);
          return send(res, 201, { id: prId });
        } catch (e) { throw bad((e as Error).message); }
      }
      if (b) {
        if (m === 'GET' && !c) { const s = engine.snapshot(b); if (!s) throw new HttpError(404, 'pipeline inconnu'); return send(res, 200, s); }
        if (m === 'GET' && c === 'edges' && d) { const e = engine.edgePrompt(b, d); return send(res, 200, e ?? null); }
        if (m === 'POST' && c === 'cancel') { await engine.cancel(b); return send(res, 200, { ok: true }); }
        if (m === 'PUT' && c === 'skip') { try { return send(res, 200, { skip: engine.setSkip(b, body.skip) }); } catch (e) { throw bad((e as Error).message); } }
        if (m === 'POST' && c === 'skip-step') { notRemoved(db.get<{ repo: string }>('SELECT repo FROM pipeline_runs WHERE id=?', b)?.repo); try { return send(res, 200, { result: await engine.skipNow(b, String(body.step ?? '')) }); } catch (e) { throw bad((e as Error).message); } }
        if (m === 'POST' && c === 'retry-step') { notRemoved(db.get<{ repo: string }>('SELECT repo FROM pipeline_runs WHERE id=?', b)?.repo); try { return send(res, 200, { id: engine.retryStep(b, String(body.step ?? ''), String(body.note ?? '')) }); } catch (e) { throw bad((e as Error).message); } }
      }
    }
    if (m === 'GET' && a === 'gates' && b) {
      const g = db.get<any>('SELECT id, pipeline_run_id, step_id, state, decision, comment, images, created_at, decided_at FROM gates WHERE id=?', b);
      if (!g) throw new HttpError(404, 'porte inconnue');
      const pr = db.get<{ pipeline: string; task: string; branch: string; repo: string | null }>('SELECT pipeline, task, branch, repo FROM pipeline_runs WHERE id=?', g.pipeline_run_id);
      // fixTarget: où repartirait une correction (null: « Demander une correction » est refusée, fixWhy dit pourquoi);
      // images: celles de la décision
      return send(res, 200, { id: g.id, pipelineRunId: g.pipeline_run_id, stepId: g.step_id, state: g.state, decision: g.decision, comment: g.comment, createdAt: g.created_at,
        pipeline: pr?.pipeline, task: pr?.task, branch: pr?.branch, project: pr?.repo ?? undefined, preview: hub.previews.info(b, req.headers.host), guide: await hub.previews.guide(b).catch(() => null), observer: hub.observer.view(b),
        ...engine.fixInfo(b), images: engine.gateImages(g.images),
        // la connaissance du projet qu'une étape a écrite: enregistrée si tu valides (case cochée), seulement pendant la relecture
        knowledge: g.state === 'pending' ? engine.pendingKnowledge(g.pipeline_run_id) : null });
    }
    if (m === 'POST' && a === 'gates' && b && c === 'preview') { try { return send(res, 200, { runId: await engine.restartPreview(b) }); } catch (e) { throw bad((e as Error).message); } }
    // ---- mode debug: application complète, navigateur partagé, assistant de test (src/debug.ts) ----
    if (a === 'debug') {
      const dbg = hub.debug; const ok = { ok: true };
      try {
        if (b === 'items' && c) {
          if (m === 'GET' && d === 'shot') return sendImage(res, dbg.shotFile(c));
          if (m === 'POST' && d === 'task') return send(res, 200, dbg.createTask(c));
          if (m === 'POST' && (d === 'ignore' || d === 'restore')) { dbg.ignore(c, d === 'ignore'); return send(res, 200, ok); }
          throw new HttpError(404, 'introuvable');
        }
        if (b === 'project' && c) {
          if (!PROJECT_RE.test(c)) throw bad('projet invalide'); notRemoved(c);
          if (m === 'GET' && !d) return send(res, 200, { sessions: dbg.list(c), setup: dbg.setup(c) });
          if (m === 'POST' && !d) return send(res, 200, { id: dbg.start(c, body).id });
          if (m === 'PUT' && d === 'env') return send(res, 200, { env: dbg.saveEnv(c, body.env) });
          throw new HttpError(404, 'introuvable');
        }
        if (b) {
          if (m === 'GET' && !c) return send(res, 200, dbg.view(b, url.searchParams.get('events') === '1', url.searchParams.get('sims') === '1'));
          if (m === 'POST') {
            if (c === 'browser') { const x = await hub.browsers.open(dbg.row(b).app_run, req.headers.host); return send(res, 200, { url: `${x.url}&debug=1` }); }
            if (c === 'stop') { await dbg.stopSession(b); return send(res, 200, ok); }
            if (c === 'message') { dbg.message(b, body.text, body.images); return send(res, 200, ok); }
            if (c === 'interrupt') { dbg.interrupt(b); return send(res, 200, ok); }
            if (c === 'watch') { dbg.setWatch(b, body.watch); return send(res, 200, ok); }
            if (c === 'control') { dbg.setControl(b, body.on === true); return send(res, 200, ok); }
            if (c === 'device') { await dbg.setDevice(b, body.device); return send(res, 200, ok); }
            if (c === 'open') { await dbg.open(b, body.url); return send(res, 200, ok); }
            if (c === 'items') return send(res, 200, dbg.addByUser(b, body));
            if (c === 'mail' && d) return send(res, 200, await dbg.mail(b, d));
            if (c === 'sim') return send(res, 200, await dbg.simAct(b, body));
            if (c === 'login') { await dbg.login(b, body.email); return send(res, 200, ok); }
          }
        }
      } catch (e) { if (e instanceof HttpError) throw e; const err = e as Error & { code?: number }; throw new HttpError(err.code === 404 ? 404 : 400, err.message); }
    }
    // ---- agent observateur de la relecture: une tâche par problème vu, capture, analyse par un agent TEST ----
    if (m === 'POST' && a === 'gates' && b && c === 'observer' && d === 'tasks') { try { return send(res, 200, hub.observer.createAll(b)); } catch (e) { const err = e as Error & { code?: number }; throw new HttpError(err.code === 404 ? 404 : 400, err.message); } }
    if (a === 'observations' && b) {
      try {
        if (m === 'GET' && c === 'shot') return sendImage(res, hub.observer.shotFile(b));
        if (m === 'POST' && c === 'task') return send(res, 200, hub.observer.createTask(b));
        // une session Claude complète: seulement sur un clic de l'humain (l'interface le prévient: cela consomme son usage)
        if (m === 'POST' && c === 'analyze') return send(res, 200, hub.observer.analyze(b));
      } catch (e) { if (e instanceof HttpError) throw e; const err = e as Error & { code?: number }; throw new HttpError(err.code === 404 ? 404 : 400, err.message); }
    }
    if (m === 'POST' && a === 'gates' && b) { await engine.decideGate(b, String(body.decision ?? ''), String(body.comment ?? ''), body.images, { knowledge: body.knowledge !== false, direct: body.direct === true }); return send(res, 200, { ok: true }); }
    // ---- nœuds ----
    if (a === 'nodes') {
      if (m === 'GET' && !b) return send(res, 200, nodeRows());
      if (m === 'GET' && b && c === 'audit') {
        const n = hub.nodes().find(x => x.id === b); if (!n) throw new HttpError(404, 'nœud inconnu');
        const r = await hub.transport.exec(n, 'logs 200');
        return send(res, 200, { lines: r.stdout.split('\n').filter(Boolean), code: r.code });
      }
      // conteneurs de la machine (bouton « Conteneurs »): liste, journal, démarrer/arrêter/redémarrer/supprimer, redémarrage auto
      if (b && c === 'containers') {
        if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'nœud inconnu');
        try {
          if (m === 'GET' && !d) return send(res, 200, await hub.docker.machineContainers(b));
          const e = seg[4];
          if (m === 'GET' && d && e === 'logs') return send(res, 200, await hub.docker.containerLogs(b, decodeURIComponent(d), Number(url.searchParams.get('n') ?? 200)));
          if (m === 'POST' && d && e && ['start', 'stop', 'restart', 'rm'].includes(e)) return send(res, 200, await hub.docker.containerAction(b, decodeURIComponent(d), e));
          if (m === 'PUT' && d && e === 'policy') return send(res, 200, await hub.docker.containerPolicy(b, decodeURIComponent(d), String(body.policy ?? '')));
        } catch (err) { if (err instanceof HttpError) throw err; throw bad((err as Error).message); }
      }
      if (m === 'POST' && b && c) {
        if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'nœud inconnu');
        if (c === 'health') return send(res, 200, await runs.health(b, !!body.deep));
        // les Brains de GitHub d'abord dans le hub, puis sur la machine; une erreur de la machine est dite, jamais « Synchronisé »
        if (c === 'sync') { await hub.brainsSync.pull(); const r = await runs.sync(b); await runs.health(b).catch(() => {}); return send(res, 200, { ...r, hub: hub.brainsSync.error }); }
        // les scripts du hub sur la machine, remplacés maintenant avec la clé du hub (jamais pendant une installation)
        if (c === 'scripts') { if (hub.setup.isRunning(b)) throw new HttpError(409, 'installation en cours'); await hub.scripts.update(b); return send(res, 200, hub.scripts.view(b)); }
        if (c === 'pause') { runs.setPaused(b, !!body.paused); return send(res, 200, { ok: true }); }
        if (c === 'clone') {
          if (!body.name || !body.slug) throw bad('name et slug requis');
          // projet supprimé puis ajouté de nouveau: une suppression de sa copie déjà en route est attendue, puis il n'est plus caché
          try { return send(res, 200, await deleter.readd(String(body.name), () => runs.clone(b, String(body.name), String(body.slug)))); }
          catch (e) { if (e instanceof DeleteError) throw new HttpError(e.status, e.message); throw e; }
        }
      }
    }
    throw new HttpError(404, 'route inconnue');
  }

  const server = createServer((req, res) => {
    // un en-tête Host ou une adresse illisible (« Host: a b ») faisait lever new URL hors de tout try: le hub tombait, sans jeton
    let url: URL;
    try { url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`); }
    catch { send(res, 400, { error: 'requête invalide : adresse ou en-tête Host illisible' }); return; }
    if (url.pathname.startsWith('/api/')) {
      api(req, res, url).catch(e => {
        const code = e instanceof HttpError ? e.code : 400;
        if (!res.headersSent) send(res, code, { error: String(e?.message ?? e) }); else res.end();
      });
      return;
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204, SEC); res.end(); return; }
    // Obsidian (service « obsidian » de docker compose): servi par le hub sous /obsidian/, avec son propre jeton puis cookie
    if ((url.pathname === OBS_PREFIX || url.pathname.startsWith(`${OBS_PREFIX}/`)) && hub.obsidian.handle(req, res, url)) return;
    // sonde de santé (HEALTHCHECK Docker, proxy): sans jeton, elle ne dit rien d'autre que « le hub et sa base répondent »
    if (url.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      let ok = false; try { db.get('SELECT 1'); ok = true; } catch { /* base fermée ou illisible */ }
      res.writeHead(ok ? 200 : 503, { ...SEC, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok })); return;
    }
    // mode debug: un e-mail reçu par le simulateur, dans le cadre de la boîte de test. Son adresse, tirée au hasard, vaut jeton pour
    // dix minutes. Aucun script; « allow-same-origin » laisse la page du hub suivre un clic sur un lien (web/debugsims.js).
    const letter = /^\/mail\/([a-f0-9]{48})$/.exec(url.pathname);
    if (letter) {
      const html = req.method === 'GET' ? hub.debug.mailPage(letter[1]!) : null; if (html === null) { res.writeHead(404, SEC); res.end('e-mail introuvable'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'SAMEORIGIN',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data: http: https:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-same-origin" });
      res.end(html); return;
    }
    const f = STATIC[url.pathname];
    if (!f || req.method !== 'GET') { res.writeHead(404, SEC); res.end('introuvable'); return; }
    const p = join(WEB, f);
    if (!existsSync(p)) { res.writeHead(404, SEC); res.end('introuvable'); return; }
    // la page du hub affiche VS Code et le navigateur de test dans une iframe: à son adresse quand les relais sont publiés
    const csp = hub.relays.exposed ? { 'Content-Security-Policy': SEC['Content-Security-Policy'].replace('http://127.0.0.1:*', hub.relays.frameSrc(req.headers.host)) } : {};
    res.writeHead(200, { ...SEC, ...csp, 'Content-Type': MIME[extname(f)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(readFileSync(p));
  });
  // websockets: seulement l'écran d'Obsidian (service de docker compose); tout le reste est refusé
  server.on('upgrade', (req, sock, head) => {
    const path = String(req.url ?? '').split('?')[0]!;
    if (path.startsWith(`${OBS_PREFIX}/`) && hub.obsidian.upgrade(req, sock, head)) return;
    sock.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n');
  });
  return server;
}
