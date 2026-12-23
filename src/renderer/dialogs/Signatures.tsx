import { useEffect, useRef, useState } from 'react';
import type { Account, Signature } from '../../shared/types.ts';
import { clean } from '../compose/sanitize.ts';
import { TextBox } from '../compose/TextBox.tsx';
import { get, saveSettings, useStore } from '../lib/store.ts';
import { Button, Field } from '../lib/ui.tsx';

export function Signatures() {
  const s = useStore(x => x.settings);
  const [open, setOpen] = useState<string | null>(s.signatures[0]?.id ?? null), timer = useRef<ReturnType<typeof setTimeout>>(undefined), waiting = useRef<Signature[] | null>(null);
  const flush = () => { clearTimeout(timer.current); if (waiting.current) { const signatures = waiting.current; waiting.current = null; void saveSettings({ signatures }); } };
  useEffect(() => flush, []);
  const change = (id: string, patch: Partial<Signature>) => { waiting.current = (waiting.current ?? get().settings.signatures).map(x => x.id === id ? { ...x, ...patch } : x); clearTimeout(timer.current); timer.current = setTimeout(flush, 500); };
  const senders = useStore(x => x.accounts).filter(a => a.email), NONE = { new: null, reply: null };
  // The first one is used straight away, by the account whose name is in it.
  const add = () => { flush(); const id = crypto.randomUUID(), { signatures: all, signatureFor } = get().settings, first = senders[0], name = first?.name.replace(/[<&]/g, '') || '<br>'; void saveSettings({ signatures: [...all, { id, name: all.length ? `Signature ${all.length + 1}` : 'Work', html: `<div>${name}</div>` }], ...(all.length || !first ? {} : { signatureFor: { ...signatureFor, [first.id]: { ...NONE, new: id } } }) }); setOpen(id); };
  const remove = (id: string) => { flush(); const { signatures, signatureFor } = get().settings, left = signatures.filter(x => x.id !== id), not = (x: string | null) => x === id ? null : x; void saveSettings({ signatures: left, signatureFor: Object.fromEntries(Object.entries(signatureFor).map(([a, u]) => [a, { new: not(u.new), reply: not(u.reply) }])) }); setOpen(left[0]?.id ?? null); };
  const sig = s.signatures.find(x => x.id === open);
  const use = (a: Account, key: 'new' | 'reply', label?: string) => <select aria-label={label} value={s.signatureFor[a.id]?.[key] ?? ''} onChange={e => { flush(); const { signatureFor } = get().settings; void saveSettings({ signatureFor: { ...signatureFor, [a.id]: { ...NONE, ...signatureFor[a.id], [key]: e.target.value || null } } }); }}><option value="">No signature</option>{s.signatures.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select>;
  return <><h3>Signatures</h3>
    <div className="bar">{s.signatures.length > 0 && <select aria-label="Signature to edit" value={open ?? ''} onChange={e => { flush(); setOpen(e.target.value); }}>{s.signatures.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}<Button icon="add" onClick={add}>New signature</Button>{sig && <Button icon="delete" onClick={() => remove(sig.id)}>Delete</Button>}</div>
    {sig && <div key={sig.id}><Field label="Name"><input defaultValue={sig.name} maxLength={60} onChange={e => change(sig.id, { name: e.target.value.trim() || 'Signature' })} /></Field><TextBox html={sig.html} label="Signature" pictures onChange={el => change(sig.id, { html: clean(el.innerHTML) })} /></div>}
    {s.signatures.length > 0 && senders.length === 1 && <div className="pair"><Field label="New messages use">{use(senders[0]!, 'new')}</Field><Field label="Replies and forwards use">{use(senders[0]!, 'reply')}</Field></div>}
    {s.signatures.length > 0 && senders.length > 1 && <table className="sig-use"><thead><tr><th scope="col">Account</th><th scope="col">New messages</th><th scope="col">Replies and forwards</th></tr></thead>
      <tbody>{senders.map(a => <tr key={a.id}><th scope="row" title={a.email}>{a.email}</th><td>{use(a, 'new', `Signature for new messages from ${a.email}`)}</td><td>{use(a, 'reply', `Signature for replies and forwards from ${a.email}`)}</td></tr>)}</tbody></table>}</>;
}
