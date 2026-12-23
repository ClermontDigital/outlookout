// Reads every Outlook data file in a folder twice, with our reader and with the pst-extractor library, and compares what comes out:
//   node test/support/compare-pst.ts <folder of .pst and .ost files> [part of a file name] [-v]
// Our side is compared after the whole trip: file -> rebuilt message -> parsed again by an unrelated MIME parser.
// Differences are either put down to a cause that this script checks for, or listed as unexplained, which fails the run.
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { PstFile } from '../../src/engine/importers/pst-file.ts';
import { PstReader } from '../../src/engine/importers/pst-items.ts';

const lib = createRequire(import.meta.url)('pst-extractor') as any; // eslint-disable-line
const [dir, ...rest] = process.argv.slice(2), verbose = rest.includes('-v'), only = rest.find(a => a !== '-v') ?? '';
if (!dir) { console.error('Usage: node test/support/compare-pst.ts <folder> [part of a file name] [-v]'); process.exit(2); }

const causes = new Map<string, number>(), counts = { files: 0, folders: 0, messages: 0, subjects: 0, dates: 0, senders: 0, recipients: 0, text: 0, html: 0, attachments: 0, bytes: 0 }, unexplained: string[] = [];
const because = (why: string, n = 1) => { causes.set(why, (causes.get(why) ?? 0) + n); };
const quiet = <T>(work: () => T): T => { const { log, error } = console; console.log = console.error = () => {}; try { return work(); } finally { console.log = log; console.error = error; } };
const attempt = <T>(work: () => T): T | Error => { try { return quiet(work); } catch (e) { return e as Error; } };
const flat = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n+/g, '\n').trim(), hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex').slice(0, 16);
const people = (a: AddressObject | AddressObject[] | undefined) => (Array.isArray(a) ? a : a ? [a] : []).flatMap(x => x.value).map(x => ({ name: x.name || x.address || '', address: (x.address ?? '').toLowerCase() }));
const real = (s: string) => /^[^\s<>@]+@[^\s<>@]+$/.test(s);
const readAll = (s: any): Buffer => { const out: Buffer[] = [], b = Buffer.alloc(8176); for (let n = s.readBlock(b); n > 0; n = s.readBlock(b)) out.push(Buffer.from(b.subarray(0, n))); return Buffer.concat(out); };

interface Seen { folders: Map<number, { name: string; ids: number[]; listed: number[]; search: boolean }>; items: Map<number, any>; failed: Map<string, number> }
function theirs(file: string): Seen | Error {
  return attempt(() => {
    const f = new lib.PSTFile(file), seen: Seen = { folders: new Map(), items: new Map(), failed: new Map() };
    const visit = (folder: any) => {
      const id = Number(folder.descriptorNodeId), ids: number[] = [], search = (id & 31) === 3; let listed: number[] = [];
      seen.folders.set(id, { name: folder.displayName, ids, listed, search });
      try { for (let m = folder.getNextChild(); m; m = folder.getNextChild()) { const mid = Number(m.descriptorNodeId); ids.push(mid); seen.items.set(mid, m); } } catch (e) { const why = String((e as Error).message ?? e).slice(0, 80); seen.failed.set(why, (seen.failed.get(why) ?? 0) + 1); }
      try { listed = (folder.emailsTable?.getItems() ?? []).map((r: any) => r.get(0x67f2)?.entryValueReference).filter(Boolean); seen.folders.get(id)!.listed = listed; } catch { /* no list */ }
      try { for (const s of folder.getSubFolders()) visit(s); } catch { /* counted as missing below */ }
    };
    visit(f.getRootFolder()); return seen;
  });
}

async function compareItem(where: string, m: any, reader: PstReader, id: number) {
  const file: PstFile = reader.file; file.begin(); const p = file.props(file.node(id)!), { raw, meta } = reader.message(p), mail: ParsedMail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipHtmlToText: true });
  const differ = (what: string, a: unknown, b: unknown, why?: string | false | null) => { if (why) because(`${what}: ${why}`); else { unexplained.push(`${where} ${id} ${what}: library ${JSON.stringify(a)?.slice(0, 200)} / ours ${JSON.stringify(b)?.slice(0, 200)}`); } };
  counts.messages++;

  const subject = quiet(() => m.subject as string); if (flat(subject) === flat(mail.subject ?? '')) counts.subjects++; else differ('subject', subject, mail.subject);

  const sent = quiet(() => m.clientSubmitTime as Date | null)?.getTime() ?? null, got = quiet(() => m.messageDeliveryTime as Date | null)?.getTime() ?? null, near = (a: number | null, b: number | null | undefined) => a === null || Math.abs(a - (b ?? 0)) < 1000;
  if (near(sent, mail.date?.getTime()) && near(got, meta.received)) counts.dates++; else differ('date', [sent, got], [mail.date?.getTime(), meta.received]);

  const from = people(mail.from)[0], theirFrom = quiet(() => ({ name: m.sentRepresentingName as string, address: (m.sentRepresentingEmailAddress as string).toLowerCase(), agent: (m.senderEmailAddress as string).toLowerCase() }));
  if (theirFrom.address === (from?.address ?? '') || (!theirFrom.address && theirFrom.agent === (from?.address ?? ''))) counts.senders++;
  else differ('sender', theirFrom, from, !real(theirFrom.address) && (from?.address ? 'the library gives an internal Exchange name, we found the real address' : !real(theirFrom.agent) && 'only an internal Exchange or Lotus Notes name is stored, so we give the name and no address'));

  const list = attempt(() => Array.from({ length: m.numberOfRecipients as number }, (_, i) => { const r = m.getRecipient(i); return { kind: r.recipientType as number, name: r.displayName as string, address: (r.smtpAddress as string || r.emailAddress as string || '').toLowerCase() }; }));
  if (list instanceof Error) differ('recipients', list.message, 'read', 'the library fails to read the list');
  else {
    const ours = [...people(mail.to).map(x => ({ ...x, kind: 1 })), ...people(mail.cc).map(x => ({ ...x, kind: 2 })), ...people(mail.bcc).map(x => ({ ...x, kind: 3 }))], key = (x: { kind: number; address: string }) => `${x.kind === 2 || x.kind === 3 ? x.kind : 1} ${x.address.replace(/"/g, '')}`;
    const a = list.map(key).sort().join('|'), b = ours.map(key).sort().join('|');
    if (a === b) counts.recipients++;
    else if (!list.length && ours.length) differ('recipients', a, b, 'no list is stored, so we take them from the original headers or the To line');
    else { const wrong = list.filter(x => !ours.some(y => key(y) === key(x))); differ('recipients', wrong, ours, list.length === ours.length && wrong.every(x => !real(x.address)) && 'the library gives an internal Exchange name or nothing, we give the real address where the file has one'); }
  }

  const body = quiet(() => m.body as string).replace(/\0+$/, ''), parts = meta, text = mail.text ?? '';
  if (flat(body) === flat(text)) counts.text++;
  else if (!body.trim()) differ('text', body.length, text.length, p.cells.has(0x1009) ? 'the library leaves it as RTF, we turn it into text' : text.length ? null : 'empty');
  else differ('text', body, text, /\ufffd|[\u0080-\u009f]/.test(body) && !/\ufffd/.test(text) && 'the library reads it in the wrong character set');

  const html = quiet(() => m.bodyHTML as string), mine = (mail.html || '') as string, plainHtml = (s: string) => flat(s.replace(/charset\s*=\s*["']?[\w-]+/gi, '')).replace(/\0/g, '');
  if (plainHtml(html) === plainHtml(mine)) counts.html++;
  else if (!html) differ('html', 0, mine.length, p.cells.has(0x1009) && 'only stored as RTF, which the library does not turn into HTML');
  else differ('html', html, mine, p.type(0x1013) === 0x102 && !/\ufffd/.test(mine) && html.replace(/[^\x20-\x7e]/g, '').replace(/charset\s*=\s*["']?[\w-]+/gi, '').length === mine.replace(/[^\x20-\x7e]/g, '').replace(/charset\s*=\s*["']?[\w-]+/gi, '').length && 'same HTML, but the library reads its accented letters in the wrong character set');

  const files = mail.attachments.filter(a => !(a.contentType === 'text/calendar' && !a.filename)), used = new Set<number>(), n = attempt(() => m.numberOfAttachments as number);
  if (n instanceof Error) { differ('attachments', n.message, files.length, 'the library fails to read the list'); return void parts; }
  for (let i = 0; i < n; i++) {
    const a = attempt(() => { const x = m.getAttachment(i); return { method: x.attachMethod as number, name: (x.longFilename || x.filename || x.displayName) as string, data: x.attachMethod === 5 ? null : x.fileInputStream ? readAll(x.fileInputStream) : null, inner: x.attachMethod === 5 ? attempt(() => x.embeddedPSTMessage) : null }; });
    if (a instanceof Error) { differ('attachment', a.message, '', 'the library fails to read it'); continue; }
    if (a.method === 5) { const j = files.findIndex((f, k) => !used.has(k) && f.contentType === 'message/rfc822'); if (j < 0) { differ('attached message', a.name, null); continue; } used.add(j); if (!a.inner || a.inner instanceof Error) because('attached message: the library returns nothing for it, we rebuild it'); else counts.attachments++; continue; }
    if (!a.data) { const j = files.findIndex((_, k) => !used.has(k)); if (a.method === 6 && j >= 0) used.add(j); because(a.method === 6 ? 'attachment: an embedded object the library does not read' : a.method >= 2 && a.method <= 7 ? 'attachment: a link to a file, which we keep as a note' : 'attachment: has no content in the file'); continue; }
    const h = hash(a.data), j = files.findIndex((f, k) => !used.has(k) && hash(f.content) === h);
    if (j >= 0) { used.add(j); counts.attachments++; counts.bytes += a.data.length; if (a.name && flat(files[j]!.filename ?? '') !== flat(a.name)) differ('attachment name', a.name, files[j]!.filename); }
    else differ('attachment', [a.name, a.data.length, h], files.map(f => [f.filename, f.content.length, hash(f.content)]), mail.attachments.length === 0 && /SMIME/i.test(p.text(0x1a)) && 'the signed original is put back as the message itself');
  }
  const extra = files.filter((_, k) => !used.has(k)); if (extra.length) differ('attachments', n, extra.map(f => f.filename), /SMIME/i.test(p.text(0x1a)) && 'they are inside the signed original');
}

for (const name of readdirSync(dir).filter(f => /\.(pst|ost)$/i.test(f) && f.includes(only)).sort()) {
  const file = path.join(dir, name), them = theirs(file), started = performance.now(); let reader: PstReader;
  try { reader = new PstReader(file); } catch (e) { console.log(`${name}: ours ${(e as Error).message}; library ${them instanceof Error ? them.message : `${them.items.size} items`}`); if (!(them instanceof Error)) unexplained.push(`${name}: only the library opens it`); continue; }
  counts.files++;
  if (them instanceof Error) { because(`file: the library cannot open it (${them.message.slice(0, 80)})`); console.log(`${name}: library ${them.message}; ours ${reader.plan.total} items`); reader.close(); continue; }
  const f = reader.file, before = unexplained.length, folders = new Map<number, number[]>(), visit = (id: number) => { if (folders.has(id)) return; folders.set(id, f.children(id, 4)); for (const k of f.children(id, 2)) visit(k); }; visit(0x122);
  for (const [id, g] of them.folders) {
    if (g.search) { because('folder: a saved search, not a folder'); continue; }
    const mine = folders.get(id); if (!mine) { unexplained.push(`${name}: folder ${g.name} (${id}) is missing`); continue; }
    counts.folders++; const label = f.props(f.node(id)!).text(0x3001); if (label !== g.name) unexplained.push(`${name}: folder ${id} is called ${JSON.stringify(g.name)} by the library and ${JSON.stringify(label)} by us`);
    const missing = g.ids.filter(i => !mine.includes(i)), extra = mine.filter(i => !g.ids.includes(i)); if (missing.length) unexplained.push(`${name}: ${missing.length} items of ${g.name} are missing`);
    const listed = new Set(g.listed), cut = extra.filter(i => listed.has(i)).length; if (cut) because("item: in the folder's own list, but the library stops at the count noted on the folder", cut); const lost = g.listed.some(i => (i & 31) !== 4 || !f.node(i)); if (extra.length > cut && lost && f.layout.big && g.listed.length > 24) because('item: newer .ost files have larger blocks, and the library loses its place in lists longer than 8 KB', extra.length - cut); else if (extra.length > cut) unexplained.push(`${name}: ${extra.length - cut} items of ${g.name} are not in the folder's own list`);
  }
  for (const id of folders.keys()) if (!them.folders.has(id)) because('folder: below the root, but the library does not list it');
  for (const [id, m] of them.items) if (folders.has(f.node(id)?.parent ?? 0)) try { await compareItem(name, m, reader, id); } catch (e) { unexplained.push(`${name} ${id}: ${(e as Error).stack?.slice(0, 300)}`); }
  for (const [why, n] of them.failed) because(`folder: the library stops part way in ${name} with "${why}"`, n);
  const all = [...folders.values()].reduce((n, x) => n + x.length, 0); console.log(`${name}: library ${them.items.size} items, ours ${all}, ${unexplained.length - before} unexplained differences, ${Math.round(performance.now() - started)} ms`); reader.close();
}
console.log(`\nThe same in both: ${counts.folders} folders. Of ${counts.messages} items: ${counts.subjects} subjects, ${counts.dates} dates, ${counts.senders} senders, ${counts.recipients} recipient lists, ${counts.text} plain texts, ${counts.html} HTML bodies; ${counts.attachments} attachments (${counts.bytes.toLocaleString('en')} bytes).`);
console.log('\nExplained differences:'); for (const [why, n] of [...causes].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(6)}  ${why}`);
console.log(`\nUnexplained: ${unexplained.length}`); for (const u of unexplained.slice(0, verbose ? 1000 : 25)) console.log('  ' + u);
process.exitCode = unexplained.length ? 1 : 0;
