import { forwardRef, Fragment, useId, useImperativeHandle, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { Address } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { Avatar, openMenu } from '../lib/ui.tsx';
import { plural } from '../mail/format.ts';
import { checkName, choices, doubt, GAL, track, useSuggestions, Who, type Found } from '../people/lookup.tsx';
import { display, groupNamed, groupsLike, inQuotes, isValid, misleads, parseList, plain, readable, same, token, written, type Token } from './addresses.ts';

export type FieldName = 'to' | 'cc' | 'bcc';
export const FIELD_LABELS: Record<FieldName, string> = { to: 'To', cc: 'Cc', bcc: 'Bcc' };
export interface FieldHandle { focus: () => void; /** Turn half-typed text into a recipient; resolves once names have been looked up among the contacts, or with all: in the directory too, and those that weren't found before as well. */ commit: (all?: boolean) => Promise<unknown>; pending: () => boolean }
interface Props {
  name: FieldName; tokens: Token[]; onChange: (t: Token[]) => void;
  /** Everybody in all the fields, as of this moment and not of the last time this was drawn. */
  now: RefObject<Record<FieldName, Token[]>>;
  /** Something became known about a name, in whichever field it is by then: other people in its place, or more about it. typed: only while it is still what was typed. */
  onLearn: (key: number, typed: string | null, what: Address[] | Partial<Token>, guess?: Token['guess']) => void;
  /** Move a recipient here from any field; before is the key it should land in front of. */
  onMove: (key: number, to: FieldName, before?: number) => void;
  onPick: () => void; onNext: () => void;
}
let dragged: number | null = null;

export const RecipientField = forwardRef<FieldHandle, Props>(function RecipientField({ name, tokens, now, onChange, onLearn, onMove, onPick, onNext }, ref) {
  const [text, setText] = useState('');
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null), box = useRef<HTMLDivElement>(null);
  const [there] = useState(() => new Set(tokens.map(t => t.key)));
  const id = useId(), label = FIELD_LABELS[name];

  const here = () => now.current[name];
  const list = useSuggestions(text, tokens, own => Math.max(4, 10 - own), async q => {
    const [r, all] = await Promise.all([call('contacts.suggest', q), call('groups.list')]);
    const people = r.filter(a => !here().some(t => same(t, a))), whole = groupNamed(all, q), groups = groupsLike(all, q).slice(0, 4), row = (g: typeof all[number]) => ({ name: g.name, address: '', members: g.members });
    return [...(whole ? [row(whole)] : []), ...people.slice(0, 8 - groups.length), ...groups.filter(g => g !== whole).map(row)];
  }, 60), { found, at } = list;

  const add = (list: Address[]) => {
    const fresh = list.filter((a, i) => a.address && !here().some(t => same(t, a)) && list.findIndex(b => same(a, b)) === i).map(token);
    if (fresh.length) onChange([...here(), ...fresh]);
    return Promise.all(fresh.filter(t => !t.address.includes('@')).map(check));
  };
  /** A name typed without an address is looked up, as Outlook does: first as a group, then as a person. Resolves once the contacts have been looked through; the directory may take longer. */
  const check = (t: Token) => new Promise<void>(go => void track((async () => {
    const learn = (what: Address[] | Partial<Token>, guess?: Token['guess']) => onLearn(t.key, t.address, what, guess);
    learn({ looking: true });
    try {
      const group = groupNamed(await call('groups.list').catch(() => []), t.address); if (group) { learn(group.members); return; }
      const { who, sure } = await checkName(t.address, near => { if (near.length > 1) learn({ choices: near }); go(); });
      if (sure) learn(who.slice(0, 1), sure === 'part' ? { typed: t.address, at: Date.now() } : undefined); else learn({ looking: false, choices: who.length ? who : undefined });
    } catch { learn({ looking: false }); } finally { go(); }
  })()));
  const commit = (value = input.current?.value ?? '') => { setText(''); return value.trim() ? add(parseList(value)) : Promise.resolve([]); };
  const commitAll = async () => { await commit(); await Promise.all(here().filter(t => !t.address.includes('@') && !t.choices && !t.looking).map(check)); };
  const accept = (a: Found) => { add(a.members ?? [a]); setText(''); input.current?.focus(); };
  // What is chosen counts, also when a look-up has put somebody else there while the menu was open.
  const choose = (t: Token, el: Element) => openMenu(el, choices(t.choices!, a => { onLearn(t.key, null, [a]); input.current?.focus(); }, onPick));
  const remove = (t: Token) => { onChange(here().filter(x => x.key !== t.key)); input.current?.focus(); };
  const edit = (t: Token) => { commit(); onChange(here().filter(x => x.key !== t.key)); setText(written(t)); input.current?.focus(); };
  useImperativeHandle(ref, () => ({ focus: () => input.current?.focus(), commit: all => all ? commitAll() : commit(), pending: () => !!input.current?.value.trim() }));

  const chips = () => [...box.current!.querySelectorAll<HTMLElement>('.cw-token')];
  const inputKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const el = e.currentTarget, atStart = el.selectionStart === 0 && el.selectionEnd === 0;
    if (e.nativeEvent.isComposing) return;
    if (found.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); list.go(e.key === 'ArrowDown' ? (at + 1) % found.length : (at < 1 ? found.length : at) - 1); }
    else if (at >= 0 && list.sure && !e.ctrlKey && !e.metaKey && (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) && (list.chosen.current || !isValid(text.trim()))) { e.preventDefault(); accept(found[at]!); }
    else if (e.key === 'Escape' && found.length) { e.stopPropagation(); list.close(); }
    else if (e.key === ',' || e.key === ';' || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey)) {
      if (e.key !== 'Enter' && inQuotes(text.slice(0, el.selectionStart ?? undefined))) return; // "Doe, Jane" is one person
      e.preventDefault(); if (text.trim()) commit(); else if (e.key === 'Enter') onNext();
    } else if (e.key === ' ' && isValid(text.trim())) { e.preventDefault(); commit(); }
    else if ((e.key === 'Backspace' || e.key === 'ArrowLeft') && atStart && tokens.length) { e.preventDefault(); chips().at(-1)?.focus(); }
  };
  const chipKey = (e: KeyboardEvent<HTMLElement>, t: Token, i: number) => {
    const go = (n: number) => { e.preventDefault(); (chips()[n] ?? input.current)?.focus(); };
    if (e.key === 'ArrowLeft') go(Math.max(0, i - 1)); else if (e.key === 'ArrowRight') go(i + 1);
    else if (e.key === 'Home') go(0); else if (e.key === 'End') go(tokens.length);
    else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); remove(t); }
    else if (e.key === 'Enter' && t.choices) { e.preventDefault(); choose(t, e.currentTarget); }
    else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); edit(t); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) input.current?.focus();
  };
  const menu = (t: Token, at: { x: number; y: number }) => openMenu(at, [
    { label: 'Edit', icon: 'edit', run: () => edit(t) }, { label: 'Copy address', icon: 'copy', run: () => void call('host.copyText', t.address).catch(() => {}) },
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
        const ok = isValid(t.address), name = t.name !== t.address && t.name, many = ok ? 0 : t.choices?.length, looking = !ok && !many && t.looking;
        return <span key={t.key} data-key={t.key} className={`cw-token${ok || looking ? '' : many ? ' many' : ' bad'}${there.has(t.key) ? ' there' : ''}`} tabIndex={-1} role="button" draggable aria-haspopup={many ? 'menu' : undefined}
          aria-label={`${display(t)}${ok ? '' : many ? many > 1 ? `, ${many} people match` : ', it isn’t certain who this is' : looking ? ', being looked up' : ', not a complete email address'}. Press Enter to ${many ? 'choose who you mean' : 'edit'}, Delete to remove.`}
          title={ok ? display(t) : many ? doubt(t.address, many) : looking ? `Looking for “${t.address}”…` : `“${t.address}” isn’t a complete email address. Double-click to fix it.`}
          onClick={many ? e => choose(t, e.currentTarget) : undefined}
          onDragStart={e => { dragged = t.key; e.dataTransfer.setData('text/plain', written(t)); e.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => { dragged = null; }}
          onKeyDown={e => chipKey(e, t, i)} onDoubleClick={() => edit(t)} onContextMenu={e => { e.preventDefault(); e.stopPropagation(); menu(t, { x: e.clientX, y: e.clientY }); }}>
          {!ok && !many && !looking && <Icon name="error_circle" size={14} />}{name && <span>{name}</span>}{(!name || misleads(t)) && <span className="real">{name ? `<${readable(t.address)}>` : readable(t.address)}</span>}
          <button type="button" tabIndex={-1} aria-hidden="true" onClick={e => { e.stopPropagation(); remove(t); }}><Icon name="dismiss" size={12} /></button>
        </span>;
      })}
      <input ref={input} className="bare" value={text} aria-label={label} role="combobox" aria-expanded={open} aria-controls={`${id}list`} aria-autocomplete="list" aria-activedescendant={open && at >= 0 ? `${id}${at}` : undefined} autoComplete="off" spellCheck={false}
        onChange={e => setText(e.target.value)} onKeyDown={inputKey} onBlur={() => void commit()}
        onPaste={e => { const s = e.clipboardData.getData('text/plain'); if (/[,;\n\t<]|@.*\s.*@/.test(s.trim())) { e.preventDefault(); commit(text.trim() && !/[,;]\s*$/.test(text) && /^\s*[^<\s][^<]*@/.test(s) ? `${text}; ${s}` : text + s); } }} />
      {/* Only a mouse that really moves chooses: the list may open under one that is resting. */}
      {open && <ul id={`${id}list`} className="cw-suggest" role="listbox" aria-label="Suggestions">
        {found.map((a, i) => <Fragment key={a.address || `group ${a.name}`}>{i === list.own && <li role="presentation" className="cw-from">{GAL}</li>}
          <li id={`${id}${i}`} role="option" aria-selected={i === at} ref={i === at && list.chosen.current ? el => { el?.scrollIntoView({ block: 'nearest' }); } : undefined} onPointerMove={e => { if (e.movementX || e.movementY) list.over(a); }} onPointerDown={e => { e.preventDefault(); accept(a); }}>
            <Avatar name={a.name} address={a.address} icon={a.members && 'people'} size={28} /><span><b className={a.name ? undefined : 'address'}><bdi>{readable(a.name) || a.address}</bdi></b>{a.members ? <small>{plural(a.members.length, 'person', 'people')}: {a.members.map(m => readable(m.name) || m.address).join(', ')}</small> : a.name && <small><Who a={a} /></small>}</span></li></Fragment>)}
      </ul>}
    </div>
  </div>;
});
export const addresses = (t: Token[]): Address[] => t.map(plain);
