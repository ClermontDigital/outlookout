import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { MailError } from '../../src/engine/provider.ts';
import type { Secret } from '../../src/engine/store/mailstore.ts';
import { adminConsentUrl, freshToken, GOOGLE_SCOPES, GRAPH_SCOPES, signIn, type OAuthApp } from '../../src/engine/sync/oauth.ts';

let server: Server, base = '';
const calls: URLSearchParams[] = [];
let answer: (form: URLSearchParams) => { status?: number; body: unknown; delay?: number } = () => ({ body: {} });
before(async () => {
  server = createServer(async (req, res) => {
    let text = ''; for await (const c of req) text += c;
    const form = new URLSearchParams(text); calls.push(form);
    const a = answer(form);
    if (a.delay) await new Promise(r => setTimeout(r, a.delay));
    res.writeHead(a.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); server.closeAllConnections(); });

const app = (p: Partial<OAuthApp> = {}): OAuthApp => ({ provider: 'microsoft', clientId: 'app-1', scopes: GRAPH_SCOPES, endpoints: { authorize: 'https://login.example/authorize', token: `${base}/token` }, ...p });
const idToken = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;
const holder = (s: Secret) => { const h = { s, saves: 0, secret: async () => h.s, saveSecret: async (n: Secret) => { h.s = n; h.saves++; } }; return h; };
/** A browser: given the sign-in address, decides what to send back to the listener. */
const browser = (act: (q: URLSearchParams, back: (p: Record<string, string>, path?: string, method?: string) => Promise<Response>) => unknown) => async (url: string) => {
  const q = new URL(url).searchParams;
  void act(q, (p, path = '/', method = 'GET') => fetch(`${q.get('redirect_uri')}${path}?${new URLSearchParams(p)}`, { method }));
};

test('signs in with a one-time code that only this computer can redeem', async () => {
  let asked = new URLSearchParams(), shown = '';
  answer = form => {
    assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), asked.get('code_challenge'));
    assert.equal(form.get('redirect_uri'), asked.get('redirect_uri'));
    assert.equal(form.get('client_secret'), null);
    return { body: { access_token: 'a1', refresh_token: 'r1', expires_in: 3600, id_token: idToken({ aud: 'app-1', nonce: asked.get('nonce'), preferred_username: 'dana@contoso.com', name: 'Dana Swope' }) } };
  };
  const r = await signIn({ ...app(), loginHint: 'dana@contoso.com', openUrl: browser(async (q, back) => { asked = q; const res = await back({ code: 'c1', state: q.get('state')! }); shown = await res.text(); }) });
  assert.deepEqual([r.email, r.name, r.secret.accessToken, r.secret.refreshToken], ['dana@contoso.com', 'Dana Swope', 'a1', 'r1']);
  assert.ok(r.secret.expires! > Date.now() + 3_500_000);
  assert.match(asked.get('redirect_uri')!, /^http:\/\/localhost:\d+$/);
  assert.deepEqual([asked.get('code_challenge_method'), asked.get('login_hint'), asked.get('scope')], ['S256', 'dana@contoso.com', GRAPH_SCOPES]);
  assert.match(shown, /You can close this tab/);
  await assert.rejects(fetch(asked.get('redirect_uri')!), 'the listener is gone afterwards');
});

test('ignores forged, misdirected and repeated answers', async () => {
  let redirect = '';
  const seen: number[] = [];
  answer = () => ({ delay: 60, body: { access_token: 'a', refresh_token: 'r', id_token: idToken({ aud: 'app-1', nonce, email: 'a@b.co' }) } });
  let nonce = '', used = '', finished!: () => void;
  const browsed = new Promise<void>(r => { finished = r; });
  const r = await signIn({ ...app(), openUrl: browser(async (q, back) => {
    redirect = q.get('redirect_uri')!; nonce = q.get('nonce')!; const state = q.get('state')!;
    seen.push((await back({ code: 'evil', state: 'guess' })).status, (await back({ code: 'evil' })).status, (await back({ code: 'c', state }, '/other')).status, (await back({ code: 'c', state }, '/', 'POST')).status);
    const both = await Promise.all([back({ code: 'good', state }), back({ code: 'again', state })]);
    // They race, so either may come first: the first is used and the other is turned away.
    used = both[0].status === 200 ? 'good' : 'again'; seen.push(...both.map(b => b.status).sort()); finished();
  }) });
  await browsed;
  assert.equal(r.email, 'a@b.co');
  assert.deepEqual(seen, [400, 400, 404, 405, 200, 400]);
  assert.equal(calls.at(-1)!.get('code'), used);
  assert.match(redirect, /localhost/);
});

test('nothing another program sends to the sign-in page can stop Outlookout or the sign-in', async () => {
  let nonce = '';
  answer = () => ({ body: { access_token: 'a', refresh_token: 'r', id_token: idToken({ aud: 'app-1', nonce, email: 'a@b.co' }) } });
  /** Bytes exactly as given, which fetch would tidy up. */
  const raw = (port: number, text: string, hangUp = false) => new Promise<number>(done => {
    let got = ''; const s = connect(port, '127.0.0.1', () => { s.write(text); if (hangUp) s.destroy(); });
    s.setTimeout(3000, () => s.destroy()); s.on('data', d => { got += d; }); s.on('error', () => {}); s.on('close', () => done(Number(/^HTTP\/1\.1 (\d+)/.exec(got)?.[1] ?? 0)));
  });
  const line = (first: string, more = '') => `${first} HTTP/1.1\r\nHost: localhost\r\n${more}\r\n`, got: Record<string, number> = {};
  const r = await signIn({ ...app(), openUrl: async url => {
    const q = new URL(url).searchParams, port = Number(new URL(q.get('redirect_uri')!).port), state = q.get('state')!; nonce = q.get('nonce')!;
    for (const [name, text] of Object.entries({
      slashes: line('GET //'), three: line('GET ///'), backslash: line('GET /\\'), bracket: line('GET //[::1'), address: line('GET http://[/'), 'slashes with a code': line(`GET //?code=c&state=x`),
      encoding: line('GET /?code=%E0%A4%A&state=%zz'), 'no state': line('GET /?code=c'), 'two states': line('GET /?state=a&state=b'), 'odd bytes': line('GET /?state=\u0001'), star: line('OPTIONS *'), method: line('DELETE //'), post: line('POST /', 'Content-Length: 5\r\n') + 'hello',
      upgrade: line('GET //', 'Connection: Upgrade\r\nUpgrade: websocket\r\n'), tunnel: line('CONNECT //'), unknown: line('BREW /'), nonsense: 'hello\r\n\r\n', huge: line(`GET /?state=${'x'.repeat(200_000)}`),
    })) got[name] = await raw(port, text);
    await raw(port, line('GET //'), true); await raw(port, 'GET / HT', true);
    void fetch(`http://127.0.0.1:${port}/?${new URLSearchParams({ code: 'good', state })}`);
  } });
  assert.equal(r.email, 'a@b.co'); assert.equal(calls.at(-1)!.get('code'), 'good');
  const { star, method, post, tunnel, huge, ...rest } = got;
  assert.deepEqual([star, method, post, tunnel], [404, 400, 405, 0]);
  assert.ok([431, 0].includes(huge!), `refused, or cut off before the refusal arrives as Windows does: ${huge}`); assert.deepEqual([...new Set(Object.values(rest))], [400], JSON.stringify(rest));
});

test('rejects a reply meant for another app or another attempt', async () => {
  answer = () => ({ body: { access_token: 'a', refresh_token: 'r', id_token: idToken({ aud: 'app-1', nonce: 'someone else', email: 'a@b.co' }) } });
  await assert.rejects(signIn({ ...app(), openUrl: browser((q, back) => back({ code: 'c', state: q.get('state')! })) }), /didn't match/);
});

test('says what to do when an admin has to approve Outlookout first', async () => {
  for (const [error, description] of [['consent_required', 'AADSTS65001: The user or administrator has not consented'], ['access_denied', 'AADSTS90094: The grant requires admin permission.']])
    await assert.rejects(signIn({ ...app(), openUrl: browser((q, back) => back({ error: error!, error_description: description!, state: q.get('state')! })) }), (e: MailError) => {
      assert.equal(e.kind, 'auth'); assert.match(e.message, /IT admin/); assert.ok(e.message.includes(adminConsentUrl('app-1'))); assert.doesNotMatch(e.message, /AADSTS|grant/); return true;
    });
  await assert.rejects(signIn({ ...app(), openUrl: browser((q, back) => back({ error: 'access_denied', state: q.get('state')! })) }), /cancelled/);
});

test('the approval link names every permission and the right place', () => {
  const u = new URL(adminConsentUrl('app 1'));
  assert.equal(u.origin + u.pathname, 'https://login.microsoftonline.com/organizations/v2.0/adminconsent');
  assert.equal(u.searchParams.get('client_id'), 'app 1');
  for (const s of GRAPH_SCOPES.split(' ')) assert.ok(u.searchParams.get('scope')!.split(/[ /]/).includes(s), s);
});

test('can be cancelled, and gives up in the end', async () => {
  const stop = new AbortController();
  const p = signIn({ ...app(), signal: stop.signal, openUrl: () => setTimeout(() => stop.abort(new Error('changed my mind')), 20) });
  await assert.rejects(p, /changed my mind/);
  await assert.rejects(signIn({ ...app(), timeout: 30, openUrl: () => {} }), /too long/);
  await assert.rejects(signIn({ ...app(), openUrl: () => { throw new Error('no browser'); } }), /no browser/);
});

test('Google: loopback address, lasting access, and a check that Gmail was ticked', async () => {
  let q!: URLSearchParams, scope = GOOGLE_SCOPES;
  answer = f => { assert.equal(f.get('client_secret'), 'shh'); return { body: { access_token: 'a', refresh_token: 'r', scope, id_token: idToken({ aud: 'app-1', nonce: q.get('nonce'), email: 'me@gmail.com' }) } }; };
  const go = () => signIn({ ...app({ provider: 'google', clientSecret: 'shh', scopes: GOOGLE_SCOPES }), openUrl: browser((x, back) => { q = x; return back({ code: 'c', state: x.get('state')! }); }) });
  assert.equal((await go()).email, 'me@gmail.com');
  assert.match(q.get('redirect_uri')!, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(q.get('access_type'), 'offline');
  scope = 'openid email';
  await assert.rejects(go(), /tick the box/);
});

test('refreshes early, once, and keeps the replacement', async () => {
  let n = 0;
  answer = f => { assert.equal(f.get('refresh_token'), 'old'); return { delay: 20, body: { access_token: `new${++n}`, refresh_token: 'rotated', expires_in: 3600 } }; };
  const h = holder({ accessToken: 'stale', refreshToken: 'old', expires: Date.now() + 60_000 });
  assert.deepEqual(await Promise.all(Array.from({ length: 5 }, () => freshToken(h, app()))), Array(5).fill('new1'));
  assert.deepEqual([n, h.saves, h.s.refreshToken, h.s.accessToken], [1, 1, 'rotated', 'new1']);
  assert.equal(await freshToken(h, app()), 'new1');
  assert.equal(n, 1);
});

test('a refused token is replaced even though it looks current', async () => {
  answer = () => ({ body: { access_token: 'fresh', expires_in: 3600 } });
  const h = holder({ accessToken: 'refused', refreshToken: 'keep', expires: Date.now() + 3_000_000 });
  assert.equal(await freshToken(h, app(), 'refused'), 'fresh');
  assert.equal(h.s.refreshToken, 'keep');
  // Refused again straight away: several requests notice at once, and share one replacement.
  let n = 0; answer = () => ({ body: { access_token: `newer ${++n}`, expires_in: 3600 } });
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => freshToken(h, app(), 'fresh'))), ['newer 1', 'newer 1', 'newer 1']);
});

test('tells sign-in problems from connection problems', async () => {
  const kind = async (s: Secret, a = app()) => { try { await freshToken(holder(s), a); return 'ok'; } catch (e) { return (e as MailError).kind; } };
  answer = () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS50173: revoked' } });
  assert.equal(await kind({ refreshToken: 'x1' }), 'auth');
  answer = () => ({ status: 400, body: { error: 'interaction_required', error_description: 'AADSTS50076: mfa' } });
  assert.equal(await kind({ refreshToken: 'x2' }), 'auth');
  answer = () => ({ status: 503, body: {} });
  assert.equal(await kind({ refreshToken: 'x3' }), 'retry');
  assert.equal(await kind({ refreshToken: 'x4', accessToken: 'still good', expires: Date.now() + 120_000 }), 'ok');
  answer = () => ({ status: 200, body: '<html>hotel wifi</html>' });
  assert.equal(await kind({ refreshToken: 'x5' }), 'offline');
  assert.equal(await kind({ refreshToken: 'x6' }, app({ endpoints: { authorize: '', token: 'http://127.0.0.1:9/token' } })), 'offline');
  assert.equal(await kind({}), 'auth');
});
