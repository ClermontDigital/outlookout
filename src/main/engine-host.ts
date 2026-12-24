import { app, utilityProcess, safeStorage, shell, type UtilityProcess } from 'electron';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { OutlookoutEvent } from '../shared/types.ts';
import { markedKey, markKey, noteOfSafe, notKey, openWithNote } from './safe.ts';

type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };
type FromEngine =
  | ({ kind: 'reply' } & Reply)
  | { kind: 'event'; event: unknown }
  | { kind: 'ready' } | { kind: 'pong' } | { kind: 'failed'; message: string } | { kind: 'locked'; message: string }
  | { kind: 'ask'; id: number; what: 'encrypt' | 'decrypt' | 'open-url' | 'lock-key' | 'open-key' | 'spare' | 'open-key-with'; value: unknown };

const PING = Number(process.env.OUTLOOKOUT_PING_MS) || 5000, MISSED = 9; // tests don't have 45 seconds

/**
 * Runs storage and sync in a separate process. If it dies for any reason the windows stay open,
 * the process is started again, and SQLite's log replays anything that was mid-write.
 */
export class EngineHost extends EventEmitter {
  private child: UtilityProcess | null = null;
  private next = 1;
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private queue: object[] = [];
  private ready = false;
  /** Waiting for the recovery key, and for nothing else. */
  private locked = false;
  /** What the windows heard last about the engine itself. */
  state: Extract<OutlookoutEvent, { type: 'engine' }> = { type: 'engine', state: 'restarting', message: undefined };
  private stopping = false;
  private crashes: number[] = [];
  /** What the engine said about not being able to start. */
  private reason: string | null = null;
  private started = false;
  private unanswered = 0;
  private hung = false;

  private dataDir: string;
  private flags: string[];

  constructor(dataDir: string, flags: string[]) { super(); this.dataDir = dataDir; this.flags = flags; }

  private tell(event: OutlookoutEvent) { if (event.type === 'engine') this.state = event; this.emit('event', event); }

  start() {
    const flags = [...this.flags, ...(this.started ? [] : ['--fresh']), ...(this.hung ? ['--hung'] : [])];
    if (!this.started) setInterval(() => this.ping(), PING);
    this.started = true; this.hung = false; this.unanswered = 0;
    const child = utilityProcess.fork(path.join(__dirname, '../engine/engine.cjs'), ['--data', this.dataDir, ...flags], { serviceName: 'Outlookout Mail Engine', stdio: 'inherit' });
    this.child = child;
    child.on('message', (m: FromEngine) => this.receive(m));
    child.on('exit', code => {
      if (this.child !== child) return;
      this.child = null; this.ready = this.locked = false;
      for (const w of this.waiting.values()) w.reject(new Error('The mail engine restarted. Please try again.'));
      this.waiting.clear(); this.queue = []; // their callers have just been told
      if (this.stopping) { this.emit('stopped'); return; }
      const now = Date.now();
      this.crashes = [...this.crashes.filter(t => now - t < 60_000), now];
      this.tell({ type: 'engine', state: 'restarting', message: this.reason ?? 'Reconnecting to your mail…' });
      // Back off if it keeps failing, so a persistent fault can't spin the machine.
      setTimeout(() => this.start(), Math.min(500 * 2 ** (this.crashes.length - 1), 15_000));
      console.error(`engine exited with code ${code}`);
    });
  }

  private receive(m: FromEngine) {
    if (m.kind === 'reply') {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.ok) w.resolve(m.value); else w.reject(new Error(m.error));
    } else if (m.kind === 'event') this.tell(m.event as OutlookoutEvent);
    else if (m.kind === 'ready') {
      this.ready = true; this.locked = false; this.reason = null; this.unanswered = 0;
      for (const q of this.queue.splice(0)) this.child?.postMessage(q);
      this.tell({ type: 'engine', state: 'ready' });
    } else if (m.kind === 'locked') { this.locked = true; this.reason = null; this.tell({ type: 'engine', state: 'locked', message: m.message }); }
    else if (m.kind === 'pong') this.unanswered = 0;
    else if (m.kind === 'failed') this.reason = m.message;
    else if (m.kind === 'ask') void this.answer(m);
  }

  /** An engine that is alive but stuck would leave the windows waiting for ever. Counting answers, not time, so a sleeping computer is no reason. */
  private ping() {
    if (!this.child || !this.ready || this.stopping) return;
    if (this.unanswered >= MISSED) { console.error('the mail engine has stopped answering'); this.hung = true; this.ready = false; this.end(); return; }
    this.unanswered++; this.child.postMessage({ kind: 'ping' });
  }
  /** Works on a process that is too busy to listen. */
  private end() { const pid = this.child?.pid; try { if (pid) process.kill(pid, 'SIGKILL'); else this.child?.kill(); } catch { this.child?.kill(); } }

  /**
   * On a Mac, saved sign-ins belong to the exact program that saved them, so after an update the system may ask whether the new one may
   * read them. Someone who says no is asked again at the next start, and not for every account every few seconds.
   */
  private refused = false;
  private async answer(m: Extract<FromEngine, { kind: 'ask' }>) {
    let value: unknown = null, error: string | undefined;
    try {
      if (m.what === 'encrypt') {
        // Passwords and tokens are only ever stored encrypted by Windows DPAPI or the macOS Keychain.
        if (!safeStorage.isEncryptionAvailable()) throw new Error(process.platform === 'darwin' ? 'Your Mac didn\'t let Outlookout keep your password safely. Quit Outlookout, open it again, and choose Always Allow when your Mac asks.' : 'This computer has no secure place to keep passwords.');
        value = safeStorage.encryptString(String(m.value)).toString('base64');
      } else if (m.what === 'decrypt') {
        if (process.platform === 'darwin' && (this.refused ||= !safeStorage.isEncryptionAvailable())) throw new Error('Your Mac didn\'t let Outlookout read its saved sign-in. Open Outlookout again and choose Always Allow, or sign in again here.');
        try { value = notKey(safeStorage.decryptString(Buffer.from(String(m.value), 'base64'))); } catch { throw new Error('The saved sign-in can\'t be read on this computer any more. Please sign in again.'); }
      }
      else if (m.what === 'lock-key') {
        if (!safeStorage.isEncryptionAvailable()) throw new Error(process.platform === 'darwin' ? 'Your Mac didn\'t let Outlookout keep the key to your mail in its keychain. Quit Outlookout, open it again, and choose Always Allow when your Mac asks.' : 'This computer has no secure place to keep the key to your mail.');
        value = safeStorage.encryptString(markKey(String(m.value))).toString('base64');
      } else if (m.what === 'open-key') {
        if (!safeStorage.isEncryptionAvailable()) throw new Error(process.platform === 'darwin' ? 'Your Mac didn\'t let Outlookout use the key to your mail. Try again, and choose Always Allow when your Mac asks.' : 'Windows didn\'t let Outlookout use the key to your mail.');
        try { value = markedKey(safeStorage.decryptString(Buffer.from(String(m.value), 'base64'))); } catch { throw new Error('This computer can\'t open the key to your mail any more. That can happen when a password was reset, or when the mail was copied here from another computer.'); }
      } else if (m.what === 'spare') value = noteOfSafe(app.getPath('userData'));
      else if (m.what === 'open-key-with') { const [locked, note] = m.value as [string, string]; value = markedKey(await openWithNote(locked, note)); }
      else if (m.what === 'open-url') {
        const url = new URL(String(m.value));
        if (url.protocol !== 'https:') throw new Error('Refusing to open that address');
        await shell.openExternal(url.href);
      }
    } catch (e) { error = (e as Error).message; }
    this.child?.postMessage({ kind: 'answer', id: m.id, value, error });
  }

  call(method: string, args: unknown[]): Promise<unknown> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      const msg = { kind: 'call', id, method, args };
      // Everything else waits until the mail is open.
      if (this.child && (this.ready || this.locked && method.startsWith('key.'))) this.child.postMessage(msg); else this.queue.push(msg);
    });
  }

  /** Ask for a clean shutdown; force it if that takes too long. The database survives either way. */
  stop(): Promise<void> {
    this.stopping = true;
    if (!this.child) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.end(); resolve(); }, 10_000);
      this.once('stopped', () => { clearTimeout(timer); resolve(); });
      this.child!.postMessage({ kind: 'stop' });
    });
  }
}
