import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { open, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { APP_NAME, REPOSITORY } from '../shared/brand.ts';
import type { UpdateStatus } from '../shared/types.ts';
import type { Release } from './update-trust.ts';

/** One request, without following where it is sent on to. */
export type Hop = (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<{ status: number; location?: string | null; range?: string | null; body: AsyncIterable<Uint8Array> }>;
export interface Source {
  base: string;
  /** Another address that may be asked besides GitHub's. Only for tests. */ also: string | null;
  keys: unknown; newerKeys: { url: string; first: Buffer } | null;
}
/** What it takes to put a new version in the place of this one. Different on each system: update-install.ts. */
export interface Installer {
  /** Why this has to be done by hand, or null. */
  byHand(): Promise<string | null>;
  /** What a person should know before it happens, or null. */
  note(): Promise<string | null>;
  /** Everything that takes time or can fail, while the present version stays as it is. */
  prepare(file: string, version: string, signal: AbortSignal): Promise<void>;
  /** The last step: happens as soon as this process has ended. again: start afterwards, with these arguments. */
  finish(file: string, again: string[] | null): Promise<void>;
  /** Nothing comes of it after all. */
  undo(): Promise<void>;
  /** How the last step went, for a start that still finds the old version. busy: somebody was using it, so nothing was tried. refused: the system didn't allow it.
   *  done: it was replaced, so somebody has put the old one back. full: there was no room. failed: another try would end the same way. null: it was cut short. */
  outcome(): Promise<'busy' | 'refused' | 'done' | 'full' | 'failed' | null>;
  /** Clears away what the last update left behind. */
  tidy(): Promise<void>;
}

/** Why it didn't work, for a person. `kind` is for the code. */
export class UpdateError extends Error { kind: 'network' | 'elsewhere' | 'untrusted' | 'answer' | 'full' | 'damaged' | 'unfit' | 'refused'; constructor(kind: UpdateError['kind'], message: string, cause?: unknown) { super(message, { cause }); this.kind = kind; } }

const HOUR = 3_600_000, DAY = 24 * HOUR, MINUTE = 60_000, SILENCE = MINUTE;
/** How often a file may arrive damaged, and how often installing a version may come to nothing: some people switch the computer off every time they close Outlookout. */
const TRIES = 2, CHANCES = 5;
/** What installing needs for a moment: the new version is unpacked beside the old one before that goes, and half of it would be worse than none. */
export const ROOM = 1.5 * 2 ** 30;
const parts = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? [0, 0, 0];
/** Above 0 when a is the newer one. */
export function compare(a: string, b: string): number { const x = parts(a), y = parts(b); return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!; }
const newest = (...all: (string | null | undefined)[]) => all.filter(v => typeof v === 'string').reduce((a, b) => compare(a, b) >= 0 ? a : b);
export const fileFor = (platform: string, arch: string) => platform === 'win32' ? `${APP_NAME}-Windows-${arch}.exe` : `${APP_NAME}-Mac-${arch}.dmg`;
/** The one file that says what the newest version is, together with the proof. scripts/update-file.mjs makes it. */
export const OFFER = `${APP_NAME}-Update.json`;

export function github(host: string) { return host === 'github.com' || host === 'sigstore.github.io' || host.endsWith('.githubusercontent.com'); }
const FULL = () => new UpdateError('full', `There isn’t enough free space on this computer for the new version. ${APP_NAME} tries again when there is.`);
const isFull = (e: unknown) => ['ENOSPC', 'EDQUOT'].includes((e as NodeJS.ErrnoException)?.code ?? '');
const hash = async (file: string) => { const h = createHash('sha256'); for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) h.update(chunk as Buffer); return h.digest('hex'); };
const sizeOf = (file: string) => stat(file).then(s => s.size, () => 0);

/** What has to be known after a restart. */
interface Kept {
  /** The switch in Options, for a start where the engine can't say. */ auto: boolean;
  checked: number | null;
  /** The newest version anyone ever proved to exist, and the newest that ever ran here. */ seen: string | null; ran: string | null;
  ready: { version: string; name: string; size: number; sha256: string } | null;
  /** By hash: how often a file came that wasn't what it should be. */ damaged: Record<string, number>;
  installing: { version: string } | null; failed: { version: string; times: number; why: string } | null;
  /** There was no room to install what is ready. */ full: boolean;
  /** Since when it has got nowhere, on how many days, and the last of them. */ trouble: { since: number; days: number; day: number; full: boolean } | null;
}

export class Updates {
  status: UpdateStatus = { state: 'current', version: null, progress: null, message: null, checked: null };
  private o: {
    version: string; platform: string; arch: string; dir: string; source: () => Promise<Source>; hop: Hop; installer: Installer;
    /** Why this copy never updates itself, or null. */ off: string | null;
    changed: (s: UpdateStatus) => void; /** Whether there is a connection at all. */ online?: () => boolean; now?: () => number; random?: () => number; free?: (dir: string) => Promise<number>;
  };
  private kept: Kept = { auto: true, checked: null, seen: null, ran: null, ready: null, damaged: {}, installing: null, failed: null, full: false, trouble: null };
  private auto = false;
  private started = false;
  private source: Source | null = null;
  private looking: Promise<UpdateStatus> | null = null;
  private getting: Promise<void> | null = null;
  private stop = new AbortController();
  private prepared = false;
  private preparing: Promise<boolean> | null = null;
  private note: string | null = null;
  private next = Infinity;
  private failures = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(o: Updates['o']) {
    this.o = o;
    if (o.off) { this.status = { ...this.status, state: 'off', message: o.off }; return; }
    try { this.kept = { ...this.kept, ...JSON.parse(readFileSync(this.at('state.json'), 'utf8')) }; } catch { /* the first time, or damaged: then it is as the first time */ }
  }
  private at(name: string) { return path.join(this.o.dir, name); }
  private now() { return (this.o.now ?? Date.now)(); }
  private random() { return (this.o.random ?? Math.random)(); }
  private keep(patch: Partial<Kept>) {
    this.kept = { ...this.kept, ...patch };
    try { mkdirSync(this.o.dir, { recursive: true }); writeFileSync(this.at('state.tmp'), JSON.stringify(this.kept)); renameSync(this.at('state.tmp'), this.at('state.json')); }
    catch (e) { console.error('updates: could not be written down', (e as Error).message); } // worst case, something is looked for or fetched again
  }
  private set(state: UpdateStatus['state'], more: Partial<UpdateStatus> = {}) {
    this.status = { state, version: null, progress: null, message: null, checked: this.kept.checked, ...more };
    this.o.changed(this.status);
  }
  private get ready() { return this.kept.ready; }
  private showReady() { const { full } = this.kept; this.set(full ? 'failed' : 'ready', { version: this.ready!.version, message: full ? FULL().message : this.note }); }

  // ---- when ------------------------------------------------------------------------------------
  /**
   * When Outlookout has started. It looks a few minutes later, and then about once a day: not everybody at the same moment.
   * Without auto, the engine hasn't said: then it goes by what was chosen last. A version with a broken engine has to find the one that repairs it.
   */
  async start(auto?: boolean) {
    if (this.o.off || this.started) { if (auto !== undefined) this.setAuto(auto); return; }
    this.started = true; auto ??= this.kept.auto;
    await this.settle(); this.note = await this.o.installer.note().catch(() => null);
    this.auto = auto; if (auto !== this.kept.auto) this.keep({ auto });
    this.next = Math.max(this.now() + (2 + 8 * this.random()) * MINUTE, this.kept.checked && this.kept.checked <= this.now() ? this.kept.checked + DAY + 3 * HOUR * this.random() : 0);
    // By the clock and not by one long timer, which stands still while the computer sleeps.
    this.timer = setInterval(() => this.tick(), MINUTE); this.timer.unref?.();
    if (this.ready) this.showReady(); else if (auto && this.lost) this.showLost(); else this.set(auto ? 'current' : 'off');
  }
  private tidying: Promise<void> | null = null;
  tick() {
    if (!this.tidying && this.status.state !== 'installing') { if (!this.ready) void this.clear(/\.(dmg|exe)$/); this.tidying = this.o.installer.tidy().catch(() => {}); } // by now this version has shown that it works
    if (this.auto && this.now() >= this.next && !this.getting) void this.check();
  }
  /** Follows the switch in Options. */
  setAuto(on: boolean) {
    if (this.o.off || on === this.auto) return;
    this.auto = on; this.keep({ auto: on, trouble: null });
    if (on) { this.next = Math.min(this.next, this.now() + MINUTE); if (this.status.state === 'off') this.set('current'); }
    else { this.halt(); if (this.ready) this.showReady(); else this.set('off'); }
  }
  /** Stops a download, which goes on from there another time. */
  halt() { this.stop.abort(); this.stop = new AbortController(); }
  close() { clearInterval(this.timer); this.halt(); }

  /** How the installing at the end of last time went. */
  private async settle() {
    const { version } = this.o, was = this.kept.installing;
    if (was) {
      if (compare(version, was.version) >= 0) this.keep({ installing: null, ready: null, failed: null, damaged: {} });
      else {
        const how = await this.o.installer.outcome().catch(() => null);
        this.keep({ installing: null, ...(how === 'done' ? { ran: newest(this.kept.ran, was.version) } : {}) });
        if (how === 'full') this.keep({ full: true });
        else if (how !== 'busy') this.failedTo(was.version, how === 'refused' ? REFUSED : `Installing version ${was.version} didn’t work, so you still have ${version}. Your mail isn’t affected.`, how !== null);
      }
    }
    const r = this.ready;
    if (r && (compare(r.version, version) <= 0 || await sizeOf(this.at(r.name)) !== r.size)) this.keep({ ready: null });
    // Somebody who went back to an older version did that for a reason.
    if (this.ready && this.wentBack(this.ready.version)) this.keep({ ready: null });
    if (this.kept.ran !== newest(this.kept.ran, version)) this.keep({ ran: newest(this.kept.ran, version) });
  }
  /** surely: trying the same again would only end the same way. */
  private failedTo(version: string, why: string, surely: boolean) { this.keep({ failed: { version, why, times: surely ? CHANCES : (this.kept.failed?.version === version ? this.kept.failed.times : 0) + 1 } }); }
  private wentBack(to: string) { return !!this.kept.ran && compare(this.kept.ran, this.o.version) > 0 && compare(to, this.kept.ran) <= 0; }
  private async clear(what = /\.(dmg|exe|part)$/, except?: string) { for (const f of await readdir(this.o.dir).catch(() => [])) if (what.test(f) && f !== except) await rm(this.at(f), { force: true }).catch(() => {}); }

  // ---- looking ---------------------------------------------------------------------------------
  /** Resolves when it is known whether there is something newer; the download goes on after that. asked: somebody pressed the button. */
  check(asked = false): Promise<UpdateStatus> {
    if (this.o.off || this.getting || this.status.state === 'installing') return Promise.resolve(this.status);
    return this.looking ??= this.look(asked).then(() => this.status).finally(() => { this.looking = null; });
  }
  private async look(asked: boolean) {
    const { signal } = this.stop; if (asked) this.keep({ full: false });
    if (!this.ready && (asked || this.status.state !== 'manual')) this.set('checking'); // what is known already stays on screen while it looks by itself
    try {
      const release = await this.newest(signal);
      signal.throwIfAborted();
      this.failures = 0; this.next = this.now() + DAY + 3 * HOUR * this.random(); this.keep({ checked: this.now() });
      await this.decide(release, asked, signal); if (!this.getting && this.kept.trouble) this.keep({ trouble: null });
    } catch (e) { this.stopped(e, signal); }
  }
  private stopped(e: unknown, signal: AbortSignal) {
    if (signal.aborted) { if (this.ready) this.showReady(); else this.set(this.auto ? 'current' : 'off'); return; }
    const err = e instanceof UpdateError ? e : isFull(e) ? FULL() : new UpdateError('network', `${APP_NAME} couldn’t reach github.com to look for a newer version. It tries again by itself.`, e);
    console.error('updates:', err.kind, (err.cause as Error)?.message ?? '');
    this.next = this.now() + Math.min(DAY, HOUR * 2 ** this.failures++) + HOUR * this.random() / 4;
    // Not for somebody who was offline or away: only days count on which it tried and there was a connection.
    if (this.auto && (this.o.online?.() ?? true)) { const now = this.now(), day = Math.floor(now / DAY), t = this.kept.trouble; this.keep({ trouble: { since: Math.min(t?.since ?? now, now), days: (t?.days ?? 0) + (t?.day === day ? 0 : 1), day, full: err.kind === 'full' } }); }
    if (this.ready) this.showReady(); else if (this.status.state !== 'manual') { if (this.lost) this.showLost(); else this.set('failed', { message: err.message }); }
  }
  /** It has got nowhere for a month, whatever the reason, and it won't be long before that matters. So it can't stay a line in Options any more. */
  private get lost() { const t = this.kept.trouble; return !!t && t.days >= 5 && this.now() - t.since >= 30 * DAY; }
  private showLost() {
    const { seen, trouble } = this.kept, version = seen && compare(seen, this.o.version) > 0 ? seen : null;
    this.set('manual', { version, message: version && trouble?.full ? FULL().message : version ? `${APP_NAME} hasn’t managed to install it by itself for more than a month, but you can get it from the download page.` : `${APP_NAME} hasn’t been able to look for a new version for more than a month. Please see on the download page whether there is one.` });
  }

  private async newest(signal: AbortSignal): Promise<Release> {
    const source = this.source ??= await this.o.source(), chunks: Uint8Array[] = []; let size = 0;
    const r = await this.get(`${source.base}latest/download/${OFFER}`, {}, signal);
    if (r.status !== 200) throw new UpdateError('answer', `${APP_NAME} couldn’t find out whether there is a newer version. It tries again by itself.`, new Error(`answer ${r.status}`));
    for await (const c of r.body) { if ((size += c.length) > 1 << 20) throw new UpdateError('untrusted', DOUBT); chunks.push(c); }
    const text = Buffer.concat(chunks).toString(), trust = await import('./update-trust.ts');
    const read = (keys: unknown) => { try { return trust.readRelease(text, keys); } catch (e) { throw new UpdateError('untrusted', DOUBT, e); } };
    let known: Release | null = null, doubt: unknown; try { known = read(source.keys); } catch (e) { doubt = e; }
    if (known && compare(known.version, this.o.version) <= 0) return known; // nothing of it will be run
    // Before something new is believed: are the keys it was signed with still good today? If nobody can be asked, those built in have to do.
    const today = source.newerKeys && await trust.newerKeys(source.newerKeys, url => this.get(url, {}, signal)).catch(e => { signal.throwIfAborted(); console.error('updates: today’s keys', (e as Error).message); return null; });
    if (today) return read(today);
    if (!known) throw doubt;
    return known;
  }

  private async decide(r: Release, asked: boolean, signal: AbortSignal) {
    const { version } = this.o, file = r.files[fileFor(this.o.platform, this.o.arch)];
    // A release that was taken back isn't installed any more, even if it is here already.
    if (this.ready && compare(r.version, this.ready.version) < 0) { this.keep({ ready: null }); await this.clear(); }
    if (compare(r.version, version) <= 0) { this.set('current'); return; }
    if (this.kept.seen && compare(r.version, this.kept.seen) < 0) throw new UpdateError('answer', `The answer about newer versions was out of date. ${APP_NAME} asks again by itself.`);
    this.keep({ seen: r.version });
    const manual = (message: string) => this.set('manual', { version: r.version, message });
    if (!file) return manual('It isn’t made for this kind of computer.');
    const why = await this.o.installer.byHand(); if (why) return manual(why);
    if (!asked) {
      if (this.wentBack(r.version)) return manual(`You went back to ${version}, so ${APP_NAME} waits for a version after ${this.kept.ran}.`);
      if (this.kept.failed?.version === r.version && this.kept.failed.times >= CHANCES) return manual(this.kept.failed.why);
      if ((this.kept.damaged[file.sha256] ?? 0) >= TRIES) return manual('The download arrived damaged more than once.');
    }
    const name = fileFor(this.o.platform, this.o.arch);
    if (this.ready?.sha256 === file.sha256 && await sizeOf(this.at(name)) === file.size) return this.showReady();
    this.keep({ ready: null }); this.set('downloading', { version: r.version, progress: 0 });
    this.getting = this.download(r.version, name, file, signal).catch(e => this.stopped(e, signal)).finally(() => { this.getting = null; });
  }

  // ---- fetching --------------------------------------------------------------------------------
  /** Follows redirects, but only from one of GitHub's addresses to another. A server that falls silent is given up on. */
  private async get(url: string, headers: Record<string, string>, signal: AbortSignal) {
    const quiet = new AbortController(), timer = setTimeout(() => quiet.abort(new Error('silence')), SILENCE), both = AbortSignal.any([signal, quiet.signal]); timer.unref();
    try {
      for (let hops = 0; hops < 6; hops++) {
        const u = new URL(url);
        if (!(u.protocol === 'https:' && !u.port && !u.username && github(u.hostname)) && u.origin !== this.source?.also) throw new UpdateError('elsewhere', `Something on this network sent ${APP_NAME} somewhere other than GitHub for its new version, so it stopped. It tries again by itself.`, new Error(u.host));
        const r = await this.o.hop(url, headers, both);
        if (r.status !== 200 && r.status !== 206 && !(r.status >= 300 && r.status < 400 && r.location)) { clearTimeout(timer); quiet.abort(); return { status: r.status, body: (async function* () {})() }; }
        if (r.status < 300) {
          const body = (async function* () { try { for await (const c of r.body) { timer.refresh(); yield c; } } finally { clearTimeout(timer); } })();
          return { status: r.status, range: r.range, body };
        }
        url = new URL(r.location!, url).href;
      }
      throw new UpdateError('answer', `${APP_NAME} couldn’t find out whether there is a newer version. It tries again by itself.`, new Error('sent round in circles'));
    } catch (e) { clearTimeout(timer); throw e; }
  }

  private async download(version: string, name: string, f: { size: number; sha256: string }, signal: AbortSignal) {
    const part = `${f.sha256.slice(0, 16)}.part`, url = `${this.source!.base}download/v${version}/${name}`;
    mkdirSync(this.o.dir, { recursive: true }); await this.clear(undefined, part);
    const free = await (this.o.free ?? (d => statfs(d).then(s => s.bavail * s.bsize)))(this.o.dir);
    if (free < f.size - await sizeOf(this.at(part)) + ROOM) throw FULL();
    let shown = 0, fresh = false;
    for (let tries = 0; ; tries++) {
      let have = await sizeOf(this.at(part)); if (have > f.size) { await rm(this.at(part)); have = 0; }
      if (!have) fresh = true;
      try {
        if (have < f.size) {
          const r = await this.get(url, have ? { range: `bytes=${have}-` } : {}, signal), on = r.status === 206 && !!r.range?.startsWith(`bytes ${have}-`);
          if (!on) { fresh = true; have = 0; }
          if (!on && r.status !== 200) { await rm(this.at(part), { force: true }); throw new UpdateError('answer', `The new version couldn’t be downloaded. ${APP_NAME} tries again by itself.`, new Error(`answer ${r.status}`)); }
          const to = await open(this.at(part), on ? 'a' : 'w');
          try {
            for await (const c of r.body) {
              if (have + c.length > f.size) { have = Infinity; break; } // never more than was announced
              await to.write(c); have += c.length; signal.throwIfAborted();
              if (have / f.size - shown >= 0.01) { shown = have / f.size; this.set('downloading', { version, progress: shown }); }
            }
            await to.sync();
          } finally { await to.close(); }
          signal.throwIfAborted();
          if (have < f.size) throw new Error('cut off');
        }
        if (have === f.size && await hash(this.at(part)) === f.sha256) break;
      } catch (e) {
        if (signal.aborted || isFull(e) || e instanceof UpdateError) throw e;
        if (tries >= 3) throw new UpdateError('network', `The download of version ${version} was cut off. It goes on by itself.`, e);
        await new Promise(r => setTimeout(r, 1000 * tries)); continue; // goes on from where it was cut off
      }
      // Not what it should be. If it was put together from pieces, that may be why, and it gets one go from the start.
      await rm(this.at(part), { force: true }); shown = 0;
      if (fresh) { this.keep({ damaged: { [f.sha256]: (this.kept.damaged[f.sha256] ?? 0) + 1 } }); throw new UpdateError('damaged', `The new version arrived damaged, so ${APP_NAME} threw it away. It tries again by itself.`); }
    }
    await rename(this.at(part), this.at(name));
    this.keep({ ready: { version, name, ...f }, full: false, trouble: null }); this.showReady();
  }

  // ---- installing ------------------------------------------------------------------------------
  /** Whether closing Outlookout should install something. */
  get due() { return this.auto && !!this.ready && !(this.kept.failed?.version === this.ready.version && this.kept.failed.times >= CHANCES); }

  /** True: everything is in place, and install() only takes a moment. False: status says why not, and nothing has changed. Asked again meanwhile, it's the same answer. */
  prepare(): Promise<boolean> { return this.preparing ??= this.getReady().finally(() => { this.preparing = null; }); }
  private async getReady() {
    if (this.prepared) return true;
    if (this.ready && this.looking) { this.halt(); await this.looking; } // or what it finds would come in between
    const r = this.ready, { signal } = this.stop; if (!r || this.o.off) return false;
    this.set('installing', { version: r.version });
    try {
      const why = await this.o.installer.byHand(); if (why) { this.set('manual', { version: r.version, message: why }); return false; }
      // The download was checked when it came. That may be weeks ago, and it is about to be run.
      await this.unchanged(); await this.tidying;
      await this.o.installer.prepare(this.at(r.name), r.version, signal);
      signal.throwIfAborted();
      this.prepared = true; if (this.kept.full) this.keep({ full: false }); return true;
    } catch (e) {
      await this.o.installer.undo().catch(() => {});
      if (signal.aborted) { this.showReady(); return false; }
      const err = isFull(e) ? FULL() : e instanceof UpdateError ? e : new UpdateError('unfit', `Version ${r.version} couldn’t be installed, so you still have the one you had.`, e);
      console.error('updates:', err.kind, (err.cause as Error)?.message ?? err.message);
      if (err.kind === 'full') { this.keep({ full: true }); this.showReady(); }
      else if (err.kind === 'damaged') this.set('failed', { version: r.version, message: err.message });
      else { this.failedTo(r.version, err.message, err === e); this.set('manual', { version: r.version, message: err.message }); }
      return false;
    }
  }
  private async unchanged() {
    const r = this.ready!; if (await sizeOf(this.at(r.name)) === r.size && await hash(this.at(r.name)) === r.sha256) return;
    this.keep({ ready: null }); await this.clear(); this.next = this.now();
    throw new UpdateError('damaged', `The downloaded version has changed since it arrived, so ${APP_NAME} threw it away and gets it again.`);
  }
  /** The person decided not to close Outlookout after all. */
  async undo() { if (this.preparing) { this.halt(); await this.preparing; } if (!this.prepared) return; this.prepared = false; await this.o.installer.undo().catch(() => {}); if (this.ready) this.showReady(); }
  /**
   * The very last thing before this process ends. False if nothing comes of it. last: asked when there is no way back after that, whether to
   * start again afterwards, and with what; or whether to leave it for now.
   */
  async install(last: () => string[] | null | 'leave'): Promise<boolean> {
    const before = this.prepared; if (!await this.prepare()) return false;
    try {
      if (before) await this.unchanged(); // the question about unsent mail can stay open for hours
      const again = last(); if (again === 'leave') { await this.undo(); return false; }
      this.keep({ installing: { version: this.ready!.version } });
      await this.o.installer.finish(this.at(this.ready!.name), again); return true;
    }
    catch (e) { console.error('updates: could not start installing', e); await this.o.installer.undo().catch(() => {}); return false; } // counted at the next start, like any other that came to nothing
  }
}
const DOUBT = `There was an answer about a newer version, but no proof that it comes from ${APP_NAME}’s makers. So it was ignored.`;
export const REFUSED = `Your Mac didn’t let ${APP_NAME} replace itself. You can allow that in System Settings, under Privacy & Security > App Management, or install the new version by hand.`;

/** Copies built for a test ask another address and believe other keys. That is fixed when they are built: in a real one this is empty, whatever its surroundings say. */
const TEST = process.env.OUTLOOKOUT_UPDATE_TEST;
export async function source(): Promise<Source> {
  if (TEST) { const t = JSON.parse(TEST) as { base: string; keys: unknown }; return { base: t.base, also: new URL(t.base).origin, keys: t.keys, newerKeys: null }; }
  const { KEYS, NEWER_KEYS } = await import('./update-trust.ts');
  return { base: `https://github.com/${REPOSITORY}/releases/`, also: null, keys: KEYS, newerKeys: NEWER_KEYS };
}
