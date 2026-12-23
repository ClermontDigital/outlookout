import type { ImapFlow } from 'imapflow';
import { MailError } from '../provider.ts';
import type { Row } from '../store/db.ts';
import { imapKey, type FolderRec, type MailStore, type MessageRec, type Op, type OpKind } from '../store/mailstore.ts';
import { certain, exact, ofRow, ofServer, ours, searchable, TRAITS, type Rule, type Traits } from './imap-find.ts';
import { NEW_NAMES } from './imap-folders.ts';
import type { Line } from './imap-line.ts';
import { COMPLETE, FORWARDED, fromKeyword, ranges, toKeyword } from './imap-messages.ts';

export interface Host {
  store: MailStore; accountId: string; line: Line; gmail(): boolean;
  /** Reads the server's folder list if that hasn't happened yet. */
  ready(): Promise<void>;
  /** Reads it again. */
  relist(): Promise<unknown>;
  /** The server renumbered a folder that sync hasn't read since. Changes in it wait until it has. */
  outdated(folderId: number): void;
}
/** Where the server has a message right now. */
interface Place { path: string; folderId: number; uid: number | null; look: Traits }
const BATCH = 500;
/** More messages than this with the same Message-ID is somebody playing games. */
const MANY = 100;
export const canKeep = (c: ImapFlow, flag: string) => { const p = c.mailbox && c.mailbox.permanentFlags; return !p || p.has('\\*') || [...p].some(f => f.toLowerCase() === flag.toLowerCase()); };

/** A message's number in a folder. While moves are waiting, the number a row holds can belong to the folder it passed through. */
export const numberIn = (m: MessageRec | null | undefined, folderId: number): number | null => m?.uid && m.remoteId === imapKey(folderId, m.uid) ? m.uid : null;
function hasBareNewline(b: Buffer) { for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) if (b[i - 1] !== 13) return true; return false; }

class NameTaken extends MailError { constructor() { super('rejected', 'There is already a folder with that name there.'); } }

/** Tells the server about changes made on this computer. Every one can be repeated safely after a crash or a lost connection. */
export class Changes {
  private h: Host;
  private started = Date.now();
  /** Where messages went that were deleted here before their move had been sent. */
  private moved = new Map<number, { folderId: number; path: string; uid: number }>();
  /** Messages that turned out to be gone from the server while more changes to them were waiting. */
  private vanished = new Set<number>();
  /** Folders that were renamed or deleted in another program while changes to their mail were waiting: where that mail turned up, and how often it didn't. */
  private renamed = new Map<string, { at?: { path: string; folderId: number }; misses: number }>();
  constructor(h: Host) { this.h = h; }

  async run(op: Op): Promise<void> {
    try { return await this.apply(op); } catch (e) {
      // Another program may have renamed or deleted the folder while it was open here. Opening it again tells.
      const box = this.h.line.live?.mailbox;
      if (!['gone', 'rejected'].includes((e as MailError).kind) || !box || await this.still(box.path, true)) throw e;
    }
    return this.apply(op);
  }
  private async apply(op: Op): Promise<void> {
    switch (op.kind) {
      case 'read': case 'flag': case 'answered': return this.mark(op);
      case 'categories': return this.categorize(op);
      case 'move': return this.move(op);
      case 'delete': case 'draft-delete': return this.remove(op);
      case 'append': return this.append(op);
      case 'draft': return this.draft(op);
      case 'folder-create': return this.createFolder(op.payload.folderId);
      case 'folder-rename': return this.renameFolder(op);
      case 'folder-move': return this.moveFolder(op);
      case 'folder-delete': return this.deleteFolder(op.payload.remoteId);
      case 'folder-empty': return this.emptyFolder(op.payload.folderId);
      default: return; // calendars, contacts and tasks have no place in IMAP; they stay on this computer
    }
  }

  // ---- finding things ------------------------------------------------------------------------------
  private folder(id: number): FolderRec | null { try { return this.h.store.folder(id); } catch { return null; } }
  /** The server renumbered a folder, so every number held for it now belongs to some other message. Changes still waiting must find theirs again. Called while the old numbers are still in place. */
  renumbered(folderId: number) {
    this.h.store.db.run("UPDATE ops SET payload=json_set(payload,'$.renumbered',json('true')) WHERE message_id IN (SELECT id FROM messages WHERE folder_id=? AND uid IS NOT NULL)", folderId);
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
      return path ? { path, folderId: p.from, uid: p.uid ?? (at?.folderId === p.from ? at!.uid : numberIn(m, p.from)), look: this.look(m, p) } : null;
    }
    const path = m && this.folder(m.folderId)?.remoteId;
    return m && path ? { path, folderId: m.folderId, uid: numberIn(m, m.folderId), look: ofRow(m) } : null;
  }
  /** What is known about a message, which may only be what was noted down when it was deleted. */
  private look(m: MessageRec | null, p: Row): Traits { return m ? ofRow(m) : { ...p.about, id: p.messageIdHeader ?? null }; }
  private async open(p: { path: string; folderId: number }): Promise<ImapFlow> {
    const { c, box } = await this.h.line.open(p.path), known = this.folder(p.folderId)?.uidvalidity;
    // Sync puts the new numbers in place first; until then any number held here could be the wrong message.
    if (known && known !== String(box.uidValidity)) { this.h.outdated(p.folderId); throw Object.assign(new MailError('retry', 'The server reorganised this folder. Reading it again first.', 1000), { queued: true }); }
    return c;
  }
  /** The numbers of every message in a folder that fits. Finding none is always safe: the server is left as it is, and sync shows what it has. */
  private async find(path: string, look: Traits, rule: Rule = certain): Promise<number[]> {
    if (!searchable(look.id)) return [];
    const { c } = await this.h.line.open(path), id = look.id;
    const hits = await this.h.line.must(c, () => c.search({ header: { 'message-id': id }, deleted: false }, { uid: true }));
    if (!hits.length || hits.length > MANY) return [];
    const fit = (await this.h.line.must(c, () => c.fetchAll(ranges(hits), TRAITS, { uid: true }))).filter(m => hits.includes(m.uid) && rule(look, ofServer(m))), best = fit.filter(m => exact(look, ofServer(m)));
    return (best.length ? best : fit).map(m => m.uid);
  }
  /** The one message that fits. With two there is no telling which was meant, so then it's none. */
  private async one(path: string, look: Traits, rule?: Rule): Promise<number | null> { const r = await this.find(path, look, rule); return r.length === 1 ? r[0]! : null; }
  /** The same, leaving out what was in the folder before message `id` was put there. */
  private async added(folderId: number, path: string, look: Traits, id: number | null, rule?: Rule): Promise<number | null> { const r = (await this.find(path, look, rule)).filter(uid => !this.h.store.wasBefore(this.h.accountId, imapKey(folderId, uid), id)); return r.length === 1 ? r[0]! : null; }
  private rule(folderId: number): Rule { return ['sent', 'drafts'].includes(this.folder(folderId)?.role ?? '') ? ours : certain; }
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
    let at = this.place(op);
    if (at && !await this.still(at.path)) { const now = await this.followed(at.path, at.look); at = now && { ...now, look: at.look }; }
    const uid = at && (at.uid ?? await this.one(at.path, at.look, this.rule(at.folderId)));
    if (!at || !uid) throw this.lost(op);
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
    if (validity && f.uidvalidity && f.uidvalidity !== String(validity)) return; // renumbered: the next sync matches it up
    if (validity && !f.uidvalidity) store.setFolderState(folderId, { uidvalidity: String(validity) });
    if (!store.message(messageId)) { this.moved.set(messageId, { folderId, path, uid }); return; }
    const key = imapKey(folderId, uid), twin = store.db.get<{ id: number; folder_id: number }>('SELECT id, folder_id FROM messages WHERE account_id=? AND remote_id=? AND id<>?', this.h.accountId, key, messageId);
    if (twin) store.removeRemote(twin.folder_id, [key]); // a sync got there first; keep the one that was here all along
    try { store.setRemoteId(messageId, key, uid); } catch { /* the other copy has changes waiting, so it stays the server's one */ }
  }
  /** The server no longer has a message that was being changed. Don't leave a copy behind that exists nowhere else, unless it never came from the server. */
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
  private async anywhere(look: Traits): Promise<{ path: string; folderId: number; uid: number } | null> {
    const all: { path: string; folderId: number; uid: number }[] = [];
    if (searchable(look.id)) for (const f of this.h.store.folders(this.h.accountId)) if (f.remoteId) {
      const path = f.remoteId, r = await this.find(path, look, this.rule(f.id)).catch(e => { if (!['gone', 'rejected'].includes((e as MailError).kind)) throw e; return []; });
      all.push(...r.map(uid => ({ path, folderId: f.id, uid })));
    }
    return all.length === 1 ? all[0]! : null;
  }
  private async still(path: string, again = false): Promise<boolean> {
    try { await this.h.line.open(path, { again }); this.renamed.delete(path); return true; } catch (e) {
      const { kind } = e as MailError;
      if (kind !== 'gone' && kind !== 'rejected') throw e;
      if (!this.renamed.has(path)) { await this.h.relist(); this.renamed.set(path, { misses: 0 }); }
      // Some servers only say no, which can also mean that nobody may look inside.
      if (kind === 'rejected' && this.h.store.folders(this.h.accountId).some(f => f.remoteId === path)) { this.renamed.delete(path); throw e; }
      return false;
    }
  }
  /** Finds a message whose folder isn't there any more. */
  private async followed(path: string, look: Traits): Promise<{ path: string; folderId: number; uid: number } | null> {
    const r = this.renamed.get(path)!;
    if (r.misses >= 20) return null; // it was deleted, with everything in it
    const uid = r.at && await this.one(r.at.path, look, this.rule(r.at.folderId)).catch(e => { if ((e as MailError).kind !== 'gone') throw e; return null; });
    const at = r.at && uid ? { ...r.at, uid } : await this.anywhere(look);
    if (at) { r.at = { path: at.path, folderId: at.folderId }; r.misses = 0; } else r.misses++;
    return at;
  }
  private async move(op: Op) {
    const { store, line } = this.h, p = op.payload;
    await this.h.ready();
    let target = this.folder(p.to);
    if (!target) {
      if (op.messageId === null || !store.message(op.messageId) || store.db.get("SELECT 1 FROM ops WHERE message_id=? AND id>? AND kind IN ('move','delete')", op.messageId, op.id)) return; // deleted here, after moving on what was in it
      throw new MailError('rejected', 'The folder it was moved to has been deleted.');
    }
    const m = op.messageId === null ? null : store.message(op.messageId), look = this.look(m, p);
    let to = await this.path(target);
    let path: string | null = p.fromRemote ?? this.folder(p.from)?.remoteId ?? null, folderId = p.from as number;
    const before = this.moved.get(op.messageId ?? -1);
    let uid: number | null = p.uid ?? (before?.folderId === p.from ? before!.uid : numberIn(m, p.from));
    if (!path) { const at = await this.anywhere(look); if (at) ({ path, folderId, uid } = at); } // it never reached a folder that only existed here for a while
    if (!path) throw this.lost(op);
    const here = path === to || await this.still(path);
    if (!here) {
      const at = await this.followed(path, look);
      target = this.folder(p.to); // reading the folders again may have shown that this one is gone too
      if (!at || !target) throw this.lost(op);
      ({ path, folderId, uid } = at); to = await this.path(target);
    }
    if (path === to) { const there = m && !numberIn(m, p.to) ? await this.one(to, look, this.rule(p.to)) : null; if (there) this.settle(op.messageId, p.to, to, there); return; }
    const from = { path, folderId };
    uid ??= await this.one(path, look, this.rule(folderId));
    let c = await this.open(from);
    const mapped = c.capabilities.has('MOVE') && c.capabilities.has('UIDPLUS'), again = op.attempts > 0 || op.created < this.started;
    // The message may already have been moved, with the answer lost to a crash. COPYUID tells; without it, look first.
    if (uid && !mapped && !await this.exists(c, uid)) uid = null;
    if (!uid) {
      const there = await this.one(to, look);
      if (!there) throw this.lost(op);
      return this.settle(op.messageId, p.to, to, there);
    }
    const more = !mapped || !here ? [] : this.following(op, o => o.kind === 'move' && o.payload.from === p.from && o.payload.to === p.to && typeof o.payload.uid === 'number');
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
      if (mapped) { const there = await this.one(to, look); if (!there) throw this.lost(op); return this.settle(op.messageId, p.to, to, there); }
    } else {
      const copied = again ? await this.find(to, look) : [];
      c = await this.open(from);
      const r = copied.length ? null : await this.creating(to, () => line.must(c, () => c.messageCopy(String(uid), to, { uid: true })));
      await this.erase(c, [uid]);
      const n = copied.at(-1) ?? r?.uidMap?.get(uid);
      if (n) return this.settle(op.messageId, p.to, to, n, r?.uidValidity);
    }
    const there = await this.newest(to, next, look);
    if (there) this.settle(op.messageId, p.to, to, there);
  }
  /** What was just put in a folder: the only message, or the only one with that Message-ID, to arrive there since. */
  private async newest(path: string, next: number, look: Traits): Promise<number | null> {
    const { line } = this.h, { c } = await line.open(path, { again: true });
    let r = (await line.must(c, () => c.search({ uid: `${next}:*` }, { uid: true }))).filter(u => u >= next);
    if (r.length > 1 && r.length <= MANY && look.id) r = (await line.must(c, () => c.fetchAll(ranges(r), TRAITS, { uid: true }))).filter(m => r.includes(m.uid) && ofServer(m).id === look.id).map(m => m.uid);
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
    const uid: number | null = p.uid ?? (known?.folderId === p.from ? known!.uid : null) ?? await this.added(p.from, path, this.look(null, p), op.messageId);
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
  private async upload(m: MessageRec, folder: FolderRec, flags: string[], look: boolean, copy = false): Promise<void> { // look: whether it could be there already
    const { store, line } = this.h, path = await this.path(folder), raw = store.raw(m.id);
    if (!raw) throw m.bodyState === 1 ? new MailError('retry', 'This message is being repaired.', 10_000) : new MailError('rejected', 'This message can\'t be uploaded because it was never fully downloaded.');
    const there = !look ? undefined : copy ? await this.added(folder.id, path, ofRow(m), m.id, this.rule(folder.id)) : (await this.find(path, ofRow(m), this.rule(folder.id))).at(-1);
    if (there) return this.settle(m.id, folder.id, path, there);
    const c = await line.get(), next = c.capabilities.has('UIDPLUS') ? 0 : (await line.must(c, () => c.status(path, { uidNext: true })).catch(e => { if ((e as MailError).kind !== 'gone') throw e; return null; }))?.uidNext ?? 1, bytes = hasBareNewline(raw) ? Buffer.from(raw.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1') : raw;
    const send = (f: string[]) => this.creating(path, () => line.must(c, () => c.append(path, bytes, f, new Date(m.received))));
    // Some servers refuse the whole message over a keyword they don't keep.
    const r = await send(flags).catch(e => { const plain = flags.filter(f => f.startsWith('\\')); if ((e as MailError).kind !== 'rejected' || plain.length === flags.length) throw e; return send(plain); });
    const uid = r.uid ?? (next ? await this.newest(path, next, ofRow(m)) : await this.one(path, ofRow(m), this.rule(folder.id)));
    if (uid) this.settle(m.id, folder.id, path, uid, r.uidValidity);
  }
  private async append(op: Op) {
    await this.h.ready();
    const { store } = this.h, m = op.messageId === null ? null : store.message(op.messageId), folder = this.folder(op.payload.to);
    if (!m || !folder || m.remoteId) return;
    const flags = [...m.isRead ? ['\\Seen'] : [], ...m.flag === 1 ? ['\\Flagged'] : m.flag === 2 ? [COMPLETE] : [], ...m.isAnswered ? ['\\Answered'] : [], ...m.isForwarded ? [FORWARDED] : [], ...m.isDraft ? ['\\Draft'] : [], ...m.categories.map(toKeyword)];
    // Some servers file sent mail themselves, and an upload may have worked just before a crash.
    const look = folder.role === 'sent' || op.payload.look || op.attempts > 0 || op.created < this.started;
    if (op.payload.fromRemote && await this.copy(op, m, folder, look)) return;
    if (!m.content) { store.dropCopy(m.id); throw new MailError('rejected', 'The original is no longer on the server.'); }
    await this.upload(m, folder, flags, look, op.payload.copy);
  }
  /** The server copies a message itself, so nothing has to be sent. False if it can't: then it's uploaded like any other. */
  private async copy(op: Op, m: MessageRec, folder: FolderRec, look: boolean): Promise<boolean> {
    const { store, line } = this.h, p = op.payload, to = await this.path(folder), from = { path: p.fromRemote as string, folderId: p.from as number };
    const there = look ? await this.added(folder.id, to, ofRow(m), m.id, this.rule(folder.id)) : null;
    if (there) { this.settle(m.id, folder.id, to, there); return true; }
    const missing = (e: unknown) => { if (!['gone', 'rejected'].includes((e as MailError).kind)) throw e; return null; };
    const uid: number | null = p.uid ?? await this.one(from.path, ofRow(m), this.rule(from.folderId)).catch(missing);
    if (!uid) return false;
    let c = await this.open(from).catch(missing); if (!c) return false;
    const mapped = c.capabilities.has('UIDPLUS'), next = mapped ? 0 : (await line.must(c, () => c!.status(to, { uidNext: true })).catch(missing))?.uidNext ?? 1;
    if (!mapped && !await this.exists(c, uid)) return false;
    const more = !mapped || look ? [] : this.following(op, o => o.kind === 'append' && o.payload.from === p.from && o.payload.fromRemote === p.fromRemote && o.payload.to === p.to && typeof o.payload.uid === 'number' && !!store.message(o.messageId!));
    const send = (uids: number[]) => this.creating(to, () => line.must(c!, () => c!.messageCopy(ranges(uids), to, { uid: true }))).catch(missing);
    // One that has gone would have the server refuse them all.
    let r = await send([uid, ...more.map(o => o.payload.uid as number)]);
    if (!r && more.length) { c = await this.open(from); r = await send([uid]); }
    if (!r) return false;
    store.db.tx(() => { for (const o of [op, ...more]) { const n = r.uidMap?.get(o.payload.uid ?? uid); if (n) { this.settle(o.messageId, folder.id, to, n, r.uidValidity); if (o !== op) store.opDone(o.id); } } });
    if (r.uidMap?.has(uid)) return true;
    if (mapped) return false;
    const n = await this.newest(to, next, ofRow(m)); if (n) this.settle(m.id, folder.id, to, n);
    return true;
  }
  private async draft(op: Op) {
    await this.h.ready();
    const { store } = this.h, p = op.payload, id = op.messageId!, old = p.uid, m = store.message(id), current = m?.isDraft ? m : null;
    const folder = current && this.folder(current.folderId), before = numberIn(current, p.from);
    // Saved again since, so only the latest version needs to go. It replaces the same old copy.
    if (op.attempts === 0 && store.db.get("SELECT 1 FROM ops WHERE message_id=? AND id>? AND kind='draft'", id, op.id)) return;
    if (current && folder) await this.upload(current, folder, ['\\Draft', '\\Seen'], typeof old !== 'number' || op.attempts > 0 || op.created < this.started);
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
    await line.get();
    const d = line.delimiter, old = f.remoteId, path = old.slice(0, old.lastIndexOf(d) + 1) + String(op.payload.name).split(d).join('-').trim();
    if (path !== old) await this.rename(old, path);
  }
  private async moveFolder(op: Op) {
    await this.h.ready();
    const { store, line } = this.h, p = op.payload, f = this.folder(p.folderId), to = p.parentId === null ? null : this.folder(p.parentId);
    if (!f || p.parentId !== null && !to) return; // deleted for good since, and a later change says so
    if (!f.remoteId) { await this.path(f); return; }
    await line.get();
    const d = line.delimiter, old = f.remoteId, under = to ? await this.path(to) + d : line.prefix, bin = to !== null && store.inTrash(to.id), name = String(p.name).split(d).join('-').trim();
    if (under + name === old) return;
    try {
      if (bin && store.flatTrash(this.h.accountId)) throw new MailError('rejected', 'The mail server keeps no folders in there.');
      for (let n = 1; ; n++) {
        const free = n > 1 ? `${name} (${n})` : name;
        try { await this.rename(old, under + free); if (n > 1) { store.db.run('UPDATE folders SET name=? WHERE id=?', free, f.id); store.saveProfile(); store.onChange({ folders: true }); } return; }
        // Something with that name was there already, which this computer didn't know about.
        catch (e) { if (!(e instanceof NameTaken) || !bin || n > 20) throw e; }
      }
    } catch (e) {
      if (!bin || (e as MailError).kind !== 'rejected') throw e;
      // Some servers can't have folders inside Deleted Items. Then at least the mail goes there.
      await store.scatter(f.id);
      store.vault.note('ok', `The mail from the folder ${p.name} is in Deleted Items, but without the folder: the server of ${store.account(this.h.accountId).email} keeps no folders in there.`);
    }
  }
  /** Give a folder another path on the server, with everything below it. Can be repeated after it was cut short. */
  private async rename(old: string, path: string) {
    const { line } = this.h, c = await line.get(), below = old + line.delimiter, now = (p: string) => path + p.slice(old.length);
    const refused = await line.must(c, () => c.mailboxRename(old, path)).then(() => null, (e: MailError) => { if (!['rejected', 'gone'].includes(e.kind)) throw e; return e; });
    for (let n = 0; ; n++) {
      const list = await line.must(c, () => c.list()), real = (p: string) => list.some(l => l.path === p && ![...l.flags].some(f => /^\\(noselect|nonexistent)$/i.test(f)));
      // A name that only holds other folders may not be there itself. And some servers leave behind what is below.
      const left = list.map(l => l.path).filter(p => (p === old || p.startsWith(below)) && real(p)).sort((a, b) => a.length - b.length);
      if (!left.length) { if (!list.some(l => l.path === path || l.path.startsWith(path + line.delimiter))) throw refused ?? new MailError('gone', 'That folder is no longer on the server.'); if (list.some(l => l.path === old)) await c.mailboxDelete(old).catch(() => {}); break; }
      if (left[0] === old || n > 500) throw real(path) ? new NameTaken() : refused ?? new MailError('rejected', 'The mail server did not move the folder.');
      await line.must(c, () => c.mailboxRename(left[0]!, now(left[0]!)));
    }
    for (const p of this.repath(old, path)) { await c.mailboxUnsubscribe(p).catch(() => {}); await c.mailboxSubscribe(now(p)).catch(() => {}); }
  }
  /** Everything here that goes by a folder's old path follows, also the changes still waiting. Returns the old paths. */
  private repath(old: string, path: string): string[] {
    const { store, line, accountId } = this.h, { db } = store, below = old + line.delimiter, now = (p: string) => p === old || p.startsWith(below) ? path + p.slice(old.length) : p, paths: string[] = [];
    db.tx(() => {
      for (const x of store.folders(accountId)) if (x.remoteId && now(x.remoteId) !== x.remoteId) {
        // The list may have been read between the server moving it and this moment, and then it looked like a new folder.
        const to = now(x.remoteId), twin = db.get<{ id: number }>('SELECT id FROM folders WHERE account_id=? AND remote_id=? AND id<>?', accountId, to, x.id);
        if (twin) {
          db.run('UPDATE messages SET folder_id=?, was_there=MAX(was_there, remote_id IS NOT NULL), remote_id=NULL, uid=NULL WHERE folder_id=? AND (remote_id IS NULL OR id IN (SELECT message_id FROM ops WHERE message_id IS NOT NULL))', x.id, twin.id);
          db.run('UPDATE folders SET parent_id=? WHERE parent_id=?', x.id, twin.id); db.run('DELETE FROM folders WHERE id=?', twin.id);
        }
        paths.push(x.remoteId); store.setFolderState(x.id, { remoteId: to });
      }
      const n = [...old].length + 1; // SQLite counts letters
      for (const key of ['fromRemote', 'remoteId']) {
        const at = `json_extract(payload,'$.${key}')`;
        db.run(`UPDATE ops SET payload=json_set(payload,'$.${key}',?||substr(${at},?)) WHERE account_id=? AND (${at}=? OR substr(${at},1,?)=?)`, path, n, accountId, old, n, below);
      }
    });
    for (const m of this.moved.values()) m.path = now(m.path);
    return paths;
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
