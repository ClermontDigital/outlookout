import { statfs } from 'node:fs/promises';
import type { AccountStatus, LookoutEvent } from '../shared/types.ts';
import { MailError, type Context, type Envelope, type Provider } from './provider.ts';
import { isDamage, type Row } from './store/db.ts';
import type { FolderRec, MailStore, Secret } from './store/mailstore.ts';
import { parseMail } from './mime.ts';
import { Rules } from './rules.ts';

export interface ManagerOptions {
  store: MailStore; emit: (e: LookoutEvent) => void;
  encrypt: (s: string) => Promise<string>; decrypt: (s: string) => Promise<string>;
  makeProvider: (ctx: Context) => Promise<Provider>;
  onFatal: (e: unknown) => void;
}
const FULL_EVERY = 5 * 60_000;
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(r => { if (signal?.aborted) return r(); const t = setTimeout(done, ms); function done() { clearTimeout(t); signal?.removeEventListener('abort', done); r(); } signal?.addEventListener('abort', done); });

/** One account's life: send what changed here, fetch what changed there, wait, repeat. Never gives up, never blocks the others. */
class Runner {
  readonly id: string;
  status: AccountStatus = { state: 'idle' };
  private o: ManagerOptions;
  private rules: Rules;
  private stopper = new AbortController();
  private nudge = new AbortController();
  private bodyNudge = new AbortController();
  private provider: Promise<Provider> | null = null;
  private wantFull = true;
  private wantQuick = false;
  private lastFull = 0;
  private urgent: number[] = [];
  private awaitingRules = new Set<number>();
  private finished: Promise<unknown> = Promise.resolve();
  private secretCache: Secret | null = null;

  constructor(id: string, o: ManagerOptions, rules: Rules) { this.id = id; this.o = o; this.rules = rules; }

  start() { this.finished = Promise.all([this.loop(), this.bodies(), this.outbox()]).catch(e => this.o.onFatal(e)); }
  async stop() { this.stopper.abort(); this.nudge.abort(); this.bodyNudge.abort(); await Promise.race([this.drop(), sleep(1500)]); await Promise.race([this.finished, sleep(2500)]); }
  /** Something needs doing now: a local change to send, or the person pressed Send/Receive. */
  wake(what: 'ops' | 'quick' | 'full') { if (what === 'full') this.wantFull = true; if (what === 'quick') this.wantQuick = true; this.nudge.abort(); this.bodyNudge.abort(); }
  fetchSoon(id: number) { this.urgent = [id, ...this.urgent.filter(x => x !== id)].slice(0, 20); this.bodyNudge.abort(); }
  signedIn() { this.secretCache = null; void this.drop(); this.wake('full'); }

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
      secret: async () => this.secretCache ??= JSON.parse(await this.o.decrypt(store.encryptedSecret(this.id) ?? '') || '{}'),
      saveSecret: async s => { this.secretCache = s; store.updateAccount(this.id, { secret: await this.o.encrypt(JSON.stringify(s)) }); },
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
        const full = this.wantFull || Date.now() - this.lastFull > FULL_EVERY;
        if (full || this.wantQuick || !this.nudgedForOpsOnly) {
          this.wantFull = this.wantQuick = false;
          if (full) this.setStatus({ state: 'syncing', message: this.lastFull ? 'Checking for mail…' : 'Downloading your mail…' });
          await p.sync(!full);
          if (full) this.lastFull = Date.now();
        }
        failures = 0;
        this.setStatus({ state: 'idle', lastSync: Date.now() });
        this.bodyNudge.abort();
        this.nudgedForOpsOnly = false;
        await p.wait(25_000, AbortSignal.any([signal, this.nudge.signal]));
        this.nudgedForOpsOnly = this.nudge.signal.aborted && !this.wantFull && !this.wantQuick;
      } catch (e) {
        if (signal.aborted) return;
        if (isDamage(e)) throw e;
        failures++; this.nudgedForOpsOnly = false;
        const err = e instanceof MailError ? e : null;
        if (!err) console.error('sync problem', (e as Error).stack);
        if (err?.kind === 'auth') { this.setStatus({ state: 'auth', message: err.message }); await sleep(30 * 60_000, AbortSignal.any([signal, this.nudge.signal])); continue; }
        this.setStatus(err?.kind === 'offline' ? { state: 'offline', message: err.message } : { state: 'error', message: err?.message ?? 'Something went wrong while checking for mail. Trying again shortly.' });
        await sleep(err?.retryAfter ?? Math.min(3000 * 2 ** Math.min(failures, 7), 5 * 60_000), AbortSignal.any([signal, this.nudge.signal]));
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
        const kind = e instanceof MailError ? e.kind : 'retry';
        if (kind === 'gone') { store.opDone(op.id); continue; }
        if (kind === 'offline' || kind === 'auth') throw e;
        if (kind === 'retry' && op.attempts < 8) { store.opRetry(op.id, (e as Error).message, (e as MailError).retryAfter ?? Math.min(2000 * 2 ** op.attempts, 120_000)); return; }
        // The server won't have it. Drop the change and re-read those folders so what's shown is the truth.
        console.error('change refused', op.kind, (e as Error).message);
        if (op.kind === 'move') store.undoMove(op);
        store.opDone(op.id);
        for (const f of [op.payload.from, op.payload.to, op.messageId ? store.message(op.messageId)?.folderId : null]) if (typeof f === 'number') store.setFolderState(f, { cursor: null, modseq: null, complete: false });
        this.wantFull = true;
      }
    }
  }

  private arrived(ids: number[], folder: FolderRec, first: boolean) {
    this.bodyNudge.abort();
    if (first || folder.role !== 'inbox' || !ids.length) return;
    if (this.rules.needBody) { for (const id of ids) { this.awaitingRules.add(id); this.fetchSoon(id); } return; }
    this.announce(this.rules.apply(ids));
  }
  private announce(ids: number[]) {
    const fresh = this.o.store.messages(ids).filter(m => !m.isRead && Date.now() - m.received < 2 * 86_400_000);
    if (fresh.length && this.o.store.settings().notifications) this.o.emit({ type: 'new-mail', messages: fresh });
  }

  /** Fill in message content in the background, newest first, with whatever is on screen jumping the queue. */
  private async bodies() {
    const { signal } = this.stopper, { store } = this.o, lanes = store.account(this.id).kind === 'graph' ? 3 : 8;
    let low = false, count = 0;
    while (!signal.aborted) {
      this.bodyNudge = new AbortController();
      const urgent = store.messages(this.urgent.splice(0)).filter(m => m.bodyState !== 1 && m.remoteId);
      if (count++ % 20 === 0) { const d = await statfs(store.dir); low = d.bavail * d.bsize < 1.5 * 2 ** 30; if (low) this.setStatus({ message: 'This computer is almost out of disk space, so older messages are not being downloaded.' }); }
      const batch = urgent.length ? urgent : low || this.status.state === 'auth' ? [] : store.wanted(this.id, lanes * 8);
      if (!batch.length) { await sleep(30_000, AbortSignal.any([signal, this.bodyNudge.signal])); continue; }
      const queue = [...batch], done: { id: number; raw: Buffer }[] = [];
      let pause = 0;
      const save = () => { const d = done.splice(0); if (d.length) { store.saveBodies(d); for (const b of d) if (this.awaitingRules.delete(b.id)) void parseMail(b.raw).then(p => this.announce(this.rules.apply([b.id], p.text))).catch(() => this.announce([b.id])); } };
      await Promise.all(Array.from({ length: Math.min(lanes, queue.length) }, async () => {
        for (let m = queue.shift(); m && !pause && !signal.aborted; m = queue.shift()) {
          if (this.urgent.length) { queue.length = 0; }
          try { done.push({ id: m.id, raw: await (await this.use()).fetchBody(m) }); if (urgent.length || done.length >= 8 || done.reduce((n, d) => n + d.raw.length, 0) > 8e6) save(); }
          catch (e) {
            if (isDamage(e)) throw e;
            const err = e instanceof MailError ? e : new MailError('retry', 'This message could not be downloaded. Trying again shortly.');
            if (err.kind === 'gone') store.bodyFailed(m.id, 'This message is no longer on the server.');
            else if (err.kind === 'rejected') store.bodyFailed(m.id, err.message);
            else { if (urgent.length) store.bodyFailed(m.id, err.message, 15_000); else if (err.kind === 'retry') store.bodyFailed(m.id, err.message, 60_000); pause = err.retryAfter ?? (err.kind === 'retry' ? 1000 : 15_000); }
          }
        }
      }));
      save();
      if (pause) await sleep(pause, AbortSignal.any([signal, this.bodyNudge.signal]));
    }
  }

  /** Send what is due. A message is marked as sending on disk first, so a crash can never send it twice without asking. */
  private async outbox() {
    const { signal } = this.stopper, { store } = this.o;
    const again = (id: number, state: string, error: string | null, inMs = 0) => { store.db.run('UPDATE outbox SET state=?, error=?, attempts=attempts+1, send_after=? WHERE message_id=?', state, error, Date.now() + inMs, id); this.touch(id); };
    for (const o of store.db.all<Row>("SELECT message_id id FROM outbox WHERE account_id=? AND state='sending'", this.id)) again(o.id, 'uncertain', 'Lookout closed while this was being sent, so it may or may not have gone. Check Sent Items before sending it again.');
    while (!signal.aborted) {
      const o = store.db.get<Row>("SELECT * FROM outbox WHERE account_id=? AND state='queued' AND send_after<=? ORDER BY send_after LIMIT 1", this.id, Date.now());
      if (!o) { await sleep(1000, signal); continue; }
      const id = o.message_id as number, envelope = JSON.parse(o.envelope) as Envelope & { mode: string; sourceId: number | null }, raw = store.raw(id);
      if (!raw) { again(id, 'failed', 'The contents of this message could not be read.'); continue; }
      store.db.run("UPDATE outbox SET state='sending', error=NULL WHERE message_id=?", id); this.touch(id);
      try {
        const { savedToSent } = await (await this.use()).send(raw, { from: envelope.from, to: envelope.to });
        const m = store.message(id)!, sent = store.role(this.id, 'sent');
        store.db.tx(() => {
          store.db.run('DELETE FROM outbox WHERE message_id=?', id);
          if (savedToSent) store.db.run('DELETE FROM messages WHERE id=?', id); // the server's own copy arrives in a moment
          else { store.db.run('UPDATE messages SET folder_id=?, received=? WHERE id=?', sent.id, Date.now(), id); store.queue(this.id, 'append', id, null, { to: sent.id }); }
        });
        store.onChange({ messages: [m.folderId, sent.id], folders: true });
        if (envelope.sourceId && envelope.mode !== 'new') store.setAnswered(envelope.sourceId, envelope.mode === 'forward' ? 'forwarded' : 'answered');
        this.wake(savedToSent ? 'quick' : 'ops');
      } catch (e) {
        if (isDamage(e)) throw e;
        const err = e as MailError & { uncertain?: boolean };
        if (err.uncertain) again(id, 'uncertain', 'The connection dropped just as this was being sent, so it may or may not have gone. Check Sent Items before sending it again.');
        else if (err.kind === 'rejected' || err.kind === 'gone') again(id, 'failed', err.message);
        else again(id, 'queued', err.message, err.retryAfter ?? Math.min(5000 * 2 ** Math.min(o.attempts, 6), 5 * 60_000));
        if (err.kind === 'auth') this.setStatus({ state: 'auth', message: err.message });
      }
    }
  }
  private touch(id: number) { const f = this.o.store.message(id)?.folderId; if (f) this.o.store.onChange({ messages: [f], folders: true, body: id }); }
}

export class Manager {
  private o: ManagerOptions;
  private runners = new Map<string, Runner>();
  readonly rules: Rules;
  constructor(o: ManagerOptions) { this.o = o; this.rules = new Rules(o.store); }
  start() { for (const a of this.o.store.accounts()) this.add(a.id); }
  add(id: string) {
    if (this.runners.has(id) || this.o.store.account(id).kind === 'local') return;
    const r = new Runner(id, this.o, this.rules); this.runners.set(id, r); r.start();
  }
  async remove(id: string) { const r = this.runners.get(id); this.runners.delete(id); await r?.stop(); }
  async stop() { await Promise.all([...this.runners.values()].map(r => r.stop())); }
  status(id: string): AccountStatus { return this.runners.get(id)?.status ?? { state: 'idle' }; }
  wake(what: 'ops' | 'quick' | 'full', id?: string) { for (const [k, r] of this.runners) if (!id || k === id) r.wake(what); }
  fetchSoon(accountId: string, messageId: number) { this.runners.get(accountId)?.fetchSoon(messageId); }
  signedIn(id: string) { const r = this.runners.get(id); if (r) r.signedIn(); else this.add(id); }
}
