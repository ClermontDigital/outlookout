import { closeSync, ftruncateSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';

const LIMIT = 2;
/**
 * Remembers on disk which messages are being read at this moment. If one of them stops the mail engine, by crashing it or
 * by keeping it busy for ever, it is left alone from then on instead of doing the same again at every start.
 */
export class Careful {
  private file: string;
  private fd: number | null = null;
  private active = new Map<string, number>();
  private strikes: Record<string, number>;
  private save: (strikes: Record<string, number>) => void;

  /** hung: the engine was stopped last time because it had stopped answering. */
  constructor(dir: string, strikes: Record<string, number>, save: (strikes: Record<string, number>) => void, hung: boolean) {
    this.file = path.join(dir, 'reading'); this.strikes = strikes; this.save = save;
    let left: string[] = []; try { left = readFileSync(this.file, 'utf8').split('\n').filter(Boolean); } catch { /* closed normally */ }
    if (left.length) {
      // Stuck on the only one being read: no doubt about it. Otherwise it takes a second time.
      for (const h of left) this.strikes[h] = (this.strikes[h] ?? 0) + (hung && left.length === 1 ? LIMIT : 1);
      save(this.strikes);
    }
    try { this.fd = openSync(this.file, 'w'); } catch { /* then without this protection */ }
  }
  private mark(hash: string, by: 1 | -1) {
    const n = (this.active.get(hash) ?? 0) + by;
    if (n > 0) this.active.set(hash, n); else this.active.delete(hash);
    if (this.fd === null || (n !== 1 && n !== 0) || (n === 1 && by === -1)) return;
    // Not flushed to the disk: this only has to outlive the process.
    try { const text = [...this.active.keys()].join('\n'); if (text) writeSync(this.fd, text, 0); ftruncateSync(this.fd, Buffer.byteLength(text)); } catch { /* the message can still be read */ }
  }
  refused(hash: string) { return (this.strikes[hash] ?? 0) >= LIMIT; }
  async read<T>(hash: string | null | undefined, fn: () => T | Promise<T>): Promise<T> {
    if (!hash) return fn();
    if (this.refused(hash)) throw new Error('This message made Outlookout stop working, so it is not opened any more.');
    this.mark(hash, 1);
    try { return await fn(); } finally { this.mark(hash, -1); }
  }
  /** Give every message another chance. */
  forgive() { if (Object.keys(this.strikes).length) { this.strikes = {}; this.save(this.strikes); } }
  close() { if (this.fd !== null) closeSync(this.fd); this.fd = null; rmSync(this.file, { force: true }); }
}
