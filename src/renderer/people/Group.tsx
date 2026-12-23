import { useEffect, useId, useState, type FormEvent } from 'react';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { Avatar, Button, Field } from '../lib/ui.tsx';
import { AttendeeField, isEmail } from '../calendar/pickers.tsx';
import { lookingUp } from './lookup.tsx';
import type { Attendee } from '../../shared/types.ts';
import { plural } from '../mail/format.ts';
import { asPerson, contacts, editContact, email, form, leaveForm, meet, people, removeContact, type Group } from './store.ts';

/** Who is in a group. */
export function GroupCard({ group: g }: { group: Group }) {
  return <article className="person" aria-label={g.name}>
    <header className="person-head">
      <Avatar name={g.name} address="" icon="people" size={96} />
      <div className="person-name"><h1 className="selectable">{g.name}</h1><p>{plural(g.members.length, 'person', 'people')}</p>
        <div className="person-actions">
          <Button primary icon="mail" onClick={() => email(g)}>Email</Button><Button icon="calendar_add" onClick={() => meet(g)}>Meeting</Button><Button icon="edit" onClick={() => editContact(g)}>Edit</Button>
          <button className="icon-btn" aria-label={`Delete ${g.name}`} title="Delete" onClick={() => void removeContact(g)}><Icon name="delete" /></button>
        </div>
      </div>
    </header>
    <ul className="person-facts members" aria-label={`People in ${g.name}`}>{g.members.map(m => <li key={m.address}><Avatar name={m.name} address={m.address} size={32} />
      <span>{m.name && <b className="selectable">{m.name}</b>}<button className="link selectable" title={`Write to ${m.address}`} onClick={() => email({ ...g, name: m.name, members: undefined }, m.address)}>{m.address}</button></span></li>)}</ul>
    <p className="person-note">Choose this group in To, Cc or Bcc and everyone in it is added. Groups are kept on this computer, not in your mail account.</p>
  </article>;
}

/** Make or change a group, where its card is. */
export function GroupForm({ initial }: { initial: Omit<Group, 'id'> & { id?: number } }) {
  const [name, setName] = useState(initial.name), [members, setMembers] = useState<Attendee[]>(() => initial.members.map(m => ({ ...m, response: 'none' })));
  const [tried, setTried] = useState(false), [saving, setSaving] = useState(false), [failed, setFailed] = useState(''), id = useId();
  useEffect(() => { form.dirty = false; return () => { form.dirty = false; }; }, []);
  const change = (f: () => void) => { form.dirty = true; setFailed(''); f(); };
  const bad = members.find(m => !isEmail(m.address)), who = !members.length ? 'Add at least one person.' : bad ? `“${bad.address}” isn’t an email address. Remove it, or choose the person from the list that shows while you type.` : '';
  async function save(e?: FormEvent) {
    e?.preventDefault(); const at = e?.currentTarget as HTMLFormElement | undefined, names = bad && lookingUp(); if (names) { await names; setTimeout(() => at?.requestSubmit()); return; }
    setTried(true);
    if (!name.trim() || who) { document.querySelector<HTMLElement>(name.trim() ? '.person-form .tokens input' : '.person-form [name=name]')?.focus(); return; }
    setSaving(true);
    try { const saved = asPerson(await call('groups.save', { id: initial.id && -initial.id, name, members })); form.dirty = false; contacts.put(saved, initial.id); people.set({ editing: null, selected: saved.id }); }
    catch (err) { setFailed((err as Error).message); setSaving(false); }
  }
  return <form className="person person-form" aria-label={initial.id ? 'Edit group' : 'New group'} noValidate onSubmit={e => void save(e)} onKeyDown={e => {
    if (e.key === 'Escape') { e.stopPropagation(); void leaveForm(); } else if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); const f = e.currentTarget; (document.activeElement as HTMLElement).blur(); setTimeout(() => f.requestSubmit()); } // leaving the box first takes in what was typed
  }}>
    <header className="person-head"><Avatar name={name} address="" icon="people" size={96} />
      <div className="person-name"><Field label="Name" error={tried && !name.trim() ? 'Give the group a name.' : undefined}><input name="name" className="big" autoFocus value={name} onChange={e => change(() => setName(e.target.value))} aria-invalid={tried && !name.trim() || undefined} /></Field></div></header>
    <div className="group-people"><label htmlFor={id}>People</label><AttendeeField id={id} value={members} onChange={m => change(() => setMembers(m))} describedBy={`${id}who`} />
      {tried && who ? <span id={`${id}who`} className="field-error" role="alert">{who}</span> : <small id={`${id}who`}>Type a name or an email address, then Enter.</small>}</div>
    <footer className="person-foot">{failed && <span className="field-error" role="alert">{failed}</span>}<Button primary type="submit" icon="save" disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button><Button onClick={() => void leaveForm()}>Cancel</Button></footer>
  </form>;
}
