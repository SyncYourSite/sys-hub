// Ports des relais: VS Code dans le navigateur, l'application d'une relecture (« Ouvrir l'application ») et le navigateur
// de test en direct. Chacun est relayé par le hub sur un port à lui, donc une adresse (origine) à lui: l'application écrite
// par les agents, ou une extension de VS Code, ne tourne jamais à l'adresse du hub, où elle pourrait lire son jeton.
//   - Sans plage réglée (hub lancé avec Node sur ton ordinateur): 127.0.0.1, un port libre, lien http://127.0.0.1:<port>.
//   - Avec une plage (HUB_RELAY_PORTS=8800-8819, ou relay_ports dans hub.yml: le hub en conteneur, docker compose la publie):
//     un port de la plage, sur l'adresse d'écoute du hub, et le lien prend l'adresse que ton navigateur utilise pour le hub
//     (http://10.0.0.5:8801 quand tu ouvres le hub sur http://10.0.0.5:8790).
import type { Server } from 'node:net';

export type PortRange = [number, number];
/** Au plus 200 ports: assez pour les VS Code, aperçus et navigateurs ouverts en même temps. */
const MAX_PORTS = 200;

/** « 8800-8819 » (ou un seul port) → [8800, 8819]; vide → null. Une valeur illisible est refusée au démarrage. */
export function parsePortRange(v: unknown): PortRange | null {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const m = /^\s*(\d{1,5})\s*(?:-\s*(\d{1,5}))?\s*$/.exec(String(v));
  if (!m) throw new Error(`relais: plage de ports illisible « ${String(v).slice(0, 40)} » (attendu par exemple 8800-8819)`);
  const lo = Number(m[1]); const hi = Number(m[2] ?? m[1]);
  if (lo < 1024 || hi > 65535 || hi < lo || hi - lo + 1 > MAX_PORTS) throw new Error(`relais: plage de ports ${lo}-${hi} refusée (entre 1024 et 65535, ${MAX_PORTS} ports au plus)`);
  return [lo, hi];
}

/** Le nom d'hôte de l'en-tête Host (sans le port), s'il est sûr à remettre dans un lien ou une CSP; sinon 127.0.0.1. */
export function hostOf(hostHeader: string | undefined): string {
  const h = String(hostHeader ?? '').trim();
  const v6 = /^(\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/.exec(h); if (v6) return v6[1]!;
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(?::\d{1,5})?$/.exec(h);
  return m && !m[1]!.includes('..') ? m[1]! : '127.0.0.1';
}

export class Relays {
  private used = new Set<number>(); private o: { range: PortRange | null; host: string };
  constructor(o: { range: PortRange | null; host: string }) { this.o = o; }
  /** Plage réglée: les relais écoutent sur l'adresse du hub, joignables depuis ton navigateur. */
  get exposed(): boolean { return !!this.o.range; }
  get range(): PortRange | null { return this.o.range; }

  /** Met server à l'écoute. index: place préférée dans la plage (VS Code: une par machine depuis le début, pour retrouver
   *  ses onglets), sinon le premier libre depuis la fin (aperçus, navigateurs de test); port: port préféré hors plage. */
  async listen(server: Server, prefer: { index?: number; port?: number } = {}): Promise<number> {
    const r = this.o.range;
    const tryOn = (port: number, host: string) => new Promise<number | null>((ok, ko) => {
      const onErr = (e: NodeJS.ErrnoException) => { server.off('listening', onOk); if (e.code === 'EADDRINUSE' || e.code === 'EACCES') ok(null); else ko(e); };
      const onOk = () => { server.off('error', onErr); ok((server.address() as { port: number }).port); };
      server.once('error', onErr); server.once('listening', onOk);
      server.listen(port, host);
    });
    if (!r) {
      const p = (prefer.port && await tryOn(prefer.port, '127.0.0.1')) || await tryOn(0, '127.0.0.1');
      if (!p) throw new Error('relais: aucun port libre sur 127.0.0.1');
      return p;
    }
    const [lo, hi] = r; const n = hi - lo + 1; const idx = prefer.index !== undefined && prefer.index >= 0 ? prefer.index % n : null;
    for (let k = 0; k < n; k++) {
      const port = idx === null ? hi - k : lo + (idx + k) % n; if (this.used.has(port)) continue;
      const got = await tryOn(port, this.o.host);
      if (got) { this.used.add(got); server.once('close', () => this.used.delete(got)); return got; }
    }
    throw new Error(`relais: plus de port libre dans la plage ${lo}-${hi} (HUB_RELAY_PORTS) : ferme un VS Code, une relecture ou un navigateur de test, ou agrandis la plage`);
  }

  /** Le lien d'un relais, avec l'adresse que ton navigateur utilise pour joindre le hub (plage réglée), sinon 127.0.0.1. */
  url(port: number, reqHost?: string): string { return `http://${this.exposed ? hostOf(reqHost) : '127.0.0.1'}:${port}`; }
  /** Pour la CSP de la page du hub (frame-src): où sont les relais affichés dans une iframe. */
  frameSrc(reqHost?: string): string { return this.exposed ? `http://${hostOf(reqHost)}:*` : 'http://127.0.0.1:*'; }
}
