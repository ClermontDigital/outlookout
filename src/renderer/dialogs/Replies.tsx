import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import { switchedOn, written } from '../../shared/replies.ts';
import type { AutomaticReplies, Settings } from '../../shared/types.ts';
import { addDays, at, daysBetween, minuteOf, startOfDay } from '../calendar/layout.ts';
import { DateField, TimeField } from '../calendar/pickers.tsx';
import { away } from '../compose/later.ts';
import { serialise } from '../compose/pictures.ts';
import { esc } from '../compose/richtext.ts';
import { BODY } from '../compose/sanitize.ts';
import { TextBox } from '../compose/TextBox.tsx';
import { call } from '../lib/api.ts';
import { get, toast, useStore } from '../lib/store.ts';
import { Button, Check, focusAfter } from '../lib/ui.tsx';
import { saidReplies } from '../mail/replies.ts';
import { BrowserSignIn } from './AddAccount.tsx';
import { ask } from './ask.tsx';
import { Dialog } from './Frame.tsx';
import { elsewhere } from './RepliesTiles.tsx';
import '../styles/modules.css';

type Who = AutomaticReplies['outsiders'];
interface Form { on: boolean; ranged: boolean; start: number; end: number; who: Who; /** What the box for people outside goes back to when it is ticked again. */ outsiders: Who; inside: string; outside: string }

function begin(r: AutomaticReplies, s: Settings): Form {
  const now = Date.now(), on = switchedOn(r, now), ranged = on && r.status === 'scheduled', used = written(r.inside) || written(r.outside), fresh = away(now, s.workStart, s.workEnd);
  // Microsoft always gives some dates, also when nobody ever chose any, or when they are long gone.
  const range = r.start !== null && r.end !== null && r.end > r.start && (ranged || (used && r.start > now)) ? { start: r.start, end: r.end } : fresh, who = r.personal && r.outsiders === 'none' ? 'all' : r.outsiders;
  return { on, ranged, ...range, who, outsiders: who === 'none' ? 'all' : who, inside: r.inside, outside: r.outside };
}
const problem = (v: Form, now: number) => !v.on || !v.ranged ? '' : v.end <= v.start ? 'The end has to be after the start.' : v.end <= now ? 'That time range has already passed. Choose a later end.' : '';

/** As the server has it, so with the font on a block around everything. That becomes the font of the editor itself, for what is written next too. */
function forEditor(html: string): string {
  if (!/<[a-z!/]/i.test(html)) return esc(html).replace(/\r?\n/g, '<br>');
  const doc = new DOMParser().parseFromString(html, 'text/html'), { body } = doc, only = body.firstElementChild as HTMLElement | null, font = (el: HTMLElement) => !!(el.style.fontFamily || el.style.fontSize);
  if (only?.tagName === 'DIV' && body.children.length === 1 && body.textContent!.trim() === only.textContent!.trim() && font(only) && [...only.style].every(p => /^font-(family|size)$/.test(p))) only.id = BODY;
  else if (font(body)) { const all = doc.createElement('div'); all.id = BODY; all.style.fontFamily = body.style.fontFamily; all.style.fontSize = body.style.fontSize; all.append(...body.childNodes); body.append(all); }
  return doc.documentElement.outerHTML;
}
const fromEditor = (el: HTMLElement) => { const html = serialise(el).replace(/^<div id="[^"]*"/, '<div'); return written(html) ? `<html><body>${html}</body></html>` : ''; };
function Text({ html, label, disabled, onChange }: { html: string; label: string; disabled: boolean; onChange: (html: string) => void }) {
  const [first] = useState(() => forEditor(html));
  return <TextBox html={first} label={label} disabled={disabled} onChange={el => onChange(fromEditor(el))} />;
}

/** Outlook's Automatic Replies. The server sends them, so nothing here counts until it has answered. */
export function Replies({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const account = useStore(s => s.accounts).find(a => a.id === accountId), id = useId(), body = useRef<HTMLDivElement>(null), open = useRef(true), busy = useRef(false), unsure = useRef(false);
  const [can, setCan] = useState<'yes' | 'ask' | 'no' | null>(null), [turn, setTurn] = useState(0), [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const [was, setWas] = useState<AutomaticReplies | null>(null), [v, setV] = useState<Form | null>(null), [tab, setTab] = useState<'inside' | 'outside'>('inside'), [copied, setCopied] = useState(0);
  const [now, setNow] = useState(Date.now), put = (p: Partial<Form>) => setV(x => x && { ...x, ...p });
  useEffect(() => { open.current = true; const t = setInterval(() => setNow(Date.now()), 5000); return () => { open.current = false; clearInterval(t); }; }, []);
  useEffect(() => { if (!account) onClose(); }, [!account]);
  useEffect(() => {
    let live = true; setError('');
    (async () => {
      const c = await call('accounts.can', accountId, 'replies'); if (live) setCan(c); if (c !== 'yes') return;
      const r = await call('replies.get', accountId); if (live) { setWas(r); setV(begin(r, get().settings)); }
    })().catch(e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [turn]);
  useEffect(() => { if (v) body.current?.querySelector<HTMLElement>('[data-first]')?.focus(); }, [!v]);
  if (!account) return null;

  const title = `Automatic Replies – ${account.email}`, personal = !!was?.personal, trouble = v ? problem(v, now) : '';
  if (!v) return <Dialog title={title} width={640} className="replies" onClose={onClose} footer={<><Button onClick={onClose}>{can === 'no' ? 'Close' : 'Cancel'}</Button>{error && can !== 'ask' && <Button primary onClick={() => setTurn(turn + 1)}>Try again</Button>}</>}>
    {can === 'no' ? <p>{elsewhere(account)}</p>
      : can === 'ask' ? <><p className="lead">{APP_NAME} doesn’t have your permission yet to change automatic replies for this account. Microsoft asks you for it once, in your browser.</p><BrowserSignIn who="microsoft" run={() => call('accounts.allow', accountId, 'replies')} onDone={() => setTurn(turn + 1)} /></>
      : error ? <p className="poor" role="alert">{error}</p> : <p className="loading" role="status"><span className="spinner" />Getting your automatic replies…</p>}
  </Dialog>;

  const writeIn = (t: typeof tab, change?: () => void) => focusAfter(() => { change?.(); setTab(t); }, () => body.current?.querySelector<HTMLElement>(`[data-text=${t}] [role=textbox]`));
  const save = async () => {
    if (busy.current) return;
    setNow(Date.now()); if (problem(v, Date.now())) return;
    busy.current = true;
    try {
      let { outside } = v; const none = !written(v.inside), noneOutside = !personal && v.who !== 'none' && !written(outside);
      if (v.on && (none || noneOutside)) {
        const answer = await ask({ title: 'Send a reply without any text?', text: none && noneOutside ? 'Nothing is written yet, so people would get an empty reply.' : none ? `Nothing is written ${personal ? 'yet' : 'for people inside your organisation'}, so they would get an empty reply.` : 'Nothing is written for people outside your organisation, so they would get an empty reply.', buttons: [{ id: 'write', label: 'Write something', primary: true }, ...(none ? [] : [{ id: 'same' as const, label: 'Send them the same text' }]), { id: 'empty', label: 'Send it empty' }] });
        if (!open.current) return;
        if (answer === 'same') { outside = v.inside; put({ outside }); setCopied(copied + 1); } else if (answer !== 'empty') { if (answer) writeIn(none ? 'inside' : 'outside'); return; }
      }
      setSaving(true); setError('');
      const asked: AutomaticReplies = { status: !v.on ? 'off' : v.ranged ? 'scheduled' : 'on', start: v.start, end: v.end, outsiders: v.who, inside: v.inside, outside }, got = await call('replies.set', accountId, asked, unsure.current ? null : was);
      // Different although nobody changed it here: then it was changed elsewhere meanwhile, which is no news about the organisation.
      if (v.on && !personal && got.outsiders !== v.who && (unsure.current || v.who !== was!.outsiders)) toast(`Your organisation decides who outside it gets automatic replies. At the moment that’s ${{ none: 'nobody', contacts: 'only your contacts', all: 'anyone' }[got.outsiders]}.`, { error: true });
      saidReplies(account, got);
      if (open.current) onClose();
    } catch (e) { unsure.current = true; /* it may have got there: from now on everything is sent */ if (open.current) setError((e as Error).message); else toast((e as Error).message, { error: true }); }
    finally { busy.current = false; if (open.current) setSaving(false); }
  };
  // Moving the start past the end takes the end along, as in the calendar.
  const setStart = (start: number) => put({ start, end: start >= v.end ? addDays(v.end, Math.max(0, daysBetween(v.start, start))) : v.end });
  const radio = (label: string, on: boolean, choose: () => void, more: { group: string; first?: boolean; disabled?: boolean }) => <label className="check"><input type="radio" name={id + more.group} checked={on} disabled={more.disabled} data-first={more.first || undefined} onChange={choose} /><span>{label}</span></label>;
  const when = (label: 'Start' | 'End', t: number, set: (t: number) => void) => <div className="when"><span>{label} time:</span><DateField value={t} label={`${label} date`} invalid={!!trouble && label === 'End'} onChange={d => set(at(d, minuteOf(t)))} /><TimeField day={startOfDay(t)} value={t} label={`${label} time`} invalid={!!trouble && label === 'End'} onChange={set} /></div>;
  const empty = (t: 'inside' | 'outside', html: string, more?: ReactNode) => <p className="empty-text">{v.on && !written(html) && (t === 'inside' || v.who !== 'none') && <>Nothing is written here yet.{more}</>}</p>;
  const outsiders = (all: string) => <div className="who-gets" role="radiogroup" aria-label={personal ? 'Who gets a reply' : 'Who outside my organisation gets a reply'}>
    {radio('My contacts only', v.outsiders === 'contacts', () => put({ who: 'contacts', outsiders: 'contacts' }), { group: 'who', disabled: !v.on || v.who === 'none' })}{radio(all, v.outsiders === 'all', () => put({ who: 'all', outsiders: 'all' }), { group: 'who', disabled: !v.on || v.who === 'none' })}</div>;
  const inside = <><Text html={v.inside} label={personal ? 'Automatic reply' : 'Reply to people inside my organisation'} disabled={!v.on} onChange={inside => put({ inside })} />{empty('inside', v.inside)}</>;
  const shown = (t: typeof tab) => ({ visibility: tab === t ? undefined : 'hidden' as const });
  const TABS = [['inside', 'Inside My Organisation'], ['outside', `Outside My Organisation (${v.who === 'none' ? 'Off' : 'On'})`]] as const;
  const keys = (e: KeyboardEvent) => { if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return; e.preventDefault(); const t = tab === 'inside' ? 'outside' : 'inside'; setTab(t); body.current?.querySelector<HTMLElement>(`[data-tab=${t}]`)?.focus(); };
  return <Dialog title={title} width={640} className="replies" onClose={onClose} footer={<><span className="foot-note" role="status">{saving ? 'Saving…' : ''}</span>{error && <p className="foot-note poor" role="alert">{error}</p>}<Button onClick={onClose}>{saving ? 'Close' : 'Cancel'}</Button><Button primary disabled={!!trouble} aria-disabled={saving || undefined} onClick={() => void save()}>OK</Button></>}>
    <div ref={body} inert={saving}>
      <div role="radiogroup" aria-label="Automatic replies">{radio('Do not send automatic replies', !v.on, () => put({ on: false }), { group: 'on', first: !v.on })}{radio('Send automatic replies', v.on, () => put({ on: true }), { group: 'on', first: v.on })}</div>
      <div className={`range${v.on ? '' : ' off'}`}><Check label="Only send during this time range:" checked={v.ranged} disabled={!v.on} onChange={ranged => put({ ranged })} />
        <fieldset disabled={!v.on || !v.ranged} aria-label="Time range">{when('Start', v.start, setStart)}{when('End', v.end, end => put({ end }))}</fieldset>
        {trouble && <p className="field-error" role="alert">{trouble}</p>}</div>
      <p className={`once${v.on ? '' : ' off'}`}>Automatically reply once for each sender with the following message{personal ? '' : 's'}:</p>
      {personal ? <div data-text="inside">{inside}{outsiders('Anyone who writes to me')}</div> : <>
        <div role="tablist" aria-label="Who the reply is for" className="reply-tabs" onKeyDown={keys}>{TABS.map(([t, name]) => <button key={t} type="button" role="tab" id={`${id}-${t}`} data-tab={t} aria-selected={tab === t} aria-controls={`${id}-${t}-text`} tabIndex={tab === t ? 0 : -1} onClick={() => setTab(t)}>{name}</button>)}</div>
        <div className="reply-panels"><div role="tabpanel" id={`${id}-inside-text`} aria-labelledby={`${id}-inside`} data-text="inside" style={shown('inside')}>{inside}</div>
        <div role="tabpanel" id={`${id}-outside-text`} aria-labelledby={`${id}-outside`} data-text="outside" style={shown('outside')}>
          <div className="to-outside"><Check label="Auto-reply to people outside my organisation" checked={v.who !== 'none'} disabled={!v.on} onChange={yes => put({ who: yes ? v.outsiders : 'none' })} />{outsiders('Anyone outside my organisation')}</div>
          <Text key={copied} html={v.outside} label="Reply to people outside my organisation" disabled={!v.on || v.who === 'none'} onChange={outside => put({ outside })} />
          {empty('outside', v.outside, written(v.inside) && <> <button type="button" className="link" onClick={() => writeIn('outside', () => { put({ outside: v.inside }); setCopied(copied + 1); })}>Use the text for inside my organisation</button></>)}</div></div></>}
    </div>
  </Dialog>;
}
