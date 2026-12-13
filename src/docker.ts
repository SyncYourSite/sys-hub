// VM Docker partagée: une machine (capacité « docker ») où les agents des machines de dev lancent leurs conteneurs.
//  - chaque minute, le hub lui envoie la liste des propriétaires actifs (workflows en cours, sessions hors workflow);
//    son nettoyeur (node/docker-host.sh) arrête et supprime les conteneurs dont plus aucun agent ne se sert;
//  - l'interface montre les conteneurs par workflow, avec « arrêter » et le journal du nettoyeur;
//  - « donner l'accès » à une machine de dev: elle crée sa clé, la VM l'accepte réduite à « docker system dial-stdio »,
//    puis la machine reçoit l'empreinte de la VM confirmée dans le hub (vérification stricte, pas de confiance aveugle).
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import type { NodeConf } from './types.ts';
import type { Transport } from './transport.ts';

interface Opts { db: Db; transport: Transport; nodes: () => NodeConf[]; data: string; log: (m: string, level?: 'info' | 'warn') => void; onChange?: () => void; intervalMs?: number }
export interface Container { id: string; name: string; image: string; state: string; created: number; project: string | null; service: string | null; owner: string | null; keep: boolean; ports: string[] }
const OWNER = /^[pr]_[a-z0-9]{6,40}$/;
const lastLine = (s: string) => s.trim().split('\n').filter(Boolean).pop() ?? '';

export class DockerHosts {
  private o: Opts; private timer: NodeJS.Timeout | null = null; private first: NodeJS.Timeout | null = null; private busy = false;
  last: Record<string, { at: number; ok: boolean; error?: string; removed: { owner: string; reason: string; containers: string[] }[]; fresh?: boolean; containers?: number }> = {};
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

  /** Qui se sert encore de ses conteneurs: les workflows pas finis (en cours, en attente de toi) et les sessions actives hors workflow. */
  activeOwners(): string[] {
    const out = new Set<string>();
    for (const p of this.o.db.all<{ id: string }>(`SELECT id FROM pipeline_runs WHERE state IN ('running','waiting')`)) out.add(p.id);
    for (const r of this.o.db.all<{ id: string; pipeline_run_id: string | null; task: string }>(`SELECT id, pipeline_run_id, task FROM runs WHERE state IN ('pending','starting','running','waiting_human')`)) {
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
  stop() { if (this.timer) clearInterval(this.timer); if (this.first) clearTimeout(this.first); this.timer = null; this.first = null; }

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
        const r = OWNER.test(owner) && owner.startsWith('r_') ? this.o.db.get<{ step_id: string | null; role: string | null; state: string }>('SELECT step_id, role, state FROM runs WHERE id=?', owner) : undefined;
        return { owner, active: active.has(owner), kind: owner === 'keep' ? 'keep' : owner === '-' ? 'orphan' : p ? 'pipeline' : r ? 'run' : 'unknown',
          label: p ? `${p.pipeline} · ${p.task.split('\n')[0]!.slice(0, 80)}` : r ? `session ${r.role ?? r.step_id ?? owner}` : owner === 'keep' ? 'gardés (syshub.keep)' : owner === '-' ? 'sans propriétaire' : owner,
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

  // ---------- accès des machines de dev ----------
  /** Empreintes de la VM confirmées dans le hub (assistant d'installation): la machine de dev ne fera confiance qu'à elles. */
  private knownHosts(h: NodeConf): string[] {
    const file = join(this.o.data, 'known_hosts'); if (!existsSync(file) || !h.host) return [];
    const tag = (h.ssh_port ?? 22) === 22 ? h.host : `[${h.host}]:${h.ssh_port}`;
    return readFileSync(file, 'utf8').split('\n').filter(l => l.startsWith(`${tag} `));
  }
  async clientStatus(devId: string) { return this.json(await this.exec(this.node(devId), 'docker-client-status')); }
  async grant(devId: string, hostId?: string) {
    const dev = this.node(devId); const h = hostId ? this.host(hostId) : this.hosts()[0];
    if (!h) throw new Error('aucune VM Docker (machine avec la capacité « docker »)');
    if (h.id === dev.id) throw new Error('la VM Docker n\'a pas besoin d\'accès à elle-même');
    if (!h.host) throw new Error(`${h.id} n'a pas d'adresse réseau : une machine de dev ne peut pas la joindre`);
    const known = this.knownHosts(h);
    if (!known.length) throw new Error(`empreinte SSH de ${h.id} inconnue du hub : termine d'abord son installation (étape « empreinte »)`);
    const pub = lastLine(await this.exec(dev, 'docker-client-key'));
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]{40,100}( \S{1,64})?$/.test(pub)) throw new Error('clé publique de la machine illisible');
    await this.exec(h, 'docker-allow', pub + '\n');
    await this.exec(dev, 'docker-client-config', JSON.stringify({ host: h.host, port: h.ssh_port ?? 22, user: h.user ?? 'agent', known_hosts: known }));
    this.o.log(`accès à la VM Docker ${h.id} donné à ${dev.id} (clé réduite à docker)`);
    this.o.onChange?.();
    return this.clientStatus(devId);
  }
  async revoke(devId: string, hostId?: string) {
    const dev = this.node(devId); const h = hostId ? this.host(hostId) : this.hosts()[0];
    const pub = lastLine(await this.exec(dev, 'docker-client-key'));
    if (h) await this.exec(h, 'docker-revoke', pub + '\n');
    await this.exec(dev, 'docker-client-remove');
    this.o.log(`accès à la VM Docker retiré à ${dev.id}`); this.o.onChange?.();
    return { ok: true };
  }
}
