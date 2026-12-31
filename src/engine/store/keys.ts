import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { isStub, kindOf, type Lock } from './db.ts';
import { writeAtomic } from './files.ts';
import { judge } from './firstpage.ts';

const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ', SIZE = 20, SEAL = Buffer.from('OUTLOOKOUT-1\n');
const letters = (b: Uint8Array) => { let bits = 0, n = 0, out = ''; for (const x of b) { bits = bits << 8 | x; n += 8; while (n >= 5) { n -= 5; out += LETTERS[bits >> n & 31]; } bits &= (1 << n) - 1; } return n ? out + LETTERS[bits << 5 - n & 31] : out; };
const bytes = (s: string) => { let bits = 0, n = 0; const out: number[] = []; for (const c of s) { bits = bits << 5 | LETTERS.indexOf(c); n += 5; if (n >= 8) { n -= 8; out.push(bits >> n & 255); bits &= (1 << n) - 1; } } return Buffer.from(out); };
const proof = (secret: Uint8Array) => letters(createHash('sha256').update('outlookout recovery key').update(secret).digest().subarray(0, 5)).slice(0, 4);

/** A small file that has been changed or damaged since it was sealed, or was sealed with another key. */
export class Unsealed extends Error { constructor(what: string) { super(`${what} is damaged, or belongs to another mailbox`); } }

/**
 * What a mailbox is encrypted with: 160 random bits. Every file gets a key of its own that is worked out from them, so a page of one can't
 * pass for a page of another. The person's recovery key is these same bits in letters, so it opens the mail whatever else is lost.
 */
export class Key {
  readonly secret: Buffer;
  private made = new Map<string, Buffer>();
  constructor(secret: Uint8Array = randomBytes(SIZE)) { if (secret.length !== SIZE) throw new Error('That is not a key'); this.secret = Buffer.from(secret); }

  private derive(what: string, size: number): Buffer {
    let k = this.made.get(what); if (!k) this.made.set(what, k = Buffer.from(hkdfSync('sha256', this.secret, 'outlookout-1', what, size))); return k;
  }
  /** For a database file. Which file it is belongs to it: 'index' (and its backups), 'search', or 'content/' and a number. */
  lock(file: string): Lock { return { key: this.derive(`file:${file}`, 32).toString('hex'), mark: this.derive(`mark:${file}`, 16).toString('hex') }; }
  /** Tells whether it is this key, and nothing about it. */
  get check() { return this.derive('check', 16).toString('hex'); }

  /** For what is not a database. what: the same words are needed to open it again. */
  seal(what: string, data: Uint8Array): Buffer {
    const nonce = randomBytes(12), c = createCipheriv('aes-256-gcm', this.derive(`seal:${what}`, 32), nonce); c.setAAD(SEAL);
    return Buffer.concat([SEAL, nonce, c.update(data), c.final(), c.getAuthTag()]);
  }
  open(what: string, sealed: Uint8Array): Buffer {
    const at = SEAL.length, b = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength); if (b.length < at + 28 || !b.subarray(0, at).equals(SEAL)) throw new Unsealed(what);
    const d = createDecipheriv('aes-256-gcm', this.derive(`seal:${what}`, 32), b.subarray(at, at + 12)); d.setAAD(SEAL); d.setAuthTag(b.subarray(-16));
    try { return Buffer.concat([d.update(b.subarray(at + 12, -16)), d.final()]); } catch { throw new Unsealed(what); }
  }

  /** The recovery key, for a person to keep: nine groups of four. The last one finds typing mistakes. */
  toString() { return (letters(this.secret) + proof(this.secret)).match(/.{4}/g)!.join('-'); }
  /** However it was typed. Throws in words for the person who did. */
  static read(text: string): Key {
    const s = text.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    if (s.length !== 36) throw new Error(`A recovery key has 36 letters and digits, and this has ${s.length}.`);
    const secret = /U/.test(s) ? Buffer.alloc(0) : bytes(s.slice(0, 32)); if (secret.length !== SIZE || proof(secret) !== s.slice(32)) throw new Error('There is a typing mistake in that recovery key.');
    return new Key(secret);
  }
}

/** Small files that are read and written in one piece. With a key they are sealed, and a file that isn't is never read: anybody could have put it there. */
export class Cabinet {
  private dir: string; private key: Key | null;
  constructor(dir: string, key: Key | null) { this.dir = dir; this.key = key; }
  private at(name: string, sealed: boolean) { return path.join(this.dir, name + (sealed ? '.sealed' : '.json')); }
  has(name: string) { return existsSync(this.at(name, !!this.key)); }
  /** Null if there is none. */
  read(name: string): string | null {
    let b: Buffer; try { b = readFileSync(this.at(name, !!this.key)); } catch (e) { if ((e as { code?: string }).code === 'ENOENT') return null; throw e; }
    return (this.key ? this.key.open(name, b) : b).toString();
  }
  remove(name: string) { for (const sealed of [true, false]) rmSync(this.at(name, sealed), { force: true }); }
  write(name: string, text: string) { writeAtomic(this.at(name, !!this.key), this.key ? this.key.seal(name, Buffer.from(text)) : text); if (this.key) rmSync(this.at(name, false), { force: true }); }
  /** What is there makes no sense, and may still be of use to somebody. */
  setAside(name: string) { for (const sealed of [true, false]) try { renameSync(this.at(name, sealed), `${this.at(name, sealed)}.damaged`); } catch { /* it isn't there, or stays until it is written again */ } }
  private open() { return readdirSync(this.dir).flatMap(f => { const name = /^(\w+)\.json$/.exec(f)?.[1]; return name && name !== 'key' ? [name] : []; }); }
  /** Seal copies of what was written before there was a key. Only while a mailbox is being encrypted. */
  adopt() { if (this.key) for (const name of this.open()) writeAtomic(this.at(name, true), this.key.seal(name, readFileSync(this.at(name, false)))); }
  private same(name: string) { try { return this.read(name) === readFileSync(this.at(name, false), 'utf8'); } catch (e) { if (e instanceof Unsealed) return false; throw e; } }
  /** Leave nothing behind that anyone can read, not even what a crash left half written. */
  close() {
    if (!this.key) return;
    for (const f of readdirSync(this.dir)) if (/^\w+\.json\.\d+\.tmp$/.test(f) && !f.startsWith('key.')) rmSync(path.join(this.dir, f), { force: true });
    // Only one with a sealed copy that says the same is of no use any more. Any other was put here by somebody. It isn't read, but it is kept, sealed, in case it is needed.
    for (const name of this.open()) if (this.same(name)) rmSync(this.at(name, false), { force: true }); else renameSync(this.at(name, false), `${this.at(name, false)}.damaged`);
  }
}

const list = (dir: string, d: string, re: RegExp) => { try { return readdirSync(path.join(dir, d)).filter(f => re.test(f)).map(f => path.join(dir, d, f)); } catch { return []; } };
/** mail.db only says so once the index is encrypted, and that is done before anything else is. */
const encrypted = (dir: string) => { const f = path.join(dir, 'mail.db'); return existsSync(f) && isStub(f); };
/** Whether there is an index, a list of accounts or a calendar here from before there was a key. */
const before = (dir: string) => !encrypted(dir) && list(dir, '', /^(mail\.db|(profile|calendar)\.json)$/).length > 0;
/** Whether there is anything at all here from before there was a key, and nothing has been encrypted yet. */
export const older = (dir: string) => !encrypted(dir) && (before(dir) || list(dir, 'content', /^\d+\.db$/).length > 0 || list(dir, 'backup', /^mail-\d+\.db$/).length > 0);

/**
 * The databases of a mailbox that are encrypted: 'sealed' if it is with this key, 'other' if it is with another one. Damage at the beginning of a
 * file is no reason to take it for either: then its other pages are asked.
 */
function sealed(dir: string, key: Key | null, only?: 'content'): ReturnType<typeof kindOf>[] {
  const files = [...only ? [] : [...list(dir, '', /^index\.db$/), ...list(dir, 'backup', /^mail-\d+\.db$/)].map(f => [f, 'index'] as const), ...list(dir, 'content', /^\d+\.db$/).map(f => [f, `content/${parseInt(path.basename(f))}`] as const)];
  // One that can't be looked into just now says nothing, and is no reason to stop.
  return files.map(([f, name]) => { try { const lock = key?.lock(name) ?? null, kind = kindOf(f, lock); return kind === 'other' ? judge(f, lock) : kind; } catch { return 'none'; } }).filter(k => k === 'sealed' || k === 'other');
}
/** Whether something in this mailbox is encrypted with this key. Then nothing from before there was a key can still be waiting to be. */
export const begun = (dir: string, key: Key, only?: 'content') => sealed(dir, key, only).includes('sealed');
/** The small files that are worth something and that only the key opens. */
const papers = (dir: string) => list(dir, '', /^(profile|calendar)\.sealed$/);
/** Whether anything here depends on a key already. Without an index of either kind it takes more than a file that makes no sense to say so. */
const depends = (dir: string) => existsSync(path.join(dir, 'index.db')) || encrypted(dir) && papers(dir).length > 0 || !before(dir) && sealed(dir, null).length > 0;
/** Whether this is plainly not the key of this mailbox. One file on its own may be damaged through and through, but not all of them. */
export const foreign = (dir: string, key: Key) => { const kinds = sealed(dir, key); return kinds.length > 1 && !kinds.includes('sealed') && depends(dir); };

/** What the computer's own safe place for passwords does. Both can fail: it can be shut, or be another one than before. */
export interface Safe {
  encrypt(s: string): Promise<string>; decrypt(s: string): Promise<string>;
  /** On Windows, what it takes to open that safe if the app's note of it is lost. */
  spare?(): Promise<string | null>; decryptWith?(s: string, spare: string): Promise<string>;
}
interface Note { version: 1; made: string; /** The key, as only this computer and this person can open it. */ locked: string; check: string; spare?: string; /** It was opened again after the app had been closed. */ proved?: boolean; /** It took the place of a key the person had saved, which opens nothing any more. */ replaced?: boolean; /** When the person last kept the recovery key. */ kept?: string }
/** The mail is encrypted, and the key can't be had. Nothing may be touched until it can. */
export class Locked extends Error {}

/**
 * Keeps the key, locked by Windows or the Mac's keychain, in three places in the mailbox. A mailbox that is there already is only encrypted once
 * its key has been opened again by an app that was started later: whatever is wrong with the safe has to show before anything depends on it.
 */
export class KeyRing {
  private dir: string; private safe: Safe;
  /** Why there is no key, if there is none. Mail is then kept as it was before. */
  why: string | null = null;
  /** Once it is open. */
  key: Key | null = null;
  private note: Note | null = null;
  constructor(dir: string, safe: Safe) { this.dir = dir; this.safe = safe; mkdirSync(dir, { recursive: true }); }

  private places() { return ['', 'backup', 'content'].filter(d => !d || existsSync(path.join(this.dir, d))).map(d => path.join(this.dir, d, 'key.json')); }
  private notes(): Note[] {
    const all = this.places().flatMap(f => { try { const n = JSON.parse(readFileSync(f, 'utf8')) as Note; return n.version === 1 && typeof n.locked === 'string' && typeof n.check === 'string' ? [n] : []; } catch { return []; } });
    return all.filter((n, i) => all.findIndex(x => x.locked === n.locked) === i);
  }
  private save(note: Note) {
    this.note = note; let error: unknown, saved = 0;
    for (const f of this.places()) try { writeAtomic(f, JSON.stringify(note, null, 1)); saved++; } catch (e) { error = e; }
    if (!saved) throw error;
  }
  /** Called again once all folders are there, so that each has its copy. */
  spread() { if (this.note) for (const f of this.places()) if (!existsSync(f)) try { writeAtomic(f, JSON.stringify(this.note, null, 1)); } catch { /* next time */ } }

  /**
   * The key, and whether the mailbox may be encrypted with it by now. Null if this computer can't keep one.
   * fresh: the app itself has just started, so what opens the key now is what was written down before.
   */
  async open(fresh: boolean): Promise<{ key: Key | null; use: boolean }> {
    const earlier = older(this.dir), needed = depends(this.dir), notes = this.notes(); let trouble: unknown = null;
    for (const n of notes) {
      const { key, spare } = await this.unlock(n).catch(e => { trouble = e; return { key: null, spare: false }; }); if (!key) continue;
      if (foreign(this.dir, key)) { trouble = new Error('The key that is kept here belongs to other mail.'); continue; }
      const note = { ...n, proved: n.proved || fresh || undefined }; if (note.proved !== n.proved) this.save(note); this.note = note; this.key = key;
      // The app has another safe now than when this was locked, so it is locked again with that one.
      if (spare) await this.keep(key, { made: n.made, kept: n.kept, proved: note.proved, replaced: n.replaced }).catch(e => { console.error('the key could not be locked again', (e as Error).message); this.save(note); });
      else await this.refresh().catch(() => {}); // it may not have been written down yet when the key was made
      return { key, use: needed || !earlier || !!note.proved };
    }
    // A key that has been in use counts for more than an older index that was put here since.
    if (needed || notes.some(n => n.proved || n.kept || papers(this.dir).length) && sealed(this.dir, null).length) throw new Locked(notes.length ? (trouble as Error)?.message ?? '' : 'The file with the key is gone.');
    // Nothing depends on a key yet, so one that can't be opened is no loss. It is put away all the same if there is the least doubt about that.
    try { if (notes.some(n => n.proved || n.kept) || list(this.dir, '', /\.sealed$/).length) for (const n of notes) writeAtomic(path.join(this.dir, `key-${n.check.slice(0, 8)}.json`), JSON.stringify(n, null, 1)); const key = new Key(); await this.keep(key, notes.some(n => n.kept) ? { replaced: true } : {}); this.key = key; return { key, use: !earlier }; } catch (e) { this.why = (e as Error).message; return { key: null, use: false }; }
  }
  /** spare: it took what was kept for when the app's note of the safe is lost. */
  private async unlock(n: Note): Promise<{ key: Key; spare: boolean }> {
    const read = (s: string) => { const key = Key.read(s); if (key.check !== n.check) throw new Error('The key that is kept here is damaged.'); return key; };
    try { return { key: read(await this.safe.decrypt(n.locked)), spare: false }; } catch (e) { if (!n.spare || !this.safe.decryptWith) throw e; try { return { key: read(await this.safe.decryptWith(n.locked, n.spare)), spare: true }; } catch { throw e; } }
  }
  /** Lock it with this computer's safe, write that down, and see that it can be read back from there. */
  private async keep(key: Key, more: Partial<Note> = {}) {
    const locked = await this.safe.encrypt(key.toString()), spare = await this.safe.spare?.().catch(() => null) ?? undefined;
    this.save({ version: 1, made: new Date().toISOString(), locked, check: key.check, spare, ...more });
    const back = this.notes().find(n => n.locked === locked); if (!back || (await this.unlock(back)).key.check !== key.check) throw new Error('This computer could not read back the key it was given.');
  }

  /** The app writes down how its safe is opened only some time after it has first used it. */
  async refresh() { const { note } = this, spare = note && await this.safe.spare?.().catch(() => null); if (note && spare && spare !== note.spare && note === this.note) this.save({ ...note, spare }); }

  /** Someone has typed the recovery key. Throws in words for them. */
  async enter(text: string): Promise<Key> {
    const key = Key.read(text), known = this.notes().find(n => n.check === key.check); if (foreign(this.dir, key) || !known && !begun(this.dir, key) && !papers(this.dir).some(f => { try { return !!key.open(path.basename(f, '.sealed'), readFileSync(f)); } catch { return false; } })) throw new Error('This is a recovery key, but not the one for this mail.');
    // If this computer won't keep it, the mail can still be read until the app is closed.
    try { await this.keep(key, { proved: true, kept: known?.kept ?? new Date().toISOString() }); } catch (e) { this.why = (e as Error).message; }
    return this.key = key;
  }
  /** Begin with an empty mailbox. Everything there was stays in a folder of its own, for when the recovery key turns up. */
  leave(): string {
    const to = path.join(this.dir, `locked-${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}`); let last: unknown = null;
    const all = readdirSync(this.dir).filter(f => /^(mail|index|search)\.db|^(content|backup|quarantine)$|\.(sealed|json|damaged)$|^(closed-cleanly|check-index|reading|encrypting)$/.test(f));
    mkdirSync(to); const moved: string[] = [];
    // All of it or none of it: half a mailbox in each place would be worse than either.
    for (const f of all.sort((a, b) => Number(a === 'key.json') - Number(b === 'key.json'))) try { renameSync(path.join(this.dir, f), path.join(to, f)); moved.push(f); } catch (e) { last = e; break; }
    if (last) { for (const f of moved.reverse()) try { renameSync(path.join(to, f), path.join(this.dir, f)); } catch { /* it is safe there too */ } throw last; }
    this.note = null; this.key = null; return to;
  }
  get kept() { return this.note?.kept ?? null; }
  get replaced() { return !!this.note?.replaced && !this.note.kept; }
  /** The person has the recovery key somewhere else now. */
  wasKept() { if (this.note) this.save({ ...this.note, replaced: undefined, kept: new Date().toISOString() }); }
}
