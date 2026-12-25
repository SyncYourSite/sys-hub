import { knownHead, pullBrains, type BrainsPull } from './brainsgit.ts';
import type { NodeConf } from './types.ts';

// Les Brains, les mêmes partout: GitHub → le hub → les machines. Un skill, un rôle ou un workflow ajouté sur GitHub (depuis un
// autre poste) arrive dans le hub toutes les deux minutes, puis sur chaque machine d'agents à son contrôle de santé suivant.
// Avant, le hub ne faisait qu'envoyer: il ne voyait jamais ces ajouts, ses envois étaient refusés, et les machines gardaient
// les anciens Brains sans que rien ne le dise.

export interface BrainsSyncDeps {
  brains: string; node: (id: string) => NodeConf | undefined;
  /** Dernière santé connue de la machine (JSON de health.sh), null si aucune. */
  health: (id: string) => Record<string, unknown> | null;
  /** Synchronise la machine (sync.sh) puis relit sa santé. */
  sync: (id: string) => Promise<unknown>;
  busy: (id: string) => boolean; reload: () => void;
  log: (node: string | null, level: 'info' | 'warn' | 'error', text: string) => void;
}
const dockerOnly = (n: NodeConf) => n.caps.length > 0 && n.caps.every(c => c === 'docker');

export class BrainsSync {
  private d: BrainsSyncDeps; private going: Promise<BrainsPull> | null = null; private said = ''; private stopped = false;
  /** Machine → le commit pour lequel elle a été synchronisée, et quand (une machine qui n'y arrive pas n'est pas relancée sans fin). */
  private tried = new Map<string, { head: string; at: number; ok: boolean }>();
  static RETRY_MS = 10 * 60_000;
  /** Le dernier commit connu de GitHub (origin/main); null: pas de dépôt distant, ou pas encore lu. */
  head: string | null = null; error: string | null = null;
  constructor(d: BrainsSyncDeps) {                          // arrêté: plus rien n'est écrit (la base du hub est fermée)
    this.d = { ...d, log: (...a) => { if (!this.stopped) d.log(...a); }, reload: () => { if (!this.stopped) d.reload(); } };
  }
  /** Arrêt du hub: laisse une fusion en cours se finir (5 s au plus), et n'écrit plus rien ensuite. */
  async stop(): Promise<void> {
    this.stopped = true; if (!this.going) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.going, new Promise(r => { t = setTimeout(r, 5000); })]); clearTimeout(t);
  }

  /** Reprend ce qui est arrivé sur GitHub. Jamais d'exception: une erreur est notée une fois, et reste lisible (error). */
  pull(): Promise<BrainsPull> {
    if (this.stopped) return Promise.resolve({ changed: false, head: this.head, files: [] });
    return this.going ??= this.once().finally(() => { this.going = null; });
  }
  private async once(): Promise<BrainsPull> {
    let r: BrainsPull;
    try { r = await pullBrains(this.d.brains); } catch (e) { r = { changed: false, head: null, files: [], error: (e as Error).message }; }
    this.error = r.error ?? null;
    if (r.error) { if (this.said !== r.error) this.d.log(null, 'warn', `Brains pas à jour avec GitHub : ${r.error}`); this.said = r.error; }
    else this.said = '';
    if (r.head) this.head = r.head;
    if (r.sent) this.d.log(null, 'info', `Brains : ${r.sent} commit${r.sent > 1 ? 's' : ''} du hub en attente envoyé${r.sent > 1 ? 's' : ''} sur GitHub`);
    if (r.changed) {
      this.d.log(null, 'info', `Brains reçus de GitHub (${r.head!.slice(0, 7)}) : ${r.files.length} fichier${r.files.length > 1 ? 's' : ''}${r.files.length ? `, dont ${r.files.slice(0, 3).join(', ')}` : ''}`);
      try { this.d.reload(); } catch (e) { this.d.log(null, 'warn', `Brains reçus, mais illisibles : ${(e as Error).message}`); }
    }
    return r;
  }

  /** Après chaque contrôle de santé: une machine d'agents qui n'a pas les Brains de GitHub est synchronisée. */
  async onHealth(id: string): Promise<void> {
    const n = this.d.node(id); if (this.stopped || !n || !this.head || dockerOnly(n)) return;
    const have = this.d.health(id)?.brains_commit;
    if (typeof have !== 'string' || !/^[0-9a-f]{7,40}$/.test(have) || this.head.startsWith(have)) return;      // « none »: pas encore de Brains, c'est l'installation
    // le hub a pu publier depuis sa dernière lecture: la machine est alors à jour, et c'est notre commit connu qui est vieux
    const head = await knownHead(this.d.brains) ?? this.head; if (this.stopped) return;
    this.head = head; if (head.startsWith(have)) return;
    const t = this.tried.get(id); if (t?.head === head && (t.ok || Date.now() - t.at < BrainsSync.RETRY_MS)) return;
    if (this.d.busy(id)) return;
    this.tried.set(id, { head, at: Date.now(), ok: true });
    this.d.sync(id).then(() => this.d.log(id, 'info', `Brains à jour sur ${id} (${head.slice(0, 7)})`), (e: Error) => {
      this.tried.set(id, { head, at: Date.now(), ok: false }); this.d.log(id, 'warn', e.message.slice(0, 300));
    });
  }
}
