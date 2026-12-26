// VM Docker partagée: une machine (capacité « docker ») où les agents des machines de dev lancent leurs conteneurs.
//  - chaque minute, le hub lui envoie la liste des propriétaires actifs (workflows en cours, sessions hors workflow);
//    son nettoyeur (node/docker-host.sh) arrête et supprime les conteneurs dont plus aucun agent ne se sert;
//  - l'interface montre les conteneurs par workflow, avec « arrêter » et le journal du nettoyeur;
//  - « donner l'accès » à une machine de dev: elle crée sa clé, la VM l'accepte réduite à « docker system dial-stdio »,
//    puis la machine reçoit l'empreinte de la VM confirmée dans le hub (vérification stricte, pas de confiance aveugle);
//  - plusieurs VM Docker: chaque machine d'agents lance ses conteneurs sur UNE seule (nodes.docker_vm, choisie avec
//    l'accès), par exemple les tests sur la machine de test et les applications en ligne sur l'hébergement.
import { readFileSync, existsSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { Db } from './db.ts';
import type { NodeConf } from './types.ts';
import type { Transport } from './transport.ts';

interface Opts { db: Db; transport: Transport; nodes: () => NodeConf[]; data: string; log: (m: string, level?: 'info' | 'warn') => void; onChange?: () => void; intervalMs?: number;
  /** installe le client docker + compose sur une machine de dev (clé d'admin, par l'assistant d'installation) */
  installClient?: (id: string) => Promise<unknown>;
  /** direct: un conteneur a changé (event) ou nouvelle série de mesures (stats), pour l'interface */
  refresh?: (id: string) => Promise<unknown>;
  onLive?: (host: string, data: { event?: LiveEvent; stats?: LiveStat[] }) => void;
  /** le flux en direct s'arrête quand plus personne ne regarde depuis ce délai (défaut 60 s) */
  watchIdleMs?: number }
export interface LiveEvent { action: string; name: string; owner: string | null; project: string | null; exit: string | null; time: number }
export interface LiveStat { name: string; cpu: string; mem: string; memp: string; net: string; pids: string }
interface Watch { proc: ChildProcess | null; seen: number; retry: NodeJS.Timeout | null; frame: LiveStat[]; sentAt: number }
export interface Container { id: string; name: string; image: string; state: string; created: number; project: string | null; service: string | null; owner: string | null; keep: boolean; ports: string[]
  /** donnés par « docker-ps » (conteneurs d'une machine) */
  preview?: boolean; restart?: string; health?: string | null; exit?: number | null; started?: number }
const OWNER = /^[pr]_[a-z0-9]{6,40}$/;
const CTR = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const lastLine = (s: string) => s.trim().split('\n').filter(Boolean).pop() ?? '';

export class DockerHosts {
  private o: Opts; private timer: NodeJS.Timeout | null = null; private first: NodeJS.Timeout | null = null; private busy = false;
  last: Record<string, { at: number; ok: boolean; error?: string; removed: { owner: string; reason: string; containers: string[] }[]; fresh?: boolean; containers?: number }> = {};
  /** ce que le flux en direct a vu en dernier, par VM: derniers changements et dernière série de mesures */
  live: Record<string, { events: LiveEvent[]; stats: LiveStat[]; at: number }> = {};
  private watches = new Map<string, Watch>(); private sweeper: NodeJS.Timeout | null = null; private stopped = false;
  constructor(o: Opts) { this.o = o; }

  hosts() { return this.o.nodes().filter(n => n.caps.includes('docker')); }
  private node(id: string) { const n = this.o.nodes().find(x => x.id === id); if (!n) throw new Error('machine inconnue'); return n; }
  private host(id: string) { const n = this.node(id); if (!n.caps.includes('docker')) throw new Error(`${id} n'est pas une VM Docker (capacité « docker »)`); return n; }
  private async exec(n: NodeConf, cmd: string, stdin?: string) {
    const r = await this.o.transport.exec(n, cmd, stdin);
    if (r.code !== 0) throw new Error(lastLine(r.stderr) || `${cmd}: code ${r.code}`);
    return r.stdout;
  }
  private json(out: string) { try { return JSON.parse(lastLine(out)); } catch { throw new Error('réponse illisible de la machine'); } }

  /** La VM Docker où les agents d'une machine lancent leurs conteneurs. Rien de noté (scripts trop anciens pour le dire): la
   *  1re VM. undefined: la machine n'a pas d'accès (noté « »), ou sa VM n'est plus dans le hub. */
  vmOf(devId: string): NodeConf | undefined {
    const id = this.noted(devId); const hs = this.hosts();
    return id === null ? hs[0] : hs.find(h => h.id === id);
  }
  /** La machine a dit qu'elle n'a accès à aucune VM Docker. */
  without(devId: string): boolean { return this.noted(devId) === ''; }
  /** Après chaque contrôle de santé: ce que la machine dit de son accès fait foi (health.sh: docker_addr). */
  onHealth(devId: string, h: Record<string, unknown> | null): void {
    const addr = h?.docker_addr; if (typeof addr !== 'string' || !this.hosts().length) return;
    if (!addr) return this.note(devId, '');
    const same = this.hosts().filter(x => x.host === addr); const cur = this.noted(devId); const vm = same.find(x => x.id === cur) ?? same[0];
    if (vm) this.note(devId, vm.id);
  }
  private noted(devId: string) { return this.o.db.get<{ docker_vm: string | null }>('SELECT docker_vm FROM nodes WHERE id=?', devId)?.docker_vm ?? null; }
  /** Accès changé: un contrôle de santé parti avant dirait l'ancien, celui-ci le remplace. */
  private recheck(id: string) { void this.o.refresh?.(id).catch(() => { /* le prochain contrôle le dira */ }); }
  private note(devId: string, vm: string | null) {
    if (this.noted(devId) !== vm) this.o.db.run('INSERT INTO nodes(id,docker_vm) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET docker_vm=excluded.docker_vm', devId, vm);
  }

  /** Qui se sert encore de ses conteneurs: les workflows pas finis (en cours, en attente de toi) et les sessions actives hors
   *  workflow. L'application d'une relecture: tant que sa relecture l'attend seulement (décidée ou relancée: son arrêt a pu
   *  ne pas aboutir, machine injoignable; ses conteneurs partent quand même). */
  activeOwners(): string[] {
    const out = new Set<string>();
    for (const p of this.o.db.all<{ id: string }>(`SELECT id FROM pipeline_runs WHERE state IN ('running','waiting')`)) out.add(p.id);
    for (const r of this.o.db.all<{ id: string; pipeline_run_id: string | null; task: string }>(`SELECT id, pipeline_run_id, task FROM runs WHERE state IN ('pending','starting','running','waiting_human')
        AND (purpose IS NOT 'preview' OR id IN (SELECT preview_run FROM gates WHERE state='pending' AND preview_run IS NOT NULL)
          OR id IN (SELECT app_run FROM pipeline_runs WHERE state IN ('running','waiting') AND app_run IS NOT NULL))`)) {   // app_run: application préparée pendant le test, avant sa relecture
      let owner = r.pipeline_run_id ?? r.id; try { const t = JSON.parse(r.task); if (typeof t.owner === 'string') owner = t.owner; } catch { /* tâche illisible */ }
      if (OWNER.test(owner)) out.add(owner);
    }
    return [...out].sort();
  }

  /** Envoie la liste des propriétaires actifs à chaque VM Docker; leur nettoyeur fait le reste. */
  async tick() {
    if (this.busy || !this.hosts().length) return; this.busy = true;    // sans VM Docker: rien à faire (pas même lire la base)
    try {
      let owners: string[];
      try { owners = this.activeOwners(); } catch { this.stop(); return; }          // base fermée: le hub s'arrête
      for (const n of this.hosts()) {
        try {
          const j = this.json(await this.exec(n, 'docker-active', JSON.stringify({ owners })));
          this.last[n.id] = { at: Date.now(), ok: true, removed: j.removed ?? [], fresh: j.fresh, containers: j.containers };
          for (const g of j.removed ?? []) this.o.log(`VM Docker ${n.id} : conteneurs supprimés (${g.reason}) : ${(g.containers ?? []).join(', ')}${g.owner && g.owner !== '-' ? ` · ${g.owner}` : ''}`);
        } catch (e) {
          const prev = this.last[n.id];
          this.last[n.id] = { at: Date.now(), ok: false, error: (e as Error).message, removed: [] };
          if (!prev || prev.ok) this.o.log(`VM Docker ${n.id} injoignable pour le nettoyage : ${(e as Error).message}`, 'warn');
        }
      }
      this.o.onChange?.();
    } finally { this.busy = false; }
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, this.o.intervalMs ?? 60_000); this.timer.unref();
    this.first = setTimeout(() => { this.first = null; this.tick().catch(() => {}); }, 3000); this.first.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer); if (this.first) clearTimeout(this.first); this.timer = null; this.first = null;
    this.stopped = true; if (this.sweeper) clearInterval(this.sweeper); this.sweeper = null;
    for (const w of this.watches.values()) { if (w.retry) clearTimeout(w.retry); w.retry = null; this.kill(w); }
    this.watches.clear();
  }

  // ───────── direct: conteneurs et mesures de la VM, tant que quelqu'un regarde (page Infrastructure ouverte) ─────────
  /** L'interface signale qu'elle regarde (toutes les 20 s): le hub garde un flux « docker-watch » ouvert vers la VM. */
  watch(id: string) {
    const h = this.host(id); this.stopped = false;
    let w = this.watches.get(id); if (!w) { w = { proc: null, seen: 0, retry: null, frame: [], sentAt: 0 }; this.watches.set(id, w); }
    w.seen = Date.now();
    if (!w.proc && !w.retry) this.openWatch(h, w);
    if (!this.sweeper) { this.sweeper = setInterval(() => this.sweep(), Math.min(15_000, this.idleMs())); this.sweeper.unref(); }
    return { live: this.live[id] ?? null };
  }
  private idleMs() { return this.o.watchIdleMs ?? 60_000; }
  private kill(w: Watch) { const p = w.proc; w.proc = null; if (!p) return; p.kill('SIGTERM'); p.stdout?.destroy(); p.stderr?.destroy(); }
  private sweep() {
    for (const [id, w] of this.watches) if (Date.now() - w.seen > this.idleMs()) {
      if (w.retry) clearTimeout(w.retry); w.retry = null; this.kill(w); this.watches.delete(id);
    }
    if (!this.watches.size && this.sweeper) { clearInterval(this.sweeper); this.sweeper = null; }
  }
  /** vrai si un flux en direct est ouvert vers cette VM */
  watching(id: string) { return !!this.watches.get(id)?.proc; }
  private openWatch(h: NodeConf, w: Watch) {
    let p: ChildProcess;
    if (!this.o.transport.spawn) return;                              // transport sans flux: pas de direct
    try { p = this.o.transport.spawn(h, 'docker-watch'); } catch (e) { this.o.log(`direct ${h.id}: ${(e as Error).message}`, 'warn'); return; }
    w.proc = p; let buf = '';
    p.stdout!.on('data', (d: Buffer) => {
      buf += d.toString('utf8'); if (buf.length > 1_000_000) buf = '';
      let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); this.onLine(h.id, w, line); }
    });
    p.stderr!.on('data', () => { /* ignoré: le flux reprend tout seul */ });
    p.on('error', () => { /* sortie gérée par « close » */ });
    p.on('close', () => {
      if (w.proc !== p) return; w.proc = null;
      // coupure (réseau, redémarrage de docker): on reprend tant que quelqu'un regarde
      if (!this.stopped && this.watches.get(h.id) === w && Date.now() - w.seen < this.idleMs()) {
        w.retry = setTimeout(() => { w.retry = null; if (!this.stopped && this.watches.get(h.id) === w) this.openWatch(h, w); }, 3000); w.retry.unref();
      }
    });
  }
  private onLine(id: string, w: Watch, line: string) {
    let j: Record<string, unknown>; try { j = JSON.parse(line); } catch { return; }
    const s = (k: string) => (typeof j[k] === 'string' ? (j[k] as string).slice(0, 200) : '');
    const live = (this.live[id] ||= { events: [], stats: [], at: 0 });
    if (j.t === 'e') {
      const ev: LiveEvent = { action: s('action'), name: s('name'), owner: s('owner') || null, project: s('project') || null, exit: s('exit') || null, time: typeof j.time === 'number' ? j.time : Math.floor(Date.now() / 1000) };
      live.events = [ev, ...live.events].slice(0, 30);
      this.o.onLive?.(id, { event: ev });
    } else if (j.t === 's') {
      // une nouvelle série commence: la précédente est complète, on la publie (au plus une fois par seconde)
      if (j.new === true) {
        if (w.frame.length && Date.now() - w.sentAt >= 1000) { live.stats = w.frame; live.at = Date.now(); w.sentAt = live.at; this.o.onLive?.(id, { stats: w.frame }); }
        w.frame = [];
      }
      if (w.frame.length < 500) w.frame.push({ name: s('name'), cpu: s('cpu'), mem: s('mem'), memp: s('memp'), net: s('net'), pids: s('pids') });
    }
  }

  /** Conteneurs d'une VM, groupés par propriétaire, avec le workflow correspondant. */
  async stacks(id: string) {
    const n = this.host(id);
    const [j, st] = [this.json(await this.exec(n, 'docker-stacks')), this.json(await this.exec(n, 'docker-status'))];
    const groups = new Map<string, Container[]>();
    for (const c of (j.containers ?? []) as Container[]) { const k = c.keep ? 'keep' : c.owner ?? '-'; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(c); }
    const active = new Set<string>(this.activeOwners());            // ce que le hub sait maintenant (pas la dernière liste envoyée)
    return {
      node: id, status: st, last: this.last[id] ?? null, grace: j.grace,
      stacks: [...groups.entries()].map(([owner, containers]) => {
        const p = OWNER.test(owner) && owner.startsWith('p_') ? this.o.db.get<{ pipeline: string; state: string; task: string }>('SELECT pipeline, state, task FROM pipeline_runs WHERE id=?', owner) : undefined;
        const r = OWNER.test(owner) && owner.startsWith('r_') ? this.o.db.get<{ step_id: string | null; role: string | null; state: string; purpose: string | null; pipeline_run_id: string | null; repo: string }>('SELECT step_id, role, state, purpose, pipeline_run_id, repo FROM runs WHERE id=?', owner) : undefined;
        // l'application de test d'une relecture: dire laquelle, pas « session preview »
        const rp = r?.purpose === 'preview' && r.pipeline_run_id ? this.o.db.get<{ pipeline: string; task: string }>('SELECT pipeline, task FROM pipeline_runs WHERE id=?', r.pipeline_run_id) : undefined;
        return { owner, active: active.has(owner), kind: owner === 'keep' ? 'keep' : owner === '-' ? 'orphan' : p ? 'pipeline' : r ? 'run' : 'unknown',
          label: p ? `${p.pipeline} · ${p.task.split('\n')[0]!.slice(0, 80)}` : r ? (r.purpose === 'debug-app' ? `Mode debug · ${r.repo}` : r.purpose === 'preview' ? `Application de test · relecture${rp ? ` · ${rp.pipeline} · ${rp.task.split('\n')[0]!.slice(0, 80)}` : ''}` : `session ${r.role ?? r.step_id ?? owner}`) : owner === 'keep' ? 'gardés (syshub.keep)' : owner === '-' ? 'sans propriétaire' : owner,
          state: p?.state ?? r?.state ?? null, containers };
      }).sort((a, b) => Number(b.active) - Number(a.active) || a.owner.localeCompare(b.owner)),
    };
  }
  async reap(id: string) { const j = this.json(await this.exec(this.host(id), 'docker-reap')); this.last[id] = { at: Date.now(), ok: true, removed: j.removed ?? [], fresh: j.fresh, containers: j.containers }; this.o.onChange?.(); return j; }
  async stopOwner(id: string, owner: string) {
    if (!OWNER.test(owner)) throw new Error('propriétaire invalide');
    const j = this.json(await this.exec(this.host(id), `docker-stop ${owner}`)); this.o.log(`VM Docker ${id} : conteneurs de ${owner} arrêtés depuis le hub`); this.o.onChange?.(); return j;
  }
  async reaperLog(id: string) { return (await this.exec(this.host(id), 'docker-log 300')).split('\n').filter(Boolean).slice(-300); }

  // ----- conteneurs d'une machine, depuis l'interface (bouton « Conteneurs »): toute machine où docker répond -----
  /** Tous les conteneurs de la machine, avec le workflow (ou la session) qui s'en sert encore. Docker absent: on le dit. */
  async machineContainers(id: string): Promise<{ node: string; available: boolean; docker?: string; error?: string; containers: (Container & { usedBy: string | null })[] }> {
    const n = this.node(id);
    const r = await this.o.transport.exec(n, 'docker-ps').catch((e: Error) => ({ code: -1, stdout: '', stderr: e.message }));
    if (r.code !== 0) return { node: id, available: false, error: lastLine(r.stderr) || 'docker ne répond pas sur cette machine', containers: [] };
    const j = this.json(r.stdout) as { docker?: string; containers?: Container[] };
    const active = new Set(this.activeOwners());
    const cs = (j.containers ?? []).map(c => ({ ...c, usedBy: c.owner && active.has(c.owner) ? c.owner : null }));
    cs.sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || a.name.localeCompare(b.name));
    return { node: id, available: true, docker: j.docker, containers: cs };
  }
  async containerAction(id: string, container: string, action: string) {
    if (!/^(start|stop|restart|rm)$/.test(action)) throw new Error('action invalide (start, stop, restart, rm)');
    if (!CTR.test(container)) throw new Error('conteneur invalide');
    const j = this.json(await this.exec(this.node(id), `docker-ctl ${action} ${container}`));
    const what = { start: 'démarré', stop: 'arrêté', restart: 'redémarré', rm: 'supprimé' }[action];
    this.o.log(`${id} : conteneur ${container} ${what} depuis le hub`); this.o.onChange?.(); return j;
  }
  async containerPolicy(id: string, container: string, policy: string) {
    if (!/^(no|always|unless-stopped|on-failure)$/.test(policy)) throw new Error('redémarrage invalide (no, always, unless-stopped, on-failure)');
    if (!CTR.test(container)) throw new Error('conteneur invalide');
    const j = this.json(await this.exec(this.node(id), `docker-policy ${container} ${policy}`));
    this.o.log(`${id} : conteneur ${container}, redémarrage automatique « ${policy} » depuis le hub`); this.o.onChange?.(); return j;
  }
  async containerLogs(id: string, container: string, lines = 200) {
    if (!CTR.test(container)) throw new Error('conteneur invalide');
    const n = Math.max(10, Math.min(2000, Math.floor(Number(lines) || 200)));
    return { lines: (await this.exec(this.node(id), `docker-clogs ${container} ${n}`)).split('\n').filter(Boolean).slice(-n) };
  }

  /** Relecture: une requête HTTP (JSON, voir http-relay.sh) vers l'application d'un conteneur du hub, par son adresse sur le
   *  réseau Docker de la VM. Réponse brute (code, en-têtes et corps): le service d'aperçu la lit (parseRelay). */
  async http(hostId: string, container: string, port: number, request: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) throw new Error('conteneur invalide');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port invalide');
    return this.o.transport.exec(this.host(hostId), `docker-http ${container} ${port}`, request);
  }

  /** Relecture sur une VM réglée « publier sur son adresse »: un relais publié sur la VM devant l'application du conteneur.
   *  Rend le port de la VM. Erreur (code 64: scripts de la VM d'avant ce réglage) levée avec son message. */
  async publish(hostId: string, container: string, port: number): Promise<{ port: number; container: string }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) throw new Error('conteneur invalide');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port invalide');
    const r = await this.o.transport.exec(this.host(hostId), `docker-publish ${container} ${port}`);
    const why = r.stderr.trim().split('\n').pop() || `erreur ${r.code}`;
    if (r.code === 64) throw new Error(`la VM Docker ${hostId} ne connaît pas encore cette commande (${why}) : relance l'étape « Scripts du moteur sur la machine » de son installation`);
    if (r.code !== 0) throw new Error(why);
    let j: any = null; try { j = JSON.parse(r.stdout.trim().split('\n').pop() || ''); } catch { /* illisible */ }
    if (!j || !Number.isInteger(j.port) || j.port < 1 || j.port > 65535 || typeof j.container !== 'string') throw new Error('réponse illisible de la VM Docker');
    return { port: j.port, container: j.container };
  }

  // ---------- accès des machines de dev ----------
  /** Empreintes de la VM confirmées dans le hub (assistant d'installation): la machine de dev ne fera confiance qu'à elles. */
  private knownHosts(h: NodeConf): string[] {
    const file = join(this.o.data, 'known_hosts'); if (!existsSync(file) || !h.host) return [];
    const tag = (h.ssh_port ?? 22) === 22 ? h.host : `[${h.host}]:${h.ssh_port}`;
    return readFileSync(file, 'utf8').split('\n').filter(l => l.startsWith(`${tag} `));
  }
  /** Ce que la machine dit de son accès, avec la VM que c'est (vm: son nom dans le hub, retrouvé par son adresse). */
  async clientStatus(devId: string) {
    const st = this.json(await this.exec(this.node(devId), 'docker-client-status'));
    if (!st.configured) { this.note(devId, ''); return { ...st, vm: null }; }
    const same = this.hosts().filter(h => h.host && h.host === st.host); const cur = this.noted(devId);
    const vm = same.find(h => h.id === cur) ?? same[0];
    if (vm) this.note(devId, vm.id);                                   // la machine fait foi (accès donné avant cette note)
    return { ...st, vm: vm?.id ?? this.vmOf(devId)?.id ?? null };
  }
  /** Donne à une machine l'accès à une VM Docker (hostId, sinon la sienne, sinon la 1re): ses agents y lancent leurs
   *  conteneurs. Une seule VM par machine: l'accès à l'ancienne est retiré. */
  async grant(devId: string, hostId?: string) {
    const dev = this.node(devId); const old = this.vmOf(devId); const h = hostId ? this.host(hostId) : old ?? this.hosts()[0];
    if (!h) throw new Error('aucune VM Docker (machine avec la capacité « docker »)');
    if (h.id === dev.id) throw new Error('la VM Docker n\'a pas besoin d\'accès à elle-même');
    if (!h.host) throw new Error(`${h.id} n'a pas d'adresse réseau : une machine de dev ne peut pas la joindre`);
    const known = this.knownHosts(h);
    if (!known.length) throw new Error(`empreinte SSH de ${h.id} inconnue du hub : termine d'abord son installation (étape « empreinte »)`);
    let st: { cli?: string; compose?: string; configured?: boolean };
    try { st = await this.clientStatus(devId); } catch (e) { throw new Error(`${dev.id} : ${(e as Error).message} (scripts du moteur trop anciens ? relance l'étape « Scripts » de son installation)`); }
    if (st.cli === 'absent' || st.compose === 'absent') {
      if (!this.o.installClient) throw new Error(`le client docker n'est pas installé sur ${dev.id}`);
      this.o.log(`installation du client docker sur ${dev.id}…`); this.o.onChange?.();
      await this.o.installClient(dev.id);
    }
    // changer de VM sous un agent qui travaille: ses conteneurs resteraient sur l'ancienne, il ne les verrait plus
    const moves = !!old && old.id !== h.id && !!st.configured;
    const busy = moves ? this.o.db.get<{ n: number }>(`SELECT COUNT(*) n FROM runs WHERE node_id=? AND purpose IS NOT 'preview' AND state IN ('starting','running','waiting_human')`, devId)!.n : 0;
    if (busy) throw new Error(`${busy} agent(s) travaillent sur ${dev.id}, avec leurs conteneurs sur ${old!.id} : attends qu'ils finissent (ou mets la machine en pause) avant de passer sur ${h.id}`);
    const pub = lastLine(await this.exec(dev, 'docker-client-key'));
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]{40,100}( \S{1,64})?$/.test(pub)) throw new Error('clé publique de la machine illisible');
    await this.exec(h, 'docker-allow', pub + '\n');
    await this.exec(dev, 'docker-client-config', JSON.stringify({ host: h.host, port: h.ssh_port ?? 22, user: h.user ?? 'agent', known_hosts: known }));
    this.note(dev.id, h.id); this.recheck(dev.id);
    this.o.log(`accès à la VM Docker ${h.id} donné à ${dev.id} (clé réduite à docker)`);
    if (moves) {
      try { await this.exec(old!, 'docker-revoke', pub + '\n'); this.o.log(`accès à la VM Docker ${old!.id} retiré à ${dev.id} (passé sur ${h.id})`); }
      catch (e) { this.o.log(`${dev.id} est passé sur ${h.id}, mais ${old!.id} garde encore sa clé : ${(e as Error).message}`, 'warn'); }
    }
    this.o.onChange?.();
    return this.clientStatus(devId);
  }
  async revoke(devId: string, hostId?: string) {
    const dev = this.node(devId); const h = hostId ? this.host(hostId) : this.vmOf(devId);
    const pub = lastLine(await this.exec(dev, 'docker-client-key'));
    if (h) await this.exec(h, 'docker-revoke', pub + '\n');
    await this.exec(dev, 'docker-client-remove');
    this.note(dev.id, ''); this.recheck(dev.id);
    this.o.log(`accès à la VM Docker retiré à ${dev.id}`); this.o.onChange?.();
    return { ok: true };
  }
}
