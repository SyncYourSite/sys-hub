// Simulateurs du mode debug (node/sim): un vrai processus, joint comme le fait l'application testée (SMTP, HTTP, S3, Didit),
// et le module chargé dans l'application pour détourner les adresses écrites en dur.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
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
    assert.deepEqual(m.links, ['https://exemple.test/ok?a=1&b=2', 'https://exemple.test/a?x=1']); assert.deepEqual(m.files, ['facture.pdf']); assert.equal(m.html, true, 'le HTML reste au simulateur'); assert.match((await (await fetch(`${boxUrl}/_mail/${m.id}`)).json()).html, /Clique/); assert.equal((await fetch(`${boxUrl}/_mail/${'0'.repeat(24)}`)).status, 404);
    const v = await fetch(m.url); assert.match(v.headers.get('content-security-policy')!, /default-src 'none'/); assert.match(await v.text(), /Clique/);
  });

  it('WhatsApp et S3 (envoi signé par morceaux, lecture, suppression)', async () => {
    const w = await fetch(`${base}/whatsapp/api/sessions/s1/messages/send-text`, { method: 'POST', body: JSON.stringify({ chatId: '33600000000@c.us', text: 'Bonjour' }) }); assert.equal(w.status, 200);
    const it = (await box()).items.find(x => x.kind === 'whatsapp'); assert.deepEqual([it.to, it.text], ['33600000000', 'Bonjour']);
    const body = '5;chunk-signature=aa\r\nhello\r\n1;chunk-signature=bb\r\n!\r\n0;chunk-signature=cc\r\n\r\n'; const u = `${base}/s3/photos/avant%20apr%C3%A8s.txt`;
    const put = await fetch(u, { method: 'PUT', body, headers: { 'content-type': 'text/html', 'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' } }); assert.equal(put.status, 200); assert.ok(put.headers.get('etag'));
    const g = await fetch(u); assert.equal(await g.text(), 'hello!'); assert.match(g.headers.get('content-security-policy')!, /sandbox/); assert.equal((await fetch(u, { method: 'HEAD' })).headers.get('content-length'), '6');
    assert.equal((await fetch(u, { method: 'DELETE' })).status, 204); const no = await fetch(u); assert.equal(no.status, 404); assert.match(await no.text(), /NoSuchKey/); assert.equal((await box()).items.find(x => x.kind === 'file').name, 'photos/avant après.txt');
    // ce que fait Laravel (Flysystem): lister un dossier, copier, lire les droits, supprimer un dossier
    const b = `${base}/s3/essai`; for (const k of ['photos/un.txt', 'photos/été & hiver/deux.txt']) await fetch(`${b}/${encodeURI(k)}`, { method: 'PUT', body: k }); const list = async (q: string) => (await fetch(`${b}?list-type=2&${q}`)).text();
    const l = await list('prefix=photos%2F&delimiter=%2F'); assert.match(l, /<Key>photos\/un\.txt<\/Key>/); assert.match(l, /<CommonPrefixes><Prefix>photos\/été &#38; hiver\/<\/Prefix>/); assert.match(l, /<KeyCount>2</); assert.match(await list('prefix=rien'), /<KeyCount>0</); assert.match(await list('prefix=photos%2F&encoding-type=url'), /%C3%A9t%C3%A9%20%26%20hiver/);
    assert.match(await (await fetch(`${b}/copie.txt`, { method: 'PUT', headers: { 'x-amz-copy-source': '/essai/photos/un.txt' } })).text(), /CopyObjectResult/); assert.equal(await (await fetch(`${b}/copie.txt`)).text(), 'photos/un.txt'); assert.equal((await fetch(`${b}/x`, { method: 'PUT', headers: { 'x-amz-copy-source': '/essai/absent' } })).status, 404); assert.match(await (await fetch(`${b}/copie.txt?acl`)).text(), /AccessControlPolicy/);
    assert.match(await (await fetch(`${b}?delete`, { method: 'POST', body: '<Delete><Object><Key>photos/un.txt</Key></Object><Object><Key>photos/été &amp; hiver/deux.txt</Key></Object></Delete>' })).text(), /<Deleted>/); assert.match(await list('prefix=photos'), /<KeyCount>0</); assert.equal((await fetch(b, { method: 'HEAD' })).status, 200);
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

  /** Une fausse application: garde les notifications reçues; api appelle un simulateur comme elle le ferait. */
  async function client() {
    const hooks: { path: string; body: string; sig: string }[] = []; const app = createServer((q, r) => { let b = ''; q.on('data', d => { b += d; }); q.on('end', () => { hooks.push({ path: q.url!, body: b, sig: String(q.headers['x-cal-signature-256'] ?? '') }); r.end('{}'); }); });
    await new Promise<void>(r => app.listen(0, '127.0.0.1', r)); const port = (app.address() as AddressInfo).port; const me = `http://127.0.0.1:${port}`;
    const api = async (path: string, body?: unknown, o: { method?: string; auth?: string } = {}) => { const r = await fetch(base + path, { method: o.method ?? (body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json', 'x-sim-port': String(port), ...(o.auth ? { authorization: `Bearer ${o.auth}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, j: await r.json().catch(() => null) as any }; };
    const form = (url: string, f: Record<string, string>) => fetch(url, { method: 'POST', body: new URLSearchParams(f), redirect: 'manual' });
    const act = async (b: unknown) => { const r = await fetch(`${boxUrl}/_act`, { method: 'POST', body: JSON.stringify(b) }); return { status: r.status, j: await r.json() as any }; };
    const state = async () => (await (await fetch(`${boxUrl}/_state`, { method: 'POST', body: '{}' })).json()) as any;
    return { hooks, me, api, form, act, state, close: () => { app.closeAllConnections(); app.close(); } };
  }

  it('services PHP: le vrai nom du service en HTTPS, avec le certificat de la session; la notification revient au service web', async () => {
    const d = mkdtempSync(join(tmpdir(), 'sim-tls-')); const [p, b, s, tls] = [await freePort(), await freePort(), await freePort(), await freePort()]; const got: string[] = [];
    const app = createServer((q, r) => { got.push(`${q.method} ${q.url}`); r.end(); }); await new Promise<void>(r => app.listen(0, '127.0.0.1', r)); let sim2: ChildProcess | null = null;
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=essai', '-addext', 'subjectAltName=DNS:api.mollie.com,DNS:autre.example', '-keyout', join(d, 'k'), '-out', join(d, 'c')], { stdio: 'ignore' }); const cert = readFileSync(join(d, 'c'), 'utf8');
      sim2 = spawn(process.execPath, [join(SIM, 'server.mjs')], { env: { ...process.env, SIM_PORT: String(p), SIM_BOX_PORT: String(b), SIM_SMTP_PORT: String(s), SIM_PUBLIC: `http://127.0.0.1:${p}`, SIM_TLS_PORT: String(tls), SIM_TLS_KEY: readFileSync(join(d, 'k'), 'utf8'), SIM_TLS_CERT: cert, SIM_HOSTS: '{"api.mollie.com":"http://hub-sim:8026/mollie"}', SIM_APPS: `localhost:${(app.address() as AddressInfo).port}` }, stdio: 'ignore' });
      await waitFor(async () => (await fetch(`http://127.0.0.1:${b}/_box`).catch(() => null))?.ok, 10_000, 'simulateurs');
      const call = (host: string, path: string, body?: object, ca: string | undefined = cert) => new Promise<{ status: number; body: any }>((ok, ko) => { const r = httpsRequest({ host: '127.0.0.1', port: tls, servername: host, headers: { host, authorization: 'Bearer test_simulateurdumodedebugsimulateur', 'content-type': 'application/json' }, path, method: body ? 'POST' : 'GET', ca }, res => { let x = ''; res.on('data', c => { x += c; }); res.on('end', () => ok({ status: res.statusCode!, body: JSON.parse(x) })); }); r.on('error', ko); r.end(body ? JSON.stringify(body) : undefined); });
      const pay = await call('api.mollie.com', '/v2/payments', { amount: { currency: 'EUR', value: '10.00' }, description: 'x', redirectUrl: 'http://a.test/', webhookUrl: 'https://ma-boutique.test/webhooks/mollie?a=1' }); assert.equal(pay.status, 201); assert.match(pay.body.id, /^tr_/);
      assert.equal((await call('autre.example', '/')).status, 404); await assert.rejects(call('api.mollie.com', '/v2/payments', undefined, ''), /self-signed|certificate/, 'refusé sans ce certificat');
      const act = await fetch(`http://127.0.0.1:${b}/_act`, { method: 'POST', body: JSON.stringify({ on: 'mollie', what: 'pay', id: pay.body.id, to: 'paid' }) }); assert.ok(act.ok); await waitFor(() => got.length, 5000, 'notification'); assert.deepEqual(got, ['POST /webhooks/mollie?a=1']);
    } finally { sim2?.kill('SIGKILL'); app.close(); rmSync(d, { recursive: true, force: true }); }
  });
  it('Mollie: chaque paiement attend une décision, l\'application est prévenue, remboursement au centime, total par clinique', async () => {
    const c = await client();
    try {
      const make = (value: string, clinicId: number) => c.api('/mollie/v2/payments', { amount: { currency: 'CHF', value }, description: 'Soin', redirectUrl: `${c.me}/retour`, webhookUrl: 'https://api.exemple.test/api/hook?a=1', metadata: { clinicId } });
      const a = (await make('120.50', 7)).j; assert.equal(a.status, 'open'); assert.match(a._links.checkout.href, /\/mollie\/checkout\/tr_sim/); assert.equal((await make('0', 7)).status, 422);
      assert.match(await (await fetch(a._links.checkout.href)).text(), /120\.50 CHF[\s\S]*Carte refusée/); const back = await c.form(a._links.checkout.href, { d: 'paid' }); assert.deepEqual([back.status, back.headers.get('location')], [303, `${c.me}/retour`]);
      assert.deepEqual(c.hooks.map(x => [x.path, x.body]), [['/api/hook?a=1', `id=${a.id}`]], 'à l\'adresse de l\'application, jamais au vrai domaine'); assert.equal((await c.api(`/mollie/v2/payments/${a.id}`)).j.status, 'paid');
      const b = (await make('80.00', 9)).j; assert.equal((await c.act({ on: 'mollie', what: 'pay', id: b.id, to: 'failed' })).j.hook, '200'); assert.equal((await c.api(`/mollie/v2/payments/${b.id}`)).j.details.failureReason, 'card_declined'); assert.equal((await c.act({ on: 'mollie', what: 'pay', id: b.id, to: 'paid' })).status, 409, 'une seule décision');
      assert.equal((await c.act({ on: 'mollie', what: 'refund', id: a.id, amount: 2050 })).status, 200); assert.equal((await c.api(`/mollie/v2/payments/${a.id}`)).j.amountRemaining.value, '100.00', 'montant en centimes'); assert.equal((await c.act({ on: 'mollie', what: 'refund', id: a.id, amount: 10001 })).status, 409);
      const by = Object.fromEntries((await c.state()).mollie.accounts.map((x: any) => [x.key, x])); assert.deepEqual([by[7].received, by[7].refunded, by[7].paid, by[9].received], [12050, 2050, 1, 0]);
    } finally { c.close(); }
  });

  it('Mollie Connect: IBAN faux refusé, compte en attente puis vérifié, argent routé puis versé', async () => {
    const c = await client();
    try {
      const l = (await c.api('/mollie/v2/client-links', { name: 'Clinique du Lac', owner: { email: 'lac@exemple.test', givenName: 'Léa', familyName: 'Dupont' } })).j._links.clientLink.href; const url = `${l}&redirect_uri=${encodeURIComponent(`${c.me}/mollie?x=1`)}&state=abc&scope=payments.read`;
      const f = { name: 'Clinique du Lac', holder: 'Léa Dupont', d: 'wait' }; assert.match(await (await c.form(url, { ...f, iban: 'CH93 0076 2011 6238 5295 8' })).text(), /Cet IBAN est faux/);
      const to = new URL((await c.form(url, { ...f, iban: 'CH93 0076 2011 6238 5295 7' })).headers.get('location')!); assert.deepEqual([to.pathname, to.searchParams.get('x'), to.searchParams.get('state')], ['/mollie', '1', 'abc']);
      const grant = () => fetch(`${base}/mollie/oauth2/tokens`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: to.searchParams.get('code')! }) }); const tok = (await (await grant()).json()) as any; assert.match(tok.access_token, /^access_sim_org_/); assert.equal((await grant()).status, 400, 'un code sert une fois');
      const mine = (p: string) => c.api(`/mollie/v2/${p}`, undefined, { auth: tok.access_token }); assert.equal((await mine('onboarding/me')).j.canReceivePayments, false); const id = (await mine('organizations/me')).j.id;
      assert.equal((await c.act({ on: 'mollie', what: 'org', id, to: 'ok' })).status, 200); assert.equal((await mine('onboarding/me')).j.canReceivePayments, true);
      const p = (await c.api('/mollie/v2/payments', { amount: { currency: 'CHF', value: '100.00' } })).j; await c.act({ on: 'mollie', what: 'pay', id: p.id, to: 'paid' }); const r = (value: string) => c.api(`/mollie/v2/payments/${p.id}/routes`, { amount: { currency: 'CHF', value }, destination: { type: 'organization', organizationId: id } });
      assert.equal((await r('90.00')).status, 201); assert.equal((await r('10.01')).status, 422, 'pas plus que le paiement'); assert.equal((await mine('balances/primary')).j.availableAmount.value, '90.00');
      assert.equal((await c.act({ on: 'mollie', what: 'payout', id })).status, 200); assert.equal((await c.act({ on: 'mollie', what: 'payout', id })).status, 409, 'plus rien à verser'); const o = (await c.state()).mollie.orgs.find((x: any) => x.id === id); assert.deepEqual([o.balance, o.paidOut, o.iban], [0, 9000, 'CH9300762011623852957']);
    } finally { c.close(); }
  });

  it('Cal.com: créneaux, réservation, créneau pris, e-mail refusé comme le vrai, annulation annoncée et signée', async () => {
    const c = await client();
    try {
      const to = new URL((await c.form(`${base}/calcom/auth/oauth2/authorize?redirect_uri=${encodeURIComponent(`${c.me}/cal`)}&state=s1`, { d: 'ok', name: 'Dr Test', email: 'dr@exemple.test' })).headers.get('location')!); assert.equal(to.searchParams.get('state'), 's1');
      const auth = (await c.api('/calcom/v2/auth/oauth2/token', { code: to.searchParams.get('code') })).j.access_token as string; const cal = (p: string, b?: unknown) => c.api(`/calcom/v2/${p}`, b, { auth });
      const type = (await cal('event-types')).j.data[0].id; await cal('webhooks', { subscriberUrl: 'https://api.exemple.test/api/cal/hook', triggers: ['BOOKING_CANCELLED'], active: true, secret: 'sss' });
      const slots = async () => Object.values((await cal(`slots?eventTypeId=${type}`)).j.data).flat().map((x: any) => x.start) as string[]; const start = (await slots())[0]!; assert.match(start, /T09:00:00\.000\+0[12]:00$|T\d\d:[03]0:00/);
      const book = (email: string) => cal('bookings', { start, eventTypeId: type, attendee: { name: 'Léa', email, timeZone: 'Europe/Zurich' } }); const ok = await book('lea@exemple.test'); assert.equal(ok.status, 201); assert.ok(!(await slots()).includes(start), 'le créneau n\'est plus proposé');
      const taken = await book('max@exemple.test'); assert.equal(taken.status, 400); assert.match(taken.j.error.message, /already has booking/);
      await c.act({ on: 'calcom', what: 'mode', to: 'email' }); assert.match((await book('lea@exemple.test')).j.error.message, /Attendee email is invalid/); await c.act({ on: 'calcom', what: 'mode', to: 'down' }); assert.ok((await cal('slots')).status >= 500); await c.act({ on: 'calcom', what: 'mode', to: 'ok' }); assert.equal((await c.act({ on: 'calcom', what: 'mode', to: 'x' })).status, 409);
      assert.equal((await c.act({ on: 'calcom', what: 'cancel', id: ok.j.data.uid })).j.hook, '200'); const h = c.hooks.at(-1)!; assert.equal(h.path, '/api/cal/hook'); assert.equal(h.sig, createHmac('sha256', 'sss').update(h.body).digest('hex')); assert.equal(JSON.parse(h.body).payload.uid, ok.j.data.uid);
      const st = (await c.state()).calcom; assert.deepEqual(st.bookings.map((x: any) => x.status), ['refused', 'refused', 'cancelled']); assert.deepEqual(st.agendas.map((x: any) => x.name), ['Dr Test']);
    } finally { c.close(); }
  });
});
