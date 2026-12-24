import type { ConnectionOptions } from 'node:tls';
import { Readable } from 'node:stream';
import SMTPConnection from 'nodemailer/lib/smtp-connection/index.js';
import type { ServerConfig } from '../../shared/types.ts';
import { MailError, type Envelope } from '../provider.ts';
import { networkProblem, passwordHint, trust } from './imap-errors.ts';

export interface Login { password?: string; accessToken?: string }
export interface SmtpOptions { tlsOptions?: ConnectionOptions; signal?: AbortSignal; connectMs?: number; idleMs?: number }
type SmtpError = SMTPConnection.SMTPError & { recipient?: string; rejectedErrors?: SmtpError[] };

const said = (e: SmtpError) => (e.response ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
function problem(e: SmtpError, c: ServerConfig): MailError {
  if (e instanceof MailError) return e;
  const code = e.code === 'ETLS' ? 0 : e.responseCode ?? 0;
  if (/^(530|534|535|538)$/.test(String(code)) || (e.code === 'EAUTH' && (code >= 500 || !code)))
    return new MailError('auth', `${c.host} (outgoing mail) didn't accept the user name or password. ${passwordHint(c.host)}`.trim());
  if (code >= 500) return new MailError('rejected', `The outgoing mail server refused this message: "${said(e)}"`);
  if (code >= 400) return new MailError('retry', `The outgoing mail server asked to try again later: "${said(e)}"`);
  if (e.code === 'EMESSAGE') return new MailError('rejected', 'This message is larger than the outgoing mail server allows. Remove some attachments or share them with a link.');
  if (e.code === 'EENVELOPE') return new MailError('rejected', 'One of the addresses on this message isn\'t valid.');
  return networkProblem(e, c.host, c.port) ?? new MailError('retry', `Something went wrong while talking to ${c.host}. Trying again shortly.`);
}

async function connect(c: ServerConfig, login: Login, o: SmtpOptions): Promise<SMTPConnection> {
  const conn = new SMTPConnection({
    host: c.host, port: c.port, secure: c.security === 'tls', requireTLS: c.security === 'starttls', ignoreTLS: c.security === 'none',
    name: '[127.0.0.1]', // the usual anonymous greeting; the default would reveal this computer's name to every recipient
    tls: trust(o.tlsOptions), logger: false, connectionTimeout: o.connectMs ?? 20_000, greetingTimeout: o.connectMs ?? 20_000, socketTimeout: o.idleMs ?? 120_000,
  });
  conn.on('error', () => {}); // also passed to whichever callback is waiting, except in between them
  await new Promise<void>((ok, no) => {
    const fail = (e?: Error) => no(problem((e ?? Object.assign(new Error('closed'), { code: 'ECONNECTION' })) as SmtpError, c));
    const stop = () => { conn.close(); fail(); };
    if (o.signal?.aborted) return fail();
    o.signal?.addEventListener('abort', stop, { once: true });
    conn.once('error', fail); conn.once('end', () => fail());
    conn.connect(e => {
      if (e) return fail(e);
      if (!(conn as SMTPConnection & { allowsAuth?: boolean }).allowsAuth) return ok();
      const xoauth = { user: c.username, method: 'XOAUTH2', oauth2: {
        getToken: (_renew: boolean, done: (e: null, t: string) => void) => done(null, login.accessToken!),
        buildXOAuth2Token: (t: string) => Buffer.from(`user=${c.username}\x01auth=Bearer ${t}\x01\x01`).toString('base64'),
      } };
      conn.login((login.accessToken ? xoauth : { credentials: { user: c.username, pass: login.password ?? '' } }) as unknown as SMTPConnection.AuthenticationCredentials, e => e ? fail(e) : ok());
    });
  }).catch(e => { conn.close(); throw e; });
  return conn;
}

/** Everything except the Bcc lines, which only the sender's own copy may show. */
export function withoutBcc(raw: Buffer): Buffer {
  const crlf = raw.indexOf('\r\n\r\n'), lf = raw.indexOf('\n\n'), end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf + 2 : lf >= 0 ? lf + 1 : raw.length;
  const head = raw.toString('latin1', 0, end), kept = head.replace(/^(?:resent-)?bcc[ \t]*:.*(?:\r?\n[ \t].*)*(?:\r?\n|$)/gim, '');
  return kept === head ? raw : Buffer.concat([Buffer.from(kept, 'latin1'), raw.subarray(end)]);
}

/** Resolves once the server has accepted the message for every recipient. All of them or none: a refused address stops the whole message. */
export async function sendMail(config: ServerConfig, login: Login, raw: Buffer, envelope: Envelope, o: SmtpOptions = {}): Promise<void> {
  const conn = await connect(config, login, o), body = withoutBcc(raw);
  // The server only acts on a message it received to the end, so until the last byte is handed over a failure is safe to repeat.
  let handedOver = false, at = 0;
  try {
    await new Promise<void>((ok, no) => {
      const source = new Readable({ read() {
        const refused = (conn as unknown as { _envelope?: { rejectedErrors?: SmtpError[] } })._envelope?.rejectedErrors ?? [];
        if (refused.length) { this.destroy(refusal(refused)); return; }
        // In slices, so the end is reached only once nearly all of it has really left.
        this.push(at < body.length ? body.subarray(at, at += 65536) : null);
      } });
      source.once('end', () => { handedOver = true; });
      const fail = (e: SmtpError) => no(e.rejectedErrors?.length ? refusal(e.rejectedErrors) : e);
      o.signal?.addEventListener('abort', () => { conn.close(); fail(Object.assign(new Error('stopped'), { code: 'ECONNECTION' })); }, { once: true });
      conn.once('end', () => fail(Object.assign(new Error('closed'), { code: 'ECONNECTION' })));
      conn.send({ from: envelope.from, to: envelope.to, size: body.length, use8BitMime: body.some(b => b > 127) }, source, (e, info) => e ? fail(e) : info.rejectedErrors?.length ? no(partly(info.rejectedErrors)) : ok());
    });
  } catch (e) {
    const err = problem(e as SmtpError, config);
    if (!handedOver || (e as SmtpError).responseCode || err === e || err.kind === 'rejected' || err.kind === 'auth') throw err;
    throw Object.assign(new MailError('rejected', 'The connection dropped just as this was being sent, so it may or may not have gone. Check Sent Items before sending it again.'), { uncertain: true });
  } finally { conn.close(); }
}
const refusals = (errors: SmtpError[]) => errors.map(e => `${e.recipient}: "${said(e)}"`).join('; ');
/** Marked uncertain because sending it again would reach the others twice. */
const partly = (errors: SmtpError[]) => Object.assign(new MailError('rejected', `This was sent, but not to everyone. ${refusals(errors)}`), { uncertain: true });
function refusal(errors: SmtpError[]): MailError {
  const list = refusals(errors);
  return errors.every(e => (e.responseCode ?? 0) < 500)
    ? new MailError('retry', `The outgoing mail server asked to try again later. ${list}`)
    : new MailError('rejected', `Nothing was sent, because the outgoing mail server refused ${errors.length === 1 ? 'an address' : 'some addresses'}. ${list}`);
}

/** Connect and sign in, without sending anything. */
export async function verify(config: ServerConfig, login: Login, o: SmtpOptions = {}): Promise<void> {
  const conn = await connect(config, login, o);
  conn.quit();
}
