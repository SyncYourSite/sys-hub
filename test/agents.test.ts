import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeHub, settle, agentTask, stubCalls, type TestHub } from './helpers.ts';
import { roleConfigs, saveRole, skillMeta, parseSkillUrl, fetchSkills, installSkill, removeSkill, listSkills, publishAgents } from '../src/agents.ts';

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString().trim();

describe('agents: rôles, bibliothèque de skills, quarantaine', () => {
  let root = ''; let brains = ''; let data = ''; let skillsRepo = '';
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'syshub-agents-'));
    brains = join(root, 'brains'); data = join(root, 'data');
    mkdirSync(join(brains, 'global', 'claude', 'roles'), { recursive: true }); mkdirSync(data);
    writeFileSync(join(brains, 'global', 'claude', 'roles', 'build.md'), '# Rôle: build\nTu codes.\n');
    // un « dépôt GitHub » de skills, local: un skill avec un script, un autre sans front matter
    skillsRepo = join(root, 'skills-repo'); mkdirSync(join(skillsRepo, 'skills', 'audit'), { recursive: true }); mkdirSync(join(skillsRepo, 'skills', 'notes'), { recursive: true });
    writeFileSync(join(skillsRepo, 'skills', 'audit', 'SKILL.md'), '---\nname: security-audit\ndescription: >\n  Audit de sécurité\n  du code source.\n---\n# Audit\n');
    writeFileSync(join(skillsRepo, 'skills', 'audit', 'check.cjs'), 'module.exports = 1;\n');
    writeFileSync(join(skillsRepo, 'skills', 'notes', 'SKILL.md'), '# Notes sans front matter\n');
    git(skillsRepo, 'init', '-q', '-b', 'main'); git(skillsRepo, 'add', '-A'); git(skillsRepo, 'commit', '-q', '-m', 'skills');
  });
  after(() => { rmSync(root, { recursive: true, force: true }); });

  it('lit le front matter (description sur plusieurs lignes) et valide les adresses GitHub', () => {
    assert.deepEqual(skillMeta('---\nname: x\ndescription: "Une ligne"\n---\n'), { name: 'x', description: 'Une ligne' });
    assert.equal(skillMeta('---\ndescription: >\n  a\n  b\nlicense: MIT\n---').description, 'a b');
    assert.equal(parseSkillUrl('cloudflare/security-audit-skill').url, 'https://github.com/cloudflare/security-audit-skill');
    assert.deepEqual(parseSkillUrl('https://github.com/o/r/tree/main/skills/x'), { url: 'https://github.com/o/r', repo: 'o/r', ref: 'main', sub: 'skills/x' });
    assert.throws(() => parseSkillUrl('https://evil.example/o/r'), /github/);
    assert.throws(() => parseSkillUrl('file:///etc'), /github/);
    assert.throws(() => parseSkillUrl('https://github.com/o/r/tree/main/../../x'), /invalide/);
  });

  it('quarantaine: liste les skills et signale les scripts, sans rien installer', async () => {
    const q = await fetchSkills(data, 'o/skills', { cloneUrl: skillsRepo });
    assert.equal(q.repo, 'o/skills'); assert.match(q.commit, /^[0-9a-f]{7,}$/);
    const audit = q.skills.find(s => s.path === 'skills/audit')!;
    assert.equal(audit.name, 'security-audit'); assert.equal(audit.description, 'Audit de sécurité du code source.');
    assert.ok(audit.warnings.some(w => /check\.cjs/.test(w)), 'le script .cjs est signalé');
    assert.equal(q.skills.find(s => s.path === 'skills/notes')!.name, 'notes');
    assert.deepEqual(listSkills(brains), [], 'rien n\'est installé avant validation');
    // installation validée: copie dans la bibliothèque, avec sa provenance
    const s = installSkill(brains, data, q.id, 'skills/audit', 'security-audit');
    assert.equal(s.files, 2); assert.equal(s.source!.repo, 'o/skills');
    assert.ok(existsSync(join(brains, 'global', 'claude', 'library', 'security-audit', 'check.cjs')));
    assert.throws(() => installSkill(brains, data, q.id, 'skills/audit', 'security-audit'), /existe déjà/);
    assert.throws(() => installSkill(brains, data, q.id, '../../etc', 'x'), /introuvable/);
    assert.throws(() => installSkill(brains, data, '../x', 'skills/audit', 'x'), /quarantaine inconnue/);
  });

  it('rôles: skills de la bibliothèque seulement, dépôts validés, consignes non vides; retrait protégé', () => {
    assert.throws(() => saveRole(brains, 'build', { skills: ['inconnu'] }), /absent de la bibliothèque/);
    assert.throws(() => saveRole(brains, 'build', { repos: ['../x'] }), /invalide/);
    assert.throws(() => saveRole(brains, 'build', { instructions: '  ' }), /vides/);
    assert.throws(() => saveRole(brains, 'Bad Name', { instructions: 'x' }, { create: true }), /invalide/);
    saveRole(brains, 'security', { instructions: '# Rôle: security\nAudit.' }, { create: true });
    assert.throws(() => saveRole(brains, 'security', { instructions: 'x' }, { create: true }), /existe déjà/);
    const r = saveRole(brains, 'security', { skills: ['security-audit'], repos: ['autre-projet'] });
    assert.deepEqual([r.skills, r.repos], [['security-audit'], ['autre-projet']]);
    assert.equal(roleConfigs(brains).find(x => x.role === 'security')!.instructions, '# Rôle: security\nAudit.\n');
    assert.throws(() => removeSkill(brains, 'security-audit'), /encore utilisé par : security/);
  });

  it('publication: commit des seuls chemins des agents, puis push', async () => {
    const origin = join(root, 'origin.git'); git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(brains, 'init', '-q', '-b', 'main'); git(brains, 'remote', 'add', 'origin', origin);
    writeFileSync(join(brains, 'autre.txt'), 'pas un fichier d\'agent');
    const p = await publishAgents(brains, 'test');
    assert.ok(p.pushed && p.commit, JSON.stringify(p));
    const files = git(origin, 'ls-tree', '-r', '--name-only', 'main').split('\n');
    assert.ok(files.includes('global/claude/roles/security.json') && files.includes('global/claude/library/security-audit/SKILL.md'));
    assert.ok(!files.includes('autre.txt'), 'seuls les chemins des agents sont publiés');
    assert.deepEqual(await publishAgents(brains, 'rien'), { commit: null, pushed: true });
  });
});

describe('agents: la session reçoit les skills et les dépôts de SON rôle', () => {
  let t: TestHub;
  before(() => {
    t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }] });
    const lib = join(t.sb.brains, 'global', 'claude', 'library', 'mon-skill'); mkdirSync(lib, { recursive: true });
    writeFileSync(join(lib, 'SKILL.md'), '---\nname: mon-skill\ndescription: Fait une chose précise.\n---\nCorps.\n');
    writeFileSync(join(lib, '.source.json'), '{"repo":"o/r"}');
    writeFileSync(join(t.sb.brains, 'global', 'claude', 'roles', 'build.json'), JSON.stringify({ skills: ['mon-skill'], repos: ['absent'] }));
  });
  after(async () => { await t.close(); });

  it('plugin de session avec le skill, outil Skill autorisé, consignes complétées', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('skills', { tools: ['Edit'] }) });
    const r = await settle(t.hub, id); assert.equal(r.state, 'done');
    const call = stubCalls(t.sb).find(c => c.args.some(x => x.startsWith('skills\n\n## Commandes permises\n')) && c.args.includes('--plugin-dir'))!;
    assert.ok(call, '--plugin-dir passé à claude');
    const plugin = call.args[call.args.indexOf('--plugin-dir') + 1]!;
    assert.ok(existsSync(join(plugin, 'skills', 'mon-skill', 'SKILL.md')), 'le skill est dans le plugin');
    assert.ok(!existsSync(join(plugin, 'skills', 'mon-skill', '.source.json')), 'la provenance reste côté hub');
    assert.equal(JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'hub-build');
    assert.equal(call.args[call.args.indexOf('--allowedTools') + 1], 'Edit,Skill');
    const role = readFileSync(call.args[call.args.indexOf('--append-system-prompt-file') + 1]!, 'utf8');
    assert.match(role, /## Skills de ton rôle[\s\S]*- mon-skill : Fait une chose précise\./);
    assert.ok(!call.args.includes('--add-dir'), 'un dépôt absent de la machine est ignoré (noté dans start.log)');
  });
});
