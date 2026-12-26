import type { Transport } from './transport.ts';
import type { NodeConf } from './types.ts';

// PHP et Composer sur les machines des agents, quand un projet PHP ou Laravel y est cloné (node/php.sh): le hub les installe
// avec SA clé (commande forcée « php-install »), dans le dossier du hub, sans mot de passe ni droits d'administrateur. La
// machine dit elle-même ce qu'il lui faut (health.sh: php_want), et peut l'interdire (~/hub/no-php).

export type PhpState = 'installing' | 'failed' | 'wanted' | 'ok' | 'none';
/** none: aucun projet PHP ici (ou scripts trop anciens pour le dire). wanted: l'installation va partir. */
export interface PhpView { state: PhpState; php: string | null; composer: string | null; projects: string[]; error: string | null }

export interface MachinePhpDeps {
  transport: Transport; node: (id: string) => NodeConf | undefined;
  health: (id: string) => Record<string, unknown> | null; refresh: (id: string) => Promise<unknown>; busy: (id: string) => boolean;
  log: (node: string, level: 'info' | 'warn' | 'error', text: string) => void; onChange: (id: string) => void;
}
const ver = (x: unknown) => (typeof x === 'string' && /^\d[\d.]*$/.test(x) ? x : null);

export class MachinePhp {
  private d: MachinePhpDeps; private going = new Map<string, Promise<string>>(); private errors = new Map<string, { text: string; at: number }>();
  static RETRY_MS = 60 * 60_000;
  constructor(d: MachinePhpDeps) { this.d = d; }

  view(id: string): PhpView {
    const h = this.d.health(id); const st = h?.stacks && typeof h.stacks === 'object' ? Object.keys(h.stacks) : []; const err = this.errors.get(id)?.text ?? null;
    const state: PhpState = this.going.has(id) ? 'installing' : h?.php_want === true ? (err ? 'failed' : 'wanted') : st.length ? 'ok' : 'none';
    return { state, php: ver(h?.php), composer: ver(h?.composer), projects: st, error: state === 'failed' ? err : null };
  }

  /** Après chaque contrôle de santé: installe PHP si la machine en a besoin et sait le faire. */
  onHealth(id: string): void {
    const v = this.view(id); if ((v.state !== 'wanted' && v.state !== 'failed') || this.d.busy(id)) return;
    const e = this.errors.get(id); if (e && Date.now() - e.at < MachinePhp.RETRY_MS) return;
    void this.install(id).catch(() => { /* noté dans le journal et sur la machine */ });
  }

  /** Installe (ou renouvelle) PHP et Composer sur cette machine. Rend la version de PHP. */
  install(id: string): Promise<string> {
    const cur = this.going.get(id); if (cur) return cur;
    const p = this.run(id).finally(() => { this.going.delete(id); this.d.onChange(id); });
    this.going.set(id, p); this.d.onChange(id); return p;
  }
  private async run(id: string): Promise<string> {
    const n = this.d.node(id); if (!n) throw new Error('machine inconnue');
    try {
      const r = await this.d.transport.exec(n, 'php-install'); const last = (s: string) => s.trim().split('\n').pop()?.trim() ?? '';
      if (r.code !== 0) throw new Error(/commande refusée/.test(r.stderr) ? 'les scripts de cette machine sont trop anciens' : last(r.stderr).replace(/^PHP pas installé : /, '') || `code ${r.code}`);
      const v = ver(last(r.stdout)); if (!v) throw new Error('réponse inattendue de la machine');
      this.errors.delete(id); this.d.log(id, 'info', `PHP ${v} et Composer installés sur ${id} pour les agents, avec la clé du hub`);
      await this.d.refresh(id).catch(() => { /* le prochain contrôle le dira */ });
      return v;
    } catch (e) {
      const text = (e as Error).message.slice(0, 300); this.errors.set(id, { text, at: Date.now() });
      this.d.log(id, 'warn', `PHP pas installé sur ${id} : ${text}`); throw e;
    }
  }
}
