import { mkdir, open, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MailStore, MessageRec } from '../store/mailstore.ts';
import { encodeWords } from './build.ts';
import { breathe, count, guard, type Run } from './intake.ts';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], two = (n: number) => String(n).padStart(2, '0');
const FROM = Buffer.from('From '), QUOTE = Buffer.from('>');

/** A name every system accepts, no longer than fits beside a deep path on Windows. */
export function fileName(name: string, max = 80): string {
  let s = name.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim();
  s = [...s].slice(0, max).join(''); while (Buffer.byteLength(s) > 200) s = [...s].slice(0, -1).join('');
  s = s.replace(/^\.+/, '').replace(/[. ]+$/, '').trim() || 'Unnamed';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) ? `_${s}` : s;
}
/** mboxrd: every line that starts with "From ", however many ">" are before it, gets one more. */
function quoted(b: Buffer): Buffer[] {
  const out: Buffer[] = []; let from = 0;
  for (let i = b.indexOf(FROM); i >= 0; i = b.indexOf(FROM, i + 1)) { let j = i; while (j > 0 && b[j - 1] === 62) j--; if (j === 0 || b[j - 1] === 10) { out.push(b.subarray(from, j), QUOTE); from = j; } }
  out.push(b.subarray(from)); return out;
}
function mboxEntry(m: MessageRec, raw: Buffer, folder: string[]): Buffer {
  const d = new Date(m.received), who = /^[^\s@<>]+@[^\s@<>]+$/.test(m.fromAddr) ? m.fromAddr : 'MAILER-DAEMON';
  const mark = `From ${who} ${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2)} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} ${d.getUTCFullYear()}\r\n`;
  const notes = [`Status: ${m.isRead ? 'RO' : 'O'}`, `X-Status: ${m.isAnswered ? 'A' : ''}${m.flag === 1 ? 'F' : ''}${m.isDraft ? 'T' : ''}`, ...folder.length ? [`X-Outlookout-Folder: ${encodeWords(folder.map(encodeURIComponent).join('/'))}`] : []].join('\r\n');
  return Buffer.concat([Buffer.from(`${mark}${notes}\r\n`), ...quoted(raw), Buffer.from(raw.at(-1) === 10 ? '\r\n' : '\r\n\r\n')]);
}

export async function exportFolder(store: MailStore, folderId: number, format: 'mbox' | 'eml', target: string, run: Run): Promise<{ done: number; message: string }> {
  const top = store.folder(folderId), all = store.folders(top.accountId), tree: { id: number; path: string[] }[] = [];
  const add = (id: number, at: string[]) => { if (tree.some(t => t.id === id)) return; tree.push({ id, path: at }); for (const f of all) if (f.parentId === id) add(f.id, [...at, f.name]); }; add(folderId, []);
  const total = tree.reduce((n, t) => n + store.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE folder_id=?', t.id)!.n, 0); let done = 0, missing = 0, seen = 0;
  const each = async (use: (m: MessageRec, raw: Buffer, at: { id: number; path: string[] }) => Promise<void>) => {
    for (const at of tree) for (let last = 0; ;) {
      const ids = store.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=? AND id>? ORDER BY id LIMIT 100', at.id, last).map(r => r.id); if (!ids.length) break; last = ids.at(-1)!;
      for (const m of store.messages(ids).sort((a, b) => a.id - b.id)) { run.signal.throwIfAborted(); const raw = guard(() => store.raw(m.id)); if (raw) { await use(m, raw, at); done++; } else missing++; run.progress(++seen, total); }
      await breathe();
    }
  };
  if (format === 'mbox') {
    const part = `${target}.part`, f = await open(part, 'w');
    try { let hold: Buffer[] = [], bytes = 0; const write = async () => { if (bytes) await f.writeFile(Buffer.concat(hold)); hold = []; bytes = 0; };
      await each(async (m, raw, at) => { const b = mboxEntry(m, raw, at.path); hold.push(b); bytes += b.length; if (bytes > 4e6) await write(); }); await write(); await f.sync(); await f.close(); await rename(part, target);
    } catch (e) { await f.close().catch(() => {}); await rm(part, { force: true }); throw e; }
  } else {
    const dirs = new Map<number, string>(), used = new Map<string, Set<string>>();
    const fresh = async (dir: string, name: string, make: (file: string) => Promise<unknown>, ext = '') => {
      const taken = used.get(dir) ?? new Set<string>(); used.set(dir, taken);
      for (let n = 1; ; n++) { const called = `${name}${n > 1 ? ` (${n})` : ''}${ext}`, key = called.toLowerCase(), file = path.join(dir, called); if (taken.has(key)) continue; taken.add(key); try { await make(file); return file; } catch (e) { if ((e as { code?: string }).code !== 'EEXIST') throw e; } }
    };
    if (!(await stat(target)).isDirectory()) throw new Error('Choose a folder to save the messages in.');
    for (const t of tree) { const parent = t.id === folderId ? target : dirs.get(all.find(f => f.id === t.id)!.parentId!)!; dirs.set(t.id, await fresh(parent, fileName(t.path.at(-1) ?? top.name, 60), d => mkdir(d))); }
    await each(async (m, raw, at) => {
      const d = new Date(m.received), day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, file = await fresh(dirs.get(at.id)!, fileName(`${day} ${m.subject || '(no subject)'}`), f => writeFile(f, raw, { flag: 'wx' }), '.eml');
      await utimes(file, d, d).catch(() => {});
    });
  }
  return { done, message: `Exported ${count(done, 'message')}.${missing ? ` ${count(missing, 'message')} ${missing === 1 ? 'was' : 'were'} left out because ${missing === 1 ? 'it has' : 'they have'} not been downloaded to this computer.` : ''}` };
}
