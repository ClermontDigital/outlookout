import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { promisify } from 'node:util';
import { ImapFlow } from 'imapflow';
import { testCert } from './cert.ts';

const IMAGE = 'dovecot/dovecot:2.4.5', PREFIX = 'outlookout-test-', PASSWORD = 'correct horse';
const exec = promisify(execFile);
const docker = async (...args: string[]) => (await exec('docker', args, { maxBuffer: 1e8 })).stdout.trim();

const MODERN = 'IDLE SORT ESORT MULTIAPPEND CATENATE UIDPLUS LIST-EXTENDED CONDSTORE QRESYNC ESEARCH SEARCHRES WITHIN LIST-STATUS BINARY MOVE REPLACE SPECIAL-USE SAVEDATE NOTIFY ENABLE'.split(' ');
export type Flavour = 'full' | 'basic';
/** full: everything a modern server offers. basic: an old one, without MOVE, UIDPLUS, CONDSTORE or IDLE, keeping folders under "INBOX." and naming none of them. */
const settings = (flavour: Flavour) => `
dovecot_config_version = 2.4.3
dovecot_storage_version = 2.4.3
base_dir = /run/dovecot
state_dir = /run/dovecot
default_internal_user = vmail
default_login_user = vmail
default_internal_group = vmail
protocols = imap
log_path = /dev/stdout
mail_driver = maildir
mail_path = ~/mail
mail_home = /srv/vmail/%{user | lower}
mail_uid = vmail
mail_gid = vmail
mail_max_userip_connections = 50
passdb static {
  password = ${PASSWORD}
}
ssl_server {
  cert_file = /etc/dovecot/tls.crt
  key_file = /etc/dovecot/tls.key
}
auth_allow_cleartext = yes
auth_failure_delay = 0
service anvil {
  unix_listener anvil-auth-penalty {
    mode = 0
  }
}
service imap-login {
  inet_listener imap {
    port = 31143
  }
  inet_listener imaps {
    port = 31993
  }
  process_min_avail = 1
}
mailbox_list_layout = fs
mailbox_list_utf8 = yes
mail_inbox_path = ~/inbox
${flavour === 'full' ? `
namespace inbox {
  inbox = yes
  separator = /
${['Drafts', 'Trash', 'Junk', 'Sent'].map(n => `  mailbox ${n} {\n    auto = subscribe\n    special_use = \\${n}\n  }`).join('\n')}
}` : `
namespace inbox {
  inbox = yes
  prefix = INBOX.
  separator = .
}
imap_capability {
${MODERN.map(c => `  ${c} = no`).join('\n')}
}`}
`;

function tar(files: { name: string; data: string | Buffer; time?: number }[]): Buffer {
  const out: Buffer[] = [], dirs = new Set<string>();
  const entry = (name: string, data: Buffer, type: string, time: number) => {
    const h = Buffer.alloc(512), oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
    h.write(name, 0, 100); h.write(oct(type === '5' ? 0o755 : 0o600, 8), 100); h.write(oct(1000, 8), 108); h.write(oct(1000, 8), 116); h.write(oct(data.length, 12), 124); h.write(oct(Math.floor(time / 1000), 12), 136);
    h.write('        ', 148); h.write(type, 156); h.write('ustar\0' + '00', 257);
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    out.push(h, data, Buffer.alloc((512 - data.length % 512) % 512));
  };
  for (const f of files) {
    const parts = f.name.split('/').slice(0, -1);
    parts.forEach((_p, i) => { const d = parts.slice(0, i + 1).join('/') + '/'; if (!dirs.has(d)) { dirs.add(d); entry(d, Buffer.alloc(0), '5', Date.now()); } });
    entry(f.name, Buffer.from(f.data), '0', f.time ?? Date.now());
  }
  return Buffer.concat([...out, Buffer.alloc(1024)]);
}
async function put(container: string, dir: string, files: Parameters<typeof tar>[0]) {
  const p = execFile('docker', ['cp', '-a', '-', `${container}:${dir}`]); let err = '';
  p.stderr!.on('data', d => { err += d; }); p.stdin!.on('error', () => {}); p.stdin!.end(tar(files));
  const [code] = await once(p, 'close'); if (code) throw new Error(`docker cp: ${err}`);
}

/** A wire between the app and the server that can be cut, blocked or left hanging. */
class Wire {
  port = 0; target = 0; up = true; opened = 0;
  /** Cut everything once this many more bytes have come from the server. */
  budget = Infinity;
  private open = new Set<net.Socket>();
  private stuck = new WeakSet<net.Socket>();
  private server = net.createServer(a => {
    if (!this.up) return a.destroy();
    this.opened++;
    const b = net.connect(this.target, '127.0.0.1');
    for (const [x, y, down] of [[a, b, false], [b, a, true]] as const) {
      this.open.add(x);
      x.on('data', d => { if (this.stuck.has(x)) return; if (down && (this.budget -= d.length) < 0) { this.budget = Infinity; return this.cut(); } y.write(d); });
      x.on('close', () => { this.open.delete(x); y.destroy(); }); x.on('error', () => {});
    }
  });
  async start() { this.server.listen(0, '127.0.0.1'); await once(this.server, 'listening'); this.port = (this.server.address() as net.AddressInfo).port; }
  /** Everything already connected goes quiet without being closed, as after a laptop changes networks. */
  freeze() { for (const s of this.open) this.stuck.add(s); }
  cut() { for (const s of this.open) s.destroy(); }
  stop() { this.cut(); this.server.close(); }
}

export interface Seed { subject?: string; id?: string; from?: string; body?: string; date?: number; flags?: string; headers?: string; raw?: string }
export const message = (s: Seed) => s.raw ?? `From: ${s.from ?? 'Ann <ann@example.com>'}\r\nTo: Me <me@example.com>\r\nSubject: ${s.subject ?? 'Hello'}\r\n${s.id === '' ? '' : `Message-ID: <${s.id ?? Math.random().toString(36).slice(2)}@example.com>\r\n`}Date: ${new Date(s.date ?? Date.now()).toUTCString()}\r\n${s.headers ?? ''}\r\n${s.body ?? 'Hello there.'}\r\n`;

export class Dovecot {
  readonly name: string; readonly flavour: Flavour; readonly tls: { ca: string };
  wire = new Wire(); plain = 0;
  private others: ImapFlow[] = [];
  constructor(name: string, flavour: Flavour, ca: string) { this.name = name; this.flavour = flavour; this.tls = { ca }; }
  async ports() {
    const of = async (p: number) => Number((await docker('port', this.name, `${p}/tcp`)).split(':').at(-1));
    this.wire.target = await of(31993); this.plain = await of(31143);
  }
  config(user: string, wire = true) { return { host: '127.0.0.1', port: wire ? this.wire.port : this.wire.target, security: 'tls' as const, username: user }; }
  /** Put messages straight into a folder, in this order. Much faster than uploading them. flags are maildir letters: S seen, F flagged, R answered. */
  async seed(user: string, folder: string, list: Seed[], after = 0) {
    const dir = `${user}/${folder === 'INBOX' ? 'inbox' : `mail/${folder}`}`, now = Date.now();
    await put(this.name, '/srv/vmail', [...['cur', 'new', 'tmp'].map(d => ({ name: `${dir}/${d}/.keep`, data: '' })),
      ...list.map((s, i) => ({ name: `${dir}/cur/${1_700_000_000 + after + i}.M${after + i}P1.test:2,${s.flags ?? ''}`, data: message(s), time: s.date ?? now }))]);
  }
  /** Another mail program using the same account. */
  async other(user: string): Promise<ImapFlow> {
    const c = new ImapFlow({ host: '127.0.0.1', port: this.wire.target, secure: true, auth: { user, pass: PASSWORD }, logger: false, tls: { ca: this.tls.ca }, disableAutoIdle: true, disableIMAP4rev2: true });
    c.on('error', () => {}); await c.connect(); this.others.push(c); return c;
  }
  async doveadm(...args: string[]) { return docker('exec', this.name, 'doveadm', ...args); }
  async restart() { await docker('restart', '-t', '1', this.name); await this.ports(); await this.ready(); }
  async ready() {
    for (let n = 0; ; n++) {
      const c = new ImapFlow({ host: '127.0.0.1', port: this.wire.target, secure: true, auth: { user: 'probe', pass: PASSWORD }, logger: false, tls: { ca: this.tls.ca } });
      c.on('error', () => {});
      try { await c.connect(); await c.logout(); return; } catch (e) { c.close(); if (n > 100) throw new Error(`Dovecot didn't start: ${e}\n${await docker('logs', '--tail', '30', this.name)}`); await new Promise(r => setTimeout(r, 100)); }
    }
  }
  async stop() { for (const c of this.others) c.close(); this.wire.stop(); await docker('rm', '-fv', this.name).catch(() => {}); }
}
export const password = PASSWORD;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** A fresh server, or the reason there isn't one. The first run downloads a 65 MB image. */
export async function startDovecot(flavour: Flavour = 'full'): Promise<Dovecot | string> {
  try { await docker('version', '--format', '{{.Server.Version}}'); } catch { return 'Docker isn\'t running, so there is no mail server to test with'; }
  const cert = testCert();
  if (!cert) return 'openssl isn\'t installed, so no test certificate can be made';
  // Left over from a run that was killed.
  for (const n of (await docker('ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}')).split('\n').filter(Boolean)) if (!alive(Number(n.split('-').at(-1)))) await docker('rm', '-fv', n).catch(() => {});
  const name = `${PREFIX}${flavour}-${process.pid}`, server = new Dovecot(name, flavour, cert.cert);
  await docker('create', '--name', name, '--memory', '512m', '-p', '127.0.0.1::31143', '-p', '127.0.0.1::31993', IMAGE);
  process.once('exit', () => { try { execFileSync('docker', ['rm', '-fv', name], { stdio: 'ignore' }); } catch { /* already gone */ } });
  try {
    await put(name, '/etc/dovecot', [{ name: 'dovecot.conf', data: settings(flavour) }, { name: 'tls.crt', data: cert.cert }, { name: 'tls.key', data: cert.key }]);
    await docker('start', name); await server.ports(); await server.wire.start(); await server.ready();
  } catch (e) { const log = await exec('docker', ['logs', '--tail', '20', name]).catch(() => null); await server.stop(); throw new Error(`${e}\n${log?.stdout}${log?.stderr}`); }
  return server;
}
