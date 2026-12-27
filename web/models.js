// Les modèles Claude, dits pareil partout: les noms courts (« opus »: la version que connaît le Claude Code de la machine), les
// versions exactes (« claude-opus-5-6 »), et ce qu'un nom court donne en ce moment sur tes serveurs.
import { S } from './core.js';

const FAMILIES = [['sonnet', 'Sonnet · équilibré'], ['opus', 'Opus · très capable'], ['fable', 'Fable · le plus puissant'], ['haiku', 'Haiku · rapide et économique']];
// Depuis quelle version de Claude Code chaque nom court donne quel modèle, la plus récente d'abord. Source: « Version history » de
// https://code.claude.com/docs/en/model-config (API Anthropic et abonnements). Le modèle qu'une session a vraiment eu, lui, vient d'elle.
const RESOLVES = {
  sonnet: [['2.1.354', 'claude-sonnet-5-6'], ['2.1.284', 'claude-sonnet-5-5'], ['2.1.197', 'claude-sonnet-5']],
  opus: [['2.1.354', 'claude-opus-5-6'], ['2.1.280', 'claude-opus-5-5'], ['2.1.219', 'claude-opus-5'], ['2.1.154', 'claude-opus-4-8']],
  fable: [['2.1.321', 'claude-fable-5-2'], ['2.1.257', 'claude-fable-5-1']],
  haiku: [['2.1.293', 'claude-haiku-5-5']],
};
/** Les versions exactes proposées, et le Claude Code qu'elles demandent. */
const EXACT = ['claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5'];
const needs = (id) => { for (const l of Object.values(RESOLVES)) for (const [v, m] of l) if (m === id) return v; return null; };

const ver = (s) => { const m = /^(\d+)\.(\d+)\.(\d+)(?![\w-])/.exec(String(s || '')); return m ? m.slice(1).map(Number) : null; };
const older = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; };
/** Les machines qui ont un vrai Claude Code (pas le faux de la démo): { id, v }. */
const machines = () => ((S.state && S.state.nodes) || []).filter((n) => !/faux claude|lab-stub/.test(n.claude_version || '')).map((n) => ({ id: n.id, v: ver(n.claude_version) })).filter((n) => n.v);
const uniq = (a) => [...new Set(a)];
const list = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} et ${a[a.length - 1]}` : a[0] || '');

/** « claude-opus-5-5 », « claude-opus-5-5[1m] » → « Opus 5.5 »; « claude-haiku-4-5-20251001 » → « Haiku 4.5 ». Un autre nom reste tel quel. */
export function modelName(id) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\w+\])?$/.exec(String(id || ''));
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : String(id || '');
}
/** Le nom court d'un choix: « opus » → « Opus », « claude-opus-5-6 » → « Opus 5.6 ». */
export const modelLabel = (v) => { const f = FAMILIES.find(([k]) => k === v); return f ? f[1].split(' · ')[0] : modelName(v); };
/** Les modèles exacts qu'un nom court donne en ce moment sur tes serveurs (vide: on ne sait pas). */
export function resolves(alias) {
  const l = RESOLVES[alias]; if (!l) return [];
  return uniq(machines().map((n) => (l.find(([v]) => !older(n.v, ver(v))) || [])[1]).filter(Boolean));
}
export const nowText = (alias) => resolves(alias).map(modelName).join(' ou ');
/** Ce qui manque à tes serveurs pour ce modèle exact, ou ''. */
export function tooOld(id) {
  const v = needs(id); if (!v) return '';
  const old = machines().filter((n) => older(n.v, ver(v))); if (!old.length) return '';
  return `${modelName(id)} demande Claude Code ${v} ou plus récent. À mettre à jour : ${list(old.map((n) => `${n.id} (${n.v.join('.')})`))}.`;
}

/** Pour un menu: les noms courts avec le modèle qu'ils donnent, puis les versions exactes. cur: un choix absent de la liste. */
export function modelItems(cur) {
  const items = [{ head: 'La plus récente que connaît le serveur' },
    ...FAMILIES.map(([v, text]) => ({ v, label: text, hint: nowText(v), title: resolves(v).length ? `En ce moment sur tes serveurs : ${resolves(v).join(' ou ')}` : null })),
    { head: 'Une version précise' },
    ...EXACT.map((v) => { const why = tooOld(v); return { v, label: modelName(v), hint: why ? `Claude Code ${needs(v)} requis` : v, title: why || v }; })];
  if (cur && !items.some((i) => i.v === cur)) items.push({ v: cur, label: modelName(cur), hint: modelName(cur) === cur ? '' : cur, title: cur });
  return items;
}
/** Pour une liste déroulante: [valeur, texte]. */
export const modelPairs = (cur) => modelItems(cur).filter((i) => i.v).map((i) => {
  if (FAMILIES.some(([k]) => k === i.v)) return [i.v, i.hint ? `${i.label} (${i.hint} en ce moment)` : i.label];
  return [i.v, `${i.label}, version précise${tooOld(i.v) ? ` (${i.hint})` : ''}`];
});
/** Les modèles que des étapes ont vraiment eus (équipe comprise). */
export const usedModels = (steps) => uniq((steps || []).flatMap((s) => [s.modelReal, ...((s.team && s.team.tasks) || []).map((t) => t.model)]).filter(Boolean).map((m) => m.replace(/\[\w+\]$/, '')));
