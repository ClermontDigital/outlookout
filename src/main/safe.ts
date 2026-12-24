import { execFile } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * On Windows safeStorage locks things with a key of its own, which Windows has locked for this person and which the app notes in a file called
 * Local State. If that file is lost, everything locked with it is lost too, though Windows would still open the key. For passwords that means
 * signing in again. The key to somebody's mail is worth more, so the note is kept beside it as well: it is of no use to anybody else.
 */
export function noteOfSafe(userData: string): string | null {
  try { const k = (JSON.parse(readFileSync(path.join(userData, 'Local State'), 'utf8')) as { os_crypt?: { encrypted_key?: unknown } }).os_crypt?.encrypted_key; return typeof k === 'string' && k ? k : null; } catch { return null; }
}

/** What is locked in the safe says what it is, so that nothing in the mailbox can pass off the key to the mail as a password, or the other way round. */
const KEY_IS = 'The key to the mail:\n';
export const markKey = (key: string) => KEY_IS + key;
export function markedKey(text: string): string { if (!text.startsWith(KEY_IS)) throw new Error('This is not a key to the mail.'); return text.slice(KEY_IS.length); }
export function notKey(text: string): string { if (text.startsWith(KEY_IS)) throw new Error('This is not a saved sign-in.'); return text; }

/** Has Windows itself open something it has locked for this person. */
const windowsOpens = (locked: Buffer) => new Promise<Buffer>((ok, no) => {
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))";
  const p = execFile(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000 }, (e, out) => { if (e) no(new Error('Windows would not open it.')); else ok(Buffer.from(out.trim(), 'base64')); });
  p.stdin!.on('error', () => {}); p.stdin!.end(locked.toString('base64'));
});
/** Opens what safeStorage has locked, with a note of the safe it was locked with. */
export async function openWithNote(locked: string, note: string, opens = windowsOpens): Promise<string> {
  const [b, n] = [Buffer.from(locked, 'base64'), Buffer.from(note, 'base64')]; if (n.subarray(0, 5).toString('latin1') !== 'DPAPI' || b.subarray(0, 3).toString('latin1') !== 'v10' || b.length < 31) throw new Error('This was locked in another way.');
  // The other kind can be made by anybody with an account on this computer.
  if (n.length < 5 + 44 || n.readUInt32LE(5 + 40) & 4) throw new Error('This was not locked for one person.');
  const d = createDecipheriv('aes-256-gcm', await opens(n.subarray(5)), b.subarray(3, 15)); d.setAuthTag(b.subarray(-16));
  return Buffer.concat([d.update(b.subarray(15, -16)), d.final()]).toString();
}
