import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inQuotes, parseList, written } from '../../src/renderer/compose/addresses.ts';

const NAMES = ['Dana Whitlock', 'Adair, Jordan', 'Müller, Hans (Sales, EMEA)', 'Lambourne, Kit, PhD', 'Room 4; quiet', 'boss@fabrikam.example; Room 4', 'boss@fabrikam.example', 'Li "Dave", David', 'A "B; C', '"', '\\', 'Dana\\', 'Dana <Finance>', 'x> <y', '<boss@fabrikam.example>', '\'Dana\'', 'O\'Brien', 'Dana (Finance', '(Dana, Finance)', 'mailto:boss@fabrikam.example', 'ليلى منصور', 'a\tb', '李四, 五', ', ', ';'];

test('somebody turned into text is the same one person when it is read again, whatever is in the name', () => {
  const address = 'x@contoso.com', clean = (n: string) => n.replace(/\s+/g, ' ').trim();
  for (const name of NAMES) assert.deepEqual(parseList(written({ name, address })), [{ name: clean(name), address }], name);
  // Several of them side by side, as in the lists of the address book, together with a name that was only typed.
  for (const between of ['; ', ', ']) for (const a of NAMES) for (const b of NAMES) assert.deepEqual(parseList(['Kit', written({ name: a, address }), 'eva@contoso.com', written({ name: b, address: 'y@contoso.com' })].join(between)),
    between === ', ' && !/^"/.test(written({ name: a, address })) ? [{ name: `Kit, ${clean(a)}`, address }, { name: '', address: 'eva@contoso.com' }, { name: clean(b), address: 'y@contoso.com' }] : [{ name: '', address: 'Kit' }, { name: clean(a), address }, { name: '', address: 'eva@contoso.com' }, { name: clean(b), address: 'y@contoso.com' }], `${a} ${b}`);
  // A name without an address yet.
  assert.deepEqual(parseList('Jane <jane@x.com> Bob <bob@x.com>'), [{ name: 'Jane', address: 'jane@x.com' }, { name: 'Bob', address: 'bob@x.com' }], 'only a space between two people');
  assert.deepEqual(parseList('"Doe, J" <j@x.com>  "Roe, K" <k@x.com>'), [{ name: 'Doe, J', address: 'j@x.com' }, { name: 'Roe, K', address: 'k@x.com' }]);
  for (const name of ['Kit Lambourne', 'Adair, Jordan', 'a "b"', 'x <y']) assert.deepEqual(parseList(written({ name: '', address: name })), [{ name: '', address: name }]);
});

test('what people paste is read as before', () => {
  const read = (text: string) => parseList(text).map(a => a.name ? `${a.name}|${a.address}` : a.address);
  assert.deepEqual(read('Doe, Jane <jane@x.example>, bob@x.example; "Roe, Rich" <rich@x.example>\nMax <max@x.example>'), ['Doe, Jane|jane@x.example', 'bob@x.example', 'Roe, Rich|rich@x.example', 'Max|max@x.example']);
  assert.deepEqual(read('a@x.example b@x.example'), ['a@x.example', 'b@x.example']); assert.deepEqual(read('mailto:a@x.example'), ['a@x.example']); assert.deepEqual(read('Kit; Jane <jane@x.example>'), ['Kit', 'Jane|jane@x.example'], 'a semicolon keeps people apart');
  assert.deepEqual(read('Hans (Sales, EMEA) <hans@x.example>, Eva (x <eva@x.example>, Bo) <bo@x.example>'), ['Hans (Sales, EMEA)|hans@x.example', 'Eva (x|eva@x.example', 'Bo)|bo@x.example']);
  assert.deepEqual(read('"unfinished, <a@x.example>\nb@x.example').at(-1), 'b@x.example', 'a new line starts afresh'); assert.deepEqual(read('""; ,;'), []);
});

test('a comma inside quotes is part of the name that is being typed', () => {
  for (const [text, yes] of [['"Adair', true], ['"Adair, Jordan"', false], ['Dana', false], ['"a \\" b', true], ['"a" <x@y.example>, "b', true]] as const) assert.equal(inQuotes(text), yes, text);
});
