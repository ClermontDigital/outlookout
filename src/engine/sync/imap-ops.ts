import type { ImapFlow } from 'imapflow';
import { MailError } from '../provider.ts';
import type { Row } from '../store/db.ts';
import { imapKey, type FolderRec, type MailStore, type MessageRec, type Op, type OpKind } from '../store/mailstore.ts';
import { NEW_NAMES } from './imap-folders.ts';
import type { Line } from './imap-line.ts';
import { COMPLETE, FORWARDED, fromKeyword, ranges, toKeyword } from './imap-messages.ts';

export interface Host {
  store: MailStore; accountId: string; line: Line; gmail(): boolean;
  /** Reads the server's folder list if that hasn't happened yet. */
  ready(): Promise<void>;
}
/** Where the server has a message right now. */
interface Place { path: string; folderId: number; uid: number | null; header: string | null }
const BATCH = 500;
export const canKeep = (c: ImapFlow, flag: string) => { const p = c.mailbox && c.mailbox.permanentFlags; return !p || p.has('\\*') || [...p].some(f => f.toLowerCase() === flag.toLowerCase()); };

/** A message's number in a folder. While moves are waiting, the number a row holds can belong to the folder it passed through. */
export const numberIn = (m: MessageRec | null | undefined, folderId: number): number | null => m?.uid && m.remoteId === imapKey(folderId, m.uid) ? m.uid : null;
function hasBareNewline(b: Buffer) { for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) if (b[i - 1] !== 13) return true; return false; }

/** Tells the server about changes made on this computer. Every one can be repeated safely after a crash or a lost connection. */
export class Changes {
  private h: Host;
  private started = Date.now();
  /** Where messages went that were deleted here before their move had been sent. */
  private moved = new Map<number, { folderId: number; path: string; uid: number }>();
  /** Messages that turned out to be gone from the server while more changes to them were waiting. */
  private vanished = new Set<number>();
  constructor(h: Host) { this.h = h; }

  async run(op: Op): Promise<void> {
    switch (op.kind) {
      case 'read': case 'flag': case 'answered': return this.mark(op);
      case 'categories': return this.categorize(op);
      case 'move': return this.move(op);
      case 'delete': case 'draft-delete': return this.remove(op);
      case 'append': return this.append(op);
      case 'draft': return this.draft(op);
      case 'folder-create': return this.createFolder(op.payload.folderId);
      case 'folder-rename': return this.renameFolder(op);
      case 'folder-delete': return this.deleteFolder(op.payload.remoteId);
      case 'folder-empty': return this.emptyFolder(op.payload.folderId);
      default: return; // calendars, contacts and tasks have no place in IMAP; they stay on this computer
    }
  }

  // ---- finding things ------------------------------------------------------------------------------
  private folder(id: number): FolderRec | null { try { return this.h.store.folder(id); } catch { return null; } }
  /** The server renumbered a folder, so every number held for it now belongs to some other message. Changes still waiting must find theirs by Message-ID. */
  renumbered(folderId: number) {
    this.h.store.db.run("UPDATE ops SET remote_key=NULL, payload=json_set(payload,'$.uid',NULL,'$.renumbered',json('true')) WHERE account_id=? AND json_extract(payload,'$.from')=? AND json_extract(payload,'$.uid') IS NOT NULL", this.h.accountId, folderId);
    for (const [id, m] of this.moved) if (m.folderId === folderId) this.moved.delete(id);
  }
  private place(op: Op): Place | null {
    const { store } = this.h, id = op.messageId;
    if (id === null) return null;
    const m = store.message(id);
    // A later move or delete is already visible here but the server hasn't heard of it, so the message is still where that one starts from.
    const next = store.db.get<Row>("SELECT payload FROM ops WHERE message_id=? AND id>? AND kind IN ('move','delete') ORDER BY id LIMIT 1", id, op.id);
    if (next) {
      const p = JSON.parse(next.payload), at = this.moved.get(id), path = p.fromRemote ?? this.folder(p.from)?.remoteId;
      return path ? { path, folderId: p.from, uid: p.uid ?? (at?.folderId === p.from ? at!.uid : numberIn(m, p.from)), header: m?.messageId ?? p.messageIdHeader ?? null } : null;
    }
    const path = m && this.folder(m.folderId)?.remoteId;
    return m && path ? { path, folderId: m.folderId, uid: numberIn(m, m.folderId), header: m.messageId } : null;
  }
  private async open(p: { path: string; folderId: number }): Promise<ImapFlow> {
    const { c, box } = await this.h.line.open(p.path), known = this.folder(p.folderId)?.uidvalidity;
    // Sync puts the new numbers in place first; until then any number held here could be the wrong message.
    if (known && known !== String(box.uidValidity)) throw new MailError('retry', 'The server reorganised this folder. Reading it again first.', 1000);
    return c;
  }
  private async search(path: string, header: string | null): Promise<number | null> {
    if (!header) return null;
    const { c } = await this.h.line.open(path);
    const r = await this.h.line.must(c, () => c.search({ header: { 'message-id': header }, deleted: false }, { uid: true }));
    return r.at(-1) ?? null;
  }
  private async exists(c: ImapFlow, uid: number) { return (await this.h.line.must(c, () => c.search({ uid: String(uid), deleted: false }, { uid: true }))).includes(uid); }
  /** Changes right behind this one that can go in the same command. */
  private following(op: Op, same: (o: { kind: OpKind; payload: Row; messageId: number | null }) => boolean): Op[] {
    const out: Op[] = [];
    for (const r of this.h.store.db.all<Row>('SELECT * FROM ops WHERE account_id=? AND id>? ORDER BY id LIMIT ?', this.h.accountId, op.id, BATCH - 1)) {
      const o: Op = { id: r.id, accountId: r.account_id, kind: r.kind, messageId: r.message_id, remoteKey: r.remote_key, payload: JSON.parse(r.payload), attempts: r.attempts, created: r.created };
      if (!same(o)) break;
      out.push(o);
    }
    return out;
  }

  /** Tick off changes that went along with another one, all in one write. */
  private finished(ops: Op[]) { this.h.store.db.tx(() => { for (const o of ops) this.h.store.opDone(o.id); }); }

  // ---- flags -----------------------------------------------------------------------------------------
  private async located(op: Op): Promise<{ at: Place; uid: number }> {
    await this.h.ready();
    const at = this.place(op), uid = at && (at.uid ?? await this.search(at.path, at.header));
    if (!at || !uid) throw new MailError('gone', 'That message is no longer on the server.');
    return { at, uid };
  }
  private async mark(op: Op) {
    if (op.messageId === null || !this.place(op) && !this.h.store.message(op.messageId)) return; // deleted since
    const v = op.payload.value, [add, off] = op.kind === 'read' ? [v ? ['\\Seen'] : [], v ? [] : ['\\Seen']]
      : op.kind === 'answered' ? [[op.payload.how === 'forwarded' ? FORWARDED : '\\Answered'], []]
      : [v === 1 ? ['\\Flagged'] : v === 2 ? [COMPLETE] : [], v === 1 ? [COMPLETE] : v === 2 ? ['\\Flagged'] : ['\\Flagged', COMPLETE]];
    const { at, uid } = await this.located(op), key = JSON.stringify(op.payload), more: { op: Op; uid: number }[] = [];
    for (const o of this.following(op, o => o.kind === op.kind && JSON.stringify(o.payload) === key)) {
      const p = this.place(o);
      if (!p?.uid || p.folderId !== at.folderId) break;
      more.push({ op: o, uid: p.uid });
    }
    const c = await this.open(at), store = async (uids: number[]) => {
      const set = ranges(uids), plus = add.filter(f => canKeep(c, f)), minus = off.filter(f => canKeep(c, f));
      if (minus.length) await this.h.line.must(c, () => c.messageFlagsRemove(set, minus, { uid: true, silent: true }));
      if (plus.length) await this.h.line.must(c, () => c.messageFlagsAdd(set, plus, { uid: true, silent: true }));
    };
    if (more.length) try { await store([uid, ...more.map(x => x.uid)]); this.finished(more.map(x => x.op)); return; } catch (e) { if ((e as MailError).kind !== 'rejected') throw e; }
    await store([uid]);
  }
  private async categorize(op: Op) {
    if (op.messageId === null || !this.place(op) && !this.h.store.message(op.messageId)) return;
    const { at, uid } = await this.located(op), c = await this.open(at), want = op.payload.value as string[];
    if (!canKeep(c, '\\*')) return; // this server can't hold them, so they stay on this computer
    const m = await this.h.line.must(c, () => c.fetchOne(String(uid), { uid: true, flags: true }, { uid: true })).catch(e => { throw (e as MailError).kind === 'rejected' ? new MailError('gone', 'That message is no longer on the server.') : e; });
    const now = [...m.flags ?? []].filter(f => fromKeyword(f) !== null), off = now.filter(f => !want.includes(fromKeyword(f)!)), add = want.filter(w => !now.some(f => fromKeyword(f) === w)).map(toKeyword).filter(Boolean);
    if (off.length) await this.h.line.must(c, () => c.messageFlagsRemove(String(uid), off, { uid: true, silent: true }));
    if (add.length) await this.h.line.must(c, () => c.messageFlagsAdd(String(uid), add, { uid: true, silent: true }));
  }

  // ---- moving and deleting ---------------------------------------------------------------------------
  /** Remember the number a message has in its new folder. */
  private settle(messageId: number | null, folderId: number, path: string, uid: number, validity?: bigint) {
    const { store } = this.h, f = this.folder(folderId);
    if (messageId === null || !f) return;
    if (validity && f.uidvalidity && f.uidvalidity !== String(validity)) return; // renumbered: the next sync matches it by Message-ID
    if (validity && !f.uidvalidity) store.setFolderState(folderId, { uidvalidity: String(validity) });
    if (!store.message(messageId)) { this.moved.set(messageId, { folderId, path, uid }); return; }
    const key = imapKey(folderId, uid), twin = store.db.get<{ id: number; folder_id: number }>('SELECT id, folder_id FROM messages WHERE account_id=? AND remote_id=? AND id<>?', this.h.accountId, key, messageId);
    if (twin) store.removeRemote(twin.folder_id, [key]); // a sync got there first; keep the one that was here all along
    try { store.setRemoteId(messageId, key, uid); } catch { /* the other copy has changes waiting, so it stays the server's one */ }
  }
  /** The server no longer has a message that was being moved. Don't leave a copy behind that exists nowhere else, unless it never came from the server. */
  private lost(op: Op): MailError {
    const { store } = this.h, id = op.messageId;
    if (id !== null && (typeof op.payload.uid === 'number' || op.payload.renumbered || this.vanished.has(id))) {
      if (store.db.get('SELECT 1 FROM ops WHERE message_id=? AND id>?', id, op.id)) this.vanished.add(id);
      else {
        this.vanished.delete(id);
        const m = store.message(id);
        if (m && !m.remoteId) { store.db.run('DELETE FROM messages WHERE id=?', id); store.onChange({ messages: [m.folderId], folders: true }); }
      }
    }
    return new MailError('gone', 'That message is no longer on the server.');
  }
  private async anywhere(header: string | null): Promise<string | null> {
    const list = header ? this.h.store.folders(this.h.accountId) : [];
    for (const f of list) if (f.remoteId && await this.search(f.remoteId, header).catch(e => { if (!['gone', 'rejected'].includes((e as MailError).kind)) throw e; return null; })) return f.remoteId;
    return null;
  }
  private async move(op: Op) {
    const { store, line } = this.h, p = op.payload;
    await this.h.ready();
    const target = this.folder(p.to);
    if (!target) return; // that folder is gone as well, and what was in it has been moved on again
    const m = op.messageId === null ? null : store.message(op.messageId), header = m?.messageId ?? null, to = await this.path(target);
    const path = p.fromRemote ?? this.folder(p.from)?.remoteId ?? await this.anywhere(header); // it never reached a folder that only existed here for a while
    if (!path) throw this.lost(op);
    if (path === to) { const there = m && !numberIn(m, p.to) ? await this.search(to, header) : null; if (there) this.settle(op.messageId, p.to, to, there); return; }
    const from = { path, folderId: p.from as number }, before = this.moved.get(op.messageId ?? -1);
    let uid: number | null = p.uid ?? (before?.folderId === p.from ? before!.uid : numberIn(m, p.from));
    uid ??= await this.search(path, header);
    let c = await this.open(from);
    const mapped = c.capabilities.has('MOVE') && c.capabilities.has('UIDPLUS'), again = op.attempts > 0 || op.created < this.started;
    // The message may already have been moved, with the answer lost to a crash. COPYUID tells; without it, look first.
    if (uid && !mapped && !await this.exists(c, uid)) uid = null;
    if (!uid) {
      const there = await this.search(to, header);
      if (!there) throw this.lost(op);
      return this.settle(op.messageId, p.to, to, there);
    }
    const more = !mapped ? [] : this.following(op, o => o.kind === 'move' && o.payload.from === p.from && o.payload.to === p.to && typeof o.payload.uid === 'number');
    if (more.length) {
      const r = await line.must(c, () => c.messageMove(ranges([uid, ...more.map(o => o.payload.uid as number)]), to, { uid: true })).catch(e => { if ((e as MailError).kind !== 'rejected') throw e; return null; });
      store.db.tx(() => {
        for (const o of [op, ...more]) { const n = r?.uidMap?.get(o === op ? uid : o.payload.uid); if (n) { this.settle(o.messageId, p.to, to, n, r!.uidValidity); if (o !== op) store.opDone(o.id); } }
      });
      if (r?.uidMap?.has(uid)) return;
    }
    const next = mapped ? 0 : (await line.must(c, () => c.status(to, { uidNext: true }))).uidNext ?? 1;
    if (c.capabilities.has('MOVE')) {
      const r = await this.creating(to, () => line.must(c, () => c.messageMove(String(uid), to, { uid: true })));
      const n = r.uidMap?.get(uid);
      if (n) return this.settle(op.messageId, p.to, to, n, r.uidValidity);
      if (mapped) { const there = await this.search(to, header); if (!there) throw this.lost(op); return this.settle(op.messageId, p.to, to, there); }
    } else {
      const copied = again && header ? await this.search(to, header) : null;
      c = await this.open(from);
      const r = copied ? null : await this.creating(to, () => line.must(c, () => c.messageCopy(String(uid), to, { uid: true })));
      await this.erase(c, [uid]);
      const n = copied ?? r?.uidMap?.get(uid);
      if (n) return this.settle(op.messageId, p.to, to, n, r?.uidValidity);
    }
    const there = await this.search(to, header) ?? await this.newest(to, next);
    if (there) this.settle(op.messageId, p.to, to, there);
  }
  /** The one message that arrived in a folder since a moment ago, if there's exactly one. */
  private async newest(path: string, next: number): Promise<number | null> {
    const { c } = await this.h.line.open(path, { again: true });
    const r = (await this.h.line.must(c, () => c.search({ uid: `${next}:*` }, { uid: true }))).filter(u => u >= next);
    return r.length === 1 ? r[0]! : null;
  }
  /** Delete for good. A plain EXPUNGE also removes whatever other mail programs have marked, so it's only used when that's nothing. */
  private async erase(c: ImapFlow, uids: number[]) {
    const set = ranges(uids), { line } = this.h;
    if (!c.capabilities.has('UIDPLUS')) {
      const marked = await line.must(c, () => c.search({ deleted: true }, { uid: true }));
      if (marked.some(u => !uids.includes(u))) { await line.must(c, () => c.messageFlagsAdd(set, ['\\Deleted'], { uid: true, silent: true })); return; } // hidden here, cleared out by the server or the other program later
    }
    await line.must(c, () => c.messageDelete(set, { uid: true }));
  }
  private async remove(op: Op) {
    const { store, line } = this.h, p = op.payload;
    await this.h.ready();
    const known = op.messageId === null ? undefined : this.moved.get(op.messageId), folder = this.folder(p.from), path = p.fromRemote ?? folder?.remoteId ?? null;
    if (!path) return;
    const uid: number | null = p.uid ?? (known?.folderId === p.from ? known!.uid : null) ?? await this.search(path, p.messageIdHeader ?? null);
    if (!uid) return;
    const more = this.following(op, o => (o.kind === 'delete' || o.kind === 'draft-delete') && o.payload.from === p.from && typeof o.payload.uid === 'number');
    let c: ImapFlow;
    try { c = await this.open({ path, folderId: p.from }); } catch (e) { if ((e as MailError).kind === 'gone') return; throw e; }
    let uids = [uid, ...more.map(o => o.payload.uid as number)];
    // Gmail only takes the label off outside Trash and Spam, which would leave the message in All Mail.
    if (this.h.gmail() && !['trash', 'junk'].includes(folder?.role ?? '')) {
      const trash = await this.path(store.role(this.h.accountId, 'trash')), r = await line.must(c, () => c.messageMove(ranges(uids), trash, { uid: true }));
      uids = [...r.uidMap?.values() ?? []];
      if (uids.length) ({ c } = await line.open(trash));
    }
    if (uids.length) await this.erase(c, uids);
    this.finished(more);
    if (op.messageId !== null) this.moved.delete(op.messageId);
  }

  // ---- uploading -------------------------------------------------------------------------------------
  private async upload(m: MessageRec, folder: FolderRec, flags: string[], look: boolean): Promise<void> {
    const { store, line } = this.h, path = await this.path(folder), raw = store.raw(m.id);
    if (!raw) throw m.bodyState === 1 ? new MailError('retry', 'This message is being repaired.', 10_000) : new MailError('rejected', 'This message can\'t be uploaded because it was never fully downloaded.');
    const there = look ? await this.search(path, m.messageId) : null;
    if (there) return this.settle(m.id, folder.id, path, there);
    const c = await line.get(), bytes = hasBareNewline(raw) ? Buffer.from(raw.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1') : raw;
    const send = (f: string[]) => this.creating(path, () => line.must(c, () => c.append(path, bytes, f, new Date(m.received))));
    // Some servers refuse the whole message over a keyword they don't keep.
    const r = await send(flags).catch(e => { const plain = flags.filter(f => f.startsWith('\\')); if ((e as MailError).kind !== 'rejected' || plain.length === flags.length) throw e; return send(plain); });
    const uid = r.uid ?? await this.search(path, m.messageId);
    if (uid) this.settle(m.id, folder.id, path, uid, r.uidValidity);
  }
  private async append(op: Op) {
    await this.h.ready();
    const { store } = this.h, m = op.messageId === null ? null : store.message(op.messageId), folder = this.folder(op.payload.to);
    if (!m || !folder || m.remoteId) return;
    const flags = [...m.isRead ? ['\\Seen'] : [], ...m.flag === 1 ? ['\\Flagged'] : m.flag === 2 ? [COMPLETE] : [], ...m.isAnswered ? ['\\Answered'] : [], ...m.isForwarded ? [FORWARDED] : [], ...m.isDraft ? ['\\Draft'] : [], ...m.categories.map(toKeyword)];
    // Some servers file sent mail themselves, and an upload may have worked just before a crash.
    await this.upload(m, folder, flags, folder.role === 'sent' || op.attempts > 0 || op.created < this.started);
  }
  private async draft(op: Op) {
    await this.h.ready();
    const { store } = this.h, p = op.payload, id = op.messageId!, old = p.uid, m = store.message(id), current = m?.isDraft ? m : null;
    const folder = current && this.folder(current.folderId), before = numberIn(current, p.from);
    // Saved again since, so only the latest version needs to go. It replaces the same old copy.
    if (op.attempts === 0 && store.db.get("SELECT 1 FROM ops WHERE message_id=? AND id>? AND kind='draft'", id, op.id)) return;
    if (current && folder) await this.upload(current, folder, ['\\Draft', '\\Seen'], op.attempts > 0 || op.created < this.started);
    const now = store.message(id), path = p.fromRemote ?? this.folder(p.from)?.remoteId, stale = new Set<number>([old, before].filter(u => typeof u === 'number'));
    if (now) stale.delete(numberIn(now, p.from) ?? 0);
    const orphan = this.moved.get(id); // thrown away while it was being uploaded
    if (!now && orphan) { stale.add(orphan.uid); this.moved.delete(id); }
    if (path && stale.size) await this.erase(await this.open({ path, folderId: p.from }), [...stale]);
  }

  // ---- folders ---------------------------------------------------------------------------------------
  /** The server's name for a folder, making the folder there if it doesn't exist yet. */
  private async path(f: FolderRec): Promise<string> {
    if (f.remoteId) return f.remoteId;
    const { line, store } = this.h, parent = f.parentId === null ? null : this.folder(f.parentId);
    await line.get();
    const under = parent ? await this.path(parent) + line.delimiter : line.prefix, name = (f.role && NEW_NAMES[f.role] || f.name).split(line.delimiter).join('-').trim();
    const path = under + name;
    await this.make(path);
    // A sync between creating it and this moment would have added it as a new, separate folder.
    const twin = store.db.get<{ id: number }>('SELECT id FROM folders WHERE account_id=? AND remote_id=? AND id<>?', this.h.accountId, path, f.id);
    store.db.tx(() => {
      if (twin) store.db.run('DELETE FROM folders WHERE id=?', twin.id);
      store.setFolderState(f.id, { remoteId: path, uidvalidity: null, modseq: null, cursor: null, complete: false });
    });
    return path;
  }
  private async make(path: string) { const c = await this.h.line.get(); await this.h.line.must(c, () => c.mailboxCreate(path)).catch(e => { if (!/exist/i.test((e as Error).message) || (e as MailError).kind !== 'rejected') throw e; }); }
  /** Run something that needs a folder, creating the folder if the server says it's missing. */
  private async creating<T>(path: string, run: () => Promise<T>): Promise<T> {
    try { return await run(); } catch (e) { if ((e as MailError).kind !== 'gone') throw e; await this.make(path); return run(); }
  }
  private async createFolder(id: number) { await this.h.ready(); const f = this.folder(id); if (f) await this.path(f); }
  private async renameFolder(op: Op) {
    await this.h.ready();
    const { store, line } = this.h, f = this.folder(op.payload.folderId);
    if (!f) return;
    if (!f.remoteId) { await this.path(f); return; }
    const c = await line.get(), d = line.delimiter, old = f.remoteId, cut = old.lastIndexOf(d), path = old.slice(0, cut + 1) + String(op.payload.name).split(d).join('-').trim();
    if (path === old) return;
    await line.must(c, () => c.mailboxRename(old, path)).catch(async e => {
      // Already renamed, by this computer before a crash or by someone else.
      const list = await line.must(c, () => c.list());
      if (list.some(l => l.path === old) || !list.some(l => l.path === path)) throw e;
    });
    store.db.tx(() => { for (const x of store.folders(this.h.accountId)) if (x.remoteId === old || x.remoteId?.startsWith(old + d)) store.setFolderState(x.id, { remoteId: path + x.remoteId.slice(old.length) }); });
    await c.mailboxUnsubscribe(old).catch(() => {}); await c.mailboxSubscribe(path).catch(() => {});
  }
  private async deleteFolder(path: string | null) {
    if (!path) return;
    await this.h.ready();
    const { line, store } = this.h, trash = store.role(this.h.accountId, 'trash');
    // Mail that never reached this computer is still inside. It goes to Deleted Items like the rest.
    const opened = await line.open(path, { again: true }).catch(e => { if (!['gone', 'rejected'].includes((e as MailError).kind)) throw e; return null; }); // gone already, or a name that can't hold mail
    if (opened?.box.exists) {
      const { c } = opened, left = await line.must(c, () => c.search({ deleted: false }, { uid: true })), to = left.length ? await this.path(trash) : '';
      for (let i = 0; i < left.length; i += BATCH) {
        const some = left.slice(i, i + BATCH), set = ranges(some);
        if (c.capabilities.has('MOVE')) await line.must(c, () => c.messageMove(set, to, { uid: true }));
        else { await line.must(c, () => c.messageCopy(set, to, { uid: true })); await this.erase(c, some); }
      }
    }
    const c = await line.get();
    await line.must(c, () => c.mailboxDelete(path)).catch(async e => { if ((await line.must(c, () => c.list())).some(l => l.path === path)) throw e; });
    await c.mailboxUnsubscribe(path).catch(() => {});
  }
  private async emptyFolder(id: number) {
    await this.h.ready();
    const f = this.folder(id);
    if (!f?.remoteId) return;
    // Only what this computer knew about when the person asked, not what has arrived since.
    const next = Number(JSON.parse(f.cursor ?? '{}').next ?? 1), c = await this.open({ path: f.remoteId, folderId: id });
    const uids = next > 1 ? await this.h.line.must(c, () => c.search({ uid: `1:${next - 1}`, deleted: false }, { uid: true })) : [];
    for (let i = 0; i < uids.length; i += BATCH) await this.erase(c, uids.slice(i, i + BATCH));
  }
}
