import type { ConnectionOptions } from 'node:tls';
import { ImapFlow, type ImapFlowOptions, type MailboxObject } from 'imapflow';
import { APP_NAME } from '../../shared/brand.ts';
import type { ServerConfig } from '../../shared/types.ts';
import { ago } from '../clock.ts';
import { MailError } from '../provider.ts';
import { imapProblem, trust } from './imap-errors.ts';
import type { Login } from './smtp.ts';

export const pause = (ms: number, signal?: AbortSignal) => new Promise<void>(r => { if (signal?.aborted) return r(); const t = setTimeout(done, ms); function done() { clearTimeout(t); signal?.removeEventListener('abort', done); r(); } signal?.addEventListener('abort', done); });

/** The largest message Outlookout downloads. No mail provider takes more than 150 MB. */
export const LARGEST = 200 * 2 ** 20;
export function clientOptions(c: ServerConfig, login: Login, tlsOptions?: ConnectionOptions): ImapFlowOptions {
  return {
    host: c.host, port: c.port, secure: c.security === 'tls', doSTARTTLS: c.security === 'tls' ? undefined : c.security === 'starttls',
    auth: login.accessToken ? { user: c.username, accessToken: login.accessToken } : { user: c.username, pass: login.password ?? '' },
    tls: trust(tlsOptions), logger: false, connectionTimeout: 20_000, greetingTimeout: 15_000, disableIMAP4rev2: true,
    // A server may not fill this computer's memory. A line has to hold the numbers of a million messages and more.
    maxLiteralSize: LARGEST, maxLineLength: 32 * 2 ** 20, maxResponseSize: LARGEST + 32 * 2 ** 20,
    clientInfo: { name: APP_NAME, vendor: false, 'support-url': false, os: false, 'os-version': false },
  };
}

export interface LineOptions { config: ServerConfig; login: () => Promise<Login>; tlsOptions?: ConnectionOptions; idleMs: number; quietMs: number; onChange?: (path: string, what: 'mail' | 'gone' | 'flags') => void }
export interface Opened { c: ImapFlow; box: MailboxObject; /** Whether the folder was opened just now, so its counts are fresh. */ fresh: boolean }

/** One connection to the server, opened when first needed and again whenever it breaks. */
export class Line {
  /** Kept out of paths: every path used here comes from the server's own list and is already complete. */
  prefix = ''; delimiter = '/';
  private o: LineOptions;
  private client: ImapFlow | null = null;
  private opening: Promise<ImapFlow> | null = null;
  private used = 0;
  private stopped = false;
  /** The last answer other than OK. imapflow reports most refusals as a bare `false`. */
  private refusal: unknown = null;
  constructor(o: LineOptions) { this.o = o; }

  get live(): ImapFlow | null { return this.client?.usable ? this.client : null; }
  problem(e: unknown): MailError { return imapProblem(e, this.o.config.host, this.o.config.port); }

  /** ask: check that it still works even if it was used a moment ago. */
  async get(ask = false): Promise<ImapFlow> {
    if (this.stopped) throw new MailError('offline', 'Stopping');
    const c = this.live;
    // A connection that died while the computer slept or changed networks looks fine until it is used, so ask first.
    if (c && (ask || ago(this.used) > 15_000)) {
      const enough = new AbortController();
      let answered = false;
      await Promise.race([c.noop().then(() => { answered = c.usable; }), pause(10_000, enough.signal)]);
      enough.abort();
      if (answered) this.heard(); else c.close();
    }
    return this.live ?? await (this.opening ??= this.connect().finally(() => { this.opening = null; }));
  }
  /** The server answered just now, so the connection is known to work. */
  heard() { this.used = Date.now(); }
  private async connect(): Promise<ImapFlow> {
    const quiet = () => {}, log = { debug: quiet, info: quiet, error: quiet, isLevelEnabled: (l: string) => l === 'warn', warn: (x: { err?: { responseStatus?: string } }) => { if (x?.err?.responseStatus) this.refusal = x.err; } };
    // socketTimeout also makes imapflow check an idle connection this often, so one that died silently is noticed.
    const c = new ImapFlow({ ...clientOptions(this.o.config, await this.o.login(), this.o.tlsOptions), logger: log, disableAutoIdle: true, qresync: true, maxIdleTime: this.o.idleMs, socketTimeout: this.o.quietMs });
    c.on('error', quiet); // 'close' always follows
    c.on('exists', e => { if (e.count > e.prevCount) this.o.onChange?.(e.path, 'mail'); });
    c.on('expunge', e => { if (!e.earlier) this.o.onChange?.(e.path, 'gone'); });
    c.on('flags', e => this.o.onChange?.(e.path, 'flags'));
    this.client = c;
    try { await c.connect(); } catch (e) { c.close(); throw this.problem(e); }
    if (this.stopped) { c.close(); throw new MailError('offline', 'Stopping'); }
    this.prefix = c.namespace?.prefix ?? ''; this.delimiter = c.namespace?.delimiter || '/';
    c.namespace = { prefix: '', delimiter: c.namespace?.delimiter };
    this.heard();
    return c;
  }
  /** Open a folder, or stay in it. again: ask the server for its counts even if it's already open. */
  async open(path: string, o: { again?: boolean; readOnly?: boolean } = {}): Promise<Opened> {
    const c = await this.get();
    if (c.mailbox && c.mailbox.path === path && !o.again) return { c, box: c.mailbox, fresh: false };
    return { c, box: await this.must(c, () => c.mailboxOpen(path, { readOnly: o.readOnly })), fresh: true };
  }
  /** Run a command, turning both thrown errors and imapflow's `false` into a MailError. */
  async must<T>(c: ImapFlow, run: () => Promise<T | false | undefined>): Promise<T> {
    this.refusal = null;
    let r: T | false | undefined;
    try { r = await run(); } catch (e) { throw this.problem(e); }
    if (r === false || r === undefined) throw c.usable ? this.problem(this.refusal ?? { responseStatus: 'NO' }) : this.problem({ code: 'NoConnection' });
    this.heard();
    return r;
  }
  drop() { this.client?.close(); this.client = null; }
  async stop() {
    this.stopped = true;
    const c = this.live;
    if (c && !c.idling) await Promise.race([c.logout().catch(() => {}), pause(400)]);
    this.drop();
  }
}
