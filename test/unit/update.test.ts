import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
// @ts-expect-error Plain JavaScript, because the job that makes a release runs it without installing anything.
import { list as describeFiles } from '../../scripts/update-file.mjs';
import { compare, OFFER, Updates, type Hop, type Installer } from '../../src/main/update.ts';
import { KEYS, readRelease } from '../../src/main/update-trust.ts';
import type { UpdateStatus } from '../../src/shared/types.ts';
import { sha256, sigstore, type Maker } from '../support/sigstore.ts';

const own = await sigstore(), stranger = await sigstore(), NAME = 'Outlookout-Mac-arm64.dmg', BASE = 'https://github.com/ClermontDigital/outlookout/releases/', DAY = 86_400_000;
const real = JSON.parse(readFileSync(new URL('../support/proof-0.1.0.json', import.meta.url), 'utf8')) as { dsseEnvelope: { payload: string } };
const listOf = (version: string, data: Uint8Array, name = NAME) => JSON.stringify({ version, files: { [name]: { size: data.length, sha256: sha256(data) } } });

/** A made-up GitHub, and a copy of Outlookout that asks it. */
function setup(t: TestContext, o: { version?: string; installer?: Partial<Installer>; free?: number; off?: string; keys?: unknown; newer?: Buffer } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-updates-')), asked: { url: string; range?: string }[] = [], seen: UpdateStatus[] = [], done: string[] = [];
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const site = { pages: new Map<string, (headers: Record<string, string>) => Awaited<ReturnType<Hop>>>(), now: Date.now(), random: 0, online: true, dir, asked, seen, done };
  const body = async function* (data: Uint8Array, piece = 1000) { for (let i = 0; i < data.length; i += piece) yield data.subarray(i, i + piece); };
  const hop: Hop = async (url, headers) => { asked.push({ url, range: headers.range }); const page = site.pages.get(url); if (!page) throw new Error('no such address'); return page(headers); };
  const make = (version = o.version ?? '0.2.0') => new Updates({ version, platform: 'darwin', arch: 'arm64', dir, hop, off: o.off ?? null, changed: s => seen.push(s), online: () => site.online, now: () => site.now, random: () => site.random, free: async () => o.free ?? 1e12,
    source: async () => ({ base: BASE, also: null, keys: o.keys ?? own.keys, newerKeys: o.newer ? { url: KEYS_AT, first: o.newer } : null }),
    installer: { byHand: async () => null, note: async () => null, prepare: async () => { done.push('prepare'); }, finish: async (_f, again) => { done.push(again ? 'finish again' : 'finish'); }, undo: async () => { done.push('undo'); }, outcome: async () => null, tidy: async () => { done.push('tidy'); }, ...o.installer } });
  /** What the newest release says and holds. */
  const release = async (version: string, data: Uint8Array, by?: Maker, given = data) => {
    const text = await own.offer(listOf(version, data), by), file = `https://release-assets.githubusercontent.com/${version}`;
    site.pages.set(`${BASE}latest/download/${OFFER}`, () => ({ status: 302, location: `${BASE}download/v${version}/${OFFER}`, body: body(new Uint8Array()) }));
    site.pages.set(`${BASE}download/v${version}/${OFFER}`, () => ({ status: 200, body: body(Buffer.from(text)) }));
    site.pages.set(`${BASE}download/v${version}/${NAME}`, () => ({ status: 302, location: file, body: body(new Uint8Array()) }));
    site.pages.set(file, h => { const from = Number(/^bytes=(\d+)-$/.exec(h.range ?? '')?.[1] ?? 0); return { status: from ? 206 : 200, range: from ? `bytes ${from}-${given.length - 1}/${given.length}` : null, body: body(given.subarray(from)) }; });
    return file;
  };
  return { ...site, site, body, make, release, downloads: () => asked.filter(a => a.url.includes('githubusercontent')).length };
}
const settled = async (u: Updates) => { for (let i = 0; i < 1000 && ['checking', 'downloading'].includes(u.status.state); i++) await new Promise(r => setTimeout(r, 10)); return u.status; };
const look = async (u: Updates, asked = false) => { await u.check(asked); return settled(u); };
const data = randomBytes(50_000);

test('versions are compared as numbers', () => {
  for (const [a, b] of [['0.2.10', '0.2.9'], ['1.0.0', '0.99.99'], ['0.3.0', '0.2.12']] as const) { assert.ok(compare(a, b) > 0); assert.ok(compare(b, a) < 0); }
  assert.equal(compare('0.2.0', '0.2.0'), 0);
});

test('a newer version is downloaded, checked and ready', async t => {
  const x = setup(t), u = x.make(); await x.release('0.2.1', data); await u.start(true);
  assert.equal((await look(u)).state, 'ready'); assert.equal(u.status.version, '0.2.1'); assert.equal(u.status.checked, x.site.now);
  assert.deepEqual(readFileSync(path.join(x.dir, NAME)), data); assert.ok(x.seen.some(s => s.state === 'downloading' && s.progress! > 0.5), 'it says how far it is');
  assert.deepEqual(readdirSync(x.dir).filter(f => f.endsWith('.part')), []);
  assert.equal((await look(u)).state, 'ready'); assert.equal(x.downloads(), 1, 'not fetched again the next day');
});

test('the same version or an older one is no news', async t => {
  for (const v of ['0.2.0', '0.1.9']) { const x = setup(t), u = x.make(); await x.release(v, data); await u.start(true); assert.equal((await look(u)).state, 'current'); assert.equal(x.downloads(), 0); }
});

test('an older version is never offered once a newer one has been seen, and a withdrawn one is not installed', async t => {
  const x = setup(t), u = x.make(); await x.release('0.4.0', data); await u.start(true); assert.equal((await look(u)).version, '0.4.0');
  await x.release('0.3.0', data); assert.equal((await look(u)).state, 'failed'); assert.equal(u.due, false); assert.deepEqual(readdirSync(x.dir), ['state.json']);
  const later = x.make(); await later.start(true); assert.equal((await look(later)).state, 'failed', 'also after a restart');
  await x.release('0.2.0', data); assert.equal((await look(later)).state, 'current');
  await x.release('0.4.1', data); assert.equal((await look(later)).state, 'ready');
});

test('a list nobody can vouch for is ignored', async t => {
  const who: Record<string, Maker> = {
    'another repository': { repository: 'someone/outlookout', repositoryId: '99' }, 'the same name given to somebody else': { repositoryId: '99' }, 'our workflow, called by another repository': { repositoryId: '99', identity: 'https://github.com/ClermontDigital/outlookout/.github/workflows/build.yml@refs/heads/main' },
    'another workflow': { workflow: '.github/workflows/other.yml' }, 'another branch': { ref: 'refs/heads/try' }, 'a pull request': { ref: 'refs/pull/7/merge' }, 'a tag': { ref: 'refs/tags/v0.2.1' },
    'a name that only looks alike': { identity: 'https://github.com/ClermontDigital/outlookout/xgithub/workflows/build.yml@refs/heads/main' }, 'a longer name': { identity: 'https://github.com/ClermontDigital/outlookout/.github/workflows/build.yml@refs/heads/main2' },
    'somebody who isn’t GitHub': { issuer: 'https://accounts.google.com' }, 'another kind of statement': { predicateType: 'https://example.com/other' }, 'a file with another name': { name: 'Outlookout-Mac-arm64.dmg' },
    'our workflow, run for another branch': { branch: 'refs/heads/try' }, 'nothing about it in the public log': { without: 'log' }, 'nothing about its certificate in the public log': { without: 'certificate log' }, 'nobody who says when it was made': { without: 'time' },
  };
  for (const [name, by] of Object.entries(who)) { const x = setup(t), u = x.make(); await x.release('0.2.1', data, by); await u.start(true); const s = await look(u); assert.equal(s.state, 'failed', name); assert.match(s.message!, /no proof/); assert.equal(x.downloads(), 0, name); }
});

test('an answer far longer than a list of files isn’t read to its end', async t => {
  for (const [spaces, state] of [[2 ** 19, 'ready'], [2 ** 20, 'failed']] as const) { const x = setup(t), u = x.make(), at = `${BASE}download/v0.2.1/${OFFER}`; await x.release('0.2.1', data); const page = x.pages.get(at)!; x.pages.set(at, h => ({ ...page(h), body: (async function* () { yield* page(h).body; yield Buffer.alloc(spaces, ' '); })() })); await u.start(true); assert.equal((await look(u)).state, state); }
});

test('a proof doesn’t fit a changed list, other keys, or a changed statement', async () => {
  const list = listOf('0.2.1', data), good = JSON.parse(await own.offer(list)) as { list: string; proof: typeof real }, no = (o: unknown, keys: unknown = own.keys) => assert.throws(() => readRelease(JSON.stringify(o), keys));
  assert.equal(readRelease(JSON.stringify(good), own.keys).version, '0.2.1');
  no({ ...good, list: list.replace('0.2.1', '0.2.2') }); no({ ...good, list: list + ' ' }); no({ ...good, list: { version: '0.2.1' } }); no({ list }); no(good, stranger.keys); no(good, KEYS); no({ list, proof: await stranger.vouch(list) });
  // Each of these is asked for by itself, and not only refused because something else about it happens to be odd.
  for (const [without, why] of [['log', /expected 1 tlog/], ['certificate log', /expected 1 SCTs/], ['time', /expected 1 timestamps/]] as const) { const text = await own.offer(list, { without }); assert.throws(() => readRelease(text, own.keys), why); }
  const statement = Buffer.from(good.proof.dsseEnvelope.payload, 'base64').toString(), other = statement.replace(sha256(list), sha256('x')); assert.notEqual(statement, other);
  no({ list: 'x', proof: { ...good.proof, dsseEnvelope: { ...good.proof.dsseEnvelope, payload: Buffer.from(other).toString('base64') } } });
  for (const bad of ['{"version":"0.2.1-beta","files":{}}', '{"version":"../../x","files":{}}', '{"version":"0.2.1"}', `{"version":"0.2.1","files":{"a":{"size":-1,"sha256":"${'0'.repeat(64)}"}}}`, '{"version":"0.2.1","files":{"a":{"size":1,"sha256":"x"}}}']) no({ list: bad, proof: await own.vouch(bad) });
});

test('the proof of the real 0.1.0 is recognised, and vouches for nothing but its own files', () => {
  // It gets through every check of who made it, up to the one whether it is about this list.
  assert.throws(() => readRelease(JSON.stringify({ list: '{}', proof: real }), KEYS), /not the one that was vouched for/);
  const payload = Buffer.from(Buffer.from(real.dsseEnvelope.payload, 'base64').toString().replace('v1.0', 'v1.1').replace('12ec096', '12ec097')).toString('base64');
  assert.throws(() => readRelease(JSON.stringify({ list: '{}', proof: { ...real, dsseEnvelope: { ...real.dsseEnvelope, payload } } }), KEYS), e => !/vouched/.test(String(e)));
});

test('a file that isn’t what the list says is thrown away, and not fetched for ever', async t => {
  const x = setup(t), u = x.make(), wrong = Buffer.from(data); wrong[40_000]! ^= 1; await x.release('0.2.1', data, undefined, wrong); await u.start(true);
  assert.equal((await look(u)).state, 'failed'); assert.match(u.status.message!, /damaged/); assert.deepEqual(readdirSync(x.dir), ['state.json']); assert.equal(u.due, false);
  assert.equal((await look(u)).state, 'failed'); assert.equal(x.downloads(), 2);
  assert.equal((await look(u)).state, 'manual', 'after that it is left to the person'); const again = x.make(); await again.start(true); assert.equal((await look(again)).state, 'manual'); assert.equal(x.downloads(), 2);
  await x.release('0.2.1', data); assert.equal((await look(again)).state, 'manual', 'same list, same answer'); assert.equal((await look(again, true)).state, 'ready', 'unless somebody asks for it');
  const huge = setup(t), h = huge.make(), at = await huge.release('0.2.1', data); let sent = 0; huge.pages.set(at, () => ({ status: 200, body: (async function* () { for (; sent < 5000; sent++) yield data.subarray(0, 1000); })() })); await h.start(true); assert.equal((await look(h)).state, 'failed'); assert.ok(sent <= 60, 'nor taken in for longer than it should be');
  const longer = setup(t), v = longer.make(); await longer.release('0.2.1', data, undefined, Buffer.concat([data, data])); await v.start(true); assert.equal((await look(v)).state, 'failed', 'more than was announced isn’t kept either');
});

test('a download that is cut off goes on where it stopped, also after a restart', async t => {
  const x = setup(t), u = x.make(), file = await x.release('0.2.1', data), whole = x.pages.get(file)!; await u.start(true);
  let cut = 0; const broken = (h: Record<string, string>) => { const r = whole(h); cut++; return { ...r, body: (async function* () { let n = 0; for await (const c of r.body) { yield c; if (++n === 10) throw new Error('the connection was lost'); } })() }; };
  x.pages.set(file, h => cut < 2 ? broken(h) : whole(h)); assert.equal((await look(u)).state, 'ready'); assert.deepEqual(x.asked.filter(a => a.url === file).map(a => a.range), [undefined, 'bytes=10000-', 'bytes=20000-']);

  const y = setup(t), one = y.make(), at = await y.release('0.2.1', data), all = y.pages.get(at)!; await one.start(true);
  y.pages.set(at, h => { const r = all(h); return { ...r, body: (async function* () { let n = 0; for await (const c of r.body) { if (++n === 5) one.halt(); yield c; } })() }; });
  await look(one); assert.equal(one.status.state, 'current'); assert.equal(one.due, false); assert.equal(readdirSync(y.dir).filter(f => f.endsWith('.part')).length, 1);
  y.pages.set(at, all); const two = y.make(); await two.start(true); two.tick(); await new Promise(r => setTimeout(r, 50)); assert.equal((await look(two)).state, 'ready'); assert.match(y.asked.at(-1)!.range!, /^bytes=\d+-$/);
  assert.deepEqual(readFileSync(path.join(y.dir, NAME)), data);

  // Pieces that don't belong together get one go from the start before anyone calls it damaged.
  const z = setup(t), three = z.make(); await z.release('0.2.1', data); await three.start(true); writeFileSync(path.join(z.dir, `${sha256(data).slice(0, 16)}.part`), randomBytes(7000)); assert.equal((await look(three)).state, 'ready'); assert.equal(z.downloads(), 2);
});

test('it only ever goes to GitHub', async t => {
  for (const to of ['https://example.com/x', 'http://github.com/x', 'https://github.com.example.com/x', 'https://github.com:8443/x', 'https://githubusercontent.com.example/x', 'file:///etc/passwd', 'https://user@github.com/x']) {
    const x = setup(t), u = x.make(); await x.release('0.2.1', data); x.pages.set(to, () => { throw new Error('never asked'); });
    x.pages.set(`${BASE}latest/download/${OFFER}`, () => ({ status: 302, location: to, body: x.body(new Uint8Array()) })); await u.start(true);
    assert.equal((await look(u)).state, 'failed', to); assert.match(u.status.message!, /other than GitHub/); assert.equal(x.asked.length, 1, to);
  }
  const x = setup(t), u = x.make(); await x.release('0.2.1', data); x.pages.set(`${BASE}latest/download/${OFFER}`, () => ({ status: 302, location: `${BASE}latest/download/${OFFER}`, body: x.body(new Uint8Array()) })); await u.start(true); assert.equal((await look(u)).state, 'failed', 'nor round in circles');
});

test('no room, no connection, no answer: it says so and tries again later', async t => {
  const full = setup(t, { free: 1.4 * 2 ** 30 }), a = full.make(); await full.release('0.2.1', data); await a.start(true); assert.equal((await look(a)).state, 'failed'); assert.match(a.status.message!, /enough free space/); assert.equal(full.downloads(), 0);
  const sudden = setup(t), b = sudden.make(), file = await sudden.release('0.2.1', data); sudden.pages.set(file, () => ({ status: 200, body: (async function* () { yield data.subarray(0, 10); throw Object.assign(new Error('full'), { code: 'ENOSPC' }); })() })); await b.start(true); assert.match((await look(b)).message!, /enough free space/); assert.equal(sudden.downloads(), 1);
  const alone = setup(t), c = alone.make(); await c.start(true); assert.match((await look(c)).message!, /couldn’t reach github.com/);
  const missing = setup(t), d = missing.make(); missing.pages.set(`${BASE}latest/download/${OFFER}`, () => ({ status: 404, body: missing.body(new Uint8Array()) })); await d.start(true); assert.equal((await look(d)).state, 'failed');
  await missing.release('0.2.1', data); missing.site.now += 59 * 60_000; d.tick(); assert.equal(d.status.state, 'failed'); missing.site.now += 2 * 60_000; d.tick(); assert.equal((await settled(d)).state, 'ready', 'an hour later');
});

test('it looks a few minutes after the start and then about once a day, not everyone at once', async t => {
  const x = setup(t), u = x.make(); await x.release('0.2.0', data); const pass = async (ms: number) => { x.site.now += ms; u.tick(); await settled(u); return x.asked.length; };
  await u.start(true); assert.equal(await pass(60_000), 0); assert.equal(await pass(60_000), 2); assert.equal(await pass(DAY - 1000), 2); assert.equal(await pass(2000), 4);
  x.site.random = 0.999; const v = x.make(); await v.start(true); x.site.now += DAY + 60_000; v.tick(); await settled(v); assert.equal(x.asked.length, 4, 'not on the dot'); x.site.now += 3 * 3_600_000; v.tick(); await settled(v); assert.equal(x.asked.length, 6);
});

test('switched off, nothing is asked, and closing installs nothing; asking for it still works', async t => {
  const x = setup(t), u = x.make(); await x.release('0.2.1', data); await u.start(false); x.site.now += 9 * DAY; u.tick(); assert.equal(u.status.state, 'off'); assert.equal(u.status.message, null); assert.equal(x.asked.length, 0);
  assert.equal((await look(u, true)).state, 'ready'); assert.equal(u.due, false); assert.equal(await u.install(() => []), true);
  const y = setup(t), v = y.make(); await y.release('0.2.1', data); await v.start(true); await look(v); assert.equal(v.due, true); v.setAuto(false); assert.equal(v.due, false); v.setAuto(true); assert.equal(v.due, true);
  const z = setup(t, { off: 'This copy runs from its source code.' }), w = z.make(); await z.release('0.2.1', data); await w.start(true); await w.check(true); assert.equal(w.status.state, 'off'); assert.match(w.status.message!, /source/); assert.equal(z.asked.length, 0); assert.equal(await w.install(() => null), false);
});

test('when the engine can’t say what was chosen, it goes by the last time, so a version with a broken engine finds the one that repairs it', async t => {
  const x = setup(t), later = async (u: Updates) => { x.site.now += 20 * 60_000; u.tick(); await new Promise(r => setTimeout(r, 50)); return settled(u); }; await x.release('0.2.1', data);
  const off = x.make(); await off.start(true); off.setAuto(false); const still = x.make(); await still.start(); assert.equal(still.status.state, 'off'); await later(still); assert.equal(x.asked.length, 0, 'somebody who switched it off isn’t overruled');
  await still.start(true); await later(still); assert.equal(still.status.state, 'ready', 'and when it does say, that counts');
  const y = setup(t), broken = y.make(); await y.release('0.2.1', data); await broken.start(); y.site.now += 20 * 60_000; broken.tick(); await new Promise(r => setTimeout(r, 50)); assert.equal((await settled(broken)).state, 'ready'); assert.equal(broken.due, true);
});

test('a copy that can’t replace itself says why, and doesn’t download for nothing', async t => {
  const x = setup(t, { installer: { byHand: async () => 'You aren’t allowed to change that folder.' } }), u = x.make(); await x.release('0.2.1', data); await u.start(true);
  assert.deepEqual([(await look(u)).state, u.status.version, u.status.message], ['manual', '0.2.1', 'You aren’t allowed to change that folder.']); assert.equal(x.downloads(), 0);
  const y = setup(t), v = y.make(); const text = await own.offer(listOf('0.2.1', data, 'Outlookout-Windows-x64.exe')); y.pages.set(`${BASE}latest/download/${OFFER}`, () => ({ status: 200, body: y.body(Buffer.from(text)) })); await v.start(true); assert.equal((await look(v)).state, 'manual', 'nothing for this kind of computer');
});

test('installing: checked again just before, and it starts again only when that was asked for', async t => {
  const x = setup(t), u = x.make(); await x.release('0.2.1', data); await u.start(true); await look(u);
  assert.equal(await u.install(() => null), true); assert.deepEqual(x.done, ['prepare', 'finish']);
  const next = x.make('0.2.1'); await next.start(true); assert.equal(next.status.state, 'current'); next.tick(); await new Promise(r => setTimeout(r, 50)); assert.deepEqual(readdirSync(x.dir), ['state.json'], 'it clears up'); assert.ok(x.done.includes('tidy'));

  const y = setup(t), v = y.make(); await y.release('0.2.1', data); await v.start(true); await look(v); assert.equal(await v.prepare(), true); assert.equal(v.status.state, 'installing'); await v.undo(); assert.equal(v.status.state, 'ready', 'they pressed Cancel at the question about unsent mail');
  assert.equal(await v.prepare(), true); assert.equal(await v.install(() => ['--data=x']), true); assert.deepEqual(y.done, ['prepare', 'undo', 'prepare', 'finish again']);

  const z = setup(t), w = z.make(); await z.release('0.2.1', data); await w.start(true); await look(w); const f = path.join(z.dir, NAME), changed = Buffer.from(data); changed[1]! ^= 1; writeFileSync(f, changed);
  assert.equal(await w.install(() => null), false); assert.deepEqual(z.done, ['undo']); assert.equal(w.status.state, 'failed'); assert.equal((await look(w)).state, 'ready', 'it is fetched again');
  assert.equal(await w.prepare(), true); writeFileSync(f, changed); assert.equal(await w.install(() => []), false, 'changed while the question was open'); assert.ok(!z.done.includes('finish again'));
});

test('a month without getting anywhere is said out loud, but not to somebody who was offline or away', async t => {
  const every = async (x: ReturnType<typeof setup>, u: Updates, days: number, each = 1) => { for (let d = 0; d < days; d += each) { x.site.now += each * DAY; await look(u); } return u.status; };
  const x = setup(t), u = x.make(); await u.start(true);
  assert.deepEqual([(await every(x, u, 30)).state, u.status.version], ['failed', null]); const s = await every(x, u, 1); assert.deepEqual([s.state, s.version], ['manual', null]); assert.match(s.message!, /more than a month.*download page/);
  const later = x.make(); await later.start(true); assert.equal(later.status.state, 'manual', 'also after a restart, straight away'); await x.release('0.2.0', data); assert.equal((await look(later)).state, 'current'); x.pages.clear(); assert.equal((await every(x, later, 29)).state, 'failed', 'and it starts from the beginning when it has worked once');

  const offline = setup(t), a = offline.make(); await a.start(true); offline.site.online = false; assert.equal((await every(offline, a, 90)).state, 'failed'); offline.site.online = true; assert.equal((await every(offline, a, 29)).state, 'failed');
  const away = setup(t), b = away.make(); await b.start(true); await look(b); away.site.now += 60 * DAY; for (let i = 0; i < 9; i++) assert.equal((await look(b)).state, 'failed', 'one bad day before the holiday and one after it'); assert.equal((await every(away, b, 3)).state, 'manual');
  const off = setup(t), c = off.make(); await c.start(false); for (let d = 0; d < 40; d++) { off.site.now += DAY; assert.equal((await look(c, true)).state, 'failed', 'somebody who sees to it themselves'); }

  // What it is about is known here, so that is said too.
  const full = setup(t, { free: 1.2 * 2 ** 30 }), d = full.make(); await full.release('0.2.1', data); await d.start(true); assert.equal((await every(full, d, 30)).state, 'failed'); assert.equal((await every(full, d, 1)).version, '0.2.1'); assert.equal(d.status.state, 'manual'); assert.match(d.status.message!, /enough free space/);
  const cut = setup(t), e = cut.make(), file = await cut.release('0.2.1', data); cut.pages.set(file, () => ({ status: 404, body: cut.body(new Uint8Array()) })); await e.start(true); assert.equal((await every(cut, e, 31)).version, '0.2.1'); assert.equal(e.status.state, 'manual'); assert.match(e.status.message!, /by itself for more than a month/);
});

test('no room to install what is ready: it says so, and goes on as soon as there is', async t => {
  let room = false; const x = setup(t, { installer: { prepare: async () => { if (!room) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } } }), u = x.make(); await x.release('0.2.1', data); await u.start(true); await look(u);
  assert.equal(await u.install(() => null), false); let next = x.make(); await next.start(true); assert.equal(next.status.state, 'failed'); assert.equal(next.status.version, '0.2.1'); assert.match(next.status.message!, /enough free space/); assert.equal((await look(next)).state, 'failed', 'not only until it looks again');
  for (let i = 0; i < 9; i++) await next.install(() => null); assert.equal(next.due, true, 'that isn’t the version’s fault'); assert.equal((await look(next, true)).state, 'ready', 'somebody who has made room can go on'); assert.equal(await next.prepare(), false);
  room = true; assert.equal(await next.install(() => null), true); next = x.make('0.2.1'); await next.start(true); assert.equal(next.status.state, 'current');
});

test('closing while "Restart now" is getting ready is one and the same update', async t => {
  let go = () => {}, begun = 0; const x = setup(t, { installer: { prepare: (_f, _v, signal) => { begun++; return new Promise((ok, no) => { go = ok; signal.addEventListener('abort', () => no(new Error('stopped'))); }); } } }), u = x.make(), ticks = () => new Promise(r => setTimeout(r, 100));
  await x.release('0.2.1', data); await u.start(true); await look(u);
  const restart = u.prepare(); await ticks(); const close = u.install(() => null); await ticks(); go(); assert.deepEqual(await Promise.all([restart, close]), [true, true]); assert.deepEqual([begun, x.done], [1, ['finish']]);
  // At the question about unsent mail they changed their mind.
  const y = x.make(); await y.start(true); const again = y.prepare(); await ticks(); await y.undo(); assert.equal(await again, false); assert.equal(y.status.state, 'ready'); assert.deepEqual(x.done, ['finish', 'undo']);
  // It was just looking for another one, and what it finds doesn't come in between.
  let answer = () => {}; const at = `${BASE}latest/download/${OFFER}`, page = x.pages.get(at)!; x.pages.set(at, h => ({ ...page(h), status: 200, body: (async function* () { await new Promise<void>(r => { answer = r; }); yield Buffer.from('{}'); })() }));
  const looking = y.check(); await ticks(); const third = y.prepare(); answer(); await looking; await ticks(); assert.equal(y.status.state, 'installing'); go(); assert.equal(await third, true); assert.equal(y.status.state, 'installing');
});

test('while the computer shuts down nothing is installed, and it is still there the next time', async t => {
  const x = setup(t), u = x.make(); await x.release('0.2.1', data); await u.start(true); await look(u);
  assert.equal(await u.install(() => 'leave'), false); assert.deepEqual(x.done, ['prepare', 'undo']);
  const next = x.make(); await next.start(true); assert.equal(next.status.state, 'ready'); assert.equal(next.due, true);
  const y = setup(t, { installer: { prepare: (_f, _v, signal) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('stopped')))) } }), v = y.make(); await y.release('0.2.1', data); await v.start(true); await look(v);
  const going = v.install(() => null); setTimeout(() => v.halt(), 100); assert.equal(await going, false); assert.equal(v.status.state, 'ready'); assert.equal(v.due, true);
});

test('an update that comes to nothing isn’t tried for ever, and the next version gets a new chance', async t => {
  const x = setup(t), once = async () => { const u = x.make(); await u.start(true); await look(u); return u; }; await x.release('0.2.1', data);
  assert.equal(await (await once()).install(() => null), true); let u = await once();
  for (let i = 0; i < 4; i++) { assert.equal(u.due, true, 'the computer may have been switched off at that moment'); await u.install(() => null); u = await once(); }
  assert.equal(u.due, false); await u.check(); assert.equal(u.status.state, 'manual'); assert.match(u.status.message!, /didn’t work.*mail isn’t affected/); assert.equal((await look(u, true)).state, 'ready', 'unless somebody asks for it');
  await x.release('0.2.2', randomBytes(1000)); assert.equal((await look(u)).state, 'ready'); assert.equal(u.due, true);
  for (const [how, due] of [['refused', false], ['failed', false], ['busy', true]] as const) { const y = setup(t, { installer: { outcome: async () => how } }), a = y.make(); await y.release('0.2.1', data); await a.start(true); await look(a); await a.install(() => null); const b = y.make(); await b.start(true); assert.equal(b.due, due, how); if (how === 'refused') assert.match((await look(b)).message!, /App Management/); }
  const bad = setup(t, { installer: { prepare: async () => { throw new Error('codesign: broken'); } } }), v = bad.make(); await bad.release('0.2.1', data); await v.start(true); await look(v); assert.equal(await v.install(() => null), false); assert.equal(v.status.state, 'manual'); assert.equal(bad.done.at(-1), 'undo');
});

test('somebody who goes back to an older version keeps it, until there is one after the one they left', async t => {
  const x = setup(t); await x.release('0.2.2', data); const newer = x.make('0.2.2'); await newer.start(true);
  const back = x.make('0.2.1'); await back.start(true); assert.equal((await look(back)).state, 'manual'); assert.match(back.status.message!, /went back to 0\.2\.1.*after 0\.2\.2/); assert.equal(x.downloads(), 0);
  await x.release('0.2.3', data); assert.equal((await look(back)).state, 'ready');
  // The one they left never got as far as writing down that it had run.
  const y = setup(t, { installer: { outcome: async () => 'done' } }), old = y.make('0.2.1'); await y.release('0.2.2', data); await old.start(true); await look(old); await old.install(() => null); const again = y.make('0.2.1'); await again.start(true); assert.equal(again.due, false); assert.match((await look(again)).message!, /went back/);
});

test('what was written down can be damaged or missing', async t => {
  const x = setup(t); await x.release('0.2.1', data); writeFileSync(path.join(x.dir, 'state.json'), '{"checked":'); const u = x.make(); await u.start(true); assert.equal((await look(u)).state, 'ready'); rmSync(path.join(x.dir, NAME));
  const v = x.make(); await v.start(true); assert.equal(v.status.state, 'current'); assert.equal((await look(v)).state, 'ready'); assert.equal(x.downloads(), 2);
});

/** As it is signed: keys in order, no spaces. */
const canonicalize = (o: unknown) => JSON.stringify(o, (_k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const KEYS_AT = 'https://sigstore.github.io/root-signing';
/** The place where Sigstore publishes its keys, with `keys` in it. Its own root keys have changed once since `first`. */
function publish(keys: unknown, by = generateKeyPairSync('ed25519')) {
  const next = generateKeyPairSync('ed25519'), expires = new Date(Date.now() + DAY).toISOString().replace(/\.\d+/, ''), old = new Date(Date.now() - 900 * DAY).toISOString().replace(/\.\d+/, ''), text = JSON.stringify(keys), hash = sha256(text);
  const pub = (k: typeof by) => ({ keytype: 'ed25519', scheme: 'ed25519', keyval: { public: (k.publicKey.export({ format: 'jwk' }) as { x: string }).x.replace(/^.*$/, x => Buffer.from(x, 'base64url').toString('hex')) } }), id = (k: typeof by) => sha256(canonicalize(pub(k)));
  const make = (signed: object, ...who: (typeof by)[]) => Buffer.from(JSON.stringify({ signatures: who.map(k => ({ keyid: id(k), sig: sign(null, Buffer.from(canonicalize(signed)), k.privateKey).toString('hex') })), signed }));
  const root = (version: number, k: typeof by, until: string, ...who: (typeof by)[]) => make({ _type: 'root', spec_version: '1.0', version, expires: until, consistent_snapshot: true, keys: { [id(k)]: pub(k) }, roles: Object.fromEntries(['root', 'timestamp', 'snapshot', 'targets'].map(r => [r, { keyids: [id(k)], threshold: 1 }])) }, ...who);
  const meta = (type: string, more: object) => make({ _type: type, spec_version: '1.0', version: 1, expires, ...more }, next);
  return { first: root(1, by, old, by), pages: { '2.root.json': root(2, next, expires, by, next), 'timestamp.json': meta('timestamp', { meta: { 'snapshot.json': { version: 1 } } }), '1.snapshot.json': meta('snapshot', { meta: { 'targets.json': { version: 1 } } }), '1.targets.json': meta('targets', { targets: { 'trusted_root.json': { length: text.length, hashes: { sha256: hash } } } }), [`targets/${hash}.trusted_root.json`]: Buffer.from(text) } };
}
test('the keys behind the proofs can change: today’s are found from those of years ago, and count', async t => {
  const run = async (built: unknown, there: ReturnType<typeof publish>, first = there.first, up = true) => {
    const x = setup(t, { keys: built, newer: first }), u = x.make(); await x.release('0.2.1', data);
    if (up) { for (const [name, page] of Object.entries(there.pages)) x.pages.set(`${KEYS_AT}/${name}`, () => ({ status: 200, body: x.body(page) })); x.pages.set(`${KEYS_AT}/3.root.json`, () => ({ status: 404, body: x.body(new Uint8Array()) })); }
    await u.start(true); return { state: (await look(u)).state, message: u.status.message, asked: x.asked.filter(a => a.url.startsWith(KEYS_AT)).length };
  };
  assert.equal((await run(stranger.keys, publish(own.keys))).state, 'ready', 'the copy is so old that it only knows the keys before');
  assert.equal((await run(own.keys, publish(own.keys))).state, 'ready');
  assert.match((await run(own.keys, publish(stranger.keys))).message!, /no proof/, 'a key that was taken back is no good, even if this copy was built with it');
  assert.equal((await run(own.keys, publish(stranger.keys), undefined, false)).state, 'ready', 'nobody to ask: those built in have to do');
  assert.match((await run(stranger.keys, publish(own.keys), undefined, false)).message!, /no proof/);
  assert.equal((await run(own.keys, publish(stranger.keys), publish(own.keys).first)).state, 'ready', 'keys that others put there don’t count');
  assert.match((await run(stranger.keys, publish(own.keys), publish(own.keys).first)).message!, /no proof/);
  const same = setup(t, { newer: publish(own.keys).first }), u = same.make(); await same.release('0.2.0', data); await u.start(true); assert.equal((await look(u)).state, 'current'); assert.equal(same.asked.length, 2, 'without a newer version nobody is asked for keys');
});

test('a key of a kind this version doesn’t know yet doesn’t make the others useless', async t => {
  const run = async (built: unknown, there: Record<string, unknown>) => {
    const p = publish(there), x = setup(t, { keys: built, newer: p.first }), u = x.make(); await x.release('0.2.1', data);
    for (const [name, page] of Object.entries(p.pages)) x.pages.set(`${KEYS_AT}/${name}`, () => ({ status: 200, body: x.body(page) })); x.pages.set(`${KEYS_AT}/3.root.json`, () => ({ status: 404, body: x.body(new Uint8Array()) }));
    await u.start(true); await look(u); return u.status;
  };
  const strange = (one: { publicKey: object }): object => ({ ...one, publicKey: { ...one.publicKey, keyDetails: 'PKIX_SOMETHING_OF_2031' } }), unreadable = (one: { publicKey: object }): object => ({ ...one, publicKey: { ...one.publicKey, rawBytes: 'AAAA' } }), k = own.keys, s = stranger.keys;
  for (const odd of [strange, unreadable]) {
    assert.equal((await run(s, { ...k, tlogs: [odd(k.tlogs[0]!), ...k.tlogs], ctlogs: [...k.ctlogs, odd(k.ctlogs[0]!)] })).state, 'ready', 'today’s count, without that one');
    assert.match((await run(k, { ...s, tlogs: [odd(s.tlogs[0]!), ...s.tlogs] })).message!, /no proof/, 'and so does what was taken back');
    assert.equal((await run(k, { ...k, tlogs: k.tlogs.map(odd) })).state, 'ready', 'nothing left to go by: those built in have to do');
  }
  for (const there of [{ ...k, certificateAuthorities: [] }, { ...k, ctlogs: 'none' }, {}]) assert.equal((await run(k, there)).state, 'ready');
});

test('the list in a release names every installer with its size and hash', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-list-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of [NAME, 'Outlookout-Windows-x64.exe', 'SHA256SUMS.txt', 'Outlookout-Update.json']) writeFileSync(path.join(dir, f), f);
  assert.deepEqual(JSON.parse(describeFiles(dir, '0.2.1')), { version: '0.2.1', files: { [NAME]: { size: NAME.length, sha256: sha256(NAME) }, 'Outlookout-Windows-x64.exe': { size: 26, sha256: sha256('Outlookout-Windows-x64.exe') } } });
  assert.throws(() => describeFiles(dir, '0.2.1-beta'), /three numbers/);
});
