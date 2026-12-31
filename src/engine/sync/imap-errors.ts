import tls, { type ConnectionOptions, type SecureContext } from 'node:tls';
import { MailError } from '../provider.ts';

/** What imapflow, nodemailer and Node put on their errors. */
interface Raw extends Error {
  code?: string; originalCode?: string; authenticationFailed?: boolean; mailboxMissing?: boolean;
  responseStatus?: string; responseText?: string; serverResponseCode?: string; throttleReset?: number; response?: unknown;
}

let context: SecureContext | undefined;
/** Always checks the server's certificate, against what this computer trusts too, so company mail servers work as they do in other apps. */
export function trust(extra?: ConnectionOptions): ConnectionOptions {
  if (extra) return { ...extra, rejectUnauthorized: true };
  if (!context) {
    const ca = new Set(tls.getCACertificates('default'));
    try { for (const c of tls.getCACertificates('system')) ca.add(c); } catch { /* not available here: the built-in list still applies */ }
    context = tls.createSecureContext({ ca: [...ca] });
  }
  return { secureContext: context, rejectUnauthorized: true };
}

const APP_PASSWORDS: [RegExp, string][] = [
  [/(^|\.)(gmail|googlemail|google)\.com$/i, 'Google needs an app password here, not your normal one. Create one at myaccount.google.com/apppasswords.'],
  [/(^|\.)(yahoo|yahoodns|aol)\.(com|net)$/i, 'Yahoo and AOL need an app password here, not your normal one. Create one in your account\'s security settings.'],
  [/(^|\.)me\.com$/i, 'iCloud needs an app-specific password here, not your Apple Account password. Create one at account.apple.com.'],
  [/(^|\.)fastmail\.com$/i, 'Fastmail needs an app password here, not your normal one. Create one in Settings, Privacy & Security.'],
];
export const passwordHint = (host: string) => APP_PASSWORDS.find(([re]) => re.test(host))?.[1] ?? '';
export const badPassword = (host: string) => new MailError('auth', `${host} didn't accept the user name or password. ${passwordHint(host)}`.trim());

const CERT: [RegExp, string][] = [[/EXPIRED/, 'it has expired'], [/ALTNAME|HOSTNAME/, 'it belongs to a different server'], [/SELF_SIGNED/, 'it was not issued by anyone this computer trusts'], [/NOT_YET/, 'it isn\'t valid yet. Check this computer\'s date and time']];
/** Problems below the mail protocol. Null when the server answered and the answer itself is the problem. */
export function networkProblem(error: unknown, host: string, port: number): MailError | null {
  const e = error as Raw, codes = `${e.code ?? ''} ${e.originalCode ?? ''} ${(e.cause as Raw)?.code ?? ''}`;
  if (/CERT|SELF_SIGNED|ISSUER|LEAF_SIGNATURE/.test(codes)) return new MailError('offline', `The security certificate of ${host} can't be trusted: ${CERT.find(([re]) => re.test(codes))?.[1] ?? 'it was not issued by anyone this computer trusts'}. Nothing was sent to it.`);
  if (/EPROTO|ERR_SSL|ERR_TLS|ETLS|STARTTLS/.test(codes) || /STARTTLS/.test(e.message ?? '')) return new MailError('offline', `A secure connection to ${host} couldn't be set up on port ${port}. Check the port and the security setting.`);
  if (/ENOTFOUND|EAI_|EDNS|ENODATA/.test(codes)) return new MailError('offline', `${host} can't be found. Check the internet connection and the server name.`);
  if (/ECONNREFUSED/.test(codes)) return new MailError('offline', `${host} isn't accepting connections on port ${port}.`);
  if (/ETIMEDOUT|TIMEOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL/.test(codes)) return new MailError('offline', `${host} isn't answering. Check the internet connection.`);
  if (/ECONNRESET|EPIPE|ECONNECTION|ESOCKET|NoConnection|EConnectionClosed|ClosedAfterConnect|StateLogout|ERR_STREAM|ECONNABORTED/.test(codes)) return new MailError('offline', `The connection to ${host} was lost.`);
  return null;
}

const quote = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 300);
/** Turn whatever an IMAP command threw into something the sync manager can act on and a person can read. Anything that isn't about the server, such as a damaged database, is thrown on as it is: others need to see it. */
export function imapProblem(error: unknown, host: string, port: number): MailError {
  if (error instanceof MailError) return error;
  const e = error as Raw, code = (e.serverResponseCode ?? '').toUpperCase();
  const said = quote(e.responseText || (typeof e.response === 'string' ? e.response : ''));
  // Asked again for days, so only for what can pass. LIMIT and "too many flags" are about the change itself; too many connections are not.
  const passing = /^(UNAVAILABLE|INUSE|SERVERBUG|THROTTLED|EXPUNGEISSUED)$/.test(code) || /temporar|try again|too many (\w+ )*(connections|sessions|log-?ins|requests|commands|users)|bandwidth|rate limit|throttl|\bbusy\b|internal (server )?error|timed? ?out|unavailable/i.test(said);
  if (e.authenticationFailed) {
    if (passing || code === 'LIMIT') return new MailError('retry', `${host} isn't accepting sign-ins right now${said ? `: "${said}"` : ''}.`, 60_000);
    const err = badPassword(host);
    if (code === 'WEBALERT' || code === 'ALERT' || /web ?login|browser|app(lication)?-specific|disabled|enable/i.test(said)) err.message += ` The server said: "${said}"`;
    return err;
  }
  if (e.code === 'ETHROTTLE') return new MailError('retry', `${host} asked for a pause because of heavy use.`, e.throttleReset || 30_000);
  if (e.mailboxMissing || e.code === 'NotFound' || /^(NONEXISTENT|TRYCREATE)$/.test(code)) return new MailError('gone', 'That folder no longer exists on the server.');
  if (/^(TOOBIG|APPENDLIMIT)$/.test(code)) return new MailError('rejected', 'This message is larger than the server accepts.');
  if (!e.responseStatus) { const network = networkProblem(e, host, port); if (network) return network; throw error; }
  // Gmail also says OVERQUOTA when someone has done a lot in a short time.
  if (!/bandwidth/i.test(said) && (code === 'OVERQUOTA' || /quota|mailbox (is )?full|storage limit/i.test(said))) return new MailError('rejected', 'The mailbox on the server is full. Delete some mail or ask for more space.');
  if (/^(NOPERM|ACL)$/.test(code) || /permission denied|not permitted|access denied/i.test(said)) return new MailError('rejected', 'The server doesn\'t allow that change in this folder.');
  if (passing) return Object.assign(new MailError('retry', `${host} is busy${said ? `: "${said}"` : ''}.`), { fault: !(/^(INUSE|THROTTLED)$/.test(code) || /too many|bandwidth|rate limit|throttl|\bbusy\b/i.test(said)) });
  return new MailError('rejected', `The server refused${said ? `: "${said}"` : ' the change'}.`);
}
