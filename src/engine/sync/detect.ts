import { Resolver } from 'node:dns/promises';
import net from 'node:net';
import tls, { type ConnectionOptions } from 'node:tls';
import { domainToASCII } from 'node:url';
import { ImapFlow } from 'imapflow';
import type { AccountConfig, Detected, ServerConfig } from '../../shared/types.ts';
import { MailError } from '../provider.ts';
import { imapProblem, passwordHint, trust } from './imap-errors.ts';
import { clientOptions } from './imap-line.ts';
import { verify } from './smtp.ts';

type Kind = 'imap' | 'smtp';
type Security = 'tls' | 'starttls';
/** Everything detection needs from the network, so tests can stand in for it. */
export interface Lookup {
  /** Host names, best first. Rejects with a DNS error code when there's no answer. */
  mx(domain: string): Promise<string[]>;
  srv(name: string): Promise<{ name: string; port: number }[]>;
  cname(name: string): Promise<string[]>;
  get(url: string, signal: AbortSignal): Promise<string | null>;
  /** Whether a mail server with a valid certificate answers there. Never signs in. */
  probe(kind: Kind, host: string, port: number, security: Security, signal: AbortSignal): Promise<boolean>;
}
interface Found { imap?: ServerConfig; smtp?: ServerConfig; provider?: string }

// ---- providers whose settings are published --------------------------------------------------------------
interface Known { name: string; domains: string[]; imap: string; smtp: string; port?: 465 | 587; /** Signs in to incoming mail with the part before the @. */ local?: boolean; note?: string }
const MESSAGING = { imap: 'imap.themessagingco.com.au', smtp: 'smtp.themessagingco.com.au' };
const ALLOW = (name: string) => `${name} only lets other programs in once POP3 and IMAP access is switched on in its settings on the web.`;
const KNOWN: Known[] = [
  { name: 'iCloud', domains: ['icloud.com', 'me.com', 'mac.com'], imap: 'imap.mail.me.com', smtp: 'smtp.mail.me.com', port: 587, local: true },
  { name: 'Yahoo', domains: ['yahoo.com', 'yahoo.com.au', 'yahoo.co.uk', 'yahoo.co.nz', 'yahoo.ca', 'yahoo.co.in', 'yahoo.fr', 'yahoo.de', 'yahoo.it', 'yahoo.es', 'ymail.com', 'rocketmail.com'], imap: 'imap.mail.yahoo.com', smtp: 'smtp.mail.yahoo.com' },
  { name: 'AOL', domains: ['aol.com', 'aim.com', 'verizon.net'], imap: 'imap.aol.com', smtp: 'smtp.aol.com' },
  { name: 'Fastmail', domains: ['fastmail.com', 'fastmail.fm', 'fastmail.com.au'], imap: 'imap.fastmail.com', smtp: 'smtp.fastmail.com' },
  { name: 'Zoho Mail', domains: ['zoho.com', 'zohomail.com'], imap: 'imap.zoho.com', smtp: 'smtp.zoho.com', note: 'Switch on IMAP access in Zoho Mail\'s settings first. If you sign in to Zoho with a code as well as a password, make an app password there and use it here.' },
  { name: 'GMX', domains: ['gmx.com', 'gmx.us', 'gmx.co.uk'], imap: 'imap.gmx.com', smtp: 'mail.gmx.com', note: ALLOW('GMX') },
  { name: 'GMX', domains: ['gmx.net', 'gmx.de', 'gmx.at', 'gmx.ch'], imap: 'imap.gmx.net', smtp: 'mail.gmx.net', note: ALLOW('GMX') },
  { name: 'Telstra', domains: ['bigpond.com', 'bigpond.net.au', 'telstra.com'], imap: 'imap.telstra.com', smtp: 'smtp.telstra.com' },
  { name: 'Optus', domains: ['optusnet.com.au'], imap: 'mail.optusnet.com.au', smtp: 'mail.optusnet.com.au' },
  // These providers handed their email over in 2023. Their own DNS records name the servers below.
  ...([['iiNet', 'iinet.net.au'], ['TPG', 'tpg.com.au'], ['Westnet', 'westnet.com.au'], ['Internode', 'internode.on.net']] as const).map(([name, domain]): Known => ({ name, domains: [domain], ...MESSAGING, note: `${name} email is now run by The Messaging Company. Use the password you have with them.` })),
];
const BRIDGE = 'keeps mail encrypted in a way other programs can\'t read directly.';
const CLOSED: [RegExp, string, string][] = [
  [/(^|\.)(protonmail\.(com|ch)|proton\.me|pm\.me)$/, 'Proton Mail', `Proton Mail ${BRIDGE} Install Proton Mail Bridge on this computer, then enter the servers and password it shows you.`],
  [/(^|\.)(tutanota\.(com|de)|tutamail\.com|tuta\.(io|com)|keemail\.me)$/, 'Tuta', `Tuta ${BRIDGE} It can only be used in its own app.`],
];
/** Their other domains, such as hotmail.com.au, are recognised by where their mail goes. */
const MICROSOFT = /^((outlook|hotmail|live|msn)\.com|.+\.onmicrosoft\.com)$/;
const HOSTS = { microsoft: /(^|\.)(protection\.outlook\.com|mx\.microsoft|outlook\.com|office365\.com)$/, google: /(^|\.)(google|googlemail|gmail)\.com$/ };

const server = (host: string, port: number, security: Security, username: string): ServerConfig => ({ host, port, security, username });
function fromTable(k: Known, email: string): Detected {
  return { kind: 'imap', provider: k.name, note: k.note ?? (passwordHint(k.imap) || undefined), config: { auth: 'password',
    imap: server(k.imap, 993, 'tls', k.local ? email.slice(0, email.lastIndexOf('@')) : email), smtp: server(k.smtp, k.port ?? 465, k.port === 587 ? 'starttls' : 'tls', email) } };
}
const microsoft = (): Detected => ({ kind: 'microsoft', provider: 'Microsoft 365', config: { auth: 'microsoft' } });
const google = (email: string, provider: string): Detected => ({ kind: 'google', provider, note: passwordHint('imap.gmail.com'), config: { auth: 'google', imap: server('imap.gmail.com', 993, 'tls', email), smtp: server('smtp.gmail.com', 465, 'tls', email) } });

// ---- published settings files ----------------------------------------------------------------------------
const text = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&(lt|gt|quot|apos|amp);/g, (_a, n: string) => ({ lt: '<', gt: '>', quot: '"', apos: '\'', amp: '&' })[n]!).trim();
const isHost = (h: string) => h.length < 254 && /^(?=.*[a-z])([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,}$/i.test(h);
/** Reads the parts we need of Mozilla's autoconfig format. Declarations of any kind are refused, so nothing in the file can refer to anything else. */
export function readAutoconfig(xml: string, email: string): Found | null {
  if (xml.length > 200_000 || /<!(DOCTYPE|ENTITY)/i.test(xml) || !/<clientConfig[\s>]/.test(xml)) return null;
  const body = xml.replace(/<!--[\s\S]*?-->/g, ''), [local, domain] = [email.slice(0, email.lastIndexOf('@')), email.slice(email.lastIndexOf('@') + 1)];
  const child = (s: string, tag: string) => text(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(s)?.[1] ?? '');
  const fill = (s: string) => s.replaceAll('%EMAILADDRESS%', email).replaceAll('%EMAILLOCALPART%', local).replaceAll('%EMAILDOMAIN%', domain);
  const pick = (tag: string, type: Kind): ServerConfig | undefined => {
    const all = [...body.matchAll(new RegExp(`<${tag}\\s[^>]*type=["']${type}["'][^>]*>([\\s\\S]*?)</${tag}>`, 'g'))].flatMap(([, s]) => {
      const host = fill(child(s!, 'hostname')).toLowerCase(), port = Number(child(s!, 'port')), socket = child(s!, 'socketType').toUpperCase();
      // Settings that send the password in the clear are passed over; someone who needs that can choose it themselves.
      return isHost(host) && port > 0 && port < 65536 && (socket === 'SSL' || socket === 'STARTTLS') ? [server(host, port, socket === 'SSL' ? 'tls' : 'starttls', fill(child(s!, 'username')) || email)] : [];
    });
    return all.find(s => s.security === 'tls') ?? all[0];
  };
  const imap = pick('incomingServer', 'imap'), smtp = pick('outgoingServer', 'smtp');
  return imap || smtp ? { imap, smtp, provider: [child(body, 'displayShortName'), child(body, 'displayName')].find(n => n && !n.includes('%')) } : null;
}

// ---- the real network ------------------------------------------------------------------------------------
async function get(url: string, signal: AbortSignal): Promise<string | null> {
  for (let hop = 0; hop < 4; hop++) {
    if (!url.startsWith('https://')) return null;
    const r = await fetch(url, { signal, redirect: 'manual', credentials: 'omit' }), next = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && next) { url = new URL(next, url).href; await r.body?.cancel(); continue; }
    if (!r.ok || Number(r.headers.get('content-length') ?? 0) > 200_000) { await r.body?.cancel(); return null; }
    const parts: Uint8Array[] = []; let size = 0;
    for await (const p of r.body ?? []) { if ((size += p.length) > 200_000) return null; parts.push(p); }
    return Buffer.concat(parts).toString('utf8');
  }
  return null;
}
export function probe(kind: Kind, host: string, port: number, security: Security, signal: AbortSignal, tlsOptions?: ConnectionOptions): Promise<boolean> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(false);
    const s = security === 'tls' ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ...trust(tlsOptions) }) : net.connect({ host, port });
    let said = '', asked = false;
    const done = (ok: boolean) => { signal.removeEventListener('abort', stop); s.destroy(); resolve(ok); }, stop = () => done(false);
    signal.addEventListener('abort', stop, { once: true });
    s.on('error', stop); s.on('close', stop);
    s.on('data', d => {
      said += d.toString('latin1');
      if (said.length > 10_000) return stop();
      if (!asked) {
        if (!said.includes('\n')) return;
        if (!(kind === 'imap' ? /^\* (OK|PREAUTH)\b/i : /^220[ -]/).test(said)) return stop();
        if (security === 'tls') return done(true);
        asked = true; said = ''; s.write(kind === 'imap' ? 'a CAPABILITY\r\n' : 'EHLO [127.0.0.1]\r\n');
      } else if (kind === 'imap' ? /^a /m.test(said) : /^\d{3} .*\r?\n/m.test(said)) done(/\bSTARTTLS\b/i.test(said));
    });
  });
}
function realLookup(): Lookup {
  const dns = new Resolver({ timeout: 1500, tries: 2 });
  return {
    mx: async d => (await dns.resolveMx(d)).sort((a, b) => a.priority - b.priority).map(r => r.exchange.toLowerCase().replace(/\.$/, '')).filter(Boolean),
    srv: async n => (await dns.resolveSrv(n)).sort((a, b) => a.priority - b.priority || b.weight - a.weight),
    cname: n => dns.resolveCname(n), get, probe,
  };
}

// ---- putting it together ---------------------------------------------------------------------------------
const NOTHING = /ENOTFOUND|ENODATA/;
const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
/** mx1.mail.host.com.au → [mail.host.com.au, host.com.au] */
function parents(host: string): string[] {
  const p = host.split('.'), base = p.slice(p.length > 2 && p.at(-1)!.length === 2 && p.at(-2)!.length <= 3 ? -3 : -2).join('.');
  return [...new Set([p.length > 2 ? p.slice(1).join('.') : base, base])].filter(d => d.length >= base.length);
}

/** Work out an account's servers from its email address. Only the part after the @ ever leaves this computer. */
export async function detect(address: string, opts: { lookup?: Lookup; ms?: number } = {}): Promise<Detected> {
  const typed = address.trim(), at = typed.lastIndexOf('@'), domain = at > 0 ? domainToASCII(typed.slice(at + 1)).toLowerCase() : '';
  const nothing = (note: string, provider = ''): Detected => ({ kind: 'unknown', provider, config: {}, note });
  if (!isHost(domain)) return nothing('That doesn\'t look like a complete email address.');
  const email = typed.slice(0, at + 1) + domain, net = opts.lookup ?? realLookup(), ms = opts.ms ?? 7500, all = AbortSignal.timeout(ms);

  if (MICROSOFT.test(domain)) return { ...microsoft(), provider: 'Outlook.com' };
  if (/^(gmail|googlemail|google)\.com$/.test(domain)) return google(email, 'Gmail');
  const known = KNOWN.find(k => k.domains.includes(domain)), closed = CLOSED.find(([re]) => re.test(domain));
  if (known) return fromTable(known, email);
  if (closed) return nothing(closed[2], closed[1]);

  /** The answer, or `other` if it fails or takes too long. */
  const soon = <T>(p: Promise<T>, share: number, other: T) => Promise.race([p.catch(() => other), new Promise<T>(r => { const t = setTimeout(() => r(other), ms * share); t.unref(); void p.then(() => clearTimeout(t), () => clearTimeout(t)); })]);
  let trouble = '';
  const mxJob = net.mx(domain).catch(e => { trouble = (e as { code?: string }).code ?? 'EFAIL'; return [] as string[]; });
  const file = (url: string) => net.get(url, all).then(x => x ? readAutoconfig(x, email) : null);
  const service = async (kind: Kind, names: [string, Security][]): Promise<ServerConfig | undefined> => {
    const r = await Promise.all(names.map(([n, security]) => net.srv(`_${n}._tcp.${domain}`).then(l => l.filter(x => isHost(x.name)).map(x => server(x.name.toLowerCase(), x.port, security === 'starttls' && x.port === 465 ? 'tls' : security, email))).catch(() => [])));
    return r.flat()[0];
  };
  const own = soon(Promise.any([file(`https://autoconfig.${domain}/mail/config-v1.1.xml`), file(`https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`)].map(p => p.then(f => f ?? Promise.reject(new Error('none'))))), 0.6, null as Found | null);
  const mozilla = (d: string) => soon(file(`https://autoconfig.thunderbird.net/v1.1/${d}`), 0.6, null);
  const listed = mozilla(domain), records = soon(Promise.all([service('imap', [['imaps', 'tls'], ['imap', 'starttls']]), service('smtp', [['submissions', 'tls'], ['submission', 'starttls']])]).then(([imap, smtp]): Found | null => ({ imap, smtp })), 0.5, null as Found | null);
  const autodiscover = soon(net.cname(`autodiscover.${domain}`).then(l => l.some(h => /(^|\.)outlook\.com\.?$/i.test(h))), 0.4, false);

  const mx = await soon(mxJob, 0.4, [] as string[]);
  if (mx.some(h => HOSTS.microsoft.test(h))) return microsoft();
  if (mx.some(h => HOSTS.google.test(h))) return google(email, 'Google');
  // DNS answers aren't protected against tampering, so say where they lead before a password goes there. Either server gets the password.
  const elsewhere = (f: Found, trusted: Found = {}): string | undefined => {
    const [from, to] = [f.imap, f.smtp].map(s => s && !under(s.host, domain) && ![trusted.imap?.host, trusted.smtp?.host].includes(s.host) ? s.host : '');
    return from || to ? `Mail for ${domain} appears to be ${[from && `kept at ${from}`, to && to !== from && `sent through ${to}`].filter(Boolean).join(' and ')}. Check that this is your email provider before entering your password.` : undefined;
  };
  const byMail = (k: Known): Detected => { const d = fromTable(k, email); return { ...d, note: [elsewhere(d.config), d.note].filter(Boolean).join(' ') }; };
  if (mx.some(h => /(^|\.)messagingengine\.com$/.test(h))) return byMail(KNOWN.find(k => k.name === 'Fastmail')!);
  if (mx.some(h => /(^|\.)mail\.icloud\.com$/.test(h))) { const d = byMail(KNOWN[0]!); return { ...d, note: `${d.note} The user name is your iCloud address, which may be different from ${email}.` }; }
  const shut = CLOSED.find(([re]) => mx.some(h => re.test(h)));
  if (shut) return nothing(shut[2], shut[1]);

  const settle = (f: Found, provider: string, note?: string): Detected | null => {
    if (!f.imap) return null;
    if (HOSTS.microsoft.test(f.imap.host)) return microsoft();
    if (HOSTS.google.test(f.imap.host)) return google(email, 'Google');
    return { kind: 'imap', provider, config: { auth: 'password', imap: f.imap, ...(f.smtp ? { smtp: f.smtp } : {}) }, note: [note, passwordHint(f.imap.host)].filter(Boolean).join(' ') || undefined };
  };
  /** Knock on the usual doors. */
  const find = async (kind: Kind, names: string[], doors: [number, Security][]) => {
    const tries = [...new Set(names)].flatMap(host => doors.map(([port, security]) => ({ host, port, security }))).sort((a, b) => Number(a.security !== 'tls') - Number(b.security !== 'tls'));
    const signal = AbortSignal.any([all, AbortSignal.timeout(ms * 0.35)]), up = await Promise.all(tries.map(t => net.probe(kind, t.host, t.port, t.security, signal).catch(() => false))), hit = tries[up.indexOf(true)];
    return hit && server(hit.host, hit.port, hit.security, email);
  };
  const outgoing = (...also: string[]) => find('smtp', [`smtp.${domain}`, `mail.${domain}`, ...also, domain], [[465, 'tls'], [587, 'starttls']]);
  /** Settings that name only the incoming server aren't completed from a source that's easier to forge, except with one of the domain's own names. */
  const complete = async (f: Found): Promise<Found> => f.smtp || !f.imap ? f : { ...f, smtp: await outgoing(...[f.imap.host.replace(/^imap\./, 'smtp.'), f.imap.host].filter(h => h !== domain)) };

  const [mine, theirs, dns] = await Promise.all([own, listed, records]), filed = [mine, theirs].find(f => f?.imap);
  const trusted: Found | undefined = filed ? { ...filed, smtp: filed.smtp ?? theirs?.smtp } : undefined, local = dns?.smtp && under(dns.smtp.host, domain) ? dns.smtp : undefined;
  if (trusted || dns?.imap) { const f = await complete(trusted ? { ...trusted, smtp: trusted.smtp ?? local } : dns!); return settle(f, f.provider ?? domain, elsewhere(f, trusted))!; }
  // Mail that passes through a filtering company first still ends up at Microsoft for most businesses.
  if (await autodiscover) return microsoft();
  const hosts = [...new Set(mx.flatMap(parents))].filter(d => d !== domain).slice(0, 4), hosted = (await Promise.all(hosts.map(mozilla))).find(f => f?.imap);
  if (hosted) { const f = await complete(hosted); return settle(f, f.provider ?? domain, elsewhere(f))!; }

  // Nothing is published at all.
  if (!all.aborted && !(trouble && !NOTHING.test(trouble))) {
    const also = mx.filter(h => isHost(h)).slice(0, 1), [imap, smtp] = await Promise.all([find('imap', [`imap.${domain}`, `mail.${domain}`, ...also, domain], [[993, 'tls'], [143, 'starttls']]), outgoing(...also)]);
    const guess = settle({ imap, smtp }, domain, elsewhere({ imap, smtp }));
    if (guess) return guess;
  }
  if (trouble === 'ENOTFOUND') return nothing(`There's no such address on the internet as ${domain}. Check the spelling, or enter the settings yourself.`);
  if (trouble && !NOTHING.test(trouble)) return nothing('The settings couldn\'t be looked up. Check the internet connection and try again, or enter them yourself.');
  return nothing(`No settings were found for ${domain}. Your email provider or IT department can tell you what to enter here.`);
}

/** Sign in to both servers without changing anything. Rejects with a plain-language reason. */
export async function checkLogin(config: AccountConfig, password: string, tlsOptions?: ConnectionOptions): Promise<void> {
  const { imap, smtp } = config;
  if (!imap?.host) throw new MailError('rejected', 'Enter the incoming mail server.');
  if (!smtp?.host) throw new MailError('rejected', 'Enter the outgoing mail server.');
  const receive = async () => {
    const c = new ImapFlow({ ...clientOptions(imap, { password }, tlsOptions), disableAutoIdle: true });
    c.on('error', () => {});
    try { await c.connect(); await Promise.race([c.logout().catch(() => {}), new Promise(r => { setTimeout(r, 1000).unref(); })]); } catch (e) { throw imapProblem(e, imap.host, imap.port); } finally { c.close(); }
  };
  const [inn, out] = (await Promise.allSettled([receive(), verify(smtp, { password }, { tlsOptions })])).map(r => r.status === 'fulfilled' ? null : r.reason instanceof MailError ? r.reason : new MailError('retry', 'Something unexpected went wrong. Try again.')) as [MailError | null, MailError | null];
  if (!inn && !out) return;
  if (inn && out) throw inn.kind === 'auth' && out.kind === 'auth' ? inn : new MailError(inn.kind, `Neither server could be used. Incoming mail: ${inn.message} Outgoing mail: ${out.message}`);
  throw new MailError((inn ?? out)!.kind, inn ? `Sending mail works, but receiving doesn't: ${inn.message}` : `Receiving mail works, but sending doesn't: ${out!.message}`);
}
