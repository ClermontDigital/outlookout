import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import type { MailStore } from '../store/mailstore.ts';
import { Intake, type Run } from './intake.ts';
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

export async function importMbox(store: MailStore, given: string, run: Run, tally: Tally): Promise<void> {
  // What Apple Mail exports as "Name.mbox" is a folder with the mailbox inside.
  let file = given, info = await stat(file); if (info.isDirectory()) { file = path.join(file, 'mbox'); info = await stat(file).catch(() => { throw new Error('There is no mailbox in that folder.'); }); }
  if (!info.size) return;
  let intake: Intake | null = null, done = 0;
  try {
    for await (const m of split(file, info.size)) {
      if (!intake) { if (!m.mark && !(m.raw && looksLikeMail(m.raw))) throw new Error('This is not a mailbox file, or it is one of a kind Lookout does not know.'); intake = new Intake(store, run, path.resolve(given)); }
      const total = Math.max(++done, Math.round(done * info.size / Math.max(1, m.at))); // a guess from the average so far, exact at the end
      if (!m.raw || !looksLikeMail(m.raw)) tally.unreadable++;
      else try {
        const stamp = Date.parse(m.mark.replace(/^From \S+ +/, '').replace(/^(\w{3} \w{3} +\d+ [\d:]+) (\d{4})$/, '$1 $2 UTC')), r = await readMail(m.raw, stamp > 0 ? stamp : Math.round(info.mtimeMs));
        if (!r.deleted) await intake.add(r.folder, r.raw, r.meta);
      } catch (e) { if (run.signal.aborted || (e as { code?: string }).code) throw e; tally.unreadable++; }
      run.progress(done, total); run.signal.throwIfAborted();
    }
    await intake?.flush();
  } finally { if (intake) { tally.messages += intake.added; tally.known += intake.known; intake.tell(); } }
}
