import { isShared } from '../shared/accounts.ts';
import type { Rule, RuleInput } from '../shared/types.ts';
import type { MailStore, MessageRec } from './store/mailstore.ts';
import type { Row } from './store/db.ts';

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
  get needBody() { return this.list().some(r => r.enabled && r.conditions.body); }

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
  private act(r: Rule, m: MessageRec): boolean {
    const a = r.actions;
    if (a.markRead) this.store.setRead([m.id], true, false);
    if (a.flag) this.store.setFlag([m.id], 1);
    if (a.category) this.store.setCategoriesOf([m.id], [...m.categories, a.category]);
    if (a.delete) this.store.remove([m.id]);
    else if (a.moveTo) try { this.store.move([m.id], a.moveTo); } catch { return false; }
    return true;
  }
  /** Returns the ids that are still where they arrived. */
  apply(ids: number[], body = ''): number[] {
    const rules = this.working();
    if (!rules.length) return ids;
    return this.store.aside(() => ids.filter(id => {
      const folder = this.store.message(id)?.folderId;
      for (const r of rules) { const m = this.store.message(id); if (!m) return false; if (this.matches(r, m, body)) { this.act(r, m); if (r.stop || r.actions.delete) break; } }
      return this.store.message(id)?.folderId === folder;
    }));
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
