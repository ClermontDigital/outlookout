import type { ReactNode } from 'react';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { toast } from '../lib/store.ts';
import { Avatar, Button } from '../lib/ui.tsx';
import { GAL, usePerson } from './lookup.tsx';
import { editContact, email, keepContact, meet, nameOf, removeContact, type Person } from './store.ts';

const copy = (text: string) => call('host.copyText', text).then(() => toast('Copied'), () => toast('That couldn’t be copied', { error: true }));

/** Everything known about one person: a contact, with what the organisation's directory adds to it, or someone who is only in there. */
export function ContactCard({ contact: c, account }: { contact: Person; account: string }) {
  const there = usePerson(c.entry ? '' : c.emails[0] ?? ''), more = c.entry ?? there, digits = (n: string) => n.replace(/\D/g, '').slice(-8);
  const known = (text: string) => !text || `${c.title}\n${c.company}\n${c.notes}`.includes(text), phones = there?.phones.filter(p => !c.phones.some(x => digits(x.number) === digits(p.number))) ?? [];
  const line = [c.title, c.name && c.company].filter(Boolean).join(', ');
  return <article className="person" aria-label={nameOf(c)}>
    <header className="person-head">
      <Avatar name={nameOf(c)} address={c.emails[0] ?? ''} size={96} />
      <div className="person-name"><h1 className="selectable"><bdi>{nameOf(c)}</bdi></h1>{line && <p className="selectable">{line}</p>}
        <div className="person-actions">
          <Button primary icon="mail" disabled={!c.emails.length} title={c.emails.length ? undefined : 'Add an email address first'} onClick={() => email(c)}>Email</Button>
          <Button icon="calendar_add" disabled={!c.emails.length} title={c.emails.length ? undefined : 'Add an email address first'} onClick={() => meet(c)}>Meeting</Button>
          {c.entry ? <Button icon="person_add" onClick={() => void keepContact(c)}>Add to contacts</Button> : <><Button icon="edit" onClick={() => editContact(c)}>Edit</Button>
            <button className="icon-btn" aria-label={`Delete ${nameOf(c)}`} title="Delete" onClick={() => void removeContact(c)}><Icon name="delete" /></button></>}
        </div>
      </div>
    </header>
    <div className="person-facts">
      {c.emails.map((address, i) => <Fact key={address} icon={i ? '' : 'mail'} label={c.emails.length > 1 ? `Email ${i + 1}` : 'Email'} copy={address}><button className="link selectable" title={`Write to ${address}`} onClick={() => email(c, address)}>{address}</button></Fact>)}
      {c.phones.map((p, i) => <Fact key={i} icon={i ? '' : 'phone'} label={p.label || 'Phone'} copy={p.number}><span className="selectable">{p.number}</span></Fact>)}
      {c.company && <Fact icon="building" label="Company"><span className="selectable">{c.company}</span></Fact>}
      {c.address && <Fact icon="location" label="Address" copy={c.address}><span className="selectable pre">{c.address}</span></Fact>}
      {c.notes && <Fact icon="note" label="Notes"><span className="selectable pre">{c.notes}</span></Fact>}
      {c.entry?.department && <Fact icon="people_team" label="Department"><span className="selectable">{c.entry.department}</span></Fact>}
      {c.entry?.office && <Fact icon="location" label="Office"><span className="selectable">{c.entry.office}</span></Fact>}
      {account && <Fact icon="book_contacts" label={c.entry ? 'Found in' : 'Kept in'}><span>{account}</span></Fact>}
    </div>
    {there && more && (phones.length > 0 || !known(more.title) || !known(more.department) || !known(more.office)) && <section className="person-facts person-there" aria-label={GAL}><h2>{GAL}</h2>
      {!known(more.title) && <Fact icon="contact_card" label="Job title"><span className="selectable">{more.title}</span></Fact>}
      {!known(more.department) && <Fact icon="people_team" label="Department"><span className="selectable">{more.department}</span></Fact>}
      {!known(more.office) && <Fact icon="location" label="Office"><span className="selectable">{more.office}</span></Fact>}
      {phones.map((p, i) => <Fact key={i} icon={i ? '' : 'phone'} label={p.label || 'Phone'} copy={p.number}><span className="selectable">{p.number}</span></Fact>)}</section>}
  </article>;
}
function Fact({ icon, label, copy: text, children }: { icon: string; label: string; copy?: string; children: ReactNode }) {
  return <div className="fact">{icon ? <Icon name={icon} /> : <span />}<div><small>{label}</small>{children}</div>
    {text && <button className="icon-btn" aria-label={`Copy ${label.toLowerCase()}`} title="Copy" onClick={() => void copy(text)}><Icon name="copy" size={16} /></button>}</div>;
}
