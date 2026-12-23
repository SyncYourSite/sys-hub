import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { makeHub, waitFor, stubCalls, type TestHub } from './helpers.ts';
import { createServerFor } from '../src/server.ts';
import { defaultConf, readProjectConf, validateProjectConf, writeProjectConf, teamOfStep, serversFor, extrasFor, type ProjectConf } from '../src/projectconf.ts';
import type { Step } from '../src/pipeline.ts';
import type { NodeConf, RunRow } from '../src/types.ts';

// deux machines build, une qa, une VM Docker sans agent
const NODES: NodeConf[] = [
  { id: 'b1', caps: ['build'], max_parallel: 2 },
  { id: 'b2', caps: ['build'], max_parallel: 2 },
  { id: 'q1', caps: ['qa'], max_parallel: 2 },
  { id: 'vm', caps: ['docker'], max_parallel: 2 },
];
const ROLES = new Set(['build', 'fix', 'qa', 'reviewer', 'manager', 'architect', 'security']);
const CTX = { nodes: NODES, roles: ROLES, mcp: new Set(['xcode', 'playwright']), pipelines: ['demo/feature-standard.yml', 'demo/team-feature.yml'] };
const check = (input: unknown, ctx: Partial<typeof CTX> = {}) => validateProjectConf(input, 'demo', { ...CTX, ...ctx });
const errs = (input: unknown, ctx: Partial<typeof CTX> = {}) => check(input, ctx).errors.join(' | ');

/** Un dossier Brains jetable, effacé après usage. */
function withBrains(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'syshub-conf-'));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const writeTeam = (dir: string, text: string) => { mkdirSync(join(dir, 'projects', 'demo'), { recursive: true }); writeFileSync(join(dir, 'projects', 'demo', 'team.yml'), text); };

describe('réglages du projet: validation (validateProjectConf)', () => {
  it('réglages valides: version propre (doublons retirés, nom d\'application en minuscules)', () => {
    const v = check({
      workflow: 'demo/feature-standard.yml',
      dev: { servers: ['b2', 'b1', 'b2'], manager: true, managerRole: 'architect', workers: 3, role: 'build', tools: ['Edit', 'Bash(npm test)', 'Edit'], mcp: ['xcode'] },
      test: { servers: ['q1'], testers: 2, role: 'qa', tools: [], mcp: ['playwright'] },
      security: { enabled: true, servers: ['q1'], role: 'security' },
      hosts: [{ node: 'vm', mode: 'host' }],
      apps: [{ name: ' Web ', server: 'vm' }],
    });
    assert.deepEqual(v.errors, []);
    assert.deepEqual(v.conf, {
      project: 'demo', exists: true, workflow: 'demo/feature-standard.yml',
      dev: { servers: ['b2', 'b1'], role: 'build', tools: ['Edit', 'Bash(npm test)'], mcp: ['xcode'], manager: true, managerRole: 'architect', workers: 3 },
      test: { servers: ['q1'], role: 'qa', tools: [], mcp: ['playwright'], testers: 2 },
      security: { servers: ['q1'], role: 'security', tools: [], mcp: [], enabled: true },
      hosts: [{ node: 'vm', mode: 'host' }],
      apps: [{ name: 'web', server: 'vm' }],
      sessions: { reuse: true }, permissions: 'auto', links: [], base: '',
    });
    assert.equal(check({ dev: { manager_role: 'architect' } }).conf!.dev.managerRole, 'architect', 'clé du fichier YAML acceptée aussi');
  });

  it('sessions.reuse (reprendre la session précédente): oui ou non, oui si absent; tout autre type refusé', () => {
    assert.equal(check({}).conf!.sessions.reuse, true, 'absent: oui');
    assert.equal(check({ sessions: {} }).conf!.sessions.reuse, true);
    assert.equal(check({ sessions: null }).conf!.sessions.reuse, true);
    assert.equal(check({ sessions: { reuse: false } }).conf!.sessions.reuse, false);
    assert.equal(check({ sessions: { reuse: true } }).conf!.sessions.reuse, true);
    for (const reuse of ['false', 0, 1, 'oui', null, [], {}]) {
      const v = check({ sessions: { reuse } });
      assert.equal(v.conf, undefined, JSON.stringify(reuse));
      assert.deepEqual(v.errors, ['Sessions : « reprendre la session précédente » doit valoir oui ou non (true ou false)'], JSON.stringify(reuse));
    }
    for (const sessions of [true, 'non', 3, ['reuse']]) assert.deepEqual(check({ sessions }).errors, ['Sessions : réglages invalides'], JSON.stringify(sessions));
  });

  it('corps vide (ou pas un objet): les valeurs par défaut, prêtes à enregistrer', () => {
    const d = { ...defaultConf('demo', NODES, ROLES), exists: true };
    for (const input of [{}, null, 'texte', 42]) assert.deepEqual(check(input), { conf: d, errors: [] }, `entrée ${JSON.stringify(input)}`);
  });

  it('serveur inconnu ou VM Docker sans agent dans une équipe: refusés', () => {
    assert.match(errs({ dev: { servers: ['fantome'] } }), /DEV : serveur inconnu « fantome »/);
    assert.match(errs({ dev: { servers: ['vm'] } }), /DEV : « vm » n'héberge que des conteneurs \(pas d'agent\)/);
    assert.match(errs({ test: { servers: ['vm'] } }), /TEST : « vm » n'héberge que des conteneurs/);
    assert.match(errs({ security: { servers: ['fantome'] } }), /SÉCURITÉ : serveur inconnu « fantome »/);
    assert.equal(check({ dev: { servers: ['fantome'] } }).conf, undefined, 'rien d\'enregistrable tant qu\'il reste une erreur');
    // une machine Docker qui porte aussi des agents reste un serveur d'agents
    const mix: NodeConf[] = [...NODES, { id: 'mix', caps: ['build', 'docker'], max_parallel: 1 }];
    assert.deepEqual(check({ dev: { servers: ['mix'] }, hosts: [{ node: 'mix' }] }, { nodes: mix }).errors, []);
    // une équipe qui travaille a besoin d'au moins un serveur
    assert.match(errs({ dev: { servers: [] } }), /DEV : choisis au moins un serveur/);
    assert.match(errs({ test: { servers: [] } }), /TEST : choisis au moins un serveur/);
    assert.match(errs({ security: { servers: [] } }), /SÉCURITÉ : choisis au moins un serveur/);
    assert.deepEqual(check({ dev: { servers: [], manager: false, workers: 0 }, test: { servers: [], testers: 0 }, security: { enabled: false, servers: [] } }).errors, [], 'équipes vides: aucun serveur demandé');
  });

  it('rôle inconnu, rôle du manager inconnu (vérifié seulement s\'il y a un manager)', () => {
    assert.match(errs({ dev: { role: 'astronaute' } }), /DEV : rôle inconnu « astronaute »/);
    assert.match(errs({ test: { role: 'astronaute' } }), /TEST : rôle inconnu « astronaute »/);
    assert.match(errs({ security: { role: 'astronaute' } }), /SÉCURITÉ : rôle inconnu « astronaute »/);
    assert.match(errs({ dev: { managerRole: 'chef' } }), /DEV : rôle du manager inconnu « chef »/);
    assert.match(errs({ dev: { manager_role: 'chef' } }), /DEV : rôle du manager inconnu « chef »/);
    assert.deepEqual(check({ dev: { manager: false, managerRole: 'chef' } }).errors, [], 'sans manager, son rôle ne compte pas');
  });

  it('outil invalide refusé (Outil ou Outil(motif), une seule ligne, 30 au plus)', () => {
    for (const bad of ['rm -rf /', 'Bash(npm test', 'Bash()', 'Bash(a\nb)', '1Edit', 'Edit,Bash']) assert.match(errs({ dev: { tools: [bad] } }), /DEV : outil invalide/, JSON.stringify(bad));
    assert.match(errs({ test: { tools: ['rm -rf /'] } }), /TEST : outil invalide « rm -rf \/ »/);
    assert.deepEqual(check({ dev: { tools: ['Edit', 'Bash(npm test)', 'Bash(git commit:*)', 'WebFetch(domain:example.com)'] } }).errors, []);
    assert.match(errs({ dev: { tools: Array.from({ length: 31 }, (_, k) => `Outil${k}`) } }), /DEV : 30 outils au plus/);
  });

  it('MCP absent de la config MCP (Connexions) ou nom invalide: refusé', () => {
    assert.match(errs({ dev: { mcp: ['fantome'] } }), /DEV : MCP « fantome » absent de la config MCP \(Connexions\)/);
    assert.match(errs({ security: { mcp: ['Pas Un Nom'] } }), /SÉCURITÉ : nom de MCP invalide « Pas Un Nom »/);
    assert.match(errs({ dev: { mcp: ['xcode'] } }, { mcp: new Set() }), /DEV : MCP « xcode » absent/, 'sans config MCP: aucun MCP en plus');
    const v = check({ dev: { mcp: ['xcode'] }, test: { mcp: ['playwright', 'playwright'] } });
    assert.deepEqual(v.errors, []); assert.deepEqual(v.conf!.test.mcp, ['playwright']);
  });

  it('nombre de devs et de testeurs: entier de 0 à 12', () => {
    for (const w of [-1, 13, 2.5, 'beaucoup']) assert.match(errs({ dev: { workers: w } }), /DEV : nombre de devs : entre 0 et 12/, String(w));
    for (const n of [-1, 13]) assert.match(errs({ test: { testers: n } }), /TEST : nombre de testeurs : entre 0 et 12/, String(n));
    const v = check({ dev: { workers: 0 }, test: { testers: 12 } });
    assert.deepEqual(v.errors, []); assert.equal(v.conf!.dev.workers, 0); assert.equal(v.conf!.test.testers, 12);
    assert.equal(check({ dev: { workers: '4' } }).conf!.dev.workers, 4, 'nombre venu d\'un champ texte');
  });

  it('hébergement: serveur inconnu ou sans la capacité docker refusé, doublons ignorés', () => {
    assert.match(errs({ hosts: [{ node: 'b1', mode: 'host' }] }), /Hébergement : « b1 » n'a pas Docker \(capacité docker, page Serveurs\)/);
    assert.match(errs({ hosts: [{ node: 'fantome' }] }), /Hébergement : serveur inconnu « fantome »/);
    assert.deepEqual(check({ hosts: [{ node: 'vm', mode: 'host' }, { node: 'vm', mode: 'test-host' }, { mode: 'host' }] }).conf!.hosts, [{ node: 'vm', mode: 'host' }]);
    assert.deepEqual(check({ hosts: [{ node: 'vm', mode: 'autre' }] }).conf!.hosts, [{ node: 'vm', mode: 'test-host' }], 'mode inconnu: tests + conteneurs');
    assert.deepEqual(check({ hosts: [] }).conf!.hosts, [], 'liste vide: aucun hébergement');
  });

  it('applications: nom invalide, en double, ou serveur hors hébergement refusés', () => {
    assert.match(errs({ apps: [{ name: 'mon app!', server: 'vm' }] }), /Application « mon app! » : nom invalide/);
    assert.match(errs({ apps: [{ name: '  ', server: 'vm' }] }), /Application « \? » : nom invalide/);
    assert.match(errs({ apps: [{ name: 'web', server: 'vm' }, { name: 'WEB', server: 'vm' }] }), /Application « web » en double/);
    assert.match(errs({ apps: [{ name: 'web', server: 'b1' }] }), /Application « web » : choisis un de tes serveurs d'hébergement/);
    assert.match(errs({ hosts: [], apps: [{ name: 'web', server: 'vm' }] }), /Application « web » : choisis un de tes serveurs d'hébergement/, 'vm retirée de l\'hébergement');
    assert.match(errs({ apps: Array.from({ length: 31 }, (_, k) => ({ name: `app${k}`, server: 'vm' })) }), /30 applications au plus/);
    assert.deepEqual(check({ apps: [{ name: 'web', server: 'vm' }, { name: 'api_2', server: 'vm' }] }).conf!.apps, [{ name: 'web', server: 'vm' }, { name: 'api_2', server: 'vm' }]);
  });

  it('workflow par défaut: un workflow du projet, sinon refusé', () => {
    assert.match(errs({ workflow: 'demo/absent.yml' }), /workflow par défaut inconnu « demo\/absent\.yml »/);
    assert.match(errs({ workflow: 'autre/feature-standard.yml' }), /workflow par défaut inconnu/, 'workflow d\'un autre projet');
    assert.match(errs({ workflow: '../../etc/passwd' }), /workflow par défaut inconnu/);
    assert.match(errs({ workflow: 'demo/feature-standard.yml' }, { pipelines: [] }), /workflow par défaut inconnu/);
    assert.equal(check({ workflow: ' demo/team-feature.yml ' }).conf!.workflow, 'demo/team-feature.yml');
    assert.equal(check({ workflow: '' }).conf!.workflow, '', 'aucun workflow par défaut');
  });

  it('sans rôle « manager » dans les Brains: le rôle du manager omis prend celui des réglages par défaut',
    () => {
      const roles = new Set(['build', 'qa', 'architect', 'security']);
      assert.equal(defaultConf('demo', NODES, roles).dev.managerRole, 'architect');
      const v = check({ dev: { servers: ['b1'], workers: 2 } }, { roles });
      assert.deepEqual(v.errors, []);
      assert.equal(v.conf?.dev.managerRole, 'architect');
    });

  it('les réglages par défaut passent la validation, même sans serveur build ni qa',
    () => {
      const nodes: NodeConf[] = [{ id: 'mac', caps: ['ios'], max_parallel: 2 }];
      const d = defaultConf('demo', nodes, ROLES);
      assert.deepEqual(d.dev.servers, ['mac']);
      assert.deepEqual(validateProjectConf(d, 'demo', { ...CTX, nodes }).errors, [], 'enregistrer la page sans rien changer');
      assert.deepEqual([d.test.servers, d.security.servers], [['mac'], ['mac']]);
    });
});

describe('réglages du projet: lecture et écriture (Brains: projects/<projet>/team.yml)', () => {
  it('fichier absent: valeurs par défaut, exists=false', () => withBrains(dir => {
    const c = readProjectConf(dir, 'demo', NODES, ROLES);
    assert.equal(c.exists, false);
    assert.deepEqual(c, defaultConf('demo', NODES, ROLES));
  }));

  it('YAML abîmé ou pas un objet: valeurs par défaut (exists=false), sans erreur', () => withBrains(dir => {
    for (const text of ['dev: { servers: [b1\n  workers: : :\n', 'dev:\n\t- tab\n', 'a: 1\na: 2\n', 'juste une phrase\n', '42\n']) {
      writeTeam(dir, text);
      assert.deepEqual(readProjectConf(dir, 'demo', NODES, ROLES), defaultConf('demo', NODES, ROLES), JSON.stringify(text));
    }
  }));

  it('YAML dont la racine est une liste: valeurs par défaut (exists=false)',
    () => withBrains(dir => {
      writeTeam(dir, '- dev\n- test\n');
      const c = readProjectConf(dir, 'demo', NODES, ROLES);
      assert.equal(c.exists, false, 'sinon le moteur applique dev.workers=2 aux équipes et le projet passe pour configuré');
      assert.deepEqual(c, defaultConf('demo', NODES, ROLES));
    }));

  it('écriture puis lecture: mêmes réglages, YAML lisible, écriture atomique', () => withBrains(dir => {
    const conf = check({
      workflow: 'demo/feature-standard.yml',
      dev: { servers: ['b2', 'b1'], manager: true, managerRole: 'architect', workers: 4, role: 'fix', tools: ['Edit', 'Bash(npm test)'], mcp: ['xcode'] },
      test: { servers: ['q1'], testers: 3, role: 'qa', mcp: ['playwright'] },
      security: { enabled: true, servers: ['b2'], role: 'reviewer', tools: ['Read'] },
      hosts: [{ node: 'vm', mode: 'host' }], apps: [{ name: 'web', server: 'vm' }, { name: 'api', server: 'vm' }],
    }).conf!;
    const rel = writeProjectConf(dir, conf);
    assert.equal(rel, 'projects/demo/team.yml');
    const f = join(dir, rel);
    assert.ok(!existsSync(`${f}.tmp`), 'pas de fichier temporaire laissé');
    const text = readFileSync(f, 'utf8');
    assert.match(text, /^# Réglages du projet demo/);
    const y = parseYaml(text);
    assert.equal(y.workflow, 'demo/feature-standard.yml'); assert.equal(y.dev.manager_role, 'architect'); assert.equal(y.dev.workers, 4);
    assert.equal(y.test.tools, undefined, 'liste vide: pas écrite');
    assert.deepEqual(readProjectConf(dir, 'demo', NODES, ROLES), conf);
    // réécriture: sans workflow, sans manager ni devs, sécurité coupée, aucun hébergement
    const conf2 = check({ dev: { servers: ['b1'], manager: false, workers: 0 }, security: { enabled: false, servers: [] }, hosts: [] }).conf!;
    writeProjectConf(dir, conf2);
    assert.equal(parseYaml(readFileSync(f, 'utf8')).workflow, undefined);
    assert.deepEqual(readProjectConf(dir, 'demo', NODES, ROLES), conf2);
  }));

  it('lecture d\'un fichier partiel: complété par les valeurs par défaut (rôle du manager compris)', () => withBrains(dir => {
    writeTeam(dir, 'dev:\n  workers: 5\nsecurity:\n  enabled: false\n');
    const d = defaultConf('demo', NODES, ROLES); const c = readProjectConf(dir, 'demo', NODES, ROLES);
    assert.equal(c.exists, true);
    assert.equal(c.dev.workers, 5); assert.deepEqual(c.dev.servers, d.dev.servers); assert.equal(c.dev.manager, true);
    assert.equal(c.security.enabled, false); assert.deepEqual(c.security.servers, d.security.servers);
    assert.deepEqual(c.test, d.test); assert.deepEqual(c.hosts, d.hosts); assert.deepEqual(c.apps, []);
    assert.equal(readProjectConf(dir, 'demo', NODES, new Set(['build', 'qa', 'architect'])).dev.managerRole, 'architect', 'sans manager.md: repli comme defaultConf');
    assert.deepEqual(c.sessions, { reuse: true }, 'fichier d\'avant la reprise des sessions: reprise permise');
  }));

  it('sessions.reuse: écrit dans team.yml et relu; un « non » écrit à la main (false, no, off, non, "false", 0, sessions: false) coupe la reprise', () => withBrains(dir => {
    const off = check({ sessions: { reuse: false } }).conf!;
    writeProjectConf(dir, off);
    const text = readFileSync(join(dir, 'projects', 'demo', 'team.yml'), 'utf8');
    assert.deepEqual(parseYaml(text).sessions, { reuse: false });
    assert.match(text, /^# sessions\.reuse: /m, 'expliqué en tête du fichier');
    assert.deepEqual(readProjectConf(dir, 'demo', NODES, ROLES), off);
    writeProjectConf(dir, check({}).conf!);
    assert.deepEqual(parseYaml(readFileSync(join(dir, 'projects', 'demo', 'team.yml'), 'utf8')).sessions, { reuse: true });
    assert.equal(readProjectConf(dir, 'demo', NODES, ROLES).sessions.reuse, true);
    // un opt-out écrit à la main n'est jamais lu « oui » en silence; tout le reste (absent, true, yes, oui…) garde la reprise
    for (const [yaml, reuse] of [['sessions:\n  reuse: false\n', false], ['sessions:\n  reuse: "non"\n', false], ['sessions: false\n', false], ['sessions:\n  reuse: 0\n', false],
      ['sessions:\n  reuse: no\n', false], ['sessions:\n  reuse: OFF\n', false], ['sessions:\n  reuse: Non\n', false], ['sessions:\n  reuse: "false"\n', false], ['sessions:\n  reuse: "0"\n', false],
      ['sessions:\n  reuse: true\n', true], ['sessions:\n  reuse: yes\n', true], ['sessions:\n  reuse: oui\n', true], ['sessions: {}\n', true], ['sessions: true\n', true], ['dev:\n  workers: 2\n', true]] as const) {
      writeTeam(dir, yaml);
      assert.equal(readProjectConf(dir, 'demo', NODES, ROLES).sessions.reuse, reuse, yaml);
    }
  }));

  it('nom de projet invalide: ni lecture ni écriture hors de projects/', () => withBrains(dir => {
    for (const p of ['../evil', 'a/b', '.cache', '']) {
      assert.throws(() => readProjectConf(dir, p, NODES, ROLES), /nom de projet invalide/, p);
      assert.throws(() => writeProjectConf(dir, defaultConf(p, NODES, ROLES)), /nom de projet invalide/, p);
    }
    assert.ok(!existsSync(join(dir, 'evil')) && !existsSync(join(dir, 'projects')), 'rien d\'écrit');
  }));

  it('un dépôt avec des points dans son nom (ex. acme.github.io) a aussi ses réglages',
    () => withBrains(dir => {
      const p = 'acme.github.io';
      assert.equal(writeProjectConf(dir, { ...defaultConf(p, NODES, ROLES), exists: true }), `projects/${p}/team.yml`);
      assert.equal(readProjectConf(dir, p, NODES, ROLES).exists, true);
    }));
});

describe('réglages par défaut (defaultConf)', () => {
  it('déduits des capacités: build → DEV, qa → TEST et SÉCURITÉ, docker → hébergement', () => {
    assert.deepEqual(defaultConf('demo', NODES, ROLES), {
      project: 'demo', exists: false, workflow: '',
      dev: { servers: ['b1', 'b2'], manager: true, managerRole: 'manager', workers: 2, role: 'build', tools: [], mcp: [] },
      test: { servers: ['q1'], testers: 1, role: 'qa', tools: [], mcp: [] },
      security: { enabled: true, servers: ['q1'], role: 'security', tools: [], mcp: [] },
      hosts: [{ node: 'vm', mode: 'test-host' }], apps: [],
      sessions: { reuse: true }, permissions: 'auto', links: [], base: '',
    });
  });

  it('sans serveur build: DEV sur les serveurs d\'agents (jamais une VM Docker seule); sans qa: TEST et SÉCURITÉ sur les serveurs build', () => {
    assert.deepEqual(defaultConf('demo', [{ id: 'q1', caps: ['qa'], max_parallel: 1 }, { id: 'vm', caps: ['docker'], max_parallel: 1 }]).dev.servers, ['q1']);
    const c = defaultConf('demo', [{ id: 'b1', caps: ['build'], max_parallel: 1 }, { id: 'vm', caps: ['docker'], max_parallel: 1 }]);
    assert.deepEqual(c.test.servers, ['b1']); assert.deepEqual(c.security.servers, ['b1']); assert.deepEqual(c.hosts, [{ node: 'vm', mode: 'test-host' }]);
  });

  it('rôle absent des Brains: repli sur le plus proche qui existe', () => {
    assert.equal(defaultConf('demo', NODES, new Set(['build', 'qa', 'reviewer', 'manager'])).security.role, 'reviewer', 'pas de security → reviewer');
    assert.equal(defaultConf('demo', NODES, new Set(['build', 'qa'])).security.role, 'qa');
    const c = defaultConf('demo', NODES, new Set(['architect', 'fix', 'reviewer']));
    assert.deepEqual([c.dev.managerRole, c.dev.role, c.test.role, c.security.role], ['architect', 'fix', 'reviewer', 'reviewer']);
    const n = defaultConf('demo', NODES);
    assert.deepEqual([n.dev.managerRole, n.dev.role, n.test.role, n.security.role], ['manager', 'build', 'qa', 'security'], 'sans liste de rôles: les noms habituels');
  });
});

describe('équipe d\'une étape (teamOfStep, serversFor, extrasFor)', () => {
  // DEV sur b1, TEST sur q1, SÉCURITÉ sur b2: chaque équipe a ses serveurs, ses outils et ses MCP
  const C = check({
    dev: { servers: ['b1'], tools: ['Edit'], mcp: ['xcode'] },
    test: { servers: ['q1'], tools: ['Bash(npm test)'], mcp: ['playwright'] },
    security: { servers: ['b2'], tools: ['Read'] },
  }).conf!;
  const OFF: ProjectConf = { ...C, security: { ...C.security, enabled: false } };
  const agent = (role: string) => ({ type: 'agent', role, id: `s-${role}` });
  const script = (name: string) => ({ type: 'script', script: name, id: name });

  it('rôle manager ou architect → manager; build, fix et l\'équipe de devs → dev', () => {
    for (const r of ['manager', 'architect', 'Architect']) assert.equal(teamOfStep(agent(r), C), 'manager', r);
    assert.equal(teamOfStep(agent('reviewer'), { ...C, dev: { ...C.dev, managerRole: 'reviewer' } }), 'manager', 'le rôle du manager choisi dans les réglages');
    for (const r of ['build', 'fix']) assert.equal(teamOfStep(agent(r), C), 'dev', r);
    assert.equal(teamOfStep({ type: 'team', role: 'build', id: 'devs' }, C), 'dev');
  });

  it('qa → test; rôle sécurité → security, ou test quand la sécurité est coupée', () => {
    for (const r of ['qa', 'QA', 'tester']) assert.equal(teamOfStep(agent(r), C), 'test', r);
    assert.equal(teamOfStep(agent('reviewer'), { ...C, test: { ...C.test, role: 'reviewer' } }), 'test', 'le rôle choisi pour TEST');
    for (const r of ['security', 'audit']) assert.equal(teamOfStep(agent(r), C), 'security', r);
    assert.equal(teamOfStep(agent('reviewer'), { ...C, security: { ...C.security, role: 'reviewer' } }), 'security', 'le rôle choisi pour SÉCURITÉ');
    assert.equal(teamOfStep(agent('security'), OFF), 'test');
  });

  it('scripts: scan → security (test si coupée), preview → test; porte, entrée, commande, fusion → aucune équipe', () => {
    assert.equal(teamOfStep(script('scan'), C), 'security');
    assert.equal(teamOfStep(script('scan'), OFF), 'test');
    assert.equal(teamOfStep(script('preview'), C), 'test');
    assert.equal(teamOfStep(script('merge'), C), null);
    for (const type of ['gate', 'input', 'command']) assert.equal(teamOfStep({ type, role: 'build', id: type }, C), null, type);
  });

  it('serversFor: les serveurs de l\'équipe de l\'étape; null sans réglages enregistrés', () => {
    assert.deepEqual(serversFor(agent('manager'), C), ['b1']);
    assert.deepEqual(serversFor(agent('build'), C), ['b1']);
    assert.deepEqual(serversFor({ type: 'team', role: 'build', id: 'devs' }, C), ['b1']);
    assert.deepEqual(serversFor(agent('qa'), C), ['q1']);
    assert.deepEqual(serversFor(agent('security'), C), ['b2']);
    assert.deepEqual(serversFor(agent('security'), OFF), ['q1'], 'sécurité coupée: les serveurs de TEST');
    assert.deepEqual(serversFor(script('scan'), C), ['b2']);
    assert.deepEqual(serversFor(script('scan'), OFF), ['q1']);
    assert.deepEqual(serversFor(script('preview'), C), ['q1']);
    assert.equal(serversFor(script('merge'), C), null);
    assert.equal(serversFor({ type: 'gate', id: 'review' }, C), null);
    assert.equal(serversFor(agent('build'), null), null);
    assert.equal(serversFor(agent('build'), { ...C, exists: false }), null, 'pas de team.yml: aucune restriction');
    assert.equal(serversFor(agent('qa'), { ...C, test: { ...C.test, servers: [] } }), null, 'équipe sans serveur: aucune restriction');
  });

  it('extrasFor: outils et MCP de l\'équipe du rôle', () => {
    assert.deepEqual(extrasFor('build', C), { tools: ['Edit'], mcp: ['xcode'] });
    assert.deepEqual(extrasFor('manager', C), { tools: ['Edit'], mcp: ['xcode'] }, 'le manager fait partie de DEV');
    assert.deepEqual(extrasFor('qa', C), { tools: ['Bash(npm test)'], mcp: ['playwright'] });
    assert.deepEqual(extrasFor('security', C), { tools: ['Read'], mcp: [] });
    assert.deepEqual(extrasFor('security', OFF), { tools: ['Bash(npm test)'], mcp: ['playwright'] }, 'sécurité coupée: ceux de TEST');
    const none = { tools: [], mcp: [] };
    assert.deepEqual(extrasFor(undefined, C), none);
    assert.deepEqual(extrasFor('build', null), none);
    assert.deepEqual(extrasFor('build', { ...C, exists: false }), none);
  });
});

// ───────────── moteur et API: un hub de test (faux claude), deux machines build et une qa ─────────────
const HUB_NODES = [{ id: 'b1', caps: ['build'], max_parallel: 2 }, { id: 'b2', caps: ['build'], max_parallel: 2 }, { id: 'q1', caps: ['qa'], max_parallel: 2 }];
const ONE_STEP = `
name: t-conf
repo: demo
steps:
  - { id: task, type: input }
  - { id: build, type: agent, role: build, node_cap: build, prompt: "STUB say ok" }
edges:
  - { id: e_start, from: task, to: build }
`;
/** Le manager écrit la liste des tâches (JSON sur une ligne: les retours à la ligne des « details » en \u000a). */
const tasksLine = (tasks: { id: string; title: string; details: string }[]) => `STUB write .hub/tasks.json ${JSON.stringify({ tasks }).replace(/\\n/g, '\\u000a')}`;
const TEAM = `
name: t-conf-team
repo: demo
steps:
  - { id: task, type: input }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    prompt: |
      ${tasksLine([
        { id: 'a', title: 'Fichier A', details: 'STUB sleep 1\nSTUB write a.txt A\nSTUB commit a' },
        { id: 'b', title: 'Fichier B', details: 'STUB sleep 1\nSTUB write b.txt B\nSTUB commit b' },
        { id: 'c', title: 'Fichier C', details: 'STUB write c.txt C\nSTUB commit c' },
      ])}
  - { id: devs, type: team, role: build, node_cap: build, agents: 3 }
edges:
  - { id: e_start, from: task, to: manager, handoff: { task: true } }
  - { id: e_devs, from: manager, to: devs, label: "Fais ta tâche." }
`;
const TEAM_STEP: Step = { id: 'devs', type: 'team', role: 'build', node_cap: 'build', agents: 3 };
// même équipe, mais le dépôt n'est donné que sur les étapes (pas de repo au niveau du workflow)
const TEAM_STEP_REPO = `
name: t-conf-team-repo
steps:
  - { id: task, type: input }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    repo: demo
    prompt: |
      ${tasksLine([
        { id: 'a', title: 'Fichier A', details: 'STUB write a.txt A\nSTUB commit a' },
        { id: 'b', title: 'Fichier B', details: 'STUB write b.txt B\nSTUB commit b' },
      ])}
  - { id: devs, type: team, role: build, node_cap: build, agents: 3, repo: demo }
edges:
  - { id: e_start, from: task, to: manager, handoff: { task: true } }
  - { id: e_devs, from: manager, to: devs, label: "Fais ta tâche." }
`;

const prState = (t: TestHub, id: string) => t.hub.db.get<{ state: string; stuck_reason: string | null }>('SELECT state, stuck_reason FROM pipeline_runs WHERE id=?', id)!;
const stepRuns = (t: TestHub, pr: string, step: string) => t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NOT \'sync\' ORDER BY created_at, id', pr, step);
const waitPipe = (t: TestHub, id: string, st: string, ms = 40_000) => waitFor(() => prState(t, id).state === st && prState(t, id), ms, `pipeline ${id} → ${st} (actuel: ${JSON.stringify(prState(t, id))})`);
/** Enregistre des réglages validés comme la page « Réglages du projet », puis vide le cache du hub. */
function saveConf(t: TestHub, input: unknown): ProjectConf {
  const v = validateProjectConf(input, 'demo', { nodes: t.hub.nodes(), roles: t.hub.ctx().roles ?? new Set(), mcp: new Set(), pipelines: t.hub.pipelinesOf('demo') });
  assert.deepEqual(v.errors, []);
  writeProjectConf(t.sb.brains, v.conf!); t.hub.forgetConf();
  return v.conf!;
}

describe('moteur: les workflows du projet suivent ses réglages', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: HUB_NODES }); });
  after(async () => { await t.close(); });

  it('sans réglages: l\'étape build part sur le premier serveur build libre (b1)', async () => {
    assert.equal(t.hub.confOf('demo').exists, false);
    const id = await t.hub.engine.start(ONE_STEP, 'Sans réglages');
    await waitPipe(t, id, 'done');
    assert.equal(stepRuns(t, id, 'build')[0]!.node_id, 'b1');
  });

  it('confOf: lu au plus toutes les 2 s, forgetConf relit tout de suite', () => {
    const a = saveConf(t, { dev: { workers: 4 } });
    assert.equal(t.hub.confOf('demo').dev.workers, 4);
    writeProjectConf(t.sb.brains, { ...a, dev: { ...a.dev, workers: 5 } });
    assert.equal(t.hub.confOf('demo').dev.workers, 4, 'encore en cache');
    t.hub.forgetConf('demo');
    assert.equal(t.hub.confOf('demo').dev.workers, 5);
  });

  it('DEV limité à b2: l\'étape build part sur b2 (même occupé), avec les outils de l\'équipe DEV', async () => {
    saveConf(t, { dev: { servers: ['b2'], tools: ['Bash(npm test)'] }, test: { tools: ['Bash(npx playwright test)'] } });
    const ids = await Promise.all([t.hub.engine.start(ONE_STEP, 'Réglages A'), t.hub.engine.start(ONE_STEP, 'Réglages B')]);
    for (const id of ids) await waitPipe(t, id, 'done');
    const calls = stubCalls(t.sb);
    for (const id of ids) {
      const r = stepRuns(t, id, 'build')[0]!;
      assert.equal(r.node_id, 'b2', 'jamais sur b1, hors de l\'équipe DEV');
      const tools = JSON.parse(r.task).allowedTools as string[];
      assert.ok(tools.includes('Bash(npm test)'), `outil de l'équipe DEV ajouté (${tools.join(', ')})`);
      assert.ok(!tools.includes('Bash(npx playwright test)'), 'pas ceux de TEST');
      const call = calls.find(c => c.cwd.endsWith(r.id));
      assert.ok(call, 'le faux claude a tourné pour ce run');
      assert.match(call.cwd, /\/nodes\/b2\/work\//, 'dans l\'espace de travail de b2');
      assert.ok(call.args[call.args.indexOf('--allowedTools') + 1]!.split(',').includes('Bash(npm test)'), 'claude reçoit l\'outil');
    }
  });

  it('DEV sur un serveur sans la capacité build: l\'étape attend, avec un message clair (jamais hors des serveurs choisis)', async () => {
    saveConf(t, { dev: { servers: ['q1'] } });
    const id = await t.hub.engine.start(ONE_STEP, 'Repli');
    await waitPipe(t, id, 'stuck');
    assert.match(prState(t, id).stuck_reason ?? '', /aucun serveur de l'équipe \(q1\) n'a la capacité « build » : ajoute-en un dans Réglages du projet/);
    assert.deepEqual(stepRuns(t, id, 'build'), [], 'aucune session lancée ailleurs');
    await t.hub.engine.cancel(id);
  });

  it('dev.workers = 1: une équipe déclarée avec agents: 3 n\'a jamais plus d\'un dev à la fois', async () => {
    assert.equal(t.hub.engine.agentsOf(TEAM_STEP, 'autre'), 3, 'sans réglages: le nombre de l\'étape');
    saveConf(t, { dev: { workers: 1 } });
    assert.equal(t.hub.engine.agentsOf(TEAM_STEP, 'demo'), 1);
    const id = await t.hub.engine.start(TEAM, 'Trois fichiers, un dev à la fois');
    let max = 0;
    await waitFor(() => {
      const live = t.hub.db.get<{ c: number }>(`SELECT COUNT(*) c FROM runs WHERE pipeline_run_id=? AND step_id='devs' AND (purpose IS NULL OR purpose <> 'merge') AND state IN ('pending','starting','running')`, id)!.c;
      max = Math.max(max, live);
      const st = prState(t, id).state; assert.notEqual(st, 'stuck', `bloqué: ${prState(t, id).stuck_reason}`);
      return st === 'done';
    }, 60_000, 'équipe terminée');
    assert.equal(max, 1, 'jamais deux devs en même temps');
    const devs = stepRuns(t, id, 'devs').filter(r => r.purpose !== 'merge');
    assert.equal(devs.length, 3);
    for (let k = 1; k < devs.length; k++) assert.ok(devs[k]!.created_at >= devs[k - 1]!.finished_at!, `le dev ${k + 1} attend la fin du précédent`);
    const view = (t.hub.engine.snapshot(id)!.steps.find(s => s.id === 'devs') as any).team;
    assert.equal(view.agents, 1);
    assert.deepEqual(view.tasks.map((x: any) => [x.key, x.state, x.agent]), [['a', 'done', 1], ['b', 'done', 1], ['c', 'done', 1]]);
    assert.match(JSON.parse(stepRuns(t, id, 'manager')[0]!.task).prompt, /jusqu'à 1 en même temps/, 'le manager sait qu\'il n\'a qu\'un dev');
    assert.match(JSON.parse(devs[0]!.task).prompt, /tu es le dev 1 d'une équipe de 1\)/);
  });

  it('test.testers règle une équipe de testeurs; 0 dev: le workflow attend avant même de lancer le manager', async () => {
    const QA_TEAM: Step = { id: 'qa', type: 'team', role: 'qa', node_cap: 'qa', agents: 3 };
    saveConf(t, { test: { testers: 2 } });
    assert.equal(t.hub.engine.agentsOf(QA_TEAM, 'demo'), 2, 'équipe de testeurs: test.testers');
    assert.equal(t.hub.engine.agentsOf(TEAM_STEP, 'demo'), 2, 'équipe de devs: dev.workers (2 par défaut)');
    saveConf(t, { dev: { workers: 0 } });
    assert.equal(t.hub.engine.agentsOf(TEAM_STEP, 'demo'), 0, '0 est respecté (plus de repli sur agents: 3)');
    const id = await t.hub.engine.start(TEAM, 'Personne pour coder');
    await waitPipe(t, id, 'stuck');
    assert.match(prState(t, id).stuck_reason ?? '', /devs : les réglages du projet ne prévoient aucun agent pour cette équipe \(0\)/);
    assert.deepEqual(stepRuns(t, id, 'manager'), [], 'le manager ne travaille pas pour rien');
    await t.hub.engine.cancel(id);
  });

  it('repo donné sur les étapes seulement: missions et vue de l\'équipe suivent aussi dev.workers',
    async () => {
      saveConf(t, { dev: { workers: 1 } });
      const id = await t.hub.engine.start(TEAM_STEP_REPO, 'Repo sur les étapes');
      await waitPipe(t, id, 'done');
      const devs = stepRuns(t, id, 'devs').filter(r => r.purpose !== 'merge');
      assert.equal(devs.length, 2);
      assert.ok(devs[1]!.created_at >= devs[0]!.finished_at!, 'un seul dev à la fois: le réglage est bien appliqué au lancement');
      assert.match(JSON.parse(stepRuns(t, id, 'manager')[0]!.task).prompt, /jusqu'à 1 en même temps/, 'le manager planifie pour un seul dev');
      assert.match(JSON.parse(devs[0]!.task).prompt, /tu es le dev 1 d'une équipe de 1\)/);
      assert.equal((t.hub.engine.snapshot(id)!.steps.find(s => s.id === 'devs') as any).team.agents, 1, 'l\'interface montre un seul dev');
    });
});

describe('API: réglages du projet (/api/projects/:p/settings)', () => {
  let t: TestHub; let server: Server; let base = '';
  before(async () => {
    t = makeHub({ nodes: HUB_NODES });
    server = createServerFor(t.hub);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await t.close(); });
  const put = (body: unknown, type = 'application/json') => fetch(`${base}/api/projects/demo/settings`, { method: 'PUT', headers: { 'content-type': type }, body: JSON.stringify(body) });
  const get = async () => (await (await fetch(`${base}/api/projects/demo/settings`)).json()) as { conf: ProjectConf; options: any };
  const file = () => join(t.sb.brains, 'projects', 'demo', 'team.yml');

  it('GET: réglages par défaut (exists=false) et choix possibles', async () => {
    const r = await fetch(`${base}/api/projects/demo/settings`);
    assert.equal(r.status, 200);
    const { conf, options } = await r.json() as { conf: ProjectConf; options: any };
    assert.equal(conf.project, 'demo'); assert.equal(conf.exists, false);
    assert.deepEqual(conf.dev.servers, ['b1', 'b2']); assert.deepEqual(conf.test.servers, ['q1']); assert.equal(conf.security.role, 'security');
    assert.deepEqual(options.nodes.map((n: any) => [n.id, n.dockerOnly]), [['b1', false], ['b2', false], ['q1', false]]);
    for (const role of ['build', 'qa', 'manager', 'security']) assert.ok(options.roles.includes(role), role);
    assert.deepEqual([...options.pipelines].sort(), ['demo/feature-standard.yml', 'demo/team-feature.yml']);
    assert.deepEqual(options.mcp, []);
    assert.ok(options.catalog.some((x: any) => x.key === 'playwright'));
    assert.equal(options.file, 'projects/demo/team.yml');
    assert.equal((await fetch(`${base}/api/projects/de..mo/settings`)).status, 400, 'nom de projet invalide');
  });

  it('PUT invalide: 422 avec toutes les erreurs, rien d\'écrit', async () => {
    const r = await put({ dev: { servers: ['fantome'], workers: 99, tools: ['rm -rf /'], mcp: ['xcode'] }, hosts: [{ node: 'b1' }], workflow: 'demo/absent.yml' });
    assert.equal(r.status, 422);
    const { errors } = await r.json() as { errors: string[] };
    for (const re of [/DEV : serveur inconnu « fantome »/, /DEV : nombre de devs : entre 0 et 12/, /DEV : outil invalide « rm -rf \/ »/,
      /DEV : MCP « xcode » absent de la config MCP/, /Hébergement : « b1 » n'a pas Docker/, /workflow par défaut inconnu « demo\/absent\.yml »/]) {
      assert.ok(errors.some(e => re.test(e)), `${re} dans ${JSON.stringify(errors)}`);
    }
    assert.ok(!existsSync(file()), 'team.yml pas écrit');
    assert.equal((await put({}, 'text/plain')).status, 415, 'JSON obligatoire');
    assert.equal((await get()).conf.exists, false);
  });

  it('PUT valide: team.yml écrit dans les Brains, relu tout de suite (exists=true)', async () => {
    const cur = (await get()).conf;                    // la lecture est aussi gardée en cache par le hub
    const r = await put({ ...cur, project: 'autre', workflow: 'demo/feature-standard.yml', dev: { ...cur.dev, servers: ['b2'], workers: 1 } });
    assert.equal(r.status, 200);
    const j = await r.json() as { ok: boolean; conf: ProjectConf; publish: { commit: string | null; pushed: boolean; error?: string } };
    assert.equal(j.ok, true); assert.equal(j.conf.exists, true); assert.deepEqual(j.conf.dev.servers, ['b2']);
    assert.match(j.publish.error ?? '', /pas un dépôt Git/, 'Brains de test sans Git: enregistré sur le hub seulement');
    assert.ok(existsSync(file()));
    assert.ok(!existsSync(join(t.sb.brains, 'projects', 'autre', 'team.yml')), 'le projet est celui de l\'URL, pas celui du corps');
    const y = parseYaml(readFileSync(file(), 'utf8'));
    assert.deepEqual(y.dev.servers, ['b2']); assert.equal(y.dev.workers, 1); assert.equal(y.workflow, 'demo/feature-standard.yml');
    const g = (await get()).conf;
    assert.equal(g.exists, true); assert.deepEqual(g.dev.servers, ['b2']); assert.equal(g.dev.workers, 1);
    assert.deepEqual(t.hub.confOf('demo').dev.servers, ['b2'], 'le moteur voit les nouveaux réglages sans attendre');
    const demo = (await (await fetch(`${base}/api/projects`)).json() as any[]).find(p => p.name === 'demo');
    assert.equal(demo.configured, true); assert.equal(demo.workflow, 'demo/feature-standard.yml');
  });
});
