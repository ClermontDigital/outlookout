import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { seedBulk } from '../../src/engine/demo.ts';
import { bodyDocument, type Parsed } from '../../src/engine/mime.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { dateRange, parseSearch, sizeRange } from '../../src/engine/store/query.ts';
import { finder } from '../../src/shared/found.ts';
import type { MessageQuery } from '../../src/shared/types.ts';

type T = { after(fn: () => void): void };
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-search-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const NOW = new Date(2026, 11, 16, 14, 30); // a Wednesday
const day = (t: number) => { if (!Number.isFinite(t)) return t > 0 ? 'on' : 'ever'; const d = new Date(t); assert.equal(d.getHours() + d.getMinutes(), 0, 'dates start at midnight'); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const range = (s: string, locale = 'en-GB', now = NOW) => { const r = dateRange(s, now, locale); return r && `${day(r[0])} ${day(r[1])}`; };

test('dates are understood the way people write them', () => {
  const cases: Record<string, string> = {
    today: '2026-12-16 on', yesterday: '2026-12-15 2026-12-16', 'this week': '2026-12-14 on', 'last week': '2026-12-7 2026-12-14', 'Last Week': '2026-12-7 2026-12-14', last_week: '2026-12-7 2026-12-14',
    'this month': '2026-12-1 on', 'last month': '2026-11-1 2026-12-1', 'this year': '2026-1-1 on', 'last year': '2025-1-1 2026-1-1',
    'last 7 days': '2026-12-9 on', 'past 3 months': '2026-9-16 on', 'past week': '2026-12-9 on', '3 days ago': '2026-12-13 2026-12-14', 'two weeks ago': '2026-11-30 2026-12-7', 'a month ago': '2026-11-1 2026-12-1',
    monday: '2026-12-14 2026-12-15', wednesday: '2026-12-16 on', 'last wednesday': '2026-12-9 2026-12-10', thu: '2026-12-10 2026-12-11', 'last friday': '2026-12-11 2026-12-12',
    december: '2026-12-1 on', november: '2026-11-1 2026-12-1', 'last december': '2025-12-1 2026-1-1', 'march 2025': '2025-3-1 2025-4-1', 'Mar 2025': '2025-3-1 2025-4-1', '2025 sept': '2025-9-1 2025-10-1',
    '12 march': '2026-3-12 2026-3-13', 'March 12th': '2026-3-12 2026-3-13', '24 december': '2025-12-24 2025-12-25', '3 of march, 2024': '2024-3-3 2024-3-4', '12-Dec-2025': '2025-12-12 2025-12-13', 'december 25 2025': '2025-12-25 2025-12-26',
    2025: '2025-1-1 2026-1-1', 2026: '2026-1-1 on', '2025-03': '2025-3-1 2025-4-1', '2025-03-09': '2025-3-9 2025-3-10', '03/2025': '2025-3-1 2025-4-1',
    '1/12/2026': '2026-12-1 2026-12-2', '1.12.2026': '2026-12-1 2026-12-2', '1/12/26': '2026-12-1 2026-12-2', '1/12': '2026-12-1 2026-12-2', '24/12': '2025-12-24 2025-12-25', '12/25/2025': '2025-12-25 2025-12-26',
    '>=1/12/2026': '2026-12-1 on', '>= 1/12/2026': '2026-12-1 on', '>1/12/2026': '2026-12-2 on', '<1/12/2026': 'ever 2026-12-1', '<=1/12/2026': 'ever 2026-12-2', '>today': '2026-12-17 on', '<last week': 'ever 2026-12-7',
    '1/11/2026..5/11/2026': '2026-11-1 2026-11-6', 'jan..mar 2026': '2026-1-1 2026-4-1', 'monday..today': '2026-12-14 on',
  };
  assert.deepEqual(Object.fromEntries(Object.keys(cases).map(k => [k, range(k)])), cases);
  for (const odd of ['', 'soon', 'marketing', '31/2/2026', '13/13/2026', '0/0', '99', '2026-13', '12 march 3', 'march march', '1..2..3', 'last', 'ago', '-1 days ago', '1/12/20260', '>']) assert.equal(range(odd), null, odd);
});

test('the order of day and month is the one this computer uses, and other languages have their own names', () => {
  assert.equal(range('1/12/2025', 'en-US'), '2025-1-12 2025-1-13'); assert.equal(range('1/12/2025', 'en-AU'), '2025-12-1 2025-12-2'); assert.equal(range('25/12/2025', 'en-US'), '2025-12-25 2025-12-26');
  assert.equal(range('märz 2025', 'de'), '2025-3-1 2025-4-1'); assert.equal(range('march 2025', 'de'), '2025-3-1 2025-4-1'); assert.equal(range('dienstag', 'de'), '2026-12-15 2026-12-16');
  assert.equal(range('last week', 'en-GB', new Date(2026, 11, 13, 23)), '2026-11-30 2026-12-7', 'a Sunday belongs to the week before Monday, as in the list');
  assert.equal(range('last month', 'en-GB', new Date(2026, 0, 31)), '2025-12-1 2026-1-1'); assert.equal(range('february', 'en-GB', new Date(2026, 0, 31)), '2025-2-1 2025-3-1');
});

test('sizes are understood with a unit, a comparison or one of the names Outlook has for them', () => {
  const MB = 1024 ** 2;
  assert.deepEqual(['>5mb', '> 5 MB', '5mb', '<1.5mb', '<=10kb', '1mb..2mb', '100', 'tiny', 'very large', 'enormous'].map(sizeRange), [[5 * MB + 1, Infinity], [5 * MB + 1, Infinity], [5 * MB, Infinity], [0, 1.5 * MB], [0, 10241], [MB, 2 * MB + 1], [100, Infinity], [0, 10240], [500 * 1024, MB], [5 * MB, Infinity]]);
  for (const odd of ['', 'big', '5tb', '>', 'mb', '1..', '5 mb or so']) assert.equal(sizeRange(odd), null, odd);
});

const mail = (n: number, o = {}) => ({ remoteId: `r${n}`, messageId: `<${n}@example.com>`, subject: `Message ${n}`, from: { name: `Sender ${n}`, address: `s${n}@example.com` }, to: [{ name: 'Me', address: 'me@example.com' }], received: Date.now() - n * 60_000, size: 1000, isRead: true, flag: 0 as const, hasAttachments: false, ...o });
/** Two accounts with a few folders, everything indexed. */
function box(t: T) {
  const s = new MailStore(temp(t)), account = (email: string) => s.addAccount({ kind: 'local', email, name: email, config: {} }), a = account('home@example.com'), b = account('work@example.com');
  const role = (r: 'inbox' | 'sent' | 'trash' | 'junk', id = a) => s.role(id, r).id, jobs = s.createFolder(a, null, 'Jobs').id, bridge = s.createFolder(a, jobs, 'Bridge Street').id, old = s.createFolder(a, role('trash'), 'Old jobs').id;
  let n = 0;
  const put = (folder: number, subject: string, o = {}) => s.insert(s.folder(folder).accountId, folder, { ...mail(++n, o), subject });
  const index = () => s.search.add((s.db.all('SELECT * FROM messages') as Record<string, never>[]).map(m => ({ id: m.id, subject: m.subject, sender: `${m.from_name} ${m.from_addr}`, recipients: m.to_text, body: m.preview, files: '' })));
  const query = (search: string, o: Partial<MessageQuery> = {}): MessageQuery => ({ folder: role('inbox'), filter: 'all', sort: 'date', desc: true, scope: 'folder', search, ...o });
  const find = (search: string, o: Partial<MessageQuery> = {}) => {
    const q = query(search, o), l = s.layout(q), rows = s.page(q, 0, 99);
    assert.equal(l.total, rows.length); assert.deepEqual(s.ids(q, 0, 99), rows.map(r => r.id)); rows.forEach((r, i) => assert.equal(s.locate(q, r.id), i));
    return Object.assign(rows.map(r => r.subject), { found: l.found! });
  };
  return { s, a, b, role, jobs, bridge, old, put, index, find, query };
}

test("the README's examples and Outlook's own words find mail", async t => {
  const { s, a, role, put, index, find } = box(t), now = new Date(), days = (n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n, 12).getTime(), monday = (now.getDay() + 6) % 7;
  put(role('inbox'), 'Quote', { received: days(monday + 3), hasAttachments: true, from: { name: 'Anna Berg', address: 'anna@example.com' } });
  put(role('inbox'), 'Lunch', { received: Date.now(), isRead: false, flag: 1, from: { name: 'Bob Hall', address: 'bob@example.com' } });
  put(role('inbox'), 'Plans', { received: days(800), size: 6 * 1024 ** 2, importance: 2, categories: ['Blue category'] });
  const filed = put(s.createFolder(a, null, 'Projects').id, 'Site plan'); index();
  const examples = [...readFileSync(new URL('../../README.md', import.meta.url), 'utf8').matchAll(/`([a-z]+:[^`]*)`/g)].map(m => m[1]!).filter(e => !/^(?:https?|npm)/.test(e));
  assert.ok(examples.includes('received:last week'), examples.join());
  for (const e of examples.filter(e => !e.endsWith(':'))) assert.deepEqual([find(e).length > 0, find(e).found.notes], [true, []], e);
  s.remove([filed], true);
  const cases: Record<string, string[]> = {
    'received:last week': ['Quote'], 'received: last week': ['Quote'], 'received:last week quote': ['Quote'], 'received:last week lunch': [], 'received:"last week"': ['Quote'], '-received:last week': ['Lunch', 'Plans'], 'received:today': ['Lunch'],
    [`received:>=${new Date(days(20)).toLocaleDateString()}`]: ['Lunch', 'Quote'], [`before:${new Date(days(20)).toLocaleDateString()}`]: ['Plans'], 'after:last year -is:unread quote': days(monday + 3) >= new Date(now.getFullYear(), 0).getTime() ? ['Quote'] : [],
    'hasattachments:yes': ['Quote'], 'hasattachment:no': ['Lunch', 'Plans'], 'has:attachment': ['Quote'], 'has:flag': ['Lunch'], 'is:unread': ['Lunch'], 'isread:no': ['Lunch'], 'read:yes': ['Quote', 'Plans'], 'size:>5mb': ['Plans'], 'messagesize:enormous': ['Plans'],
    'importance:high': ['Plans'], 'category:blue': ['Plans'], 'category:Blue category': ['Plans'], 'category:"Blue category"': ['Plans'], 'category:%': [], 'from:anna': ['Quote'], 'from: anna': ['Quote'], 'from:(anna OR bob)': ['Lunch', 'Quote'], '(anna OR bob) quote': ['Quote'],
    'is:unread OR from:anna': ['Lunch', 'Quote'], 'quote OR lunch': ['Lunch', 'Quote'], '-from:anna -from:bob': ['Plans'], 'NOT quote': ['Lunch', 'Plans'], 'not from:anna': ['Lunch', 'Plans'], '“anna berg”': ['Quote'], 'received:(>=today)': ['Lunch'],
  };
  for (const [q, want] of Object.entries(cases)) { const r = find(q); assert.deepEqual([[...r], r.found.notes], [want, []], q); }
  s.close();
});

test('what the search can\'t make sense of is left out and said, never a silent nothing', t => {
  const { s, role, put, index, find } = box(t);
  put(role('inbox'), 'Budget'); put(role('inbox'), 'Lunch'); index();
  const said = (q: string, want: string[], note: RegExp) => { const r = find(q); assert.deepEqual([...r], want, q); assert.equal(r.found.notes.length, 1, q); assert.match(r.found.notes[0]!, note); };
  said('received:lst week', [], /“lst week” isn't a date.*last week/); said('budget received:sometime', ['Budget'], /“sometime” isn't a date/); said('budget before:31/2/2026', ['Budget'], /“31\/2\/2026” isn't a date/);
  said('size:big', [], /isn't a size.*size:>5mb/); said('is:purple budget', ['Budget'], /is:purple.*is:unread/); said('has:wings', [], /has:attachment/); said('hasattachment:maybe', [], /yes or no/); said('importance:very', [], /high, normal or low/);
  said('in:nowhere budget', ['Budget'], /no folder called “nowhere”/); said('form:anna', [], /“form:” isn't one of the search words/); said('from:', [], /Type something after from:/); said('***', [], /nothing in this to search for/);
  for (const plain of ['re: budget', 'Re:budget', 'budget 12:30', 'https://example.com/a', 'a:b']) assert.deepEqual(find(plain).found.notes, [], plain);
  s.close();
});

test('odd input never fails, however long or deep', t => {
  const { s, role, put, index, find } = box(t); put(role('inbox'), 'Budget'); index();
  for (const odd of ['"', '((', '))', ')budget(', '(budget', '-', '--', '- budget', 'NOT', 'NOT NOT', 'OR OR', 'AND', 'budget OR', 'OR budget', '-(', '-()', 'from:()', 'from:from:from:', 'received:', 'received:""', 'received:(', 'in:/', 'in:%', "in:'", 'category:\\', '{subject}:x', 'NEAR(a b)', 'x*y^2', '日本語', '\u0000', '(a OR (NOT b AND is:read OR '.repeat(200), '('.repeat(5000), '-'.repeat(5000), 'NOT '.repeat(2000), 'word '.repeat(5000), '"'.repeat(999)]) for (const scope of ['folder', 'all'] as const) assert.doesNotThrow(() => find(odd, { scope }), odd.slice(0, 40));
  assert.deepEqual([...find(')budget('), ...find('(budget'), ...find('budget OR'), ...find('budget -')], ['Budget', 'Budget', 'Budget', 'Budget']);
  s.close();
});

test('in: looks in a folder and those inside it, by any name people use for it', t => {
  const { s, b, role, jobs, bridge, old, put, index, find } = box(t);
  put(role('inbox'), 'plan inbox'); put(jobs, 'plan jobs'); put(bridge, 'plan bridge'); put(role('sent'), 'plan sent'); put(role('trash'), 'plan deleted'); put(old, 'plan old'); put(role('junk'), 'plan junk'); put(role('inbox', b), 'plan work'); index();
  const where = (q: string, o = {}) => find(q, o).map(x => x.replace('plan ', '')).sort().join();
  assert.equal(where('in:jobs plan'), 'bridge,jobs', 'the folder being looked at makes no difference'); assert.equal(where('in:Bridge Street'), 'bridge'); assert.equal(where('in:"bridge street" plan'), 'bridge'); assert.equal(where('in:jobs/bridge street'), 'bridge'); assert.equal(where('in:bri'), 'bridge');
  assert.equal(where('in:sent items plan'), 'sent'); assert.equal(where('in:sent plan'), 'sent'); assert.equal(where('in:deleted items'), 'deleted,old'); assert.equal(where('in:trash plan'), 'deleted,old'); assert.equal(where('in:spam'), 'junk'); assert.equal(where('plan -in:jobs', { scope: 'account' }), 'deleted,inbox,junk,old,sent');
  assert.equal(where('in:inbox'), 'inbox'); assert.equal(where('in:inbox', { scope: 'all' }), 'inbox,work'); assert.equal(where('in:inbox', { folder: 'inboxes' }), 'inbox,work');
  s.close();
});

test('searching a whole mailbox leaves out Junk Email and Deleted Items, says how much is there, and looks there when asked', t => {
  const { s, b, role, old, put, index, find } = box(t);
  put(role('inbox'), 'plan inbox'); put(role('sent'), 'plan sent'); put(role('trash'), 'plan deleted'); put(old, 'plan old'); put(role('junk'), 'plan junk'); put(role('junk', b), 'plan work junk'); put(role('junk'), 'other'); index();
  for (const sort of ['date', 'subject'] as const) {
    const all = find('plan', { scope: 'account', sort }); assert.deepEqual([...all].sort(), ['plan inbox', 'plan sent']); assert.equal(all.found.aside, 3);
    assert.equal(find('plan', { scope: 'all', sort }).found.aside, 4);
    const more = find('plan', { scope: 'all', sort, everywhere: true }); assert.equal(more.length, 6); assert.equal(more.found.aside, 0);
  }
  const junk = find('plan', { folder: role('junk'), scope: 'folder' }); assert.deepEqual([...junk], ['plan junk'], 'searching the folder itself is asking for it'); assert.equal(junk.found.aside, 0);
  s.close();
});

test('the words to mark are the ones that were looked for, whatever their capitals and accents', () => {
  const words = (q: string) => parseSearch(q).words, mark = (q: string, text: string) => { let out = '', at = 0; for (const [a, b] of finder(words(q))?.(text) ?? []) { out += `${text.slice(at, a)}[${text.slice(a, b)}]`; at = b; } return out + text.slice(at); };
  assert.deepEqual(words('from:anna budget -lunch subject:"site plan" received:last week'), [{ text: 'anna', field: 'from', exact: false }, { text: 'budget', field: '', exact: false }, { text: 'site plan', field: 'subject', exact: true }]);
  assert.equal(mark('cafe bud', 'The CAFÉ’s budget, rebudgeted'), 'The [CAFÉ]’s [bud]get, rebudgeted'); assert.equal(mark('"site plan"', 'Site  plan, site planning, SITE-PLAN'), '[Site  plan], site planning, [SITE-PLAN]');
  assert.equal(mark('anna@example.com', 'Anna <anna@example.com>'), 'Anna <[anna@example.com]>'); assert.equal(mark('a+b (c', 'a+b c.d'), '[a+b] [c].d'); assert.equal(mark('strasse', 'İstanbul Straße strasse 👍 Strasse'), 'İstanbul Straße [strasse] 👍 [Strasse]');
  assert.equal(finder(words('is:unread')), null);
});

test('words are marked in the message itself without touching anything but its text', () => {
  const show = (html: string | null, find: string[], text = '', print = false) => bodyDocument({ html, text } as Parsed, 1, { find, print }), m = (w: string) => `<mark class="lk-found">${w}</mark>`;
  assert.ok(show('<p title="plan">The <b>plan</b>, planned &amp; caf&eacute; Café</p><a href="https://plan.example/plan">x</a>', ['plan', 'cafe', 'amp']).includes(`<p title="plan">The <b>${m('plan')}</b>, ${m('plan')}ned &amp; caf&eacute; ${m('Café')}</p><a href="https://plan.example/plan">x</a>`));
  assert.ok(show(null, ['"site plan"'], 'The site plan <b> and site planning').includes(`The ${m('site plan')} &#60;b&#62; and site planning`));
  assert.ok(show('<svg><text>plan</text></svg><style>.plan{}</style>plan < plan', ['plan']).includes(`<svg><text>plan</text></svg>${m('plan')} &lt; ${m('plan')}`));
  for (const odd of [['<'], ['"'], ['*('], [''], []]) assert.ok(!show('<p>a < b "c" *(</p>', odd).includes('<mark'), odd.join());
  assert.ok(!show('<p>plan</p>', ['plan'], '', true).includes('<mark'), 'not on paper');
});

test('searching a large mailbox stays quick', async t => {
  const s = new MailStore(temp(t)), folder = await seedBulk(s, 100_000, undefined, 0);
  const rows = s.db.all('SELECT id, subject, from_name, preview FROM messages') as { id: number; subject: string; from_name: string; preview: string }[];
  for (let i = 0; i < rows.length; i += 5000) s.search.add(rows.slice(i, i + 5000).map(m => ({ id: m.id, subject: m.subject, sender: m.from_name, recipients: '', body: m.preview, files: '' })));
  for (const search of ['the', 'bridge', 'from:a', 'received:last week', 'is:unread', 'has:attachment', 'size:>90kb', 'bridge OR is:flagged']) {
    const q: MessageQuery = { folder, filter: 'all', sort: 'date', desc: true, scope: 'all', search }, times = Array.from({ length: 3 }, () => { const t0 = performance.now(); s.layout(q); s.page(q, 0, 100); return performance.now() - t0; });
    assert.ok(Math.min(...times) < 400, `${search} took ${Math.round(Math.min(...times))} ms`);
  }
  s.close();
});
