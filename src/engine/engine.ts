import type { EngineApi, Handlers } from '../shared/api.ts';
import { isShared, opensShared } from '../shared/accounts.ts';
import { domainOf } from '../shared/people.ts';
import type { Account, HealthStatus, KeyStatus, OutlookoutEvent, MessageDetail, MessageQuery } from '../shared/types.ts';
import { canOpen } from '../shared/unsafe.ts';
import { Composer } from './compose.ts';
import { Directory } from './directory.ts';
import { Jobs } from './importers/index.ts';
import { runVerify } from './importers/worker-client.ts';
import { Invites, type Invitation } from './invites.ts';
import { Manager } from './manager.ts';
import { bodyDocument, esc, hasRemoteImages, parseMail, previewOf, summarize, together, textOf, type Parsed } from './mime.ts';
import { Reminders } from './reminders.ts';
import { Replies } from './replies.ts';
import { mayOpen, openShared } from './shared.ts';
import { isDamage, isStorage, trouble, type Row } from './store/db.ts';
import { ContentAway, sha256 } from './store/content.ts';
import type { Key, KeyRing } from './store/keys.ts';
import { MailStore, type Change, type Secret } from './store/mailstore.ts';
import { sealFile } from './store/sealing.ts';
import { Pim } from './store/pim.ts';
import { checkLogin, detect } from './sync/detect.ts';
import { GraphProvider, type GraphOptions } from './sync/graph.ts';
import { GraphHttp } from './sync/graph-http.ts';
import { ImapProvider } from './sync/imap.ts';
import { pause } from './sync/imap-line.ts';
import { covers, freshToken, GOOGLE_SCOPES, GRAPH_SCOPES_BEFORE, graphScopes, isPersonal, MICROSOFT_MAIL_SCOPES, PERMISSIONS, signIn, widen } from './sync/oauth.ts';

export interface EngineOptions {
  dataDir: string; demo?: boolean; emit: (e: OutlookoutEvent) => void;
  encrypt: (s: string) => Promise<string>; decrypt: (s: string) => Promise<string>; openUrl: (url: string) => Promise<void>;
  /** The mail store itself is damaged: stop now and start again, which repairs it. */
  onFatal: (e: unknown) => void;
  /** The engine was stopped last time because it had stopped answering. */
  hung?: boolean;
  /** The app itself has just started, so nothing is open in any window yet. */
  fresh?: boolean;
  /** What to encrypt the mail with, and where that key is kept. Without the first it isn't encrypted, or not yet. */
  key?: Key | null; ring?: KeyRing;
  /** For tests: a stand-in for Microsoft. */
  graph?: Pick<GraphOptions, 'baseUrl' | 'endpoints'>;
}
const HOUR = 3_600_000;
const BLOCKED = { test: (name: string) => !canOpen(name) };
const tick = (ms = 0) => new Promise<void>(r => ms ? setTimeout(r, ms) : setImmediate(r));

export function createEngine(o: EngineOptions) {
  const store = new MailStore(o.dataDir, { hung: o.hung, key: o.key }), composer = new Composer(store), pim = new Pim(store), invites = new Invites(store, pim), reminders = new Reminders([pim.reminders, store.reminders]);
  let stopping = false, checking = false;
  o.ring?.spread();
  const halt = new AbortController(), leftovers = o.fresh ? composer.unfinished() : [];
  /** Damage to the index: have every byte of it checked at the next start, which is now. */
  const damaged = (e: unknown) => { store.vault.suspect(); o.onFatal(e); };
  const fatal = (e: unknown) => { if (isDamage(e)) damaged(e); else console.error('background problem', (e as Error)?.stack ?? e); };
  if (store.search.off) store.vault.note('problem', `Search is not available until Outlookout is started again. ${store.search.off}`);

  // ---- tell the windows what changed, at most a few times a second ---------------------------------
  let pending: Change & { messages: number[] } = { messages: [] }, timer: NodeJS.Timeout | null = null, changes = 0, regrouped = new Set<number>();
  const versions = new Map<number, number>();
  // What is shown from other folders can change in any of them.
  const versionOf = (q: MessageQuery) => q.search?.trim() || q.conversations && q.others ? changes : (q.folder === 'inboxes' ? store.inboxes() : [q.folder]).reduce((n, f) => n + (versions.get(f) ?? 0), 0);
  const send = () => {
    timer = null; const c = pending; pending = { messages: [] };
    if (c.messages.length) o.emit({ type: 'messages', folderIds: [...new Set(c.messages)] });
    if (regrouped.size) { o.emit({ type: 'conversations', folderIds: [...regrouped] }); regrouped = new Set(); }
    if (c.folders) o.emit({ type: 'folders' });
    if (c.accounts) o.emit({ type: 'accounts' });
    if (c.calendar) { o.emit({ type: 'calendar' }); remind(); }
    if (c.contacts) o.emit({ type: 'contacts' });
    if (c.tasks) { o.emit({ type: 'tasks' }); remind(); }
  };
  store.onChange = c => {
    if (c.messages?.length || c.conversations?.length) { changes++; for (const f of new Set([...c.messages ?? [], ...c.conversations ?? []])) versions.set(f, (versions.get(f) ?? 0) + 1); }
    for (const f of c.conversations ?? []) regrouped.add(f);
    if (c.body) o.emit({ type: 'body-ready', id: c.body });
    pending = { ...pending, ...Object.fromEntries(Object.entries(c).filter(([, v]) => v)), messages: [...pending.messages, ...(c.messages ?? [])] };
    timer ??= setTimeout(send, 120);
  };
  /** Whatever is due, whenever that changes. */
  const remind = () => { const r = reminders.check(Date.now()); if (r) o.emit({ type: 'reminders', ...r }); };
  store.vault.onEvent = () => o.emit({ type: 'health' });

  const appId = (provider: 'microsoft' | 'google') => { const s = store.settings(); return provider === 'microsoft' ? s.microsoftClientId || process.env.OUTLOOKOUT_MS_CLIENT_ID : s.googleClientId || process.env.OUTLOOKOUT_GOOGLE_CLIENT_ID; };
  const oauth = (provider: 'microsoft' | 'google') => {
    const s = store.settings(), clientId = appId(provider);
    if (!clientId) throw new Error(`Signing in with ${provider === 'microsoft' ? 'Microsoft' : 'Google'} needs to be set up once for this copy of Outlookout. Add the application ID under Options, Advanced.`);
    return { provider, clientId, clientSecret: provider === 'google' ? s.googleClientSecret || undefined : undefined, endpoints: provider === 'microsoft' ? o.graph?.endpoints : undefined };
  };
  const manager = new Manager({
    store, emit: o.emit, encrypt: o.encrypt, decrypt: o.decrypt, onFatal: fatal,
    makeProvider: async ctx => {
      const a = store.account(ctx.accountId);
      if (a.kind === 'graph') return new GraphProvider(ctx, { ...o.graph, clientId: oauth('microsoft').clientId, mailbox: isShared(a) ? a.email : undefined });
      const auth = a.config.auth;
      return new ImapProvider(ctx, auth && auth !== 'password' ? { token: () => freshToken(ctx, { ...oauth(auth), scopes: auth === 'google' ? GOOGLE_SCOPES : MICROSOFT_MAIL_SCOPES }) } : {});
    },
  });
  store.onOp = id => manager.wake('ops', id);
  /** Requests someone is waiting for, which don't queue behind the mail being downloaded. */
  const graphs = new Map<string, GraphHttp>();
  const graph = (id: string): GraphHttp => {
    const a = store.account(id); if (a.kind !== 'graph') throw new Error('Only Microsoft 365 accounts can do that.');
    const { clientId } = oauth('microsoft'), key = `${id} ${clientId}`;
    let g = graphs.get(key); if (!g) graphs.set(key, g = new GraphHttp({ ...manager.secrets(id), signal: halt.signal }, { ...o.graph, clientId, mailbox: isShared(a) ? a.email : undefined }));
    return g;
  };
  const microsoft = () => ({ ...oauth('microsoft'), scopes: GRAPH_SCOPES_BEFORE });
  const directory = new Directory({ accounts: () => store.accounts(), can: id => Promise.resolve(api['accounts.can'](id, 'directory')), graph });
  const replies = new Replies({ store, graph, emit: o.emit, signal: halt.signal, onFatal: fatal });
  const jobs = new Jobs(store, job => o.emit({ type: 'job', job }));

  // ---- background upkeep ----------------------------------------------------------------------------
  const every = (ms: number, fn: () => unknown, first = ms) => { void (async () => { await pause(first, halt.signal); while (!stopping) { let wait = ms; try { await fn(); } catch (e) { fatal(e); wait = Math.max(ms, 30_000); } await pause(wait, halt.signal); } })(); };
  async function indexSome(): Promise<boolean> {
    if (store.search.off) return false;
    const rows = store.db.all<Row>('SELECT id, subject, from_name, from_addr, recipients, body_state, content_hash FROM messages WHERE index_state=0 ORDER BY received DESC LIMIT 40');
    if (!rows.length) return store.search.sweep() > 0;
    const docs = [], done: { id: number; state: number; preview?: string; files?: boolean; hash: string | null }[] = [];
    for (const r of rows) {
      const to = Object.values(JSON.parse(r.recipients) as Record<string, { name: string; address: string }[]>).flat().map(a => `${a.name} ${a.address}`).join(' ');
      let body = '', files = '', invite: Invitation | null = null, extra: { preview?: string; files?: boolean } = {};
      if (r.body_state === 1 && r.content_hash) {
        let raw: Buffer | null = null; try { raw = store.raw(r.id); } catch (e) { if (!(e instanceof ContentAway)) throw e; } // indexed again when its file is back
        if (raw) try { await store.careful.read(r.content_hash, async () => { const p = await parseMail(raw); body = textOf(p).slice(0, 400_000); files = p.parts.map(x => x.name).join(' '); extra = { preview: previewOf(p), files: p.parts.some(x => !x.inline && !/^text\/calendar/.test(x.mime)) }; invite = invites.read(p); }); } catch { /* unreadable mail is still findable by its headers */ }
      }
      if (invite) invites.arrived(store.message(r.id)!, invite);
      docs.push({ id: r.id as number, subject: r.subject as string, sender: `${r.from_name} ${r.from_addr}`, recipients: to, body, files });
      done.push({ id: r.id, state: body ? 2 : 1, hash: r.content_hash, ...extra });
      await tick();
    }
    if (stopping) return false;
    store.search.add(docs);
    // Only if its content is still what was just indexed; otherwise it goes round again.
    store.db.tx(() => { for (const d of done) { store.db.run('UPDATE messages SET index_state=? WHERE id=? AND content_hash IS ?', d.state, d.id, d.hash); if (d.preview !== undefined) store.setDerived(d.id, { preview: d.preview, hasAttachments: d.files }); } });
    const f = [...new Set(store.messages(done.filter(d => d.preview).map(d => d.id)).map(m => m.folderId))];
    if (f.length) store.onChange({ messages: f });
    return true;
  }
  async function backup() {
    const r = await store.backup(runVerify);
    if (r === 'damaged') damaged(Object.assign(new Error('damaged'), { errcode: 11 }));
    if (r === 'ok') {
      store.vault.checked();
      if (store.kv('forget')) { store.vault.forgetOlder(); store.setKv('forget', null); }
    }
    o.emit({ type: 'health' });
    return r;
  }
  /** What a removed account leaves in the search index, the backups and the index's free space. If it can't be done now, the next backup does it. */
  async function forget() { await store.search.compact(halt.signal); if (!stopping) await backup(); }
  const grouping = () => ({ ready: store.grouping.ready, share: Math.floor(store.grouping.share * 100) / 100 });
  let gathering = false, told = '';
  /** Goes on putting conversations together, or clearing up after them. It rests about as long as it worked, so at least half of the time is for everything else. first: how long it may take before it first rests. */
  async function gather(first?: number) {
    if (gathering) return; gathering = true;
    try {
      for (let ms = first, more = true; more && !stopping; ms = undefined) {
        const began = performance.now(), { ready } = store.grouping; more = store.gather(ms);
        if (ready !== store.grouping.ready) store.onChange({ conversations: store.folders().map(f => f.id) });
        const now = grouping(); if (JSON.stringify(now) !== told) { told = JSON.stringify(now); o.emit({ type: 'grouping', ...now }); }
        if (more) await tick(Math.max(10, performance.now() - began));
      }
    } finally { gathering = false; }
  }
  /** Encrypt what is left from before there was a key, a little at a time: at least half of the time is for everything else. */
  async function protect() {
    const { key } = store.vault; if (!key || store.vault.restored || checking) return;
    let began = performance.now(), done = 0; const rest = async () => { await tick(Math.max(5, performance.now() - began)); began = performance.now(); return !stopping; };
    // One that can't be done now is no reason to leave the others as they are.
    let wrong: unknown = null; const each = async (fn: () => Promise<boolean>) => { if (stopping) return; try { if (await fn()) { done++; o.emit({ type: 'health' }); } } catch (e) { if (!isStorage(e)) throw e; wrong ??= e; } };
    // The old backups first: each of them has the whole list of messages.
    await each(async () => store.vault.exposed.length > 0 && await backup() === 'ok');
    for (const n of store.content.exposed()) await each(() => store.content.seal(n, rest));
    for (const f of store.vault.leftOpen()) await each(async () => { await sealFile(f, key, async () => { await rest(); }); return true; });
    if (stopping) return;
    if (wrong) store.vault.note('problem', `Some of your mail could not be encrypted yet. ${trouble(wrong)}`);
    else if (done && !unprotected()) store.vault.note('ok', 'All the mail that Outlookout keeps on this computer is encrypted now.');
    if (done) o.emit({ type: 'health' });
  }
  const unprotected = () => store.vault.exposed.length + store.content.exposed().length + store.vault.leftOpen().length;
  function keyStatus(): KeyStatus {
    const { key, later } = store.vault, { ring } = o, left = key ? unprotected() : 0;
    // Sample mailboxes are kept like mail that no server has.
    const local = o.demo ? [] : store.accounts().filter(a => a.kind === 'local' && !isShared(a)).map(a => a.id), alone = store.folders().filter(f => local.includes(f.accountId)).reduce((n, f) => n + f.total, 0);
    return { state: key ? left ? 'going' : 'on' : ring?.key ? 'next' : 'off', why: (key ? null : later ?? ring?.why) ?? undefined, left, kept: ring?.kept ?? null, alone, changed: ring?.replaced || undefined };
  }
  function begin() {
    if (o.key) every(10 * 60_000, protect, 15_000);
    if (o.ring) every(24 * HOUR, () => o.ring!.refresh(), 60_000);
    every(1500, async () => { while (!stopping && await indexSome()) await tick(5); }, 500);
    every(60_000, gather, 2000);
    every(HOUR, async () => { if (Date.now() - (store.vault.backups()[0]?.at ?? 0) > 6 * HOUR && store.stats().messages) await backup(); }, 3 * 60_000);
    every(24 * HOUR, () => store.tidy(), 20 * 60_000);
    every(60_000, async () => {
      store.diary.save(); store.alive();
      await store.watchFiles();
      if (!store.vault.restored && store.strangers().length) await (mending = putBack(() => {}).then(() => {}, e => { if (!isStorage(e)) throw e; }));
    }, 3000);
    every(15_000, remind, 3000);
    every(60_000, () => replies.look(), 1500);
    void store.finishRemovals().then(async () => { if (store.kv('forget')) await forget(); }).catch(fatal);
    void store.finishLabels().catch(fatal);
    void (async () => { for (const id of leftovers) if (!stopping && composer.unfinished().includes(id)) await composer.close(id).catch(fatal); })();
    if (!o.demo) manager.start();
    // Sample mailboxes have no server, so sending just files the message.
    else every(1000, () => {
      for (const x of store.due()) {
        const id = x.message_id as number, sent = store.role(x.account_id, 'sent').id, from = store.message(id)!.folderId, e = JSON.parse(x.envelope);
        store.db.tx(() => { store.db.run('DELETE FROM outbox WHERE message_id=?', id); store.db.run('UPDATE messages SET folder_id=?, received=? WHERE id=?', sent, Date.now(), id); });
        store.relabel([id]);
        if (e.sourceId && e.mode !== 'new') store.setAnswered(e.sourceId, e.mode === 'forward' ? 'forwarded' : 'answered');
        store.onChange({ messages: [from, sent], folders: true });
      }
    });
  }

  const closing = new Set<Promise<void>>();
  let mending: Promise<void> | null = null;
  const putBack = (progress: (n: number) => void) => store.reconcile(raw => store.careful.read(sha256(raw), () => summarize(raw)), { signal: halt.signal, progress });
  async function mend() {
    await tick(); // the windows hear "ready" first
    const say = (message: string) => o.emit({ type: 'engine', state: 'repairing', message });
    say('Repairing your mailbox. Your mail is safe, and you can carry on meanwhile.');
    let begun = false;
    for (let last = 0, waits = 0; !stopping; waits++) {
      try {
        await putBack(n => { if (Date.now() - last > 1000) { last = Date.now(); store.onChange({ folders: true, messages: store.folders().map(f => f.id) }); say(`Repairing your mailbox: ${n.toLocaleString()} messages put back so far. You can carry on meanwhile.`); } });
        break;
      } catch (e) {
        if (stopping) return;
        if (isDamage(e)) return damaged(e);
        console.error('repair waiting', (e as Error).stack);
        const why = isStorage(e) ? trouble(e) : 'It goes on by itself in a minute.';
        store.vault.note('problem', `Putting your mail back had to wait. ${why}`); say(`Repairing your mailbox had to wait. ${why}`);
        // One file that can't be opened is no reason to go without new mail. What it holds is matched up when it can be.
        if (!begun) { begun = true; begin(); }
        await Promise.race([tick(60_000 * Math.min(2 ** waits, 15)), new Promise(r => halt.signal.addEventListener('abort', r, { once: true }))]);
      }
    }
    if (stopping) return;
    o.emit({ type: 'engine', state: 'ready' });
    if (!begun) begin();
  }

  async function status(): Promise<HealthStatus> {
    const s = store.stats(), files = store.content.sizes();
    return { dataDir: o.dataDir, ...s, contentBytes: files.reduce((n, f) => n + f.bytes, 0), contentFiles: files, backups: store.vault.backups(), lastCheck: store.vault.lastCheck, checking, events: store.vault.events };
  }
  /** Take something from a message. Null while it isn't here yet. Everything done with its contents happens in here, so one that brings the engine down is known by name. */
  const parsed = async <T>(id: number, take: (p: Parsed) => T | Promise<T>): Promise<T | null> => {
    const draft = composer.preview(id); if (draft) return take(draft);
    const raw = store.raw(id), hash = store.message(id)?.content?.hash;
    return raw && hash ? store.careful.read(hash, async () => take(await parseMail(raw, hash))) : null;
  };
  const need = async <T>(id: number, take: (p: Parsed) => T | Promise<T>): Promise<T> => {
    let r: { v: T } | null = null; await parsed(id, async p => { r = { v: await take(p) }; });
    if (!r) throw new Error('This message is still downloading. Try again in a moment.');
    return (r as { v: T }).v;
  };
  /** What is opened is brought up to date at once, and then kept so. */
  const look = (q: MessageQuery) => {
    if (typeof q.folder !== 'number' || store.viewed[0]?.id === q.folder) return;
    const f = store.db.get<Row>('SELECT account_id a, synced_at at FROM folders WHERE id=?', q.folder);
    if (f) store.view(q.folder);
    if (f && Date.now() - (f.at ?? 0) > 20_000 && store.account(f.a).kind === 'graph') manager.wake('quick', f.a);
  };
  /** Of messages picked together some may never have been opened, so they may still have to come from the server. */
  const arrived = async (ids: number[]) => {
    const asked = new Set<number>();
    for (const end = Date.now() + 30_000; ; await tick(100)) {
      const missing = store.messages(ids).filter(m => m.bodyState === 0 && m.remoteId); if (!missing.length) return;
      if (stopping || Date.now() > end || missing.some(m => /^(offline|auth|error)$/.test(manager.status(m.accountId).state))) throw new Error(`${missing.length === 1 ? 'One of these messages hasn\'t' : `${missing.length} of these messages haven't`} been downloaded yet. Check your connection, then try again.`);
      if (!missing.some(m => asked.has(m.id))) for (const m of missing.slice(0, 20).reverse()) { asked.add(m.id); manager.fetchSoon(m.accountId, m.id); }
    }
  };
  const searching = <T>(q: MessageQuery, fn: () => T): T => q.search?.trim() ? store.search.guard(fn) : fn();

  let browser = new AbortController();
  /** One at a time: starting again gives up on the one before. */
  const signingIn = () => { browser.abort(new Error('Signing in was started again.')); browser = new AbortController(); return AbortSignal.any([browser.signal, AbortSignal.timeout(5 * 60_000)]); };

  /**
   * What to ask for when somebody signs in again: everything they have allowed before too, or it would be lost. Except what shared
   * mailboxes need, unless it is for one of those: an organisation may have taken that back, and then the whole sign-in would be
   * refused. If it is still allowed, the shared mailboxes get it back by themselves.
   */
  const wanted = async (id: string, shared = false) => [...new Set([...graphScopes(store.account(id).email).split(' '), ...((await manager.secrets(id).secret().catch(() => ({} as Secret))).scopes ?? '').split(' ').filter(s => s && !PERMISSIONS.shared.includes(s)), ...(shared ? PERMISSIONS.shared : [])])].join(' ');

  const shown = (a: Omit<Account, 'status'>): Account => { const calendar = store.calendarOf(a); return { ...a, status: manager.status(a.id), ...(calendar ? { calendar } : {}) }; };
  /** The address of a new account mustn't be here already. */
  const unused = (email: string) => {
    const had = store.accounts().find(a => a.email.toLowerCase() === email.toLowerCase());
    if (had) throw new Error(isShared(had) ? `${had.email} is open already as a shared mailbox. Remove that first if you want to sign in to it.` : 'That account is already set up.');
  };

  const api: Handlers<EngineApi> = {
    'accounts.list': () => store.accounts().map(shown),
    'accounts.detect': async email => {
      const d = await detect(email);
      if ((d.kind !== 'microsoft' && d.kind !== 'google') || appId(d.kind)) return d;
      // Google also takes a password made for one app. Microsoft takes no passwords at all.
      return d.kind === 'google' ? { ...d, kind: 'imap', config: { ...d.config, auth: 'password' } } : { ...d, needsId: true };
    },
    'accounts.addImap': async input => {
      const email = input.email.trim();
      unused(email);
      await checkLogin(input.config, input.password);
      const id = store.addAccount({ kind: 'imap', email, name: input.name.trim() || email, config: { ...input.config, auth: 'password' }, secret: await o.encrypt(JSON.stringify({ password: input.password } satisfies Secret)) });
      manager.add(id);
      return shown(store.account(id));
    },
    'accounts.addOAuth': async ({ provider, email, name }) => {
      const app = oauth(provider);
      const r = await signIn({ ...app, scopes: provider === 'microsoft' ? graphScopes(email) : GOOGLE_SCOPES, loginHint: email, openUrl: o.openUrl, signal: signingIn() });
      unused(r.email);
      const secret = await o.encrypt(JSON.stringify(r.secret));
      const google = { auth: 'google' as const, imap: { host: 'imap.gmail.com', port: 993, security: 'tls' as const, username: r.email }, smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' as const, username: r.email } };
      const id = store.addAccount({ kind: provider === 'microsoft' ? 'graph' : 'imap', email: r.email, name: name || r.name || r.email, config: provider === 'microsoft' ? { auth: 'microsoft' } : google, secret });
      manager.add(id);
      return shown(store.account(id));
    },
    'accounts.reauth': async (id, password) => {
      const shared = isShared(store.account(id)), a = store.account(store.account(id).config.sharedFrom ?? id); id = a.id; // a shared mailbox is opened with somebody's own sign-in
      if (a.kind === 'imap' && (a.config.auth ?? 'password') === 'password') {
        if (!password) throw new Error('Enter your password.');
        await checkLogin(a.config, password);
        store.updateAccount(id, { secret: await o.encrypt(JSON.stringify({ password } satisfies Secret)) });
      } else {
        const provider = a.kind === 'graph' || a.config.auth === 'microsoft' ? 'microsoft' as const : 'google' as const;
        const r = await signIn({ ...oauth(provider), scopes: a.kind === 'graph' ? await wanted(id, shared) : provider === 'google' ? GOOGLE_SCOPES : MICROSOFT_MAIL_SCOPES, loginHint: a.email, openUrl: o.openUrl, signal: signingIn() });
        if (r.email.toLowerCase() !== a.email.toLowerCase()) throw new Error(`You signed in as ${r.email}, but this account is ${a.email}.`);
        store.updateAccount(id, { secret: await o.encrypt(JSON.stringify(r.secret)) });
      }
      manager.signedIn(id); directory.forget(id);
    },
    'accounts.can': async (id, what) => {
      if (what === 'directory' && directory.isInvented(id)) return 'yes';
      const a = store.account(id); if (what === 'replies' && replies.here(a)) return 'yes';
      if (o.demo && what === 'shared') return opensShared(a) ? 'yes' : 'no';
      if (a.kind !== 'graph' || (what !== 'replies' && isPersonal(a.email)) || (what !== 'directory' && isShared(a))) return 'no'; // Microsoft lets nobody but an administrator set another mailbox's replies
      if (!await widen(manager.secrets(id), microsoft(), PERMISSIONS[what])) return 'ask';
      if (what === 'directory') directory.allowed(id);
      return 'yes';
    },
    'accounts.allow': async (id, what) => {
      const a = store.account(store.account(id).config.sharedFrom ?? id), asked = [...new Set([...(await wanted(a.id)).split(' '), ...PERMISSIONS[what]])].join(' ');
      const r = await signIn({ ...oauth('microsoft'), scopes: asked, loginHint: a.email, openUrl: o.openUrl, signal: signingIn() });
      if (r.email.toLowerCase() !== a.email.toLowerCase()) throw new Error(`You signed in as ${r.email}, but this account is ${a.email}.`);
      store.updateAccount(a.id, { secret: await o.encrypt(JSON.stringify(r.secret)) });
      manager.signedIn(a.id); directory.forget(a.id);
      if (!covers(r.secret, microsoft(), PERMISSIONS[what])) throw new Error('Microsoft didn\'t give Outlookout that permission. Your organisation may not allow it. Ask your IT admin.');
    },
    'accounts.addShared': async (id, address, name) => {
      const typed = address.trim(), check = (email: string) => mayOpen(store.account(id), email, store.accounts()), add = (kind: 'graph' | 'local', m: { email: string; name: string }) => store.addAccount({ kind, email: m.email, name: name?.trim() || m.name, config: { sharedFrom: id, sharedName: m.name } });
      check(typed);
      if (o.demo) return shown(store.account(await (await import('./demo.ts')).openSample(store, typed, m => add('local', m))));
      const signal = signingIn();
      if (!await widen(manager.secrets(id), microsoft(), PERMISSIONS.shared)) throw new Error('Microsoft needs your permission first before Outlookout can open shared mailboxes.');
      const m = await openShared(mailbox => new GraphHttp({ ...manager.secrets(id), signal: AbortSignal.any([halt.signal, signal]) }, { ...o.graph, clientId: oauth('microsoft').clientId, mailbox }), typed).catch(e => { signal.throwIfAborted(); throw e; });
      signal.throwIfAborted(); check(m.email); // a lot can have happened meanwhile
      const made = add('graph', m); manager.add(made);
      return shown(store.account(made));
    },
    'accounts.cancelSignIn': () => browser.abort(new Error('Signing in was cancelled.')),
    'accounts.update': (id, p) => store.updateAccount(id, { name: p.name?.trim() || undefined, position: p.position }),
    'accounts.remove': async id => {
      const a = store.account(id); if (a.kind === 'local' && !isShared(a)) throw new Error('Mail stored on this computer can\'t be removed as an account.');
      const all = [id, ...store.accounts().filter(x => x.config.sharedFrom === id).map(x => x.id)]; // nothing else can open those
      await Promise.all(all.map(x => manager.remove(x))); for (const k of graphs.keys()) if (all.includes(k.split(' ')[0]!)) graphs.delete(k);
      directory.forget(id); await store.removeAccount(id); void forget().catch(fatal);
    },
    'accounts.unsaved': async id => { await composer.queued(); return store.unsaved(id, composer.unsaved()); },

    'folders.list': () => store.folders().map(({ id, accountId, parentId, name, role, total, unread, favorite, position }) => ({ id, accountId, parentId, name, role, total, unread, favorite, position, ...(role === 'trash' && store.flatTrash(accountId) ? { flat: true } : {}) })),
    'folders.create': (a, p, n) => store.createFolder(a, p, n), 'folders.rename': (id, n) => store.renameFolder(id, n), 'folders.move': (id, p) => store.moveFolder(id, p), 'folders.delete': id => store.deleteFolder(id),
    'folders.favorite': (id, on) => store.setFavorite(id, on), 'folders.markAllRead': id => store.markAllRead(id), 'folders.empty': id => store.emptyFolder(id),

    'messages.layout': q => { look(q); return searching(q, () => ({ ...store.layout(q), version: versionOf(q) })); }, 'messages.version': versionOf, 'messages.folders': ids => store.foldersOf(ids),
    'messages.page': (q, off, n) => searching(q, () => store.page(q, off, n)),
    'messages.locate': (q, id, head) => searching(q, () => store.locate(q, id, head)),
    'messages.ids': (q, off, n) => searching(q, () => store.ids(q, off, n)),
    'messages.between': (q, from, to) => searching(q, () => { const [a, b] = [from, to].map(x => store.locate(q, x.id, x.head)) as [number, number]; return a < 0 || b < 0 ? [] : store.ids(q, Math.min(a, b), Math.abs(a - b) + 1); }), 'messages.still': (q, ids) => store.still(q, ids),
    'messages.rows': ids => store.rows(ids), 'messages.grouping': grouping,
    'messages.get': async id => {
      const m = store.message(id); if (!m) return null;
      const r = store.recipients(id), ob = store.db.get<Row>("SELECT state, error, send_after, json_extract(envelope,'$.unclear') unclear FROM outbox WHERE message_id=?", id);
      let p: Pick<MessageDetail, 'attachments' | 'hasRemoteImages' | 'invite'> | null = null, error: string | null = null;
      if (m.bodyState === 1) try {
        p = await parsed(id, p => {
          const i = invites.read(p), invite = i && { ...i.info, ...(invites.arrived(m, i), invites.state(m, i)) };
          return { invite, hasRemoteImages: hasRemoteImages(p), attachments: p.parts.map((x, index) => ({ index, name: x.name, mime: x.mime, size: x.size, inline: x.inline || (invite !== null && /^text\/calendar/i.test(x.mime)), blocked: BLOCKED.test(x.name) })) };
        });
      } catch (e) { if (isDamage(e)) throw e; error = (e as Error).message; }
      const trying = m.bodyState !== 1 && m.remoteId !== null && manager.fetchSoon(m.accountId, id), why = error ?? store.db.get<Row>('SELECT body_error e FROM messages WHERE id=?', id)?.e ?? undefined;
      const { remoteId: _r, uid: _u, messageId: _m, bodyState: _b, content: _c, ...row } = m;
      return { ...row, toList: r.to, ccList: r.cc, bccList: r.bcc, replyTo: r.replyTo, attachments: [], hasRemoteImages: false, invite: null, ...p,
        body: p ? 'ready' : error || m.bodyState === 2 || why && !trying ? 'unavailable' : 'pending', bodyError: why, onlyHere: store.onlyHere(id),
        outbox: ob ? { state: ob.state, error: ob.error ?? undefined, sendAfter: ob.send_after, sendAt: row.sendAt, unclear: !!ob.unclear } : undefined } satisfies MessageDetail;
    },
    'messages.setRead': (ids, v, quiet) => store.setRead(ids, v, !quiet), 'messages.setFlag': (ids, f, when) => store.setFlag(ids, f, when), 'messages.setCategories': (ids, c) => store.setCategoriesOf(ids, c), 'messages.categorize': (ids, n) => store.categorize(ids, n),
    'messages.move': (ids, f) => store.move(ids, f), 'messages.copy': (ids, f) => store.copy(ids, f), 'messages.archive': ids => store.archive(ids), 'messages.junk': (ids, j) => store.junk(ids, j), 'messages.delete': (ids, p) => store.remove(ids, p),
    'messages.undoable': () => store.undoable(), 'messages.undo': id => store.undo(id),
    'messages.source': async id => { const raw = store.raw(id); if (!raw) throw new Error('This message is still downloading. Try again in a moment.'); return raw.toString('utf8').slice(0, 5e6); },

    'compose.create': async i => { if (i.attach) await arrived(i.attach); return composer.create(i); }, 'compose.load': id => composer.load(id), 'compose.save': d => composer.save(d), 'compose.attach': (id, f) => composer.attach(id, f), 'compose.detach': (id, f) => composer.detach(id, f), 'compose.file': (id, f) => composer.attached(id, f),
    'compose.send': (id, at) => composer.send(id, at), 'compose.reschedule': (id, at) => composer.reschedule(id, at), 'compose.recall': id => composer.recall(id), 'compose.close': id => { const p: Promise<void> = composer.close(id).catch(fatal).finally(() => closing.delete(p)); closing.add(p); }, 'compose.discard': id => composer.discard(id),
    'compose.retry': id => { store.db.run("UPDATE outbox SET state='queued', error=NULL, attempts=0, send_after=?, envelope=json_remove(envelope,'$.sendAt') WHERE message_id=? AND state<>'sending'", Date.now(), id); store.onChange({ body: id }); },
    'outbox.unsent': async () => { await composer.queued(); return store.unsent(); }, 'outbox.sendNow': () => store.sendNow(),

    'attachments.read': async (id, i) => { const p = await need(id, p => p.parts[i]); if (!p) throw new Error('That attachment could not be found.'); return { name: p.name, mime: p.mime, data: p.data }; },
    'body.html': (id, opts) => need(id, p => {
      const who = (a: { name: string; address: string }[]) => a.map(x => esc(x.name ? `${x.name} <${x.address}>` : x.address)).join('; ');
      const header = opts.print ? `<div class="lk-head"><h1>${esc(p.subject || '(no subject)')}</h1><b>From:</b> ${who([p.from])}<br><b>Sent:</b> ${esc(new Date(store.message(id)!.received).toLocaleString())}<br><b>To:</b> ${who(p.to)}${p.cc.length ? `<br><b>Cc:</b> ${who(p.cc)}` : ''}</div>` : undefined;
      return bodyDocument(p, id, { ...opts, header });
    }),
    'body.print': async ids => { await arrived(ids); const docs: string[] = []; for (const id of ids) docs.push(await api['body.html'](id, { print: true })); return together(docs); },
    'body.part': async (id, cid) => { const f = composer.file(id, cid); if (f) return f; const p = await parsed(id, p => p.parts.find(x => x.cid === cid)); return p ? { mime: p.mime, data: p.data } : null; },

    'contacts.list': s => pim.contacts(s), 'contacts.save': c => pim.saveContact(c), 'contacts.delete': id => pim.deleteContact(id), 'contacts.suggest': p => pim.suggest(p),
    'directory.search': (text, id) => directory.search(text, id), 'directory.person': address => directory.person(address),
    'replies.get': id => replies.get(id), 'replies.set': (id, r, seen) => replies.set(id, r, seen), 'replies.known': id => replies.known(id), 'replies.on': () => replies.on(),
    'groups.list': () => pim.groups(), 'groups.save': g => pim.saveGroup(g), 'groups.delete': id => pim.deleteGroup(id),
    'events.range': (a, b) => pim.events(a, b), 'events.get': id => pim.getEvent(id), 'events.series': (id, following) => pim.eventSeries(id, following), 'events.search': text => pim.searchEvents(text),
    'events.save': (e, part) => pim.saveEvent(e, part), 'events.delete': (id, part) => pim.deleteEvent(id, part), 'events.restore': id => pim.restoreEvent(id), 'events.respond': (id, answer) => invites.answerEvent(id, answer),
    'invites.respond': async (messageId, answer) => {
      const m = store.message(messageId)!, i = await need(messageId, p => invites.read(p)); if (!i) throw new Error('This message has no meeting invitation.');
      return invites.answer(m, i, answer);
    },
    'reminders.list': () => reminders.due(Date.now()), 'reminders.snooze': (keys, until) => { reminders.set(keys, until); remind(); }, 'reminders.dismiss': keys => { reminders.set(keys, null); remind(); },
    'tasks.list': () => pim.tasks(), 'tasks.save': t => pim.saveTask(t), 'tasks.delete': id => pim.deleteTask(id),
    'rules.list': () => manager.rules.list(), 'rules.save': r => manager.rules.save(r), 'rules.delete': id => manager.rules.delete(id), 'rules.run': async (id, f) => { await arrived(manager.rules.missing(id, f)); return manager.rules.run(id, f); },
    'categories.list': () => store.categories(), 'categories.save': c => store.setCategories(c),
    'searches.list': () => store.searches(), 'searches.add': s => store.noteSearch(s),
    'settings.get': () => store.settings(), 'settings.set': p => { const s = store.setSettings(p); if (p.conversations) void gather(60).catch(fatal); o.emit({ type: 'settings', settings: s }); return s; },

    'key.status': keyStatus, 'key.show': () => { if (!o.ring?.key) throw new Error('This computer has no key for your mail.'); return o.ring.key.toString(); }, 'key.kept': () => { o.ring?.wasKept(); o.emit({ type: 'health' }); },
    'key.enter': () => { throw new Error('Your mail is already open.'); }, 'key.startOver': () => { throw new Error('Your mail is already open.'); },
    'health.status': status,
    'health.check': async () => {
      if (checking) return status();
      checking = true; o.emit({ type: 'health' });
      try {
        store.careful.forgive();
        const copied = await backup(); if (copied === 'damaged') return await status();
        let bad = 0, unread = ''; const files = store.content.list();
        for (const f of files) try { if (!await store.content.verify(f)) { bad++; await store.repairContent(f); } } catch (e) { if (isDamage(e)) throw e; unread = trouble(e); }
        store.vault.checked();
        await store.completeUnread(raw => store.careful.read(sha256(raw), () => summarize(raw)));
        await store.watchFiles(); const away = store.away();
        if (unread) store.vault.note('problem', `Some mail files could not be checked. ${unread}`);
        else if (away.length) store.vault.note('problem', new ContentAway(away[0]!).message);
        else if (!bad && copied === 'ok') store.vault.note('ok', `Checked ${store.stats().messages.toLocaleString()} messages and everything is in order.`);
      } finally { checking = false; o.emit({ type: 'health' }); }
      return status();
    },
    'health.backup': async () => { if (await backup() === 'ok') store.vault.note('ok', 'Backed up the mail index.'); return status(); },
    'import.start': (k, p) => jobs.startImport(k, p), 'export.start': (f, k, p) => jobs.startExport(f, k, p), 'jobs.cancel': id => jobs.cancel(id),
    'sync.now': id => { manager.wake('full', id); void replies.look(id, true).catch(fatal); },
  };

  return {
    store, manager, api,
    /** Ready to answer when this returns. Anything a restored index is missing is put back while people carry on, and the servers come after that. */
    async start() {
      if (o.demo && !store.kv('demo')) { if (!store.vault.restored) await (await import('./demo.ts')).seedDemo(store); store.setKv('demo', '1'); }
      if (o.demo) { const { COLLEAGUES, PEOPLE } = await import('./demo-content.ts'); directory.invent(domainOf(PEOPLE.me.address), COLLEAGUES); }
      if (store.vault.restored) mending = mend(); else begin();
    },
    async call(method: string, args: unknown[]): Promise<unknown> {
      const fn = Object.hasOwn(api, method) ? (api as Record<string, (...a: unknown[]) => unknown>)[method] : undefined;
      if (!fn) throw new Error(`Unknown request ${method}`);
      try { return await fn(...args); } catch (e) { if (isDamage(e)) damaged(e); throw isStorage(e) ? new Error(trouble(e)) : e; }
    },
    async stop() {
      stopping = true;
      // Mail and automatic replies that are on their way get a moment to arrive. Nothing would try those replies again next time.
      const mail = manager.stop(); await Promise.race([replies.saved(), tick(4000)]); halt.abort();
      await Promise.all([mail, Promise.race([jobs.stop(), tick(3000)]), store.vault.halt(), mending?.catch(() => {}), Promise.race([Promise.all(closing), tick(2000)])]);
      if (timer) clearTimeout(timer);
      store.close();
    },
  };
}
