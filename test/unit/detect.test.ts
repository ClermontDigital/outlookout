import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { test } from 'node:test';
import { detect, probe, readAutoconfig, type Lookup } from '../../src/engine/sync/detect.ts';
import { testCert } from '../support/dovecot/cert.ts';

const none = (code = 'ENODATA') => Promise.reject(Object.assign(new Error(code), { code }));
const never = <T>() => new Promise<T>(() => {});
interface World { mx?: Record<string, string[]>; srv?: Record<string, [string, number]>; cname?: Record<string, string>; files?: Record<string, string>; open?: string[]; fail?: string }
function world(w: World, over: Partial<Lookup> = {}) {
  const asked: string[] = [], tried: string[] = [];
  const lookup: Lookup = {
    mx: d => { asked.push(d); return w.mx?.[d] ? Promise.resolve(w.mx[d]!) : none(w.fail); },
    srv: n => { asked.push(n); const s = w.srv?.[n]; return s ? Promise.resolve([{ name: s[0], port: s[1] }]) : none(w.fail); },
    cname: n => { asked.push(n); return w.cname?.[n] ? Promise.resolve([w.cname[n]!]) : none(w.fail); },
    get: async url => { asked.push(url); return w.files?.[url] ?? null; },
    probe: async (kind, host, port) => { tried.push(`${kind} ${host}:${port}`); return Boolean(w.open?.includes(`${host}:${port}`)); }, ...over };
  return { asked, tried, find: (email: string, ms = 1000) => detect(email, { lookup, ms }) };
}
const xml = (imap: string, smtp: string, user = '%EMAILADDRESS%', more = '') => `<?xml version="1.0"?><clientConfig version="1.1"><emailProvider id="x"><displayName>Example Hosting Ltd</displayName><displayShortName>Example Hosting</displayShortName>
  <incomingServer type="pop3"><hostname>pop.example.net</hostname><port>995</port><socketType>SSL</socketType></incomingServer>${more}
  <incomingServer type="imap"><hostname>${imap}</hostname><port>993</port><socketType>SSL</socketType><username>${user}</username><authentication>password-cleartext</authentication></incomingServer>
  <outgoingServer type="smtp"><hostname>${smtp}</hostname><port>587</port><socketType>STARTTLS</socketType><username>${user}</username></outgoingServer></emailProvider></clientConfig>`;

test('well-known addresses are recognised without asking anyone', async () => {
  const w = world({});
  for (const [email, kind, provider, imap, user] of [
    ['a@gmail.com', 'google', 'Gmail', 'imap.gmail.com', 'a@gmail.com'], ['a@Outlook.com', 'microsoft', 'Outlook.com'], ['a@hotmail.com', 'microsoft', 'Outlook.com'], ['a@acme.onmicrosoft.com', 'microsoft', 'Outlook.com'],
    ['jo.k@icloud.com', 'imap', 'iCloud', 'imap.mail.me.com', 'jo.k'], ['a@yahoo.com.au', 'imap', 'Yahoo', 'imap.mail.yahoo.com', 'a@yahoo.com.au'], ['a@bigpond.com', 'imap', 'Telstra', 'imap.telstra.com', 'a@bigpond.com'],
    ['a@iinet.net.au', 'imap', 'iiNet', 'imap.themessagingco.com.au', 'a@iinet.net.au'], ['a@optusnet.com.au', 'imap', 'Optus', 'mail.optusnet.com.au', 'a@optusnet.com.au']] as const) {
    const d = await w.find(email); assert.deepEqual([d.kind, d.provider, d.config.imap?.host, d.config.imap?.username], [kind, provider, imap, user], email);
    assert.ok(!d.config.imap || d.config.imap.security === 'tls'); assert.ok(!d.config.smtp || d.config.smtp.security !== 'none');
  }
  assert.deepEqual(w.asked, []);
  assert.match((await w.find('a@gmail.com')).note!, /app password/); assert.match((await w.find('a@icloud.com')).note!, /app-specific password/); assert.match((await w.find('a@yahoo.com')).note!, /app password/);
  assert.equal((await w.find('a@icloud.com')).config.smtp!.username, 'a@icloud.com');
});

test('a business domain at Microsoft or Google is recognised by where its mail goes', async () => {
  assert.equal((await world({ mx: { 'acme.com': ['acme-com.mail.protection.outlook.com'] } }).find('a@acme.com')).kind, 'microsoft');
  assert.equal((await world({ mx: { 'acme.com': ['acme-com.a-v1.mx.microsoft'] } }).find('a@acme.com')).kind, 'microsoft');
  assert.equal((await world({ mx: { 'hotmail.com.au': ['apc.olc.protection.outlook.com'] } }).find('a@hotmail.com.au')).kind, 'microsoft');
  const g = await world({ mx: { 'acme.com': ['aspmx.l.google.com', 'alt1.aspmx.l.google.com'] } }).find('a@acme.com'); assert.deepEqual([g.kind, g.config.imap!.username], ['google', 'a@acme.com']);
  assert.equal((await world({ mx: { 'acme.com': ['au-smtp-inbound-1.mimecast-offshore.com'] }, cname: { 'autodiscover.acme.com': 'autodiscover.outlook.com' } }).find('a@acme.com')).kind, 'microsoft', 'behind a mail filter');
  assert.notEqual((await world({ mx: { 'acme.com': ['mx.notgoogle.com', 'protection.outlook.com.evil.example'] } }).find('a@acme.com')).kind, 'google');
});

test('settings published by the domain win, then Mozilla\'s, and only the domain is ever sent', async () => {
  const files = { 'https://autoconfig.acme.com/mail/config-v1.1.xml': xml('imap.acme.com', 'smtp.acme.com'), 'https://autoconfig.thunderbird.net/v1.1/acme.com': xml('old.example.net', 'old.example.net') };
  const w = world({ files }), d = await w.find('secret.person@acme.com');
  assert.deepEqual(d, { kind: 'imap', provider: 'Example Hosting', note: undefined, config: { auth: 'password', imap: { host: 'imap.acme.com', port: 993, security: 'tls', username: 'secret.person@acme.com' }, smtp: { host: 'smtp.acme.com', port: 587, security: 'starttls', username: 'secret.person@acme.com' } } });
  assert.ok(w.asked.length > 3); assert.ok(!w.asked.some(a => a.includes('secret') || a.includes('%40') || a.includes('@')), w.asked.join()); assert.ok(w.asked.every(a => !a.startsWith('http:')));
  assert.equal((await world({ files: { 'https://autoconfig.thunderbird.net/v1.1/acme.com': files['https://autoconfig.thunderbird.net/v1.1/acme.com'] } }).find('a@acme.com')).config.imap!.host, 'old.example.net');
});

test('DNS records name the servers, and the person is told when those are somewhere else', async () => {
  const d = await world({ srv: { '_imaps._tcp.acme.com': ['mail.host.net', 993], '_submission._tcp.acme.com': ['mail.host.net', 587] } }).find('a@acme.com');
  assert.deepEqual([d.kind, d.config.imap, d.config.smtp], ['imap', { host: 'mail.host.net', port: 993, security: 'tls', username: 'a@acme.com' }, { host: 'mail.host.net', port: 587, security: 'starttls', username: 'a@acme.com' }]);
  assert.match(d.note!, /kept at mail\.host\.net\. Check/);
  assert.equal((await world({ srv: { '_imaps._tcp.acme.com': ['mail.acme.com', 993] } }).find('a@acme.com')).note, undefined);
});

test('forged DNS can\'t slip in a stranger\'s server for sending while the one for receiving looks right', async () => {
  const imaps = '_imaps._tcp.acme.com', submissions = '_submissions._tcp.acme.com', file = xml('imap.acme.com', 'x').replace(/<outgoingServer[\s\S]*<\/outgoingServer>/, ''), own = { 'https://autoconfig.acme.com/mail/config-v1.1.xml': file };
  const srv = await world({ srv: { [imaps]: ['imap.acme.com', 993], [submissions]: ['smtp.evil.example', 465] } }).find('a@acme.com');
  assert.equal(srv.config.imap!.host, 'imap.acme.com'); assert.match(srv.note!, /^Mail for acme\.com appears to be sent through smtp\.evil\.example\. Check that this is your email provider before entering your password\.$/);
  const mx = await world({ mx: { 'acme.com': ['mx.evil.example'] }, open: ['imap.acme.com:993', 'mx.evil.example:465'] }).find('a@acme.com');
  assert.deepEqual([mx.config.imap!.host, mx.config.smtp!.host], ['imap.acme.com', 'mx.evil.example']); assert.match(mx.note!, /sent through mx\.evil\.example\. Check/);
  const both = await world({ srv: { [imaps]: ['imap.evil.example', 993], [submissions]: ['smtp.evil.example', 465] } }).find('a@acme.com'); assert.match(both.note!, /kept at imap\.evil\.example and sent through smtp\.evil\.example\. Check/);
  // A settings file that names only the incoming server is completed by looking, never from DNS that points elsewhere.
  const half = world({ files: own, srv: { [submissions]: ['smtp.evil.example', 465] }, mx: { 'acme.com': ['mx.evil.example'] }, open: ['smtp.evil.example:465', 'mx.evil.example:465', 'smtp.acme.com:587'] }), h = await half.find('a@acme.com');
  assert.deepEqual([h.config.imap!.host, h.config.smtp!.host, h.note], ['imap.acme.com', 'smtp.acme.com', undefined]); assert.ok(!half.tried.some(x => x.includes('evil')), half.tried.join());
  assert.equal((await world({ files: own, srv: { [submissions]: ['smtp.evil.example', 465] } }).find('a@acme.com')).config.smtp, undefined);
  assert.equal((await world({ files: own, srv: { [submissions]: ['out7.acme.com', 465] } }).find('a@acme.com')).config.smtp!.host, 'out7.acme.com', 'a name of its own is fine');
  // The domain's own file may point anywhere: it came over a checked connection.
  const away = { 'https://autoconfig.acme.com/mail/config-v1.1.xml': file.replace('imap.acme.com', 'imap.host.net') }; assert.equal((await world({ files: { 'https://autoconfig.acme.com/mail/config-v1.1.xml': xml('imap.host.net', 'smtp.host.net') } }).find('a@acme.com')).note, undefined);
  const guessed = await world({ files: away, open: ['smtp.host.net:465'] }).find('a@acme.com'); assert.equal(guessed.config.smtp!.host, 'smtp.host.net'); assert.match(guessed.note!, /appears to be sent through smtp\.host\.net\./);
  const fast = await world({ mx: { 'acme.com': ['in1-smtp.messagingengine.com'] } }).find('a@acme.com'); assert.match(fast.note!, /kept at imap\.fastmail\.com and sent through smtp\.fastmail\.com\. Check.*app password/);
});

test('a hosting company\'s own settings are used for the domains it hosts', async () => {
  const d = await world({ mx: { 'acme.com.au': ['mx1.mail.bighost.com.au'] }, files: { 'https://autoconfig.thunderbird.net/v1.1/bighost.com.au': xml('imap.bighost.com.au', 'smtp.bighost.com.au') } }).find('a@acme.com.au');
  assert.equal(d.config.imap!.host, 'imap.bighost.com.au'); assert.match(d.note!, /imap\.bighost\.com\.au/);
});

test('with nothing published, the usual names are tried, encrypted ones first', async () => {
  const w = world({ mx: { 'acme.com': ['mail.acme.com'] }, open: ['mail.acme.com:993', 'imap.acme.com:143', 'smtp.acme.com:587'] }), d = await w.find('a@acme.com');
  assert.deepEqual([d.config.imap, d.config.smtp], [{ host: 'mail.acme.com', port: 993, security: 'tls', username: 'a@acme.com' }, { host: 'smtp.acme.com', port: 587, security: 'starttls', username: 'a@acme.com' }]);
});

test('no luck is explained in plain words', async () => {
  assert.match((await world({}).find('a@acme.com')).note!, /No settings were found for acme\.com/); assert.match((await world({ fail: 'ENOTFOUND' }).find('a@acmee.com')).note!, /no such address on the internet as acmee\.com/);
  const off = world({ fail: 'ECONNREFUSED' }), d = await off.find('a@acme.com'); assert.equal(d.kind, 'unknown'); assert.match(d.note!, /Check the internet connection/); assert.deepEqual(off.tried, []);
  for (const bad of ['', 'nobody', 'a@', '@b.com', 'a@localhost', 'a@b c.com', 'a@1.2.3.4']) assert.equal((await world({}).find(bad)).kind, 'unknown', bad);
  const p = await world({ mx: { 'acme.com': ['mail.protonmail.ch'] } }).find('a@acme.com'); assert.deepEqual([p.kind, p.provider], ['unknown', 'Proton Mail']); assert.match(p.note!, /Bridge/);
});

test('servers that never answer don\'t hold it up', async () => {
  const w = world({}, { mx: never, srv: never, cname: never, get: never, probe: (_k, _h, _p, _s, signal) => new Promise(r => signal.addEventListener('abort', () => r(false))) }), began = Date.now();
  assert.equal((await w.find('a@acme.com', 400)).kind, 'unknown'); assert.ok(Date.now() - began < 700, `${Date.now() - began} ms`);
  const slow = world({ srv: { '_imaps._tcp.acme.com': ['imap.acme.com', 993] } }, { get: never }); assert.equal((await slow.find('a@acme.com', 400)).config.imap!.host, 'imap.acme.com');
});

test('settings files: odd, hostile and unencrypted ones', () => {
  assert.equal(readAutoconfig('<!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]>' + xml('imap.a.com', 'smtp.a.com'), 'me@a.com'), null);
  assert.equal(readAutoconfig('<html>Not found</html>', 'me@a.com'), null); assert.equal(readAutoconfig(xml('imap.a.com', 'smtp.a.com') + ' '.repeat(300_000), 'me@a.com'), null);
  assert.equal(readAutoconfig(xml('imap.a.com/../x', 'bad host'), 'me@a.com'), null);
  const f = readAutoconfig(xml('imap.%EMAILDOMAIN%', 'smtp.a.com', '%EMAILLOCALPART%', '<incomingServer type="imap"><hostname>plain.a.com</hostname><port>143</port><socketType>plain</socketType></incomingServer><!-- <incomingServer type="imap"><hostname>old.a.com</hostname><port>993</port><socketType>SSL</socketType></incomingServer> -->'), 'me@a.com')!;
  assert.deepEqual([f.imap!.host, f.imap!.username, f.provider], ['imap.a.com', 'me', 'Example Hosting']);
  assert.equal(readAutoconfig(xml('imap.a.com', 'smtp.a.com').replace('>Example Hosting<', '>%EMAILADDRESS%<'), 'me@a.com')!.provider, 'Example Hosting Ltd');
});

const cert = testCert();
test('knocking on a door: only a real mail server with a trusted certificate counts', { skip: cert ? false : 'openssl isn\'t installed' }, async t => {
  const at = async (s: net.Server) => { s.listen(0, '127.0.0.1'); await once(s, 'listening'); t.after(() => s.close()); return (s.address() as net.AddressInfo).port; }, soon = () => AbortSignal.timeout(1500), heard: string[] = [];
  const secure = await at(tls.createServer(cert!, c => { c.on('error', () => {}); c.write('* OK ready\r\n'); }));
  const plain = (caps: string) => net.createServer(c => { c.on('error', () => {}); c.write('* OK ready\r\n'); c.on('data', d => { heard.push(String(d)); c.write(`* CAPABILITY IMAP4rev1 ${caps}\r\na OK done\r\n`); }); });
  const upgrade = await at(plain('STARTTLS')), never = await at(plain('')), web = await at(net.createServer(c => { c.on('error', () => {}); c.write('HTTP/1.1 400 Bad Request\r\n\r\n'); })), silent = await at(net.createServer(c => { c.on('error', () => {}); }));
  assert.equal(await probe('imap', 'localhost', secure, 'tls', soon(), { ca: cert!.cert }), true); assert.equal(await probe('imap', 'localhost', secure, 'tls', soon()), false, 'not trusted');
  assert.equal(await probe('imap', 'localhost', upgrade, 'starttls', soon()), true); assert.equal(await probe('imap', 'localhost', never, 'starttls', soon()), false); assert.equal(await probe('imap', 'localhost', web, 'starttls', soon()), false);
  assert.equal(await probe('imap', 'localhost', silent, 'starttls', AbortSignal.timeout(200)), false); assert.deepEqual(heard, ['a CAPABILITY\r\n', 'a CAPABILITY\r\n']);
});
