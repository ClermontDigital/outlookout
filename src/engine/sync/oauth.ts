import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MailError } from '../provider.ts';
import { isPersonal } from '../../shared/accounts.ts';
import type { Permission } from '../../shared/types.ts';
import type { Secret } from '../store/mailstore.ts';

export type OAuthProvider = 'microsoft' | 'google';
export interface OAuthApp {
  provider: OAuthProvider; clientId: string; clientSecret?: string; scopes: string;
  /** For tests, or a company's own sign-in server. */
  endpoints?: { authorize: string; token: string };
}
export interface SecretHolder { secret(): Promise<Secret>; saveSecret(s: Secret): Promise<void> }

const IDENTITY = 'offline_access openid profile email', FIRST = ['User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite', 'Contacts.ReadWrite', 'Tasks.ReadWrite'];
/** What each extra needs. None of these needs an administrator, unless an organisation has decided that everything does. */
export const PERMISSIONS: Record<Permission, string[]> = {
  replies: ['MailboxSettings.ReadWrite'], directory: ['User.ReadBasic.All'],
  /** Asked for only when somebody opens a shared mailbox, as it covers every mailbox they have been let into. Personal accounts can't have these. */
  shared: ['Mail.ReadWrite.Shared', 'Mail.Send.Shared', 'Calendars.ReadWrite.Shared'],
};
export { isPersonal };
/** What signing in asks for. There is no organisation to look people up in behind a personal address. */
export const graphScopes = (email = '') => [IDENTITY, ...FIRST, ...PERMISSIONS.replies, ...(isPersonal(email) ? [] : PERMISSIONS.directory)].join(' ');
export const GRAPH_SCOPES = graphScopes();
/** What version 0.1 asked for. A sign-in that doesn't say what it covers is one of those. */
export const GRAPH_SCOPES_BEFORE = [IDENTITY, ...FIRST, 'MailboxSettings.Read'].join(' ');
export const MICROSOFT_MAIL_SCOPES = `${IDENTITY} https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send`;
export const GOOGLE_SCOPES = 'https://mail.google.com/ openid email profile';

const PROVIDERS = {
  microsoft: { name: 'Microsoft', host: 'localhost', authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token' },
  google: { name: 'Google', host: '127.0.0.1', authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token' },
};
/** What the sign-in server says when nobody has allowed something, or nobody may any more. */
const NOT_ALLOWED = ['65001', '90094', '90095', '900941', '90093', '90008'];
const unallowed = (e: unknown) => e instanceof MailError && e.kind === 'auth' && [...NOT_ALLOWED.map(c => `AADSTS${c}`), 'consent_required', 'admin_policy_enforced'].includes((e as MailError & { code?: string }).code ?? '');
/** The same with less in it, step by step, down to what mail itself needs. An organisation can take back one permission and leave the rest. */
function* fewer(scopes: string) {
  let all = scopes.split(' ');
  for (const extra of [PERMISSIONS.shared, [...PERMISSIONS.directory, ...PERMISSIONS.replies]]) { const left = all.filter(s => !extra.includes(s)); if (left.length < all.length) yield (all = left).join(' '); }
}
const TIME_TO_SIGN_IN = 5 * 60_000, REFRESH_EARLY = 5 * 60_000;

/** An IT admin opens this once to approve Outlookout for everyone in the organisation. */
export function adminConsentUrl(clientId: string, tenant = 'organizations'): string {
  const scope = `openid profile email offline_access ${[...FIRST, ...Object.values(PERMISSIONS).flat()].map(p => `https://graph.microsoft.com/${p}`).join(' ')}`;
  return `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/v2.0/adminconsent?${query({ client_id: clientId, scope, redirect_uri: 'http://localhost', state: 'outlookout' })}`;
}
// Spaces as %20: some mail programs and chat apps break links at a plus sign.
const query = (p: Record<string, string>) => Object.entries(p).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

/** Sign-in servers explain themselves to developers. Say what it means for the person instead. */
function explain(app: OAuthApp, error: string, description = ''): MailError {
  const who = PROVIDERS[app.provider].name, code = /AADSTS(\d+)/.exec(description)?.[1] ?? '';
  const say = (m: string) => Object.assign(new MailError('auth', m), { code: code ? `AADSTS${code}` : error });
  if (NOT_ALLOWED.includes(code) || error === 'consent_required' || error === 'admin_policy_enforced')
    return say(app.provider === 'microsoft'
      ? `Your organisation needs to approve Outlookout before you can use it. Ask your IT admin to open this link once: ${adminConsentUrl(app.clientId)}`
      : 'Your organisation needs to approve Outlookout before you can use it. Ask your Google Workspace admin to allow it.');
  if (code === '65004' || error === 'access_denied') return say('Sign-in was cancelled, or permission was not given. Outlookout needs those permissions to show your mail.');
  if (['700016', '7000218', '50011', '50194', '65005', '650056'].includes(code) || error === 'invalid_client' || error === 'unauthorized_client' || error === 'redirect_uri_mismatch' || error === 'deleted_client')
    return say(`The ${who} application ID in Settings isn't set up correctly for Outlookout. Check it with whoever set up Outlookout for you. (${code || error})`);
  if (['50105', '53000', '53001', '53002', '53003', '530003', '50097'].includes(code)) return say(`Your organisation's rules don't allow signing in to Outlookout from this computer. Ask your IT admin. (${code})`);
  if (error === 'invalid_scope' || code === '70011') return say(`${who} doesn’t offer that for this kind of account. It may be a personal one, and this needs a work or school account.`);
  if (['50020', '50034'].includes(code)) return say('That account could not be found. Check the address and try again.');
  if (code === '50057') return say('That account has been turned off. Ask your IT admin.');
  if (code === '50053') return say('That account is locked for now after too many attempts. Wait a while and try again.');
  return say(`Please sign in to ${who} again.`);
}

async function callToken(app: OAuthApp, form: Record<string, string>, signal?: AbortSignal): Promise<Record<string, any>> {
  const limit = AbortSignal.timeout(30_000), offline = () => new MailError('offline', `Can't reach ${PROVIDERS[app.provider].name} to sign in. Check your internet connection.`);
  let res: Response, body: Record<string, any>;
  try {
    res = await fetch(app.endpoints?.token ?? PROVIDERS[app.provider].token, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit,
      body: new URLSearchParams({ client_id: app.clientId, ...(app.clientSecret ? { client_secret: app.clientSecret } : {}), ...form }),
    });
    body = await res.json().catch(() => ({}));
  } catch { if (signal?.aborted) throw signal.reason; throw offline(); }
  if (res.ok && typeof body.access_token === 'string') return body;
  if (res.status === 429 || res.status >= 500 || body.error === 'temporarily_unavailable' || body.error === 'server_error') throw new MailError('retry', `${PROVIDERS[app.provider].name} sign-in is busy. Trying again shortly.`, 30_000);
  if (!body.error) throw offline(); // a hotel or office login page answering in its place
  throw explain(app, String(body.error), String(body.error_description ?? ''));
}
/** What was asked for and also given. The answer names permissions with or without the address of the service they are for. */
const given = (asked: string, answer: unknown) => { if (typeof answer !== 'string' || !answer.trim()) return asked; const got = new Set(answer.toLowerCase().split(/\s+/).map(s => s.replace(/^https:\/\/graph\.microsoft\.com\//, ''))); return asked.split(' ').filter(s => IDENTITY.includes(s) || got.has(s.toLowerCase())).join(' '); };
const toSecret = (app: OAuthApp, t: Record<string, any>, scopes: string, before?: Secret): Secret => ({ ...before, accessToken: t.access_token, refreshToken: t.refresh_token ?? before?.refreshToken, expires: Date.now() + (Number(t.expires_in) || 3600) * 1000, ...(app.provider === 'microsoft' ? { scopes: given(scopes, t.scope) } : {}) });

// ---- keeping access alive --------------------------------------------------------------------------
const refreshing = new Map<string, Promise<string>>();
/** A usable access token. rejected: one the server has just refused, so don't hand it back. */
export async function freshToken(ctx: SecretHolder, app: OAuthApp, rejected?: string): Promise<string> {
  const s = await ctx.secret();
  if (s.accessToken && s.accessToken !== rejected && (s.expires ?? 0) - Date.now() > REFRESH_EARLY) return s.accessToken;
  if (!s.refreshToken) throw new MailError('auth', `Please sign in to ${PROVIDERS[app.provider].name} again.`);
  const scopes = s.scopes ?? app.scopes, key = `${app.provider} ${scopes} ${s.refreshToken}`;
  let job = refreshing.get(key);
  // The very token we were given a moment ago has been refused, so ask for another.
  if (job && rejected && await job.catch(() => null) === rejected) { if (refreshing.get(key) === job) refreshing.delete(key); job = refreshing.get(key); }
  if (!job) {
    job = (async () => {
      const renew = async (scopes: string) => toSecret(app, await callToken(app, { grant_type: 'refresh_token', refresh_token: s.refreshToken!, scope: scopes }), scopes, s);
      // With one permission taken back, everything asked for along with it is refused too. What is left still opens the person's own mailbox.
      const next = await renew(scopes).catch(async e => { if (app.provider === 'microsoft' && unallowed(e)) for (const less of fewer(scopes)) try { return await renew(less); } catch (x) { if (!unallowed(x)) throw x; } throw e; });
      // Someone may have signed in again while this was on its way. That one covers more, so it stays.
      if ((await ctx.secret()).refreshToken === s.refreshToken) await ctx.saveSecret(next);
      return next.accessToken!;
    })();
    refreshing.set(key, job);
    // Someone who read the old secret a moment ago still gets this result rather than refreshing twice.
    job.then(() => setTimeout(() => refreshing.delete(key), 10_000).unref(), () => refreshing.delete(key));
  }
  try { return await job; }
  catch (e) {
    // The old one may be good for a few minutes yet, so a hiccup at the sign-in server needn't interrupt anything.
    if (e instanceof MailError && e.kind !== 'auth' && s.accessToken && s.accessToken !== rejected && (s.expires ?? 0) > Date.now() + 5000) return s.accessToken;
    throw e;
  }
}

/** Whether this sign-in covers these. */
export const covers = (s: Secret, app: OAuthApp, permissions: string[]) => { const has = new Set((s.scopes ?? app.scopes).toLowerCase().split(' ')); return permissions.every(p => has.has(p.toLowerCase())); };
/** Asks for more without bothering anyone, which works when an administrator has approved it for everybody. False: the person has to be asked, in the browser. */
export async function widen(ctx: SecretHolder, app: OAuthApp, permissions: string[]): Promise<boolean> {
  const s = await ctx.secret(); if (covers(s, app, permissions)) return true;
  if (!s.refreshToken) return false;
  const scopes = [...new Set([...(s.scopes ?? app.scopes).split(' '), ...permissions])].join(' ');
  let next: Secret;
  try { next = toSecret(app, await callToken(app, { grant_type: 'refresh_token', refresh_token: s.refreshToken, scope: scopes }), scopes, s); }
  catch (e) {
    if (!(e instanceof MailError) || e.kind !== 'auth') throw e;
    return (await ctx.secret()).refreshToken !== s.refreshToken && widen(ctx, app, permissions); // renewed meanwhile, which can use up the one we had
  }
  const now = await ctx.secret();
  // Somebody may have signed in again, or the token been renewed, while this was on its way: then that one is the one to keep.
  if (now.refreshToken !== s.refreshToken) return covers(now, app, permissions);
  await ctx.saveSecret(next);
  return covers(next, app, permissions);
}

// ---- signing in ------------------------------------------------------------------------------------
const page = (title: string, text: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Outlookout</title><meta name="viewport" content="width=device-width"><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f5f5;color:#242424;font:16px/1.5 "Segoe UI",-apple-system,"Helvetica Neue",Arial,sans-serif}
main{max-width:26rem;margin:1rem;padding:2rem 2.25rem;background:#fff;border-radius:8px;box-shadow:0 2px 12px #0002}h1{margin:0 0 .5rem;font-size:1.35rem;font-weight:600}p{margin:0}
@media(prefers-color-scheme:dark){body{background:#1f1f1f;color:#fff}main{background:#292929}}</style></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;
const same = (a: string, b: string) => { const h = (s: string) => createHash('sha256').update(s).digest(); return timingSafeEqual(h(a), h(b)); };
const random = () => randomBytes(32).toString('base64url');

/** localhost may mean 127.0.0.1 or ::1 depending on the computer, so answer on both. Neither is reachable from outside. */
async function listen(handler: (q: IncomingMessage, r: ServerResponse) => void): Promise<{ servers: Server[]; port: number }> {
  // Any program on this computer can send anything here. Nothing it sends may stop Outlookout.
  const guarded = (q: IncomingMessage, r: ServerResponse) => {
    r.on('error', () => {});
    try { handler(q, r); } catch { if (r.headersSent) r.destroy(); else r.writeHead(400, { connection: 'close' }).end(); }
  };
  const open = (host: string, port: number) => new Promise<Server>((yes, no) => { const s = createServer(guarded); s.on('error', no); s.listen({ host, port, exclusive: true }, () => yes(s)); });
  for (let tries = 0; ; tries++) {
    const v4 = await open('127.0.0.1', 0), port = (v4.address() as AddressInfo).port;
    try { return { servers: [v4, await open('::1', port)], port }; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || tries > 5) return { servers: [v4], port }; v4.close(); }
  }
}

/** Opens the system browser and waits for the person to finish there. The password never passes through Outlookout. */
export async function signIn(o: OAuthApp & { loginHint?: string; openUrl: (url: string) => unknown; signal?: AbortSignal; timeout?: number }): Promise<{ secret: Secret; email: string; name: string }> {
  o.signal?.throwIfAborted();
  const site = PROVIDERS[o.provider], state = random(), nonce = random(), verifier = random();
  let settle!: { yes: (code: string) => void; no: (e: unknown) => void };
  const answer = new Promise<string>((yes, no) => { settle = { yes, no }; });
  answer.catch(() => {});
  let used = false;
  const { servers, port } = await listen((req, res) => {
    const reply = (status: number, title: string, text: string) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", connection: 'close' }).end(page(title, text));
    const url = URL.parse(req.url ?? '/', 'http://localhost');
    if (!url) return reply(400, 'Nothing here', 'You can close this tab.');
    const q = url.searchParams;
    if (url.pathname !== '/') return reply(404, 'Nothing here', 'You can close this tab.');
    if (req.method !== 'GET') return reply(405, 'Nothing here', 'You can close this tab.');
    // Anything without the secret we sent out isn't an answer to our question. Ignore it and keep waiting.
    if (!same(q.get('state') ?? '', state)) return reply(400, 'This page has expired', 'Go back to Outlookout and sign in again.');
    if (used) return reply(400, 'This page has already been used', 'You can close this tab.');
    used = true;
    const code = q.get('code');
    if (code) { reply(200, 'You\'re signed in', 'You can close this tab and go back to Outlookout.'); settle.yes(code); }
    else { reply(200, 'You\'re not signed in', 'Go back to Outlookout to see what happened.'); settle.no(explain(o, q.get('error') ?? '', q.get('error_description') ?? '')); }
  });
  const redirect = `http://${site.host}:${port}`;
  const timer = setTimeout(() => settle.no(new MailError('auth', 'Sign-in took too long. Try again.')), o.timeout ?? TIME_TO_SIGN_IN);
  const stop = () => settle.no(o.signal!.reason);
  o.signal?.addEventListener('abort', stop, { once: true });
  try {
    const url = `${o.endpoints?.authorize ?? site.authorize}?${query({
      client_id: o.clientId, response_type: 'code', redirect_uri: redirect, response_mode: 'query', scope: o.scopes, state, nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(o.loginHint ? { login_hint: o.loginHint } : { prompt: 'select_account' }),
      ...(o.provider === 'google' ? { access_type: 'offline', prompt: 'consent' } : {}),
    })}`;
    await o.openUrl(url);
    const code = await answer;
    const t = await callToken(o, { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier, ...(o.provider === 'microsoft' ? { scope: o.scopes } : {}) }, o.signal);
    if (o.provider === 'google' && typeof t.scope === 'string' && !t.scope.split(' ').includes('https://mail.google.com/')) throw new MailError('auth', 'Outlookout wasn\'t given access to your Gmail. Sign in again and tick the box that lets it read and send mail.');
    // Straight from the sign-in server over TLS, so its signature needs no separate check (OpenID Connect Core 3.1.3.7).
    let who: Record<string, any> = {};
    try { who = JSON.parse(Buffer.from(String(t.id_token).split('.')[1] ?? '', 'base64url').toString('utf8')); } catch { /* handled below */ }
    if (who.nonce !== nonce || who.aud !== o.clientId) throw new MailError('auth', 'The reply from the sign-in page didn\'t match. Try signing in again.');
    const email = [who.email, who.preferred_username, who.upn].find(x => typeof x === 'string' && x.includes('@')) as string | undefined;
    if (!email) throw new MailError('auth', 'That sign-in doesn\'t have an email address. Try a different account.');
    return { secret: toSecret(o, t, o.scopes), email, name: typeof who.name === 'string' ? who.name : '' };
  } finally {
    clearTimeout(timer); o.signal?.removeEventListener('abort', stop);
    for (const s of servers) { s.close(); setTimeout(() => s.closeAllConnections(), 500).unref(); }
  }
}
