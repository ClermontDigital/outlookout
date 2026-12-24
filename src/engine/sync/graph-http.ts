import { MailError, type ErrorKind } from '../provider.ts';
import { covers, freshToken, GRAPH_SCOPES_BEFORE, PERMISSIONS, widen, type OAuthApp, type SecretHolder } from './oauth.ts';

export interface GraphOptions {
  clientId: string; baseUrl?: string;
  /** The address of a mailbox other than the person's own, which they have been let into. Everything asked about /me is then asked about that. */
  mailbox?: string; fetch?: typeof fetch; /** For tests. */ endpoints?: OAuthApp['endpoints'];
}
export interface Reply { status: number; headers: Headers; body: any }
export interface Call { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; body?: unknown; prefer?: string }
interface Options {
  /** JSON, or base64 text for MIME. */
  body?: unknown; mime?: string; prefer?: string; headers?: Record<string, string>; raw?: boolean; timeout?: number;
  /** Doing this twice would show, so if it's unclear whether it happened, say so instead of repeating it. */
  once?: boolean;
  /** About the person's own mailbox, also where everything else is about a shared one. */
  own?: boolean;
}

const PARALLEL = 4, TRIES = 6, FAULT_TRIES = 3, LONGEST_WAIT = 60_000; // Outlook allows four requests at a time per mailbox
export const IMMUTABLE = 'IdType="ImmutableId"';

export class GraphError extends MailError {
  status: number; code: string; uncertain: boolean;
  constructor(kind: ErrorKind, message: string, o: { status?: number; code?: string; retryAfter?: number; uncertain?: boolean; detail?: unknown } = {}) {
    super(kind, message, o.retryAfter);
    this.status = o.status ?? 0; this.code = o.code ?? ''; this.uncertain = o.uncertain ?? false;
    if (o.detail) this.cause = o.detail;
  }
}
/** The most specific code in an error reply. */
const codes = (body: any): string[] => { const out: string[] = []; for (let e = body?.error; e && out.length < 6; e = e.innerError ?? e.innererror) if (typeof e.code === 'string') out.push(e.code); return out; };
export function toError(r: { status: number; headers: Headers; body: any }): GraphError {
  const all = codes(r.body), code = all.at(-1) ?? '', has = (re: RegExp) => all.some(c => re.test(c));
  const make = (kind: ErrorKind, message: string) => new GraphError(kind, message, { status: r.status, code: all.find(c => /^Error|^sync|^resync/i.test(c)) ?? code, retryAfter: wait(r.headers), detail: r.body?.error?.message });
  if (has(/quotaexceeded|MailboxStoreFull/i) || r.status === 507) return make('rejected', 'Your Microsoft 365 mailbox is full. Delete some mail, or ask your IT admin for more space.');
  if (has(/MessageSizeExceeded|AttachmentSize/i) || r.status === 413) return make('rejected', 'This is larger than your organisation\'s mail server allows. Try sending a link to the files instead.');
  if (has(/SubmissionQuota|SendAsDenied|ErrorAccessDenied.*Send/i)) return make('rejected', has(/SubmissionQuota/i) ? 'You\'ve reached the number of messages your organisation lets you send for now. Try again later.' : 'You don\'t have permission to send from that address.');
  if (has(/InvalidRecipients/i)) return make('rejected', 'One of the addresses isn\'t valid. Check who the message is going to.');
  if (r.status === 401 || (r.status === 403 && /insufficient_claims|claims=/.test(`${r.headers.get('www-authenticate')} ${JSON.stringify(r.body)}`))) return make('auth', 'Please sign in to Microsoft 365 again.');
  if (has(/MailboxNotEnabledForRESTAPI|MailboxNotSupportedForRESTAPI/i)) return make('rejected', 'This account doesn\'t have a Microsoft 365 mailbox that Outlookout can use.');
  if (r.status === 403) return make('rejected', 'Microsoft 365 didn\'t allow that. Your organisation may have limited what Outlookout can do.');
  if (r.status === 404 || r.status === 410) return make('gone', 'That is no longer on the server.');
  if (r.status === 409 || r.status === 412 || r.status === 423 || r.status === 429 || (r.status >= 500 && r.status !== 501)) return make('retry', 'Microsoft 365 is busy. Trying again shortly.');
  return make('rejected', `Microsoft 365 refused that change. (${code || r.status})`);
}
function wait(h: Headers): number | undefined {
  const v = h.get('retry-after'); if (!v) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) * 1000 : Date.parse(v) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}
const backoff = (n: number) => Math.min(1000 * 2 ** n, 30_000) * (0.5 + Math.random() / 2);
export const busy = (status: number) => status === 429 || status === 503 || status === 504;
export const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((yes, no) => {
  if (signal.aborted) return no(signal.reason);
  const stop = () => { clearTimeout(t); no(signal.reason); }, t = setTimeout(() => { signal.removeEventListener('abort', stop); yes(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});
/** Failures that happen before anything has been sent. */
const UNSENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID']);

/** Requests to Microsoft Graph for one mailbox: signs them, spaces them out, and waits when asked to. */
export class GraphHttp {
  readonly base: string;
  readonly signal: AbortSignal;
  private ctx: SecretHolder;
  private app: OAuthApp;
  /** The address of the shared mailbox this is about, if it is about one. */
  readonly mailbox: string | null;
  private fetch: typeof fetch;
  private stopper = new AbortController();
  private running = 0;
  private line: (() => void)[] = [];
  private quietUntil = 0;

  constructor(ctx: SecretHolder & { signal: AbortSignal }, o: GraphOptions) {
    this.ctx = ctx; this.fetch = o.fetch ?? fetch;
    this.base = (o.baseUrl ?? 'https://graph.microsoft.com/v1.0').replace(/\/$/, '');
    this.app = { provider: 'microsoft', clientId: o.clientId, scopes: GRAPH_SCOPES_BEFORE, endpoints: o.endpoints }; this.mailbox = o.mailbox ?? null;
    this.signal = AbortSignal.any([ctx.signal, this.stopper.signal]);
  }
  close() { this.stopper.abort(new MailError('offline', 'Stopping')); }

  private at(url: string) { return this.mailbox ? url.replace(/^\/me(?=[/?]|$)/, `/users/${encodeURIComponent(this.mailbox)}`) : url; }
  /** The whole address of something, as the server would give it. */
  address(url: string) { return this.base + this.at(url); }

  /**
   * Resolves if a shared mailbox is still open to us. That can end at any moment, and then everything in it answers as if it had
   * been deleted or were forbidden. So no such answer is believed until the mailbox itself has been asked, and it is asked for once more.
   */
  async open(): Promise<void> {
    try { await this.request('GET', '/me/mailFolders?$top=1&$select=id', {}); }
    catch (e) {
      if (!(e instanceof GraphError) || !['gone', 'rejected'].includes(e.kind)) throw e;
      const o = { status: e.status, code: e.code, detail: e.cause };
      // The permission may have been taken back, and given again since. Asking for it bothers nobody.
      const could = covers(await this.ctx.secret(), this.app, PERMISSIONS.shared);
      if (!could && await widen(this.ctx, this.app, PERMISSIONS.shared)) return this.open();
      if (!could) throw new GraphError('auth', `Outlookout needs your permission again to open ${this.mailbox}.`, o);
      throw new GraphError('closed', `You no longer have access to ${this.mailbox}. Ask your IT admin to give you Full Access to it. The mail that is already here stays, and so do your changes.`, o);
    }
  }
  private doubtful(status: number) { return this.mailbox !== null && (status === 403 || status === 404 || status === 410); }

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= PARALLEL) await new Promise<void>(r => this.line.push(r)); else this.running++;
    try { return await fn(); } finally { const next = this.line.shift(); if (next) next(); else this.running--; }
  }
  private halted() { return new GraphError('offline', 'Stopping'); }

  /** One request, repeated through throttling, expired sign-ins and brief outages. Resolves for 2xx only. */
  async call(method: string, url: string, o: Options = {}): Promise<Reply> {
    try { return await this.request(method, url, o); }
    catch (e) {
      if (o.own || !(e instanceof GraphError) || e.kind === 'auth' || !this.doubtful(e.status)) throw e;
      await this.open();
      if (o.once) throw e;
      return this.request(method, url, o);
    }
  }
  private async request(method: string, url: string, o: Options): Promise<Reply> {
    const full = /^https?:/.test(url) ? url : this.base + (o.own ? url : this.at(url));
    if (URL.parse(full)?.origin !== new URL(this.base).origin) throw new GraphError('rejected', 'Microsoft 365 sent an unexpected address.', { code: 'badLink' });
    const prefer = [IMMUTABLE, o.prefer].filter(Boolean).join(', ');
    let rejected: string | undefined;
    for (let n = 0; ; n++) {
      if (this.signal.aborted) throw this.halted();
      const token = await freshToken(this.ctx, this.app, rejected);
      const r = await this.attempt(method, full, { ...o.headers, authorization: `Bearer ${token}`, prefer, ...(o.mime !== undefined ? { 'content-type': 'text/plain' } : o.body !== undefined ? { 'content-type': 'application/json' } : {}) }, o.mime ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined), o, n);
      if (!r) continue;
      if (r.status < 300) return r;
      if (r.status === 401 && rejected === undefined) { rejected = token; continue; }
      const err = toError(r);
      if (!await this.again(r.status, err, n, method === 'GET' || !o.once)) throw err;
    }
  }
  /** Wait and return true if it's worth another go. */
  private async again(status: number, err: GraphError, n: number, safe: boolean): Promise<boolean> {
    if (!safe && status >= 500 && status !== 503) { err.uncertain = true; return false; }
    if (!busy(status) && !(safe && (status === 500 || status === 502)) || n >= (busy(status) ? TRIES : FAULT_TRIES) - 1) return false;
    const ms = err.retryAfter ?? backoff(n);
    if (busy(status)) this.quietUntil = Math.max(this.quietUntil, Date.now() + ms); // it counts requests made meanwhile against us
    if (ms > LONGEST_WAIT) { err.retryAfter = ms; return false; }
    try { await sleep(ms, this.signal); } catch { throw this.halted(); }
    return true;
  }
  /** null: the connection failed in a way worth one more go. */
  private attempt(method: string, url: string, headers: Record<string, string>, body: string | Uint8Array | undefined, o: Options, n: number): Promise<Reply | null> {
    return this.slot(async () => {
      while (this.quietUntil > Date.now()) {
        const ms = this.quietUntil - Date.now();
        if (ms > LONGEST_WAIT) throw new GraphError('retry', 'Microsoft 365 is busy. Trying again shortly.', { retryAfter: ms });
        try { await sleep(ms + 5, this.signal); } catch { throw this.halted(); }
      }
      const limit = AbortSignal.timeout(o.timeout ?? 90_000);
      try {
        const res = await this.fetch(url, { method, headers, body: body as BodyInit | undefined, signal: AbortSignal.any([this.signal, limit]), redirect: 'error' });
        if (o.raw && res.ok) return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
        const text = await res.text();
        let json: any = null;
        if (text) try { json = JSON.parse(text); } catch { if (res.ok) throw new GraphError('offline', 'The internet connection needs signing in to first, or something is blocking Microsoft 365.', { uncertain: o.once }); }
        return { status: res.status, headers: res.headers, body: json };
      } catch (e) {
        if (this.signal.aborted) throw new GraphError('offline', 'Stopping', { uncertain: o.once });
        if (e instanceof MailError) throw e;
        const code = String((e as any)?.cause?.code ?? (e as any)?.code ?? ''), unsent = UNSENT.has(code);
        const safe = method === 'GET' || !o.once || unsent;
        if (safe && !unsent && !limit.aborted && n < 1) return null; // most often a connection that died while the computer slept
        throw new GraphError('offline', limit.aborted ? 'Microsoft 365 is taking too long to answer.' : 'Can\'t reach Microsoft 365. Check your internet connection.', { code, uncertain: !safe });
      }
    });
  }

  async get<T = any>(url: string, o?: Options): Promise<T> { return (await this.call('GET', url, o)).body as T; }
  async post<T = any>(url: string, body?: unknown, o?: Options): Promise<T> { return (await this.call('POST', url, { ...o, body })).body as T; }
  /** Every page of a list. */
  async all<T = any>(url: string, prefer?: string): Promise<T[]> {
    const out: T[] = [];
    for (let next: string | undefined = url; next;) { const r: any = await this.get(next, { prefer }); out.push(...r.value); next = r['@odata.nextLink']; }
    return out;
  }

  /** Up to 20 requests travel together. Each has its own answer, good or bad, in the order asked. */
  async batch(calls: Call[]): Promise<Reply[]> {
    const out: Reply[] = new Array(calls.length), doubted = new Set<number>();
    let todo = calls.map((_, i) => i);
    for (let n = 0; todo.length;) {
      const again: number[] = [], doubts: number[] = []; let pause = 0;
      for (let at = 0; at < todo.length; at += 20) {
        const group = todo.slice(at, at + 20);
        const r = await this.post('/$batch', { requests: group.map(i => { const c = calls[i]!; return { id: String(i), method: c.method, url: this.at(c.url), headers: { Prefer: [IMMUTABLE, c.prefer].filter(Boolean).join(', '), ...(c.body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(c.body !== undefined ? { body: c.body } : {}) }; }) });
        const got = new Map<string, any>(r.responses.map((x: any) => [String(x.id), x]));
        for (const i of group) {
          const x = got.get(String(i)), reply: Reply = { status: x?.status ?? 504, headers: new Headers(x?.headers ?? {}), body: x?.body ?? null };
          if ((busy(reply.status) && n < TRIES - 1) || (calls[i]!.method === 'GET' && (reply.status === 500 || reply.status === 502) && n < FAULT_TRIES - 1)) { again.push(i); pause = Math.max(pause, wait(reply.headers) ?? backoff(n)); }
          else if (this.doubtful(reply.status) && !doubted.has(i)) doubts.push(i); else out[i] = reply;
        }
      }
      if (doubts.length) { await this.open(); for (const i of doubts) { doubted.add(i); again.push(i); } }
      todo = again; n++;
      if (!todo.length) break;
      this.quietUntil = Math.max(this.quietUntil, Date.now() + pause);
      if (pause > LONGEST_WAIT) throw new GraphError('retry', 'Microsoft 365 is busy. Trying again shortly.', { retryAfter: pause });
      try { await sleep(pause, this.signal); } catch { throw this.halted(); }
    }
    return out;
  }

  /** Part of a large attachment, or with no part: never mind the attachment. The address carries its own permission, so the sign-in must not be sent along. */
  async put(url: string, data?: Uint8Array, range = ''): Promise<Reply> {
    for (let n = 0; ; n++) {
      const r = data ? await this.attempt('PUT', url, { 'content-type': 'application/octet-stream', 'content-range': range }, data, { timeout: 5 * 60_000 }, n) : await this.attempt('DELETE', url, {}, undefined, { timeout: 10_000 }, 1);
      if (!r) continue;
      if (r.status < 300) return r;
      // The first try got there and only its answer was lost, so this one is out of turn. If that is wrong, the next part will be refused.
      if (n && (r.status === 400 || r.status === 409 || r.status === 416)) return { ...r, status: 200, body: null };
      const err = toError(r);
      if (!await this.again(r.status, err, n, true)) throw err;
    }
  }
}
