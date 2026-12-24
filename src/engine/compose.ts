import { isShared, senderName } from '../shared/accounts.ts';
import type { Account, Address, ComposeMode, Draft, DraftAttachment } from '../shared/types.ts';
import { fileName } from '../shared/unsafe.ts';
import { buildMail, esc, innerHtml, newMessageId, parseMail, previewOf, type Parsed, type Part } from './mime.ts';
import { ContentDamaged, ContentMissing, sha256 } from './store/content.ts';
import type { Row } from './store/db.ts';
import type { MailStore } from './store/mailstore.ts';
import type { Envelope } from './provider.ts';
import { withoutBcc } from './sync/smtp.ts';

const MOST = 150 * 2 ** 20;

/**
 * What a working copy was opened from. as: what it looked like then. from: the stored versions it goes back to, so that the
 * server's copy is only replaced while it is still one of those. newer: it was changed on another device since.
 */
interface Base { as: string; from: string[]; remoteId: string | null; newer?: boolean }
type Data = Pick<Draft, 'mode' | 'sourceId' | 'to' | 'cc' | 'bcc' | 'subject' | 'html' | 'importance' | 'readReceipt'> & { savedAt: number; base?: Base | null };
export type CreateInput = { mode: ComposeMode; sourceId?: number; accountId?: string; mailto?: string; to?: Address[]; attach?: number[] };

/** Drafts are saved like any other mail: on disk before the call returns, and in the Drafts folder from the first save. */
export class Composer {
  private store: MailStore;
  /** Drafts open in a window at this moment. */
  private live = new Set<number>();
  private sending = new Map<number, Promise<{ outboxId: number; sendAfter: number }>>();
  constructor(store: MailStore) { this.store = store; }

  /** Drafts still in their working form. After a normal start these are left from windows that were open when the app stopped. */
  unfinished(): number[] { return this.store.db.all<{ id: number }>('SELECT message_id id FROM drafts WHERE message_id NOT IN (SELECT message_id FROM outbox)').map(r => r.id).filter(id => !this.live.has(id)); }
  /** Those that say something no server has yet, whether they are open or not. */
  unsaved(): number[] {
    return this.store.db.all<{ id: number }>('SELECT message_id id FROM drafts WHERE message_id NOT IN (SELECT message_id FROM outbox)').map(r => r.id).filter(id => { const d = this.data(id)!; return !this.blank(id, d) && !(this.store.message(id)?.remoteId && d.base?.as === this.looks(id)); });
  }
  /** Nothing was typed in it. */
  private blank(id: number, d: Data) { return !d.savedAt || (!d.to.length && !d.cc.length && !d.bcc.length && !d.subject && !this.files(id).length && !previewOf({ html: unsigned(d.html) } as Parsed)); }
  /** Everything that decides what the finished message looks like. */
  private stamp(id: number) { return JSON.stringify([{ ...this.data(id), base: undefined }, this.store.db.all('SELECT id FROM draft_files WHERE message_id=? ORDER BY id', id), this.store.message(id)?.accountId]); }
  /** The same whenever it was saved, to see whether anything was changed since it was opened. */
  private looks(id: number) { return sha256(Buffer.from(JSON.stringify([{ ...this.data(id), base: undefined, savedAt: 0 }, this.store.db.all('SELECT name, cid, content_hash FROM draft_files WHERE message_id=? ORDER BY id', id), this.store.message(id)?.accountId]))); }
  private content(f: Row): Buffer {
    try { return this.store.content.get({ hash: f.content_hash, shard: f.content_shard }); }
    catch (e) { if (e instanceof ContentDamaged || e instanceof ContentMissing) throw new Error(`The attached file ${f.name ?? ''} can't be read at the moment. Try again shortly, or attach it again.`); throw e; }
  }

  /** "Me" is whoever the mailbox belongs to: another account in the app can be another person. Mail kept only on this computer doesn't say whose it is. */
  private mine(accountId: string) { const all = this.store.accounts(), own = all.find(a => a.id === accountId)?.email; return new Set((own ? [own] : all.filter(a => !isShared(a)).map(a => a.email)).map(e => e.toLowerCase()).filter(Boolean)); }
  private async source(id: number) {
    const m = this.store.message(id), raw = m && this.store.raw(id);
    if (!m || !raw) throw new Error('This message is still downloading. Try again in a moment.');
    return { m, p: await this.store.careful.read(m.content!.hash, () => parseMail(raw, m.content!.hash)) };
  }

  /** Whole messages as files, to go along with another one. Who was on Bcc is only for the sender to know. */
  private async messagesAsFiles(ids: number[]): Promise<Part[]> {
    const { store } = this, all = store.messages(ids).sort((a, b) => b.received - a.received), files: Part[] = [];
    if (all.reduce((n, m) => n + m.size, 0) > MOST) throw new Error('These messages add up to more than 150 MB. Forward fewer of them at a time.');
    for (const m of all) {
      const d = this.data(m.id), raw = d ? await this.build(m.id, d, true) : store.raw(m.id);
      if (!raw) throw new Error(`"${m.subject || 'One of these messages'}" can't be attached, because its contents aren't on this computer.`);
      const data = Buffer.from(withoutBcc(raw));
      files.push({ name: `${fileName(m.subject.slice(0, 120) || 'Message')}.eml`, mime: 'message/rfc822', size: data.length, cid: null, inline: false, data });
      await new Promise(r => setImmediate(r));
    }
    return files;
  }

  async create(input: CreateInput): Promise<Draft> {
    const { store } = this, s = store.settings();
    const src = input.sourceId !== undefined && input.mode !== 'new' ? await this.source(input.sourceId) : null;
    const accounts = store.accounts().filter(a => !isShared(a));
    const accountId = input.accountId ?? src?.m.accountId ?? (accounts.find(a => a.kind !== 'local') ?? accounts[0]!).id;
    const d: Data = { mode: input.mode, sourceId: input.sourceId ?? null, to: input.to ?? [], cc: [], bcc: [], subject: '', html: '', importance: 1, readReceipt: false, savedAt: 0 };
    if (input.mailto) Object.assign(d, readMailto(input.mailto));
    const sigId = s.signatureFor[accountId]?.[input.mode === 'new' ? 'new' : 'reply'], sig = s.signatures.find(x => x.id === sigId)?.html;
    d.html = `${d.html || '<p><br></p>'}${sig ? `<div id="outlookout-signature">${sig}</div>` : ''}`;
    if (src) {
      const p = tidy(src.p), mine = this.mine(src.m.accountId), not = (a: Address) => !mine.has(a.address.toLowerCase());
      if (input.mode === 'forward') d.subject = `FW: ${strip(p.subject)}`;
      else {
        d.subject = `RE: ${strip(p.subject)}`;
        // Replying to something you sent carries on with the people you sent it to.
        d.to = not(p.from) ? (p.replyTo.length ? p.replyTo : [p.from]) : p.to;
        if (input.mode === 'replyAll') { const have = new Set(d.to.map(a => a.address.toLowerCase())); d.cc = [...p.to, ...p.cc].filter(a => not(a) && !have.has(a.address.toLowerCase()) && have.add(a.address.toLowerCase())); }
      }
      d.html += `<div id="outlookout-quote">${quoteHead(p)}${innerHtml(p).body}</div>`;
    }
    const drafts = store.role(accountId, 'drafts'), account = store.account(accountId);
    const files = src ? src.p.parts.filter(x => x.inline || input.mode === 'forward') : input.attach ? await this.messagesAsFiles(input.attach) : [];
    const refs = files.length ? store.content.put(files.map(f => ({ raw: f.data, origin: { account: accountId, folder: '', role: null, remoteId: null, received: Date.now(), isRead: true, flag: 0, kind: 'file' as const } }))) : [];
    const id = store.db.tx(() => {
      const id = store.insert(accountId, drafts.id, { subject: d.subject, from: { name: senderName(account), address: account.email }, to: d.to, cc: d.cc, received: Date.now(), size: 0, isRead: true, flag: 0, isDraft: true, hasAttachments: files.some(f => !f.inline), beside: src?.m.accountId === accountId ? src.m.id : undefined });
      store.db.run('UPDATE messages SET body_state=1 WHERE id=?', id);
      store.db.run('INSERT INTO drafts VALUES(?,?)', id, JSON.stringify(d));
      files.forEach((f, i) => store.db.run('INSERT INTO draft_files(message_id,name,mime,size,cid,content_hash,content_shard) VALUES(?,?,?,?,?,?,?)', id, f.name, f.mime, f.size, f.inline ? f.cid : null, refs[i]!.hash, refs[i]!.shard));
      return id;
    });
    store.onChange({ messages: [drafts.id], folders: true });
    return this.load(id);
  }

  private files(id: number): DraftAttachment[] { return this.store.db.all<Row>('SELECT id, name, mime, size, cid FROM draft_files WHERE message_id=? ORDER BY id', id).map(f => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, cid: f.cid ?? undefined })); }
  private data(id: number): Data | null { const r = this.store.db.get<{ data: string }>('SELECT data FROM drafts WHERE message_id=?', id); return r ? JSON.parse(r.data) : null; }
  /** A draft being written, in the form the reading pane shows. */
  preview(id: number): Parsed | null {
    const d = this.data(id); if (!d) return null;
    const parts = this.store.db.all<Row>('SELECT * FROM draft_files WHERE message_id=? ORDER BY id', id).map(f => { let data: Buffer<ArrayBufferLike> = Buffer.alloc(0); try { data = this.content(f); } catch { /* the rest of the draft can still be read */ } return { name: f.name as string, mime: f.mime as string, size: f.size as number, cid: f.cid as string | null, inline: Boolean(f.cid), data: data as Buffer<ArrayBuffer> }; });
    return { html: d.html, text: '', parts, calendar: null, subject: d.subject, from: { name: '', address: '' }, to: d.to, cc: d.cc, bcc: d.bcc, replyTo: [], date: d.savedAt, messageId: null, inReplyTo: null, references: [], importance: d.importance, header: () => null };
  }
  private draft(id: number, { base: _, ...d }: Data): Draft { return { id, accountId: this.store.message(id)!.accountId, ...d, attachments: this.files(id) }; }
  /** Where the server has a draft, or an earlier version from before it refused a later one, and what those say. */
  private there(id: number, from: string[]) {
    const { store } = this, m = store.message(id)!, older = m.remoteId ? undefined : store.refusal(id)?.older;
    return older ? { remoteId: older.remoteId, at: { from: older.from, fromRemote: older.fromRemote, uid: older.uid, base: [...new Set([...from, ...older.base ?? []])] } } : { remoteId: m.remoteId, at: { from: m.folderId, fromRemote: store.folder(m.folderId).remoteId, uid: m.uid, base: from } };
  }
  /** Have the server's copy of a draft taken down, unless it was changed on another device. */
  private takeDown(id: number, why: 'sent' | 'moved' | 'discarded', base = this.data(id)?.base) {
    const { store } = this, m = store.message(id)!, { remoteId, at } = this.there(id, base?.from ?? this.versions(id));
    store.setKv(`refused:${id}`, null);
    // An earlier version is a draft of its own in the list. Nobody asked to throw that away too.
    if (remoteId && (m.remoteId || why !== 'discarded')) store.queue(m.accountId, 'draft-delete', null, remoteId, { ...at, subject: m.subject, why });
  }
  private versions(id: number): string[] {
    const waiting = this.store.db.all<{ p: string }>("SELECT payload p FROM ops WHERE message_id=? AND kind='draft'", id).flatMap(o => (JSON.parse(o.p).base ?? []) as string[]);
    return [...new Set([this.store.message(id)?.content?.hash, ...waiting].filter(h => h !== undefined))];
  }

  async load(id: number): Promise<Draft> {
    const { store } = this, m = store.message(id);
    if (!m) throw new Error('This draft no longer exists.');
    this.live.add(id);
    let d = this.data(id);
    if (!d) {
      // Written on another device, or closed earlier: open it from the message itself.
      const { p } = await this.source(id);
      const [mode, source] = (p.header('x-outlookout-draft') ?? '').split(' ');
      d = { mode: (['reply', 'replyAll', 'forward'] as const).find(x => x === mode) ?? 'new', sourceId: Number(source) || null, to: p.to, cc: p.cc, bcc: p.bcc, subject: p.subject, html: innerHtml(p).body, importance: p.importance, readReceipt: Boolean(p.header('disposition-notification-to')), savedAt: m.received };
      const refs = p.parts.length ? store.content.put(p.parts.map(f => ({ raw: f.data, origin: { account: m.accountId, folder: '', role: null, remoteId: null, received: Date.now(), isRead: true, flag: 0, kind: 'file' as const } }))) : [];
      store.db.tx(() => {
        store.db.run('INSERT INTO drafts VALUES(?,?)', id, JSON.stringify(d));
        p.parts.forEach((f, i) => store.db.run('INSERT INTO draft_files(message_id,name,mime,size,cid,content_hash,content_shard) VALUES(?,?,?,?,?,?,?)', id, f.name, f.mime, f.size, f.inline ? f.cid : null, refs[i]!.hash, refs[i]!.shard));
        d!.base = { as: this.looks(id), from: this.versions(id), remoteId: m.remoteId };
        store.db.run('UPDATE drafts SET data=? WHERE message_id=?', JSON.stringify(d), id);
      });
    }
    return this.draft(id, d);
  }

  save(input: Omit<Draft, 'attachments' | 'savedAt'>): Draft {
    const { store } = this, m = store.message(input.id), old = this.data(input.id);
    if (!m || !old) throw new Error('This draft no longer exists.');
    this.live.add(input.id);
    const d: Data = { mode: old.mode, sourceId: old.sourceId, to: input.to, cc: input.cc, bcc: input.bcc, subject: input.subject, html: input.html, importance: input.importance, readReceipt: input.readReceipt, savedAt: Date.now(), base: old.base };
    const account = store.account(input.accountId);
    store.db.tx(() => {
      store.db.run('UPDATE drafts SET data=? WHERE message_id=?', JSON.stringify(d), input.id);
      if (account.id !== m.accountId) {
        // The From account changed, so the draft belongs in that account's Drafts folder now.
        this.takeDown(input.id, 'moved');
        store.db.run("UPDATE drafts SET data=json_remove(data,'$.base') WHERE message_id=?", input.id);
        store.threads.leave(input.id);
        store.db.run('UPDATE messages SET account_id=?, folder_id=?, remote_id=NULL, uid=NULL, thread_key=NULL WHERE id=?', account.id, store.role(account.id, 'drafts').id, input.id);
      }
      this.list(input.id, d, account);
    });
    store.onChange({ messages: [m.folderId, store.message(input.id)!.folderId] });
    return this.draft(input.id, d);
  }

  /** What the list of messages shows of it. */
  private list(id: number, d: Data, account: Pick<Account, 'name' | 'email' | 'config'>) {
    const files = this.files(id);
    this.store.db.run('UPDATE messages SET subject=?, from_name=?, from_addr=?, to_text=?, recipients=?, received=?, preview=?, importance=?, has_attachments=?, size=?, index_state=0 WHERE id=?', d.subject, senderName(account), account.email,
      d.to.map(a => a.name || a.address).join('; '), JSON.stringify({ to: d.to, cc: d.cc, bcc: d.bcc, replyTo: [] }), d.savedAt, previewOf({ html: d.html } as Parsed), d.importance, Number(files.some(f => !f.cid)), d.html.length + files.reduce((n, f) => n + f.size, 0), id);
  }

  attach(id: number, files: { name: string; mime: string; data: Uint8Array; cid?: string }[]): Draft {
    const { store } = this, d = this.data(id), m = store.message(id);
    if (!d || !m) throw new Error('This draft no longer exists.');
    d.savedAt ||= Date.now(); store.db.run('UPDATE drafts SET data=? WHERE message_id=?', JSON.stringify(d), id);
    const total = this.files(id).reduce((n, f) => n + f.size, 0) + files.reduce((n, f) => n + f.data.length, 0);
    if (total > MOST) throw new Error('Attachments can\'t add up to more than 150 MB. Share large files with a link instead.');
    const refs = store.content.put(files.map(f => ({ raw: f.data, origin: { account: m.accountId, folder: '', role: null, remoteId: null, received: Date.now(), isRead: true, flag: 0, kind: 'file' as const } })));
    store.db.tx(() => { files.forEach((f, i) => store.db.run('INSERT INTO draft_files(message_id,name,mime,size,cid,content_hash,content_shard) VALUES(?,?,?,?,?,?,?)', id, f.name, f.mime, f.data.length, f.cid ?? null, refs[i]!.hash, refs[i]!.shard)); });
    return this.draft(id, d);
  }
  detach(id: number, fileId: number): Draft {
    const f = this.store.db.get<Row>('SELECT content_hash, content_shard FROM draft_files WHERE id=? AND message_id=?', fileId, id);
    this.store.db.run('DELETE FROM draft_files WHERE id=? AND message_id=?', fileId, id);
    if (f) this.store.dropContent([{ hash: f.content_hash, shard: f.content_shard }]);
    return this.draft(id, this.data(id)!);
  }
  /** An attached file, to look at before it goes. */
  attached(id: number, fileId: number) { const f = this.store.db.get<Row>('SELECT * FROM draft_files WHERE message_id=? AND id=?', id, fileId); if (!f) throw new Error('That file is no longer attached.'); return { name: f.name as string, mime: f.mime as string, data: this.content(f) }; }
  file(id: number, cid: string) { const f = this.store.db.get<Row>('SELECT * FROM draft_files WHERE message_id=? AND cid=?', id, cid); return f ? { mime: f.mime as string, data: this.content(f) } : null; }

  private async build(id: number, d: Data, final: boolean, date?: number): Promise<Buffer> {
    const { store } = this, m = store.message(id)!, account = store.account(m.accountId);
    const files = store.db.all<Row>('SELECT * FROM draft_files WHERE message_id=? ORDER BY id', id).map(f => ({ name: f.name, mime: f.mime, cid: f.cid, data: this.content(f) }));
    let thread: { inReplyTo: string; references: string[] } | null = null;
    if (d.sourceId && d.mode !== 'new') try { const { p } = await this.source(d.sourceId); if (p.messageId) thread = { inReplyTo: p.messageId, references: [...p.references.slice(0, 1), ...p.references.slice(1).slice(-28), p.messageId] }; } catch { /* the original is gone; the reply still goes */ }
    return buildMail({ ...d, from: { name: senderName(account), address: account.email }, files, messageId: newMessageId(account.email), ...(thread ?? {}), date, headers: final ? {} : { 'X-Outlookout-Draft': `${d.mode} ${d.sourceId ?? 0}` } });
  }
  /** Replace the working copy with the finished message, in one step. */
  private settle(id: number, raw: Buffer, messageId: string | null, more: () => void) {
    const { store } = this;
    store.saveBodies([{ id, raw }]);
    const files = store.db.all<Row>('SELECT content_hash h, content_shard s FROM draft_files WHERE message_id=?', id);
    store.db.tx(() => { store.db.run('UPDATE messages SET message_id=? WHERE id=?', messageId, id); store.db.run('DELETE FROM drafts WHERE message_id=?', id); store.db.run('DELETE FROM draft_files WHERE message_id=?', id); more(); });
    store.dropContent(files.map(f => ({ hash: f.h, shard: f.s })));
    store.relabel([id]);
  }

  /** Turn the working copy into an ordinary saved draft. If it is opened or changed again meanwhile, it stays as it is. */
  async close(id: number): Promise<void> {
    this.live.delete(id);
    const { store } = this, d = this.data(id), m = store.message(id);
    if (!d || !m || store.db.get('SELECT 1 FROM outbox WHERE message_id=?', id)) return;
    if (this.unchanged(id, d)) return;
    // Opened and closed without typing anything: there is nothing to keep.
    if (this.blank(id, d)) { this.discard(id); return; }
    const before = this.stamp(id), raw = await this.build(id, d, false), p = await parseMail(raw);
    if (this.live.has(id) || this.stamp(id) !== before || store.db.get('SELECT 1 FROM outbox WHERE message_id=?', id)) return;
    if (d.base?.newer) this.list(id, d, store.account(m.accountId)); // until now it showed what came from the other device
    this.settle(id, raw, p.messageId, () => { const { remoteId, at } = this.there(id, d.base?.from ?? []); if (store.account(m.accountId).kind !== 'local') store.queue(m.accountId, 'draft', id, remoteId, at); });
    store.onChange({ messages: [m.folderId] });
  }
  /** Opened and closed as it was: what is saved already stays, here and on the server. False if there is something to save after all. */
  private unchanged(id: number, d: Data): boolean {
    const { store } = this, m = store.message(id)!;
    if (!d.base || d.base.as !== this.looks(id)) return false;
    const local = store.account(m.accountId).kind === 'local', waiting = store.db.get("SELECT 1 FROM ops WHERE message_id=? AND kind='draft'", id);
    // Sent or deleted on another device while it was open here.
    const gone = !m.remoteId && !waiting && d.base.remoteId && store.db.get('SELECT 1 FROM departed WHERE account_id=? AND remote_id=? UNION ALL SELECT 1 FROM messages WHERE account_id=? AND remote_id=?', m.accountId, d.base.remoteId, m.accountId, d.base.remoteId);
    if (gone) { this.discard(id); return true; }
    if (!m.remoteId && !waiting && !local) return false;
    const files = store.db.all<Row>('SELECT content_hash h, content_shard s FROM draft_files WHERE message_id=?', id);
    store.db.tx(() => {
      store.db.run('DELETE FROM drafts WHERE message_id=?', id); store.db.run('DELETE FROM draft_files WHERE message_id=?', id);
      if (d.base!.newer) store.db.run('UPDATE messages SET body_state=0, index_state=0 WHERE id=? AND remote_id IS NOT NULL', id);
    });
    store.dropContent(files.map(f => ({ hash: f.h, shard: f.s })));
    store.onChange({ messages: [m.folderId], body: id });
    return true;
  }
  discard(id: number) {
    const { store } = this, m = store.message(id);
    if (!m || store.db.get("SELECT 1 FROM outbox WHERE message_id=? AND state='sending'", id)) return;
    const files = store.db.all<Row>('SELECT content_hash h, content_shard s FROM draft_files WHERE message_id=?', id);
    store.db.tx(() => { this.takeDown(id, 'discarded'); store.db.run('DELETE FROM messages WHERE id=?', id); });
    store.dropContent([...files.map(f => ({ hash: f.h as string, shard: f.s as number })), ...(m.content ? [m.content] : [])]);
    store.onChange({ messages: [m.folderId], folders: true });
  }

  /** Resolves once everything someone pressed Send on is in the Outbox. */
  async queued() { await Promise.allSettled(this.sending.values()); }
  /** Pressing Send twice sends once. at: the moment the person chose for it to go. */
  send(id: number, at?: number): Promise<{ outboxId: number; sendAfter: number }> {
    let p = this.sending.get(id);
    if (!p) { p = this.queue(id, at).finally(() => this.sending.delete(id)); this.sending.set(id, p); }
    return p;
  }
  private async queue(id: number, at?: number): Promise<{ outboxId: number; sendAfter: number }> {
    const { store } = this, d = this.data(id), m = store.message(id);
    if (!d || !m) throw new Error('This draft no longer exists.');
    if (at !== undefined) ahead(at);
    const everyone = [...d.to, ...d.cc, ...d.bcc];
    if (!everyone.length) throw new Error('Add at least one person to send this to.');
    const bad = everyone.find(a => !/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(a.address));
    if (bad) throw new Error(`"${bad.address || bad.name}" isn't a complete email address.`);
    const account = store.account(m.accountId);
    if (account.kind === 'local' && !store.kv('demo')) throw new Error('Add an email account before sending.');
    const before = this.stamp(id), raw = await this.build(id, d, true, at), p = await parseMail(raw);
    if (!this.data(id)) throw new Error('This draft no longer exists.');
    if (this.stamp(id) !== before) return this.queue(id, at); // a last change was saved meanwhile, and it has to go along
    const sendAfter = at ?? Date.now() + store.settings().undoSendSeconds * 1000, outbox = store.role(m.accountId, 'outbox');
    const envelope: Envelope = { from: account.email, to: [...new Set(everyone.map(a => a.address))], ...(at === undefined ? {} : { sendAt: at }) };
    this.settle(id, raw, p.messageId, () => {
      this.takeDown(id, 'sent', d.base);
      store.db.run('UPDATE messages SET folder_id=?, remote_id=NULL, uid=NULL, is_draft=0, is_read=1, received=? WHERE id=?', outbox.id, Date.now(), id);
      store.db.run('INSERT INTO outbox(message_id,account_id,state,send_after,envelope) VALUES(?,?,?,?,?)', id, m.accountId, 'queued', sendAfter, JSON.stringify({ ...envelope, mode: d.mode, sourceId: d.sourceId }));
    });
    this.live.delete(id);
    for (const a of everyone) store.remember(a);
    store.onChange({ messages: [m.folderId, outbox.id], folders: true });
    return { outboxId: id, sendAfter };
  }
  /** null: now. The date people see on the message goes along with it. */
  reschedule(id: number, at: number | null) {
    const { store } = this, o = store.db.get<Row>('SELECT state, envelope FROM outbox WHERE message_id=?', id), raw = store.raw(id);
    if (!o || !raw || o.state !== 'queued') throw new Error(o?.state === 'sending' || !o ? 'It was too late to change this. The message is already on its way.' : 'This message can\'t be given another time. Choose Stop and edit instead.');
    if (at !== null) ahead(at);
    const when = at ?? Date.now(), { sendAt: _, ...envelope } = JSON.parse(o.envelope) as Envelope;
    store.saveBodies([{ id, raw: dated(raw, when) }]);
    store.db.run('UPDATE outbox SET send_after=?, envelope=? WHERE message_id=?', when, JSON.stringify(at === null ? envelope : { ...envelope, sendAt: at }), id);
    store.onChange({ messages: [store.message(id)!.folderId], body: id });
  }
  async recall(id: number): Promise<Draft | null> {
    const { store } = this, o = store.db.get<Row>('SELECT * FROM outbox WHERE message_id=?', id), m = store.message(id);
    if (!o || !m || o.state === 'sending') return null;
    const e = JSON.parse(o.envelope), drafts = store.role(m.accountId, 'drafts');
    store.db.tx(() => { store.db.run('DELETE FROM outbox WHERE message_id=?', id); store.db.run('UPDATE messages SET folder_id=?, is_draft=1 WHERE id=?', drafts.id, id); });
    store.relabel([id]);
    store.onChange({ messages: [m.folderId, drafts.id], folders: true });
    const d = await this.load(id);
    store.db.run("UPDATE drafts SET data=json_set(data,'$.mode',?,'$.sourceId',?) WHERE message_id=?", e.mode, e.sourceId, id);
    return { ...d, mode: e.mode, sourceId: e.sourceId };
  }
}

function ahead(at: number) { if (!(at > Date.now()) || !Number.isFinite(new Date(at).getTime())) throw new Error('That time has already passed. Choose a later one.'); }
/** The same message with another date on it. */
export function dated(raw: Buffer, at: number): Buffer {
  const end = raw.indexOf('\r\n\r\n'), head = raw.toString('latin1', 0, end < 0 ? raw.length : end);
  return Buffer.concat([Buffer.from(head.replace(/^Date:.*$/im, `Date: ${new Date(at).toUTCString().replace('GMT', '+0000')}`), 'latin1'), raw.subarray(head.length)]);
}
/** Names without the marks that make text run backwards, which can dress one address up as another; and no reply address without an address. */
function tidy(p: Parsed): Parsed {
  const one = (a: Address) => ({ name: a.name.replace(/[\u202A-\u202E\u2066-\u2069]/g, '').trim(), address: a.address });
  return { ...p, from: one(p.from), to: p.to.map(one), cc: p.cc.map(one), replyTo: p.replyTo.map(one).filter(a => a.address) };
}
/** Without the signature block, which can have blocks of its own in it. */
export function unsigned(html: string): string {
  const from = html.indexOf('<div id="outlookout-signature"'), div = /<(\/?)div\b[^>]*>/gi;
  if (from < 0) return html;
  div.lastIndex = from;
  for (let m, depth = 0; (m = div.exec(html));) if (!(depth += m[1] ? -1 : 1)) return html.slice(0, from) + html.slice(div.lastIndex);
  return html.slice(0, from);
}
const strip = (s: string) => s.replace(/^\s*((re|fw|fwd|aw|wg|sv|vs|tr|rv)\s*(\[\d+\])?:\s*)+/i, '');
function quoteHead(p: Parsed) {
  const who = (a: Address[]) => a.map(x => x.name && x.name !== x.address ? `${esc(x.name)} &lt;${esc(x.address)}&gt;` : esc(x.address)).join('; ');
  const sent = new Date(p.date).toLocaleString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `<div style="border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0 0 0;margin-top:12pt"><p style="margin:0 0 12pt"><b>From:</b> ${who([p.from])}<br><b>Sent:</b> ${esc(sent)}<br><b>To:</b> ${who(p.to)}${p.cc.length ? `<br><b>Cc:</b> ${who(p.cc)}` : ''}<br><b>Subject:</b> ${esc(p.subject)}</p></div>`;
}
/** mailto: links can fill in the message, but never attach a file. */
export function readMailto(url: string): Partial<Data> {
  try {
    const u = new URL(url), q = u.searchParams;
    const people = (s: string | null) => (s ?? '').split(/[,;]/).map(a => a.trim()).filter(Boolean).map(address => ({ name: '', address }));
    return { to: [...people(decodeURIComponent(u.pathname)), ...people(q.get('to'))], cc: people(q.get('cc')), bcc: people(q.get('bcc')), subject: (q.get('subject') ?? '').slice(0, 1000), html: q.get('body') ? `<p>${esc(q.get('body')!.slice(0, 100_000)).replace(/&#13;|\r/g, '').replace(/\n/g, '<br>')}</p>` : '' };
  } catch { return {}; }
}
