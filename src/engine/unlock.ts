import { type Key, type KeyRing, Locked } from './store/keys.ts';

/**
 * The key comes before anything else. When it can't be had, the engine stays as it is, without having opened a single file of the mailbox, until
 * somebody has typed the recovery key or wants to begin with an empty mailbox.
 */
export class Unlock {
  private ring: KeyRing; private locked: (why: string) => void;
  private go: ((key: Key | null) => void) | null = null;
  constructor(ring: KeyRing, locked: (why: string) => void) { this.ring = ring; this.locked = locked; }

  /** What to open the mailbox with. Null: it isn't encrypted, at least not yet. */
  async key(fresh: boolean): Promise<Key | null> {
    try { const { key, use } = await this.ring.open(fresh); return use ? key : null; }
    catch (e) { if (!(e instanceof Locked)) throw e; const key = new Promise<Key | null>(r => { this.go = r; }); this.locked(e.message); return key; }
  }
  /** The two ways on from there. They reject in words for the person. */
  async call(method: string, args: unknown[]): Promise<void> {
    const { go } = this; if (!go) throw new Error('Your mail is already open.');
    if (method === 'key.enter') { const key = await this.ring.enter(String(args[0] ?? '')); this.go = null; go(key); }
    else if (method === 'key.startOver') { this.go = null; try { this.ring.leave(); const { key, use } = await this.ring.open(false); go(use ? key : null); } catch (e) { this.go = go; throw e; } }
    else throw new Error('Your mail is locked.');
  }
}
