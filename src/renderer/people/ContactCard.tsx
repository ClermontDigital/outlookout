import type { ReactNode } from 'react';
import type { Contact } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { toast } from '../lib/store.ts';
import { Avatar, Button } from '../lib/ui.tsx';
import { editContact, email, meet, nameOf, removeContact } from './store.ts';

const copy = (text: string) => call('host.copyText', text).then(() => toast('Copied'), () => toast('That couldn’t be copied', { error: true }));

/** Everything known about one person. */
export function ContactCard({ contact: c, account }: { contact: Contact; account: string }) {
  const line = [c.title, c.name && c.company].filter(Boolean).join(', ');
  return <article className="person" aria-label={nameOf(c)}>
    <header className="person-head">
      <Avatar name={nameOf(c)} address={c.emails[0] ?? ''} size={96} />
      <div className="person-name"><h1 className="selectable">{nameOf(c)}</h1>{line && <p className="selectable">{line}</p>}
        <div className="person-actions">
          <Button primary icon="mail" disabled={!c.emails.length} title={c.emails.length ? undefined : 'Add an email address first'} onClick={() => email(c)}>Email</Button>
          <Button icon="calendar_add" disabled={!c.emails.length} title={c.emails.length ? undefined : 'Add an email address first'} onClick={() => meet(c)}>Meeting</Button>
          <Button icon="edit" onClick={() => editContact(c)}>Edit</Button>
          <button className="icon-btn" aria-label={`Delete ${nameOf(c)}`} title="Delete" onClick={() => void removeContact(c)}><Icon name="delete" /></button>
        </div>
      </div>
    </header>
    <div className="person-facts">
      {c.emails.map((address, i) => <Fact key={address} icon={i ? '' : 'mail'} label={c.emails.length > 1 ? `Email ${i + 1}` : 'Email'} copy={address}><button className="link selectable" title={`Write to ${address}`} onClick={() => email(c, address)}>{address}</button></Fact>)}
      {c.phones.map((p, i) => <Fact key={i} icon={i ? '' : 'phone'} label={p.label || 'Phone'} copy={p.number}><span className="selectable">{p.number}</span></Fact>)}
      {c.company && <Fact icon="building" label="Company"><span className="selectable">{c.company}</span></Fact>}
      {c.address && <Fact icon="location" label="Address" copy={c.address}><span className="selectable pre">{c.address}</span></Fact>}
      {c.notes && <Fact icon="note" label="Notes"><span className="selectable pre">{c.notes}</span></Fact>}
      {account && <Fact icon="book_contacts" label="Kept in"><span>{account}</span></Fact>}
    </div>
  </article>;
}
function Fact({ icon, label, copy: text, children }: { icon: string; label: string; copy?: string; children: ReactNode }) {
  return <div className="fact">{icon ? <Icon name={icon} /> : <span />}<div><small>{label}</small>{children}</div>
    {text && <button className="icon-btn" aria-label={`Copy ${label.toLowerCase()}`} title="Copy" onClick={() => void copy(text)}><Icon name="copy" size={16} /></button>}</div>;
}
