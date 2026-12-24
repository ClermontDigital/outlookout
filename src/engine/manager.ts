import { statfs } from 'node:fs/promises';
import { isShared } from '../shared/accounts.ts';
import type { AccountStatus, OutlookoutEvent } from '../shared/types.ts';
import { ago, LONGEST } from './clock.ts';
import { MailError, type Context, type Envelope, type Provider } from './provider.ts';
import { isDamage, isStorage, trouble, type Row } from './store/db.ts';
import type { FolderRec, MailStore, Secret } from './store/mailstore.ts';
import { parseMail, textOf } from './mime.ts';
import { Refusals } from './refusals.ts';
import { Rules } from './rules.ts';
import type { SecretHolder } from './sync/oauth.ts';

export interface ManagerOptions {
  store: MailStore; emit: (e: OutlookoutEvent) => void;
  encrypt: (s: string) => Promise<string>; decrypt: (s: string) => Promise<string>;
  makeProvider: (ctx: Context) => Promise<Provider>;
  onFatal: (e: unknown) => void;
}
interface RunnerOptions extends ManagerOptions { secrets: (accountId: string) => SecretHolder }
const FULL_EVERY = 5 * 60_000, LOCKED_OUT = 10 * 60_000;
const WHAT: Record<string, string> = { read: 'Marking a message as read or unread', flag: 'A flag', categories: 'A category', answered: 'A reply mark', move: 'Moving a message', delete: 'Deleting a message', append: 'A copy of a message', draft: 'A draft', folder: 'A change to a folder', event: 'A change to the calendar', contact: 'A change to a contact', task: 'A change to a task' };
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(r => { if (signal?.aborted) return r(); const t = setTimeout(done, ms); function done() { clearTimeout(t); signal?.removeEventListener('abort', done); r(); } signal?.addEventListener('abort', done); });

/** One account's life: send what changed here, fetch what changed there, wait, repeat. Never gives up, never blocks the others. */
class Runner {
  readonly id: string;
  status: AccountStatus = { state: 'idle' };
  private o: RunnerOptions;
  private rules: Rules;
  private stopper = new AbortController();
  private nudge = new AbortController();
  private bodyNudge = new AbortController();
  private provider: Promise<Provider> | null = null;
  private wantFull = true;
  private wantQuick = false;
  private lastFull = 0;
  private urgent: number[] = [];
  private refusals = new Refusals();
  /** Messages someone opened that couldn't be fetched, and when that was. They go first when it's time to try again. */
  private missed = new Map<number, number>();
  /** New mail that a rule can only deal with once it is here in full. Also on disk, as Outlookout can be closed before that. */
  private awaitingRules = new Set<number>();
  private finished: Promise<unknown> = Promise.resolve();
  private closing = false;
  private sending: Promise<unknown> | null = null;
  /** Taken by the server but not filed here yet, and whether the server files its own copy. These must never be sent again. */
  private accepted = new Map<number, { savedToSent: boolean; look?: boolean }>();
  private swept = false;
  /** A shared mailbox that can't be opened any more, and its mail that waits for that to change. */
  private closed = false;
  private locked = new Set<number>();
  /** What was noted in Mailbox Health about changes that were refused, and when. */
  private said = new Map<string, number>();

  constructor(id: string, o: RunnerOptions, rules: Rules) { this.id = id; this.o = o; this.rules = rules; }

  start() { this.finished = Promise.all([this.keep(() => this.loop()), this.keep(() => this.bodies()), this.keep(() => this.outbox())]); }
  /** Whatever happens in one of the loops, it goes on. Damage is reported, which repairs it; a full disk or a locked file is waited out. */
  private async keep(loop: () => Promise<void>) {
    const { signal } = this.stopper;
    for (let wait = 1000, began = Date.now(); !signal.aborted; began = Date.now()) {
      try { return await loop(); }
      catch (e) {
        if (isDamage(e)) return this.o.onFatal(e);
        if (signal.aborted) return;
        console.error('starting again after', (e as Error)?.stack ?? e);
        this.setStatus({ state: 'error', message: isStorage(e) ? trouble(e) : 'Something went wrong. Trying again shortly.' });
        wait = Date.now() - began > 60_000 ? 1000 : Math.min(wait * 2, 30_000);
        await sleep(wait, signal);
      }
    }
  }
  /** A message that is on its way gets a moment to finish, so it doesn't end as "may or may not have gone". */
  async stop() {
    this.closing = true;
    if (this.sending) await Promise.race([this.sending, sleep(4000)]);
    this.stopper.abort(); this.nudge.abort(); this.bodyNudge.abort();
    await Promise.race([this.drop(), sleep(1000)]); await Promise.race([this.finished, sleep(2000)]);
  }
  /** Something needs doing now: a local change to send, or the person pressed Send/Receive. */
  wake(what: 'ops' | 'quick' | 'full') {
    if (what === 'full') {
      this.wantFull = true; this.refusals.forget(); this.o.store.retryBodies(this.id);
      const again = [...this.missed.keys()].reverse(); this.missed.clear();
      for (const id of again) this.o.store.onChange({ body: id }); // whoever is looking at it asks for it
    }
    if (what === 'quick') this.wantQuick = true;
    this.nudge.abort(); this.bodyNudge.abort();
  }
  /** False if that failed just now, so there is something to say instead of another try. */
  fetchSoon(id: number): boolean {
    if (performance.now() - (this.missed.get(id) ?? -Infinity) < 30_000) return false;
    this.urgent = [id, ...this.urgent.filter(x => x !== id)].slice(0, 20); this.bodyNudge.abort();
    return true;
  }
  signedIn() { void this.drop(); this.wake('full'); }

  private setStatus(s: Partial<AccountStatus>) {
    const next = { ...this.status, ...s };
    if (s.state && s.state !== 'syncing') next.progress = undefined;
    if (s.state && s.message === undefined) next.message = undefined;
    if (JSON.stringify(next) === JSON.stringify(this.status)) return;
    this.status = next; this.o.emit({ type: 'accounts' });
  }
  private context(): Context {
    const { store } = this.o;
    return {
      store, accountId: this.id, signal: this.stopper.signal,
      ...this.o.secrets(this.id),
      status: s => this.setStatus(s),
      arrived: (ids, folder, first) => this.arrived(ids, folder, first),
      breathe: async () => { if (this.stopper.signal.aborted) throw new MailError('offline', 'Stopping'); await new Promise<void>(r => setImmediate(r)); await this.flush(); },
    };
  }
  /** One provider per account, however many loops ask for it at once. */
  use(): Promise<Provider> {
    if (!this.provider) { const p = this.provider = this.o.makeProvider(this.context()); p.catch(() => { if (this.provider === p) this.provider = null; }); }
    return this.provider;
  }
  private async drop() { const p = this.provider; this.provider = null; await p?.then(x => x.close()).catch(() => {}); }

  private async loop() {
    const { signal } = this.stopper;
    let failures = 0;
    while (!signal.aborted) {
      this.nudge = new AbortController();
      try {
        const p = await this.use();
        await this.flush();
        const full = this.wantFull || ago(this.lastFull) > FULL_EVERY;
        if (full || this.wantQuick || !this.nudgedForOpsOnly) {
          this.wantFull = this.wantQuick = false;
          if (full) this.setStatus({ state: 'syncing', message: this.lastFull ? 'Checking for mail…' : 'Downloading your mail…' });
          await p.sync(!full);
          if (full) this.lastFull = Date.now();
        }
        failures = 0; this.closed = false;
        for (const id of this.locked) { this.o.store.db.run("UPDATE outbox SET send_after=? WHERE message_id=? AND state='queued' AND error IS NOT NULL", Date.now(), id); this.locked.delete(id); }
        this.setStatus({ state: 'idle', lastSync: Date.now() });
        this.bodyNudge.abort();
        this.nudgedForOpsOnly = false;
        await p.wait(25_000, AbortSignal.any([signal, this.nudge.signal]));
        this.nudgedForOpsOnly = this.nudge.signal.aborted && !this.wantFull && !this.wantQuick;
      } catch (e) {
        if (signal.aborted) return;
        if (isDamage(e)) throw e;
        failures++; this.nudgedForOpsOnly = false;
        const err = e instanceof MailError ? e : isStorage(e) ? new MailError('retry', trouble(e)) : null;
        if (!err) console.error('sync problem', (e as Error).stack);
        if (err?.kind === 'auth') { this.setStatus({ state: 'auth', message: err.message }); await sleep(30 * 60_000, AbortSignal.any([signal, this.nudge.signal])); continue; }
        this.closed = err?.kind === 'closed';
        this.setStatus(err?.kind === 'offline' ? { state: 'offline', message: err.message } : { state: 'error', message: err?.message ?? 'Something went wrong while checking for mail. Trying again shortly.' });
        await sleep(err?.retryAfter ?? (this.closed ? LOCKED_OUT : Math.min(3000 * 2 ** Math.min(failures, 7), 5 * 60_000)), AbortSignal.any([signal, this.nudge.signal]));
      }
    }
  }
  private nudgedForOpsOnly = false;

  /** Replay changes made here, in order. Anything that can't be sent yet stays queued on disk. */
  private async flush() {
    const { store } = this.o;
    for (let op = store.nextOp(this.id); op && !this.stopper.signal.aborted; op = store.nextOp(this.id)) {
      try { await (await this.use()).execute(op); store.opDone(op.id); }
      catch (e) {
        if (isDamage(e)) throw e;
        if (isStorage(e)) throw e; // nothing to do with the change
        const kind = e instanceof MailError ? e.kind : 'retry';
        if (kind === 'gone') { store.opDone(op.id); continue; }
        if (kind === 'offline' || kind === 'auth' || kind === 'closed') throw e;
        // A busy server is asked again for days. Anything nobody foresaw gets a good few hours.
        if ((e as MailError).queued) { store.opRetry(op.id, (e as Error).message, (e as MailError).retryAfter ?? 1000, false); return; }
        if (kind === 'retry' && op.attempts < (e instanceof MailError ? 300 : 40)) { store.opRetry(op.id, (e as Error).message, (e as MailError).retryAfter ?? Math.min(2000 * 2 ** Math.min(op.attempts, 12), 600_000)); return; }
        // The server won't have it. Drop the change, say so, and re-read those folders so what's shown is the truth.
        console.error('change refused', op.kind, (e as Error).message);
        const why = e instanceof MailError ? e.message : 'The server did not accept it.', whole = ['draft', 'append'].includes(op.kind) && op.messageId ? store.message(op.messageId) : null;
        const said = `${WHAT[op.kind.split('-')[0]!] ?? 'A change'}${whole?.subject ? ` (“${whole.subject}”)` : ''} could not be saved to ${store.account(this.id).email}${whole ? ', so it is only on this computer' : ''}. ${why}`;
        // Where somebody may only read, everything they do is refused. Once an hour says as much as every time.
        if (ago(this.said.get(said) ?? 0) > 60 * 60_000) { this.said.set(said, Date.now()); store.vault.note('problem', said); }
        if (op.kind === 'move') store.undoMove(op); else store.refused(op, why);
        store.opDone(op.id);
        for (const f of [op.payload.from, op.payload.to, op.messageId ? store.message(op.messageId)?.folderId : null]) if (typeof f === 'number') store.setFolderState(f, { cursor: null, modseq: null, complete: false });
        this.wantFull = true;
      }
    }
  }

  private arrived(ids: number[], folder: FolderRec, first: boolean) {
    this.bodyNudge.abort();
    if (first || folder.role !== 'inbox' || !ids.length || isShared(this.o.store.account(this.id))) return;
    if (this.rules.needBody(this.id)) {
      const wait = this.o.store.messages(ids).filter(m => m.bodyState !== 1).map(m => m.id); // what is here in full already has only come back from another folder
      this.o.store.db.tx(() => { for (const id of wait) this.o.store.setKv(this.waits(id), '1'); });
      for (const id of wait) { this.awaitingRules.add(id); this.fetchSoon(id); }
      return;
    }
    this.announce(this.rules.apply(ids));
  }
  private waits(id: number | '') { return `sort:${this.id}:${id}`; }
  /** The rules for messages that have waited for their content, or that won't get any. What was moved or deleted meanwhile is left alone. */
  private async sort(got: { id: number; raw?: Buffer }[]) {
    const { store } = this.o, inbox = store.role(this.id, 'inbox').id, done: number[] = [];
    for (const { id, raw } of got) {
      this.awaitingRules.delete(id);
      const m = store.message(id);
      try {
        const text = m && raw ? textOf(await store.careful.read(m.content?.hash, () => parseMail(raw))) : undefined;
        // The note goes together with what the rule does, so that it is never done twice. And reading a large one takes a moment, in which it can be moved.
        if (store.message(id)?.folderId === inbox) this.announce(this.rules.apply([id], text, () => store.setKv(this.waits(id), null)));
        done.push(id);
      } catch (e) { if (isDamage(e)) throw e; if (!isStorage(e)) done.push(id); this.announce([id]); }
    }
    if (done.length) store.db.tx(() => { for (const id of done) store.setKv(this.waits(id), null); });
  }
  /** Those that were still waiting when Outlookout was closed. */
  private resume() {
    const { store } = this.o, key = this.waits(''), ids = store.db.all<{ k: string }>('SELECT key k FROM kv WHERE key>=? AND key<?', key, `${key}:`).map(r => Number(r.k.slice(key.length))), here: { id: number; raw?: Buffer }[] = [];
    for (const id of ids) { const m = store.message(id); if (m && m.bodyState !== 1) { this.awaitingRules.add(id); this.fetchSoon(id); } else here.push({ id, raw: store.raw(id) ?? undefined }); }
    return this.sort(here);
  }
  private announce(ids: number[]) {
    const fresh = this.o.store.messages(ids).filter(m => !m.isRead && Date.now() - m.received < 2 * 86_400_000);
    if (fresh.length && this.o.store.settings().notifications) this.o.emit({ type: 'new-mail', messages: fresh });
  }

  private next(limit: number) {
    const { store } = this.o, resting = this.refusals.resting(), first = this.missed.size ? store.wanted(this.id, 20, resting, [...this.missed.keys()]) : [];
    return first.length ? first : store.wanted(this.id, limit, resting);
  }
  /** Fill in message content in the background, newest first, with whatever is on screen jumping the queue. */
  private async bodies() {
    const { signal } = this.stopper, { store } = this.o, lanes = store.account(this.id).kind === 'graph' ? 3 : 8;
    let low = false, count = 0;
    await this.resume();
    while (!signal.aborted) {
      this.bodyNudge = new AbortController();
      const urgent = store.messages(this.urgent.splice(0)).filter(m => m.bodyState !== 1 && m.remoteId);
      if (count++ % 20 === 0) { const d = await statfs(store.dir); low = d.bavail * d.bsize < 1.5 * 2 ** 30; if (low) this.setStatus({ message: 'This computer is almost out of disk space, so older messages are not being downloaded.' }); }
      const batch = urgent.length ? urgent : low || this.closed || this.status.state === 'auth' || this.refusals.paused ? [] : this.next(lanes * 8);
      if (!batch.length) { await sleep(30_000, AbortSignal.any([signal, this.bodyNudge.signal])); continue; }
      const queue = [...batch], done: { id: number; raw: Buffer }[] = [];
      let pause = 0;
      const save = () => { const d = done.splice(0); if (d.length) { store.saveBodies(d); void this.sort(d.filter(b => this.awaitingRules.has(b.id))).catch(e => console.error('rules', e)); } };
      await Promise.all(Array.from({ length: Math.min(lanes, queue.length) }, async () => {
        for (let m = queue.shift(); m && !pause && !signal.aborted; m = queue.shift()) {
          if (this.urgent.length) { queue.length = 0; }
          if (!urgent.length && (this.refusals.paused || this.refusals.resting().includes(m.folderId))) continue;
          try { done.push({ id: m.id, raw: await (await this.use()).fetchBody(m) }); this.refusals.answered(m.id, m.folderId); this.missed.delete(m.id); if (urgent.length || done.length >= 8 || done.reduce((n, d) => n + d.raw.length, 0) > 8e6) save(); }
          catch (e) {
            if (isStorage(e)) { pause = 1; throw e; }
            const err = e instanceof MailError ? e : new MailError('retry', 'This message could not be downloaded. Trying again shortly.');
            if (urgent.length) { this.missed.delete(m.id); this.missed.set(m.id, performance.now()); if (this.missed.size > 20) this.missed.delete(this.missed.keys().next().value!); }
            if (err.kind === 'gone' || err.kind === 'rejected') {
              store.bodyFailed(m.id, err.kind === 'gone' ? 'This message is no longer on the server.' : err.message, this.refusals.refused(m.id, m.folderId));
              if (this.awaitingRules.has(m.id)) await this.sort([{ id: m.id }]); // as far as they can do without
            }
            else { if (urgent.length) store.bodyFailed(m.id, err.message, err.retryAfter ?? 15_000); else if (err.kind === 'retry') store.bodyFailed(m.id, err.message, 60_000); pause = err.retryAfter ?? (err.kind === 'retry' ? 1000 : 15_000); }
          }
        }
      }));
      save();
      if (pause) await sleep(pause, AbortSignal.any([signal, this.bodyNudge.signal]));
    }
  }

  /**
   * Send what is due. A message is marked as sending on disk first, so a crash can never send it twice without asking.
   * Once the server has taken it, nothing that goes wrong here may lead to it being sent again.
   */
  private async outbox() {
    const { signal } = this.stopper, { store } = this.o;
    const again = (id: number, state: string, error: string | null, inMs = 0, unclear = false) => { this.results.set(id, { state, error, at: Date.now() + inMs, unclear }); this.writeResults(); };
    this.writeResults();
    if (!this.swept) for (const o of store.db.all<Row>("SELECT message_id id FROM outbox WHERE account_id=? AND state='sending'", this.id)) again(o.id, 'uncertain', 'Outlookout closed while this was being sent, so it may or may not have gone. Check Sent Items before sending it again.');
    this.swept = true;
    while (!signal.aborted) {
      this.writeResults(); this.fileAccepted();
      const o = this.closing ? undefined : store.due(this.id)[0];
      if (!o) { await sleep(1000, signal); continue; }
      const id = o.message_id as number, envelope = JSON.parse(o.envelope) as Envelope, raw = store.raw(id);
      if (!raw) { again(id, 'failed', 'The contents of this message can’t be read any more. If it isn’t in Sent Items, please write it again.'); continue; }
      store.db.run("UPDATE outbox SET state='sending', error=NULL WHERE message_id=?", id); this.touch(id);
      try {
        const sending = this.use().then(p => p.send(raw, { from: envelope.from, to: envelope.to, unclear: envelope.unclear })); this.sending = sending.catch(() => {});
        this.accepted.set(id, await sending);
      } catch (e) {
        const err = e as MailError & { uncertain?: boolean; unclear?: boolean };
        if (err.unclear) again(id, 'uncertain', 'There is no copy of this message in Sent Items, but that doesn’t prove that it hasn’t gone. If you can, ask somebody you wrote to. If you send it anyway, they may get it twice.', 0, true);
        else if (err.uncertain) again(id, 'uncertain', err.kind === 'rejected' ? err.message : 'The connection dropped just as this was being sent, so it may or may not have gone. Check Sent Items before sending it again.');
        else if (err.kind === 'rejected' || err.kind === 'gone') again(id, 'failed', err.message);
        else if (err.kind === 'closed') { this.locked.add(id); again(id, 'queued', err.message, LOCKED_OUT); this.wake('quick'); }
        else again(id, 'queued', err.kind ? err.message : 'This could not be sent yet. Trying again shortly.', Math.min(err.retryAfter ?? 5000 * 2 ** Math.min(o.attempts, 6), err.retryAfter ? LONGEST : 5 * 60_000));
        if (err.kind === 'auth') this.setStatus({ state: 'auth', message: err.message });
      } finally { this.sending = null; }
      this.fileAccepted();
    }
  }
  /** How sending went, until that is on disk. Otherwise a full disk would leave a message at "sending" with nobody to try it again. */
  private results = new Map<number, { state: string; error: string | null; at: number; unclear: boolean }>();
  private writeResults() {
    for (const [id, r] of this.results) {
      // Waiting for the connection doesn't change what the person decided. Any other outcome is a new one.
      const envelope = r.unclear ? "json_set(envelope,'$.unclear',json('true'))" : r.state === 'queued' ? 'envelope' : "json_remove(envelope,'$.unclear')";
      this.o.store.db.run(`UPDATE outbox SET state=?, error=?, attempts=attempts+1, send_after=?, envelope=${envelope} WHERE message_id=?`, r.state, r.error, r.at, id); this.results.delete(id); this.touch(id);
    }
  }
  /** Out of the Outbox and into Sent Items. If this can't be written now it is done as soon as it can. */
  private fileAccepted() {
    const { store } = this.o;
    for (const [id, { savedToSent, look }] of this.accepted) {
      const m = store.message(id), sent = store.role(this.id, 'sent'), envelope = JSON.parse(store.db.get<Row>('SELECT envelope FROM outbox WHERE message_id=?', id)?.envelope ?? '{}') as { mode?: string; sourceId?: number | null };
      if (m) store.db.tx(() => {
        store.db.run('DELETE FROM outbox WHERE message_id=?', id);
        if (savedToSent) store.db.run('DELETE FROM messages WHERE id=?', id); // the server's own copy arrives in a moment
        else { store.db.run('UPDATE messages SET folder_id=?, received=? WHERE id=?', sent.id, Date.now(), id); store.queue(this.id, 'append', id, null, { to: sent.id, ...(look && { sent: true }) }); }
        if (envelope.sourceId && envelope.mode !== 'new') store.setAnswered(envelope.sourceId, envelope.mode === 'forward' ? 'forwarded' : 'answered');
      });
      this.accepted.delete(id);
      if (savedToSent) { if (m?.content) store.dropContent([m.content]); } else store.relabel([id]);
      if (m) store.onChange({ messages: [m.folderId, sent.id], folders: true });
      this.wake(savedToSent ? 'quick' : 'ops');
    }
  }
  private touch(id: number) { const f = this.o.store.message(id)?.folderId; if (f) this.o.store.onChange({ messages: [f], folders: true, body: id }); }
}

export class Manager {
  private o: ManagerOptions;
  private runners = new Map<string, Runner>();
  readonly rules: Rules;
  constructor(o: ManagerOptions) { this.o = o; this.rules = new Rules(o.store); }
  private secretCache = new Map<string, Secret>();
  /** Whose sign-in an account uses: a shared mailbox has none of its own. */
  private owner(id: string) { return this.o.store.accounts().find(a => a.id === id)?.config.sharedFrom ?? id; }
  /** An account's sign-in. Everything that uses it goes through here, so a renewed one is seen by all at once. */
  secrets(id: string): SecretHolder {
    const { store, encrypt, decrypt } = this.o, own = this.owner(id);
    return {
      // One that can't be read stays where it is: next time that may be different.
      secret: async () => { let s = this.secretCache.get(own); if (!s) { const read = JSON.parse(await decrypt(store.encryptedSecret(own) ?? '').catch((e: Error) => { throw new MailError('auth', e.message); }) || '{}') as Secret; this.secretCache.set(own, s = this.secretCache.get(own) ?? read); } return s; },
      saveSecret: async s => { this.secretCache.set(own, s); store.updateAccount(own, { secret: await encrypt(JSON.stringify(s)) }); },
    };
  }
  start() { for (const a of this.o.store.accounts()) this.add(a.id); }
  add(id: string) {
    if (this.runners.has(id) || this.o.store.account(id).kind === 'local') return;
    const r = new Runner(id, { ...this.o, secrets: x => this.secrets(x) }, this.rules); this.runners.set(id, r); r.start();
  }
  async remove(id: string) { const r = this.runners.get(id); this.runners.delete(id); await r?.stop(); this.secretCache.delete(id); }
  async stop() { await Promise.all([...this.runners.values()].map(r => r.stop())); }
  status(id: string): AccountStatus { return this.runners.get(id)?.status ?? { state: 'idle' }; }
  wake(what: 'ops' | 'quick' | 'full', id?: string) { for (const [k, r] of this.runners) if (!id || k === id) r.wake(what); }
  fetchSoon(accountId: string, messageId: number): boolean { return this.runners.get(accountId)?.fetchSoon(messageId) ?? false; }
  signedIn(id: string) {
    this.secretCache.delete(id);
    const r = this.runners.get(id); if (r) r.signedIn(); else this.add(id);
    for (const [k, x] of this.runners) if (k !== id && this.owner(k) === id) x.signedIn();
  }
}
