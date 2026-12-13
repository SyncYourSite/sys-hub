import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { validateMcp } from './mcp.ts';
import { STEPS } from './setup.ts';
import type { Hub } from './hub.ts';
import { summary } from './hub.ts';
import { listPipelines, readPipeline, writePipeline, searchBrains, indexBrains } from './brains.ts';
import { parsePipelineText, patchYaml, chainEntry, validatePipeline } from './pipeline.ts';
import { pipelineToYaml, headerOf, nameTaken, deletePipelineFile, type PipelineDraft } from './pipefile.ts';
import { listWorkspaces } from './workspaces.ts';
import { brainsChanges, brainsDiff, publishBrains, revertBrains } from './brainsgit.ts';
import { roleConfigs, listSkills, sharedSkills, saveRole, fetchSkills, installSkill, removeSkill, publishAgents } from './agents.ts';
import type { RunRow } from './types.ts';

const WEB = join(fileURLToPath(new URL('..', import.meta.url)), 'web');
const STATIC: Record<string, string> = { '/': 'index.html', '/index.html': 'index.html', '/style.css': 'style.css' };
for (const m of ['app', 'core', 'blocks', 'canvas', 'drawer', 'pages', 'console', 'notify', 'flow', 'story', 'infra', 'agents', 'projects', 'workflows', 'claude', 'vsweb', 'github', 'bot', 'brains', 'plane', 'docker']) STATIC[`/${m}.js`] = `${m}.js`;
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const SEC = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
};

class HttpError extends Error { code: number; constructor(code: number, m: string) { super(m); this.code = code; } }
const bad = (m: string) => new HttpError(400, m);

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { ...SEC, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(code === 413 ? { Connection: 'close' } : {}) });
  res.end(JSON.stringify(body));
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
  const { runs, engine, db, cfg } = hub;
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
      if (r.waiting_for === 'question') out.push({ type: 'question', runId: r.id, stepId: r.step_id, pipelineRunId: r.pipeline_run_id, question: runs.questionOf(r) });
      else out.push({ type: 'approval', runId: r.id, stepId: r.step_id, pipelineRunId: r.pipeline_run_id, approvals: runs.pendingApprovals(r.id) });
    }
    for (const g of db.all(`SELECT * FROM gates WHERE state='pending' ORDER BY created_at`)) out.push({ type: 'gate', gateId: g.id, stepId: g.step_id, pipelineRunId: g.pipeline_run_id });
    for (const p of db.all(`SELECT id, pipeline, stuck_reason FROM pipeline_runs WHERE state='stuck'`)) out.push({ type: 'stuck', pipelineRunId: p.id, pipeline: p.pipeline, reason: p.stuck_reason });
    const since = Date.now() - 86_400_000;
    for (const r of db.all<RunRow>(`SELECT * FROM runs WHERE state IN ('lost','failed') AND resolved_by IS NULL AND created_at>? ORDER BY created_at DESC LIMIT 20`, since)) {
      const pr = r.pipeline_run_id ? db.get<{ state: string }>('SELECT state FROM pipeline_runs WHERE id=?', r.pipeline_run_id) : undefined;
      if (!r.pipeline_run_id || pr?.state === 'stuck') out.push({ type: 'run_problem', runId: r.id, state: r.state, note: r.note, stepId: r.step_id });
    }
    for (const p of hub.proposals.list()) if (['ready', 'invalid', 'failed'].includes(p.state)) out.push({ type: 'proposal', proposalId: p.id, project: p.project, state: p.state, goal: p.goal, errors: p.errors.slice(0, 3) });
    return out;
  };

  const detail = (r: RunRow) => ({ ...summary(r), question: runs.questionOf(r), denials: runs.denials(r), approvals: runs.pendingApprovals(r.id) });
  const need = (id: string) => { const r = runs.get(id); if (!r) throw new HttpError(404, 'run inconnu'); return r; };

  async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
    const m = req.method ?? 'GET'; const path = url.pathname;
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
      return send(res, 200, { nodes: runs.nodeRows(), runs: runs.list(60).map(summary), pipelineRuns: engine.list(), inbox: inbox(), pipelines: listPipelines(cfg.brains), config: { transport: cfg.transport } });
    }
    if (m === 'GET' && a === 'inbox') return send(res, 200, inbox());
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
        const id = runs.launch({ nodeId, task: { kind: 'agent', repo, branch: branch || `adhoc/${Date.now().toString(36)}`, role, prompt: String(prompt ?? ''), allowedTools: Array.isArray(tools) ? tools.map(String) : [] } });
        return send(res, 201, { id });
      }
      if (b) {
        const r = need(b);
        if (m === 'GET' && !c) return send(res, 200, detail(r));
        if (m === 'GET' && c === 'feed') return send(res, 200, runs.feed(b, Number(url.searchParams.get('after') ?? 0)));
        if (m === 'GET' && c === 'chain') return send(res, 200, runs.chain(b).map(id => chainEntry(runs.get(id)!)));
        if (m === 'GET' && c === 'artifacts' && d) { if (!/^[a-z0-9][a-z0-9._-]*$/.test(d)) throw bad('nom invalide'); const t = await runs.artifact(b, d); if (t === null) throw new HttpError(404, 'artefact absent'); return send(res, 200, { name: d, text: t }); }
        if (c === 'browser' && m === 'POST') return send(res, 200, await hub.browsers.open(b));          // visionneuse en direct (port local relayé)
        if (c === 'browser' && m === 'DELETE') { await hub.browsers.stopBrowser(b); return send(res, 200, { ok: true }); }
        if (m === 'POST') {
          if (c === 'cancel') { await runs.cancel(b); return send(res, 200, { ok: true }); }
          if (c === 'answer') return send(res, 200, { id: runs.answer(b, body.text ?? body.option) });
          if (c === 'approve') return send(res, 200, { id: runs.approve(b, Array.isArray(body.rules) ? body.rules.map(String) : undefined) });
          if (c === 'skip') { runs.skipApprovals(b); return send(res, 200, { ok: true }); }
          if (c === 'interrupt') return send(res, 200, { id: await runs.interruptAndSend(b, body.message) });
          if (c === 'message') return send(res, 200, engine.messageIfStuck(b, String(body.text ?? '')) ?? await runs.message(b, String(body.text ?? '')));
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
      if (m === 'POST' && b === 'validate' && !c) { const v = typeof body.yaml === 'string' ? parsePipelineText(body.yaml, hub.ctx()) : validatePipeline(body.pipeline, hub.ctx()); return send(res, 200, { errors: v.errors, warnings: v.warnings }); }
      const saveDraft = (project: string, file: string, create: boolean) => {
        const draft = body.pipeline as PipelineDraft; const v = validatePipeline(draft, hub.ctx());
        if (!v.pipeline) return send(res, 422, { errors: v.errors, warnings: v.warnings });
        const other = nameTaken(cfg.brains, project, v.pipeline.name, file);
        if (other) return send(res, 422, { errors: [`name: le workflow ${other} du projet s'appelle déjà « ${v.pipeline.name} » (les lancements sont rangés par nom)`], warnings: v.warnings });
        const id = `${project}/${file}`; let exists = true; try { readPipeline(cfg.brains, id); } catch { exists = false; }
        if (create && exists) throw new HttpError(409, `${file} existe déjà dans le projet ${project}`);
        if (!create && !exists) throw new HttpError(404, 'workflow introuvable');
        writePipeline(cfg.brains, id, pipelineToYaml(draft, typeof body.description === 'string' ? body.description : ''));
        return send(res, create ? 201 : 200, { ok: true, id, warnings: v.warnings });
      };
      if (m === 'POST' && !b) {
        const project = String(body.project ?? ''); let file = String(body.file ?? '').trim().toLowerCase();
        if (file && !/\.ya?ml$/.test(file)) file += '.yml';
        if (!/^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*\.ya?ml$/.test(`${project}/${file}`)) throw bad('projet ou nom de fichier invalide (minuscules, chiffres, - et _)');
        return saveDraft(project, file, true);
      }
      if (b && c) {
        const id = `${b}/${c}`;
        if (m === 'GET' && !d) { const yaml = readPipeline(cfg.brains, id); const v = parsePipelineText(yaml, hub.ctx()); let raw: unknown = null; try { raw = parseYaml(yaml); } catch { /* YAML cassé: l'éditeur passe en mode texte */ } return send(res, 200, { id, yaml, description: headerOf(yaml), pipeline: v.pipeline ?? null, raw, errors: v.errors, warnings: v.warnings }); }
        if (m === 'PUT' && !d && body.pipeline) return saveDraft(b, c, false);
        if (m === 'DELETE' && !d) {
          let name = ''; try { name = String((parseYaml(readPipeline(cfg.brains, id)) as { name?: string })?.name ?? ''); } catch { throw new HttpError(404, 'workflow introuvable'); }
          const live = engine.list().filter(r => r.pipeline === name && ['running', 'waiting'].includes(r.state));
          if (live.length) throw new HttpError(409, `${live.length} lancement(s) de ce workflow en cours : annule-les d'abord`);
          deletePipelineFile(cfg.brains, b, c); return send(res, 200, { ok: true });
        }
        if (m === 'PUT' && !d) {
          const yaml = String(body.yaml ?? ''); const v = parsePipelineText(yaml, hub.ctx());
          if (!v.pipeline) return send(res, 422, { errors: v.errors, warnings: v.warnings });
          writePipeline(cfg.brains, id, yaml); return send(res, 200, { ok: true, warnings: v.warnings });
        }
        if (m === 'PATCH' && (d === 'edge' || d === 'layout')) {
          const old = readPipeline(cfg.brains, id);
          const patch = d === 'edge'
            ? { edge: { id: String(body.id ?? ''), set: { label: body.label, when: body.when, max: body.max === '' || body.max === undefined ? undefined : Number(body.max) } as Record<string, unknown> } }
            : { positions: body.positions as Record<string, { x: number; y: number }>, field: body.field === 'ui_live' ? 'ui_live' as const : 'ui' as const };
          let next: string; try { next = patchYaml(old, patch); } catch (e) { throw bad((e as Error).message); }
          const v = parsePipelineText(next, hub.ctx());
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
          hub.logs.add({ source: 'hub', node: null, level: r.error ? 'warn' : 'info', kind: 'brains', text: r.error ? `Brains publiés en partie: ${r.error}` : `Brains publiés (${r.commit ?? 'rien à publier'})` });
          return send(res, 200, r);
        }
        if (m === 'POST' && b === 'revert') { await revertBrains(cfg.brains, String(body.path ?? '')); indexBrains(db, cfg.brains); return send(res, 200, { ok: true }); }
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    if (a === 'vsweb' && b) {
      if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'machine inconnue');
      try {
        if (m === 'GET' && !c) return send(res, 200, await hub.vscode.status(b));
        if (m === 'POST' && c === 'install') { hub.vscode.install(b); return send(res, 202, await hub.vscode.status(b)); }
        if (m === 'POST' && c === 'start') return send(res, 200, await hub.vscode.start(b));
        if (m === 'POST' && c === 'stop') { await hub.vscode.stop(b); return send(res, 200, { ok: true }); }
        // à qui parle le chat Claude de VS Code: une session d'agent de cette machine, sinon l'agent de la machine (rôle)
        if (m === 'PUT' && c === 'focus') {
          const runId = typeof body.run === 'string' ? body.run : '';
          const mode = body.mode === 'chat' ? 'chat' as const : 'workflow' as const;
          const wf = typeof body.wf === 'string' && /^[\w.-]+\/[\w.-]+\.ya?ml$/.test(body.wf) ? body.wf : '';
          let f: { run: string; role: string; step?: string; pipeline?: string; task?: string; mode: 'workflow' | 'chat'; wf: string } = { run: '', role: typeof body.role === 'string' && body.role ? body.role : 'build', mode, wf };
          if (runId) {
            const r = hub.runs.get(runId); if (!r || r.node_id !== b) throw bad('session inconnue sur cette machine');
            const snap = r.pipeline_run_id ? hub.engine.snapshot(r.pipeline_run_id) : null;
            f = { run: r.id, role: r.role ?? 'build', step: r.step_id ?? '', pipeline: snap?.pipeline ?? '', task: String(snap?.task ?? r.task ?? '').slice(0, 300), mode, wf };
          }
          return send(res, 200, await hub.vscode.focus(b, f));
        }
        // étapes à sauter quand le chat Claude lance ce workflow (choisies en haut de l'onglet VS Code)
        if (m === 'PUT' && c === 'skip') { hub.vscode.setSkip(String(body.pipeline ?? ''), Array.isArray(body.skip) ? body.skip.map(String) : []); return send(res, 200, { skip: hub.vscode.skipOf(String(body.pipeline)) }); }
      } catch (e) { if (e instanceof HttpError) throw e; throw bad((e as Error).message); }
    }
    // ---- compte GitHub des machines (jeton gardé sur la machine, jamais par le hub) ----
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
    // ---- VM Docker partagée: conteneurs des agents, nettoyeur, accès des machines de dev ----
    if (a === 'docker') {
      try {
        if (m === 'GET' && !b) return send(res, 200, { hosts: hub.docker.hosts().map(n => ({ id: n.id, last: hub.docker.last[n.id] ?? null })), active: hub.docker.activeOwners() });
        if (b && !hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'machine inconnue');
        if (m === 'GET' && b && c === 'stacks') return send(res, 200, await hub.docker.stacks(b));
        if (m === 'POST' && b && c === 'reap') return send(res, 200, await hub.docker.reap(b));
        if (m === 'POST' && b && c === 'stop') return send(res, 200, await hub.docker.stopOwner(b, String(body.owner ?? '')));
        if (m === 'GET' && b && c === 'log') return send(res, 200, await hub.docker.reaperLog(b));
        if (m === 'GET' && b && c === 'client') return send(res, 200, await hub.docker.clientStatus(b));
        if (m === 'POST' && b && c === 'grant') return send(res, 200, await hub.docker.grant(b));
        if (m === 'POST' && b && c === 'revoke') return send(res, 200, await hub.docker.revoke(b));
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
          const o = { confirmFingerprint: body.confirmFingerprint, installClaude: body.installClaude === true, installPackages: body.installPackages === true, brainsRepo: body.brainsRepo, owners: Array.isArray(body.owners) ? body.owners.map(String) : undefined, repos: Array.isArray(body.repos) ? body.repos.map(String) : undefined };
          try { hub.setup.check(b, o); } catch (e) { throw new HttpError(/déjà en cours/.test((e as Error).message) ? 409 : 400, (e as Error).message); }
          const p = hub.setup.run(b, o);
          if (body.wait === true) return send(res, 200, await p);
          p.catch(() => {}); return send(res, 202, hub.setup.snapshot(b));      // la progression arrive par le flux d'événements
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
      if (m === 'POST' && !b) return send(res, 201, hub.proposals.create({ project: String(body.project ?? ''), repo: String(body.repo ?? body.project ?? ''), goal: String(body.goal ?? ''), mode: body.mode === 'template' ? 'template' : 'claude', nodeId: body.nodeId, research: body.research !== false }));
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
      const synced: Record<string, string> = {};
      if (p.pushed) await Promise.all(hub.nodes().map(async n => { try { await runs.sync(n.id); synced[n.id] = 'ok'; } catch (e) { synced[n.id] = (e as Error).message.slice(0, 160); } }));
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
        let yaml: string; try { yaml = readPipeline(cfg.brains, id); } catch (e) { throw bad((e as Error).message); }
        try {
          const external = Array.isArray(body.plane) && body.plane.length ? await hub.plane.pick(body.plane) : undefined;
          const prId = await engine.start(yaml, String(body.task ?? ''), { repo: body.repo, skip: body.skip, external });
          if (external) hub.plane.onLaunch(prId);
          return send(res, 201, { id: prId });
        } catch (e) { throw bad((e as Error).message); }
      }
      if (b) {
        if (m === 'GET' && !c) { const s = engine.snapshot(b); if (!s) throw new HttpError(404, 'pipeline inconnu'); return send(res, 200, s); }
        if (m === 'GET' && c === 'edges' && d) { const e = engine.edgePrompt(b, d); return send(res, 200, e ?? null); }
        if (m === 'POST' && c === 'cancel') { await engine.cancel(b); return send(res, 200, { ok: true }); }
        if (m === 'PUT' && c === 'skip') { try { return send(res, 200, { skip: engine.setSkip(b, body.skip) }); } catch (e) { throw bad((e as Error).message); } }
        if (m === 'POST' && c === 'retry-step') { try { return send(res, 200, { id: engine.retryStep(b, String(body.step ?? ''), String(body.note ?? '')) }); } catch (e) { throw bad((e as Error).message); } }
      }
    }
    if (m === 'GET' && a === 'gates' && b) {
      const g = db.get<any>('SELECT id, pipeline_run_id, step_id, state, decision, comment, created_at, decided_at FROM gates WHERE id=?', b);
      if (!g) throw new HttpError(404, 'porte inconnue');
      const pr = db.get<{ pipeline: string; task: string; branch: string }>('SELECT pipeline, task, branch FROM pipeline_runs WHERE id=?', g.pipeline_run_id);
      return send(res, 200, { id: g.id, pipelineRunId: g.pipeline_run_id, stepId: g.step_id, state: g.state, decision: g.decision, comment: g.comment, createdAt: g.created_at,
        pipeline: pr?.pipeline, task: pr?.task, branch: pr?.branch, preview: hub.previews.info(b), guide: await hub.previews.guide(b).catch(() => null) });
    }
    if (m === 'POST' && a === 'gates' && b && c === 'preview') { try { return send(res, 200, { runId: await engine.restartPreview(b) }); } catch (e) { throw bad((e as Error).message); } }
    if (m === 'POST' && a === 'gates' && b) { await engine.decideGate(b, String(body.decision ?? ''), String(body.comment ?? '')); return send(res, 200, { ok: true }); }
    // ---- nœuds ----
    if (a === 'nodes') {
      if (m === 'GET' && !b) return send(res, 200, runs.nodeRows());
      if (m === 'GET' && b && c === 'audit') {
        const n = hub.nodes().find(x => x.id === b); if (!n) throw new HttpError(404, 'nœud inconnu');
        const r = await hub.transport.exec(n, 'logs 200');
        return send(res, 200, { lines: r.stdout.split('\n').filter(Boolean), code: r.code });
      }
      if (m === 'POST' && b && c) {
        if (!hub.nodes().some(n => n.id === b)) throw new HttpError(404, 'nœud inconnu');
        if (c === 'health') return send(res, 200, await runs.health(b, !!body.deep));
        if (c === 'sync') return send(res, 200, await runs.sync(b));
        if (c === 'pause') { runs.setPaused(b, !!body.paused); return send(res, 200, { ok: true }); }
        if (c === 'clone') { if (!body.name || !body.slug) throw bad('name et slug requis'); return send(res, 200, await runs.clone(b, String(body.name), String(body.slug))); }
      }
    }
    throw new HttpError(404, 'route inconnue');
  }

  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      api(req, res, url).catch(e => {
        const code = e instanceof HttpError ? e.code : 400;
        if (!res.headersSent) send(res, code, { error: String(e?.message ?? e) }); else res.end();
      });
      return;
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204, SEC); res.end(); return; }
    const f = STATIC[url.pathname];
    if (!f || req.method !== 'GET') { res.writeHead(404, SEC); res.end('introuvable'); return; }
    const p = join(WEB, f);
    if (!existsSync(p)) { res.writeHead(404, SEC); res.end('introuvable'); return; }
    res.writeHead(200, { ...SEC, 'Content-Type': MIME[extname(f)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(readFileSync(p));
  });
}
