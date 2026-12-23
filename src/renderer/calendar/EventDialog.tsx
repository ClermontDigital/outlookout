import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { EventInput } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, useStore } from '../lib/store.ts';
import { Button, Dialog } from '../lib/ui.tsx';
import * as L from './layout.ts';
import { AttendeeField, DateField, TimeField, isEmail } from './pickers.tsx';
import { REMINDERS, SHOW_AS, cal, defaultSlot, eventColor, events, lengthText, reminderText, remove, type Editor } from './store.ts';

/** The appointment window. Render it once in any module that can create or open events. */
export function EventDialog() {
  const editor = cal.use(s => s.editor);
  return editor && <Form key={editor.event?.id ?? 'new'} {...editor} />;
}

function Form({ event, draft }: Editor) {
  const accounts = useStore(s => s.accounts), categories = useStore(s => s.categories);
  const [e, setE] = useState<EventInput>(draft);
  const [tried, setTried] = useState(false), [saving, setSaving] = useState(false), [failed, setFailed] = useState('');
  const form = useRef<HTMLFormElement>(null), id = useId();
  // After the dialog has opened, or it would put the focus on its Close button.
  useEffect(() => { form.current!.querySelector<HTMLElement>('.ed-title')!.focus(); }, []);
  const put = (patch: Partial<EventInput>) => { setE(v => ({ ...v, ...patch })); setFailed(''); };
  const fixed = Boolean(event && (event.isMeeting || event.recurring));
  const dirty = JSON.stringify(e) !== JSON.stringify(draft);

  // Moving the start carries the end with it, so the length stays the same.
  const setStart = (start: number) => put(e.allDay ? { start, end: L.addDays(start, L.daysBetween(e.start, e.end)) } : { start, end: start + (e.end - e.start) });
  const setAllDay = (allDay: boolean) => {
    if (allDay) put({ allDay, start: L.startOfDay(e.start), end: L.addDays(L.lastDay(e), 1), showAs: e.showAs === 'busy' ? 'free' : e.showAs, reminderMinutes: e.reminderMinutes === 15 ? 1080 : e.reminderMinutes });
    else { const s = draft.allDay ? defaultSlot(e.start) : { start: L.at(e.start, L.minuteOf(draft.start)), end: 0 }; put({ allDay, start: s.start, end: L.at(L.lastDay(e), L.minuteOf(s.start)) + (draft.allDay ? 30 * L.MINUTE : draft.end - draft.start), showAs: e.showAs === 'free' ? 'busy' : e.showAs, reminderMinutes: e.reminderMinutes === 1080 ? 15 : e.reminderMinutes }); }
  };
  const bad = e.attendees.filter(a => !isEmail(a.address));
  const wrongEnd = e.end < e.start || (e.allDay && e.end <= e.start), wrongPeople = bad.length > 0;
  const reminders = REMINDERS.some(r => r[0] === e.reminderMinutes) ? REMINDERS : [...REMINDERS, [e.reminderMinutes, reminderText(e.reminderMinutes)] as [number, string]];

  async function save(ev?: FormEvent) {
    ev?.preventDefault();
    setTried(true);
    if (wrongEnd || wrongPeople) { form.current!.querySelector<HTMLElement>(wrongEnd ? '.end-row input' : `[id="${id}people"]`)?.focus(); return; }
    setSaving(true);
    try { const saved = await call('events.save', { ...e, subject: e.subject.trim(), location: e.location.trim() }); events.put(saved, event?.id); cal.set({ editor: null, slot: null, selected: saved.id }); }
    catch (err) { setFailed((err as Error).message); setSaving(false); }
  }
  async function close() {
    if (dirty && !await attempt(call('host.confirm', { message: 'Discard your changes?', detail: 'This event has changes that haven’t been saved.', ok: 'Discard', cancel: 'Keep editing', danger: true }))) return;
    cal.set({ editor: null });
  }
  // Only Microsoft 365 sends invitations itself; elsewhere the list of people is just a note.
  const account = accounts.find(a => a.id === e.accountId), sends = e.attendees.length > 0 && account?.kind === 'graph';
  const kind = e.attendees.length ? 'Meeting' : e.allDay ? 'Event' : 'Appointment';
  return <Dialog title={`${e.subject.trim() || 'Untitled'} – ${kind}`} onClose={() => void close()} width={800} className="event-dialog">
    <form ref={form} onSubmit={ev => void save(ev)} onKeyDown={ev => { if ((ev.ctrlKey || ev.metaKey) && (ev.key === 's' || ev.key === 'Enter')) { ev.preventDefault(); void save(); } }}>
      <div className="ed-tools" role="toolbar" aria-label="Event">
        <Button primary icon="save" type="submit" disabled={saving}>{saving ? 'Saving…' : sends ? 'Save & Send' : 'Save & Close'}</Button>
        {event && <Button icon="delete" onClick={() => { cal.set({ editor: null }); void remove(event); }}>Delete</Button>}
        <label className="ed-tool"><span>Show as</span><select value={e.showAs} onChange={ev => put({ showAs: ev.target.value as EventInput['showAs'] })}>{Object.entries(SHOW_AS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label className="ed-tool"><span>Reminder</span><select value={String(e.reminderMinutes)} onChange={ev => put({ reminderMinutes: ev.target.value === 'null' ? null : Number(ev.target.value) })}>{reminders.map(([m, text]) => <option key={String(m)} value={String(m)}>{text}</option>)}</select></label>
        <label className="ed-tool"><span>Category</span><span className="ed-category" style={eventColor(e, accounts, categories)}><i className="swatch" /><select value={e.category} onChange={ev => put({ category: ev.target.value })}><option value="">None</option>{categories.map(c => <option key={c.name}>{c.name}</option>)}{e.category && !categories.some(c => c.name === e.category) && <option>{e.category}</option>}</select></span></label>
      </div>
      {event?.recurring && <p className="ed-note"><Icon name="arrow_repeat_all" size={16} />This event repeats. Changes here apply only to this one, not the whole series.</p>}
      {failed && <p className="ed-note bad" role="alert"><Icon name="error_circle" size={16} />{failed}</p>}
      <div className="ed-grid">
        <label htmlFor={`${id}title`}>Title</label>
        <input id={`${id}title`} className="ed-title" value={e.subject} maxLength={255} placeholder="Add a title" onChange={ev => put({ subject: ev.target.value })} />
        <label htmlFor={`${id}people`}>Invite</label>
        <div><AttendeeField id={`${id}people`} value={e.attendees} onChange={attendees => put({ attendees })} describedBy={`${id}people-error`} />
          <span id={`${id}people-error`} role="alert" className="field-error">{tried && wrongPeople && `${bad.map(b => b.address).join(', ')} ${bad.length > 1 ? 'aren’t email addresses' : 'isn’t an email address'}.`}</span>
          {e.attendees.length > 0 && !sends && <span className="field-hint">Invitations aren’t sent from this calendar. The people here are listed for you only.</span>}</div>
        <span className="ed-label">Starts</span>
        <div className="ed-when"><DateField label="Start date" value={L.startOfDay(e.start)} onChange={d => setStart(e.allDay ? d : L.at(d, L.minuteOf(e.start)))} />
          {!e.allDay && <TimeField label="Start time" day={e.start} value={e.start} onChange={setStart} />}
          <label className="check"><input type="checkbox" checked={e.allDay} onChange={ev => setAllDay(ev.target.checked)} /><span>All day</span></label></div>
        <span className="ed-label">Ends</span>
        <div><div className="ed-when end-row"><DateField label="End date" invalid={wrongEnd} value={e.allDay ? L.addDays(e.end, -1) : L.startOfDay(e.end)} onChange={d => put({ end: e.allDay ? L.addDays(d, 1) : L.at(d, L.minuteOf(e.end)) })} />
          {!e.allDay && <TimeField label="End time" invalid={wrongEnd} day={e.end} from={L.sameDay(e.start, e.end) ? e.start : undefined} value={e.end} onChange={end => put({ end })} />}
          {!wrongEnd && <span className="ed-length">{e.allDay ? lengthText(L.daysBetween(e.start, e.end) * L.DAY) : lengthText(e.end - e.start)}</span>}</div>
          {wrongEnd && <span className="field-error" role="alert">The end is before the start. Choose a later end.</span>}</div>
        <label htmlFor={`${id}place`}>Location</label>
        <input id={`${id}place`} value={e.location} placeholder="Add a room, an address or a link" onChange={ev => put({ location: ev.target.value })} />
        {accounts.length > 1 && <><label htmlFor={`${id}cal`}>Calendar</label>
          <select id={`${id}cal`} value={e.accountId} disabled={fixed} title={fixed ? 'Meetings and repeating events stay in the calendar they were made in.' : undefined} onChange={ev => put({ accountId: ev.target.value })}>{accounts.map(a => <option key={a.id} value={a.id}>{a.name && a.name !== a.email ? `${a.name} (${a.email})` : a.email}</option>)}</select></>}
        <label htmlFor={`${id}notes`} className="top">Notes</label>
        <textarea id={`${id}notes`} rows={6} value={e.notes} onChange={ev => put({ notes: ev.target.value })} />
      </div>
    </form>
  </Dialog>;
}
