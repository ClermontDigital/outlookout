import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState, type KeyboardEvent } from 'react';
import type { Address } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { Avatar, openMenu } from '../lib/ui.tsx';
import { plural } from '../mail/format.ts';
import { display, groupNamed, groupsLike, isValid, misleads, parseList, plain, readable, same, token, type Token } from './addresses.ts';

export type FieldName = 'to' | 'cc' | 'bcc';
export const FIELD_LABELS: Record<FieldName, string> = { to: 'To', cc: 'Cc', bcc: 'Bcc' };
export interface FieldHandle { focus: () => void; /** Turn half-typed text into a recipient; resolves once names have been looked up. */ commit: () => Promise<unknown>; pending: () => boolean }
interface Props {
  name: FieldName; tokens: Token[]; onChange: (t: Token[]) => void;
  /** Move a recipient here from any field; before is the key it should land in front of. */
  onMove: (key: number, to: FieldName, before?: number) => void;
  onPick: () => void; onNext: () => void;
}
/** A person, or a group: everyone in it is added. */
type Found = Address & { members?: Address[] };
let dragged: number | null = null;

export const RecipientField = forwardRef<FieldHandle, Props>(function RecipientField({ name, tokens, onChange, onMove, onPick, onNext }, ref) {
  const [text, setText] = useState('');
  const [found, setFound] = useState<Found[]>([]);
  const [active, setActive] = useState(0);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null), box = useRef<HTMLDivElement>(null);
  const chosen = useRef(false), [there] = useState(() => new Set(tokens.map(t => t.key)));
  const latest = useRef(tokens); latest.current = tokens;
  const id = useId(), label = FIELD_LABELS[name];

  const change = (t: Token[]) => { latest.current = t; onChange(t); };
  const add = (list: Address[]) => {
    const fresh = list.filter((a, i) => a.address && !latest.current.some(t => same(t, a)) && list.findIndex(b => same(a, b)) === i).map(token);
    if (fresh.length) change([...latest.current, ...fresh]);
    // A name typed without an address is looked up in the address book, as Outlook does: first as a group, then as a person.
    return Promise.all(fresh.filter(t => !t.address.includes('@')).map(async t => {
      const group = groupNamed(await call('groups.list'), t.address), r = group?.members ?? await call('contacts.suggest', t.address);
      if (group || r.length === 1) change(latest.current.flatMap(x => x.key !== t.key ? x : group ? r.filter(a => !latest.current.some(y => same(y, a))).map(token) : { ...r[0]!, key: t.key }));
    }).map(p => p.catch(() => {})));
  };
  const commit = (value = input.current?.value ?? '') => { setText(''); setFound([]); return value.trim() ? add(parseList(value)) : Promise.resolve([]); };
  const accept = (a: Found) => { add(a.members ?? [a]); setText(''); setFound([]); input.current?.focus(); };
  const remove = (t: Token) => { change(latest.current.filter(x => x.key !== t.key)); input.current?.focus(); };
  const edit = (t: Token) => { commit(); change(latest.current.filter(x => x.key !== t.key)); setText(display(t)); input.current?.focus(); };
  useImperativeHandle(ref, () => ({ focus: () => input.current?.focus(), commit: () => commit(), pending: () => !!input.current?.value.trim() }));

  useEffect(() => {
    const q = text.trim();
    if (!q || q.includes('<')) { setFound([]); return; }
    let live = true;
    const timer = setTimeout(() => void Promise.all([call('contacts.suggest', q), call('groups.list')]).then(([r, all]) => {
      if (!live) return;
      const people = r.filter(a => !latest.current.some(t => same(t, a))), whole = groupNamed(all, q), groups = groupsLike(all, q).slice(0, 4), row = (g: typeof all[number]) => ({ name: g.name, address: '', members: g.members });
      setFound([...(whole ? [row(whole)] : []), ...people.slice(0, 8 - groups.length), ...groups.filter(g => g !== whole).map(row)]); setActive(0); chosen.current = false;
    }).catch(() => {}), 60);
    return () => { live = false; clearTimeout(timer); };
  }, [text]);

  const chips = () => [...box.current!.querySelectorAll<HTMLElement>('.cw-token')];
  const inputKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const el = e.currentTarget, atStart = el.selectionStart === 0 && el.selectionEnd === 0;
    if (e.nativeEvent.isComposing) return;
    if (found.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); chosen.current = true; setActive(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length); }
    else if (found.length && !e.ctrlKey && !e.metaKey && (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) && (chosen.current || !isValid(text.trim()))) { e.preventDefault(); accept(found[active]!); }
    else if (e.key === 'Escape' && found.length) { e.stopPropagation(); setFound([]); }
    else if (e.key === ',' || e.key === ';' || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey)) {
      // "Doe, Jane" may still be on its way to becoming one person, so only split after an address.
      if (e.key === ',' && text.trim() && !text.includes('@') && found.length === 0 && /"/.test(text)) return;
      e.preventDefault(); if (text.trim()) commit(); else if (e.key === 'Enter') onNext();
    } else if (e.key === ' ' && isValid(text.trim())) { e.preventDefault(); commit(); }
    else if ((e.key === 'Backspace' || e.key === 'ArrowLeft') && atStart && tokens.length) { e.preventDefault(); chips().at(-1)?.focus(); }
  };
  const chipKey = (e: KeyboardEvent<HTMLElement>, t: Token, i: number) => {
    const go = (n: number) => { e.preventDefault(); (chips()[n] ?? input.current)?.focus(); };
    if (e.key === 'ArrowLeft') go(Math.max(0, i - 1)); else if (e.key === 'ArrowRight') go(i + 1);
    else if (e.key === 'Home') go(0); else if (e.key === 'End') go(tokens.length);
    else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); remove(t); }
    else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); edit(t); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) input.current?.focus();
  };
  const menu = (t: Token, at: { x: number; y: number }) => openMenu(at, [
    { label: 'Edit', icon: 'edit', run: () => edit(t) }, { label: 'Copy address', icon: 'copy', run: () => void navigator.clipboard.writeText(t.address).catch(() => {}) },
    ...(['to', 'cc', 'bcc'] as const).filter(f => f !== name).map(f => ({ label: `Move to ${FIELD_LABELS[f]}`, run: () => onMove(t.key, f) })),
    'separator', { label: 'Remove', icon: 'dismiss', run: () => remove(t) },
  ]);

  const open = found.length > 0;
  return <div className="cw-row">
    <button type="button" className="cw-label" onClick={onPick} title={`Choose people for ${label} from the address book`}>{label}…</button>
    <div ref={box} className={`cw-tokens${over ? ' over' : ''}`} onPointerDown={e => { if (e.target === e.currentTarget) { e.preventDefault(); input.current?.focus(); } }}
      onDragOver={e => { if (dragged !== null) { e.preventDefault(); e.stopPropagation(); setOver(true); } }} onDragLeave={() => setOver(false)}
      onDrop={e => {
        if (dragged === null) return;
        e.preventDefault(); e.stopPropagation(); setOver(false);
        const chip = (e.target as Element).closest<HTMLElement>('.cw-token');
        onMove(dragged, name, chip ? Number(chip.dataset.key) : undefined); dragged = null;
      }}>
      {tokens.map((t, i) => {
        const ok = isValid(t.address), name = t.name !== t.address && t.name;
        return <span key={t.key} data-key={t.key} className={`cw-token${ok ? '' : ' bad'}${there.has(t.key) ? ' there' : ''}`} tabIndex={-1} role="button" draggable
          aria-label={`${display(t)}${ok ? '' : ', not a complete email address'}. Press Enter to edit, Delete to remove.`}
          title={ok ? display(t) : `“${t.address}” isn’t a complete email address. Double-click to fix it.`}
          onDragStart={e => { dragged = t.key; e.dataTransfer.setData('text/plain', display(t)); e.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => { dragged = null; }}
          onKeyDown={e => chipKey(e, t, i)} onDoubleClick={() => edit(t)} onContextMenu={e => { e.preventDefault(); e.stopPropagation(); menu(t, { x: e.clientX, y: e.clientY }); }}>
          {!ok && <Icon name="error_circle" size={14} />}{name && <span>{name}</span>}{(!name || misleads(t)) && <span className="real">{name ? `<${readable(t.address)}>` : readable(t.address)}</span>}
          <button type="button" tabIndex={-1} aria-hidden="true" onClick={() => remove(t)}><Icon name="dismiss" size={12} /></button>
        </span>;
      })}
      <input ref={input} className="bare" value={text} aria-label={label} role="combobox" aria-expanded={open} aria-controls={`${id}list`} aria-autocomplete="list" aria-activedescendant={open ? `${id}${active}` : undefined} autoComplete="off" spellCheck={false}
        onChange={e => setText(e.target.value)} onKeyDown={inputKey} onBlur={() => void commit()}
        onPaste={e => { const s = e.clipboardData.getData('text/plain'); if (/[,;\n\t<]|@.*\s.*@/.test(s.trim())) { e.preventDefault(); commit(text + s); } }} />
      {/* Only a mouse that really moves chooses: the list may open under one that is resting. */}
      {open && <ul id={`${id}list`} className="cw-suggest" role="listbox" aria-label="Suggestions">
        {found.map((a, i) => <li key={a.address || `group ${a.name}`} id={`${id}${i}`} role="option" aria-selected={i === active} onPointerMove={e => { if (e.movementX || e.movementY) setActive(i); }} onPointerDown={e => { e.preventDefault(); accept(a); }}>
          <Avatar name={a.name} address={a.address} icon={a.members && 'people'} size={28} /><span><b>{readable(a.name) || a.address}</b>{a.name && <small>{a.members ? `${plural(a.members.length, 'person', 'people')}: ${a.members.map(m => readable(m.name) || m.address).join(', ')}` : a.address}</small>}</span></li>)}
      </ul>}
    </div>
  </div>;
});
export const addresses = (t: Token[]): Address[] => t.map(plain);
