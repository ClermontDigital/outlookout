import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import type { ServerConfig } from '../../src/shared/types.ts';
import { MailError } from '../../src/engine/provider.ts';
import { sendMail, verify, withoutBcc } from '../../src/engine/sync/smtp.ts';
import { testCert } from '../support/dovecot/cert.ts';

const closers: (() => unknown)[] = [];
after(() => { for (const c of closers) c(); });
const refuse = (code: number, text: string) => Object.assign(new Error(text), { responseCode: code });
const RAW = Buffer.from('From: a@example.com\r\nTo: b@example.com\r\nBcc: secret@example.com,\r\n\tother@example.com\r\nSubject: Hi\r\n\r\nBcc: this line is part of the letter\r\n.dot\r\n');

async function server(o: SMTPServerOptions = {}) {
  const got: { from: string; to: string[]; raw: string }[] = [];
  const s = new SMTPServer({
    disabledCommands: ['STARTTLS'], authOptional: false, allowInsecureAuth: true, logger: false,
    onAuth: (a, _s, done) => a.password === 'right' || a.accessToken === 'token' ? done(null, { user: 'a' }) : done(refuse(535, '5.7.8 Bad credentials')),
    onData: (stream, session, done) => { const c: Buffer[] = []; stream.on('data', d => c.push(d)); stream.on('end', () => { got.push({ from: (session.envelope.mailFrom as { address: string }).address, to: session.envelope.rcptTo.map(r => r.address), raw: Buffer.concat(c).toString() }); done(); }); },
    ...o,
  });
  s.on('error', () => {});
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  closers.push(() => s.close(() => {}));
  const config: ServerConfig = { host: '127.0.0.1', port: (s.server.address() as AddressInfo).port, security: 'none', username: 'a@example.com' };
  return { got, config, stop: () => s.close(() => {}) };
}
const fails = async (p: Promise<unknown>, kind: string, text: RegExp) => { const e = await p.then(() => assert.fail('should have failed'), e => e as MailError & { uncertain?: boolean }); assert.ok(e instanceof MailError, String((e as Error).stack)); assert.equal(e.kind, kind, e.message); assert.match(e.message, text); return e; };
const to = (...a: string[]) => ({ from: 'a@example.com', to: a });

test('delivers to everyone on the envelope and hides Bcc from the message', async () => {
  const s = await server();
  await sendMail(s.config, { password: 'right' }, RAW, to('b@example.com', 'secret@example.com', 'other@example.com'));
  assert.deepEqual(s.got[0]!.to, ['b@example.com', 'secret@example.com', 'other@example.com']);
  assert.equal(s.got[0]!.raw, 'From: a@example.com\r\nTo: b@example.com\r\nSubject: Hi\r\n\r\nBcc: this line is part of the letter\r\n.dot\r\n');
});

test('Bcc is removed whatever the line endings, and other headers stay byte for byte', () => {
  assert.equal(withoutBcc(Buffer.from('BCC: x\n y\nSubject: é\n\nbody')).toString(), 'Subject: é\n\nbody');
  assert.equal(withoutBcc(Buffer.from('Subject: s\r\nBcc:\r\n\r\nbody\n\nBcc: z')).toString(), 'Subject: s\r\n\r\nbody\n\nBcc: z');
  const plain = Buffer.from('Subject: s\r\nX-Bcc: keep\r\n\r\n');
  assert.equal(withoutBcc(plain), plain);
});

test('signs in with a token', async () => {
  const s = await server({ authMethods: ['XOAUTH2'] });
  await sendMail(s.config, { accessToken: 'token' }, RAW, to('b@example.com'));
  assert.equal(s.got.length, 1);
  await fails(verify(s.config, { accessToken: 'stale' }), 'auth', /didn't accept/);
});

test('verify checks the password without sending', async () => {
  const s = await server();
  await verify(s.config, { password: 'right' });
  await fails(verify(s.config, { password: 'wrong' }), 'auth', /didn't accept the user name or password/);
  assert.equal(s.got.length, 0);
});

test('a permanent refusal quotes the reason, a temporary one asks to retry', async () => {
  const bad = await server({ onData: (st, _s, done) => { st.resume(); st.on('end', () => done(refuse(554, '5.7.1 Looks like spam'))); } });
  await fails(sendMail(bad.config, { password: 'right' }, RAW, to('b@example.com')), 'rejected', /5\.7\.1 Looks like spam/);
  const busy = await server({ onData: (st, _s, done) => { st.resume(); st.on('end', () => done(refuse(451, '4.3.0 Come back later'))); } });
  const e = await fails(sendMail(busy.config, { password: 'right' }, RAW, to('b@example.com')), 'retry', /Come back later/);
  assert.ok(!e.uncertain);
});

test('one refused address stops the whole message and is named', async () => {
  const s = await server({ onRcptTo: (a, _s, done) => a.address === 'gone@example.com' ? done(refuse(550, '5.1.1 No such person')) : done() });
  await fails(sendMail(s.config, { password: 'right' }, RAW, to('b@example.com', 'gone@example.com')), 'rejected', /Nothing was sent.*gone@example\.com.*No such person/);
  await fails(sendMail(s.config, { password: 'right' }, RAW, to('gone@example.com')), 'rejected', /gone@example\.com/);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(s.got.length, 0);
});

test('a greylisted address is tried again later', async () => {
  const s = await server({ onRcptTo: (_a, _s, done) => done(refuse(450, '4.2.0 Greylisted')) });
  await fails(sendMail(s.config, { password: 'right' }, RAW, to('b@example.com')), 'retry', /Greylisted/);
});

test('a message over the size limit is refused before sending', async () => {
  const s = await server({ size: 1000 });
  await fails(sendMail(s.config, { password: 'right' }, Buffer.concat([RAW, Buffer.alloc(5000, 65)]), to('b@example.com')), 'rejected', /larger than/);
});

/** Speaks just enough SMTP to vanish at a chosen moment. */
async function vanishing(when: 'after-data' | 'mid-data') {
  const s = net.createServer(c => {
    c.on('error', () => {}); c.write('220 hi\r\n');
    let data = false, size = 0;
    c.on('data', d => {
      if (data) { size += d.length; if (when === 'mid-data' ? size > 20_000 : d.toString('latin1').endsWith('\r\n.\r\n')) c.destroy(); return; }
      for (const line of d.toString().split('\r\n').filter(Boolean)) {
        if (/^DATA/i.test(line)) { data = true; c.write('354 go\r\n'); } else c.write(/^EHLO/i.test(line) ? '250 hi\r\n' : '250 ok\r\n');
      }
    });
  });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  closers.push(() => s.close());
  return { host: '127.0.0.1', port: (s.address() as AddressInfo).port, security: 'none', username: 'a' } as ServerConfig;
}
test('a connection lost after the whole message went out is reported as uncertain', async () => {
  const e = await fails(sendMail(await vanishing('after-data'), {}, RAW, to('b@example.com')), 'rejected', /may or may not have gone/);
  assert.equal(e.uncertain, true);
});
test('a connection lost partway through the message is safe to repeat', async () => {
  const e = await fails(sendMail(await vanishing('mid-data'), {}, Buffer.concat([RAW, Buffer.alloc(20 * 2 ** 20, 'text ')]), to('b@example.com')), 'offline', /lost/);
  assert.ok(!e.uncertain);
});

test('an unreachable server is offline, not refused', async () => {
  const s = await server(); s.stop(); await new Promise(r => setTimeout(r, 50));
  await fails(sendMail(s.config, { password: 'right' }, RAW, to('b@example.com')), 'offline', /isn't accepting connections/);
});

test('STARTTLS is never silently skipped', async () => {
  const s = await server();
  await fails(verify({ ...s.config, security: 'starttls' }, { password: 'right' }), 'offline', /secure connection/i);
});

test('certificates are always checked', async t => {
  const own = testCert(), other = testCert('DNS:elsewhere.example');
  if (!own || !other) return t.skip('openssl is not installed');
  const s = await server({ secure: true, ...own }), tls: ServerConfig = { ...s.config, host: 'localhost', security: 'tls' };
  await fails(verify(tls, { password: 'right' }), 'offline', /certificate of localhost can't be trusted/);
  await fails(verify(tls, { password: 'right' }, { tlsOptions: { rejectUnauthorized: false } }), 'offline', /certificate/);
  await verify(tls, { password: 'right' }, { tlsOptions: { ca: own.cert } });
  const w = await server({ secure: true, ...other });
  await fails(verify({ ...w.config, host: 'localhost', security: 'tls' }, { password: 'right' }, { tlsOptions: { ca: other.cert } }), 'offline', /belongs to a different server/);
  const st = await server({ disabledCommands: [], ...own });
  await verify({ ...st.config, host: 'localhost', security: 'starttls' }, { password: 'right' }, { tlsOptions: { ca: own.cert } });
});
