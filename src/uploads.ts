// Images envoyées par l'humain (coller, glisser, joindre): commentaires des tâches, décision de relecture, réponse ou message
// à un agent, pièces jointes d'une tâche. Un fichier <data>/uploads/<id>.<ext> et une ligne de la table uploads.
// Images seulement: PNG, JPEG, GIF, WEBP, reconnues à leurs premiers octets (jamais au type annoncé ni au nom); pas de SVG
// (c'est du code). 5 Mo au plus. Une image reste tant que quelque chose la cite (upload_refs: commentaire, porte, run, bug;
// task_attachments); une image que plus rien ne cite part après 24 h (sweep, appelé par le hub toutes les heures).
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import type { TaskSpec } from './types.ts';

export const UPLOAD_MAX = 5 * 1024 * 1024;
/** Images par requête (commentaire, réponse, message, décision), par run (lancement d'une tâche), par tâche (pièces jointes). */
export const REQUEST_IMAGES = 6;
export const RUN_IMAGES = 10;
export const TASK_ATTACHMENTS = 20;
export const UPLOAD_KEEP_MS = 24 * 3600_000;
export const UPLOAD_ID = /^u_[0-9a-f]{12}$/;
/** Nom d'une image dans .hub/attachments/ du worktree (revalidé par entry.sh et run.sh). */
export const ATTACH_NAME = /^[0-9]{1,2}-[a-z0-9]{4,16}\.(png|jpg|gif|webp)$/;
export type ImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
const EXT: Record<ImageType, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const IMAGE_TYPES = Object.keys(EXT) as ImageType[];
export type RefKind = 'comment' | 'gate' | 'run' | 'debug';
/** Message fait seulement d'images: l'agent reçoit cette consigne avec elles. */
export const IMAGES_ONLY = 'Regarde les images jointes.';

export interface UploadRow { id: string; mime: ImageType; size: number; sha256: string; name: string | null; created_at: number }
/** Une image telle que l'interface la reçoit (console, discussion d'une tâche). */
export interface ImageRef { id: string; url: string; name: string }
export type Attachment = NonNullable<TaskSpec['attachments']>[number];

const uploadUrl = (id: string) => `/api/uploads/${id}`;
const err = (code: number, m: string) => Object.assign(new Error(m), { code });

/** Le vrai type d'une image, d'après ses premiers octets. */
export function sniffImage(b: Uint8Array): ImageType | null {
  const at = (o: number, sig: number[]) => b.length >= o + sig.length && sig.every((x, i) => b[o + i] === x);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (at(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at(0, [0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif';
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
  return null;
}

/** Nom d'origine (en-tête X-File-Name, encodé en URL): pour l'affichage seulement, jamais un chemin. */
export function cleanName(raw: unknown, mime: ImageType): string {
  let s = String(raw ?? ''); try { s = decodeURIComponent(s); } catch { /* pas encodé: tel quel */ }
  s = s.replace(/[\u0000-\u001f\u007f\/\\]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  return s || `image.${EXT[mime]}`;
}

/** Les images d'un run, pour l'interface (console, détail du run): celles du message humain qui l'a lancé. */
export function runAttachments(task: Partial<TaskSpec> | string): ImageRef[] {
  let t: Partial<TaskSpec> = {};
  if (typeof task === 'string') { try { t = JSON.parse(task); } catch { /* tâche illisible */ } } else t = task;
  return (Array.isArray(t.attachments) ? t.attachments : []).filter(a => a && UPLOAD_ID.test(String(a.id)))
    .map(a => ({ id: a.id, url: uploadUrl(a.id), name: String(a.title || a.name) }));
}

/** La section ajoutée à la consigne de l'agent, en un seul endroit (RunManager, à l'envoi): toutes les voies l'ont. */
export function attachmentsSection(names: string[]): string {
  if (!names.length) return '';
  return `\n\n## Images jointes\nL'humain a joint ces captures. Ouvre-les avec l'outil Read avant de commencer :\n${names.map(n => `- .hub/attachments/${n}`).join('\n')}`;
}

export class Uploads {
  private db: Db; readonly dir: string; private log: (m: string) => void;
  constructor(o: { db: Db; dir: string; log?: (m: string) => void }) { this.db = o.db; this.dir = o.dir; this.log = o.log ?? (() => {}); }

  get(id: string): UploadRow | undefined { return UPLOAD_ID.test(String(id)) ? this.db.get<UploadRow>('SELECT * FROM uploads WHERE id=?', id) : undefined; }
  private pathOf(r: { id: string; mime: string }) { return join(this.dir, `${r.id}.${EXT[r.mime as ImageType] ?? 'bin'}`); }
  /** Le fichier d'une image (route qui la sert, dépôt sur la machine d'un agent): type et chemin gardés côté hub. */
  file(id: string): { path: string; mime: ImageType; size: number } | undefined {
    const r = this.get(id); if (!r) return undefined;
    const path = this.pathOf(r); return existsSync(path) ? { path, mime: r.mime, size: r.size } : undefined;
  }
  view(r: UploadRow) { return { id: r.id, url: uploadUrl(r.id), type: r.mime, size: r.size, name: r.name ?? `image.${EXT[r.mime]}` }; }
  ref(r: UploadRow): ImageRef { return { id: r.id, url: uploadUrl(r.id), name: r.name ?? `image.${EXT[r.mime]}` }; }
  /** Les images connues parmi ces identifiants, dans leur ordre (une image disparue est ignorée). */
  refs(ids: string[]): ImageRef[] { return ids.map(id => this.get(id)).filter((r): r is UploadRow => !!r).map(r => this.ref(r)); }

  /** Enregistre une image: type reconnu à ses octets (415 sinon), 5 Mo au plus (413). Écriture atomique, puis la ligne. */
  save(data: Buffer, name?: unknown): UploadRow {
    if (data.length > UPLOAD_MAX) throw err(413, 'image trop grosse : 5 Mo au plus');
    const mime = sniffImage(data);
    if (!mime) throw err(415, 'seules les images PNG, JPEG, GIF ou WEBP sont acceptées');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const r: UploadRow = { id: `u_${randomBytes(6).toString('hex')}`, mime, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), name: cleanName(name, mime), created_at: Date.now() };
    const path = this.pathOf(r); const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, data, { mode: 0o600 }); renameSync(tmp, path);
    this.db.run('INSERT INTO uploads(id,mime,size,sha256,name,created_at) VALUES(?,?,?,?,?,?)', r.id, r.mime, r.size, r.sha256, r.name, r.created_at);
    return r;
  }

  /** Les images d'une requête (images: [id…]): une liste, au plus `max`, toutes connues (fichier présent); sinon une erreur
   *  en français (400). Doublons retirés, ordre gardé. */
  resolve(v: unknown, max = REQUEST_IMAGES): UploadRow[] {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw err(400, 'images : une liste d\'identifiants d\'images est attendue');
    const ids = [...new Set(v.map(x => String(x ?? '')))];
    if (ids.length > max) throw err(400, `${max} images au plus`);
    return ids.map(id => {
      if (!UPLOAD_ID.test(id)) throw err(400, `image inconnue : ${id.slice(0, 40) || '(vide)'}`);
      const r = this.get(id); if (!r || !existsSync(this.pathOf(r))) throw err(400, `image inconnue ou expirée : ${id} (renvoie-la)`);
      return r;
    });
  }
  /** Les images jointes à un run: noms sûrs « <n>-<id>.<ext> » (ordre donné), nom d'origine pour l'affichage. */
  attachments(rows: UploadRow[]): Attachment[] {
    return rows.slice(0, RUN_IMAGES).map((r, i) => ({ id: r.id, name: `${i + 1}-${r.id.slice(2)}.${EXT[r.mime]}`, ...(r.name ? { title: r.name } : {}) }));
  }

  // ───────────── références (ce qui garde une image) ─────────────
  link(ids: string[], kind: RefKind, ref: string) {
    const now = Date.now();
    for (const id of new Set(ids)) if (UPLOAD_ID.test(id)) this.db.run('INSERT OR IGNORE INTO upload_refs(upload_id,kind,ref,created_at) VALUES(?,?,?,?)', id, kind, ref, now);
  }
  unlink(kind: RefKind, ref: string): string[] {
    const ids = this.db.all<{ upload_id: string }>('SELECT upload_id FROM upload_refs WHERE kind=? AND ref=?', kind, ref).map(x => x.upload_id);
    this.db.run('DELETE FROM upload_refs WHERE kind=? AND ref=?', kind, ref);
    return ids;
  }
  private used(id: string) {
    return !!this.db.get('SELECT 1 AS x FROM upload_refs WHERE upload_id=? LIMIT 1', id) || !!this.db.get('SELECT 1 AS x FROM task_attachments WHERE upload_id=? LIMIT 1', id);
  }
  private drop(r: { id: string; mime: string }) {
    this.db.run('DELETE FROM uploads WHERE id=?', r.id);
    try { rmSync(this.pathOf(r), { force: true }); } catch (e) { this.log(`image ${r.id} : ${(e as Error).message}`); }
  }
  /** Ces images, tout de suite, si plus rien ne les cite (tâche supprimée avec ses commentaires et pièces jointes). */
  dropIfUnused(ids: string[]) {
    for (const id of new Set(ids)) { const r = this.get(id); if (r && !this.used(id)) this.drop(r); }
  }
  /** Ménage: les images que plus rien ne cite depuis 24 h, et les fichiers orphelins (écrits, jamais enregistrés). */
  sweep(now = Date.now()): number {
    const old = this.db.all<UploadRow>(`SELECT * FROM uploads u WHERE u.created_at < ?
      AND NOT EXISTS (SELECT 1 FROM upload_refs r WHERE r.upload_id = u.id) AND NOT EXISTS (SELECT 1 FROM task_attachments a WHERE a.upload_id = u.id)`, now - UPLOAD_KEEP_MS);
    for (const r of old) this.drop(r);
    let n = old.length;
    try {
      for (const f of readdirSync(this.dir)) {
        const m = /^(u_[0-9a-f]{12})\.[a-z]+(\.\d+\.tmp)?$/.exec(f); if (!m) continue;
        const p = join(this.dir, f);
        if ((m[2] || !this.get(m[1]!)) && now - statSync(p).mtimeMs > UPLOAD_KEEP_MS) { rmSync(p, { force: true }); n++; }
      }
    } catch { /* dossier pas encore créé */ }
    if (n) this.log(`${n} image(s) que plus rien ne cite supprimée(s)`);
    return n;
  }

  /** Une image déjà sur le disque du hub (capture de l'observateur): enregistrée comme un envoi, une seule fois par contenu. */
  import(path: string, name?: string): UploadRow | undefined {
    let data: Buffer; try { data = readFileSync(path); } catch { return undefined; }
    const sha = createHash('sha256').update(data).digest('hex');
    const same = this.db.get<UploadRow>('SELECT * FROM uploads WHERE sha256=? ORDER BY created_at LIMIT 1', sha);
    if (same && existsSync(this.pathOf(same))) return same;
    try { return this.save(data, name); } catch (e) { this.log(`image ${path} : ${(e as Error).message}`); return undefined; }
  }
}
