// Connexion du vrai Claude Code sur chaque machine, depuis l'interface: le hub lance `claude auth login` sur la machine,
// tu ouvres le lien, tu autorises, tu colles le code affiché. Les jetons restent sur la machine (le hub ne les voit pas).
import { S, h, fill, api, toast } from './core.js';
import { icon } from './flow.js';

const isStubVer = (v) => /lab-stub/.test(v || '');
/** État du compte Claude d'une machine: stub (faux Claude), real + loggedIn (true/false/undefined = pas encore vérifié). */
export function authOf(n) {
  const h_ = n && n.last_health ? (typeof n.last_health === 'string' ? JSON.parse(n.last_health) : n.last_health) : {};
  const a = h_.claude_auth || {};
  return { stub: isStubVer(n && n.claude_version), absent: !n || n.claude_version === 'absent', loggedIn: a.loggedIn, plan: a.plan || null, method: a.method || null };
}
/** Machines avec le vrai Claude mais sans compte connecté: leurs agents ne peuvent pas travailler. */
export const loggedOut = () => (S.state ? S.state.nodes.filter((n) => { const a = authOf(n); return !a.stub && !a.absent && a.loggedIn === false; }).map((n) => n.id) : []);
const planText = (a) => (a.plan ? `abonnement ${a.plan[0].toUpperCase()}${a.plan.slice(1)}` : a.method === 'console' || a.method === 'api_key' ? 'facturation API' : 'compte Claude');
export const authLabel = (n) => { const a = authOf(n); return a.stub ? 'faux Claude (démo)' : a.absent ? 'Claude absent' : a.loggedIn === true ? `connecté · ${planText(a)}` : a.loggedIn === false ? 'non connecté' : 'pas encore vérifié'; };

export const openLogin = (node) => S.hooks.openDrawer({ type: 'claude', node });
export function loginButton(node, label) { return h('button', { class: 'primary sm-btn', id: `claude-login-${node}`, text: label || `Connecter ${node}`, onclick: () => openLogin(node) }); }

/** Bandeau « Claude n'est pas connecté sur … » avec un bouton par machine (null si tout va bien). */
export function claudeBanner() {
  const ids = loggedOut(); if (!ids.length) return null;
  return h('div', { class: 'banner login', id: 'claude-banner' },
    h('div', {}, h('b', { text: 'Le vrai Claude Code n\'est pas encore connecté ' }), `sur ${ids.join(' et ')} : les agents de ${ids.length > 1 ? 'ces machines' : 'cette machine'} ne peuvent pas travailler. Connecte ton compte Claude (une fois par machine, sans quitter le hub).`),
    h('div', { class: 'row' }, ids.map((id) => loginButton(id))));
}

/** Panneau de connexion: ① obtenir le lien, ② l'ouvrir et autoriser, ③ coller le code. */
export function loginPanel(el, d, head) {
  const node = d.node; const n = S.state.nodes.find((x) => x.id === node);
  const st = d.st || { phase: 'none' };
  const done = st.phase === 'done' || (n && authOf(n).loggedIn === true && st.phase === 'none');
  const others = loggedOut().filter((id) => id !== node);
  const set = (patch) => { Object.assign(d, patch); loginPanel(el, d, head); };
  const start = async () => {
    set({ st: { phase: 'starting' } });
    try { set({ st: await api(`/api/claude/${node}/login`, 'POST', {}) }); } catch (e) { set({ st: { phase: 'failed', error: e.message } }); }
  };
  const send = async () => {
    const v = (el.querySelector('#claude-code') || {}).value || ''; if (!v.trim()) { toast('Colle d\'abord le code affiché par la page Claude.'); return; }
    set({ st: { ...st, phase: 'checking' } });
    try { const r = await api(`/api/claude/${node}/login/code`, 'POST', { code: v }); set({ st: r }); if (r.phase === 'done') { toast(`Claude est connecté sur ${node}.`); await S.hooks.refresh(); loginPanel(el, d, head); } }
    catch (e) { set({ st: { ...st, phase: 'url', error: e.message } }); }
  };
  const stepRow = (num, title, body, state) => h('li', { class: `lstep ${state}` }, h('span', { class: 'num', text: num }), h('div', {}, h('b', { text: title }), body));
  const steps = [];
  const phase = st.phase;
  steps.push(stepRow('1', 'Demander un lien de connexion',
    h('div', { class: 'muted sm' }, 'Le hub lance « claude auth login » sur ', h('b', { text: node }), '.'),
    phase === 'none' || phase === 'failed' || phase === 'cancelled' ? 'on' : 'done'));
  steps.push(stepRow('2', 'Ouvrir la page Claude et autoriser',
    st.url ? h('div', {}, h('a', { class: 'btn-link', id: 'claude-url', href: st.url, target: '_blank', rel: 'noopener noreferrer' }, icon('play', 'xs'), 'Ouvrir la page de connexion Claude ↗'),
      h('div', { class: 'muted sm', text: 'Connecte-toi avec ton compte Claude, clique « Autoriser », puis copie le code affiché.' })) : h('div', { class: 'muted sm', text: 'Le lien apparaîtra ici.' }),
    phase === 'url' ? 'on' : phase === 'checking' || phase === 'done' ? 'done' : ''));
  steps.push(stepRow('3', 'Coller le code ici',
    phase === 'url' || phase === 'checking' ? h('div', { class: 'row' }, h('input', { id: 'claude-code', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'Code affiché par la page Claude', onkeydown: (e) => { if (e.key === 'Enter') send(); } }),
      h('button', { class: 'primary', id: 'claude-send', text: phase === 'checking' ? 'Vérification…' : 'Valider', disabled: phase === 'checking', onclick: send })) : h('div', { class: 'muted sm', text: 'Le code n\'est utilisé qu\'une fois ; le hub ne le garde pas.' }),
    phase === 'checking' ? 'on' : phase === 'done' ? 'done' : ''));
  fill(el, head(`Connecter Claude sur « ${node} »`),
    h('p', { class: 'hint' }, 'Les agents de cette machine utiliseront ', h('b', { text: 'ton compte Claude' }), ' (ton abonnement). La connexion reste sur la machine : le hub ne voit ni ton mot de passe ni tes jetons.'),
    done ? h('div', { class: 'banner ok', id: 'claude-done' }, h('b', { text: `Claude est connecté sur ${node}` }), n ? ` · ${authLabel(n)}` : '') : h('ol', { class: 'lsteps' }, steps),
    st.error ? h('div', { class: 'banner', id: 'claude-err', text: st.error }) : null,
    h('div', { class: 'row' },
      done ? null : phase === 'url' || phase === 'checking' ? h('button', { text: 'Nouveau lien', onclick: start }) : h('button', { class: 'primary', id: 'claude-start', text: phase === 'starting' ? 'Préparation du lien…' : phase === 'failed' ? 'Réessayer' : 'Obtenir le lien', disabled: phase === 'starting', onclick: start }),
      done && others.length ? h('button', { class: 'primary', id: 'claude-next', text: `Connecter aussi ${others[0]} →`, onclick: () => openLogin(others[0]) }) : null),
    h('p', { class: 'muted sm' }, 'Chaque lancement consomme ensuite ton usage Claude. Les étapes du workflow démo utilisent le modèle Sonnet.'));
}
