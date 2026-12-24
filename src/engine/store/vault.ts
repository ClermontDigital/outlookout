import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { backup } from 'node:sqlite';
import path from 'node:path';
import type { HealthEvent } from '../../shared/types.ts';
import { Db, isDamage } from './db.ts';
import { copyFlushed, flush, renamePatiently, writeAtomic } from './files.ts';
import { migrate } from './schema.ts';

/** What is wrong with a database file; empty when it is sound, null when it couldn't be looked at. */
export type Verify = (file: string) => Promise<string[] | null>;
const DAY = 86_400_000, PARTS = ['', '-wal', '-shm'];

/**
 * Opens the index, proves it is sound, and puts back a good copy when it isn't.
 *
 * Only proven damage makes it set an index aside. If the file can't be opened for any other reason (no access, disk full,
 * held by another program) it throws, and the app tries again later with everything still in place. A replacement is
 * prepared and checked under another name and moved into place in one step, already marked as needing its mail put back,
 * so being interrupted at any point only means that the work continues at the next start.
 */
export class Vault {
  readonly dir: string;
  readonly quarantineDir: string;
  private backupDir: string;
  private cleanMark: string;
  private suspectMark: string;
  private logFile: string;
  /** The index was restored or recreated, and what is in the content files hasn't all been put back into it yet. */
  restored = false;
  /** The index was replaced during this start. */
  replaced = false;
  events: HealthEvent[] = [];
  lastCheck: number | null = null;
  onEvent: () => void = () => {};
  private provedAt = 0;
  private halting = false;
  private running: Promise<'ok' | 'damaged' | 'no-space' | 'failed'> | null = null;

  constructor(dir: string) {
    this.dir = dir;
    this.backupDir = path.join(dir, 'backup');
    this.quarantineDir = path.join(dir, 'quarantine');
    this.cleanMark = path.join(dir, 'closed-cleanly');
    this.suspectMark = path.join(dir, 'check-index');
    this.logFile = path.join(dir, 'health.json');
    mkdirSync(this.backupDir, { recursive: true });
    try { const h = JSON.parse(readFileSync(this.logFile, 'utf8')); this.events = h.events; this.lastCheck = h.lastCheck; } catch { /* first run */ }
  }

  get indexFile() { return path.join(this.dir, 'mail.db'); }

  note(level: HealthEvent['level'], text: string) {
    const last = this.events[0];
    if (last?.text === text && Date.now() - last.at < DAY / 2) return; // said already
    this.events = [{ at: Date.now(), level, text }, ...this.events].slice(0, 100);
    this.saveLog();
    this.onEvent();
  }
  private saveLog() { try { writeAtomic(this.logFile, JSON.stringify({ events: this.events, lastCheck: this.lastCheck })); } catch { /* the log is a convenience */ } }
  checked() { this.lastCheck = Date.now(); this.saveLog(); }
  /** Damage turned up while the index was in use: check every byte of it at the next start, whatever else happens. */
  suspect() { try { writeFileSync(this.suspectMark, ''); } catch { rmSync(this.cleanMark, { force: true }); } }

  open(): Db {
    const clean = existsSync(this.cleanMark), suspect = existsSync(this.suspectMark);
    if (existsSync(this.indexFile)) {
      const db = this.openExisting(clean, suspect);
      if (db) return this.ready(db);
    } else if (!this.backups().length && !this.hasContent() && !existsSync(this.quarantineDir) && !existsSync(path.join(path.dirname(this.indexFile), 'profile.json'))) {
      const db = new Db(this.indexFile); migrate(db); return this.ready(db); // brand new mailbox
    }
    this.replace();
    this.replaced = true;
    return this.ready(new Db(this.indexFile));
  }
  private ready(db: Db) {
    this.restored = Boolean(db.get("SELECT 1 FROM kv WHERE key='needs-reconcile'"));
    // Only now: a start that failed half-way must not make the next one skip its checks.
    rmSync(this.cleanMark, { force: true }); rmSync(this.suspectMark, { force: true });
    return db;
  }
  reconciled(db: Db) { db.run("DELETE FROM kv WHERE key='needs-reconcile'"); this.restored = false; }
  private hasContent() { try { return readdirSync(path.join(this.dir, 'content')).some(f => /^\d+\.db$/.test(f)); } catch { return false; } }

  /** The index as it is, or null when it is proved to be damaged beyond mending in place. */
  private openExisting(clean: boolean, suspect: boolean): Db | null {
    let db: Db | null = null;
    try {
      db = new Db(this.indexFile);
      // After a normal exit there is nothing to prove. After a crash or power cut, check before trusting it.
      let problems = suspect ? db.check('full') : clean ? [] : db.check('quick');
      if (problems.length && suspect) {
        // Often it is only one of the lookup tables inside the index, and those can be made again from the real data.
        try { db.exec('REINDEX'); const left = db.check('full'); if (!left.length) this.note('repair', 'A lookup table inside the mail index was damaged and has been made again. No mail was affected.'); problems = left; } catch (e) { if (!isDamage(e)) throw e; }
      }
      if (!problems.length) {
        migrate(db);
        if (suspect) this.provedAt = Date.now();
        else if (!clean && this.events.length) this.note('ok', 'Outlookout was not closed normally last time. Your mail was checked and is fine.');
        return db;
      }
      this.note('problem', `The mail index was damaged (${problems[0]!.slice(0, 160)}).`);
    } catch (e) {
      if (!isDamage(e)) {
        db?.close();
        if (((e as { errcode?: number }).errcode ?? 0) % 256 === 5) throw new Error('Another copy of Outlookout is already using this mailbox.');
        throw e;
      }
      this.note('problem', `The mail index could not be read (${(e as Error).message.slice(0, 160)}).`);
    }
    db?.close();
    return null;
  }

  /** Put the newest sound backup in the index's place, or an empty index when every backup has been read and is no good. */
  private replace() {
    const next = `${this.indexFile}.new`, clear = (file: string) => { for (const s of PARTS) rmSync(file + s, { force: true }); };
    let from: { at: number } | null = null, writing = false;
    for (const b of this.backups()) {
      clear(next);
      copyFlushed(b.file, next); // no room for it is no reason to go without
      let db: Db | null = null;
      try { db = new Db(next); if (!db.check('quick').length) { this.prepare(db, true); writing = Boolean(db.get('SELECT 1 FROM drafts')); from = b; } }
      catch (e) { if (!isDamage(e)) throw e; }
      finally { db?.close(); }
      if (from) break;
      mkdirSync(this.quarantineDir, { recursive: true });
      renamePatiently(b.file, path.join(this.quarantineDir, `mail-backup-${b.at}.db`));
    }
    if (!from) { clear(next); const db = new Db(next); try { this.prepare(db, false); } finally { db.close(); } }
    // What is left of the old index's log must never be applied to the new one.
    this.setAside();
    flush(next); renamePatiently(next, this.indexFile); clear(next);
    this.note('repair', from ? `Restored the mail index from the backup made ${new Date(from.at).toLocaleString()}.${writing ? ' A message you were writing then is back in Drafts, even if it has been sent since. Check Sent Items before sending it.' : ''}` : 'Rebuilding the mail index from your stored messages.');
  }
  private prepare(db: Db, old: boolean) {
    migrate(db);
    db.tx(() => {
      db.run("INSERT INTO kv VALUES('needs-reconcile','1') ON CONFLICT(key) DO UPDATE SET value='1'");
      // Mail that was waiting when the backup was made has most likely gone since. Only the person can tell.
      if (old) db.run("UPDATE outbox SET state='uncertain', envelope=json_remove(envelope,'$.unclear'), error='Outlookout had to restore its mail index, so this may already have been sent. Check Sent Items before sending it again.' WHERE state IN ('queued','sending','failed')");
    });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  private setAside() {
    if (!PARTS.some(s => existsSync(this.indexFile + s))) return;
    mkdirSync(this.quarantineDir, { recursive: true });
    const at = Date.now();
    for (const s of PARTS) if (existsSync(this.indexFile + s)) renamePatiently(this.indexFile + s, path.join(this.quarantineDir, `mail-${at}.db${s}`));
    // Keep damaged indexes for a while in case someone wants to look, but not for ever. Damaged mail files are never deleted.
    const old = [...new Set(readdirSync(this.quarantineDir).filter(f => /^mail-/.test(f)).map(f => f.replace(/-(wal|shm)$/, '')))].sort((a, b) => Number(/(\d+)\.db/.exec(b)![1]) - Number(/(\d+)\.db/.exec(a)![1])).slice(4);
    for (const f of old) for (const s of PARTS) rmSync(path.join(this.quarantineDir, f + s), { force: true });
  }

  backups(): { file: string; at: number; bytes: number; verified: boolean }[] {
    return readdirSync(this.backupDir).filter(f => /^mail-\d+\.db$/.test(f))
      .map(f => ({ file: path.join(this.backupDir, f), at: Number(f.slice(5, -3)), bytes: statSync(path.join(this.backupDir, f)).size, verified: true })).sort((a, b) => b.at - a.at);
  }

  /** Copy the index while it stays in use, then prove the copy is good before keeping it. Also proves the original. */
  backup(db: Db, verify: Verify): Promise<'ok' | 'damaged' | 'no-space' | 'failed'> {
    return this.running ??= this.copy(db, verify).finally(() => { this.running = null; });
  }
  private async copy(db: Db, verify: Verify): Promise<'ok' | 'damaged' | 'no-space' | 'failed'> {
    const tidy = () => { for (const f of readdirSync(this.backupDir)) if (/\.partial(-wal|-shm|-journal)?$/.test(f)) rmSync(path.join(this.backupDir, f), { force: true }); };
    const need = db.bytes() * 2 + 200 * 2 ** 20, disk = await statfs(this.dir);
    if (disk.bavail * disk.bsize < need) { this.note('problem', 'There is not enough free disk space to back up the mail index.'); return 'no-space'; }
    const at = Date.now(), tmp = path.join(this.backupDir, `mail-${at}.db.partial`);
    try {
      tidy();
      try { await backup(db.raw, tmp, { rate: 400, progress: () => { if (this.halting) throw new Error('stopping'); } }); } catch (e) { if (this.halting) return 'failed'; throw e; }
      const problems = await verify(tmp);
      if (this.halting) return 'failed';
      if (!problems) { this.note('problem', 'A backup of the mail index was made but could not be checked, so it was not kept. Outlookout will try again.'); return 'failed'; }
      if (problems.length) {
        // The index itself passed a full check since the damage was first seen, so the fault is in the copy.
        if (Date.now() - this.provedAt < DAY) { this.note('problem', 'A backup of the mail index came out damaged and was not kept, though the index itself is fine. This can be a sign of a failing disk.'); return 'failed'; }
        this.note('problem', `A routine check found damage in the mail index (${problems[0]!.slice(0, 160)}).`); return 'damaged';
      }
      flush(tmp); renameSync(tmp, path.join(this.backupDir, `mail-${at}.db`));
      this.prune();
      return 'ok';
    } finally { try { tidy(); } catch { /* next time */ } }
  }

  /** After an account is removed: the newest backup no longer has it, so nothing older may stay around. */
  forgetOlder() {
    for (const b of this.backups().slice(1)) rmSync(b.file, { force: true });
    if (existsSync(this.quarantineDir)) for (const f of readdirSync(this.quarantineDir)) if (/^mail-/.test(f)) rmSync(path.join(this.quarantineDir, f), { force: true });
  }
  /** Take an address out of the log. */
  forget(email: string) { this.events = this.events.filter(e => !e.text.includes(email)); this.saveLog(); }

  /** The app is closing: give up on a backup that is being made. */
  async halt() { this.halting = true; if (this.running) await Promise.race([this.running.catch(() => {}), new Promise(r => setTimeout(r, 1000))]); }

  /** Keep the newest two, plus one a day for the last three days that have one. */
  private prune() {
    const all = this.backups(), keep = new Set(all.slice(0, 2).map(b => b.file)), days = new Set<number>();
    for (const b of all) { const d = Math.floor(b.at / DAY); if (!days.has(d) && days.size < 3) { days.add(d); keep.add(b.file); } }
    for (const b of all) if (!keep.has(b.file)) rmSync(b.file, { force: true });
  }

  closed() { writeAtomic(this.cleanMark, new Date().toISOString()); }
}
