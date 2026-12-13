// Tâches Plane (page Connexions et lancement d'un workflow). Plane (plane.so) est un outil de gestion de projet open
// source, en ligne ou auto-hébergé. La clé d'API est envoyée une fois au hub, qui la garde: l'interface ne la revoit jamais.
import { S, $, h, fill, api, toast, confirmDialog } from './core.js';
import { icon } from './flow.js';

const P = () => (S.plane ||= { st: null, editing: false, projects: null, busy: false, form: { url: 'https://api.plane.so', workspace: '', project: '', createTasks: false, doneOnShip: true } });

/** L'encadré de la page Connexions (rempli ensuite, sans bloquer la page). */
export function planeBox() { const el = h('section', { class: 'gh plane', id: 'plane-box' }); queueMicrotask(async () => { await load(); draw(); }); return el; }
async function load() { const p = P(); try { p.st = await api('/api/plane'); } catch (e) { p.st = { connected: false, error: e.message }; } }
async function busy(fn) { const p = P(); if (p.busy) return; p.busy = true; draw(); try { await fn(); } catch (e) { toast(`Plane : ${e.message}`); } finally { p.busy = false; draw(); } }

function draw() {
  const el = $('#plane-box'); if (!el) return;
  const p = P(); const st = p.st; const f = p.form;
  const head = h('div', { class: 'gh-head' }, icon('task'), h('h3', { text: 'Tâches (Plane)' }), h('span', { class: 'grow' }),
    st && st.connected && !p.editing ? h('button', { class: 'ghost', id: 'plane-edit', text: 'Modifier', onclick: () => { Object.assign(f, { url: st.url, workspace: st.workspace, project: st.project, createTasks: st.createTasks, doneOnShip: st.doneOnShip }); p.projects = [{ id: st.project, name: st.projectName, identifier: st.identifier }]; p.editing = true; draw(); } }) : null,
    st && st.connected ? h('button', { class: 'ghost', id: 'plane-disconnect', text: 'Déconnecter', disabled: p.busy, onclick: async () => {
      if (await confirmDialog({ title: 'Déconnecter Plane ?', text: 'La clé d\'API est supprimée du hub. Les workflows ne liront plus les tâches de Plane et n\'y reporteront plus l\'avancement.', ok: 'Déconnecter', danger: true })) busy(async () => { await api('/api/plane', 'DELETE'); p.editing = false; p.projects = null; await load(); toast('Plane déconnecté.'); });
    } }) : null);
  const intro = h('p', { class: 'hint', text: 'Connecte un projet Plane (plane.so, en ligne ou auto-hébergé) : au lancement d\'un workflow, tu choisis des tâches du projet ; le hub les donne aux agents et reporte l\'avancement dans Plane (en cours, commentaire de chaque dev, terminé). La clé d\'API reste sur le hub : elle n\'est jamais réaffichée.' });
  if (!st) { fill(el, head, h('p', { class: 'hint', text: 'Vérification…' })); return; }
  if (st.connected && !p.editing) {
    fill(el, head, intro,
      h('div', { class: 'gh-row', id: 'plane-status' }, h('div', { class: 'gh-h' }, h('span', { class: 'dot ok' }), h('b', { text: `${st.workspace} / ${st.projectName}` }),
        h('span', { class: 'muted gh-scopes', text: `${st.identifier} · ${st.url.replace(/^https?:\/\//, '')} · clé ${st.keyHint}` })),
        h('div', { class: 'muted sm', text: [st.createTasks ? 'les tâches de l\'équipe sont créées dans Plane' : 'les tâches de l\'équipe restent dans le hub', st.doneOnShip ? 'terminé dans Plane à la fin du workflow' : 'état final laissé à ta main'].join(' · ') }),
        st.insecure ? h('div', { class: 'bad sm', text: 'Adresse en http : la clé circule en clair sur le réseau. Préfère https.' }) : null));
    return;
  }
  const inp = (id, key, attrs = {}) => h('input', { id, value: f[key] ?? '', spellcheck: 'false', autocomplete: 'off', oninput: (e) => { f[key] = e.target.value; }, ...attrs });
  const key = h('input', { id: 'plane-key', type: 'password', autocomplete: 'off', spellcheck: 'false', value: p.keyDraft || '', oninput: (e) => { p.keyDraft = e.target.value; }, placeholder: st.connected ? `laisser vide pour garder la clé ${st.keyHint}` : 'plane_api_…' });
  const body = () => ({ url: f.url, workspace: f.workspace.trim(), apiKey: key.value.trim() || undefined });
  const test = () => busy(async () => { const r = await api('/api/plane/test', 'POST', body()); p.projects = r.projects; if (!f.project && r.projects[0]) f.project = r.projects[0].id; toast(r.projects.length ? `Connexion réussie : ${r.projects.length} projet(s).` : 'Connexion réussie, mais aucun projet visible avec cette clé.'); });
  const save = () => busy(async () => { p.st = await api('/api/plane', 'PUT', { ...body(), project: f.project, createTasks: !!f.createTasks, doneOnShip: !!f.doneOnShip }); key.value = ''; p.keyDraft = ''; p.editing = false; toast('Plane connecté.'); });
  const projs = p.projects || [];
  fill(el, head, intro,
    h('div', { class: 'plane-form' },
      h('label', { class: 'field' }, h('span', { text: 'Adresse de Plane' }), inp('plane-url', 'url', { placeholder: 'https://api.plane.so' }), h('span', { class: 'hint', text: 'Plane en ligne : https://api.plane.so. Auto-hébergé : l\'adresse de ton instance.' })),
      h('label', { class: 'field' }, h('span', { text: 'Espace de travail' }), inp('plane-ws', 'workspace', { placeholder: 'mon-equipe' }), h('span', { class: 'hint', text: 'Son identifiant, tel qu\'il apparaît dans l\'adresse : app.plane.so/mon-equipe/…' })),
      h('label', { class: 'field' }, h('span', { text: 'Clé d\'API' }), key, h('span', { class: 'hint', text: 'Plane → Profil → Jetons d\'accès personnels. Envoyée au hub, gardée sur le hub seulement.' })),
      h('div', { class: 'row' }, h('button', { id: 'plane-test', text: p.busy ? 'Vérification…' : 'Tester la connexion', disabled: p.busy, onclick: test })),
      projs.length ? h('label', { class: 'field' }, h('span', { text: 'Projet' }), h('select', { id: 'plane-project', onchange: (e) => { f.project = e.target.value; } }, projs.map((x) => h('option', { value: x.id, selected: x.id === f.project, text: `${x.name} (${x.identifier})` })))) : null,
      projs.length ? h('label', { class: 'wf-c' }, h('input', { type: 'checkbox', id: 'plane-create', checked: !!f.createTasks, onchange: (e) => { f.createTasks = e.target.checked; } }), h('span', { text: 'Créer dans Plane les tâches que le manager donne à son équipe (si elles n\'y sont pas déjà)' })) : null,
      projs.length ? h('label', { class: 'wf-c' }, h('input', { type: 'checkbox', id: 'plane-done', checked: !!f.doneOnShip, onchange: (e) => { f.doneOnShip = e.target.checked; } }), h('span', { text: 'Passer les tâches à « terminé » quand le workflow est fini' })) : null,
      h('div', { class: 'row' },
        h('button', { class: 'primary', id: 'plane-save', text: 'Enregistrer', disabled: p.busy || !projs.length || !f.project, title: projs.length ? '' : 'Teste d\'abord la connexion pour choisir le projet', onclick: save }),
        p.editing ? h('button', { class: 'ghost', text: 'Annuler', onclick: () => { p.editing = false; p.keyDraft = ''; draw(); } }) : null)));
}

const PRIO = { urgent: 'urgente', high: 'haute', medium: 'moyenne', low: 'basse', none: '' };
/** Au lancement: les tâches ouvertes du projet Plane, à cocher (rien si Plane n'est pas connecté). */
export function planePicker() {
  const chosen = new Set();
  const el = h('div', { class: 'field plane-pick hidden', id: 'launch-plane' });
  (async () => {
    let st; try { st = await api('/api/plane'); } catch { return; }
    if (!st.connected) return;
    el.classList.remove('hidden'); fill(el, h('label', { text: `Tâches Plane (${st.projectName})` }), h('div', { class: 'hint', text: 'Chargement des tâches ouvertes…' }));
    let items; try { items = await api('/api/plane/items'); } catch (e) { fill(el, h('label', { text: 'Tâches Plane' }), h('div', { class: 'hint bad', text: `Plane : ${e.message}` })); return; }
    fill(el, h('label', { text: `Tâches Plane (${st.projectName})` }),
      h('div', { class: 'hint', text: items.length ? 'Coche les tâches à réaliser : elles rejoignent ta demande (qui peut rester vide), et Plane suit l\'avancement.' : 'Aucune tâche ouverte dans ce projet.' }),
      items.length ? h('div', { class: 'plane-items' }, items.slice(0, 100).map((i) => h('label', { class: 'plane-item', 'data-plane-item': i.key },
        h('input', { type: 'checkbox', value: i.id, onchange: (e) => { if (e.target.checked) chosen.add(i.id); else chosen.delete(i.id); } }),
        h('span', { class: 'tc-ref', text: i.key }), h('span', { class: 'pi-n', text: i.name, title: i.description || '' }),
        h('span', { class: 'muted sm', text: [PRIO[i.priority], i.state].filter(Boolean).join(' · ') })))) : null);
  })();
  return { el, ids: () => [...chosen] };
}
