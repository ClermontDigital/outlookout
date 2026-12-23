import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { backup } from 'node:sqlite';
import path from 'node:path';
import type { HealthEvent } from '../../shared/types.ts';
import { Db } from './db.ts';
import { migrate } from './schema.ts';

/** Replace a small file so that a crash leaves either the old version or the new one, never half of each. */
export function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w');
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

export type Verify = (file: string) => Promise<string[]>;
const DAY = 86_400_000;

/** Opens the index, proves it is sound, and puts back a good copy when it isn't. */
export class Vault {
  readonly dir: string;
  readonly quarantineDir: string;
  private backupDir: string;
  private cleanMark: string;
  private logFile: string;
  /** True when the index was restored or recreated, so it has to be reconciled with the content files. */
  restored = false;
  events: HealthEvent[] = [];
  lastCheck: number | null = null;
  onEvent: () => void = () => {};

  constructor(dir: string) {
    this.dir = dir;
    this.backupDir = path.join(dir, 'backup');
    this.quarantineDir = path.join(dir, 'quarantine');
    this.cleanMark = path.join(dir, 'closed-cleanly');
    this.logFile = path.join(dir, 'health.json');
    mkdirSync(this.backupDir, { recursive: true });
    try { const h = JSON.parse(readFileSync(this.logFile, 'utf8')); this.events = h.events; this.lastCheck = h.lastCheck; } catch { /* first run */ }
  }

  get indexFile() { return path.join(this.dir, 'mail.db'); }

  note(level: HealthEvent['level'], text: string) {
    this.events = [{ at: Date.now(), level, text }, ...this.events].slice(0, 100);
    try { writeAtomic(this.logFile, JSON.stringify({ events: this.events, lastCheck: this.lastCheck })); } catch { /* the log is a convenience */ }
    this.onEvent();
  }
  checked() { this.lastCheck = Date.now(); }

  open(): Db {
    const existed = existsSync(this.indexFile);
    const clean = existsSync(this.cleanMark);
    rmSync(this.cleanMark, { force: true });
    if (existed) {
      try {
        const db = new Db(this.indexFile);
        // After a normal exit there is nothing to prove. After a crash or power cut, check before trusting it.
        const problems = clean ? [] : db.quickCheck();
        if (!problems.length) {
          migrate(db);
          if (!clean && this.events.length) this.note('ok', 'Lookout was not closed normally last time. Your mail was checked and is fine.');
          return db;
        }
        db.close();
        this.note('problem', `The mail index was damaged (${problems[0]!.slice(0, 160)}).`);
      } catch (e) {
        if ((e as { errcode?: number }).errcode === 5) throw new Error('Another copy of Lookout is already using this mailbox.');
        if (/newer version/.test((e as Error).message)) throw e;
        this.note('problem', `The mail index could not be opened (${(e as Error).message.slice(0, 160)}).`);
      }
      this.setAside();
    } else if (!this.backups().length && !existsSync(path.join(this.dir, 'content', '0001.db'))) {
      const db = new Db(this.indexFile); migrate(db); return db; // brand new mailbox
    }

    this.restored = true;
    for (const b of this.backups()) {
      try {
        copyFileSync(b.file, this.indexFile);
        const db = new Db(this.indexFile);
        if (!db.quickCheck().length) { migrate(db); this.note('repair', `Restored the mail index from the backup made ${new Date(b.at).toLocaleString()}.`); return db; }
        db.close();
      } catch { /* try the one before it */ }
      this.setAside();
    }
    const db = new Db(this.indexFile);
    migrate(db);
    this.note('repair', 'Rebuilding the mail index from your stored messages.');
    return db;
  }

  private setAside() {
    mkdirSync(this.quarantineDir, { recursive: true });
    for (const s of ['', '-wal', '-shm']) if (existsSync(this.indexFile + s)) renameSync(this.indexFile + s, path.join(this.quarantineDir, `mail-${Date.now()}.db${s}`));
    // Keep damaged originals for a while in case someone wants to look, but not for ever.
    const old = readdirSync(this.quarantineDir).map(f => path.join(this.quarantineDir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs).slice(12);
    for (const f of old) rmSync(f, { force: true });
  }

  backups(): { file: string; at: number; bytes: number; verified: boolean }[] {
    return readdirSync(this.backupDir).filter(f => /^mail-\d+\.db$/.test(f))
      .map(f => ({ file: path.join(this.backupDir, f), at: Number(f.slice(5, -3)), bytes: statSync(path.join(this.backupDir, f)).size, verified: true })).sort((a, b) => b.at - a.at);
  }

  /** Copy the index while it stays in use, then prove the copy is good before keeping it. Also proves the original. */
  async backup(db: Db, verify: Verify): Promise<'ok' | 'damaged' | 'no-space'> {
    const need = db.bytes() * 2 + 200 * 2 ** 20, disk = await statfs(this.dir);
    if (disk.bavail * disk.bsize < need) { this.note('problem', 'There is not enough free disk space to back up the mail index.'); return 'no-space'; }
    for (const f of readdirSync(this.backupDir)) if (f.endsWith('.partial')) rmSync(path.join(this.backupDir, f), { force: true });
    const at = Date.now(), tmp = path.join(this.backupDir, `mail-${at}.db.partial`);
    await backup(db.raw, tmp, { rate: 400 });
    const problems = await verify(tmp);
    if (problems.length) { rmSync(tmp, { force: true }); this.note('problem', `A routine check found damage in the mail index (${problems[0]!.slice(0, 160)}).`); return 'damaged'; }
    const fd = openSync(tmp, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path.join(this.backupDir, `mail-${at}.db`));
    this.prune();
    return 'ok';
  }

  /** Keep the newest two, plus one a day for the last three days that have one. */
  private prune() {
    const all = this.backups(), keep = new Set(all.slice(0, 2).map(b => b.file)), days = new Set<number>();
    for (const b of all) { const d = Math.floor(b.at / DAY); if (!days.has(d) && days.size < 3) { days.add(d); keep.add(b.file); } }
    for (const b of all) if (!keep.has(b.file)) rmSync(b.file, { force: true });
  }

  closed() { writeAtomic(this.cleanMark, new Date().toISOString()); }
}
