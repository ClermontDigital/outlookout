import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MessageStructureObject } from 'imapflow';
import { imapProblem } from '../../src/engine/sync/imap-errors.ts';
import { importance, planFolders, type Listed } from '../../src/engine/sync/imap-folders.ts';
import { fromKeyword, hasAttachments, importanceOf, ranges, toKeyword, toMessage, toState } from '../../src/engine/sync/imap-messages.ts';
import type { FolderRec } from '../../src/engine/store/mailstore.ts';

const box = (path: string, use = '', source: 'extension' | 'name' | '' = use ? 'extension' : '', flags: string[] = [], delimiter = '/'): Listed => { const p = path.split(delimiter); return { path, delimiter, name: p.at(-1)!, parentPath: p.slice(0, -1).join(delimiter), flags: new Set(use && source === 'extension' ? [use, ...flags] : flags), specialUse: use || undefined, specialUseSource: source || undefined }; };
const plan = (list: Listed[], o = {}) => Object.fromEntries(planFolders(list, o).map(f => [f.remoteId, f]));

test('Gmail: labels at the top, nothing stored twice, archived mail under Archive', () => {
  const f = plan([box('INBOX', '\\Inbox', 'name'), box('Receipts'), box('Receipts/2026'), box('[Gmail]', '', '', ['\\Noselect']), box('[Gmail]/All Mail', '\\All', 'extension', ['\\All']), box('[Gmail]/Bin', '\\Trash'), box('[Gmail]/Drafts', '\\Drafts'), box('[Gmail]/Important', '\\Important', 'extension', ['\\Important']), box('[Gmail]/Sent Mail', '\\Sent'), box('[Gmail]/Spam', '\\Junk'), box('[Gmail]/Starred', '\\Flagged', 'extension', ['\\Flagged'])], { gmail: true });
  assert.deepEqual(Object.values(f).map(x => [x.remoteId, x.parentRemoteId, x.role]), [['INBOX', null, 'inbox'], ['Receipts', null, null], ['Receipts/2026', 'Receipts', null], ['[Gmail]/All Mail', null, 'archive'], ['[Gmail]/Bin', null, 'trash'], ['[Gmail]/Drafts', null, 'drafts'], ['[Gmail]/Sent Mail', null, 'sent'], ['[Gmail]/Spam', null, 'junk']]);
  assert.match(f['[Gmail]/All Mail']!.only!.gmailraw!, /has:nouserlabels -in:inbox/); assert.equal(f['INBOX']!.only, undefined);
  assert.equal(plan([box('INBOX', '\\Inbox', 'name'), box('All', '\\All', 'extension', ['\\All'])])['All'], undefined, 'other servers\' "everything" folder is a copy too');
});

test('servers that keep everything under INBOX. show it at the top', () => {
  const list = ['INBOX', 'INBOX.Sent Messages', 'INBOX.Clients', 'INBOX.Clients.Archive'].map(p => box(p, ({ INBOX: '\\Inbox', 'INBOX.Sent Messages': '\\Sent', 'INBOX.Clients.Archive': '\\Archive' } as Record<string, string>)[p] ?? '', 'name', [], '.')), f = plan(list, { prefix: 'INBOX.' });
  assert.deepEqual([f['INBOX.Sent Messages']!.parentRemoteId, f['INBOX.Sent Messages']!.role, f['INBOX.Clients']!.parentRemoteId, f['INBOX.Clients.Archive']!.parentRemoteId], [null, 'sent', null, 'INBOX.Clients']);
  assert.equal(f['INBOX.Clients.Archive']!.role, null, 'a folder called Archive inside someone\'s own folders is just a folder');
});

test('parents that only hold folders, or that the server never mentions', () => {
  const f = plan([box('INBOX', '\\Inbox', 'name'), box('Shared', '', '', ['\\Noselect']), box('Shared/Team'), box('a/b/c')]);
  assert.equal(f['Shared']!.selectable, false); assert.equal(f['Shared/Team']!.parentRemoteId, 'Shared');
  assert.deepEqual([f['a/b/c']!.parentRemoteId, f['a/b']!.selectable, f['a/b']!.parentRemoteId, f['a']!.name], ['a/b', false, 'a', 'a']);
  assert.deepEqual((['junk', null, 'inbox', 'trash', 'sent'] as const).toSorted((a, b) => importance(a) - importance(b)), ['inbox', 'sent', null, 'trash', 'junk']);
});

test('category names survive the trip through keywords', () => {
  for (const n of ['Blue category', 'Größe ✓', 'X-ray', 'a_b', '50% (rush)', '$pecial', '\\odd', '日本語']) { const k = toKeyword(n); assert.match(k, /^[A-Za-z0-9._-]+$/); assert.equal(fromKeyword(k), n); }
  for (const k of ['\\Seen', '$Forwarded', '$MDNSent', 'NonJunk', 'Junk', '$label1']) assert.equal(fromKeyword(k), null, k);
  assert.equal(fromKeyword('Work'), 'Work'); assert.equal(fromKeyword('half_done'), 'half_done');
});

test('flags become what Lookout shows', () => {
  assert.deepEqual(toState(new Set(['\\Seen', '\\Flagged', '$Complete', 'Red_20category']), true), { isRead: true, flag: 1, isAnswered: undefined, isForwarded: undefined, categories: ['Red category'] });
  assert.deepEqual([toState(new Set(['$complete', '\\answered']), true).flag, toState(new Set(['\\answered']), true).isAnswered, toState(new Set(['Red']), false).categories], [2, true, undefined]);
  assert.deepEqual([['importance', 'High'], ['x-priority', '1 (Highest)'], ['x-priority', '5'], ['importance', 'normal'], ['subject', 'x']].map(([k, v]) => importanceOf(new Map([[k!, v!]]))), [2, 2, 0, 1, 1]);
});

test('the paperclip: real attachments only', () => {
  const p = (type: string, o: Partial<MessageStructureObject> = {}, ...childNodes: MessageStructureObject[]): MessageStructureObject => ({ type, ...o, ...(childNodes.length ? { childNodes } : {}) } as MessageStructureObject), file = { disposition: 'attachment', dispositionParameters: { filename: 'a' } }, text = p('text/plain'), html = p('text/html');
  const yes = [p('multipart/mixed', {}, text, p('application/pdf', file)), p('multipart/mixed', {}, text, p('image/jpeg', file)), p('application/pdf'), p('multipart/mixed', {}, text, p('message/rfc822', {}, text)), p('multipart/mixed', {}, text, p('text/csv', { parameters: { name: 'x.csv' } }))];
  const no = [text, p('multipart/alternative', {}, text, html), p('multipart/related', {}, html, p('image/png', { id: '<logo>', disposition: 'inline', dispositionParameters: { filename: 'logo.png' } })), p('multipart/signed', {}, text, p('application/pkcs7-signature', file)), p('multipart/report', {}, text, p('message/delivery-status'), p('message/rfc822')), p('multipart/alternative', {}, text, p('text/calendar'))];
  yes.forEach((s, i) => assert.equal(hasAttachments(s), true, `yes ${i}`)); no.forEach((s, i) => assert.equal(hasAttachments(s), false, `no ${i}`)); assert.equal(hasAttachments(undefined), false);
});

test('a message with almost nothing in it is still shown', () => {
  const m = toMessage({ id: 3, role: null } as FolderRec, { uid: 7, seq: 1, flags: new Set<string>(), envelope: {}, internalDate: new Date(NaN) } as never, true);
  assert.deepEqual([m.remoteId, m.subject, m.from, m.messageId, m.isRead, m.importance], ['3:7', '', { name: '', address: '' }, null, false, 1]); assert.ok(Math.abs(m.received - Date.now()) < 2000);
  assert.equal(ranges([5, 4, 3, 9, 1]), '1,3:5,9'); assert.equal(ranges([]), ''); assert.ok(ranges(Array.from({ length: 300_000 }, (_, i) => i + 1)).length < 20);
});

test('what went wrong, in words a person can use and a kind the app can act on', () => {
  const p = (e: object) => { const x = imapProblem(Object.assign(new Error('Command failed'), e), 'mail.example.com', 993); return [x.kind, x.message] as const; }, no = (responseText: string, serverResponseCode?: string) => p({ responseStatus: 'NO', responseText, serverResponseCode });
  for (const [got, kind, text] of [
    [p({ authenticationFailed: true, responseText: 'Invalid credentials' }), 'auth', /didn't accept the user name or password/], [p({ authenticationFailed: true, serverResponseCode: 'UNAVAILABLE' }), 'retry', /right now/], [p({ authenticationFailed: true, responseText: 'Web login required' }), 'auth', /The server said: "Web login required"/],
    [p({ code: 'ENOTFOUND' }), 'offline', /can't be found/], [p({ code: 'ECONNREFUSED' }), 'offline', /993/], [p({ code: 'NoConnection' }), 'offline', /was lost/], [p({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), 'offline', /can't be trusted/], [p({ code: 'CERT_HAS_EXPIRED' }), 'offline', /has expired/],
    [no('Quota exceeded', 'OVERQUOTA'), 'rejected', /full/], [no('Mailbox is full'), 'rejected', /full/], [no('Permission denied', 'NOPERM'), 'rejected', /doesn't allow/], [no('Mailbox does not exist', 'NONEXISTENT'), 'gone', /no longer exists/], [no('x', 'TRYCREATE'), 'gone', /no longer/], [no('Too many simultaneous connections'), 'retry', /busy/], [no('Because I said so'), 'rejected', /"Because I said so"/],
    [p({ code: 'ETHROTTLE', throttleReset: 5000 }), 'retry', /pause/]] as const) { assert.equal(got[0], kind, got[1]); assert.match(got[1], text); }
  const damage = Object.assign(new Error('database disk image is malformed'), { code: 'ERR_SQLITE_ERROR', errcode: 11 }); assert.throws(() => imapProblem(damage, 'h', 1), e => e === damage, 'trouble that isn\'t the server\'s is never dressed up as if it were');
});
