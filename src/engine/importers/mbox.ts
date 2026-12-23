import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { MailStore } from '../store/mailstore.ts';
import { Intake, StoreTrouble, type Run } from './intake.ts';
import type { Tally } from './pst.ts';
import { looksLikeMail, MAX_MESSAGE, readMail } from './raw.ts';

const LF = 10, CR = 13, MARK = Buffer.from('\nFrom '), QUOTED = Buffer.from('\n>'), HEADER = /^[!-9;-~]+[ \t]*:/, TIME = /\d\d?:\d\d/, STRICT = /^From \S+ +(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? /;

/** One ">" off every ">From " and ">>From ", which is how both ways of writing mailboxes protect such lines. */
function unquote(b: Buffer): Buffer {
  const cuts: number[] = [];
  for (let line = 0; line >= 0;) {
    if (b[line] === 62) { let j = line; while (b[j] === 62) j++; if (b.toString('latin1', j, j + 5) === 'From ') cuts.push(line); }
    const next = b.indexOf(QUOTED, line); line = next < 0 ? -1 : next + 1;
  }
  if (!cuts.length) return b;
  const out = Buffer.allocUnsafeSlow(b.length - cuts.length); let from = 0, to = 0;
  for (const c of cuts) { to += b.copy(out, to, from, c); from = c + 1; } b.copy(out, to, from); return out;
}

export interface Piece { raw: Buffer | null; /** The "From " line that starts it. */ mark: string; /** How far into the file we are. */ at: number }
/** The messages of a mailbox file one at a time, however large the file. raw is null for one too large to handle. */
export async function* split(file: string, size: number, chunk = 1 << 20): AsyncGenerator<Piece> {
  const f = await open(file, 'r');
  try {
    let buf: Buffer = Buffer.alloc(0), pos = 0, end = false, parts: Buffer[] = [], bytes = 0, mark = '', from = 0, started = false;
    const more = async () => { const b = Buffer.allocUnsafeSlow(chunk), { bytesRead } = await f.read(b, 0, chunk, pos); pos += bytesRead; end = bytesRead === 0; buf = Buffer.concat([buf.subarray(from), b.subarray(0, bytesRead)]); from = 0; };
    const take = (b: Buffer) => { bytes += b.length; if (bytes <= MAX_MESSAGE) parts.push(Buffer.from(b)); else parts = []; };
    const finish = (): Piece | null => { if (!started && !bytes) return null; const raw = bytes > MAX_MESSAGE ? null : unquote(Buffer.concat(parts)), p = { raw, mark, at: pos - (buf.length - from) }; parts = []; bytes = 0; return raw && !raw.toString('latin1', 0, 100).trim() ? null : p; };
    /** At a line that starts with "From ": where the message after it starts, or 0 if it is only text. undefined: more of the file is needed to say. */
    const separator = (at: number, blank: boolean): number | undefined => {
      const one = buf.indexOf(LF, at), two = one < 0 ? -1 : buf.indexOf(LF, one + 1); if ((one < 0 || two < 0) && !end && buf.length - at < 20_000) return undefined;
      const line = buf.toString('latin1', at, one < 0 ? buf.length : one), next = one < 0 ? '' : buf.toString('latin1', one + 1, two < 0 ? buf.length : two), header = HEADER.test(next) || TIME.test(line) && /^>?From /.test(next);
      if (line.length > 1000 || !(blank ? header || (TIME.test(line) && !next.trim()) : header && STRICT.test(line) && TIME.test(line))) return 0;
      mark = line.trim(); return one < 0 ? buf.length : one + 1;
    };
    const fill = async (n: number) => { while (!end && buf.length - from < n) await more(); };
    await fill(8); if (buf[0] === 0xef && buf[1] === 0xbb) from = 3; while (from < buf.length && (buf[from] === LF || buf[from] === CR)) { from++; await fill(8); }
    while (buf.toString('latin1', from, from + 5) === 'From ') { const s = separator(from, true); if (s === undefined) { await more(); continue; } if (s) { from = s; started = true; } break; }
    for (let look = from; ;) {
      const i = buf.indexOf(MARK, look);
      if (i < 0) {
        const safe = Math.max(from, buf.length - 8); // keep enough to see a line break and a blank line before a separator that straddles two reads
        if (end) { let to = buf.length; if (buf[to - 1] === LF) { const e = buf[to - 2] === CR ? to - 2 : to - 1; if (e > from && buf[e - 1] === LF) to = e; } take(buf.subarray(from, to)); from = buf.length; break; } // the blank line after the last one
        take(buf.subarray(from, safe)); from = safe; await more(); look = 0; continue;
      }
      const before = buf[i - 1] === CR ? i - 2 : i - 1, blank = before >= from ? buf[before] === LF : i === from, old = mark, s = separator(i + 1, blank || !bytes && before < from);
      if (s === undefined) { const keep = Math.max(from, i - 4); take(buf.subarray(from, keep)); from = keep; await more(); look = 0; continue; }
      if (!s) { look = i + 1; continue; }
      const next = mark; mark = old; take(buf.subarray(from, blank ? before + 1 : i + 1)); from = s; const p = finish(); mark = next; started = true; if (p) yield p; look = Math.max(from - 1, 0);
    }
    const p = finish(); if (p) yield { ...p, at: size };
  } finally { await f.close(); }
}

interface Box { file: string; size: number; changed: number; folder: string[] }
const box = async (file: string, folder: string[]): Promise<Box> => { const i = await stat(file); return { file, size: i.size, changed: Math.round(i.mtimeMs), folder }; };
const startsLikeOne = async (file: string) => { const f = await open(file, 'r'); try { const b = Buffer.alloc(5); return (await f.read(b, 0, 5, 0)).bytesRead === 5 && b.toString('latin1') === 'From '; } finally { await f.close(); } };
/**
 * The mailboxes in a folder. Apple Mail exports "Name.mbox" as a folder with the mailbox inside. Thunderbird keeps "Name"
 * without an ending, and what is below it in "Name.sbd".
 */
async function* boxes(dir: string, folder: string[] = []): AsyncGenerator<Box> {
  const all = (await readdir(dir, { withFileTypes: true })).filter(e => !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of all) {
    const at = path.join(dir, e.name), name = e.name.replace(/\.(mbox|mbx)$/i, '');
    if (!e.isFile() || /\.(msf|eml|emlx)$/i.test(name)) continue;
    if (name !== e.name || await startsLikeOne(at).catch(() => false)) yield box(at, e.name === 'mbox' && folder.length ? folder : [...folder, name]);
  }
  for (const e of all) if (e.isDirectory() && folder.length < 40) yield* boxes(path.join(dir, e.name), [...folder, e.name.replace(/\.(mbox|sbd)$/i, '')]);
}

/** A mailbox file, or a folder with any number of them. */
export async function importMbox(store: MailStore, given: string, run: Run, tally: Tally): Promise<void> {
  const files: Box[] = [], whole = (await stat(given)).isDirectory(), inside = whole && await stat(path.join(given, 'mbox')).then(i => i.isFile(), () => false);
  if (inside) files.push(await box(path.join(given, 'mbox'), [])); else if (!whole) files.push(await box(given, []));
  else for await (const b of boxes(given)) { files.push(b); run.signal.throwIfAborted(); }
  if (!files.length) throw new Error('There is no mailbox in that folder.');
  const all = files.reduce((n, f) => n + f.size, 0); let intake: Intake | null = null, done = 0, before = 0;
  try {
    for (const b of files) {
      let first = true;
      if (b.size) try { for await (const m of split(b.file, b.size)) {
        // One file that turns out to be something else doesn't hold up the others in the folder.
        if (first && !m.mark && !(m.raw && looksLikeMail(m.raw))) { if (files.length > 1) { tally.unreadable++; break; } throw new Error('This is not a mailbox file, or it is one of a kind Outlookout does not know.'); }
        first = false; intake ??= new Intake(store, run, path.resolve(given));
        const total = Math.max(++done, Math.round(done * all / Math.max(1, before + m.at))); // a guess from the average so far, exact at the end
        if (!m.raw || !looksLikeMail(m.raw)) tally.unreadable++;
        else {
          const stamp = Date.parse(m.mark.replace(/^From \S+ +/, '').replace(/^(\w{3} \w{3} +\d+ [\d:]+) (\d{4})$/, '$1 $2 UTC')), r = await readMail(m.raw, stamp > 0 ? stamp : b.changed).catch(() => null);
          if (!r) tally.unreadable++; else if (!r.deleted) await intake.add([...b.folder, ...r.folder], r.raw, r.meta);
        }
        run.progress(done, total); run.signal.throwIfAborted();
      } } catch (e) { if (files.length === 1 || run.signal.aborted || !(e as { code?: string }).code || e instanceof StoreTrouble) throw e; tally.unreadable++; } // can't be opened
      before += b.size;
    }
    await intake?.flush();
  } finally { if (intake) { tally.messages += intake.added; tally.known += intake.known; intake.tell(); } }
}
