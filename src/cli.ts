#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync, readFileSync, chmodSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHub, loadConfig, type Hub } from './hub.ts';
import { createServerFor } from './server.ts';
import { installNodeScripts } from './install.ts';
import { buildSandbox, pushExample, stopChrome, useChrome } from './sandbox.ts';
import { DEMO_PIPELINE, DEMO_TEAM_PIPELINE } from './demo-pipeline.ts';
import { seedDemoApps } from './apps.ts';
import { seedObserverDemo } from './observer-demo.ts';
import { validateProjectConf, writeProjectConf } from './projectconf.ts';
import { listRoles, loadNodes } from './brains.ts';
import { parsePipelineText } from './pipeline.ts';
import { parse as parseYaml } from 'yaml';
import { mcpTemplate, validateMcp } from './mcp.ts';
import type { NodeConf } from './types.ts';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name: string, def?: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
const has = (name: string) => argv.includes(`--${name}`);
const VALUE_FLAGS = new Set(['config', 'node', 'dir', 'port', 'repo', 'role', 'tools', 'url', 'host', 'admin-user', 'user', 'ssh-port', 'caps', 'max', 'brains-repo', 'owners', 'repos', 'confirm-fingerprint']);
const positional: string[] = [];
for (let i = 1; i < argv.length; i++) { const a = argv[i]!; if (a.startsWith('--')) { if (VALUE_FLAGS.has(a.slice(2))) i++; } else positional.push(a); }

const HELP = `hubctl — hub d'orchestration d'agents Claude Code

  serve [--config hub.yml]          démarre le hub (API + interface sur http://127.0.0.1:8787)
  demo [--dir <dossier>] [--port N] démo complète sans compte ni réseau: faux agents, vrais Git/SSH-less, interface en direct
       [--host H] [--insecure-no-token]  écoute ailleurs que sur 127.0.0.1 avec HUB_TOKEN, ou sans jeton seulement dans un
                                    conteneur publié sur le 127.0.0.1 de l'hôte (compose.demo.yaml)
  backup <fichier>                  copie cohérente de la base SQLite (hub en marche ou non), vérifiée; n'écrase jamais un fichier
  validate <pipeline.yml> [--common]  valide un pipeline avec les nœuds, rôles et scripts de Brains (--common: workflow
                                    commun à tous les projets, sans dépôt: celui du projet choisi au lancement)
  install-node <dossier>            installe les scripts de nœud (bin/, scripts/) dans <dossier> (nœud local ou à copier)
  mcp validate [fichier]            valide infra/mcp.yml (la config MCP faite une fois sur le hub)
  mcp init                          crée infra/mcp.yml avec le serveur « brains » (lecture seule des Brains) pour toutes les machines
  mcp apply                         applique la config MCP sur toutes les machines (le hub en marche le fait déjà tout seul)
  mcp status                        montre ce que chaque machine a retenu (serveurs ok/bloqués, variables manquantes)
  setup <id> [--add --host H --admin-user U [--user agent] [--caps build,qa] [--ssh-port 22] | --add --local]
        [--brains-repo URL] [--owners a,b] [--repos o/n,…] [--confirm-fingerprint SHA256:…] [--install-packages] [--install-claude]
                                    installe une machine par le hub en marche (le même assistant que l'interface); s'arrête quand c'est à toi
                                    d'agir (empreinte à comparer, clé de déploiement à ajouter, claude à connecter) et reprend où il en était
  bootstrap --plan --node <id>      affiche, sans rien exécuter, les commandes pour préparer une machine à la main
  run <nœud> "<prompt>" [--repo r] [--role build] [--tools "Edit,Bash(git *)"] [--url u]   lance un run via le hub en marche
  status [<runId>] [--url u]        liste les runs, ou détaille l'un d'eux
  tail <runId> [--url u]            suit le fil d'un run en direct

Variables: HUB_TOKEN (jeton de l'API), HUB_BRAINS, HUB_DATA, HUB_PORT, HUB_HOST, HUB_TRANSPORT (ssh|local).`;

function listen(hub: Hub, host: string, port: number): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServerFor(hub);
  return new Promise((ok, ko) => {
    server.once('error', ko);
    server.listen(port, host, () => {
      const a = server.address(); const p = typeof a === 'object' && a ? a.port : port;
      ok({ url: `http://${host}:${p}`, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

async function api(path: string, init: { method?: string; body?: unknown } = {}) {
  const base = flag('url', process.env.HUB_URL ?? 'http://127.0.0.1:8787')!;
  const headers: Record<string, string> = {};
  if (process.env.HUB_TOKEN) headers['x-hub-token'] = process.env.HUB_TOKEN;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(base + path, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

function onSignals(stop: () => Promise<void>) {
  let n = 0;
  const h = () => { if (n++) process.exit(1); void stop().finally(() => process.exit(0)); };
  process.on('SIGINT', h); process.on('SIGTERM', h);
}

async function serve() {
  const file = flag('config') ?? (existsSync('hub.yml') ? 'hub.yml' : undefined);
  const cfg = loadConfig(file);
  const hub = createHub(cfg, { logger: m => console.error(`[hub] ${m}`) });
  hub.reload(); hub.start();
  if (cfg.host !== '127.0.0.1' && cfg.host !== 'localhost' && !cfg.token) {
    console.error('Refus: le hub écoute hors de la machine locale sans HUB_TOKEN. Définis un jeton ou garde 127.0.0.1.'); process.exit(2);
  }
  const l = await listen(hub, cfg.host, cfg.port);
  console.log(`Hub prêt: ${l.url}  (transport ${cfg.transport}, Brains ${cfg.brains}, données ${cfg.data})`);
  if (hub.nodes().length === 0) console.log('Aucun nœud: ajoute infra/nodes.yml dans Brains (voir README).');
  onSignals(async () => { await l.close(); await hub.stop(); });
}


async function demo() {
  // --host: où écouter (127.0.0.1 par défaut). Ailleurs, même règle que serve: un jeton (HUB_TOKEN), sauf --insecure-no-token,
  // réservé au conteneur de démo (compose.demo.yaml) dont le port n'est publié que sur le 127.0.0.1 de l'hôte.
  const host = flag('host', '127.0.0.1')!;
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  const token = loopback ? undefined : process.env.HUB_TOKEN || undefined;
  if (!loopback && !token && !has('insecure-no-token')) {
    console.error(`Refus: la démo écouterait sur ${host} sans HUB_TOKEN. Garde 127.0.0.1, définis HUB_TOKEN, ou ajoute --insecure-no-token si elle tourne dans un conteneur publié seulement sur le 127.0.0.1 de l'hôte.`);
    process.exit(2);
  }
  const dir = resolve(flag('dir') ?? join(process.env.TMPDIR ?? '/tmp', `syshub-demo-${Date.now().toString(36)}`));
  mkdirSync(dir, { recursive: true });
  const sb = buildSandbox({
    root: dir, repos: ['demo'], pollMs: 400, github: true,   // la livraison ouvre ses pull requests (faux gh)
    env: { STUB_ECHO: '0' },   // pas d'écho « reçu: <consigne> » du faux claude: les terminaux ressemblent au vrai
    nodes: [{ id: 'dev-hub', caps: ['build', 'architect'], max_parallel: 2 }, { id: 'qa-hub', caps: ['qa'], max_parallel: 3 }, { id: 'docker-vm', caps: ['docker'], max_parallel: 1 }],
  });
  writeFileSync(join(sb.brains, 'projects', 'demo', 'pipelines', 'demo-live.yml'), DEMO_PIPELINE);
  writeFileSync(join(sb.brains, 'projects', 'demo', 'pipelines', 'demo-team.yml'), DEMO_TEAM_PIPELINE);
  const hub = createHub({ ...sb.cfg, port: Number(flag('port', '8787')), healthMs: 20_000, token }, { logger: m => console.error(`[hub] ${m}`) });
  hub.reload(); hub.start();
  // la première relecture de la démo: l'agent observateur y montre ce qu'il a vu pendant un test (erreurs, requête en échec, captures)
  let observed = false;
  hub.engine.on('gate:opened', (e: { gateId: string }) => { if (observed) return; observed = true; void seedObserverDemo(hub, e.gateId).catch(err => console.error(`[hub] observateur de démo: ${(err as Error).message}`)); });
  // l'équipe du projet de démo (Réglages du projet): manager + 3 devs sur dev-hub, testeur et sécurité sur qa-hub, conteneurs sur docker-vm
  const team = validateProjectConf({
    workflow: 'demo/demo-team.yml',
    dev: { servers: ['dev-hub'], manager: true, managerRole: 'manager', workers: 3, role: 'build' },
    test: { servers: ['qa-hub'], testers: 1, role: 'qa' },
    security: { enabled: true, servers: ['qa-hub'], role: 'security' },
    hosts: [{ node: 'docker-vm', mode: 'test-host' }], apps: [{ name: 'site', server: 'docker-vm' }, { name: 'api', server: 'docker-vm' }],
  }, 'demo', { nodes: hub.nodes(), roles: listRoles(sb.brains), mcp: new Set(Object.keys(hub.mcp.cur.servers)), pipelines: hub.pipelinesOf('demo') });
  if (team.conf) writeProjectConf(sb.brains, team.conf); else console.error(`réglages de démo refusés: ${team.errors.join(' ; ')}`);
  // qa-hub a l'accès à la VM Docker partagée (« Donner l'accès » dans Infrastructure): chaque relecture y lance l'application
  // de la branche dans un conteneur de docker-vm (faux docker: un vrai petit serveur, joint par docker-http comme sur une VM)
  const qaDocker = join(dir, 'nodes', 'qa-hub', 'hub', 'docker'); mkdirSync(qaDocker, { recursive: true });
  writeFileSync(join(qaDocker, 'env'), 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=docker-vm\n');
  await hub.memory.setNotes('demo', 'Site vitrine en HTML et CSS simples, sans framework.\nToujours vérifier le menu sur mobile.').catch(() => {});
  // mode debug: une petite application avec des bugs voulus, sur sa branche; le navigateur partagé est le Chrome de cet ordinateur
  pushExample(sb, 'demo', 'feat/boutique', 'debug-app'); if (useChrome(sb)) await hub.transport.exec(hub.nodes().find(n => n.id === 'docker-vm')!, 'docker-browser-image').catch(() => {});
  const l = await listen(hub, host, hub.cfg.port);
  for (const n of hub.nodes()) void hub.runs.health(n.id).catch(() => {});
  const where = host === '0.0.0.0' || host === '::' ? ` (toutes les interfaces : ouvre le port publié, par ex. http://127.0.0.1:${l.url.slice(l.url.lastIndexOf(':') + 1)})` : '';
  const access = loopback ? '' : token ? '\nJeton exigé: celui de HUB_TOKEN.' : '\nSans jeton (--insecure-no-token): ce port ne doit être publié que sur le 127.0.0.1 de l\'hôte.';
  console.log(`Démo prête: ${l.url}${where}${access}\nDossier de travail: ${dir}\nLe cockpit montre l'équipe au travail : un dev te pose une question, un manager et deux devs construisent l'espace client.`);
  // quelques tâches au tableau; deux sont confiées aux agents (faux agents: aucun appel à l'API Anthropic)
  const t = (title: string, o: { priority?: string; status?: string; description?: string } = {}) => hub.tasks.create('demo', { title, ...o });
  t('Page « À propos »', { status: 'done', priority: 'low' });
  t('Newsletter : formulaire d\'inscription', { priority: 'low' });
  t('Corriger le menu sur mobile', { priority: 'urgent', description: 'Le menu ne se referme pas après un clic sur iPhone.' });
  const contact = t('Ajoute une page contact au site.', { priority: 'high' });
  const space = t('Espace client : connexion et tableau de bord', { priority: 'high', description: 'Une page de connexion, puis un tableau de bord avec les commandes et les factures du client.' });
  if (!has('no-demo')) {
    await hub.tasks.launch(contact.id, 'demo/demo-live.yml');
    const crew = await hub.tasks.launch(space.id, 'demo/demo-team.yml');
    // HÉBERGEMENT: les applications site et api tournent déjà sur docker-vm pour cette équipe (faux docker, mesures comprises)
    seedDemoApps(sb.stubState, crew.pipelineRunId);
  }
  onSignals(async () => { await l.close(); await hub.stop(); stopChrome(sb); });
}

function validate() {
  const file = positional[0]; if (!file) { console.error('usage: hubctl validate <pipeline.yml>'); process.exit(2); }
  const cfg = loadConfig(flag('config'));
  const nodes = loadNodes(cfg.brains);
  // un fichier de global/pipelines est un workflow commun: le dépôt vient du lancement
  const common = has('common') || /(^|\/)global\/pipelines\/[^/]+$/.test(file);
  const v = parsePipelineText(readFileSync(file, 'utf8'), { nodes, roles: listRoles(cfg.brains), scripts: new Set(cfg.scripts), ...(common ? { repoAtLaunch: true } : {}) });
  for (const w of v.warnings) console.log(`avertissement: ${w}`);
  for (const e of v.errors) console.error(`erreur: ${e}`);
  if (v.errors.length) process.exit(1);
  console.log(`OK: ${v.pipeline!.steps.length} étapes, ${v.pipeline!.edges.length} flèches`);
}

/** Copie cohérente de la base du hub, en marche ou non: VACUUM INTO depuis une connexion en lecture seule (un instantané,
 *  sans bloquer le hub). Jamais un fichier existant écrasé; la copie est vérifiée et privée (600): elle contient tout l'historique. */
function backup() {
  const out = positional[0];
  if (!out) { console.error('usage: hubctl backup <fichier>   (ex. hubctl backup /data/backups/hub.sqlite)'); process.exit(2); }
  const cfg = loadConfig(flag('config') ?? (existsSync('hub.yml') ? 'hub.yml' : undefined));
  const src = join(cfg.data, 'hub.sqlite'); const dest = resolve(out);
  if (!existsSync(src)) { console.error(`Aucune base à sauvegarder: ${src} (vérifie HUB_DATA ou --config).`); process.exit(1); }
  if (existsSync(dest)) { console.error(`${dest} existe déjà: rien n'est écrasé.`); process.exit(1); }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(src, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=10000'); db.prepare('VACUUM INTO ?').run(dest); } finally { db.close(); }
  chmodSync(dest, 0o600);
  const copy = new DatabaseSync(dest, { readOnly: true });
  let check = ''; let tables = 0;
  try {
    check = String(Object.values(copy.prepare('PRAGMA integrity_check').get() ?? {})[0] ?? '');
    tables = Number((copy.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'`).get() as { n: number }).n);
  } finally { copy.close(); }
  if (check !== 'ok') { console.error(`La copie ne passe pas la vérification (${check}): ${dest}`); process.exit(1); }
  console.log(`Sauvegarde: ${dest} (${statSync(dest).size} octets, ${tables} tables, intégrité ok)`);
}

const ICON: Record<string, string> = { ok: '[ok]', skipped: '[--]', manual: '[à toi]', failed: '[échec]', running: '[...]', pending: '[ ]' };
/** Pilote l'assistant d'installation du hub en marche. Aucun identifiant ne passe ici: ta clé d'admin vient de ton ssh-agent (côté hub), claude se connecte sur la machine. */
async function setupCommand() {
  const id = positional[0];
  if (!id) { console.error('usage: hubctl setup <id> [--add --host H --admin-user U | --add --local] [options]'); process.exit(2); }
  const list = (k: string) => { const v = flag(k); return v ? v.split(',').map(x => x.trim()).filter(Boolean) : undefined; };
  if (has('add')) {
    await api('/api/setup/nodes', { method: 'POST', body: { id, local: has('local'), host: flag('host'), admin_user: flag('admin-user'), user: flag('user'), ssh_port: flag('ssh-port') ? Number(flag('ssh-port')) : undefined, caps: list('caps') ?? ['build'], max_parallel: flag('max') ? Number(flag('max')) : undefined } });
    console.log(`Machine ${id} ajoutée (en pause jusqu'à la fin de l'installation).`);
  }
  const snap = await api(`/api/setup/${encodeURIComponent(id)}/run`, { method: 'POST', body: { wait: true, confirmFingerprint: flag('confirm-fingerprint'), installPackages: has('install-packages'), installClaude: has('install-claude'), brainsRepo: flag('brains-repo'), owners: list('owners'), repos: list('repos') } });
  for (const s of snap.steps) {
    console.log(`${(ICON[s.state] ?? `[${s.state}]`).padEnd(8)} ${s.title}${s.detail ? ` — ${String(s.detail).split('\n')[0]}` : ''}`);
    const d = s.data ?? {};
    if (['manual', 'failed'].includes(s.state)) {
      for (const f of d.fingerprints ?? []) console.log(`           empreinte ${f.type} ${f.fp}`);
      if (d.fingerprints) console.log(`           compare-la avec celle de la machine (${d.check ?? 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'}), puis relance avec --confirm-fingerprint <empreinte>`);
      if (d.instructions) console.log(String(d.instructions).split('\n').map((l: string) => `           ${l}`).join('\n'));
      if (d.public_key) console.log(`           clé publique de la machine: ${d.public_key}`);
    }
  }
  if (snap.done) { console.log(`\nMachine ${id} installée et activée. La config MCP du hub y est déjà appliquée.`); return; }
  console.log(`\nInstallation de ${id} pas terminée: fais ce qui est indiqué ci-dessus, puis relance la même commande (elle reprend où elle en était).`);
  process.exit(4);
}

function bootstrapPlan() {
  const id = flag('node'); if (!id) { console.error('usage: hubctl bootstrap --plan --node <id>'); process.exit(2); }
  if (has('apply')) { console.error("--apply n'est pas implémenté dans cette version: exécute le plan à la main (les commandes sont prêtes à copier)."); process.exit(3); }
  const cfg = loadConfig(flag('config')); const n: NodeConf | undefined = loadNodes(cfg.brains).find(x => x.id === id);
  if (!n) { console.error(`nœud "${id}" absent de infra/nodes.yml`); process.exit(1); }
  const admin = `${n.admin_user ?? 'admin'}@${n.host}`; const key = `~/.hub/keys/${n.id}`; const port = n.ssh_port ?? 22;
  console.log(`Plan pour ${n.id} (rien n'est exécuté). La clé d'admin reste sur ton Mac: elle n'est jamais copiée sur la machine du hub.

1. Utilisateur sans droits sur le nœud (avec ton accès admin):
   ssh -p ${port} ${admin} 'sudo useradd -m -s /bin/bash ${n.user ?? 'agent'} && sudo loginctl enable-linger ${n.user ?? 'agent'}'
2. Clé dédiée hub → nœud (sur la machine du hub; c'est le seul secret du hub):
   ssh-keygen -t ed25519 -N '' -C hub-${n.id} -f ${key}
3. Autoriser cette clé en commande forcée (pas de shell, pas de forwarding):
   ssh -p ${port} ${admin} "sudo -u ${n.user ?? 'agent'} bash -c 'mkdir -p ~/.ssh ~/hub/bin ~/hub/scripts ~/work && chmod 700 ~/.ssh && echo \\"restrict,command=\\\\\\"~/hub/bin/entry.sh\\\\\\" $(cat ${key}.pub)\\" >> ~/.ssh/authorized_keys'"
4. Copier les scripts de nœud:
   hubctl install-node /tmp/node-${n.id} && scp -P ${port} -r /tmp/node-${n.id}/bin /tmp/node-${n.id}/scripts ${admin}:/tmp/ && ssh -p ${port} ${admin} 'sudo cp -r /tmp/bin /tmp/scripts ~${n.user ?? 'agent'}/hub/ && sudo chown -R ${n.user ?? 'agent'} ~${n.user ?? 'agent'}/hub'
5. Liste blanche des propriétaires GitHub pour "clone": echo <ton-compte-github> > ~/hub/owners.allow
6. Installer sur le nœud (à la main): git, jq, Node, puis \`claude\` et te connecter toi-même (\`claude\` → login). Le hub ne voit jamais ce login.
7. Déclarer la clé GitHub du nœud (deploy key ou clé de compte limitée) et cloner Brains dans ~/brains.
8. Vérifier depuis le hub: ssh -i ${key} -p ${port} ${n.user ?? 'agent'}@${n.host} health   puis   ... sync
9. Test décisif (point 1 du §9): ssh -i ${key} ${n.user ?? 'agent'}@${n.host} 'claude -p "réponds ok" --output-format json'   (si ça échoue, le login n'est pas visible en SSH non interactif)`);
}

async function mcpCommand() {
  const sub = positional[0]; const cfg = loadConfig(flag('config')); const file = join(cfg.brains, 'infra', 'mcp.yml');
  if (sub === 'init') {
    if (existsSync(file)) { console.error(`${file} existe déjà: rien n'est écrasé.`); process.exit(1); }
    mkdirSync(join(cfg.brains, 'infra'), { recursive: true }); writeFileSync(file, mcpTemplate());
    console.log(`Créé: ${file}\nÉdite-le (une seule fois, ici), puis \`hubctl mcp apply\` ou laisse le hub l'appliquer tout seul.`); return;
  }
  if (sub === 'validate') {
    const f = positional[1] ?? file;
    if (!existsSync(f)) { console.error(`introuvable: ${f}`); process.exit(2); }
    let raw: unknown; try { raw = parseYaml(readFileSync(f, 'utf8')); } catch (e) { console.error(`erreur: YAML invalide: ${(e as Error).message.split('\n')[0]}`); process.exit(1); }
    const l = validateMcp(raw, loadNodes(cfg.brains).map(n => n.id));
    for (const w of l.warnings) console.log(`avertissement: ${w}`);
    for (const e of l.errors) console.error(`erreur: ${e}`);
    if (l.errors.length) process.exit(1);
    console.log(`OK: ${Object.keys(l.servers).length} serveur(s): ${Object.keys(l.servers).join(', ') || '(aucun)'}`); return;
  }
  if (sub === 'apply' || sub === 'status') {
    const hub = createHub(cfg); hub.reload();
    try {
      if (hub.mcp.cur.errors.length) { for (const e of hub.mcp.cur.errors) console.error(`erreur: ${e}`); process.exit(1); }
      if (sub === 'apply') {
        const r = await hub.mcp.pushAll();
        for (const [id, st] of Object.entries(r)) console.log('error' in st ? `${id}: ÉCHEC — ${st.error}` : `${id}: ${Object.entries(st.servers).map(([k, v]) => `${k}=${v}`).join(', ') || '(aucun serveur)'}${st.env_missing.length ? ` — manque dans mcp.env: ${st.env_missing.join(', ')}` : ''}`);
      } else {
        for (const n of hub.nodes()) {
          const r = await hub.transport.exec(n, 'mcp-status').catch(e => ({ code: -1, stdout: '', stderr: String(e.message) }));
          let j: any = {}; try { j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); } catch { /* illisible */ }
          const want = hub.mcp.expected(n.id).hash;
          console.log(`${n.id}: ${r.code !== 0 ? `injoignable (${r.stderr.trim().slice(0, 80)})` : j.hash === want ? 'à jour' : 'DIFFÉRENT (hub: ' + want + ', machine: ' + (j.hash ?? 'rien') + ')'} — ${Object.entries(j.servers ?? {}).map(([k, v]) => `${k}=${v}`).join(', ')}${(j.env_missing ?? []).length ? ` — manque dans mcp.env: ${j.env_missing.join(', ')}` : ''}`);
        }
      }
    } finally { await hub.stop(); }
    return;
  }
  console.error('usage: hubctl mcp init|validate [fichier]|apply|status'); process.exit(2);
}

async function main() {
  switch (cmd) {
    case 'serve': return serve();
    case 'demo': return demo();
    case 'backup': return backup();
    case 'validate': return validate();
    case 'install-node': { const d = positional[0]; if (!d) { console.error('usage: hubctl install-node <dossier>'); process.exit(2); } installNodeScripts(resolve(d)); console.log(`Scripts installés dans ${resolve(d)}/bin et /scripts`); return; }
    case 'mcp': return mcpCommand();
    case 'setup': return setupCommand();
    case 'bootstrap': return bootstrapPlan();
    case 'run': {
      const [nodeId, ...rest] = positional; const prompt = rest.join(' ');
      if (!nodeId || !prompt) { console.error('usage: hubctl run <nœud> "<prompt>"'); process.exit(2); }
      const r = await api('/api/runs', { method: 'POST', body: { nodeId, repo: flag('repo', 'demo'), role: flag('role', 'build'), prompt, tools: flag('tools')?.split(',').filter(Boolean) } });
      console.log(r.id); return;
    }
    case 'status': {
      if (positional[0]) { console.log(JSON.stringify(await api(`/api/runs/${positional[0]}`), null, 2)); return; }
      for (const r of (await api('/api/runs')) as any[]) console.log(`${r.id}  ${String(r.state).padEnd(14)} ${String(r.nodeId ?? '-').padEnd(10)} ${r.repo}@${r.branch}  ${r.stepId ?? ''}`);
      return;
    }
    case 'tail': {
      const id = positional[0]; if (!id) { console.error('usage: hubctl tail <runId>'); process.exit(2); }
      let after = 0;
      for (;;) {
        for (const e of (await api(`/api/runs/${id}/feed?after=${after}`)) as any[]) { after = e.seq; for (const i of e.items) console.log(`[${i.kind}] ${i.text}`); }
        const r = await api(`/api/runs/${id}`);
        if (!['pending', 'starting', 'running'].includes(r.state)) { console.log(`— ${r.state}${r.waitingFor ? ` (${r.waitingFor})` : ''}`); return; }
        await new Promise(res => setTimeout(res, 700));
      }
    }
    default: console.log(HELP); if (cmd && cmd !== 'help' && cmd !== '--help') process.exit(2);
  }
}
main().catch(e => { console.error(`erreur: ${(e as Error).message}`); process.exit(1); });
