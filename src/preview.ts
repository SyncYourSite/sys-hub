import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Relays } from './relay.ts';
import type { Db } from './db.ts';
import type { RunManager } from './runs.ts';
import type { NodeConf, RunRow } from './types.ts';
import type { ProjectConf } from './projectconf.ts';

// Relecture humaine « en conditions réelles »: à chaque porte humaine, le moteur démarre l'application de la branche (run
// « preview », script de la liste blanche): par défaut dans un conteneur du serveur « Test et hébergement » du projet (VM
// Docker), lancé par la machine du projet qui a le code et l'accès à cette VM; avec un bloc `preview`, sur une machine. Ce service:
//   1. attend qu'elle réponde (.hub/preview.json écrit par le script; conteneur: elle doit répondre par docker-http),
//   2. l'expose sur CETTE machine seulement (http://127.0.0.1:<port>), chaque requête passant par une commande restreinte,
//      `docker-http <conteneur> <port>` sur la VM ou `preview-http <run>` sur la machine: aucun port ouvert sur le réseau,
//      aucun forwarding SSH,
//   3. ouvre le navigateur (si hub.yml: review.open_browser: true),
//   4. lit le guide de test laissé par l'agent (.hub/review.json): affiché comme du texte, jamais exécuté.

export interface ReviewGuide {
  summary?: string; open?: string; checklist: string[]; accounts: { login: string; password?: string; role?: string }[];
  data?: string; notes?: string; from?: string;
  /** L'application que le testeur a lancée sur la VM Docker, avec ses dépendances (API, base…), et laissée en marche:
   *  son adresse publiée (http://<VM>:<port>, sans chemin). La relecture la réutilise plutôt que de tout reconstruire. */
  app?: string;
}
/** L'agent observateur de la relecture (src/observer.ts), branché sur le relais de l'aperçu. */
export interface RelayObserver {
  /** Requêtes propres à l'observateur (chemins /__syshub/…): traitées ici, jamais envoyées à l'application. true = traitée. */
  handle(gateId: string, req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Chaque réponse de l'application, avant de la rendre au navigateur: renvoie le corps à envoyer (HTML: script de
   *  l'observateur ajouté) et note la requête (échecs, temps). headers: en-têtes de la réponse, modifiables.
   *  dest: ce que le navigateur charge (Sec-Fetch-Dest: document pour une page ouverte, empty pour fetch/XHR). */
  response(gateId: string, req: { method: string; path: string; ms: number; dest?: string }, status: number, headers: Record<string, string | string[]>, body: Buffer): Buffer;
}
export interface PreviewInfo {
  gateId: string; runId: string; state: 'starting' | 'ready' | 'failed' | 'stopped' | 'none'; url?: string; open?: string; how?: string; note?: string;
  /** Où tourne l'application: conteneur (container) de la VM Docker host, ou processus sur la machine node (sans Docker). */
  where?: 'docker' | 'node'; host?: string; node?: string; container?: string;
  /** Démarrage: l'étape en cours (construction de l'image, copie du code…). why: pourquoi pas de conteneur (repli sur la machine). */
  step?: string; why?: string;
  /** state « none » (aucune application lancée): pourquoi, et le projet (lien vers ses réglages). */
  reason?: 'disabled' | 'no-repo' | 'no-host' | 'no-node' | 'no-access' | 'no-script' | 'not-started'; project?: string;
  /** published: lien direct sur l'adresse de la VM Docker (réglage de la VM), sans le hub ni jeton. publishError: la VM
   *  devait la publier mais n'a pas pu (le lien passe alors par le hub). */
  published?: boolean; publishError?: string;
  /** Les conteneurs du test, réutilisés tels quels (aucun run « preview »): from, l'étape qui les a lancés. */
  reused?: { from?: string };
}
/** Où lancer l'application d'une relecture, d'après les réglages du projet: la VM Docker « Test et hébergement » (de préférence
 *  celle de la 1re application hébergée), la machine qui a le code et qui lance le conteneur (1er serveur de TEST, sinon de DEV),
 *  le nom de l'application (1re application de cette VM, sinon « app »). Sinon ce qui manque.
 *  vmOf: la VM Docker d'une machine (elle n'en joint qu'une). Donné: la 1re machine dont la VM est une de celles du projet.
 *  without: machine sans accès à Docker. Donné, et aucune machine du projet n'y a accès: la 1re d'entre elles, qui lance
 *  l'application sans conteneur (ou dit pourquoi elle ne peut pas). */
export function reviewTarget(conf: ProjectConf, nodes: NodeConf[], vmOf?: (node: string) => string | undefined, without?: (node: string) => boolean): { host: string; node: string; app: string } | 'no-host' | 'no-node' | 'no-access' {
  const byId = (id: string) => nodes.find(n => n.id === id);
  const vms = conf.hosts.filter(h => h.mode === 'test-host' && byId(h.node)?.caps.includes('docker')).map(h => h.node);
  const best = conf.apps.map(a => a.server).find(s => vms.includes(s)) ?? vms[0];
  if (!best) return 'no-host';
  const code = (id: string) => { const n = byId(id); return !!n && !n.caps.every(c => c === 'docker'); };
  const machines = [...conf.test.servers.filter(code), ...conf.dev.servers.filter(code)];
  if (!machines.length) return 'no-node';
  const reach = (id: string) => vmOf ? vmOf(id) : best;
  const node = machines.find(id => vms.includes(reach(id) ?? ''));
  if (!node) { const bare = without && machines.find(without); return bare ? { host: best, node: bare, app: 'app' } : 'no-access'; }
  const host = reach(node)!;
  const app = conf.apps.find(a => a.server === host && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(a.name))?.name ?? 'app';
  return { host, node, app };
}
/** Ce que la relecture prévoit pour son application (moteur: PipelineEngine.previewPlan). */
export type PlanOf = (gateId: string) => ({ mode: 'explicit' | 'auto' | 'none'; project: string; reason?: PreviewInfo['reason']; target?: { host: string; node: string } }) | null;
type DockerHttp = (host: string, container: string, port: number, request: string) => Promise<{ code: number; stdout: string; stderr: string }>;
/** VM réglée « publier les applications des relectures sur son adresse »: publishAddr la donne (sinon null), dockerPublish
 *  publie l'application d'un conteneur et rend le port de la VM. */
type DockerPublish = (host: string, container: string, port: number) => Promise<{ port: number }>;
interface DockTarget { host: string; container: string; port: number }
const CTR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));
/** Run de l'aperçu pas encore parti: la machine qui doit le lancer est hors ligne ou en pause. */
/** Fin du run de l'aperçu: « Échec » seulement s'il a échoué; arrêté à la demande (relance, décision): « Arrêtée ». */
const endState = (open: boolean, r?: RunRow | null): 'failed' | 'stopped' => open && (!r || r.state === 'failed' || r.state === 'lost') ? 'failed' : 'stopped';
const WAIT = 'En attente de la machine';
const waiting = (r: RunRow) => `${WAIT} ${r.node_id ?? 'de test'}…`;
/** Raisons d'échec connues, dites simplement. */
const plainNote = (n: string | null | undefined) => !n ? n : /branche absente/.test(n) ? 'la branche n\'est pas encore sur le dépôt : aucune étape du workflow ne l\'a poussée' : n;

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
    accounts, data: str(g.data ?? g.demo_data, 2000), notes: str(g.notes, 3000), from, app: appOrigin(g.app ?? g.app_url),
  };
}
/** L'adresse d'une application lancée par un agent: http(s)://hôte:port seulement (son chemin, ses identifiants et sa
 *  requête sont ignorés); sinon rien. */
export function appOrigin(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 300) return undefined;
  let u: URL; try { u = new URL(v.trim()); } catch { return undefined; }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || !u.hostname) return undefined;
  return u.origin;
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

/** port: celui du relais; key: son secret quand les relais sont publiés (lien « Ouvrir l'application » → cookie). */
type Live = { info: PreviewInfo; server?: Server; polling?: boolean; opened?: boolean; port?: number; key?: string };
/** Paramètre du lien qui porte le secret de l'aperçu; retiré (redirection) dès que le cookie est posé. */
const KEY_PARAM = '__syshub_key';
const keyCookie = (port: number) => `syshub_pv_${port}`;
/** Cookies du hub et de ses relais: le navigateur les envoie à tous les ports d'une même adresse, donc aussi à l'application
 *  de la branche. Jamais transmis: secrets des aperçus, cookie d'Obsidian, jeton de VS Code. */
const HUB_COOKIE = /^(syshub[_-][A-Za-z0-9_-]*|vscode-tkn)=/;
const sameKey = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** Le chemin d'ouverture, avec le secret de l'aperçu ajouté à sa requête. */
function withKey(open: string, key: string): string {
  const i = open.indexOf('#'); const path = i < 0 ? open : open.slice(0, i); const hash = i < 0 ? '' : open.slice(i);
  return `${path}${path.includes('?') ? '&' : '?'}${KEY_PARAM}=${key}${hash}`;
}

/** Les journaux qu'écrit le script de l'application: construction Docker, ou installation puis application (machine). */
const LOG_FILES = ['preview-docker.log', 'preview-install.log', 'preview.log'];

export class PreviewService extends EventEmitter {
  private live = new Map<string, Live>();
  private guides = new Map<string, ReviewGuide | null>();
  /** Le run qui a écrit le guide de chaque relecture. */
  private guideRuns = new Map<string, string>();
  /** Par workflow: la dernière application laissée en marche par un agent (guide « app »), notée dès la fin de son run. */
  private apps = new Map<string, { runId: string; app: string; from?: string }>();
  /** Journaux de construction des applications arrêtées, lus juste avant le nettoyage de leur espace de travail (qui les
   *  efface): « run/fichier » → texte. Les derniers seulement, en mémoire. */
  private ended = new Map<string, string>();
  /** Application d'un run « preview » qui tourne dans un conteneur de la VM Docker: les requêtes y vont par docker-http. */
  private dock = new Map<string, DockTarget>();
  private o: { db: Db; runs: RunManager; openBrowser: boolean; log: (m: string) => void; observer?: RelayObserver; dockerHttp?: DockerHttp; plan?: PlanOf; relays?: Relays;
    dockerPublish?: DockerPublish; publishAddr?: (host: string) => string | null; publishWaitMs?: number;
    /** Les VM Docker et leur adresse: une application réutilisée doit tourner sur l'une d'elles. */
    vmAddrs?: () => { id: string; addr: string }[]; reuseWaitMs?: number; stackWaitMs?: number };
  private relays: Relays;
  constructor(o: PreviewService['o']) {
    super(); this.o = o; this.relays = o.relays ?? new Relays({ range: null, host: '127.0.0.1' });
    o.runs.on('run:state', (r: RunRow) => { if (r?.purpose === 'preview') void this.onRun(r); else if (r?.state === 'done' && r.pipeline_run_id) void this.noteApp(r).catch(() => {}); });
  }
  /** Un agent du workflow a fini: l'application qu'il a laissée en marche (son guide « app »), notée pour la relecture. */
  private async noteApp(r: RunRow) {
    let task: any = {}; try { task = JSON.parse(r.task); } catch { return; }
    if (task.kind !== 'agent' || (r.purpose && r.purpose !== 'chat')) return;
    const t = await this.o.runs.artifact(r.id, 'review.json').catch(() => null); if (t === null) return;
    let app: string | undefined; try { app = sanitizeGuide(JSON.parse(t))?.app; } catch { return; }
    if (!app) return;
    // une étape qui change le code, dans le même espace que le test, y retrouve le guide du testeur: l'application reste
    // celle du test (d'avant ce changement), jamais attribuée à cette étape
    const prev = this.apps.get(r.pipeline_run_id!);
    if (prev && prev.app === app && r.step_id && prev.from !== r.step_id && changers(this.o.db, r.pipeline_run_id!)?.includes(r.step_id)) return;
    this.apps.set(r.pipeline_run_id!, { runId: r.id, app, from: r.step_id ?? undefined });
  }

  private gateOf(runId: string) { return this.o.db.get<{ id: string; state: string; pipeline_run_id: string; step_id: string }>('SELECT id, state, pipeline_run_id, step_id FROM gates WHERE preview_run=?', runId); }
  private openPath(gateId: string) {
    const g = this.o.db.get<{ pipeline_run_id: string; step_id: string }>('SELECT pipeline_run_id, step_id FROM gates WHERE id=?', gateId);
    const spec = g ? this.o.db.get<{ spec: string }>('SELECT spec FROM pipeline_runs WHERE id=?', g.pipeline_run_id) : undefined;
    let open: string | undefined;
    try { open = (JSON.parse(spec?.spec ?? '{}').steps ?? []).find((s: any) => s.id === g?.step_id)?.preview?.open; } catch { /* spec illisible */ }
    return this.guides.get(gateId)?.open ?? (open && PATH_RE.test(open) ? open : '/');
  }

  /** Où l'application d'un run « preview » doit tourner: conteneur de la VM du projet (tâche avec app), sinon la machine. */
  private placeOf(r: RunRow): Pick<PreviewInfo, 'where' | 'host' | 'node'> {
    let t: { app?: string; docker_host?: string } = {}; try { t = JSON.parse(r.task); } catch { /* tâche illisible */ }
    return { where: t.app && t.docker_host ? 'docker' : 'node', ...(t.docker_host ? { host: t.docker_host } : {}), ...(r.node_id ? { node: r.node_id } : {}) };
  }

  private async onRun(r: RunRow) {
    const g = this.gateOf(r.id);
    if (!g && ACTIVE.includes(r.state) && this.prepared(r)) return;   // préparée: sa relecture n'est pas encore ouverte
    // plus personne ne la relit: relancée depuis (la relecture suit une autre application), relecture décidée ou workflow
    // annulé pendant son démarrage (l'arrêt ne l'a pas atteinte). En marche, elle est arrêtée: son état « running » arrive
    // toujours après son lien à la relecture (lancement et lien sans attente entre les deux)
    if ((!g || g.state !== 'pending') && ACTIVE.includes(r.state)) { if (r.state === 'running') void this.o.runs.cancel(r.id).catch(() => {}); return; }
    if (!g) {                                                    // relancée depuis, et finie: son relais et son espace de travail sont rangés
      for (const c of this.live.values()) if (c.info.runId === r.id) { c.server?.close(); c.server = undefined; }
      this.dock.delete(r.id); void this.keepLogs(r.id).then(() => this.o.runs.cleanup(r.id)).catch(() => {});
      return;
    }
    let cur = this.live.get(g.id);
    if (!cur || cur.info.runId !== r.id) {                       // nouvelle application pour cette relecture (relance): on repart de zéro
      cur?.server?.close(); if (cur) this.dock.delete(cur.info.runId);
      cur = { info: { gateId: g.id, runId: r.id, state: 'starting', ...this.placeOf(r) }, opened: cur?.opened }; this.live.set(g.id, cur); this.emit('change', g.id);
    } else if (r.node_id && cur.info.node !== r.node_id) { cur.info = { ...cur.info, node: r.node_id }; this.emit('change', g.id); }
    if (ACTIVE.includes(r.state)) {
      const w = r.state === 'pending' ? waiting(r) : undefined;     // partie sur la machine: le message d'attente s'efface
      if (w ? cur.info.step !== w : cur.info.step?.startsWith(WAIT)) { cur.info = { ...cur.info, step: w }; this.emit('change', g.id); }
      if (r.state === 'running' && !cur.polling && cur.info.state === 'starting') void this.waitReady(g.id, r.id).catch(() => {});
    } else {
      cur.server?.close(); cur.server = undefined; this.dock.delete(r.id);
      cur.info = { ...cur.info, state: endState(g.state === 'pending', r), url: undefined, step: undefined, note: plainNote(r.note ?? r.result_text) ?? (r.state === 'done' ? undefined : 'voir le journal de la machine (Activité)') };
      this.emit('change', g.id);
      void this.keepLogs(r.id).then(() => this.o.runs.cleanup(r.id)).catch(() => {});
    }
  }

  /** Ce que preview.json dit du démarrage (étape en cours, conteneur ou machine): affiché tel quel, borné. wait: l'étape à
   *  montrer quand le script n'en donne plus (conteneur lancé, le hub attend que l'application réponde). */
  private progress(gateId: string, cur: { info: PreviewInfo }, j: any, wait?: string) {
    const step = typeof j.step === 'string' ? j.step.slice(0, 200) : wait;
    const where = j.where === 'docker' || j.where === 'node' ? j.where : cur.info.where;
    const why = typeof j.why === 'string' ? j.why.slice(0, 300) : cur.info.why;
    if (step === cur.info.step && where === cur.info.where && why === cur.info.why) return;
    cur.info = { ...cur.info, step, where, why }; this.emit('change', gateId);
  }
  /** Les cibles annoncées par le script (conteneurs de CE run seulement: hub-<propriétaire>-…), dans l'ordre. */
  private targets(runId: string, j: any): { container: string; port: number }[] {
    let owner = runId; try { owner = JSON.parse(this.o.runs.get(runId)?.task ?? '{}').owner ?? runId; } catch { /* tâche illisible */ }
    const list: unknown[] = Array.isArray(j?.docker?.targets) ? j.docker.targets.slice(0, 8) : [];
    return list.map((x: any) => ({ container: String(x?.container ?? ''), port: Number(x?.port) }))
      .filter(x => CTR_RE.test(x.container) && x.container.startsWith(`hub-${owner}-`) && Number.isInteger(x.port) && x.port >= 1 && x.port <= 65535);
  }
  /** L'application du conteneur répond-elle en HTTP (n'importe quel statut)? Sinon: le code de la commande et sa raison. */
  private async answers(t: DockTarget): Promise<true | { code: number; why: string }> {
    try {
      const r = await this.o.dockerHttp!(t.host, t.container, t.port, JSON.stringify({ method: 'GET', path: '/', headers: [], body: '' }));
      return r.code === 0 && parseRelay(r.stdout) ? true : { code: r.code, why: (r.stderr.trim().split('\n').pop() || 'réponse illisible').slice(0, 200) };
    } catch (e) { return { code: -1, why: (e as Error).message.slice(0, 200) }; }
  }

  private async waitReady(gateId: string, runId: string) {
    const cur = this.live.get(gateId)!; if (cur.info.runId !== runId) return; cur.polling = true;
    void this.guide(gateId).catch(() => null);                     // le guide est lu pendant que l'application démarre
    const t0 = Date.now(); let up = 0; let wait: string | undefined;
    const failed = (note: string) => { cur.info = { ...cur.info, state: 'failed', step: undefined, note }; this.emit('change', gateId); };
    try {
      for (;;) {
        // relancée (ou service arrêté) d'abord: après l'arrêt du hub, la base n'est plus lue
        if (this.live.get(gateId) !== cur || cur.info.runId !== runId) return;
        const run = this.o.runs.get(runId); if (!run || !ACTIVE.includes(run.state)) return;
        const t = await this.o.runs.artifact(runId, 'preview.json').catch(() => null);
        let j: any = null; try { j = t ? JSON.parse(t) : null; } catch { /* écriture en cours */ }
        if (j) this.progress(gateId, cur, j, j.ready ? wait : undefined);
        // application complète (recette de relecture du projet): publiée par le script sur l'adresse de la VM
        if (j?.ready && j.where === 'docker' && j.url !== undefined) { await this.serveStack(gateId, runId, j, cur); return; }
        if (j?.ready && j.where === 'docker') {
          // conteneur lancé: le lien n'est annoncé que quand l'application répond (par docker-http, depuis la VM)
          const host = cur.info.host; const list = this.targets(runId, j);
          if (!host || !this.o.dockerHttp) { failed('application lancée dans un conteneur, mais le hub ne sait pas sur quelle VM Docker'); return; }
          if (!list.length) { failed('aucune adresse valable pour joindre l\'application dans son conteneur'); return; }
          up ||= Date.now();
          let last: { code: number; why: string } | undefined;
          for (const x of list) { const a = await this.answers({ host, ...x }); if (a === true) { await this.serveDocker(gateId, runId, String(j.how ?? ''), { host, ...x }, cur); return; } last = a; }
          // la VM refuse la commande (scripts d'avant la relecture sur Docker) ou n'a pas curl: attendre n'y changerait rien
          if (last?.code === 64) { failed(`la VM Docker ${host} refuse de relayer l'application (${last.why}) : ses scripts sont trop anciens. Relance l'étape « Scripts du moteur sur la machine » de son installation, puis « Relancer l'application »`); return; }
          if (last && /curl absent/.test(last.why)) { failed(`curl manque sur la VM Docker ${host} (le hub en a besoin pour joindre l'application) : installe-le (sudo apt-get install -y curl), puis « Relancer l'application »`); return; }
          // pas encore prête (« injoignable »): le message par défaut; une autre raison (VM injoignable…) est montrée
          wait = last && !/injoignable/.test(last.why) ? `La VM Docker ne joint pas encore l'application : ${last.why}` : undefined;
          this.progress(gateId, cur, j, wait);
          if (Date.now() - up > 10 * 60_000) { failed(`le conteneur tourne mais l'application ne répond pas (${list.map(x => `${x.container} port ${x.port}`).join(', ')}) après 10 minutes${last ? ` : ${last.why}` : ''}`); return; }
          await sleep(3000); continue;
        }
        if (j?.ready) { await this.serve(gateId, runId, String(j.how ?? ''), null, cur); return; }
        // construction d'une image ou d'une pile compose: bien plus long qu'un site sur la machine
        if (Date.now() - t0 > (cur.info.where === 'docker' ? 30 : 4) * 60_000) { failed(`l'application ne répond pas après ${cur.info.where === 'docker' ? 30 : 4} minutes`); return; }
        await sleep(1000);
      }
    } finally { cur.polling = false; }
  }

  /** Application complète lancée par la recette de relecture du projet (Brains: projects/<projet>/review.compose.yaml): ses
   *  services sont publiés sur l'adresse de la VM, le front construit avec l'adresse publique de l'API. Lien direct, annoncé
   *  quand l'application répond vue du hub; seulement à l'adresse de la VM de cette relecture. */
  private async serveStack(gateId: string, runId: string, j: any, cur: Live) {
    const mine = () => this.live.get(gateId) === cur && cur.info.runId === runId;
    const failed = (note: string) => { if (mine()) { cur.info = { ...cur.info, state: 'failed', step: undefined, note }; this.emit('change', gateId); } };
    const how = String(j.how ?? '').slice(0, 200); const url = appOrigin(j.url); const host = cur.info.host;
    const bare = (a: string) => a.replace(/^\[|\]$/g, '');
    const vm = (this.o.vmAddrs?.() ?? []).find(v => v.id === host);
    const h = url ? bare(new URL(url).hostname) : '';
    if (!url || !vm || h !== bare(vm.addr)) { failed(`adresse de l'application refusée (${String(j.url).slice(0, 80)}) : elle doit être sur l'adresse de la VM Docker de la relecture${vm ? ` (${vm.addr})` : ''}`); return; }
    const t0 = Date.now(); let why = '';
    for (;;) {
      if (!mine()) return;
      const run = this.o.runs.get(runId); if (!run || !ACTIVE.includes(run.state)) return;
      const up = await fetch(url + '/', { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(3000) })
        .then(r => { void r.body?.cancel().catch(() => {}); return true; }, (e: Error) => { why = String((e.cause as Error | undefined)?.message ?? e.message).slice(0, 160); return false; });
      if (up) break;
      if (Date.now() - t0 > (this.o.stackWaitMs ?? 10 * 60_000)) { failed(`l'application complète est lancée mais ${url} ne répond pas depuis le hub après 10 minutes (pare-feu de la VM ?)${why ? ` : ${why}` : ''}`); return; }
      this.progress(gateId, cur, j, `Application lancée : le hub attend qu'elle réponde sur ${url}…`);
      await sleep(1500);
    }
    await this.guide(gateId).catch(() => null);
    if (!mine()) return;
    cur.info = { ...cur.info, state: 'ready', url, how, open: this.openPath(gateId), step: undefined, published: true, publishError: undefined, where: 'docker', host };
    this.o.log(`aperçu prêt pour la relecture (${how}), publié sur la VM : ${url}`);
    this.emit('change', gateId);
    if (this.o.openBrowser && !cur.opened) { cur.opened = true; openInBrowser(url + cur.info.open); }
  }

  /** Application qui répond dans son conteneur: publiée sur l'adresse de la VM si elle est réglée pour (lien direct), sinon
   *  (ou si la VM n'y arrive pas) relayée par le hub. */
  private async serveDocker(gateId: string, runId: string, how: string, dock: DockTarget, cur: Live) {
    const mine = () => this.live.get(gateId) === cur && cur.info.runId === runId;
    const addr = this.o.publishAddr?.(dock.host) ?? null;
    if (!addr || !this.o.dockerPublish) { await this.serve(gateId, runId, how, dock, cur); return; }
    let why: string;
    try {
      const p = await this.o.dockerPublish(dock.host, dock.container, dock.port);
      if (!mine()) return;
      const url = `http://${addr}:${p.port}`;
      // le relais de la VM démarre: le lien n'est annoncé que quand il répond (vu du hub; sinon pare-feu de la VM, sans doute)
      const t0 = Date.now(); let up = false;
      while (!up && Date.now() - t0 < (this.o.publishWaitMs ?? 15_000) && mine()) {
        up = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
        if (!up) await sleep(400);
      }
      if (!mine()) return;
      if (!up) throw new Error(`le port ${p.port} de ${addr} ne répond pas depuis le hub (pare-feu de la VM ?)`);
      this.dock.set(runId, dock); await this.guide(gateId).catch(() => null);
      if (!mine()) return;
      cur.info = { ...cur.info, state: 'ready', url, how, open: this.openPath(gateId), step: undefined, published: true, publishError: undefined,
        where: 'docker', host: dock.host, container: dock.container };
      this.o.log(`aperçu prêt pour la relecture (${how}, conteneur ${dock.container} sur ${dock.host}), publié sur la VM : ${url}`);
      this.emit('change', gateId);
      if (this.o.openBrowser && !cur.opened) { cur.opened = true; openInBrowser(url + cur.info.open); }
      return;
    } catch (e) { why = (e as Error).message.slice(0, 300); }
    if (!mine()) return;
    this.o.log(`aperçu: publication sur la VM ${dock.host} impossible (${why}), lien par le hub à la place`);
    await this.serve(gateId, runId, how, dock, cur, why);
  }

  /** cur: l'application que waitReady attendait. Relancée entre-temps (réponse tardive de l'ancienne): rien n'est servi, le
   *  lien de la relecture reste celui de la nouvelle quand elle répondra. publishError: la VM devait la publier, en vain. */
  private async serve(gateId: string, runId: string, how: string, dock: DockTarget | null, cur: Live, publishError?: string) {
    const mine = () => this.live.get(gateId) === cur && cur.info.runId === runId;
    if (!mine()) return;
    // publié (hub en conteneur): joignable par d'autres que toi, donc un secret dans le lien du hub, puis un cookie. Choisi
    // avant l'ouverture du port: aucune requête n'arrive sans lui.
    const lock = { key: this.relays.exposed ? randomBytes(18).toString('hex') : undefined, port: 0 };
    const server = createServer((req, res) => { void this.relay(gateId, runId, req, res, lock); });
    let port: number;
    try { port = await this.relays.listen(server); lock.port = port; }
    catch (e) {
      if (mine()) { cur.info = { ...cur.info, state: 'failed', step: undefined, note: (e as Error).message }; this.emit('change', gateId); }
      return;
    }
    if (!mine()) { server.close(); return; }
    if (dock) this.dock.set(runId, dock); else this.dock.delete(runId);
    const url = this.relays.url(port);
    cur.server = server; cur.port = port; cur.key = lock.key;
    await this.guide(gateId).catch(() => null);
    if (!mine()) return;                                             // relancée pendant la lecture du guide: son relais est déjà fermé
    cur.info = { ...cur.info, state: 'ready', url, how, open: this.openPath(gateId), step: undefined, published: undefined, publishError,
      ...(dock ? { where: 'docker' as const, host: dock.host, container: dock.container } : { where: 'node' as const, container: undefined }) };
    this.o.log(`aperçu prêt pour la relecture (${how}${dock ? `, conteneur ${dock.container} sur ${dock.host}` : cur.info.node ? `, sur ${cur.info.node}` : ''}): ${this.relays.exposed ? `port ${port}` : url}`);
    this.emit('change', gateId);
    if (this.o.openBrowser && !cur.opened && !cur.key) { cur.opened = true; openInBrowser(url + cur.info.open); }
  }

  /** Une requête du navigateur, envoyée à l'application de la branche: réponse lue, ou la raison de l'échec. Conteneur de la
   *  VM Docker: par docker-http (adresse du conteneur sur son réseau); sinon par preview-http (127.0.0.1 de la machine). */
  private async fetchApp(runId: string, request: string): Promise<{ p: ReturnType<typeof parseRelay>; err: string }> {
    const d = this.dock.get(runId);
    const r = d && this.o.dockerHttp ? await this.o.dockerHttp(d.host, d.container, d.port, request) : await this.o.runs.previewHttp(runId, request);
    const p = r.code === 0 ? parseRelay(r.stdout) : null;
    return { p, err: p ? '' : (r.stderr || 'réponse illisible').trim().slice(0, 300) };
  }

  /** Relais publié: le lien du hub porte le secret (→ cookie, puis la même adresse sans lui); sans l'un ni l'autre, refusé.
   *  false: la réponse est déjà envoyée. */
  private admit(cur: { key?: string; port: number }, req: IncomingMessage, res: ServerResponse): boolean {
    if (!cur.key) return true;
    if (!cur.port) { this.deny(res); return false; }
    const name = keyCookie(cur.port);
    const c = String(req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`))?.slice(name.length + 1);
    let u: URL; try { u = new URL(req.url ?? '/', 'http://x'); } catch { res.writeHead(400).end(); return false; }
    const k = u.searchParams.get(KEY_PARAM);
    if (k !== null) {
      if (!sameKey(k, cur.key)) { this.deny(res); return false; }
      u.searchParams.delete(KEY_PARAM);
      res.writeHead(302, { location: `${u.pathname}${u.search}`, 'set-cookie': `${name}=${cur.key}; Path=/; HttpOnly; SameSite=Lax`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end();
      return false;
    }
    if (c && sameKey(c, cur.key)) return true;
    this.deny(res); return false;
  }
  private deny(res: ServerResponse) {
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      .end('<!doctype html><meta charset="utf-8"><title>Accès refusé</title><p style="font:15px system-ui;margin:2em">Ouvre l\'application depuis le hub : bouton « Ouvrir l\'application » de la relecture.</p>');
  }

  private async relay(gateId: string, runId: string, req: IncomingMessage, res: ServerResponse, lock: { key?: string; port: number }) {
    try {
      if (!this.admit(lock, req, res)) return;
      if (this.o.observer && await this.o.observer.handle(gateId, req, res)) return;
      const t0 = Date.now();
      const chunks: Buffer[] = []; let size = 0;
      for await (const c of req) { size += (c as Buffer).length; if (size > 8_000_000) { res.writeHead(413); res.end('requête trop grosse'); return; } chunks.push(c as Buffer); }
      const headers = FWD_REQ.filter(k => typeof req.headers[k] === 'string').map(k => [k, req.headers[k] as string])
        .map(([k, v]) => (k === 'cookie' ? [k, v!.split(';').map(s => s.trim()).filter(s => s && !HUB_COOKIE.test(s)).join('; ')] : [k, v]))
        .filter(([, v]) => v !== '');
      const body = Buffer.concat(chunks);
      const { p, err } = await this.fetchApp(runId, JSON.stringify({ method: req.method ?? 'GET', path: req.url ?? '/', headers, body: body.length ? body.toString('base64') : '' }));
      if (!p) {
        this.o.observer?.response(gateId, { method: req.method ?? 'GET', path: req.url ?? '/', ms: Date.now() - t0 }, 502, {}, Buffer.alloc(0));
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end(`Aperçu indisponible: ${err}`); return;
      }
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of p.headers) {
        if (DROP_RES.has(k)) continue;
        const val = k === 'location' ? v.replace(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i, '') || '/' : v;
        if (k === 'set-cookie') ((out[k] ||= []) as string[]).push(val); else out[k] = val;
      }
      const sent = this.o.observer ? this.o.observer.response(gateId, { method: req.method ?? 'GET', path: req.url ?? '/', ms: Date.now() - t0, dest: String(req.headers['sec-fetch-dest'] ?? '') }, p.status, out, p.body) : p.body;
      out['content-length'] = String(req.method === 'HEAD' ? 0 : sent.length);
      res.writeHead(p.status, out); res.end(req.method === 'HEAD' ? undefined : sent);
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
      this.guideRuns.set(gateId, r.id);
      break;
    }
    this.guides.set(gateId, found);
    return found;
  }

  /** La relecture s'ouvre: l'application que le testeur a laissée en marche (guide « app »), avec ses dépendances, sert
   *  telle quelle, sans rien reconstruire. Seulement si elle tourne sur une VM Docker du hub, si aucune étape n'a changé le
   *  code depuis ce test (équipe, étape avec push), et si elle répond depuis le hub. true: servie; false: le hub lance
   *  l'application de la branche comme avant. Pendant la recherche, la relecture dit qu'elle la cherche. */
  reuse(gateId: string, prepared?: string | null): Promise<boolean> | null {
    let g: { pipeline_run_id: string; state: string; preview_run: string | null } | undefined;
    try { g = this.gateRow(gateId); } catch { return null; }                                    // base fermée: le hub s'arrête
    const cand = g && this.apps.get(g.pipeline_run_id);
    if (!g || !cand || g.state !== 'pending' || g.preview_run || this.live.has(gateId)) return null;
    const cur: Live = { info: { gateId, runId: '', state: 'starting', step: 'Vérifie l\'application laissée en marche par le test…', reused: {} } };
    this.live.set(gateId, cur); this.emit('change', gateId);
    return this.adopt(gateId, g.pipeline_run_id, cand, cur, prepared);
  }
  private gateRow(gateId: string) { return this.o.db.get<{ pipeline_run_id: string; state: string; preview_run: string | null }>('SELECT pipeline_run_id, state, preview_run FROM gates WHERE id=?', gateId); }
  private async adopt(gateId: string, prId: string, cand: { runId: string; app: string; from?: string }, cur: Live, prepared?: string | null): Promise<boolean> {
    const mine = () => { const g = this.gateRow(gateId); return this.live.get(gateId) === cur && !!g && !g.preview_run && g.state === 'pending'; };
    const give = (why: string) => {
      try { this.o.log(`relecture ${gateId} : application du test pas réutilisée (${why}), ${prepared ? 'celle préparée par le hub sert' : 'la branche est lancée'}`); } catch { /* hub arrêté */ }
      if (this.live.get(gateId) === cur) { this.live.delete(gateId); this.emit('change', gateId); }
      return false;
    };
    try {
      const host = new URL(cand.app).hostname.replace(/^\[|\]$/g, '');
      const vm = (this.o.vmAddrs?.() ?? []).find(v => v.addr.replace(/^\[|\]$/g, '') === host);
      if (!vm) return give(`${cand.app} n'est pas l'adresse d'une VM Docker du hub`);
      const run = this.o.runs.get(cand.runId); if (!run) return give('test introuvable');
      const changed = this.changedSince(prId, run);
      if (changed) return give(`le code a changé depuis le test (étape ${changed})`);
      // le testeur a donné l'adresse de l'application que le hub a préparée: c'est elle, la relecture la prend telle quelle
      if (prepared) {
        const j = await this.o.runs.artifact(prepared, 'preview.json').then(t => (t ? JSON.parse(t) : null), () => null).catch(() => null);
        if (j && appOrigin(j.url) === appOrigin(cand.app)) return give('c\'est l\'application préparée par le hub pendant le test');
      }
      const up = await fetch(cand.app + '/', { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(this.o.reuseWaitMs ?? 5000) })
        .then(r => { void r.body?.cancel().catch(() => {}); return true; }, () => false);
      if (!up) return give(`${cand.app} ne répond pas`);
      if (!mine()) return false;
      await this.guide(gateId).catch(() => null);
      if (!mine()) return false;
      cur.info = { ...cur.info, state: 'ready', url: cand.app, open: this.openPath(gateId), step: undefined, where: 'docker', host: vm.id, published: true,
        how: 'conteneurs du test réutilisés, avec leurs dépendances (rien n\'a été reconstruit)', reused: { from: cand.from } };
      this.o.log(`relecture ${gateId} : application du test réutilisée (${cand.app}, étape ${cand.from ?? '?'})`);
      this.emit('change', gateId);
      if (this.o.openBrowser && !cur.opened) { cur.opened = true; openInBrowser(cand.app + cur.info.open); }
      return true;
    } catch (e) { return give((e as Error).message.slice(0, 200)); }
  }
  /** Une étape qui change la branche a-t-elle démarré après ce test? Son id, sinon null. */
  private changedSince(prId: string, test: RunRow): string | null { return changedAfter(this.o.db, prId, test.created_at); }
  /** Application préparée pendant l'étape d'avant une relecture (pas encore de relecture): personne ne la suit encore, elle
   *  n'est pas arrêtée pour autant. */
  private prepared(r: RunRow): boolean {
    return !!r.pipeline_run_id && this.o.db.get<{ app_run: string | null }>('SELECT app_run FROM pipeline_runs WHERE id=?', r.pipeline_run_id)?.app_run === r.id;
  }
  /** Une relecture vient de reprendre l'application préparée: le hub la suit dès maintenant (prête ou encore en construction). */
  track(runId: string) { const r = this.o.runs.get(runId); if (r) void this.onRun(r); }

  /** reqHost: l'en-tête Host de la page du hub: le lien prend la même adresse quand les relais sont publiés. */
  info(gateId: string, reqHost?: string): PreviewInfo | null {
    const g = this.o.db.get<{ preview_run: string | null; state: string }>('SELECT preview_run, state FROM gates WHERE id=?', gateId);
    const cur = this.live.get(gateId);
    // conteneurs du test: rien à arrêter ici (ils partent avec le workflow); la relecture décidée, plus de lien
    if (cur?.info.reused && g && !g.preview_run) return g.state === 'pending' ? cur.info : { ...cur.info, state: 'stopped', url: undefined };
    if (cur && (!g || cur.info.runId === g.preview_run)) {                                                 // relancée: l'ancienne ne compte plus
      if (cur.info.state !== 'ready' || !cur.port || !cur.key) return cur.info;
      return { ...cur.info, url: this.relays.url(cur.port, reqHost), open: withKey(cur.info.open || '/', cur.key) };
    }
    if (!g) return null;
    if (!g.preview_run) {
      // aucune application lancée: dire pourquoi (pas de serveur de test, preview: false…), pour que la relecture l'affiche
      const plan = this.o.plan?.(gateId); if (!plan) return null;
      const reason = plan.mode === 'none' ? plan.reason : 'not-started';
      return { gateId, runId: '', state: 'none', reason, project: plan.project || undefined, ...(plan.target ? { where: 'docker' as const, host: plan.target.host, node: plan.target.node } : {}) };
    }
    const r = this.o.runs.get(g.preview_run);
    return { gateId, runId: g.preview_run, state: r && ACTIVE.includes(r.state) ? 'starting' : endState(g.state === 'pending', r), note: plainNote(r?.note) ?? undefined,
      ...(r ? this.placeOf(r) : {}), ...(r?.state === 'pending' ? { step: waiting(r) } : {}) };
  }

  /** Les journaux de construction d'une application qui s'arrête, gardés avant que son espace de travail soit nettoyé: la
   *  raison d'un échec reste lisible dans la relecture et la console. */
  private async keepLogs(runId: string) {
    for (const f of LOG_FILES) {
      const t = await this.o.runs.artifact(runId, f).catch(() => null);
      if (t === null) continue;
      this.ended.set(`${runId}/${f}`, t);
      while (this.ended.size > 40) this.ended.delete(this.ended.keys().next().value!);
    }
  }
  /** Le journal gardé d'une application arrêtée (null: aucun). */
  endedLog(runId: string, file: string): string | null { return this.ended.get(`${runId}/${file}`) ?? null; }

  /** Après un redémarrage du hub: les aperçus encore en marche retrouvent leur relais. */
  recover() {
    // toutes celles qui tournent encore: celles d'une relecture décidée ou relancée (arrêt qui n'a pas abouti) sont arrêtées
    for (const r of this.o.db.all<RunRow>(`SELECT * FROM runs WHERE purpose='preview' AND state IN ('pending','starting','running')`)) void this.onRun(r);
    for (const g of this.o.db.all<{ id: string; pipeline_run_id: string }>(`SELECT id, pipeline_run_id FROM gates WHERE state='pending' AND preview_run IS NULL`)) {
      void (async () => {
        const guide = await this.guide(g.id).catch(() => null); const runId = this.guideRuns.get(g.id);
        if (guide?.app && runId && !this.apps.has(g.pipeline_run_id)) this.apps.set(g.pipeline_run_id, { runId, app: guide.app, from: guide.from });
        await this.reuse(g.id);
      })().catch(() => {});
    }
  }
  stop() { for (const c of this.live.values()) c.server?.close(); this.live.clear(); }
}

/** Étapes qui changent la branche POUSSÉE, d'où l'application d'une relecture est construite (copie à part): équipe de
 *  devs, étape avec push, script comme la fusion, agent qui peut pousser lui-même (git push). Un commit local d'un agent
 *  sans push n'y entre pas plus que dans l'application du test. */
export function codeChangers(steps: { id: string; type?: string; push?: boolean; script?: string; tools?: string[] }[]): string[] {
  const pushes = (t: string) => /^Bash(\((\*|git \*|git push.*)\))?$/.test(t.trim());
  return steps.filter(s => s.type === 'team' || s.push || (s.type === 'script' && !['scan', 'preview'].includes(s.script ?? ''))
    || (s.type !== 'gate' && (s.tools ?? []).some(pushes))).map(s => s.id);
}
function changers(db: Db, prId: string): string[] | null {
  try { return codeChangers(JSON.parse(db.get<{ spec: string }>('SELECT spec FROM pipeline_runs WHERE id=?', prId)?.spec ?? '{}').steps ?? []); } catch { return null; }
}
/** Une étape qui change la branche a-t-elle démarré après « since » dans ce workflow (ou la branche a-t-elle pris du code de
 *  sa base)? Son id, sinon null. */
export function changedAfter(db: Db, prId: string, since: number): string | null {
  const ids = changers(db, prId); if (!ids) return 'workflow illisible'; if (!ids.length) return null;
  const r = db.get<{ step_id: string }>(`SELECT step_id FROM runs WHERE pipeline_run_id=? AND created_at>? AND ((purpose='sync' AND state='done' AND result_text NOT LIKE '%déjà à jour%')
    OR (purpose IS NOT 'preview' AND purpose IS NOT 'sync' AND step_id IN (${ids.map(() => '?').join(',')}))) ORDER BY created_at LIMIT 1`, prId, since, ...ids);
  return r?.step_id ?? null;
}
