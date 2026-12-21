// Mode auto: les agents lancent leurs commandes eux-mêmes (claude --permission-mode auto), ce qui est dangereux est bloqué
// par claude, le hub garde la publication, et une question n'arrive à l'humain que si elle compte. Faux claude partout.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { metaFrom, parseLine, toFeed, type Meta } from '../src/stream.ts';
import { autoSection, autoTask, hubKeeps } from '../src/automode.ts';
import { readProjectConf, validateProjectConf, writeProjectConf } from '../src/projectconf.ts';
import { pipelineToYaml } from '../src/pipefile.ts';
import type { Step } from '../src/pipeline.ts';
import type { RunRow, TaskSpec } from '../src/types.ts';
import { agentTask, events, makeHub, settle, stubCalls, waitFor, type TestHub } from './helpers.ts';

const T = (o: Partial<TaskSpec> = {}): TaskSpec => ({ repo: 'demo', branch: 'hub/x', prompt: 'p', allowedTools: ['Edit', 'Write', 'Bash(git *)'], ...o });

describe('mode auto: règles données à claude (sans agent)', () => {
  it('publier et les clés de la machine restent refusés; un testeur n\'écrit que dans .hub/', () => {
    const dev = autoTask(T({ owner: 'p_abc123def', links: ['api'] }));
    assert.equal(dev.permission, 'auto');
    for (const r of ['Bash(git push *)', 'Bash(gh pr merge *)', 'Read(~/.ssh/**)', 'Read(~/hub/mcp.env)']) assert.ok(dev.denyTools!.includes(r), r);
    assert.equal(dev.hubFilesOnly, false, 'le dev modifie les fichiers'); assert.equal(autoTask(T({ allowedTools: ['Read', 'Write'] })).hubFilesOnly, false, 'le manager écrit ses tâches');
    assert.ok(dev.denyTools!.includes('Workflow')); assert.ok(!autoTask(T({ allowedTools: ['Workflow'] })).denyTools!.includes('Workflow'));
    assert.ok(dev.denyTools!.every(r => !r.includes(',')), 'passés à claude séparés par des virgules');
    // les règles de base de claude sont gardées ($defaults), les nôtres s'y ajoutent
    assert.equal(dev.auto_mode!.environment[0], '$defaults'); assert.equal(dev.auto_mode!.hard_deny[0], '$defaults');
    assert.match(dev.auto_mode!.environment.join('\n'), /hub-p_abc123def/); assert.match(dev.auto_mode!.environment.join('\n'), /\(api\)/);
    assert.match(dev.auto_mode!.hard_deny.join('\n'), /pushing to a remote/);
    const qa = autoTask(T({ allowedTools: ['Read', 'Bash(npm test)'] }));
    assert.equal(qa.hubFilesOnly, true); assert.ok(!qa.denyTools!.includes('Write'), 'il écrit son verdict');
    assert.match(qa.auto_mode!.hard_deny.join('\n'), /reviews or tests/); assert.ok(!dev.auto_mode!.hard_deny.join('\n').includes('reviews or tests'));
    // l'étape a dit elle-même que son agent publie: on ne le lui retire pas
    const pub = autoTask(T({ allowedTools: ['Edit', 'Bash(git push *)'] }));
    assert.ok(!pub.denyTools!.includes('Bash(git push *)')); assert.ok(!pub.auto_mode!.hard_deny.join('\n').includes('pushing to a remote'));
  });

  it('la consigne: lancer ses commandes, ne demander que si c\'est ambigu ou important', () => {
    const s = autoSection(T());
    assert.match(s, /^\n\n## Mode auto\n/); assert.match(s, /git add, commit, fetch, merge, rebase/); assert.match(s, /jamais de `git push`/);
    assert.match(s, /Ne pose une question .* que dans deux cas : la demande est ambiguë/); assert.match(s, /choix important revient à l'utilisateur/);
    assert.ok(!s.includes('.hub/` (outil Write)')); assert.match(autoSection(T({ allowedTools: ['Read'] })), /tu écris seulement dans `\.hub\/` \(outil Write\)/);
    assert.ok(!autoSection(T({ allowedTools: ['Bash(git push *)'] })).includes('jamais de `git push`'));
  });

  it('un refus que le hub garde pour lui n\'est pas une question; les autres si', () => {
    const t = autoTask(T());
    for (const r of ['Bash(git push origin hub/x)', 'Bash(git -C ../api push)', 'Bash(git -c a=b push -f)', 'Bash(git commit -m x && git push)', 'Bash(gh pr merge 3)', 'Read(/home/agent/.ssh/id_ed25519)', 'Read(~/hub/mcp.env)']) assert.ok(hubKeeps(r, t), r);
    for (const r of ['Bash(curl x)', 'Bash(git stash push -m x)', 'Bash(git commit -m "push")', 'Bash(rm -rf /srv)', 'Read(/etc/hosts)', 'Edit(/etc/hosts)']) assert.ok(!hubKeeps(r, t), r);
    assert.ok(hubKeeps('Edit(src/a.ts)', autoTask(T({ allowedTools: ['Read'] }))), 'outil que l\'étape n\'a pas');
    assert.ok(!hubKeeps('Bash(git push origin x)', autoTask(T({ allowedTools: ['Bash(git push origin x)'] }))), 'accordé: ce n\'est plus au hub');
  });
});

describe('refus dits par le vrai claude (événement sans l\'action, liste complète à la fin)', () => {
  const ev = (o: object) => parseLine(JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 'toolu_1', ...o }));
  it('l\'événement seul ne devient jamais une demande pour « Bash » en entier; la commande se lit dans le flux', () => {
    const p = ev({ message: 'Permission to use Bash with command git push origin main has been denied.' }); const m: Meta = { denials: [], rateLimited: false };
    metaFrom(p, m); assert.equal(m.denials.length, 0);
    metaFrom(parseLine(JSON.stringify({ type: 'result', subtype: 'success', permission_denials: [{ tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'git push origin main' } }] })), m);
    assert.deepEqual(m.denials.map(d => d.rule), ['Bash(git push origin main)']);
    assert.equal(toFeed(p)[0]!.text, 'Autorisation refusée: Bash(git push origin main)');
    assert.match(toFeed(ev({ message: 'Blocked by the classifier: sends data out' }))[0]!.text, /^Autorisation refusée: Bash \(Blocked by the classifier/);
  });
});

const A = (id: string, o: Record<string, unknown> = {}): Step => ({ id, type: 'agent', role: 'build', node_cap: 'build', tools: ['Edit', 'Write'], ...o }) as Step;
const flow = (name: string, step: Record<string, unknown>) => pipelineToYaml({ name, repo: 'demo', steps: [{ id: 'task', type: 'input' }, { ...A('build', step) }, { id: 'review', type: 'gate' }],
  edges: [{ id: 'e1', from: 'task', to: 'build' }, { id: 'e2', from: 'build', to: 'review' }] });

describe('mode auto dans le hub (faux claude)', () => {
  let t: TestHub; let old: TestHub; let no: TestHub;
  const nodes = [{ id: 'dev', caps: ['build'], max_parallel: 8 }];
  before(async () => {
    t = makeHub({ nodes, env: { STUB_CLAUDE_VERSION: '2.1.353' } });
    old = makeHub({ nodes, env: { STUB_CLAUDE_VERSION: '2.1.344' } });
    no = makeHub({ nodes, env: { STUB_CLAUDE_VERSION: '3.0.1', STUB_NO_AUTO: '1' } });
  });
  after(async () => { await Promise.all([t, old, no].map(x => x?.close())); });
  const argOf = (args: string[], name: string) => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]!; };
  const callOf = (h: TestHub, r: RunRow) => stubCalls(h.sb).filter(c => c.cwd.includes(r.wt_owner!)).at(-1)!;
  const ask = async (h: TestHub, prompt: string, tools = ['Edit', 'Write']) => settle(h.hub, h.hub.runs.launch({ nodeId: 'dev', task: agentTask(prompt, { tools }), onDenied: 'auto' }));
  const setPerm = (h: TestHub, permissions: string) => {
    const f = join(h.sb.brains, 'projects', 'demo'); mkdirSync(f, { recursive: true });
    writeFileSync(join(f, 'team.yml'), `permissions: ${permissions}\nsessions: { reuse: false }\n`); h.hub.forgetConf('demo');
  };

  it('une machine à jour le dit dans sa santé; avant, ou avec un Claude Code ancien, la liste d\'outils reste', async () => {
    const before = await ask(t, 'STUB say avant');
    assert.ok(!callOf(t, before).args.includes('--permission-mode'), 'santé inconnue: comme avant');
    assert.match(argOf(callOf(t, before).args, '-p')!, /## Commandes permises/);
    assert.equal((await t.hub.runs.health('dev')).auto_mode, true); assert.equal((await old.hub.runs.health('dev')).auto_mode, false); assert.equal((await no.hub.runs.health('dev')).auto_mode, true);
    const r = await ask(old, 'STUB say ancien'); assert.equal(r.state, 'done'); assert.equal(r.perm, 'list');
    assert.ok(!callOf(old, r).args.includes('--permission-mode'));
  });

  it('la session part en mode auto, avec ses règles et ses refus, et sait quand poser une question', async () => {
    const r = await ask(t, 'STUB say bonjour'); assert.equal(r.state, 'done'); assert.equal(r.perm, 'auto'); assert.equal(r.note, null);
    const { args } = callOf(t, r);
    assert.equal(argOf(args, '--permission-mode'), 'auto'); assert.equal(argOf(args, '--permission-prompts'), 'none'); assert.equal(argOf(args, '--allowedTools'), 'Edit,Write');
    assert.match(argOf(args, '--disallowedTools')!, /(^|,)Bash\(git push \*\)(,|$)/);
    const s = JSON.parse(argOf(args, '--settings')!); assert.deepEqual(Object.keys(s), ['autoMode']); assert.equal(s.autoMode.environment[0], '$defaults');
    assert.match(argOf(args, '-p')!, /## Mode auto\n/); assert.ok(!argOf(args, '-p')!.includes('## Commandes permises'));
    assert.ok(events(t.hub, r.id).some(i => /démarrée en mode auto/.test(i.text)));
  });

  it('un testeur (ni Edit ni Write) n\'écrit que dans .hub/: le contrôle donné à claude refuse le reste', async () => {
    const r = await ask(t, 'STUB say test', ['Read', 'Bash(npm test)']); const { args, cwd } = callOf(t, r);
    const s = JSON.parse(argOf(args, '--settings')!); const [h] = s.hooks.PreToolUse; assert.equal(h.matcher, 'Edit|MultiEdit|Write|NotebookEdit');
    const hook = (file_path: string | undefined, env: Record<string, string> = {}) => { const x = spawnSync('bash', ['-c', h.hooks[0].command], { input: JSON.stringify({ cwd, tool_input: { file_path } }), encoding: 'utf8', env: { ...process.env, WT: cwd, ...env } }); return [x.status, x.stderr.trim()]; };
    for (const f of ['.hub/verdict.json', '.hub/a/b.md']) assert.deepEqual(hook(join(cwd, f)), [0, ''], f);
    for (const f of [join(cwd, 'src/a.ts'), join(cwd, '.hubx'), `${cwd}/.hub/../src/a.ts`, '/etc/hosts', '', undefined]) { const [code, why] = hook(f); assert.equal(code, 2, String(f)); assert.match(String(why), /écris seulement dans \.hub\//); }
  });

  it('une commande bloquée n\'arrête pas une session dont rien ne se vérifie; publier n\'est jamais proposé', async () => {
    const r = await ask(t, 'STUB deny Bash(curl x)\nSTUB deny Bash(git push origin main)');
    assert.equal(r.state, 'done'); assert.equal(r.note, '2 actions refusées en route'); assert.equal(t.hub.runs.pendingApprovals(r.id).length, 0);
  });

  it('un travail attendu qui manque: la question porte sur ce qui a été bloqué, sans la publication; accordée, la session continue en auto', async () => {
    const pr = await t.hub.engine.start(flow('manque', { push: true, prompt: 'STUB deny Bash(git push origin x)\nSTUB deny Bash(curl y)' }), 'Tâche');
    const runs = () => t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? ORDER BY created_at, rowid', pr);
    const r = await waitFor(() => runs().find(x => x.state === 'waiting_human'), 20_000, 'autorisation demandée');
    assert.equal(r.waiting_for, 'approval'); assert.deepEqual(t.hub.runs.pendingApprovals(r.id).map(a => a.rule), ['Bash(curl y)']);
    const next = await settle(t.hub, t.hub.runs.approve(r.id)); const { args } = callOf(t, next);
    assert.equal(argOf(args, '--permission-mode'), 'auto'); assert.match(argOf(args, '--allowedTools')!, /Bash\(curl y\)/);
    assert.ok(!argOf(args, '-p')!.includes('## Mode auto'), 'déjà dit au début de la session');
    await t.hub.engine.cancel(pr);
  });

  it('une vraie question de l\'agent arrive toujours', async () => {
    const r = await ask(t, 'STUB ask Quelle base ?|v3|main'); assert.equal(r.state, 'waiting_human'); assert.equal(r.waiting_for, 'question');
  });

  it('mode auto refusé par claude (modèle, compte): c\'est dit, et la session suit sa liste d\'outils', async () => {
    const r = await ask(no, 'STUB deny Bash(curl x)');
    assert.equal(r.perm, 'list'); assert.match(r.note!, /^mode auto indisponible pour cette session/); assert.equal(r.waiting_for, 'approval');
  });

  it('réglage « list »: les commandes données seulement; une session auto reprise après ce changement l\'apprend', async () => {
    const a = await ask(t, 'STUB say un'); setPerm(t, 'list');
    try {
      const r = await ask(t, 'STUB say deux'); assert.equal(r.perm, 'list'); assert.ok(!callOf(t, r).args.includes('--permission-mode'));
      const b = await settle(t.hub, t.hub.runs.resumeRun(a.id, { prompt: 'STUB say suite' })); const { args } = callOf(t, b);
      assert.ok(!args.includes('--permission-mode') && !args.includes('--disallowedTools') && !args.includes('--settings')); assert.match(argOf(args, '-p')!, /## Commandes permises/);
      assert.equal((JSON.parse(b.task) as TaskSpec).auto_mode, undefined);
      setPerm(t, 'auto');
      const c = await settle(t.hub, t.hub.runs.resumeRun(b.id, { prompt: 'STUB say fin' })); assert.equal(c.perm, 'auto'); assert.match(argOf(callOf(t, c).args, '-p')!, /## Mode auto/);
    } finally { setPerm(t, 'auto'); }
  });

  it('une session « list » (analyse de l\'observateur) et une proposition de workflow ne passent jamais en auto', async () => {
    const l = await settle(t.hub, t.hub.runs.launch({ nodeId: 'dev', task: { ...agentTask('STUB say lecture', { tools: ['Read'] }), permission: 'list' } })); assert.equal(l.perm, 'list');
    const p = await settle(t.hub, t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB say idee', { tools: ['Read', 'WebFetch'] }), purpose: 'proposal' })); assert.equal(p.perm, 'list');
  });

  it('réglage du projet: auto par défaut, écrit dans team.yml et relu; une autre valeur est refusée, ou lue « list » si écrite à la main', () => {
    const ctx = { nodes: t.hub.nodes(), roles: t.hub.ctx().roles, pipelines: [], mcp: new Set<string>() } as unknown as Parameters<typeof validateProjectConf>[2];
    const base = readProjectConf(old.sb.brains, 'demo', t.hub.nodes()); assert.equal(base.permissions, 'auto');
    const v = validateProjectConf({ ...base, permissions: 'list' }, 'demo', ctx); assert.deepEqual(v.errors, []);
    writeProjectConf(old.sb.brains, v.conf!); const f = join(old.sb.brains, 'projects', 'demo', 'team.yml');
    assert.equal(parse(readFileSync(f, 'utf8')).permissions, 'list'); assert.equal(readProjectConf(old.sb.brains, 'demo', t.hub.nodes()).permissions, 'list');
    assert.equal(validateProjectConf({ ...base, permissions: undefined }, 'demo', ctx).conf!.permissions, 'auto');
    assert.match(validateProjectConf({ ...base, permissions: 'bypass' }, 'demo', ctx).errors!.join(), /Permissions des agents/);
    writeFileSync(f, 'permissions: non\ndev: { workers: 1 }\n'); assert.equal(readProjectConf(old.sb.brains, 'demo', t.hub.nodes()).permissions, 'list');
    writeFileSync(f, 'dev: { workers: 1 }\n'); assert.equal(readProjectConf(old.sb.brains, 'demo', t.hub.nodes()).permissions, 'auto');
  });
});
