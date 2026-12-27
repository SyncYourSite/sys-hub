import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, waitFor, events, branchExists, gitOut, stubCalls, type TestHub } from './helpers.ts';
import { parsePipelineText, parseTeamTasks } from '../src/pipeline.ts';
import { DEMO_TEAM_PIPELINE } from '../src/demo-pipeline.ts';
import { loadNodes } from '../src/brains.ts';
import type { RunRow } from '../src/types.ts';

// deux machines « build » (deux sessions chacune) pour les devs, une « qa » pour les tests
const NODES = [{ id: 'dev', caps: ['build'], max_parallel: 2 }, { id: 'dev2', caps: ['build'], max_parallel: 2 }, { id: 'qa1', caps: ['qa'], max_parallel: 2 }];

/** Le manager écrit la liste des tâches (JSON sur une ligne: les retours à la ligne des « details » en \u000a). */
const tasksLine = (tasks: { id: string; title: string; details: string }[]) => `STUB write .hub/tasks.json ${JSON.stringify({ tasks }).replace(/\\n/g, '\\u000a')}`;

function teamFlow(o: { tasks: { id: string; title: string; details: string }[]; agents?: number; failEdge?: boolean }) {
  return `
name: t-team
repo: demo
steps:
  - { id: task, type: input }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    prompt: |
      ${tasksLine(o.tasks)}
      STUB say Découpage prêt.
  - { id: devs, type: team, role: build, node_cap: build, agents: ${o.agents ?? 2}, tools: [Edit] }
  - { id: test, type: agent, role: qa, node_cap: qa, detach: true, verdict: .hub/verdict.json, prompt: "STUB require a.txt\\nSTUB require b.txt\\nSTUB require c.txt\\nSTUB verdict team pass" }
edges:
  - { id: e_start, from: task, to: manager, label: "Découpe la demande.", handoff: { task: true } }
  - { id: e_devs, from: manager, to: devs, label: "Mission de l'équipe : fais ta tâche proprement." }
  - { id: e_test, from: devs, to: test, when: pass, label: "Teste. Compte rendu : {{from.devs.summary}}" }
${o.failEdge ? '  - { id: e_conflict, from: devs, to: manager, when: fail, label: "Fusion en échec : {{from.devs.summary}}", max: 1, then: stuck }' : ''}
`;
}

const prState = (t: TestHub, id: string) => t.hub.db.get<{ state: string; stuck_reason: string | null; branch: string }>('SELECT state, stuck_reason, branch FROM pipeline_runs WHERE id=?', id)!;
const stepRuns = (t: TestHub, pr: string, step: string) => t.hub.db.all<RunRow>('SELECT * FROM runs WHERE pipeline_run_id=? AND step_id=? AND purpose IS NOT \'sync\' ORDER BY created_at, id', pr, step);
const waitPipe = (t: TestHub, id: string, st: string, ms = 40_000) => waitFor(() => prState(t, id).state === st && prState(t, id), ms, `pipeline ${id} → ${st} (actuel: ${JSON.stringify(prState(t, id))})`);
const devsView = (t: TestHub, id: string) => (t.hub.engine.snapshot(id)!.steps.find((s: any) => s.id === 'devs') as any);

describe('équipe: un manager découpe, plusieurs agents dev en parallèle, le hub fusionne', () => {
  it('validation: une équipe a un rôle, une capacité, 1 à 10 agents, et reçoit ses tâches d\'un agent', () => {
    const base = (team: string, from = 'manager') => `
name: v
repo: demo
steps:
  - { id: task, type: input }
  - { id: manager, type: agent, role: manager, node_cap: build }
  - ${team}
edges:
  - { from: task, to: manager }
  - { from: ${from}, to: devs }
`;
    assert.deepEqual(parsePipelineText(base('{ id: devs, type: team, role: build, node_cap: build, agents: 4 }')).errors, []);
    assert.match(parsePipelineText(base('{ id: devs, type: team, node_cap: build }')).errors.join(' '), /role requis/);
    assert.match(parsePipelineText(base('{ id: devs, type: team, role: build, node_cap: build, agents: 11 }')).errors.join(' '), /entre 1 et 10/);
    assert.match(parsePipelineText(base('{ id: devs, type: team, role: build, node_cap: build, verdict: .hub/v.json }')).errors.join(' '), /pas pour une équipe/);
    assert.match(parsePipelineText(base('{ id: devs, type: team, role: build, node_cap: build }', 'task')).errors.join(' '), /reçoit sa liste de tâches d'une étape agent/);
    assert.match(parsePipelineText(base('{ id: devs, type: agent, role: build, node_cap: build, agents: 2 }')).errors.join(' '), /réservés aux étapes équipe/);
  });

  it('lecture du découpage: identifiants nettoyés et uniques, titre obligatoire, 20 tâches au plus', () => {
    const t = parseTeamTasks(JSON.stringify({ tasks: [{ id: 'Page Contact!', title: ' Contact ', details: 'x', ref: 'WEB-12' }, { id: 'page-contact', title: 'B' }, { title: 'C' }] }));
    assert.deepEqual(t.map(x => x.key), ['page-contact', 't2', 't3']);
    assert.equal(t[0]!.title, 'Contact'); assert.equal(t[0]!.ref, 'WEB-12'); assert.equal(t[1]!.details, '');
    assert.throws(() => parseTeamTasks('{"tasks":[{"id":"x"}]}'), /title manquant/);
    assert.throws(() => parseTeamTasks('pas du json'), /JSON invalide/);
    assert.throws(() => parseTeamTasks(JSON.stringify({ tasks: Array.from({ length: 21 }, (_, i) => ({ title: `t${i}` })) })), /20 au plus/);
  });

  it('3 tâches, 2 devs à la fois sur 2 machines: chacun sa branche, fusion, puis le test voit tout le travail', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const tasks = [
        { id: 'a', title: 'Fichier A', details: 'STUB sleep 1\nSTUB write a.txt A\nSTUB commit a' },
        { id: 'b', title: 'Fichier B', details: 'STUB sleep 1\nSTUB write b.txt B\nSTUB commit b' },
        { id: 'c', title: 'Fichier C', details: 'STUB write c.txt C\nSTUB commit c' },
      ];
      const id = await t.hub.engine.start(teamFlow({ tasks }), 'Ajoute trois fichiers');
      await waitPipe(t, id, 'done');
      const pr = prState(t, id);
      const mgr = stepRuns(t, id, 'manager')[0]!;
      assert.match(JSON.parse(mgr.task).prompt, /## Ton équipe[\s\S]*jusqu'à 2 en même temps[\s\S]*\.hub\/tasks\.json/, 'le manager sait combien de devs et quel fichier écrire');
      const devs = stepRuns(t, id, 'devs').filter(r => r.purpose !== 'merge');
      assert.equal(devs.length, 3);
      assert.deepEqual(devs.map(r => r.branch).sort(), [`${pr.branch}-a`, `${pr.branch}-b`, `${pr.branch}-c`]);
      assert.deepEqual(new Set(devs.slice(0, 2).map(r => r.node_id)), new Set(['dev', 'dev2']), 'les deux premiers devs sont répartis sur les deux machines');
      const third = devs.find(r => r.branch.endsWith('-c'))!; const firstTwo = devs.filter(r => r !== third);
      assert.ok(third.created_at >= Math.min(...firstTwo.map(r => r.finished_at!)), 'jamais plus de 2 devs à la fois: le 3e attend qu\'une place se libère');
      const pa = JSON.parse(devs.find(r => r.branch.endsWith('-a'))!.task).prompt as string;
      assert.match(pa, /Mission de l'équipe/); assert.match(pa, /\*\*Fichier A\*\*/); assert.match(pa, /Ajoute trois fichiers/);
      assert.match(pa, /- b : Fichier B/, 'le dev connaît le titre des tâches des autres');
      for (const k of ['a', 'b', 'c']) assert.ok(branchExists(t.sb.origin('demo'), `${pr.branch}-${k}`), `branche du dev ${k} poussée`);
      const merge = stepRuns(t, id, 'devs').find(r => r.purpose === 'merge')!;
      assert.equal(merge.state, 'done'); assert.equal(merge.branch, pr.branch);
      for (const [f, c] of [['a.txt', 'A'], ['b.txt', 'B'], ['c.txt', 'C']]) assert.equal(gitOut(t.sb.origin('demo'), 'show', `${pr.branch}:${f}`), c, `${f} fusionné dans la branche du workflow`);
      const test = stepRuns(t, id, 'test')[0]!;
      for (const f of ['a.txt', 'b.txt', 'c.txt']) assert.ok(events(t.hub, test.id).some(e => e.text === `fichier présent: ${f}`), `le test voit ${f}`);
      assert.match(JSON.parse(test.task).prompt, /Équipe devs, manche 1 : 3 tâche\(s\)[\s\S]*- a « Fichier A » : faite \(dev \d/, 'compte rendu de l\'équipe transmis à la suite');
      const v = devsView(t, id);
      assert.equal(v.state, 'done'); assert.equal(v.team.round, 1); assert.equal(v.team.agents, 2);
      assert.deepEqual(v.team.tasks.map((x: any) => [x.key, x.state]), [['a', 'done'], ['b', 'done'], ['c', 'done']]);
      assert.equal(v.team.mergeRun.state, 'done'); assert.match(v.team.mergeRun.result, /3 branche\(s\) fusionnée\(s\)/);
    } finally { await t.close(); }
  });

  it('deux devs modifient le même fichier: la fusion signale le conflit et renvoie au manager', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const tasks = [
        { id: 'a', title: 'Titre bleu', details: 'STUB write page.txt bleu\nSTUB commit bleu' },
        { id: 'b', title: 'Titre vert', details: 'STUB write page.txt vert\nSTUB commit vert' },
      ];
      const id = await t.hub.engine.start(teamFlow({ tasks, failEdge: true }), 'Change le titre');
      // conflit → manager (reprise) → nouvelle manche de l'équipe → même conflit → la boucle (max 1) s'arrête
      const st = await waitPipe(t, id, 'stuck');
      assert.match(st.stuck_reason!, /e_conflict \(devs → manager\) bloquée: 1 tentative/);
      const merges = stepRuns(t, id, 'devs').filter(r => r.purpose === 'merge');
      assert.equal(merges.length, 2, 'deux manches, deux fusions');
      assert.match(merges[0]!.result_text ?? '', /1 branche\(s\) fusionnée\(s\), 1 non fusionnée\(s\).*conflit sur page\.txt/);
      const again = JSON.parse(stepRuns(t, id, 'manager')[1]!.task);
      assert.ok(again.resume, 'le manager reprend sa session');
      assert.match(again.prompt, /Fusion en échec : Équipe devs[\s\S]*conflit sur page\.txt/);
      const rounds = t.hub.db.all<{ round: number; state: string }>('SELECT round, state FROM team_rounds WHERE pipeline_run_id=? ORDER BY round', id);
      assert.deepEqual(rounds.map(r => [r.round, r.state]), [[1, 'conflict'], [2, 'conflict']]);
      const r2 = stepRuns(t, id, 'devs').filter(r => r.purpose !== 'merge').map(r => r.branch).filter(b => b.includes('-r2-'));
      assert.equal(r2.length, 2, 'la 2e manche a ses propres branches');
      assert.equal(devsView(t, id).team.round, 2);
    } finally { await t.close(); }
  });

  it('un dev échoue: les autres finissent, le workflow est bloqué, « relancer » ne refait que sa tâche', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const tasks = [
        { id: 'a', title: 'A', details: 'STUB write a.txt A\nSTUB commit a' },
        { id: 'b', title: 'B', details: 'STUB write b.txt B\nSTUB commit b\nSTUB exitonce team-b 1' },
        { id: 'c', title: 'C', details: 'STUB write c.txt C\nSTUB commit c' },
      ];
      const id = await t.hub.engine.start(teamFlow({ tasks, agents: 3 }), 'Trois fichiers');
      await waitFor(() => { const v = devsView(t, id).team; return v.tasks.filter((x: any) => x.state === 'done').length === 2 && v.tasks.some((x: any) => x.state === 'failed'); }, 40_000, 'a et c faites, b en échec');
      const st = prState(t, id);
      assert.equal(st.state, 'stuck'); assert.match(st.stuck_reason!, /tâche b \(« B »\) : run failed/);
      assert.equal(stepRuns(t, id, 'devs').filter(r => r.purpose === 'merge').length, 0, 'pas de fusion tant qu\'une tâche manque');
      t.hub.engine.retryStep(id, 'devs');
      await waitPipe(t, id, 'done');
      const devs = stepRuns(t, id, 'devs').filter(r => r.purpose !== 'merge');
      assert.equal(devs.length, 4, 'seule la tâche b est relancée');
      assert.equal(devs.filter(r => r.branch.endsWith('-b')).length, 2);
      assert.equal(gitOut(t.sb.origin('demo'), 'show', `${prState(t, id).branch}:b.txt`), 'B');
    } finally { await t.close(); }
  });

  it('démo d\'équipe (hubctl demo): sa relecture renvoie une correction au manager, et « Valider » termine le workflow', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const fast = DEMO_TEAM_PIPELINE.replace(/STUB sleep \d+/g, 'STUB sleep 0');     // la même démo, sans ses pauses
      assert.deepEqual(parsePipelineText(fast).errors, []);
      const id = await t.hub.engine.start(fast, 'Espace client');
      const g = await waitFor(() => t.hub.db.get<{ id: string }>(`SELECT id FROM gates WHERE pipeline_run_id=? AND state='pending'`, id), 60_000, 'relecture');
      assert.deepEqual(t.hub.engine.fixTarget(g.id), { stepId: 'manager', label: 'le manager' }, 'sa flèche « correction » va au manager');
      await t.hub.engine.decideGate(g.id, 'ok', '');
      const end = await waitFor(() => ['done', 'stuck'].includes(prState(t, id).state) && prState(t, id), 10_000, 'fin du workflow');
      assert.equal(end.state, 'done', `valider termine le workflow (raison : ${end.stuck_reason})`);
      assert.equal(stepRuns(t, id, 'manager').length, 1, 'valider ne relance pas le manager');
    } finally { await t.close(); }
  });
});

describe('longue liste de tâches: lue en entier, et relue sans refaire l\'étape si le hub l\'avait mal lue', () => {
  const flow = (manager: string) => `
name: t-long
repo: demo
steps:
  - { id: task, type: input }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    verdict: .hub/verdict.json
    prompt: |
      ${manager}
      STUB verdict long pass
  - { id: devs, type: team, role: build, node_cap: build, agents: 2, tools: [Edit] }
edges:
  - { id: e_start, from: task, to: manager, label: "Découpe.", handoff: { task: true } }
  - { id: e_devs, from: manager, to: devs, when: pass, label: "Fais ta tâche." }
`;
  const LIST = (n: number, size: number) => JSON.stringify({ tasks: Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: `Tâche ${i}`, details: `STUB write t${i}.txt ${i}\nSTUB commit t${i}\n${'é'.repeat(size)}FIN${i}` })) });
  const managers = (t: TestHub, id: string) => stepRuns(t, id, 'manager');
  const asked = (t: TestHub) => stubCalls(t.sb).filter(c => c.args.some(a => a.includes('STUB verdict long') || a.includes("arrêté après ton passage"))).length;
  /** Le fichier de la 1re session du manager, dans son dossier de travail sur la machine. */
  const listFile = (t: TestHub, r: RunRow) => join(loadNodes(t.sb.brains).find(n => n.id === r.node_id)!.local!.work_home, '.wt', r.id, '.hub', 'tasks.json');
  const until = (t: TestHub, id: string, re: RegExp) => waitFor(() => re.test(prState(t, id).stuck_reason ?? ''), 30_000, `arrêt ${re} (actuel : ${prState(t, id).stuck_reason})`);

  it('détail d\'une tâche: gardé en entier jusqu\'à 80 000 octets; au-delà, la coupure est écrite', () => {
    const [a, b] = parseTeamTasks(JSON.stringify({ tasks: [{ id: 'a', title: 'A', details: 'x'.repeat(79_000) }, { id: 'b', title: 'B', details: `x${'é'.repeat(45_000)}` }] }));
    assert.equal(a!.details.length, 79_000);
    const [kept, note] = b!.details.split('\n\n'); assert.equal(kept, `x${'é'.repeat(39_999)}`, 'jamais un caractère coupé en deux');
    assert.equal(note, '[…] (détail coupé par le hub : trop long)');
  });

  it('« Relancer » relit la liste: plus de 200 Ko, chaque dev reçoit tout son détail, l\'agent ne refait rien', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow('STUB write .hub/tasks.json {"tasks":['), 'Longue demande');
      await until(t, id, /^liste des tâches illisible \(\.hub\/tasks\.json\) : JSON invalide$/);
      const first = managers(t, id)[0]!; const f = listFile(t, first);
      // coupée en route par une machine aux anciens scripts: l'arrêt le dit, et rien ne repart pour l'agent
      const full = LIST(4, 30_000); assert.ok(Buffer.byteLength(full) > 200_000);
      writeFileSync(f, Buffer.from(full).subarray(0, 200_000));
      assert.equal(t.hub.engine.retryStep(id, 'manager'), 'entry:manager');
      await until(t, id, /coupée à 200 Ko à la lecture, les scripts du hub ne sont pas encore à jour/);
      assert.equal(managers(t, id).length, 1); assert.equal(prState(t, id).state, 'stuck');
      // fichier pas lisible à cet instant (machine qui ne répond pas): rien ne repart non plus
      renameSync(f, `${f}.off`); t.hub.engine.retryStep(id, 'manager');
      await until(t, id, /introuvable pour le moment/); assert.equal(managers(t, id).length, 1);
      writeFileSync(f, full);
      t.hub.engine.retryStep(id, 'manager'); try { t.hub.engine.retryStep(id, 'manager'); } catch { /* déjà repartie */ }   // double clic
      await waitPipe(t, id, 'done');
      assert.equal(managers(t, id).length, 1, 'aucune nouvelle session'); assert.equal(asked(t), 1);
      const devs = stepRuns(t, id, 'devs').filter(r => r.purpose !== 'merge'); assert.equal(devs.length, 4, 'une seule manche');
      for (const [i, r] of devs.sort((a, b) => a.branch.localeCompare(b.branch)).entries()) assert.ok((JSON.parse(r.task).prompt as string).includes(`${'é'.repeat(30_000)}FIN${i}`), `détail de la tâche ${i} complet`);
    } finally { await t.close(); }
  });

  it('des reprises refusées au démarrage entre-temps ne comptent pas: la session terminée redevient la bonne', async () => {
    const t = makeHub({ nodes: NODES });
    const roles = new Set(loadNodes(t.sb.brains).map(n => join(n.local!.brains_home, 'global/claude/roles/manager.md')));
    try {
      const id = await t.hub.engine.start(flow('STUB write .hub/tasks.json {"tasks":['), 'Longue demande');
      await until(t, id, /JSON invalide$/);
      const first = managers(t, id)[0]!;
      for (const r of roles) renameSync(r, `${r}.off`);
      for (const n of [2, 3]) { t.hub.engine.retryStep(id, 'manager'); await waitFor(() => managers(t, id).length === n && managers(t, id).every(r => ['done', 'failed'].includes(r.state)) && /démarrage refusé/.test(prState(t, id).stuck_reason ?? ''), 30_000, `reprise ${n} refusée`); }
      for (const r of roles) renameSync(`${r}.off`, r);
      writeFileSync(listFile(t, first), LIST(2, 10));
      t.hub.engine.retryStep(id, 'manager');
      await waitPipe(t, id, 'done');
      assert.equal(managers(t, id).length, 3); assert.equal(asked(t), 1, 'l\'agent n\'a tourné qu\'une fois');
      const s = t.hub.engine.snapshot(id)!.steps.find((x: any) => x.id === 'manager') as any;
      assert.equal(s.state, 'done'); assert.equal(s.runId, first.id);
      assert.deepEqual(t.hub.db.all(`SELECT id FROM runs WHERE pipeline_run_id=? AND state='failed' AND resolved_by IS NULL`, id), [], 'plus rien à traiter');
    } finally { await t.close(); }
  });

  it('liste vraiment mal écrite: la session de l\'agent reprend pour la corriger, avec la raison; ta consigne aussi', async () => {
    const t = makeHub({ nodes: NODES });
    try {
      const id = await t.hub.engine.start(flow('STUB write .hub/tasks.json {"tasks":['), 'Longue demande');
      await until(t, id, /JSON invalide$/);
      t.hub.engine.retryStep(id, 'manager');
      const again = await waitFor(() => managers(t, id)[1], 20_000, 'reprise'); assert.match(JSON.parse(again.task).prompt, /arrêté après ton passage: liste des tâches illisible[\s\S]*Corrige ce point/);
      await waitFor(() => managers(t, id)[1]!.state === 'done' && prState(t, id).state === 'stuck', 30_000, 'encore arrêté');
      writeFileSync(listFile(t, managers(t, id)[0]!), LIST(1, 10));
      const r = t.hub.engine.retryStep(id, 'manager', 'STUB say vu'); assert.match(r, /^r_/, 'une consigne va toujours à l\'agent');
      await waitPipe(t, id, 'done');
    } finally { await t.close(); }
  });
});
