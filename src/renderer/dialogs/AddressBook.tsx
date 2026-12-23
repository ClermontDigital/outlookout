import { useEffect, useRef, useState } from 'react';
import type { Address, Contact, ContactGroup } from '../../shared/types.ts';
import { display, parseList, readable, same } from '../compose/addresses.ts';
import { FIELD_LABELS, type FieldName } from '../compose/RecipientField.tsx';
import { call, mod } from '../lib/api.ts';
import { plural } from '../mail/format.ts';
import { Avatar, Button } from '../lib/ui.tsx';
import { Dialog } from './Frame.tsx';

type Lists = Record<FieldName, Address[]>;
type Row = Address & { company: string; /** Everyone in it, for a group. */ members?: Address[] };
const FIELDS: FieldName[] = ['to', 'cc', 'bcc'];
const LIMIT = 300;

/** Outlook's "Select Names": pick people on top, see where they go below. */
export function AddressBook({ field = 'to', to = [], cc = [], bcc = [], onDone, onClose }: Partial<Lists> & { field?: FieldName; onDone: (r: Lists) => void; onClose: () => void }) {
  const [q, setQ] = useState(''), [rows, setRows] = useState<Row[] | null>(null), [total, setTotal] = useState(0), [error, setError] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set()), [cursor, setCursor] = useState(0);
  const [lists, setLists] = useState<Record<FieldName, string>>({ to: to.map(display).join('; '), cc: cc.map(display).join('; '), bcc: bcc.map(display).join('; ') });
  const list = useRef<HTMLUListElement>(null), anchor = useRef(0);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => void Promise.all([call('contacts.list', q.trim() || undefined), call('groups.list')]).then(([cs, gs]: [Contact[], ContactGroup[]]) => {
      if (!live) return;
      const words = q.toLowerCase().split(/\s+/).filter(Boolean), groups = gs.filter(g => words.every(w => g.name.toLowerCase().includes(w))).sort((a, b) => a.name.localeCompare(b.name));
      const all: Row[] = [...groups.map(g => ({ name: g.name, address: `group ${g.id}`, company: '', members: g.members })), ...cs.flatMap(c => c.emails.filter(Boolean).map(address => ({ name: readable(c.name), address, company: c.company })))];
      setTotal(all.length); setRows(all.slice(0, LIMIT)); setCursor(0); anchor.current = 0;
    }, e => { if (live) { setRows([]); setError((e as Error).message); } }), q ? 80 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [q]);
  const add = (f: FieldName, some?: Row[]) => {
    const chosen = (some ?? rows!.filter(r => picked.has(r.address))).flatMap((r): Address[] => r.members ?? [r]);
    const now = parseList(lists[f]).filter(a => a.address), fresh = chosen.filter((c, i) => !now.some(a => same(a, c)) && chosen.findIndex(a => same(a, c)) === i);
    setLists(l => ({ ...l, [f]: [...now, ...fresh].map(display).join('; ') })); setPicked(new Set());
  };
  const pick = (i: number, how: 'one' | 'toggle' | 'range') => {
    const r = rows?.[i]; if (!r) return;
    setCursor(i);
    if (how === 'range') { const [a, b] = [Math.min(i, anchor.current), Math.max(i, anchor.current)]; setPicked(new Set(rows!.slice(a, b + 1).map(x => x.address))); }
    else { anchor.current = i; setPicked(p => { if (how === 'one') return new Set([r.address]); const n = new Set(p); if (!n.delete(r.address)) n.add(r.address); return n; }); }
    list.current?.children[i]?.scrollIntoView({ block: 'nearest' });
  };
  const keys = (e: React.KeyboardEvent) => {
    const d = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (d && rows?.length) { e.preventDefault(); pick(Math.max(0, Math.min(rows.length - 1, picked.size || d < 0 ? cursor + d : cursor)), e.shiftKey ? 'range' : 'one'); }
    else if (e.key === 'Enter' && picked.size) { e.preventDefault(); add(field); }
  };
  const done = () => { onDone(Object.fromEntries(FIELDS.map(f => [f, parseList(lists[f]).filter(a => a.address)])) as Lists); onClose(); };
  return <Dialog title="Select names" width={620} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button primary onClick={done}>OK</Button></>}>
    <div onKeyDown={keys}>
      <input type="search" className="wide" autoFocus placeholder="Search your address book" aria-label="Search your address book" role="combobox" aria-expanded="true" aria-controls="names" aria-activedescendant={picked.size ? `name-${cursor}` : undefined} value={q} onChange={e => { setQ(e.target.value); setPicked(new Set()); }} />
      <ul ref={list} id="names" className="pick-list names" role="listbox" aria-multiselectable="true" aria-label="People">
        {rows?.map((r, i) => <li key={r.address + i} id={`name-${i}`} role="option" aria-selected={picked.has(r.address)} onClick={e => pick(i, e.shiftKey ? 'range' : mod(e) ? 'toggle' : 'one')} onDoubleClick={() => add(field, [r])}>
          <Avatar name={r.name} address={r.members ? '' : r.address} icon={r.members && 'people'} size={26} /><span>{r.name || r.address}</span><small>{r.members ? `Group, ${plural(r.members.length, 'person', 'people')}` : r.address}</small><small>{r.company}</small></li>)}
        {rows && !rows.length && <li className="pick-none">{error || (q ? `Nobody matches “${q}”.` : 'Your address book is empty. You can still type addresses below.')}</li>}
      </ul>
      {total > LIMIT && <p className="muted">Showing the first {LIMIT} of {total.toLocaleString()}. Search to find someone else.</p>}
    </div>
    <div className="to-grid">{FIELDS.map(f => [<Button key={f} disabled={!picked.size} onClick={() => add(f)}>{FIELD_LABELS[f]} →</Button>, <input key={f + 'i'} aria-label={FIELD_LABELS[f]} value={lists[f]} spellCheck={false} onChange={e => setLists({ ...lists, [f]: e.target.value })} />])}</div>
  </Dialog>;
}
