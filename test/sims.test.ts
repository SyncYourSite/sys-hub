// Simulateurs du mode debug (node/sim): un vrai processus, joint comme le fait l'application testée (SMTP, HTTP, S3, Didit),
// et le module chargé dans l'application pour détourner les adresses écrites en dur.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { waitFor } from './helpers.ts';

const SIM = join(import.meta.dirname, '..', 'node', 'sim'); const freePort = async () => { const s = createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); const p = (s.address() as AddressInfo).port; await new Promise(r => s.close(r)); return p; };
let sim: ChildProcess; let base = ''; let boxUrl = ''; let smtp = 0;
const box = async (a = 0) => (await (await fetch(`${boxUrl}/_box?after=${a}`)).json()) as { seq: number; items: any[]; out: string[] };
/** Un client SMTP minimal: envoie chaque ligne après la réponse de la précédente; rend les réponses. */
const talk = (lines: string[]) => new Promise<string[]>((ok, ko) => {
  const s = connect(smtp, '127.0.0.1'); const got: string[] = []; const q = [...lines]; s.setTimeout(5000, () => s.destroy(new Error('SMTP : pas de réponse'))); s.on('error', ko); s.on('close', () => ok(got));
  s.on('data', d => { for (const l of d.toString().split('\r\n')) if (/^\d{3} /.test(l)) { got.push(l); const n = q.shift(); if (n !== undefined) s.write(`${n}\r\n`); } });
});

describe('simulateurs du mode debug', () => {
  before(async () => {
    const [p, b, s] = [await freePort(), await freePort(), await freePort()]; base = `http://127.0.0.1:${p}`; boxUrl = `http://127.0.0.1:${b}`; smtp = s;
    sim = spawn(process.execPath, [join(SIM, 'server.mjs')], { env: { ...process.env, SIM_PORT: String(p), SIM_BOX_PORT: String(b), SIM_SMTP_PORT: String(s), SIM_PUBLIC: base, SIM_SECRET: 'secret-sim' }, stdio: 'ignore' });
    await waitFor(async () => (await fetch(`${boxUrl}/_box`).catch(() => null))?.ok, 10_000, 'simulateurs');
  });
  after(() => { sim.kill('SIGKILL'); });

  it('e-mail: identifiants acceptés, message en plusieurs parties, accents, liens, pièce jointe; rien n\'est distribué', async () => {
    const mail = ['From: =?utf-8?Q?Boutique_d=C3=A9mo?= <boutique@exemple.test>', 'To: client@exemple.test', 'Subject: =?utf-8?B?', ' Q29uZmlybcOp?=', 'Content-Type: multipart/mixed; boundary="aa"', '', '--aa', 'Content-Type: multipart/alternative; boundary="bb"', '',
      '--bb', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', 'R=C3=A9serv=C3=A9 : https://exemple.test/a?x=3D1', '..fin', '--bb', 'Content-Type: text/html; charset=utf-8', '', '<p>Clique <a href="https://exemple.test/ok?a=1&amp;b=2">ici</a></p><script>alert(1)</script>', '--bb--',
      '--aa', 'Content-Type: application/pdf', 'Content-Disposition: attachment; filename="facture.pdf"', 'Content-Transfer-Encoding: base64', '', 'JVBERi0=', '--aa--', '.'].join('\r\n').replace('=?utf-8?B?\r\n ', '=?utf-8?B?');
    const r = await talk(['EHLO app', 'AUTH LOGIN', Buffer.from('u').toString('base64'), Buffer.from('p').toString('base64'), 'MAIL FROM:<a@exemple.test>', 'RCPT TO:<client@exemple.test>', 'DATA', mail, 'AUTH PLAIN AHUAcA==', 'QUIT']);
    assert.deepEqual(r.map(x => x.slice(0, 3)), ['220', '250', '334', '334', '235', '250', '250', '354', '250', '235', '221']);
    const m = (await box()).items.find(x => x.kind === 'mail'); assert.equal(m.subject, 'Confirmé'); assert.equal(m.from, 'Boutique démo <boutique@exemple.test>'); assert.match(m.text, /^Réservé : https:\/\/exemple\.test\/a\?x=1\r?\n\.fin/);
    assert.deepEqual(m.links, ['https://exemple.test/ok?a=1&b=2', 'https://exemple.test/a?x=1']); assert.deepEqual(m.files, ['facture.pdf']); assert.equal(m.html, undefined, 'le HTML reste au simulateur');
    const v = await fetch(m.url); assert.match(v.headers.get('content-security-policy')!, /default-src 'none'/); assert.match(await v.text(), /Clique/);
  });

  it('WhatsApp et S3 (envoi signé par morceaux, lecture, suppression)', async () => {
    const w = await fetch(`${base}/whatsapp/api/sessions/s1/messages/send-text`, { method: 'POST', body: JSON.stringify({ chatId: '33600000000@c.us', text: 'Bonjour' }) }); assert.equal(w.status, 200);
    const it = (await box()).items.find(x => x.kind === 'whatsapp'); assert.deepEqual([it.to, it.text], ['33600000000', 'Bonjour']);
    const body = '5;chunk-signature=aa\r\nhello\r\n1;chunk-signature=bb\r\n!\r\n0;chunk-signature=cc\r\n\r\n'; const u = `${base}/s3/photos/avant%20apr%C3%A8s.txt`;
    const put = await fetch(u, { method: 'PUT', body, headers: { 'content-type': 'text/html', 'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' } }); assert.equal(put.status, 200); assert.ok(put.headers.get('etag'));
    const g = await fetch(u); assert.equal(await g.text(), 'hello!'); assert.match(g.headers.get('content-security-policy')!, /sandbox/); assert.equal((await fetch(u, { method: 'HEAD' })).headers.get('content-length'), '6');
    assert.equal((await fetch(u, { method: 'DELETE' })).status, 204); const no = await fetch(u); assert.equal(no.status, 404); assert.match(await no.text(), /NoSuchKey/); assert.equal((await box()).items.find(x => x.kind === 'file').name, 'photos/avant après.txt');
    assert.equal((await fetch(`${base}/s3/%E0%A4%A`)).status, 400, 'adresse illisible: refusée, le simulateur continue');
  });

  it('Didit et adresses en dur: fetch, https.request et https.get détournés, décision signée renvoyée; un autre hôte est signalé', async () => {
    const hooks: { sig: string; body: string }[] = []; const app = createServer((q, r) => { let b = ''; q.on('data', d => { b += d; }); q.on('end', () => { hooks.push({ sig: String(q.headers['x-signature']), body: b }); r.end('{}'); }); }); await new Promise<void>(r => app.listen(0, '127.0.0.1', r)); const port = (app.address() as AddressInfo).port;
    try {
      const code = `import https,{get} from 'node:https';const J={vendor_data:'u1',callback:'http://app.test/retour?x=1'};
        const r=await fetch('https://verification.didit.me/v3/session/',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(J)});const a=await r.json();
        const b=await new Promise((ok,ko)=>{const q=https.request({hostname:'verification.didit.me',path:'/v3/session/',method:'POST',headers:{'content-type':'application/json'}},(s)=>{let t='';s.on('data',(d)=>{t+=d});s.on('end',()=>ok(JSON.parse(t)))});q.on('error',ko);q.end(JSON.stringify(J))});
        const c=await new Promise((ok,ko)=>{get('https://verification.didit.me/v3/session/'+a.session_id+'/decision/',(s)=>{let t='';s.on('data',(d)=>{t+=d});s.on('end',()=>ok(JSON.parse(t)))}).on('error',ko)});
        await fetch('https://service-inconnu.invalid/x').catch(()=>{});await new Promise((r)=>setTimeout(r,300));console.log(JSON.stringify([a,b,c]));`;
      const out = await new Promise<string>((ok, ko) => execFile(process.execPath, ['--input-type=module', '-e', code], { timeout: 20_000, env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(join(SIM, 'preload.mjs')).href}`, PORT: String(port), HUB_SIM_URL: base, HUB_SIM_HOSTS: JSON.stringify({ 'verification.didit.me': `${base}/didit` }) } }, (e, so, se) => (e ? ko(new Error(se || e.message)) : ok(so))));
      const [a, b, c] = JSON.parse(out); assert.match(a.url, /\/didit\/verify\/[a-f0-9]{32}$/); assert.ok(b.session_id !== a.session_id); assert.equal(c.status, 'Not Started'); assert.deepEqual((await box()).out, ['service-inconnu.invalid']);
      const page = await (await fetch(a.url)).text(); assert.match(page, /Approuvée/);
      const done = await fetch(a.url, { method: 'POST', body: new URLSearchParams({ d: 'no' }), redirect: 'manual' }); assert.equal(done.status, 303); const to = new URL(done.headers.get('location')!); assert.deepEqual([to.host, to.searchParams.get('x'), to.searchParams.get('status')], ['app.test', '1', 'Declined']);
      assert.equal(hooks.length, 1); assert.equal(hooks[0]!.sig, createHmac('sha256', 'secret-sim').update(hooks[0]!.body).digest('hex')); assert.deepEqual([JSON.parse(hooks[0]!.body).status, JSON.parse(hooks[0]!.body).vendor_data], ['Declined', 'u1']);
      assert.equal((await fetch(`${base}/didit/verify/${'0'.repeat(32)}`)).status, 404);
    } finally { app.closeAllConnections(); app.close(); }
  });
});
