import { useEffect, useState, type FormEvent } from 'react';
import { ownAccounts } from '../../shared/accounts.ts';
import type { ContactInput } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useStore } from '../lib/store.ts';
import { Avatar, Button, Field } from '../lib/ui.tsx';
import { isEmail } from '../calendar/pickers.tsx';
import { accountLabel } from '../calendar/store.ts';
import { contacts, form, leaveForm, people } from './store.ts';

const PHONES = ['Mobile', 'Work', 'Home', 'Fax', 'Other'];

/** Add or change someone, where their card is. */
export function ContactForm({ initial }: { initial: ContactInput }) {
  const accounts = ownAccounts(useStore(s => s.accounts));
  const [c, setC] = useState(initial), [tried, setTried] = useState(false), [saving, setSaving] = useState(false), [failed, setFailed] = useState('');
  const put = (patch: Partial<ContactInput>) => { form.dirty = true; setFailed(''); setC(v => ({ ...v, ...patch })); };
  useEffect(() => { form.dirty = false; return () => { form.dirty = false; }; }, []);
  const emails = c.emails.map(e => e.trim()), bad = emails.map(e => e !== '' && !isEmail(e));
  const empty = !c.name.trim() && !c.company.trim() && !emails.some(Boolean);
  async function save(e?: FormEvent) {
    e?.preventDefault();
    setTried(true);
    if (empty || bad.some(Boolean)) { document.querySelector<HTMLElement>(empty ? '.person-form [name=name]' : '.person-form [aria-invalid=true]')?.focus(); return; }
    setSaving(true);
    try {
      const saved = await call('contacts.save', { ...c, name: c.name.trim(), company: c.company.trim(), title: c.title.trim(), emails: emails.filter(Boolean), phones: c.phones.filter(p => p.number.trim()).map(p => ({ ...p, number: p.number.trim() })), address: c.address.trim(), notes: c.notes.trim() });
      form.dirty = false; contacts.put(saved, initial.id); people.set({ editing: null, selected: saved.id });
    } catch (err) { setFailed((err as Error).message); setSaving(false); }
  }
  const at = <T,>(list: T[], i: number, v: T) => list.map((x, n) => n === i ? v : x);
  return <form className="person person-form" aria-label={initial.id ? 'Edit contact' : 'New contact'} noValidate onSubmit={e => void save(e)} onKeyDown={e => {
    if (e.key === 'Escape') { e.stopPropagation(); void leaveForm(); } else if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); void save(); }
  }}>
    <header className="person-head">
      <Avatar name={c.name || c.company || emails[0] || '+'} address={emails[0] ?? ''} size={96} />
      <div className="person-name"><Field label="Name" error={tried && empty ? 'Add a name, a company or an email address.' : undefined}><input name="name" className="big" autoFocus value={c.name} onChange={e => put({ name: e.target.value })} aria-invalid={tried && empty || undefined} /></Field></div>
    </header>
    <div className="person-fields">
      <Field label="Job title"><input value={c.title} onChange={e => put({ title: e.target.value })} /></Field>
      <Field label="Company"><input value={c.company} onChange={e => put({ company: e.target.value })} /></Field>
      <fieldset><legend>Email</legend>
        {c.emails.map((e, i) => <div className="multi" key={i}><input type="email" aria-label={`Email ${i + 1}`} aria-invalid={tried && bad[i] || undefined} value={e} onChange={v => put({ emails: at(c.emails, i, v.target.value) })} />
          <button type="button" className="icon-btn" aria-label={`Remove email ${i + 1}`} disabled={c.emails.length === 1 && !e} onClick={() => put({ emails: c.emails.length > 1 ? c.emails.filter((_, n) => n !== i) : [''] })}><Icon name="dismiss" size={16} /></button>
          {tried && bad[i] && <span className="field-error" role="alert">This isn’t an email address.</span>}</div>)}
        <Button icon="add" onClick={() => put({ emails: [...c.emails, ''] })}>Add email</Button></fieldset>
      <fieldset><legend>Phone</legend>
        {c.phones.map((p, i) => <div className="multi phone" key={i}>
          <select aria-label={`Kind of phone ${i + 1}`} value={p.label} onChange={v => put({ phones: at(c.phones, i, { ...p, label: v.target.value }) })}>{[...new Set([...PHONES, p.label])].filter(Boolean).map(l => <option key={l}>{l}</option>)}</select>
          <input type="tel" aria-label={`Phone ${i + 1}`} value={p.number} onChange={v => put({ phones: at(c.phones, i, { ...p, number: v.target.value }) })} />
          <button type="button" className="icon-btn" aria-label={`Remove phone ${i + 1}`} disabled={c.phones.length === 1 && !p.number} onClick={() => put({ phones: c.phones.length > 1 ? c.phones.filter((_, n) => n !== i) : [{ label: 'Mobile', number: '' }] })}><Icon name="dismiss" size={16} /></button></div>)}
        <Button icon="add" onClick={() => put({ phones: [...c.phones, { label: c.phones.some(p => p.label === 'Work') ? 'Home' : 'Work', number: '' }] })}>Add phone</Button></fieldset>
      <Field label="Address"><textarea rows={3} value={c.address} onChange={e => put({ address: e.target.value })} /></Field>
      <Field label="Notes"><textarea rows={3} value={c.notes} onChange={e => put({ notes: e.target.value })} /></Field>
      {accounts.length > 1 && <Field label="Keep in"><select value={c.accountId} onChange={e => put({ accountId: e.target.value })}>{accounts.map(a => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}</select></Field>}
    </div>
    <footer className="person-foot">{failed && <span className="field-error" role="alert">{failed}</span>}<Button primary type="submit" icon="save" disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button><Button onClick={() => void leaveForm()}>Cancel</Button></footer>
  </form>;
}
