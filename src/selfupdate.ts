import { scriptsArchive, scriptsVersion } from './install.ts';
import type { ExecResult, Transport } from './transport.ts';
import type { NodeConf } from './types.ts';

// Les scripts du hub sur les machines, tenus à jour par le hub avec SA clé (commande forcée « scripts-update »): après une
// nouvelle version du hub, aucun mot de passe n'est redemandé. La machine vérifie l'archive avant de toucher à un fichier
// (node/update.sh), avec le compte sans droits des agents. Un accès administrateur ne sert plus qu'à la première
// installation, ou pour ce qui demande vraiment sudo (un paquet manquant).

export type ScriptsState = 'ok' | 'updating' | 'late' | 'old' | 'locked' | 'failed' | 'unknown';
/** ok: à jour. updating: en route. late: une mise à jour va partir (ou un autre hub a mis les siens). old: scripts d'avant cette
 *  fonction, un accès administrateur une dernière fois. locked: interdit sur la machine (~/hub/no-update). */
export interface ScriptsView { state: ScriptsState; version: string | null; want: string; error: string | null }

export interface SelfUpdateDeps {
  transport: Transport; node: (id: string) => NodeConf | undefined;
  /** Dernière santé connue de la machine (JSON de health.sh), null si aucune. */
  health: (id: string) => Record<string, unknown> | null;
  refresh: (id: string) => Promise<unknown>;
  /** Pas maintenant: installation en cours, session en train de démarrer. */
  busy: (id: string) => boolean;
  log: (node: string, level: 'info' | 'warn' | 'error', text: string) => void; onChange: (id: string) => void;
}

const lastLine = (s: string) => s.trim().split('\n').pop()?.trim() ?? '';
const isDockerVm = (n: NodeConf) => n.caps.length > 0 && n.caps.every(c => c === 'docker');

export class MachineScripts {
  private d: SelfUpdateDeps; private going = new Map<string, Promise<string>>();
  private errors = new Map<string, { text: string; at: number }>();
  /** Machines déjà mises à cette version par ce hub: si elles en changent encore, c'est un autre hub (pas de ping-pong). */
  private given = new Set<string>();
  static RETRY_MS = 10 * 60_000;
  readonly want: string;
  constructor(d: SelfUpdateDeps) { this.d = d; this.want = scriptsVersion(); }

  view(id: string): ScriptsView {
    const h = this.d.health(id); const version = typeof h?.scripts === 'string' && h.scripts ? h.scripts : null; const err = this.errors.get(id)?.text ?? null;
    const state: ScriptsState = this.going.has(id) ? 'updating' : !h ? 'unknown' : version === this.want ? 'ok' : h.self_update === undefined ? 'old'
      : h.self_update !== true ? 'locked' : err ? 'failed' : 'late';
    return { state, version, want: this.want, error: state === 'failed' ? err : null };
  }

  /** Après chaque contrôle de santé: met la machine à jour si elle a d'autres scripts que ce hub et sait le faire. */
  onHealth(id: string): void {
    const v = this.view(id); if (v.state !== 'late' && v.state !== 'failed') return;
    if (this.given.has(id) || this.d.busy(id)) return;
    const e = this.errors.get(id); if (e && Date.now() - e.at < MachineScripts.RETRY_MS) return;
    void this.update(id).catch(() => { /* noté dans le journal et sur la machine */ });
  }

  /** Remplace les scripts de cette machine par ceux du hub, avec la clé du hub. Rend la version installée. */
  update(id: string): Promise<string> {
    const cur = this.going.get(id); if (cur) return cur;
    const p = this.apply(id).finally(() => { this.going.delete(id); this.d.onChange(id); });
    this.going.set(id, p); this.d.onChange(id); return p;
  }
  private async apply(id: string): Promise<string> {
    const n = this.d.node(id); if (!n) throw new Error('machine inconnue');
    try {
      const { version, tgz } = await scriptsArchive();
      const r = await this.d.transport.exec(n, `scripts-update ${version}`, tgz.toString('base64') + '\n');
      if (r.code !== 0) throw new Error(/commande refusée/.test(r.stderr) ? 'ses scripts sont trop anciens pour se mettre à jour seuls : une dernière installation avec un accès administrateur' : lastLine(r.stderr) || `code ${r.code}`);
      if (lastLine(r.stdout) !== version) throw new Error('réponse inattendue de la machine');
      this.errors.delete(id); this.given.add(id);
      this.d.log(id, 'info', `scripts du hub mis à jour sur ${id} (version ${version}), avec la clé du hub`);
      // VM Docker: l'image du navigateur de test suit les scripts; construite maintenant, le prochain agent n'attend pas
      if (isDockerVm(n)) void this.browserImage(n).catch(() => { /* construite au premier usage */ });
      await this.d.refresh(id).catch(() => { /* le prochain contrôle le dira */ });
      return version;
    } catch (e) {
      const text = (e as Error).message.slice(0, 300); this.errors.set(id, { text, at: Date.now() });
      this.d.log(id, 'warn', `scripts du hub pas mis à jour sur ${id} : ${text}`); throw e;
    }
  }

  /** Construit l'image du navigateur de test d'une VM Docker (rien à faire si elle suit déjà les scripts). */
  browserImage(n: NodeConf): Promise<ExecResult> { return this.d.transport.exec(n, 'docker-browser-image'); }

  /** Ce que la machine dit d'elle-même par la clé du hub (scripts-status), ou null: pas encore installée, injoignable, ou
   *  scripts trop anciens. */
  async status(n: NodeConf, docker = false): Promise<Record<string, string> | null> {
    const r = await this.d.transport.exec(n, docker ? 'scripts-status docker' : 'scripts-status').catch(() => null);
    if (!r || r.code !== 0) return null;
    const out: Record<string, string> = {};
    for (const l of r.stdout.split('\n')) { const m = /^([a-z_]+)=(.*)$/.exec(l.trim()); if (m) out[m[1]!] = m[2]!.trim(); }
    return out.version ? out : null;
  }
}
