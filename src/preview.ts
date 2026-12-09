import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { Db } from './db.ts';
import type { RunManager } from './runs.ts';
import type { RunRow } from './types.ts';

// Relecture humaine « en conditions réelles »: quand une porte a un `preview`, le moteur démarre l'application de la branche sur
// une machine (run « preview », script de la liste blanche). Ce service:
//   1. attend qu'elle réponde (.hub/preview.json écrit par le script),
//   2. l'expose sur CETTE machine seulement (http://127.0.0.1:<port>), chaque requête passant par la commande restreinte
//      `preview-http <run>`: aucun port ouvert sur le réseau, aucun forwarding SSH,
//   3. ouvre le navigateur (si hub.yml: review.open_browser: true),
//   4. lit le guide de test laissé par l'agent (.hub/review.json): affiché comme du texte, jamais exécuté.

export interface ReviewGuide {
  summary?: string; open?: string; checklist: string[]; accounts: { login: string; password?: string; role?: string }[];
  data?: string; notes?: string; from?: string;
}
export interface PreviewInfo { gateId: string; runId: string; state: 'starting' | 'ready' | 'failed' | 'stopped'; url?: string; open?: string; how?: string; note?: string }

const ACTIVE = ['pending', 'starting', 'running'];
const FWD_REQ = ['accept', 'accept-language', 'content-type', 'cookie', 'authorization', 'x-requested-with', 'if-none-match', 'if-modified-since', 'cache-control', 'origin', 'referer'];
const DROP_RES = new Set(['transfer-encoding', 'connection', 'keep-alive', 'content-length', 'content-encoding', 'proxy-connection', 'upgrade', 'strict-transport-security']);
const PATH_RE = /^\/(?!\/)[^\s]*$/;
const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : undefined);

/** Nettoie le guide écrit par l'agent: champs connus, tailles bornées, chemin d'ouverture relatif seulement. */
export function sanitizeGuide(raw: unknown, from?: string): ReviewGuide | null {
  if (!raw || typeof raw !== 'object') return null;
  const g = raw as any;
  const list = (v: unknown) => (Array.isArray(v) ? v.slice(0, 40).map(x => str(typeof x === 'string' ? x : x?.text ?? x?.label, 300)).filter((x): x is string => !!x) : []);
  const accounts = Array.isArray(g.accounts) ? g.accounts.slice(0, 10).map((a: any) => ({ login: str(a?.login ?? a?.email ?? a?.user, 200) ?? '', password: str(a?.password, 200), role: str(a?.role, 100) })).filter((a: any) => a.login) : [];
  const open = str(g.open ?? g.url ?? g.path, 500);
  return {
    summary: str(g.summary, 3000), open: open && PATH_RE.test(open) ? open : undefined, checklist: list(g.checklist ?? g.steps ?? g.tests),
    accounts, data: str(g.data ?? g.demo_data, 2000), notes: str(g.notes, 3000), from,
  };
}

/** Réponse de `preview-http`: en-têtes de curl (-D), séparateur, corps en base64. */
export function parseRelay(stdout: string): { status: number; headers: [string, string][]; body: Buffer } | null {
  const i = stdout.indexOf('\n--SYSHUB-BODY--\n'); if (i < 0) return null;
  const blocks = stdout.slice(0, i).split(/\r?\n\r?\n/).map(b => b.trim()).filter(b => /^HTTP\/\S+ \d{3}/.test(b));
  const last = blocks[blocks.length - 1]; if (!last) return null;
  const [line, ...rest] = last.split(/\r?\n/);
  const status = Number(/^HTTP\/\S+ (\d{3})/.exec(line!)![1]);
  const headers: [string, string][] = [];
  for (const l of rest) { const k = l.indexOf(':'); if (k > 0) headers.push([l.slice(0, k).trim().toLowerCase(), l.slice(k + 1).trim()]); }
  return { status, headers, body: Buffer.from(stdout.slice(i + 17).replace(/\s+/g, ''), 'base64') };
}

function openInBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? null : 'xdg-open';
  if (!cmd) return;
  try { const c = spawn(cmd, [url], { stdio: 'ignore', detached: true }); c.on('error', () => {}); c.unref(); } catch { /* pas de navigateur */ }
}

export class PreviewService extends EventEmitter {
  private live = new Map<string, { info: PreviewInfo; server?: Server; polling?: boolean; opened?: boolean }>();
  private guides = new Map<string, ReviewGuide | null>();
  private o: { db: Db; runs: RunManager; openBrowser: boolean; log: (m: string) => void };
  constructor(o: { db: Db; runs: RunManager; openBrowser: boolean; log: (m: string) => void }) {
    super(); this.o = o;
    o.runs.on('run:state', (r: RunRow) => { if (r?.purpose === 'preview') void this.onRun(r); });
  }

  private gateOf(runId: string) { return this.o.db.get<{ id: string; state: string; pipeline_run_id: string; step_id: string }>('SELECT id, state, pipeline_run_id, step_id FROM gates WHERE preview_run=?', runId); }
  private openPath(gateId: string) {
    const g = this.o.db.get<{ pipeline_run_id: string; step_id: string }>('SELECT pipeline_run_id, step_id FROM gates WHERE id=?', gateId);
    const spec = g ? this.o.db.get<{ spec: string }>('SELECT spec FROM pipeline_runs WHERE id=?', g.pipeline_run_id) : undefined;
    let open: string | undefined;
    try { open = (JSON.parse(spec?.spec ?? '{}').steps ?? []).find((s: any) => s.id === g?.step_id)?.preview?.open; } catch { /* spec illisible */ }
    return this.guides.get(gateId)?.open ?? (open && PATH_RE.test(open) ? open : '/');
  }

  private async onRun(r: RunRow) {
    const g = this.gateOf(r.id); if (!g) return;
    let cur = this.live.get(g.id);
    if (!cur || cur.info.runId !== r.id) {                       // nouvelle application pour cette relecture (relance): on repart de zéro
      cur?.server?.close();
      cur = { info: { gateId: g.id, runId: r.id, state: 'starting' }, opened: cur?.opened }; this.live.set(g.id, cur); this.emit('change', g.id);
    }
    if (ACTIVE.includes(r.state)) {
      if (r.state === 'running' && !cur.polling && cur.info.state === 'starting') void this.waitReady(g.id, r.id);
    } else {
      cur.server?.close(); cur.server = undefined;
      cur.info = { ...cur.info, state: g.state === 'pending' && r.state !== 'cancelled' ? 'failed' : 'stopped', url: undefined, note: r.note ?? r.result_text ?? (r.state === 'done' ? undefined : 'voir le journal de la machine (Activité)') };
      this.emit('change', g.id);
      void this.o.runs.cleanup(r.id).catch(() => {});
    }
  }

  private async waitReady(gateId: string, runId: string) {
    const cur = this.live.get(gateId)!; if (cur.info.runId !== runId) return; cur.polling = true;
    void this.guide(gateId).catch(() => null);                     // le guide est lu pendant que l'application démarre
    try {
      for (let i = 0; i < 240; i++) {
        const run = this.o.runs.get(runId); if (!run || !ACTIVE.includes(run.state)) return;
        const t = await this.o.runs.artifact(runId, 'preview.json').catch(() => null);
        let j: any = null; try { j = t ? JSON.parse(t) : null; } catch { /* écriture en cours */ }
        if (j?.ready) { await this.serve(gateId, runId, String(j.how ?? '')); return; }
        await new Promise(res => setTimeout(res, 1000));
      }
      cur.info = { ...cur.info, state: 'failed', note: 'l\'application ne répond pas après 4 minutes' }; this.emit('change', gateId);
    } finally { cur.polling = false; }
  }

  private async serve(gateId: string, runId: string, how: string) {
    const cur = this.live.get(gateId)!;
    const server = createServer((req, res) => { void this.relay(runId, req, res); });
    await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', () => res()); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cur.server = server; await this.guide(gateId).catch(() => null);
    cur.info = { ...cur.info, state: 'ready', url, how, open: this.openPath(gateId) };
    this.o.log(`aperçu prêt pour la relecture (${how}): ${url}`);
    this.emit('change', gateId);
    if (this.o.openBrowser && !cur.opened) { cur.opened = true; openInBrowser(url + cur.info.open); }
  }

  private async relay(runId: string, req: IncomingMessage, res: ServerResponse) {
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const c of req) { size += (c as Buffer).length; if (size > 8_000_000) { res.writeHead(413); res.end('requête trop grosse'); return; } chunks.push(c as Buffer); }
      const headers = FWD_REQ.filter(k => typeof req.headers[k] === 'string').map(k => [k, req.headers[k] as string]);
      const body = Buffer.concat(chunks);
      const r = await this.o.runs.previewHttp(runId, JSON.stringify({ method: req.method ?? 'GET', path: req.url ?? '/', headers, body: body.length ? body.toString('base64') : '' }));
      const p = r.code === 0 ? parseRelay(r.stdout) : null;
      if (!p) { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end(`Aperçu indisponible: ${(r.stderr || 'réponse illisible').trim().slice(0, 300)}`); return; }
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of p.headers) {
        if (DROP_RES.has(k)) continue;
        const val = k === 'location' ? v.replace(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i, '') || '/' : v;
        if (k === 'set-cookie') ((out[k] ||= []) as string[]).push(val); else out[k] = val;
      }
      out['content-length'] = String(req.method === 'HEAD' ? 0 : p.body.length);
      res.writeHead(p.status, out); res.end(req.method === 'HEAD' ? undefined : p.body);
    } catch (e) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`Aperçu indisponible: ${(e as Error).message}`);
    }
  }

  /** Le guide de test laissé par l'agent du workflow (le plus récent qui en a écrit un). */
  async guide(gateId: string): Promise<ReviewGuide | null> {
    if (this.guides.has(gateId)) return this.guides.get(gateId)!;
    const g = this.o.db.get<{ pipeline_run_id: string }>('SELECT pipeline_run_id FROM gates WHERE id=?', gateId); if (!g) return null;
    const cands = this.o.db.all<RunRow>(`SELECT * FROM runs WHERE pipeline_run_id=? AND (purpose IS NULL OR purpose='chat') AND state='done' ORDER BY created_at DESC LIMIT 8`, g.pipeline_run_id);
    let found: ReviewGuide | null = null;
    for (const r of cands) {
      let task: any = {}; try { task = JSON.parse(r.task); } catch { /* ignoré */ }
      if (task.kind !== 'agent') continue;
      const t = await this.o.runs.artifact(r.id, 'review.json').catch(() => null);
      if (t === null) continue;
      try { found = sanitizeGuide(JSON.parse(t), r.step_id ?? undefined); } catch { found = { summary: 'Le guide de l\'agent (.hub/review.json) est illisible.', checklist: [], accounts: [] }; }
      break;
    }
    this.guides.set(gateId, found);
    return found;
  }

  info(gateId: string): PreviewInfo | null {
    const cur = this.live.get(gateId); if (cur) return cur.info;
    const g = this.o.db.get<{ preview_run: string | null; state: string }>('SELECT preview_run, state FROM gates WHERE id=?', gateId);
    if (!g?.preview_run) return null;
    const r = this.o.runs.get(g.preview_run);
    return { gateId, runId: g.preview_run, state: r && ACTIVE.includes(r.state) ? 'starting' : g.state === 'pending' ? 'failed' : 'stopped', note: r?.note ?? undefined };
  }

  /** Après un redémarrage du hub: les aperçus encore en marche retrouvent leur relais. */
  recover() {
    for (const g of this.o.db.all<{ id: string; preview_run: string }>(`SELECT id, preview_run FROM gates WHERE state='pending' AND preview_run IS NOT NULL`)) {
      const r = this.o.runs.get(g.preview_run); if (r) void this.onRun(r);
    }
  }
  stop() { for (const c of this.live.values()) c.server?.close(); this.live.clear(); }
}
