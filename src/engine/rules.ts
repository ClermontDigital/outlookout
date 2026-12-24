import { isShared } from '../shared/accounts.ts';
import type { Rule, RuleInput } from '../shared/types.ts';
import type { MailStore, MessageRec } from './store/mailstore.ts';
import { isDamage, isStorage, type Row } from './store/db.ts';

const toRule = (r: Row): Rule => ({ id: r.id, name: r.name, enabled: !!r.enabled, position: r.position, stop: !!r.stop, conditions: JSON.parse(r.conditions), actions: JSON.parse(r.actions) });

export class Rules {
  private store: MailStore;
  constructor(store: MailStore) { this.store = store; }
  list(): Rule[] { return this.store.db.all('SELECT * FROM rules ORDER BY position, id').map(toRule); }
  save(r: RuleInput & { position?: number }): Rule {
    const c = Object.values(r.conditions).some(v => v !== undefined && v !== '');
    if (!c) throw new Error('Choose at least one condition, or this rule would apply to every message.');
    // One that is broken already can still be put in another order.
    const was = this.list().find(x => x.id === r.id);
    if (r.enabled && this.lost(r) && !(was?.enabled && was.actions.moveTo === r.actions.moveTo)) throw new Error(`The folder for “${r.name.trim() || 'this rule'}” has been deleted. Choose another one.`);
    const position = r.position ?? (r.id ? this.store.db.get<Row>('SELECT position FROM rules WHERE id=?', r.id)?.position : undefined) ?? (this.store.db.get<Row>('SELECT COALESCE(MAX(position),0)+1 n FROM rules')!.n as number);
    const v = [r.name.trim() || 'Rule', Number(r.enabled), position, Number(r.stop), JSON.stringify(r.conditions), JSON.stringify(r.actions)];
    const id = r.id ?? Number(this.store.db.run('INSERT INTO rules(name,enabled,position,stop,conditions,actions) VALUES(?,?,?,?,?,?)', ...v).lastInsertRowid);
    if (r.id) this.store.db.run('UPDATE rules SET name=?, enabled=?, position=?, stop=?, conditions=?, actions=? WHERE id=?', ...v, r.id);
    this.store.saveProfile();
    return this.list().find(x => x.id === id)!;
  }
  delete(id: number) { this.store.db.run('DELETE FROM rules WHERE id=?', id); this.store.saveProfile(); }
  /** Whether new mail in this account has to wait for its contents: a rule looks at them, or takes them to another account. */
  needBody(accountId: string) { return this.list().some(r => r.enabled && (r.conditions.body || this.away(r, accountId))); }
  private away(r: Rule, accountId: string) { if (!r.actions.moveTo || r.actions.delete) return false; try { return this.store.folder(r.actions.moveTo).accountId !== accountId; } catch { return false; } }

  /** The folder it files mail in is gone, or in Deleted Items. Then the rule does nothing at all: half of it could mark mail as read that nobody will see. */
  private lost(r: Pick<Rule, 'actions'>): boolean {
    const to = r.actions.moveTo; if (!to || r.actions.delete) return false;
    try { return this.store.folder(to).role !== 'trash' && this.store.inTrash(to); } catch { return true; }
  }
  private told = new Set<number>();
  /** The rules that can do their work. The others are mentioned in Mailbox Health. */
  private working(): Rule[] {
    return this.list().filter(r => {
      if (!r.enabled) return false;
      if (!this.lost(r)) return true;
      if (!this.told.has(r.id)) this.store.vault.note('problem', `The rule “${r.name}” doesn’t sort mail any more, because its folder has been deleted. Choose another folder for it in Rules.`);
      this.told.add(r.id); return false;
    });
  }

  private matches(r: Rule, m: MessageRec, body: string): boolean {
    const any = (want: string | undefined, have: string) => !want || want.split(/[;\n]/).map(w => w.trim().toLowerCase()).filter(Boolean).some(w => have.toLowerCase().includes(w));
    const c = r.conditions, to = this.store.recipients(m.id);
    return any(c.from, `${m.fromName} ${m.fromAddr}`) && any(c.to, [...to.to, ...to.cc].map(a => `${a.name} ${a.address}`).join(' ')) && any(c.subject, m.subject) && any(c.body, body || m.preview) && (c.hasAttachment === undefined || c.hasAttachment === m.hasAttachments);
  }
  private refused = new Set<string>();
  /** All of it or none: half could mark mail as read that then stays where nobody expects it. */
  private act(r: Rule, m: MessageRec, also?: () => void): boolean {
    const a = r.actions;
    try {
      if (!m.content && this.away(r, m.accountId)) throw new Error('It hasn’t been downloaded, and without that it can’t go to another account.');
      this.store.db.tx(() => {
        also?.();
        if (a.markRead) this.store.setRead([m.id], true, false);
        if (a.flag) this.store.setFlag([m.id], 1);
        if (a.category) this.store.setCategoriesOf([m.id], [...m.categories, a.category]);
        if (a.delete) this.store.remove([m.id]);
        else if (a.moveTo) this.store.move([m.id], a.moveTo);
      });
      return true;
    } catch (e) {
      if (isDamage(e) || isStorage(e)) throw e;
      this.store.relabel([m.id]);
      const said = `The rule “${r.name}” could not do its work with “${m.subject || 'a message without a subject'}”, so that is still where it was. ${(e as Error).message}`;
      if (!this.refused.has(said)) { this.refused.add(said); this.store.vault.note('problem', said); }
      return false;
    }
  }
  /** Returns the ids that are still where they arrived. also: what has to be written down together with it. */
  apply(ids: number[], body = '', also?: () => void): number[] {
    const rules = this.working();
    if (!rules.length) return ids;
    return this.store.aside(() => ids.filter(first => {
      const folder = this.store.message(first)?.folderId; let id = first;
      for (const r of rules) {
        const m = this.store.message(id); if (!m) return false;
        if (!this.matches(r, m, body)) continue;
        const away = this.away(r, m.accountId), done = this.act(r, m, also);
        if (r.stop || r.actions.delete) break;
        // In another account it is another message, and the rules after this one are about that. The old one is in Deleted Items.
        if (away && done) id = this.store.db.get<{ id: number }>('SELECT MAX(id) id FROM messages WHERE folder_id=? AND content_hash=?', r.actions.moveTo!, m.content!.hash)?.id ?? id;
      }
      return this.store.message(first)?.folderId === folder;
    }));
  }
  /** Those a rule would take to another account, and that have to be downloaded for that. */
  missing(id: number, folderId: number): number[] {
    const r = this.list().find(x => x.id === id); if (!r || !this.away(r, this.store.folder(folderId).accountId)) return [];
    return this.store.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=? AND content_hash IS NULL', folderId).map(m => m.id).filter(mid => this.matches(r, this.store.message(mid)!, ''));
  }
  run(id: number, folderId: number): number {
    const r = this.list().find(x => x.id === id); if (!r) return 0;
    if (this.lost(r)) throw new Error(`The folder for “${r.name}” has been deleted. Choose another one first.`);
    if (isShared(this.store.account(this.store.folder(folderId).accountId))) throw new Error('Your rules only sort your own mail. Other people work in this mailbox too.');
    return this.store.aside(() => {
      let n = 0;
      for (const { id: mid } of this.store.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=?', folderId)) { const m = this.store.message(mid); if (m && this.matches(r, m, '') && this.act(r, m)) n++; }
      return n;
    });
  }
}
