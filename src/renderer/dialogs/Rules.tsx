import { useEffect, useState } from 'react';
import { ownAccounts } from '../../shared/accounts.ts';
import type { MessageRow, Rule, RuleInput } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { get, useStore } from '../lib/store.ts';
import { Button, Check, Field } from '../lib/ui.tsx';
import { accountLabel } from './Accounts.tsx';
import { Dialog } from './Frame.tsx';
import { plural } from '../mail/format.ts';
import { ask } from './ask.tsx';
import { flatten } from './Folders.tsx';
import { isDeleted } from '../mail/folders.ts';

type Edit = RuleInput & { position?: number };
const blank = (): Edit => ({ name: '', enabled: true, stop: true, conditions: {}, actions: {} });

/** The folder it files mail in has been deleted, and then a rule stands still. */
const lost = (r: Edit) => !!r.actions.moveTo && !r.actions.delete && isDeleted(r.actions.moveTo);

/** A rule in one sentence, for the list. */
function describe(r: Edit): string {
  const c = r.conditions, a = r.actions, folder = a.moveTo ? get().folders.find(f => f.id === a.moveTo)?.name ?? 'a folder that no longer exists' : '';
  const when = [c.from && `it’s from ${c.from}`, c.to && `it’s to ${c.to}`, c.subject && `the subject has “${c.subject}”`, c.body && `the text has “${c.body}”`, c.hasAttachment && 'it has an attachment'].filter(Boolean);
  const what = [a.delete && 'delete it', folder && `move it to ${folder}`, a.markRead && 'mark it as read', a.flag && 'flag it', a.category && `give it ${a.category}`].filter(Boolean);
  const list = (x: unknown[]) => x.length > 1 ? `${x.slice(0, -1).join(', ')} and ${x.at(-1)}` : String(x[0] ?? '');
  return `When ${list(when) || 'any message arrives'}, ${list(what) || 'do nothing'}.`;
}

export function Rules({ fromMessage, onClose }: { fromMessage?: number | MessageRow; onClose: () => void }) {
  const [rules, setRules] = useState<Rule[] | null>(null), [editing, setEditing] = useState<Edit | null>(null), [note, setNote] = useState(''), [error, setError] = useState('');
  const [runIn, setRunIn] = useState<number>(() => { const own = new Set(ownAccounts(get().accounts).map(a => a.id)), mine = get().folders.filter(f => own.has(f.accountId)); return (mine.find(f => f.id === get().query.folder) ?? mine.find(f => f.role === 'inbox'))?.id ?? 0; }), [busy, setBusy] = useState(0);
  const folders = useStore(s => s.folders), accounts = useStore(s => s.accounts);
  const load = () => call('rules.list').then(setRules, e => { setRules([]); setError((e as Error).message); });
  useEffect(() => {
    void load();
    if (fromMessage === undefined) return;
    void (typeof fromMessage === 'number' ? call('messages.get', fromMessage) : Promise.resolve(fromMessage)).then(m => { if (m) setEditing({ ...blank(), name: `Mail from ${m.fromName || m.fromAddr}`, conditions: { from: m.fromAddr } }); }).catch(() => {});
  }, []);
  const save = async (r: Edit) => { await call('rules.save', r); await load(); };
  const tryTo = async (fn: () => Promise<unknown>) => { setError(''); setNote(''); try { await fn(); } catch (e) { setError((e as Error).message); } };
  const swap = (i: number, d: number) => tryTo(async () => {
    const next = [...rules!], [r] = next.splice(i, 1); next.splice(i + d, 0, r!); setRules(next);
    for (const [n, x] of next.entries()) if (x.position !== n + 1) { const moved: Edit = { ...x, position: n + 1 }; await call('rules.save', moved); }
    await load();
  });
  const run = (r: Rule) => tryTo(async () => { setBusy(r.id); try { const n = await call('rules.run', r.id, runIn), where = folders.find(f => f.id === runIn)?.name; setNote(n ? `“${r.name}” changed ${plural(n, 'message')} in ${where}.` : `No messages in ${where} match “${r.name}”.`); } finally { setBusy(0); } });
  const remove = async (r: Rule) => { if (await ask({ title: `Delete “${r.name}”?`, text: 'New mail won’t be sorted by this rule any more. Mail it has already sorted stays where it is.', buttons: [{ id: 'no', label: 'Cancel' }, { id: 'yes', label: 'Delete', danger: true }] }) === 'yes') await tryTo(async () => { await call('rules.delete', r.id); await load(); }); };

  if (editing) return <RuleEditor rule={editing} onCancel={() => setEditing(null)} onSave={async r => { await save(r); setEditing(null); }} onClose={onClose} />;
  return <Dialog title="Rules" width={680} onClose={onClose} footer={<Button primary onClick={onClose}>Done</Button>}>
    <p className="lead">Rules sort new mail as it arrives, from the top of the list down.</p>
    <div className="bar"><Button icon="add" onClick={() => setEditing(blank())}>New rule</Button>
      {!!rules?.length && <label className="inline">Run now in <select value={runIn} onChange={e => setRunIn(Number(e.target.value))}>{ownAccounts(accounts).map(a => <optgroup key={a.id} label={accountLabel(a)}>{flatten(folders, a.id).map(n => <option key={n.folder.id} value={n.folder.id}>{n.path}</option>)}</optgroup>)}</select></label>}</div>
    {rules && !rules.length && <div className="empty"><Icon name="arrow_repeat_all" size={36} /><b>No rules yet</b><p>For example: move newsletters to a folder, or flag everything from your manager.</p></div>}
    <ul className="rule-list">{rules?.map((r, i) => <li key={r.id} className={r.enabled ? '' : 'off'}>
      <input type="checkbox" checked={r.enabled} aria-label={`Turn on ${r.name}`} onChange={e => void tryTo(() => save({ ...r, enabled: e.target.checked }))} />
      <button type="button" className="rule-text" onClick={() => setEditing(r)}><b>{r.name}</b><small>{describe(r)}</small>{lost(r) && <small className="rule-lost"><Icon name="warning" size={14} />Its folder has been deleted, so this rule does nothing.</small>}</button>
      <span className="acts">
        <button className="icon-btn" type="button" aria-label={`Move ${r.name} up`} title="Move up" disabled={!i} onClick={() => void swap(i, -1)}><Icon name="chevron_up" size={16} /></button>
        <button className="icon-btn" type="button" aria-label={`Move ${r.name} down`} title="Move down" disabled={i === rules.length - 1} onClick={() => void swap(i, 1)}><Icon name="chevron_down" size={16} /></button>
        <Button onClick={() => void run(r)} disabled={!!busy}>{busy === r.id ? 'Running…' : 'Run now'}</Button>
        <button className="icon-btn" type="button" aria-label={`Delete ${r.name}`} title="Delete" onClick={() => void remove(r)}><Icon name="delete" size={18} /></button>
      </span></li>)}</ul>
    {note && <p className="note" role="status">{note}</p>}{error && <p className="field-error" role="alert">{error}</p>}
  </Dialog>;
}

function RuleEditor({ rule, onSave, onCancel, onClose }: { rule: Edit; onSave: (r: Edit) => Promise<void>; onCancel: () => void; onClose: () => void }) {
  const was = lost(rule), [r, setR] = useState<Edit>(was ? { ...rule, actions: { ...rule.actions, moveTo: undefined } } : rule), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const folders = useStore(s => s.folders), accounts = useStore(s => s.accounts), categories = useStore(s => s.categories);
  const when = (patch: Edit['conditions']) => { setError(''); setR(x => ({ ...x, conditions: { ...x.conditions, ...patch } })); };
  const then = (patch: Edit['actions']) => { setError(''); setR(x => ({ ...x, actions: { ...x.actions, ...patch } })); };
  const save = async () => {
    const tidy = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]).filter(([, v]) => v)) as T;
    const out = { ...r, conditions: tidy(r.conditions), actions: tidy(r.actions) };
    if (!Object.keys(out.conditions).length) { setError('Say which messages this rule is for.'); return; }
    if (!Object.keys(out.actions).length) { setError('Choose what should happen to those messages.'); return; }
    out.name = out.name.trim() || out.conditions.from || out.conditions.subject || 'New rule';
    setBusy(true);
    try { await onSave(out); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const words = (key: 'from' | 'to' | 'subject' | 'body', label: string, hint: string) => <><label htmlFor={`rule-${key}`}>{label}</label><input id={`rule-${key}`} value={r.conditions[key] ?? ''} placeholder={hint} onChange={e => when({ [key]: e.target.value })} /></>;
  return <Dialog title={rule.id ? 'Edit rule' : 'New rule'} width={580} onClose={onClose} footer={<>{error && <span className="field-error foot-note" role="alert">{error}</span>}<Button onClick={onCancel}>Back</Button><Button primary disabled={busy} onClick={() => void save()}>Save rule</Button></>}>
    <Field label="Name"><input value={r.name} autoFocus onChange={e => setR({ ...r, name: e.target.value })} placeholder="Newsletters" /></Field>
    <fieldset className="group"><legend>When a message arrives and</legend>
      <div className="form-grid">{words('from', 'it’s from', 'name or address')}{words('to', 'it’s sent to', 'name or address')}{words('subject', 'the subject has', 'words')}{words('body', 'the text has', 'words')}</div>
      <Check label="it has an attachment" checked={!!r.conditions.hasAttachment} onChange={v => when({ hasAttachment: v || undefined })} />
      <p className="muted">Everything you fill in must match. Separate alternatives with a semicolon, such as “invoice; receipt”.</p>
    </fieldset>
    <fieldset className="group"><legend>Then</legend>
      <div className="form-grid">
        <label htmlFor="rule-move">move it to</label><select id="rule-move" value={r.actions.moveTo ?? ''} disabled={r.actions.delete} onChange={e => then({ moveTo: Number(e.target.value) || undefined })}><option value="">(leave it where it is)</option>{accounts.map(a => <optgroup key={a.id} label={accountLabel(a)}>{flatten(folders, a.id).filter(n => n.folder.role !== 'outbox' && !isDeleted(n.folder.id)).map(n => <option key={n.folder.id} value={n.folder.id}>{n.path}</option>)}</optgroup>)}</select>
        <label htmlFor="rule-cat">give it the category</label><select id="rule-cat" value={r.actions.category ?? ''} onChange={e => then({ category: e.target.value || undefined })}><option value="">(none)</option>{categories.map(c => <option key={c.name}>{c.name}</option>)}</select>
      </div>
      {was && !r.actions.moveTo && !r.actions.delete && <p className="field-error">The folder this rule moved mail to has been deleted. Choose another one.</p>}
      <Check label="mark it as read" checked={!!r.actions.markRead} onChange={v => then({ markRead: v || undefined })} />
      <Check label="flag it for follow-up" checked={!!r.actions.flag} onChange={v => then({ flag: v || undefined })} />
      <Check label="delete it" checked={!!r.actions.delete} onChange={v => then({ delete: v || undefined, ...(v ? { moveTo: undefined } : {}) })} />
    </fieldset>
    <Check label="Stop here: don’t apply later rules to the same message" checked={r.stop} onChange={stop => setR({ ...r, stop })} />
  </Dialog>;
}
