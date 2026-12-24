import { isPersonal, isShared } from '../shared/accounts.ts';
import { answering, switchedOn, written } from '../shared/replies.ts';
import type { Account, AutomaticReplies, OutlookoutEvent } from '../shared/types.ts';
import { ago } from './clock.ts';
import { MailError } from './provider.ts';
import { isDamage, isStorage } from './store/db.ts';
import type { MailStore } from './store/mailstore.ts';
import type { GraphHttp } from './sync/graph-http.ts';
import { LOCAL, wallOf, zone, zoneFromCities, zoneName } from './timezones.ts';

const MINUTE = 60_000;
/** How often the server is asked, and how soon again when somebody pressed Send/Receive or the computer has just woken up. */
const EVERY = 15 * MINUTE, SOON = MINUTE, REFUSED = 6 * 60 * MINUTE;
const NONE: AutomaticReplies = { status: 'off', start: null, end: null, outsiders: 'all', inside: '', outside: '' };
const STATUS = { off: 'disabled', on: 'alwaysEnabled', scheduled: 'scheduled' } as const, WHO = { none: 'none', contacts: 'contactsOnly', all: 'all' } as const;
/** Microsoft's own examples write the same value as "scheduled" and as "Scheduled". */
const named = <K extends string>(names: Record<K, string>, value: unknown) => (Object.keys(names) as K[]).find(k => names[k].toLowerCase() === String(value).toLowerCase());

/**
 * A moment as Microsoft gives it: what a clock shows, and whose clock. When clocks go back an hour comes twice, so if the clock
 * showed this at the moment we had before, it is still that one. A name nobody knows most likely means the clock on this computer.
 */
function moment(d: any, before: number | null): number | null {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?)(?:\.\d+)?(Z|[+-]\d\d:\d\d)?$/i.exec(String(d?.dateTime ?? '')); if (!m) return null;
  if (m[2]) return Date.parse(m[1]! + m[2]);
  const wall = Date.parse(`${m[1]}Z`), id = String(d.timeZone || 'UTC'), name = zoneName(id) ?? zoneFromCities(id);
  return before !== null && wallOf(name, before) === wall ? before : (name ? zone(name) : LOCAL)(wall);
}
function fromGraph(s: any, personal: boolean, before: AutomaticReplies | null): AutomaticReplies {
  if (typeof s?.status !== 'string') throw new MailError('retry', 'Microsoft 365 didn\'t say how your automatic replies are set.');
  const inside = String(s.internalReplyMessage ?? ''), outside = String(s.externalReplyMessage ?? ''), one = personal && written(outside) ? outside : inside;
  return { status: named(STATUS, s.status) ?? 'off', start: moment(s.scheduledStartDateTime, before?.start ?? null), end: moment(s.scheduledEndDateTime, before?.end ?? null), outsiders: named(WHO, s.externalAudience) ?? 'none', inside: one, outside: personal ? one : outside, ...(personal ? { personal } : {}) };
}
/** Always as UTC, so it doesn't matter where the mailbox, its server and this computer think they are, nor what their clocks do meanwhile. */
const utc = (t: number) => ({ dateTime: new Date(t).toISOString().slice(0, 19), timeZone: 'UTC' });
function toGraph(r: AutomaticReplies) {
  return {
    status: STATUS[r.status], externalAudience: WHO[r.outsiders], internalReplyMessage: r.inside, externalReplyMessage: r.outside,
    ...(r.status === 'scheduled' ? { scheduledStartDateTime: utc(r.start!), scheduledEndDateTime: utc(r.end!) } : {}),
  };
}
/** What goes together: half of when they are sent would mean something nobody chose. */
const PARTS = [['status', 'scheduledStartDateTime', 'scheduledEndDateTime'], ['externalAudience'], ['internalReplyMessage'], ['externalReplyMessage']], TEXTS = ['internalReplyMessage', 'externalReplyMessage'];
/** Only what is different from what the person was looking at, so that what was written elsewhere in the meantime stays. What isn't sent stays as it is, says Microsoft. */
function changes(r: AutomaticReplies, seen: AutomaticReplies | null, personal: boolean): Record<string, unknown> {
  const all: Record<string, unknown> = toGraph(r), had: Record<string, unknown> | null = seen && toGraph(seen); if (!had) return all;
  const parts = PARTS.filter(p => p.some(k => JSON.stringify(all[k]) !== JSON.stringify(had[k])));
  // The one text of a personal account may be in either place. When it goes out, it has to be in both.
  if (personal && r.status !== 'off' && parts.length) parts.push(TEXTS);
  return Object.fromEntries(parts.flat().filter(k => k in all).map(k => [k, all[k]]));
}
function check(r: AutomaticReplies) {
  if (r.status !== 'scheduled') return;
  if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.start === null || r.end === null) throw new Error('Choose when your automatic replies start and end.');
  if (r.end <= r.start) throw new Error('The end has to be after the start.');
  if (r.end <= Date.now()) throw new Error('That time range is already over. Choose a later end.');
}
const refused = (e: unknown) => e instanceof MailError && e.kind === 'rejected';
/** saving: what somebody asked for, and what was there. Nothing is tried again by itself: when it finally got through, it might no longer be what they want. */
function explain(e: unknown, saving?: { asked: AutomaticReplies; was: AutomaticReplies | null }): unknown {
  if (!(e instanceof MailError)) return e;
  const { code = '', status = 0 } = e as { code?: string; status?: number }, say = (text: string) => new MailError(e.kind, text, e.retryAfter);
  if (/OofDuration/i.test(code)) return say('Microsoft 365 didn\'t accept that time range. The end has to be after the start and still to come. If it is, check that the clock on this computer is right.');
  if (/OofSettings/i.test(code)) return say('Microsoft 365 doesn\'t send a reply without any text. Write something first.');
  // Without an answer, or with a fault halfway, it may have got there after all. Then nothing is said about whether they are on, nor when that was never known.
  const now = Date.now(), want = switchedOn(saving?.asked, now), sure = !!saving?.was && e.kind !== 'offline' && ![500, 502, 504].includes(status) && want !== switchedOn(saving!.was, now);
  return say(`${saving ? `Your automatic replies couldn't be saved${sure ? `, so they ${want ? 'aren\'t' : 'are still'} on` : ''}.` : 'Your automatic replies can\'t be shown right now.'} ${e.message.replace(/Trying again shortly\.$/, 'Try again in a moment.')}`);
}

/** Automatic replies (out of office). The server sends them, whether or not Outlookout is open. Here is what it was last known to do. */
export class Replies {
  private o: { store: MailStore; graph: (accountId: string) => GraphHttp; emit: (e: OutlookoutEvent) => void; signal: AbortSignal; onFatal: (e: unknown) => void };
  private kept = new Map<string, AutomaticReplies | null>();
  /** What the windows were told. */
  private told = new Map<string, boolean>();
  private asked = new Map<string, { at: number; wait: number; failed: number }>();
  /** Changes begun and ended. An answer that was on its way meanwhile may be from before. */
  private turns = new Map<string, number>();
  private line = new Map<string, Promise<unknown>>();
  private timer: NodeJS.Timeout | undefined;
  constructor(o: Replies['o']) { this.o = o; o.signal.addEventListener('abort', () => clearTimeout(this.timer), { once: true }); }

  /** Sample accounts have no server. They keep their replies here, so that they can be tried. */
  here(a: Pick<Account, 'kind' | 'email' | 'config'>) { return a.kind === 'local' && !isShared(a) && a.email !== '' && this.o.store.kv('demo') !== null; }
  private asks(a: Pick<Account, 'kind' | 'config'>) { return a.kind === 'graph' && !isShared(a); }
  private key(id: string) { return `graph:${id}:replies`; }

  /** What was last heard. null: nothing yet. */
  known(id: string): AutomaticReplies | null {
    let r = this.kept.get(id);
    if (r === undefined) { const v = this.o.store.kv(this.key(id)); this.kept.set(id, r = v ? JSON.parse(v) as AutomaticReplies : null); }
    return r;
  }
  on(now = Date.now()): string[] { return this.o.store.accounts().filter(a => answering(this.known(a.id), now)).map(a => a.id); }
  private keep(id: string, r: AutomaticReplies) {
    if (!this.o.store.accounts().some(a => a.id === id)) return; // removed while the answer was on its way
    const text = JSON.stringify(r); if (text === JSON.stringify(this.known(id))) return;
    this.o.store.setKv(this.key(id), text); this.kept.set(id, r);
    this.told.delete(id); this.follow();
  }
  /** The server doesn't let us see them any more. What was true until now can end without us hearing, so nothing is claimed about it, and the bar goes. */
  private lose(id: string) {
    if (!this.known(id)) return;
    this.o.store.setKv(this.key(id), null); this.kept.set(id, null); this.told.delete(id); this.o.emit({ type: 'replies', accountId: id, on: false });
  }
  /** Tells the windows whose replies have begun or ended by the clock, and comes back when that happens next. */
  follow() {
    if (this.o.signal.aborted) return;
    const now = Date.now(); let next = Infinity;
    for (const { id } of this.o.store.accounts()) {
      const r = this.known(id), on = answering(r, now); if (!r) continue;
      if (this.told.get(id) !== on) { this.told.set(id, on); this.o.emit({ type: 'replies', accountId: id, on }); }
      if (r.status === 'scheduled') for (const t of [r.start, r.end]) if (t !== null && t > now) next = Math.min(next, t);
    }
    clearTimeout(this.timer);
    // Never long: a computer that sleeps, or whose clock is put right, would otherwise be late.
    if (next < Infinity) this.timer = setTimeout(() => { try { this.follow(); } catch (e) { this.o.onFatal(e); } }, Math.min(next - now, 20_000)).unref();
  }

  /** Asks the servers again, if that was long enough ago. soon: there is a reason to look now. */
  async look(only?: string, soon = false) {
    this.follow();
    await Promise.all(this.o.store.accounts().filter(a => this.asks(a) && (!only || a.id === only)).map(async a => {
      const last = this.asked.get(a.id);
      if (last && ago(last.at) < (soon ? last.failed ? 5000 : SOON : last.wait)) return;
      try { await this.fetch(a); } catch (e) { if (isDamage(e) || isStorage(e)) throw e; }
    }));
  }
  private async fetch(a: Pick<Account, 'id' | 'email'>): Promise<AutomaticReplies> {
    const turn = this.turns.get(a.id), failed = this.asked.get(a.id)?.failed ?? 0;
    this.asked.set(a.id, { at: Date.now(), wait: EVERY, failed });
    try {
      const r = fromGraph(await this.o.graph(a.id).get('/me/mailboxSettings/automaticRepliesSetting', { timeout: 20_000 }), isPersonal(a.email), this.known(a.id));
      if (this.turns.get(a.id) === turn) { this.asked.set(a.id, { at: Date.now(), wait: EVERY, failed: 0 }); this.keep(a.id, r); }
      return r;
    } catch (e) {
      const no = refused(e); if (no && this.turns.get(a.id) === turn) this.lose(a.id);
      this.asked.set(a.id, { at: Date.now(), wait: no ? REFUSED : Math.min(2 * MINUTE * 2 ** failed, 2 * EVERY), failed: failed + 1 });
      throw e;
    }
  }

  async get(id: string): Promise<AutomaticReplies> {
    const a = this.o.store.account(id);
    if (this.here(a)) return this.known(id) ?? NONE;
    if (!this.asks(a)) throw new Error('Automatic replies can\'t be set here for this account.');
    await this.line.get(id)?.catch(() => {});
    try { return await this.fetch(a); } catch (e) { throw explain(e); }
  }
  /**
   * Resolves to what the server has made of it, once it has. One change at a time, so the last one asked for is the one that stays.
   * seen: what the person changed it from, if that isn't what is known here. null: send everything, whatever was there.
   */
  set(id: string, r: AutomaticReplies, seen?: AutomaticReplies | null): Promise<AutomaticReplies> {
    const p = (this.line.get(id) ?? Promise.resolve()).catch(() => {}).then(() => this.write(id, r, seen)), done = () => { if (this.line.get(id) === p) this.line.delete(id); };
    this.line.set(id, p); p.then(done, done);
    return p;
  }
  /** Resolves when no change is on its way any more, however it ended. */
  async saved() { await Promise.allSettled(this.line.values()); }
  private async write(id: string, asked: AutomaticReplies, seen?: AutomaticReplies | null): Promise<AutomaticReplies> {
    const a = this.o.store.account(id), personal = isPersonal(a.email); check(asked);
    if (this.here(a)) { this.keep(id, asked); return asked; }
    if (!this.asks(a)) throw new Error('Automatic replies can\'t be set here for this account.');
    // Outside a personal account there is only outside, so that text goes in both places.
    const r = personal ? { ...asked, outside: asked.inside, outsiders: asked.outsiders === 'none' ? 'all' as const : asked.outsiders } : asked, turn = () => this.turns.set(id, (this.turns.get(id) ?? 0) + 1);
    const was = this.known(id), from = seen === undefined ? was : seen;
    const send = async (r: AutomaticReplies) => {
      const part = changes(r, from, personal); if (!Object.keys(part).length) return this.fetch(a);
      const { body } = await this.o.graph(id).call('PATCH', '/me/mailboxSettings', { body: { automaticRepliesSetting: part }, timeout: 20_000 });
      const next = fromGraph({ ...toGraph(was ?? r), ...part, ...(body?.automaticRepliesSetting ?? {}) }, personal, r); turn(); this.keep(id, next);
      this.asked.set(id, { at: Date.now(), wait: EVERY, failed: 0 });
      return next;
    };
    turn();
    try {
      try { return await send(r); }
      catch (e) {
        // "Only a future date range", says Microsoft, without saying whether it may have begun. If it may not, it begins again in a minute.
        if (r.status !== 'scheduled' || r.start! > Date.now() || r.end! <= Date.now() + 2 * MINUTE || (e as { status?: number }).status !== 400) throw e;
        return await send({ ...r, start: Date.now() + MINUTE });
      }
    } catch (e) {
      turn(); this.asked.delete(id); // it may have got there all the same, so find out soon
      if (refused(e)) void this.look(id).catch(this.o.onFatal); // perhaps nothing is allowed any more, and then the bar shouldn't stay
      throw explain(e, { asked, was });
    }
  }
}
