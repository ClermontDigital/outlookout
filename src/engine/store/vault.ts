import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { open, statfs } from 'node:fs/promises';
import path from 'node:path';
import type { HealthEvent } from '../../shared/types.ts';
import { codeOf, Db, isDamage, isStorage, kindOf, STUB, type Lock } from './db.ts';
import { copyFlushed, flush, renamePatiently, writeAtomic } from './files.ts';
import { begun, Cabinet, foreign, Locked, older, type Key } from './keys.ts';
import { migrate } from './schema.ts';
import { clear, encryptInto, tidy } from './sealing.ts';

/** What is wrong with a database file; empty when it is sound, null when it couldn't be looked at. */
export type Verify = (file: string, lock: Lock | null) => Promise<string[] | null>;
const DAY = 86_400_000, PARTS = ['', '-wal', '-shm'];
/** The first page that SQLite never uses, because that is where it locks a file. On Windows nobody else can read it meanwhile. */
const LOCKED_AT = 2 ** 30, PAGE = 4096;

/**
 * Opens the index, proves it is sound, and puts back a good copy when it isn't.
 *
 * Only proven damage makes it set an index aside. If the file can't be opened for any other reason (no access, disk full,
 * held by another program) it throws, and the app tries again later with everything still in place. A replacement is
 * prepared and checked under another name and moved into place in one step, already marked as needing its mail put back,
 * so being interrupted at any point only means that the work continues at the next start.
 *
 * With a key the index is index.db, encrypted. What versions before 0.3.0 used, mail.db, is then an almost empty file that says it is from
 * a newer version, because those would take an index they can't read for damage. It is also what keeps a second copy of the app out.
 */
export class Vault {
  readonly dir: string;
  readonly quarantineDir: string;
  private backupDir: string;
  private cleanMark: string;
  private suspectMark: string;
  /** The key this mailbox is encrypted with. Null while it isn't. */
  key: Key | null;
  /** Where the small files are. */
  cabinet: Cabinet;
  private gate: Db | null = null;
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

  constructor(dir: string, key: Key | null = null) {
    this.dir = dir; this.key = key; this.cabinet = new Cabinet(dir, key);
    this.backupDir = path.join(dir, 'backup');
    this.quarantineDir = path.join(dir, 'quarantine');
    this.cleanMark = path.join(dir, 'closed-cleanly');
    this.suspectMark = path.join(dir, 'check-index');
    mkdirSync(this.backupDir, { recursive: true }); this.loadLog();
  }
  private loadLog() { try { const h = JSON.parse(this.cabinet.read('health') ?? ''); this.events = h.events; this.lastCheck = h.lastCheck; } catch { /* first run */ } }

  private get lock() { return this.key?.lock('index') ?? null; }
  private get oldFile() { return path.join(this.dir, 'mail.db'); }
  get indexFile() { return this.key ? path.join(this.dir, 'index.db') : this.oldFile; }

  note(level: HealthEvent['level'], text: string) {
    const last = this.events[0];
    if (last?.text === text && Date.now() - last.at < DAY / 2) return; // said already
    this.events = [{ at: Date.now(), level, text }, ...this.events].slice(0, 100);
    this.saveLog();
    this.onEvent();
  }
  private saveLog() { try { this.cabinet.write('health', JSON.stringify({ events: this.events, lastCheck: this.lastCheck })); } catch { /* the log is a convenience */ } }
  checked() { this.lastCheck = Date.now(); this.saveLog(); }
  /** Damage turned up while the index was in use: check every byte of it at the next start, whatever else happens. */
  suspect() { try { writeFileSync(this.suspectMark, ''); } catch { rmSync(this.cleanMark, { force: true }); } }

  open(): Db {
    // Without this, everything would look damaged and be set aside.
    if (this.key && foreign(this.dir, this.key)) throw new Locked('The key that is kept here belongs to other mail.');
    if (this.key) this.before(this.key);
    try { if (this.key) this.shut(); return this.openIndex(); } catch (e) { this.release(); throw e; }
  }
  /** What to do about an index that anyone can read. */
  private before(key: Key) {
    const left = this.left(), old = this.old();
    if (!existsSync(this.indexFile)) {
      // It is only encrypted as long as nothing else has been. Afterwards it can't be from here.
      if (begun(this.dir, key)) { if (old) this.setAside(this.oldFile); }
      // It may be missing or destroyed, and everything else from before still be there.
      else if (older(this.dir)) this.convert();
      return;
    }
    // Encrypted a moment ago, and stopped before this one was taken away.
    if (!old || left) return;
    // Somebody has copied an older mailbox over this one, most likely to go on with it here.
    if (this.unused(key)) {
      mkdirSync(this.quarantineDir, { recursive: true }); for (const b of this.backups()) if (kindOf(b.file, this.lock) === 'sealed') renamePatiently(b.file, path.join(this.quarantineDir, `mail-backup-${b.at}.db`));
      this.setAside(this.indexFile); this.convert(); this.note('ok', 'An older mailbox was put into the mail folder. The one that was here was still empty, so Outlookout has gone on with the older one.'); return;
    }
    this.lookAgain(); this.setAside(this.oldFile, 'copied'); // in this order, or a crash in between would leave nobody to know
  }
  /** Whether mail.db is an index from before there was a key, whatever state it is in. */
  private old(): boolean {
    if (!existsSync(this.oldFile)) return false;
    let db: Db | null = null; try { db = new Db(this.oldFile); if (Number(db.get('PRAGMA user_version')!.user_version) === STUB) return false; } catch (e) { if (!isDamage(e)) throw this.taken(e); } finally { db?.close(); }
    return statSync(this.oldFile).size > 2 ** 15; // otherwise it is what was put in its place, damaged, or there is nothing in it
  }
  /** Whether mail.db is the very file that the encrypted index was made from. */
  private left(): boolean { const { index } = this.earlier(); try { const s = statSync(this.oldFile); return !!index && s.size === index.size && s.mtimeMs === index.changed; } catch { return false; } }
  /** Which backups there were when the index was encrypted, and what it was made from. */
  private earlier(): { backups: number[]; index?: { size: number; changed: number } } { try { const b = JSON.parse(this.cabinet.read('before') ?? '') as { backups: number[] }; return Array.isArray(b.backups) ? b : { backups: [] }; } catch { return { backups: [] }; } }
  /** Whether nobody has done anything with the encrypted mailbox yet. */
  private unused(key: Key): boolean {
    if (begun(this.dir, key, 'content')) return false; let db: Db | null = null;
    try { db = this.db(this.indexFile); return !["accounts WHERE kind<>'local'", 'messages', 'events', 'tasks', 'contacts', 'rules'].some(t => db!.get(`SELECT 1 FROM ${t} LIMIT 1`)); } catch (e) { if (isDamage(e)) return false; if (codeOf(e) === 1) return true; throw this.taken(e); } finally { db?.close(); }
  }
  /** What was copied here can be among the mail files, in place of others: the index may not take any of them for known, or their mail would be cleared away. */
  private lookAgain() {
    let db: Db | null = null; // a damaged one is replaced in a moment, and then all the files are gone through anyway
    try { db = this.db(this.indexFile); db.run("INSERT INTO kv VALUES('mail-files','[]') ON CONFLICT(key) DO UPDATE SET value=excluded.value"); } catch (e) { if (!isDamage(e)) throw this.taken(e); } finally { db?.close(); }
    this.note('repair', 'An older mailbox was copied over this one. Its mail is added to this one, in the folder Recovered if its account is not here. Its accounts have to be added again, and its contacts, tasks and appointments are not in here. The old list is kept in the folder quarantine.');
  }
  /** Encrypt an index that is there already. Everything that can be wrong with it is put right first, as at any other start. If it can't be done now, it stays as it is until the next one. */
  private convert() {
    const { key } = this, next = path.join(this.dir, 'index.db.new'), mark = path.join(this.dir, 'encrypting'); let tries = 0, at = 0;
    this.key = null; this.cabinet = new Cabinet(this.dir, null); this.loadLog(); try { [tries, at] = JSON.parse(readFileSync(mark, 'utf8')) as [number, number]; } catch { /* it wasn't interrupted */ }
    // Whatever it is that ends the app every time, the mail has to be there all the same.
    if (tries >= 2 && Math.abs(Date.now() - at) < DAY) { this.later = 'Encrypting your mail was interrupted twice, so it stays as it was for now. It is tried again tomorrow.'; this.note('problem', this.later); tidy(next); tidy(`${next}.lead`); return; }
    try { writeAtomic(mark, JSON.stringify([tries >= 2 ? 1 : tries + 1, Date.now()])); } catch { /* it only counts */ }
    try { this.encrypt(key!, next); } finally { tidy(mark); }
  }
  private encrypt(key: Key, next: string) {
    const old = this.openIndex(), cabinet = new Cabinet(this.dir, key);
    try {
      try { old.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { old.close(); } this.closed(); clear(next);
      const disk = statfsSync(this.dir), size = statSync(this.oldFile).size; if (disk.bavail * disk.bsize < size * 1.2 + 200 * 2 ** 20) throw Object.assign(new Error('There is not enough free disk space to encrypt your mail yet.'), { code: 'ENOSPC' });
      encryptInto(this.oldFile, next, key.lock('index')); flush(next); const { size: was, mtimeMs: changed } = statSync(this.oldFile);
      cabinet.adopt(); cabinet.write('before', JSON.stringify({ backups: this.backups().map(b => b.at), index: { size: was, changed } })); renamePatiently(next, path.join(this.dir, 'index.db'));
    } catch (e) {
      tidy(next); if (isDamage(e)) this.suspect(); else if (!isStorage(e)) console.error(e); // damaged after all: the next start goes through every byte of it
      this.later = (e as { code?: string }).code === 'ENOSPC' ? (e as Error).message : `Your mail could not be encrypted yet (${(e as Error).message}). It is tried again at the next start.`; this.note('problem', this.later); return;
    }
    this.key = key; this.cabinet = cabinet; this.converted = true;
  }
  /** Why a mailbox that should be encrypted by now isn't. */
  later: string | null = null;
  /** The index was encrypted during this start. */
  converted = false;
  /** Leave nothing behind that anyone can read or that an older version would take for its own, and keep other copies of the app out. */
  private shut() {
    if (existsSync(this.oldFile)) try { this.gate = new Db(this.oldFile); if (Number(this.gate.get('PRAGMA user_version')!.user_version) !== STUB) this.release(); } catch (e) { this.release(); if (!isDamage(e)) throw this.taken(e); }
    if (!this.gate) {
      // Whatever was worth keeping has been encrypted or set aside by now. It is made under another name, so that a crash can't leave one that doesn't say yet what it is.
      const next = `${this.oldFile}.new`; clear(next); const made = new Db(next); try { made.exec(`CREATE TABLE note(text TEXT); INSERT INTO note VALUES('Your mail is in index.db and in the folder content. It is encrypted, and Outlookout 0.3.0 or later opens it.'); PRAGMA user_version=${STUB}`); } finally { made.close(); }
      flush(next); clear(this.oldFile); renamePatiently(next, this.oldFile); this.gate = new Db(this.oldFile);
    }
    // What was left half finished by a crash, or by a repair that an older version began.
    for (const f of [this.oldFile, this.indexFile]) tidy(`${f}.new`);
    for (const d of [this.dir, this.quarantineDir]) if (existsSync(d)) for (const f of readdirSync(d)) if (f.endsWith('.sealed.new')) tidy(path.join(d, f));
    try { this.cabinet.close(); } catch (e) { if (!isStorage(e)) throw e; } // next time
  }
  release() { this.gate?.close(); this.gate = null; }
  private taken(e: unknown) { return codeOf(e) === 5 ? new Error('Another copy of Outlookout is already using this mailbox.') : e; }

  private openIndex(): Db {
    const clean = existsSync(this.cleanMark), suspect = existsSync(this.suspectMark), fresh = !this.backups().length && !this.hasContent() && !existsSync(this.quarantineDir) && !this.cabinet.has('profile');
    if (existsSync(this.indexFile)) {
      const db = this.openExisting(clean, suspect, fresh);
      if (db) return this.ready(db);
    } else if (fresh) {
      const db = this.db(this.indexFile); migrate(db); return this.ready(db); // brand new mailbox
    }
    this.replace();
    this.replaced = true;
    return this.ready(this.db(this.indexFile));
  }
  private db(file: string, lenient = false) { return new Db(file, { lock: this.lock, lenient }); }
  private ready(db: Db) {
    this.restored = Boolean(db.get("SELECT 1 FROM kv WHERE key='needs-reconcile'"));
    // Only now: a start that failed half-way must not make the next one skip its checks.
    rmSync(this.cleanMark, { force: true }); rmSync(this.suspectMark, { force: true });
    return db;
  }
  reconciled(db: Db) { db.run("DELETE FROM kv WHERE key='needs-reconcile'"); this.restored = false; }
  private hasContent() { try { return readdirSync(path.join(this.dir, 'content')).some(f => /^\d+\.db$/.test(f)); } catch { return false; } }

  /** The index as it is, or null when it is proved to be damaged beyond mending in place. */
  private openExisting(clean: boolean, suspect: boolean, fresh: boolean): Db | null {
    let db: Db | null = null;
    try {
      db = this.db(this.indexFile);
      // After a normal exit there is nothing to prove. After a crash or power cut, check before trusting it.
      let problems = suspect ? db.check('full') : clean ? [] : db.check('quick');
      if (problems.length && suspect) {
        // Often it is only one of the lookup tables inside the index, and those can be made again from the real data.
        // An encrypted page is unreadable as a whole when a byte of it is wrong. For this it is read all the same, and afterwards everything has to be right again without that.
        try {
          if (this.lock) { db.close(); db = this.db(this.indexFile, true); }
          db.exec('REINDEX'); if (this.lock) { db.close(); db = this.db(this.indexFile); }
          const left = db.check('full'); if (!left.length) this.note('repair', 'A lookup table inside the mail index was damaged and has been made again. No mail was affected.'); problems = left;
        } catch (e) { if (!isDamage(e)) throw e; }
      }
      // A power cut can leave a file with nothing in it. That is a sound database, and it would pass for a new mailbox.
      if (!problems.length && !fresh && !Number(db.get('PRAGMA user_version')!.user_version)) problems = ['there is nothing in it'];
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
        throw this.taken(e);
      }
      this.note('problem', `The mail index could not be read (${(e as Error).message.slice(0, 160)}).`);
    }
    db?.close();
    return null;
  }

  /** Put the newest sound backup in the index's place, or an empty index when every backup has been read and is no good. */
  private replace() {
    const next = `${this.indexFile}.new`;
    const { backups: before } = this.earlier(); let from: { at: number } | null = null, writing = false;
    for (const b of this.backups()) {
      clear(next);
      let db: Db | null = null;
      // No room for it is no reason to go without. One from before there was a key is encrypted on the way.
      try { if (this.lock && before.includes(b.at) && kindOf(b.file, this.lock) === 'plain') { encryptInto(b.file, next, this.lock); flush(next); } else copyFlushed(b.file, next); db = this.db(next); if (!db.check('quick').length) { this.prepare(db, true); writing = Boolean(db.get('SELECT 1 FROM drafts')); from = b; } }
      catch (e) { if (!isDamage(e)) throw e; }
      finally { db?.close(); }
      if (from) break;
      mkdirSync(this.quarantineDir, { recursive: true });
      renamePatiently(b.file, path.join(this.quarantineDir, `mail-backup-${b.at}.db`));
    }
    if (!from) { clear(next); const db = this.db(next); try { this.prepare(db, false); } finally { db.close(); } }
    // What is left of the old index's log must never be applied to the new one.
    this.setAside(this.indexFile);
    flush(next); renamePatiently(next, this.indexFile); tidy(next);
    this.note('repair', from ? `Restored the mail index from the backup made ${new Date(from.at).toLocaleString()}.${writing ? ' A message you were writing then is back in Drafts, even if it has been sent since. Check Sent Items before sending it.' : ''}` : 'Rebuilding the mail index from your stored messages.');
  }
  private prepare(db: Db, old: boolean) {
    migrate(db);
    db.tx(() => {
      db.run("INSERT INTO kv VALUES('needs-reconcile','1') ON CONFLICT(key) DO UPDATE SET value='1'");
      // Written into the index itself before it takes its place: the accounts and the calendar still have to be read back, however often it takes to get there.
      db.run("INSERT INTO kv VALUES('profile-back','1') ON CONFLICT(key) DO UPDATE SET value='1'"); db.run("DELETE FROM kv WHERE key='calendar-back'");
      // Mail that was waiting when the backup was made has most likely gone since. Only the person can tell.
      if (old) db.run("UPDATE outbox SET state='uncertain', envelope=json_remove(envelope,'$.unclear'), error='Outlookout had to restore its mail index, so this may already have been sent. Check Sent Items before sending it again.' WHERE state IN ('queued','sending','failed')");
    });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  /** as: what it is called there. Only what begins with mail- is cleared away after a while. */
  private setAside(file: string, as = 'mail') {
    if (!PARTS.some(s => existsSync(file + s))) return;
    mkdirSync(this.quarantineDir, { recursive: true });
    const at = Date.now();
    for (const s of PARTS) if (existsSync(file + s)) renamePatiently(file + s, path.join(this.quarantineDir, `${as}-${at}.db${s}`));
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
      try { await (this.lock ? this.copyLive(db, tmp) : db.raw.backup(tmp, { progress: () => { if (this.halting) throw new Error('stopping'); return 400; } })); } catch (e) { if (this.halting) return 'failed'; throw e; }
      const problems = await verify(tmp, this.lock);
      if (this.halting) return 'failed';
      if (!problems) { this.note('problem', 'A backup of the mail index was made but could not be checked, so it was not kept. Outlookout will try again.'); return 'failed'; }
      if (problems.length) {
        // The index itself passed a full check since the damage was first seen, so the fault is in the copy.
        if (Date.now() - this.provedAt < DAY) { this.note('problem', 'A backup of the mail index came out damaged and was not kept, though the index itself is fine. This can be a sign of a failing disk.'); return 'failed'; }
        this.note('problem', `A routine check found damage in the mail index (${problems[0]!.slice(0, 160)}).`); return 'damaged';
      }
      flush(tmp); renamePatiently(tmp, path.join(this.backupDir, `mail-${at}.db`));
      // One that wasn't made here is not ours to delete.
      if (this.lock) { const { backups: before } = this.earlier(); for (const b of this.exposed) if (before.includes(b.at)) rmSync(b.file, { force: true }); else { mkdirSync(this.quarantineDir, { recursive: true }); renamePatiently(b.file, path.join(this.quarantineDir, `mail-backup-${b.at}.db`)); } this.cabinet.remove('before'); }
      this.prune();
      return 'ok';
    } finally { try { tidy(); } catch { /* next time */ } }
  }

  /**
   * Copy the file of an encrypted index that stays in use. Whatever is committed meanwhile goes to its log, and only from there into the file
   * once this is done, so the file stands still. The pages are copied as they are, and the check of the copy opens every one of them.
   */
  private async copyLive(db: Db, to: string) {
    db.exec('PRAGMA wal_autocheckpoint=0');
    try {
      if (db.get('PRAGMA main.wal_checkpoint(TRUNCATE)')!.busy) throw new Error('The mail index is in use.');
      const from = await open(db.file, 'r'), { size } = await from.stat();
      try {
        const out = await open(to, 'w');
        try {
          const b = Buffer.alloc(2 ** 20);
          for (let at = 0; at < size;) {
            if (this.halting) throw new Error('stopping');
            if (at === LOCKED_AT) { await out.write(Buffer.alloc(PAGE), 0, PAGE, at); at += PAGE; continue; }
            const want = Math.min(b.length, (at < LOCKED_AT ? Math.min(size, LOCKED_AT) : size) - at), { bytesRead } = await from.read(b, 0, want, at); if (!bytesRead) throw new Error('The mail index became shorter while it was copied.');
            for (let done = 0; done < bytesRead;) done += (await out.write(b, done, bytesRead - done, at + done)).bytesWritten; at += bytesRead;
          }
          await out.sync();
        } finally { await out.close(); }
      } finally { await from.close(); }
    } finally { if (db.raw.open) db.exec('PRAGMA wal_autocheckpoint=1000'); }
  }

  /** What was kept before there was a key, and anyone can still read. Backups are of no use any more once there is an encrypted one. */
  get exposed() { return this.key ? this.backups().filter(b => { try { return kindOf(b.file, this.lock) === 'plain'; } catch { return false; } }) : []; }

  /** What was set aside because something was wrong with it, and isn't sealed yet. */
  leftOpen(): string[] {
    if (!this.key) return []; const list = (d: string, re: RegExp) => { try { return readdirSync(d).filter(f => re.test(f) && !/\.sealed(\.|$)/.test(f)).map(f => path.join(d, f)); } catch { return []; } };
    return [...list(this.dir, /\.damaged$/), ...list(this.quarantineDir, /^(mail|content|copied)-/)];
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
