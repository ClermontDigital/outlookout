import type { Address, Attendee, CalendarEvent, InviteInfo } from '../shared/types.ts';
import { LOCAL, nameFor, UTC, zone, zoneFromCities, zoneName, type Zone } from './timezones.ts';

// Times are handled as "wall" readings (the clock on the wall, written as if it were UTC) until the last moment,
// so a weekly 9 am meeting stays at 9 am when daylight saving starts.
const DAY = 86_400_000;
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
// An invitation is written by a stranger, and is read as soon as its message is shown. These are far more than a real
// one needs, and keep one that was made to be slow from holding everything up.
const MOST = { depth: 20, events: 1000, dates: 10_000, zones: 50, zoneParts: 200, zoneName: 200 };
const LAST_DAY = Date.UTC(9999, 11, 31) / DAY;

// ---- text to components and back ------------------------------------------------------------------
export interface Prop { name: string; params: Record<string, string>; value: string }
export interface Component { name: string; props: Prop[]; children: Component[] }

export function parseIcs(text: string): Component {
  const root: Component = { name: '', props: [], children: [] }, stack = [root];
  for (const line of text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n')) {
    const m = /^([\w-]+)\s*((?:;[^=:;]+=(?:"[^"]*"\s*|[^":;,]*)(?:,(?:"[^"]*"\s*|[^":;,]*))*)*):(.*)$/s.exec(line);
    if (!m) continue;
    const name = m[1]!.toUpperCase(), value = m[3]!, top = stack.at(-1)!;
    if (name === 'BEGIN') { const c = { name: value.trim().toUpperCase(), props: [], children: [] }; top.children.push(c); if (stack.length < MOST.depth) stack.push(c); continue; }
    if (name === 'END') { const i = stack.findLastIndex(c => c.name === value.trim().toUpperCase()); if (i > 0) stack.length = i; continue; }
    const params: Record<string, string> = {};
    for (const p of m[2]!.matchAll(/;([^=]+)=((?:"[^"]*"|[^";])*)/g)) params[p[1]!.toUpperCase()] = p[2]!.replace(/"/g, '').replace(/\^([n'^])/g, (_, c: string) => c === 'n' ? '\n' : c === "'" ? '"' : '^').trimEnd();
    top.props.push({ name, params, value });
  }
  return root;
}
const fold = (line: string) => {
  const out: string[] = []; let cur = '', bytes = 0;
  for (const ch of line) { const n = Buffer.byteLength(ch); if (bytes + n > 74) { out.push(cur); cur = ' '; bytes = 1; } cur += ch; bytes += n; }
  return [...out, cur].join('\r\n');
};
export function writeIcs(c: Component): string {
  const prop = (p: Prop) => fold(`${p.name}${Object.entries(p.params).map(([k, v]) => { const s = v.replace(/\^/g, '^^').replace(/\r?\n/g, '^n').replace(/"/g, "^'"); return `;${k}=${/[:;,]/.test(s) ? `"${s}"` : s}`; }).join('')}:${p.value.replace(/[\r\n]+/g, ' ')}`);
  return [`BEGIN:${c.name}`, ...c.props.map(prop), ...c.children.map(x => writeIcs(x).trimEnd()), `END:${c.name}`, ''].join('\r\n');
}
export const unescapeText = (s: string) => s.replace(/\\([\\;,nN])/g, (_, c: string) => /n/i.test(c) ? '\n' : c);
export const escapeText = (s: string) => s.replace(/[\\;,]/g, '\\$&').replace(/\r?\n/g, '\\n');
const get = (c: Component, name: string) => c.props.find(p => p.name === name);
const text = (c: Component, name: string) => unescapeText(get(c, name)?.value ?? '').trim();
const address = (p?: Prop) => p ? p.value.replace(/^\s*mailto:/i, '').trim() || (p.params.EMAIL ?? '') : '';

// ---- repeating rules --------------------------------------------------------------------------------
export interface Rule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'; interval: number; count?: number;
  /** Last allowed start: a real moment, or a wall reading. */
  until?: { at: number; wall: boolean };
  byDay?: { n: number; day: number }[]; byMonthDay?: number[]; byMonth?: number[]; bySetPos?: number[]; weekStart: number;
}
/** null when the rule uses parts we don't work out; the event is then shown once. */
export function parseRule(value: string): Rule | null {
  const p = Object.fromEntries(value.toUpperCase().split(';').map(x => x.split('=').map(y => y.trim()))) as Record<string, string | undefined>;
  if (!/^(DAILY|WEEKLY|MONTHLY|YEARLY)$/.test(p.FREQ ?? '') || p.BYYEARDAY || p.BYWEEKNO || p.BYHOUR?.includes(',') || p.BYMINUTE?.includes(',')) return null;
  const numbers = (s: string | undefined, most: number) => s === undefined ? s : [...new Set(s.split(',').map(Number))].filter(n => Number.isInteger(n) && Math.abs(n) <= most), until = p.UNTIL && stamp(p.UNTIL);
  return {
    freq: p.FREQ as Rule['freq'], interval: Math.max(1, parseInt(p.INTERVAL ?? '1') || 1), count: p.COUNT ? parseInt(p.COUNT) || undefined : undefined, weekStart: Math.max(0, DAYS.indexOf(p.WKST ?? 'MO')),
    until: until ? { at: until.date ? until.wall + DAY - 1000 : until.wall, wall: !until.utc } : undefined, byMonthDay: numbers(p.BYMONTHDAY, 31), byMonth: numbers(p.BYMONTH, 12), bySetPos: numbers(p.BYSETPOS, 366),
    byDay: p.BYDAY?.split(',').flatMap(d => { const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(d.trim()); return m ? [{ n: Number(m[1] ?? 0), day: DAYS.indexOf(m[2]!) }] : []; }),
  };
}
/** A rule as iCalendar writes it. An end that is a wall reading becomes a date. */
export const writeRule = (r: Rule) => [`FREQ=${r.freq}`, `INTERVAL=${r.interval}`, r.byDay && `BYDAY=${r.byDay.map(d => `${d.n || ''}${DAYS[d.day]}`).join(',')}`, r.byMonthDay && `BYMONTHDAY=${r.byMonthDay.join(',')}`, r.byMonth && `BYMONTH=${r.byMonth.join(',')}`, r.bySetPos && `BYSETPOS=${r.bySetPos.join(',')}`, `WKST=${DAYS[r.weekStart]}`,
  r.until && `UNTIL=${r.until.wall ? new Date(r.until.at).toISOString().slice(0, 10).replace(/-/g, '') : new Date(r.until.at).toISOString().replace(/[-:]|\.\d+/g, '')}`, r.count && `COUNT=${r.count}`].filter(Boolean).join(';');
const ymd = (day: number) => { const d = new Date(day * DAY); return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()] as const; };
const dayOf = (y: number, m: number, d: number) => Date.UTC(y, m, d) / DAY;
const weekday = (day: number) => ((day + 4) % 7 + 7) % 7;

/** Start times from a rule, as wall readings in order, beginning near `from`. The first start always counts. */
export function* repeats(rule: Rule, start: number, from = start): Generator<number> {
  const first = Math.floor(start / DAY), time = start - first * DAY, [y0, m0, d0] = ymd(first), week0 = first - (weekday(first) - rule.weekStart + 7) % 7;
  const wanted = rule.byDay && new Set(rule.byDay.map(x => x.n * 7 + x.day));
  /** Days in [a, b) that fit BYDAY (counted within that span), BYMONTHDAY and BYMONTH. */
  const within = (a: number, b: number): number[] => {
    const out: number[] = [];
    for (let d = a; d < b; d++) {
      const w = weekday(d); // any such day, the nth from the start, or the nth from the end
      if (wanted && !wanted.has(w) && !wanted.has((Math.floor((d - a) / 7) + 1) * 7 + w) && !wanted.has(w - (Math.floor((b - 1 - d) / 7) + 1) * 7)) continue;
      const [y, m, n] = rule.byMonthDay || rule.byMonth ? ymd(d) : [0, 0, 0];
      if (rule.byMonth && !rule.byMonth.includes(m + 1)) continue;
      if (rule.byMonthDay && !rule.byMonthDay.includes(n) && !rule.byMonthDay.includes(n - (dayOf(y, m + 1, 1) - dayOf(y, m, 1)) - 1)) continue;
      out.push(d);
    }
    return out;
  };
  const month = (y: number, m: number) => { const a = dayOf(y, m, 1), b = dayOf(y, m + 1, 1); return rule.byDay || rule.byMonthDay ? within(a, b) : d0 <= b - a && (!rule.byMonth || rule.byMonth.includes((m % 12) + 1)) ? [a + d0 - 1] : []; };
  const period = (k: number): number[] => {
    k *= rule.interval;
    if (rule.freq === 'DAILY') return within(first + k, first + k + 1);
    if (rule.freq === 'WEEKLY') return rule.byDay ? within(week0 + k * 7, week0 + k * 7 + 7) : within(first + k * 7, first + k * 7 + 1);
    if (rule.freq === 'MONTHLY') return month(y0, m0 + k);
    if (rule.byMonth) return [...rule.byMonth].sort((a, b) => a - b).flatMap(m => month(y0 + k, m - 1));
    if (rule.byDay || rule.byMonthDay) return within(dayOf(y0 + k, 0, 1), dayOf(y0 + k + 1, 0, 1));
    return dayOf(y0 + k, m0 + 1, 1) - dayOf(y0 + k, m0, 1) >= d0 ? [dayOf(y0 + k, m0, d0)] : [];
  };
  const length = { DAILY: 1, WEEKLY: 7, MONTHLY: 31, YEARLY: 366 }[rule.freq] * rule.interval, last = (LAST_DAY - first) / length;
  // The calendar itself repeats every 400 years, so a date not found by then never comes.
  let left = (rule.count ?? Infinity) - 1; const giveUp = rule.freq === 'YEARLY' ? 400 : 3000;
  yield start;
  // Without a count there is no need to step through the years before the part being looked at.
  // With a count every one before has to be counted. Nobody's series is older than a century and a half of days, so one that claims to be is cut off there.
  for (let k = rule.count ? 0 : Math.max(0, Math.floor((from / DAY - first) / length) - 1), empty = 0, steps = 0; k <= last && empty < giveUp && left > 0 && steps < 60_000; k++, steps++) {
    let days = period(k);
    if (rule.bySetPos) days = [...new Set(rule.bySetPos.map(p => days[p > 0 ? p - 1 : days.length + p]).filter(d => d !== undefined))].sort((a, b) => a - b);
    empty = days.length ? 0 : empty + 1;
    for (const d of days) if (d > first) { if (left-- <= 0) return; yield d * DAY + time; }
  }
}

// ---- dates and zones --------------------------------------------------------------------------------
function stamp(v: string): { wall: number; date: boolean; utc: boolean } | null {
  const m = /^\s*(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)?(Z)?)?/i.exec(v); if (!m) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
  return Number.isFinite(wall) ? { wall, date: m[4] === undefined, utc: Boolean(m[7]) } : null;
}
function duration(v: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(v.trim()); if (!m) return 0;
  const n = (i: number) => Number(m[i] ?? 0);
  return (m[1] === '-' ? -1 : 1) * (((n(2) * 7 + n(3)) * 24 + n(4)) * 3600 + n(5) * 60 + n(6)) * 1000;
}
/** A zone described inside the file itself, used when its name means nothing to us. */
function embedded(tz: Component): Zone | null {
  const offset = (v: string) => { const m = /^([+-])(\d\d)(\d\d)(\d\d)?/.exec(v.trim()); return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) * 1000 : 0; };
  const parts = tz.children.flatMap(c => {
    const start = stamp(get(c, 'DTSTART')?.value ?? ''), rule = get(c, 'RRULE'); if (!start) return [];
    return [{ start: start.wall, rule: rule ? parseRule(rule.value) : null, extra: c.props.filter(p => p.name === 'RDATE').flatMap(p => p.value.split(',')).flatMap(v => stamp(v)?.wall ?? []), from: offset(text(c, 'TZOFFSETFROM')), to: offset(text(c, 'TZOFFSETTO')) }];
  });
  if (!parts.length) return null;
  // Every change of the clocks, worked out once: a series can name thousands of dates.
  const changes = new Map<number, number>(), late = Date.UTC(2150, 0, 1);
  for (const p of parts) {
    for (const w of [p.start, ...p.extra]) if (!changes.has(w)) changes.set(w, p.to);
    if (p.rule?.freq === 'YEARLY') for (const w of repeats({ ...p.rule, byMonth: [p.rule.byMonth?.[0] ?? new Date(p.start).getUTCMonth() + 1] }, p.start, Date.UTC(1900, 0, 1))) { const u = p.rule.until; if (w > late || (u && (u.wall ? w : w - p.from) > u.at)) break; if (!changes.has(w)) changes.set(w, p.to); }
  }
  const all = [...changes].sort((a, b) => a[0] - b[0]), before = parts.reduce((a, b) => b.start < a.start ? b : a).from;
  return wall => {
    let from = 0, to = all.length;
    while (from < to) { const mid = (from + to) >> 1; if (all[mid]![0] <= wall) from = mid + 1; else to = mid; }
    return wall - (from ? all[from - 1]![1] : before);
  };
}
function zones(cal: Component) {
  const known = new Map<string, Zone>(), own = new Map<string, Component>();
  let room = MOST.zoneParts;
  for (const c of cal.children) if (c.name === 'VTIMEZONE' && (room -= c.children.length) >= 0) { const id = get(c, 'TZID')?.value.trim() ?? ''; if (!own.has(id)) own.set(id, c); }
  const find = (id: string): Zone => {
    if (id.length > MOST.zoneName || known.size > MOST.zones) return LOCAL;
    const name = zoneName(id); if (name) return zone(name);
    const inside = own.get(id.trim()), described = inside && embedded(inside); if (described) return described;
    const city = zoneFromCities(id); return city ? zone(city) : LOCAL;
  };
  return (id: string | undefined): Zone => { if (!id) return LOCAL; let z = known.get(id); if (!z) known.set(id, z = find(id)); return z; };
}

// ---- events ----------------------------------------------------------------------------------------
/** The parts of an event needed to work out every time it happens. */
export interface Repeating {
  wall: number; zone: Zone; rule: Rule | null;
  /** Length on the clock, or the exact length when it starts and ends in different zones. */
  length: number; exact?: boolean;
  /** Skipped starts, as moments; whole days skipped, as wall days. */
  skip?: Set<number>; skipDays?: Set<number>; extra?: number[];
}
export interface IcsEvent extends Repeating {
  uid: string; subject: string; location: string; notes: string; start: number; end: number; allDay: boolean;
  organizer: Address | null; attendees: Attendee[]; showAs: CalendarEvent['showAs']; category: string; reminderMinutes: number | null;
  cancelled: boolean; recurring: boolean;
  /** Which edition of the meeting this is: the higher number, or the later time with the same number, is newer. */
  sequence: number; stamp: number;
  /** The rule as written, if it's one we work out. */
  ruleText: string | null;
  /** The name of its time zone, or null if that is of its own making. */
  clock: () => string | null;
  /** Set when this replaces one date of a series: that date's original start. */
  replaces: number | null;
}
const moment = (e: Repeating, wall: number) => ({ start: e.zone(wall), end: e.exact ? e.zone(wall) + e.length : e.zone(wall + e.length) });

/** Every time an event happens between two moments, in order, at most `limit` of them. day is the date on its own clock. */
export function expand(event: Repeating, from: number, to: number, limit = 1000): { start: number; end: number; day: number }[] {
  const out: { start: number; end: number; day: number }[] = [], seen = new Set<number>(), { rule, skip, skipDays } = event;
  const add = (wall: number) => {
    const m = moment(event, wall);
    if (m.start >= to || (rule?.until && (rule.until.wall ? wall : m.start) > rule.until.at)) return false;
    if ((m.end > from || m.start >= from) && !seen.has(m.start) && !skip?.has(m.start) && !skipDays?.has(Math.floor(wall / DAY))) { seen.add(m.start); out.push({ ...m, day: Math.floor(wall / DAY) }); }
    return out.length < limit;
  };
  if (rule) { for (const wall of repeats(rule, event.wall, from - event.length - 2 * DAY)) if (!add(wall)) break; }
  else add(event.wall);
  for (const wall of event.extra ?? []) if (out.length < limit) add(wall);
  return out.sort((a, b) => a.start - b.start);
}

export function readEvents(ics: string): { method: string; events: IcsEvent[] } {
  const root = parseIcs(ics), cal = root.children.find(c => c.name === 'VCALENDAR') ?? root, zoneFor = zones(cal);
  let room = MOST.dates;
  const events = root.children.flatMap(c => c.name === 'VCALENDAR' ? c.children : [c]).filter(c => c.name === 'VEVENT').slice(0, MOST.events).flatMap((e): IcsEvent[] => {
    const time = (p?: Prop) => { const s = p && stamp(p.value); return s ? { ...s, zone: s.date ? LOCAL : s.utc ? UTC : zoneFor(p.params.TZID), id: s.utc ? 'Z' : p.params.TZID ?? '' } : null; };
    const start = time(get(e, 'DTSTART')); if (!start) return [];
    const end = time(get(e, 'DTEND')), long = get(e, 'DURATION'), midnight = (w: number) => w % DAY === 0;
    // Outlook marks some all-day events by a property while writing midnight-to-midnight times.
    const allDay = start.date || (/^TRUE$/i.test(text(e, 'X-MICROSOFT-CDO-ALLDAYEVENT')) && midnight(start.wall) && (!end || midnight(end.wall)));
    const exact = Boolean(end && !allDay && end.id !== start.id);
    let length = Math.max(0, end ? exact ? end.zone(end.wall) - start.zone(start.wall) : end.wall - start.wall : long ? duration(long.value) : 0);
    if (allDay) length = Math.max(DAY, Math.ceil(length / DAY) * DAY);
    length = Math.min(length, 36_525 * DAY);
    const many = (name: string) => { const all = e.props.filter(p => p.name === name).flatMap(p => p.value.split(',').map(value => ({ ...p, value }))).slice(0, room); room -= all.length; return all.flatMap(p => time(p) ?? []); };
    const rule = get(e, 'RRULE'), extra = many('RDATE').map(x => x.wall), skipped = many('EXDATE'), alarm = e.children.find(c => c.name === 'VALARM'), trigger = alarm && get(alarm, 'TRIGGER');
    const busy = (text(e, 'X-MICROSOFT-CDO-INTENDEDSTATUS') || text(e, 'X-MICROSOFT-CDO-BUSYSTATUS')).toUpperCase(), organizer = get(e, 'ORGANIZER'), replaces = time(get(e, 'RECURRENCE-ID'));
    const repeating: Repeating = { wall: start.wall, zone: allDay ? LOCAL : start.zone, length, exact, rule: rule ? parseRule(rule.value) : null, extra, skip: new Set(skipped.filter(x => !x.date && !allDay).map(x => x.zone(x.wall))), skipDays: new Set(skipped.filter(x => x.date || allDay).map(x => Math.floor(x.wall / DAY))) };
    return [{
      ...repeating, ...moment(repeating, start.wall), uid: text(e, 'UID'), subject: text(e, 'SUMMARY'), location: text(e, 'LOCATION'), notes: text(e, 'DESCRIPTION'), allDay,
      organizer: organizer ? { name: organizer.params.CN ?? '', address: address(organizer) } : null,
      attendees: e.props.filter(p => p.name === 'ATTENDEE' && !/^(ROOM|RESOURCE)$/i.test(p.params.CUTYPE ?? '')).map(p => ({ name: p.params.CN ?? '', address: address(p), response: ({ ACCEPTED: 'accepted', TENTATIVE: 'tentative', DECLINED: 'declined' } as Record<string, Attendee['response']>)[(p.params.PARTSTAT ?? '').toUpperCase()] ?? 'none' })),
      showAs: ({ FREE: 'free', TENTATIVE: 'tentative', OOF: 'oof', WORKINGELSEWHERE: 'elsewhere', BUSY: 'busy' } as Record<string, CalendarEvent['showAs']>)[busy] ?? (/^TRANSPARENT$/i.test(text(e, 'TRANSP')) ? 'free' : /^TENTATIVE$/i.test(text(e, 'STATUS')) ? 'tentative' : 'busy'),
      category: text(e, 'CATEGORIES').split(',')[0]!.trim(), reminderMinutes: trigger && !stamp(trigger.value) ? Math.max(0, Math.round(-duration(trigger.value) / 60_000)) : null,
      cancelled: /^CANCELLED$/i.test(text(e, 'STATUS')), recurring: Boolean(rule || extra.length), sequence: parseInt(text(e, 'SEQUENCE')) || 0, stamp: stamp(get(e, 'DTSTAMP')?.value ?? '')?.wall ?? 0, ruleText: repeating.rule && rule ? rule.value.trim().toUpperCase() : null, clock: () => nameFor(start.zone), replaces: replaces ? replaces.zone(replaces.wall) : null,
    }];
  });
  return { method: (get(cal, 'METHOD')?.value ?? '').trim().toUpperCase(), events };
}

/** What a meeting message is about, or null if it isn't one we can act on. organizer is the address replies go to. */
export function readInvite(ics: string): InviteInfo | null {
  const { method, events } = readEvents(ics), e = events.find(x => x.replaces === null) ?? events[0];
  if (!e || !/^(REQUEST|CANCEL|REPLY|PUBLISH|)$/.test(method)) return null;
  return { uid: e.uid, method: e.cancelled ? 'CANCEL' : (method || 'PUBLISH') as InviteInfo['method'], subject: e.subject, location: e.location, start: e.start, end: e.end, allDay: e.allDay, organizer: e.organizer?.address ?? '', recurring: e.recurring };
}

/** The answer to a meeting request, for sending back to its organiser. */
export function buildReply(ics: string, attendee: Address, response: 'accepted' | 'tentative' | 'declined', now = Date.now()): string {
  const cal = parseIcs(ics).children.find(c => c.name === 'VCALENDAR'), all = cal?.children.filter(c => c.name === 'VEVENT') ?? [], event = all.find(e => !get(e, 'RECURRENCE-ID')) ?? all[0];
  if (!cal || !event) throw new Error('This meeting request could not be read.');
  const prop = (name: string, value: string, params: Record<string, string> = {}): Prop => ({ name, value, params }), keep = (...n: string[]) => event.props.filter(p => n.includes(p.name));
  const invited = event.props.find(p => p.name === 'ATTENDEE' && address(p).toLowerCase() === attendee.address.toLowerCase()), name = attendee.name || invited?.params.CN;
  return writeIcs({
    name: 'VCALENDAR', props: [prop('PRODID', '-//Outlookout//Outlookout//EN'), prop('VERSION', '2.0'), prop('METHOD', 'REPLY')],
    children: [...cal.children.filter(c => c.name === 'VTIMEZONE'), {
      name: 'VEVENT', children: [], props: [...keep('UID', 'RECURRENCE-ID', 'ORGANIZER', 'DTSTART', 'DTEND', 'DURATION', 'SUMMARY', 'LOCATION', 'RRULE'), prop('SEQUENCE', get(event, 'SEQUENCE')?.value ?? '0'), prop('DTSTAMP', new Date(now).toISOString().replace(/[-:]|\.\d+/g, '')),
        prop('ATTENDEE', invited?.value ?? `mailto:${attendee.address}`, { PARTSTAT: response.toUpperCase(), ...name ? { CN: name } : {} }), prop('REQUEST-STATUS', '2.0;Success')],
    }],
  });
}
