const MINUTE = 60_000, GAPS = [5, 30, 120, 480, 1440].map(n => n * MINUTE);
/** Refusals in a row before a folder is left alone for a while, and before everything is. */
const FOLDER = 5, ALL = 10;
const rest = (n: number) => Math.min(2 ** n, 60) * MINUTE;
const now = () => performance.now(); // not the clock on the wall, which can be put back

/**
 * What to do when a server won't hand over a message. It can be one message it never will, a folder nobody may read, or the whole
 * mailbox for a while, as with a lapsed licence. Nothing is given up for good; it is asked for less and less often.
 */
export class Refusals {
  private messages = new Map<number, { times: number; at: number }>();
  private folders = new Map<number, { row: number; rests: number; until: number }>();
  private answers = 0;
  private all = { row: 0, rests: 0, until: 0 };

  /** Returns how long to leave this message alone. */
  refused(id: number, folderId: number): number {
    // It only says something about this message if others have been handed over since the last time.
    const m = this.messages.get(id), times = !m ? 1 : m.at === this.answers ? m.times : m.times + 1;
    this.messages.set(id, { times, at: this.answers });
    const f = this.folders.get(folderId) ?? { row: 0, rests: 0, until: 0 }; this.folders.set(folderId, f);
    for (const [x, most] of [[f, FOLDER], [this.all, ALL]] as const) if (++x.row >= most && x.until <= now()) x.until = now() + rest(x.rests++);
    return GAPS[Math.min(times, GAPS.length) - 1]!;
  }
  answered(id: number, folderId: number) { this.answers++; this.messages.delete(id); this.folders.delete(folderId); this.all = { row: 0, rests: 0, until: 0 }; }
  /** Nothing should be asked for just now, apart from what someone wants to read. */
  get paused() { return this.all.until > now(); }
  resting(): number[] { return [...this.folders].filter(([, f]) => f.until > now()).map(([id]) => id); }
  /** Someone asked to try again. */
  forget() { this.messages.clear(); this.folders.clear(); this.all = { row: 0, rests: 0, until: 0 }; }
}
