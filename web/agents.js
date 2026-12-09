// Page « Agents »: pour chaque rôle (build, qa, security…), ses consignes, ses skills et les dépôts qu'il peut lire.
// Les skills viennent de la bibliothèque de Brains; un skill d'Internet passe par la quarantaine (lu par toi avant
// installation). Chaque changement est publié dans Brains puis envoyé aux machines.
import { S, $, h, fill, api, toast, confirmDialog } from './core.js';
import { icon, projects } from './flow.js';

const ROLE_ICON = { build: 'code', qa: 'test', test: 'test', architect: 'design', reviewer: 'eye', review: 'eye', docs: 'doc', fix: 'code', security: 'shield' };
const kb = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} Mo` : `${Math.max(1, Math.round(n / 1e3))} Ko`);
const summaryOf = (md) => (md.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) || '').replace(/\s+/g, ' ').slice(0, 220);

export async function loadAgents(force = false) {
  if (!force && S.agents && Date.now() - S.agentsAt < 15000) return S.agents;
  try { S.agents = await api('/api/agents'); S.agentsAt = Date.now(); } catch { S.agents = S.agents || { roles: [], library: [], shared: [] }; }
  return S.agents;
}
function published(r, what) {
  const p = r.publish || {};
  if (p.error) toast(`${what} — enregistré, mais ${p.error}`);
  else { const ok = Object.entries(p.synced || {}).map(([n, v]) => (v === 'ok' ? n : `${n} (échec)`)); toast(`${what}${p.commit ? ` · Brains ${p.commit}` : ''}${ok.length ? ` · envoyé à ${ok.join(', ')}` : ''}`); }
}
async function save(role, patch, what) {
  try { const r = await api(`/api/agents/${role}`, 'PUT', patch); S.agents = r; S.agentsAt = Date.now(); published(r, what); renderAgentsPage(); }
  catch (e) { toast(`Erreur : ${e.message}`); }
}

export async function renderAgentsPage(force = false) {
  const A = await loadAgents(force); if (S.tab !== 'agents') return;
  const keep = $('#main .page.agents') ? $('#main .page.agents').scrollTop : 0;
  const lib = A.library;
  fill($('#main'), h('div', { class: 'page agents' },
    h('div', { class: 'page-head' }, h('h2', { text: 'Agents' }), h('span', { class: 'sub', text: 'Chaque étape « agent » d\'un workflow utilise un de ces rôles. Ses consignes, ses skills et ses dépôts ne sont donnés qu\'à lui.' }),
      h('span', { class: 'grow' }), h('button', { id: 'agent-new', text: 'Nouvel agent', onclick: newAgent })),
    h('div', { class: 'agrid' }, A.roles.map((r) => roleCard(r, lib))),
    h('div', { class: 'sec-row' }, h('h3', { class: 'sec', text: `Bibliothèque de skills · ${lib.length}` })),
    h('p', { class: 'hint ws-intro', text: 'Un skill n\'est donné qu\'aux agents qui l\'ont dans leur liste (chargé dans leur session, pas installé pour tout le monde). Pour en ajouter un depuis GitHub, le hub le télécharge en quarantaine : tu lis son contenu, puis tu décides.' }),
    importBox(A),
    h('div', { class: 'libgrid' }, lib.length ? lib.map((s) => skillCard(s, A.roles)) : h('div', { class: 'card empty', text: 'Bibliothèque vide.' })),
    A.shared.length ? h('p', { class: 'hint', text: `Skills installés pour tous les agents (global/claude/skills) : ${A.shared.join(', ')}.` }) : null));
  const pg = $('#main .page.agents'); if (pg && keep) pg.scrollTop = keep;
}

function roleCard(r, lib) {
  const used = new Set(r.skills); const usedR = new Set(r.repos);
  const addSkill = h('select', { 'aria-label': `Ajouter un skill à ${r.role}`, onchange: (e) => { const v = e.target.value; if (v) save(r.role, { skills: [...r.skills, v] }, `Skill ${v} ajouté à ${r.role}`); } },
    h('option', { value: '', text: '+ skill…' }), lib.filter((s) => !used.has(s.name)).map((s) => h('option', { value: s.name, text: s.name })));
  const addRepo = h('select', { 'aria-label': `Ajouter un dépôt à ${r.role}`, onchange: (e) => { const v = e.target.value; if (v === '+') { e.target.value = ''; S.hooks.openDrawer({ type: 'addrepo' }); return; } if (v) save(r.role, { repos: [...r.repos, v] }, `Dépôt ${v} ajouté à ${r.role}`); } },
    h('option', { value: '', text: '+ dépôt…' }), projects().filter((p) => !usedR.has(p.name)).map((p) => h('option', { value: p.name, text: `${p.name} (${p.nodes.map((x) => x.node).join(', ')})` })), h('option', { value: '+', text: 'Ajouter un projet GitHub…' }));
  const chip = (t, cls, onx, title) => h('span', { class: `achip ${cls}`, title }, t, h('button', { class: 'x', 'aria-label': `Retirer ${t}`, title: 'Retirer', text: '×', onclick: onx }));
  const ta = h('textarea', { class: 'aedit hidden', rows: 12, value: r.instructions, 'aria-label': `Consignes de ${r.role}` });
  const saveBtn = h('button', { class: 'primary hidden', text: 'Enregistrer les consignes', onclick: () => save(r.role, { instructions: ta.value }, `Consignes de ${r.role} enregistrées`) });
  const editBtn = h('button', { class: 'ghost', text: 'Modifier les consignes', onclick: () => { const on = ta.classList.toggle('hidden'); saveBtn.classList.toggle('hidden', on); editBtn.textContent = on ? 'Modifier les consignes' : 'Fermer sans enregistrer'; if (!on) ta.focus(); else ta.value = r.instructions; } });
  return h('div', { class: 'acard', 'data-role': r.role },
    h('div', { class: 'ac-h' }, h('span', { class: 'ac-ic' }, icon(ROLE_ICON[r.role] || 'agent')), h('div', {}, h('b', { text: r.role }), h('div', { class: 'muted sm', text: summaryOf(r.instructions) }))),
    h('div', { class: 'ac-row' }, h('span', { class: 'k', text: 'Skills' }), h('div', { class: 'v' },
      r.skills.map((s) => chip(s, 'sk', () => save(r.role, { skills: r.skills.filter((x) => x !== s) }, `Skill ${s} retiré de ${r.role}`), (lib.find((x) => x.name === s) || {}).description || '')),
      lib.length > r.skills.length ? addSkill : null, !r.skills.length && lib.length <= r.skills.length ? h('span', { class: 'muted', text: 'aucun (importe un skill plus bas)' }) : null)),
    h('div', { class: 'ac-row' }, h('span', { class: 'k', text: 'Dépôts en plus' }), h('div', { class: 'v' },
      r.repos.map((p) => chip(p, 'rp', () => save(r.role, { repos: r.repos.filter((x) => x !== p) }, `Dépôt ${p} retiré de ${r.role}`), 'lisible par l\'agent, en plus du projet du workflow')), addRepo)),
    h('div', { class: 'ac-f' }, editBtn, saveBtn), ta);
}

function skillCard(s, roles) {
  const users = roles.filter((r) => r.skills.includes(s.name)).map((r) => r.role);
  return h('div', { class: 'scard', 'data-skill': s.name },
    h('div', { class: 'sc-h' }, icon('doc'), h('b', { text: s.name }), h('span', { class: 'grow' }),
      users.length ? h('span', { class: 'muted sm', text: `utilisé par ${users.join(', ')}` }) : h('button', { class: 'ghost icon-btn danger', title: 'Retirer de la bibliothèque', 'aria-label': `Retirer ${s.name}`, onclick: () => removeSkill(s) }, icon('box'))),
    h('div', { class: 'sc-d', text: s.description || '(pas de description)' }),
    h('div', { class: 'muted sm' }, s.source ? `source : ${s.source.repo} @ ${s.source.commit}${s.source.path ? ` · ${s.source.path}` : ''}` : 'écrit dans Brains', ` · ${s.files} fichier${s.files > 1 ? 's' : ''} · ${kb(s.bytes)}`));
}
async function removeSkill(s) {
  if (!(await confirmDialog({ title: `Retirer ${s.name} ?`, text: 'Le skill est supprimé de la bibliothèque de Brains (l\'historique Git le garde).', ok: 'Retirer', danger: true }))) return;
  try { const r = await api(`/api/skills/${s.name}`, 'DELETE'); S.agents = r; published(r, `Skill ${s.name} retiré`); renderAgentsPage(); } catch (e) { toast(`Erreur : ${e.message}`); }
}

function importBox(A) {
  const url = h('input', { id: 'skill-url', placeholder: 'https://github.com/cloudflare/security-audit-skill', value: S.skillUrl || '', autocomplete: 'off', oninput: (e) => { S.skillUrl = e.target.value; } });
  const out = h('div', { id: 'skill-quar' });
  const go = h('button', { id: 'skill-fetch', text: 'Examiner', onclick: async () => {
    go.disabled = true; fill(out, h('div', { class: 'hint', text: 'Téléchargement en quarantaine…' }));
    try { S.quar = await api('/api/skills/fetch', 'POST', { url: url.value }); renderQuar(out, S.quar, A); }
    catch (e) { fill(out, h('div', { class: 'pv bad', text: e.message })); }
    finally { go.disabled = false; }
  } });
  url.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
  if (S.quar) renderQuar(out, S.quar, A);
  return h('div', { class: 'card imp' }, h('div', { class: 'imp-row' }, icon('repo', 'sm'), h('b', { text: 'Importer depuis GitHub' }), url, go), out);
}
function renderQuar(el, q, A) {
  fill(el, h('div', { class: 'quar-h' }, icon('shield', 'sm'), h('span', {}, h('b', { text: 'Quarantaine' }), ` · ${q.repo} @ ${q.commit} — rien n'est installé tant que tu n'as pas lu et validé.`)),
    q.skills.map((s) => {
      const name = h('input', { class: 'q-name', value: s.name, 'aria-label': 'Nom dans la bibliothèque' });
      const role = h('select', { class: 'q-role', 'aria-label': 'Ajouter à un agent' }, h('option', { value: '', text: 'ne l\'ajouter à aucun agent pour l\'instant' }), A.roles.map((r) => h('option', { value: r.role, text: `l'ajouter aussi à ${r.role}`, selected: r.role === 'security' && /secur/i.test(s.name) })));
      const ok = h('button', { class: 'primary q-install', text: 'J\'ai lu : installer dans la bibliothèque', onclick: async () => {
        ok.disabled = true;
        try { const r = await api('/api/skills/install', 'POST', { id: q.id, path: s.path, name: name.value.trim(), role: role.value || undefined }); S.agents = r; S.agentsAt = Date.now(); S.quar = null; published(r, `Skill ${r.installed} installé${role.value ? ` pour ${role.value}` : ''}`); renderAgentsPage(); }
        catch (e) { toast(`Erreur : ${e.message}`); ok.disabled = false; }
      } });
      return h('div', { class: 'qskill', 'data-path': s.path },
        h('div', { class: 'q-top' }, h('b', { text: s.path || '(racine du dépôt)' }), h('span', { class: 'muted sm', text: ` · ${s.files.length} fichier${s.files.length > 1 ? 's' : ''} · ${kb(s.bytes)}` })),
        h('div', { class: 'sc-d', text: s.description || '(pas de description)' }),
        s.warnings.map((w) => h('div', { class: 'q-warn', text: `⚠ ${w}` })),
        h('details', { class: 'q-files' }, h('summary', { text: 'Fichiers' }), h('ul', {}, s.files.slice(0, 80).map((f) => h('li', {}, h('span', { class: 'mono', text: f.rel }), h('span', { class: 'muted', text: ` ${kb(f.bytes)}` }))))),
        h('details', { class: 'q-md', open: true }, h('summary', { text: 'SKILL.md (ce que l\'agent lira)' }), h('pre', { class: 'skmd', text: s.skillMd })),
        h('div', { class: 'q-act' }, h('label', { class: 'muted sm', text: 'Nom :' }), name, role, ok));
    }),
    h('button', { class: 'ghost', text: 'Abandonner (rien n\'est installé)', onclick: () => { S.quar = null; fill(el); } }));
}

async function newAgent() {
  const name = h('input', { id: 'agent-name', placeholder: 'security', autocomplete: 'off' });
  const text = h('textarea', { id: 'agent-text', rows: 6, placeholder: 'Ce que fait cet agent, ce qu\'il ne doit pas faire, ce qu\'il doit écrire à la fin (par exemple .hub/verdict.json).' });
  const ok = await confirmDialog({ title: 'Nouvel agent', text: 'Le nom sert dans les workflows (role: nom). Les règles communes du hub sont ajoutées automatiquement aux consignes.', ok: 'Créer', extra: h('div', { class: 'col' }, h('label', { text: 'Nom' }), name, h('label', { text: 'Consignes' }), text) });
  if (!ok) return;
  const role = name.value.trim().toLowerCase();
  const body = `# Rôle: ${role}\n${text.value.trim() || 'Décris ici ce que fait cet agent.'}\n\n${COMMON}`;
  try { const r = await api('/api/agents', 'POST', { role, instructions: body }); S.agents = r; S.agentsAt = Date.now(); published(r, `Agent ${role} créé`); renderAgentsPage(); } catch (e) { toast(`Erreur : ${e.message}`); }
}
const COMMON = `## Règles communes (imposées par le hub)

- Tu travailles dans un worktree Git dédié. Le code ne voyage que par des branches Git: commit ton travail, ne pousse pas (le hub le fait).
- Si tu as besoin d'une décision humaine et que tu ne peux pas avancer sans elle, écris \`.hub/question.json\`
  (\`{"question":"...","options":["...","..."],"context":"..."}\`) puis termine ton tour tout de suite. Ne devine pas.
- Si une action est refusée faute d'autorisation, ne contourne pas: continue sans, ou pose une question.
- Tu n'écris jamais dans Brains, tu ne lis ni \`~/.ssh\` ni les dossiers de run du hub, tu ne cherches aucun secret.
`;

/** Pour les fenêtres des workflows: « Skills : x · Dépôts : y » d'un rôle. */
export function roleExtras(role) {
  const r = S.agents && S.agents.roles.find((x) => x.role === role); if (!r) return '';
  return [r.skills.length ? `Skills : ${r.skills.join(', ')}` : '', r.repos.length ? `Dépôts en plus : ${r.repos.join(', ')}` : ''].filter(Boolean).join(' · ');
}
