import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHub, settle, waitFor, agentTask, branchExists, stubCalls, events, sleep, gitOut, type TestHub } from './helpers.ts';
import { createHub } from '../src/hub.ts';
import { StartLater } from '../src/runs.ts';

/** L'appel du faux claude dont la consigne est exactement celle-ci, suivie de ce que le hub y ajoute (commandes permises). */
const callsOf = (t: TestHub, prompt: string) => stubCalls(t.sb).filter(c => c.args[c.args.indexOf('-p') + 1]?.startsWith(`${prompt}\n\n## Commandes permises\n`));

describe('RunManager (nœud local + faux claude)', () => {
  let t: TestHub;
  before(() => { t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }] }); });
  after(async () => { await t.close(); });

  it('cycle de vie: lance, suit, termine, garde session / coût / résumé', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('bonjour\nSTUB write a.txt hello\nSTUB commit un\nSTUB cost 0.25') });
    const r = await settle(t.hub, id);
    assert.equal(r.state, 'done'); assert.equal(r.exit_code, 0);
    assert.match(r.session_id ?? '', /^sess-/); assert.equal(r.cost_usd, 0.25);
    assert.match(r.result_text ?? '', /^terminé/);
    const kinds = events(t.hub, id).map(e => e.kind);
    assert.ok(kinds.includes('system') && kinds.includes('text') && kinds.includes('tool') && kinds.includes('final'));
  });

  it('transmet les outils autorisés et le rôle au claude du nœud (flags du CLI)', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('x', { tools: ['Edit', 'Bash(git *)'] }) });
    await settle(t.hub, id);
    const call = callsOf(t, 'x')[0]!;
    assert.ok(call, 'appel du faux claude retrouvé');
    assert.match(call.args[call.args.indexOf('-p') + 1]!, /- Lancer : `git …`\./, 'ses commandes, dites d\'avance');
    assert.equal(call.args[call.args.indexOf('--allowedTools') + 1], 'Edit,Bash(git *)');
    assert.ok(call.args.includes('--permission-prompts') && call.args[call.args.indexOf('--permission-prompts') + 1] === 'none');
    assert.ok(call.args.includes('--output-format') && call.args.includes('stream-json') && call.args.includes('--verbose'));
    assert.match(call.args[call.args.indexOf('--append-system-prompt-file') + 1]!, /runs\/[^/]+\/role\.md$/, 'copie du rôle propre au run (skills et dépôts du rôle ajoutés)');
  });

  it('question → réponse → reprise: même session, même worktree, prompt avec la réponse', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('start\nSTUB write fichier.txt un\nSTUB ask Quelle couleur ?|bleu|rouge') });
    const r = await settle(t.hub, a);
    assert.equal(r.state, 'waiting_human'); assert.equal(r.waiting_for, 'question');
    const q = t.hub.runs.questionOf(r)!;
    assert.equal(q.question, 'Quelle couleur ?'); assert.deepEqual(q.options, ['bleu', 'rouge']);
    const b = t.hub.runs.answer(a, 'bleu');
    const rb = await settle(t.hub, b);
    assert.equal(rb.state, 'done');
    assert.equal(rb.session_id, r.session_id, 'même session reprise');
    assert.equal(rb.wt_owner, r.wt_owner, 'même worktree');
    assert.equal(t.hub.runs.get(a)!.resolved_by, b);
    assert.equal(t.hub.runs.get(a)!.state, 'done');
    const txt = events(t.hub, b).filter(e => e.kind === 'text').map(e => e.text).join('\n');
    assert.match(txt, /Quelle couleur \?/); assert.match(txt, /bleu/);
    const call = stubCalls(t.sb).filter(c => c.args.includes('--resume')).pop()!;
    assert.equal(call.args[call.args.indexOf('--resume') + 1], r.session_id);
    assert.equal(call.cwd, stubCalls(t.sb).find(c => c.args.some(x => x.startsWith('start')))!.cwd, 'même dossier de travail');
    assert.throws(() => t.hub.runs.answer(a, 'encore'), /n'attend pas de réponse/);
  });

  it('refus d\'autorisation → approbation → reprise avec la règle ajoutée aux outils', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('go\nSTUB deny Bash(docker compose up)', { tools: ['Edit'] }) });
    const r = await settle(t.hub, a);
    assert.equal(r.state, 'waiting_human'); assert.equal(r.waiting_for, 'approval');
    assert.deepEqual(t.hub.runs.denials(r).map(d => d.rule), ['Bash(docker compose up)']);
    assert.equal(t.hub.runs.pendingApprovals(a).length, 1);
    assert.ok(events(t.hub, a).some(e => e.kind === 'denied'));
    const b = t.hub.runs.approve(a);
    const rb = await settle(t.hub, b);
    assert.equal(rb.state, 'done');
    const call = stubCalls(t.sb).filter(c => c.args.includes('--resume')).pop()!;
    assert.equal(call.args[call.args.indexOf('--allowedTools') + 1], 'Edit,Bash(docker compose up)');
    assert.ok(events(t.hub, b).some(e => e.text.startsWith('exécuté: Bash(docker compose up)')), 'la commande a bien été exécutée après approbation');
    assert.equal(t.hub.runs.pendingApprovals(a).length, 0);
  });

  it('« continuer sans »: ignore les refus et termine le run', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('go\nSTUB deny Bash(rm -rf x)') });
    const rs = await settle(t.hub, a);
    assert.equal(rs.state, 'waiting_human', JSON.stringify(rs));
    t.hub.runs.skipApprovals(a);
    assert.equal(t.hub.runs.get(a)!.state, 'done');
    assert.equal(t.hub.runs.pendingApprovals(a).length, 0);
  });

  it('annulation: SIGINT au groupe de processus, état cancelled, exit 130', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('long\nSTUB sleep 30') });
    await t.hub.runs.waitState(a, s => s === 'running');
    await sleep(300);
    await t.hub.runs.cancel(a);
    const r = await settle(t.hub, a);
    assert.equal(r.state, 'cancelled'); assert.equal(r.exit_code, 130);
  });

  it('annulation pendant le démarrage (« starting »): le run finit annulé, claude ne tourne jamais ou est arrêté aussitôt', async () => {
    for (let k = 0; k < 3; k++) {
      const tag = `démarrage-annulé-${k}`;
      const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask(`${tag}\nSTUB sleep 2\nSTUB write fini-${k}.txt oui\nSTUB say ${tag}-fini`) });
      assert.equal(t.hub.runs.get(a)!.state, 'starting', 'annulé pendant que le nœud prépare le démarrage');
      await sleep(k * 60);                                 // avant, pendant ou juste après l'envoi du start
      await t.hub.runs.cancel(a);
      const r = await settle(t.hub, a, 30_000);
      assert.equal(r.state, 'cancelled', `essai ${k}: ${r.note ?? ''}`);
      await sleep(2500);                                   // le temps qu'un claude oublié aurait mis à finir
      assert.equal(t.hub.runs.get(a)!.state, 'cancelled', 'reste annulé');
      assert.ok(!events(t.hub, a).some(e => e.text === `${tag}-fini`), 'claude n\'est jamais allé au bout');
      const wt = join(t.sb.root, 'nodes', 'dev', 'work', '.wt', a);
      assert.ok(!existsSync(join(wt, `fini-${k}.txt`)), 'aucun fichier écrit');
      const calls = stubCalls(t.sb).filter(c => c.args.some(x => x.includes(tag))).length;
      assert.ok(calls <= 1, 'jamais relancé');
    }
    // une annulation avant même l'envoi (pendant la préparation): rien n'est envoyé, la relance repart d'un worktree neuf
    const prep = t.hub.runs.prepare;
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    t.hub.runs.prepare = async (run, node, task) => { await gate; return prep ? prep(run, node, task) : task; };
    try {
      const b = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('préparation-annulée\nSTUB say jamais') });
      assert.equal(t.hub.runs.get(b)!.state, 'starting');
      await t.hub.runs.cancel(b); release();
      const rb = await settle(t.hub, b);
      assert.equal(rb.state, 'cancelled'); assert.equal(rb.note, 'annulé avant le démarrage');
      await sleep(300);
      assert.ok(!stubCalls(t.sb).some(c => c.args.some(x => x.includes('préparation-annulée'))), 'claude jamais lancé');
      t.hub.runs.prepare = prep;
      const again = await settle(t.hub, t.hub.runs.retry(b));
      assert.equal(again.state, 'done', again.note ?? ''); assert.equal(JSON.parse(again.task).wt_of, undefined, 'pas de worktree à reprendre');
    } finally { t.hub.runs.prepare = prep; release(); }
  });

  it('session arrêtée avant d\'avoir écrit une ligne (aucun flux sur la machine): le run se termine quand même, jamais « en cours » pour toujours', async () => {
    const tr = (t.hub.runs as any).transport, exec = tr.exec;
    // juste après le start, avant que le hub ne suive ce run: ce que laisse un lancement arrêté dans ses tout premiers instants
    const cut = async (tag: string, leave: (run: string) => void, cancel: boolean) => {
      tr.exec = async function (node: any, cmd: string, ...rest: any[]) {
        const r = await exec.call(tr, node, cmd, ...rest); const m = /^start (\S+)/.exec(cmd);
        if (m && t.hub.runs.get(m[1]!)?.task.includes(tag)) {
          const run = join(t.sb.root, 'nodes', 'dev', 'hub', 'runs', m[1]!);
          try { process.kill(-Number(readFileSync(join(run, 'pid'), 'utf8')), 'SIGKILL'); } catch { /* déjà fini */ }
          rmSync(join(run, 'stream.jsonl'), { force: true }); rmSync(join(run, 'exit_code'), { force: true }); leave(run);
          if (cancel) t.hub.db.run('UPDATE runs SET cancelling=1 WHERE id=?', m[1]!);
        }
        return r;
      };
      try { const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask(`${tag}\nSTUB sleep 20`) }); return await settle(t.hub, id, 6_000); }
      finally { tr.exec = exec; }
    };
    const a = await cut('flux-absent-annulé', run => writeFileSync(join(run, 'exit_code'), '130\n'), true);
    assert.equal(a.state, 'cancelled'); assert.equal(a.exit_code, 130);
    const b = await cut('flux-absent-tué', () => {}, true); assert.equal(b.state, 'cancelled', 'arrêtée avant son propre piège: aucun code de sortie');
    const c = await cut('flux-absent-perdu', () => {}, false); assert.equal(c.state, 'lost');
    const d = await cut('dossier-absent', run => rmSync(run, { recursive: true, force: true }), false);
    assert.equal(d.state, 'lost'); assert.match(d.note ?? '', /dossier de run absent/);
  });

  it('« interrompre et envoyer »: annule le tour puis reprend la session avec le message', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('long\nSTUB sleep 30') });
    await t.hub.runs.waitState(a, s => s === 'running'); await sleep(300);
    const b = await t.hub.runs.interruptAndSend(a, 'finalement fais plutôt autre chose');
    const rb = await settle(t.hub, b);
    assert.equal(rb.state, 'done');
    assert.equal(rb.session_id, t.hub.runs.get(a)!.session_id);
    assert.equal(t.hub.runs.get(a)!.resolved_by, b);
    assert.match(events(t.hub, b).filter(e => e.kind === 'text').map(e => e.text).join(' '), /autre chose/);
  });

  it('redacteur: un secret affiché par l\'agent n\'est jamais stocké ni diffusé', async () => {
    const secret = 'sk-ant-api03-' + 'A1b2C3d4'.repeat(6);
    const gh = 'ghp_' + 'Z9y8X7w6'.repeat(5);
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask(`STUB say clé ${secret} et ${gh}\nSTUB say Authorization: Bearer abcdef1234567890abcdef`) });
    const r = await settle(t.hub, id);
    assert.equal(r.state, 'done');
    const rows = t.hub.db.all<{ json: string }>('SELECT json FROM run_events WHERE run_id=?', id).map(x => x.json).join('\n');
    assert.ok(!rows.includes(secret) && !rows.includes(gh) && !rows.includes('abcdef1234567890abcdef'), 'secrets absents de la base');
    assert.match(rows, /MASQUE/);
  });

  it('ligne JSON coupée: le hub attend la fin de la ligne avant de la consommer', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB partial 1.2') });
    await t.hub.runs.waitState(id, s => s === 'running'); await sleep(500);
    const mid = t.hub.db.all<{ json: string }>('SELECT json FROM run_events WHERE run_id=?', id);
    assert.ok(mid.every(r => { try { JSON.parse(r.json); return true; } catch { return false; } }), 'aucune ligne incomplète en base');
    const r = await settle(t.hub, id);
    assert.equal(r.state, 'done');
    assert.ok(events(t.hub, id).some(e => e.text.startsWith('ligne coupée')));
    const offset = t.hub.runs.get(id)!.stream_offset;
    const size = readFileSync(join(t.sb.root, 'nodes', 'dev', 'hub', 'runs', id, 'stream.jsonl')).length;
    assert.equal(offset, size, 'offset = taille du flux');
  });

  it('code de sortie non nul → failed (pas cancelled)', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB exit 3') });
    const r = await settle(t.hub, id);
    assert.equal(r.state, 'failed'); assert.equal(r.exit_code, 3);
  });

  it('rôle inconnu / branche invalide: refus propre au démarrage (rien ne reste sur le nœud)', async () => {
    const a = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('x', { role: 'inexistant' }) });
    const ra = await settle(t.hub, a);
    assert.equal(ra.state, 'failed'); assert.match(ra.note ?? '', /rôle inconnu/);
    assert.ok(!existsSync(join(t.sb.root, 'nodes', 'dev', 'hub', 'runs', a)));
    const b = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('x', { branch: 'a/../b' }) });
    const rb = await settle(t.hub, b);
    assert.equal(rb.state, 'failed'); assert.match(rb.note ?? '', /branche invalide/);
  });

  it('run perdu (processus tué sans exit_code) → lost, puis relance', async () => {
    const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('STUB sleep 30') });
    await t.hub.runs.waitState(id, s => s === 'running'); await sleep(300);
    const pid = Number(readFileSync(join(t.sb.root, 'nodes', 'dev', 'hub', 'runs', id, 'pid'), 'utf8'));
    process.kill(-pid, 'SIGKILL');
    const r = await settle(t.hub, id);
    assert.equal(r.state, 'lost');
    const again = t.hub.runs.retry(id);
    assert.equal(t.hub.runs.get(id)!.resolved_by, again);
    await t.hub.runs.waitState(again, s => s === 'running'); await sleep(300);
    await t.hub.runs.cancel(again);
    assert.equal((await settle(t.hub, again)).state, 'cancelled');
  });
});

describe('ordonnancement', () => {
  it('max_parallel respecté, file d\'attente, puis libération', async () => {
    const t = makeHub({ nodes: [{ id: 'solo', caps: ['build'], max_parallel: 1 }] });
    try {
      const a = t.hub.runs.launch({ nodeId: 'solo', task: agentTask('STUB sleep 1.5') });
      const b = t.hub.runs.launch({ nodeId: 'solo', task: agentTask('STUB say ok') });
      await t.hub.runs.waitState(a, s => s === 'running'); await sleep(300);
      assert.equal(t.hub.runs.get(b)!.state, 'pending', 'le second attend');
      assert.equal((await settle(t.hub, a)).state, 'done');
      assert.equal((await settle(t.hub, b)).state, 'done');
    } finally { await t.close(); }
  });

  it('répartit par capacité sur le nœud le moins chargé et respecte la pause', async () => {
    const t = makeHub({ nodes: [{ id: 'n1', caps: ['build'], max_parallel: 3 }, { id: 'n2', caps: ['build'], max_parallel: 3 }] });
    try {
      const a = t.hub.runs.launch({ cap: 'build', task: agentTask('STUB sleep 2') });
      await t.hub.runs.waitState(a, s => s === 'running');
      const b = t.hub.runs.launch({ cap: 'build', task: agentTask('STUB sleep 1') });
      await t.hub.runs.waitState(b, s => s === 'running');
      assert.notEqual(t.hub.runs.get(a)!.node_id, t.hub.runs.get(b)!.node_id);
      t.hub.runs.setPaused('n1', true); t.hub.runs.setPaused('n2', true);
      const c = t.hub.runs.launch({ cap: 'build', task: agentTask('STUB say ok') });
      await sleep(400); assert.equal(t.hub.runs.get(c)!.state, 'pending', 'tous les nœuds en pause');
      t.hub.runs.setPaused('n1', false); t.hub.runs.setPaused('n2', false);
      assert.equal((await settle(t.hub, c)).state, 'done');
      await settle(t.hub, a);
    } finally { await t.close(); }
  });

  it('worktree partagé (wt_of): attend que son run ait créé le worktree, part sur sa machine; jamais « wt_of invalide »', async () => {
    const t = makeHub({ nodes: [{ id: 'n1', caps: ['build'], max_parallel: 4 }, { id: 'n2', caps: ['build'], max_parallel: 4 }] });
    try {
      const cwdOf = (tag: string) => stubCalls(t.sb).find(c => c.args.some(x => x.includes(tag)))?.cwd;
      // 1) file relue après une pause, la suite AVANT son propriétaire (même milliseconde, identifiants dans l'autre ordre)
      t.hub.runs.setPaused('n1', true);
      const owner = t.hub.runs.launch({ nodeId: 'n1', task: agentTask('proprio-1\nSTUB write a.txt A') });
      const kids = ['suite-1a', 'suite-1b', 'suite-1c'].map(p => t.hub.runs.launch({ cap: 'build', task: { ...agentTask(`${p}\nSTUB say ${p}`), wt_of: owner } }));
      const at = t.hub.runs.get(owner)!.created_at;
      for (const k of kids) t.hub.db.run('UPDATE runs SET created_at=? WHERE id=?', at - 5, k);
      t.hub.runs.setPaused('n1', false);
      for (const k of [owner, ...kids]) { const r = await settle(t.hub, k); assert.equal(r.state, 'done', `${k}: ${r.note ?? ''}`); assert.equal(r.node_id, 'n1', 'la machine du worktree'); }
      for (const p of ['suite-1a', 'suite-1b', 'suite-1c']) assert.equal(cwdOf(p), cwdOf('proprio-1'), `${p}: même worktree`);
      // 2) propriétaire remis en attente (préparation pas prête): la suite l'attend au lieu de partir sans worktree
      const prep = t.hub.runs.prepare; let once = true;
      t.hub.runs.prepare = (run, node, task) => {
        if (once && run.task.includes('proprio-2')) { once = false; throw new StartLater('image en construction', 400); }
        return prep ? prep(run, node, task) : task;
      };
      try {
        const o2 = t.hub.runs.launch({ nodeId: 'n2', task: agentTask('proprio-2\nSTUB write b.txt B') });
        const k2 = t.hub.runs.launch({ nodeId: 'n1', task: { ...agentTask('suite-2\nSTUB say suite-2'), wt_of: o2 } });
        await sleep(150);
        assert.equal(t.hub.runs.get(k2)!.state, 'pending', 'attend le worktree');
        const [r2, rk] = [await settle(t.hub, o2), await settle(t.hub, k2)];
        assert.equal(r2.state, 'done'); assert.equal(rk.state, 'done', rk.note ?? '');
        assert.equal(rk.node_id, 'n2', 'part sur la machine du worktree, pas sur celle demandée');
        assert.equal(cwdOf('suite-2'), cwdOf('proprio-2'));
      } finally { t.hub.runs.prepare = prep; }
    } finally { await t.close(); }
  });

  it('rate_limit: pause globale des nouveaux démarrages', async () => {
    const t = makeHub({ nodes: [{ id: 'n1', caps: ['build'], max_parallel: 3 }] });
    try {
      (t.hub.runs as any).rateLimitPauseMs = 700;
      const a = t.hub.runs.launch({ nodeId: 'n1', task: agentTask('STUB ratelimit\nSTUB sleep 0.5') });
      await waitFor(() => (t.hub.runs as any).rateLimitedUntil > Date.now(), 10_000, 'rate limit détecté');
      const b = t.hub.runs.launch({ nodeId: 'n1', task: agentTask('STUB say ok') });
      await sleep(300); assert.equal(t.hub.runs.get(b)!.state, 'pending');
      assert.equal((await settle(t.hub, b, 20_000)).state, 'done');
      await settle(t.hub, a);
    } finally { await t.close(); }
  });
});

describe('reprise après redémarrage du hub', () => {
  it('un run en cours est retrouvé; aucun événement perdu ni dupliqué', async () => {
    const t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }], start: true });
    try {
      const id = t.hub.runs.launch({ nodeId: 'dev', task: agentTask('avant\nSTUB sleep 2\nSTUB say après') });
      await t.hub.runs.waitState(id, s => s === 'running');
      await waitFor(() => t.hub.db.all('SELECT 1 FROM run_events WHERE run_id=?', id).length >= 2, 10_000, 'premiers événements');
      await t.hub.stop();                                    // "crash" du hub (la base est fermée)
      const hub2 = createHub({ ...t.sb.cfg }); hub2.reload(); hub2.start();
      try {
        const r = await hub2.runs.waitState(id, s => ['done', 'failed', 'lost'].includes(s), 20_000);
        assert.equal(r.state, 'done');
        const seqs = hub2.db.all<{ seq: number }>('SELECT seq FROM run_events WHERE run_id=? ORDER BY seq', id).map(x => x.seq);
        assert.deepEqual(seqs, seqs.map((_, i) => i + 1), 'séquence continue');
        const stream = readFileSync(join(t.sb.root, 'nodes', 'dev', 'hub', 'runs', id, 'stream.jsonl'), 'utf8').trim().split('\n');
        assert.equal(seqs.length, stream.length, 'une ligne du flux = un événement, sans doublon');
        assert.ok(hub2.runs.feed(id).flatMap(f => f.items).some(i => i.text === 'après'));
      } finally { await hub2.stop(); }
    } finally { await (async () => { try { await t.close(); } catch { /* base déjà fermée */ } })(); }
  });

  it('run inséré en "starting" juste avant un crash: le start est rejoué (idempotent)', async () => {
    const t = makeHub({ nodes: [{ id: 'dev', caps: ['build'], max_parallel: 2 }], start: false });
    try {
      // comme si le hub était tombé entre l'insertion du run et l'appel à `start` sur le nœud
      const id = 'r_crash0001abcd';
      t.hub.db.run(`INSERT INTO runs(id,node_id,repo,branch,role,state,wt_owner,task,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
        id, 'dev', 'demo', 't/crash', 'build', 'starting', id, JSON.stringify(agentTask('STUB say reprise', { branch: 't/crash' })), Date.now());
      assert.ok(!existsSync(join(t.sb.root, 'nodes', 'dev', 'hub', 'runs', id)));
      t.hub.start();
      const r = await settle(t.hub, id);
      assert.equal(r.state, 'done');
      assert.equal(callsOf(t, 'STUB say reprise').length, 1, 'le faux claude n\'a tourné qu\'une fois');
    } finally { await t.close(); }
  });
});

describe('nœud', () => {
  it('health, sync et clone passent par la liste blanche', async () => {
    const t = makeHub({ nodes: [{ id: 'dev', caps: ['build'] }] });
    try {
      const h = await t.hub.runs.health('dev');
      assert.ok('claude_version' in h && 'disk_free_gb' in h, JSON.stringify(h));
      assert.equal(t.hub.runs.nodeRows()[0]!.state, 'ok');
      const git = gitOut(t.sb.root, '--version'); assert.match(git, /git version/);
      await assert.rejects(() => t.hub.runs.clone('dev', 'x', 'pas/valide/du/tout'), /commande|invalide|refus/i);
      assert.ok(!branchExists(t.sb.origin('demo'), 'zzz'));
    } finally { await t.close(); }
  });
});
