import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { isShared, writableCalendars } from '../../shared/accounts.ts';
import type { EventInput, EventSeries } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, useStore } from '../lib/store.ts';
import { Button, Dialog } from '../lib/ui.tsx';
import { Answers, SAID } from './Answers.tsx';
import * as L from './layout.ts';
import { AttendeeField, DateField, TimeField, type PeopleHandle } from './pickers.tsx';
import { dayFrom, follow, repeatText } from './repeat.ts';
import { RepeatFields } from './RepeatFields.tsx';
import { REMINDERS, SHOW_AS, accountLabel, cal, defaultSlot, eventColor, eventForm, events, lengthText, openEditor, reminderText, remove, respond, type Editor } from './store.ts';

/** The appointment window. Render it once in any module that can create or open events. */
export function EventDialog() {
  const editor = cal.use(s => s.editor);
  return editor && <Form key={`${editor.event?.id ?? 'new'} ${editor.part}`} {...editor} />;
}

function Form({ event, draft, part }: Editor) {
  const accounts = useStore(s => s.accounts), categories = useStore(s => s.categories), weekStart = useStore(s => s.settings.weekStart);
  const [e, setE] = useState<EventInput>(draft);
  const [saving, setSaving] = useState<'' | 'names' | 'event'>(''), [failed, setFailed] = useState(''), [open, setOpen] = useState('');
  const form = useRef<HTMLFormElement>(null), who = useRef<PeopleHandle>(null), id = useId(), now = useRef(draft);
  const put = (patch: Partial<EventInput>) => { now.current = { ...now.current, ...patch }; setE(now.current); setFailed(''); if (patch.attendees) setOpen(''); };
  const fixed = Boolean(event && (event.isMeeting || event.recurring)), series = part === 'one' ? null : event as EventSeries;
  const dirty = JSON.stringify(e) !== JSON.stringify(draft);

  // Moving the start carries the end with it, so the length stays the same.
  const setStart = (start: number) => put({ start, end: e.allDay ? L.addDays(start, L.daysBetween(e.start, e.end)) : start + (e.end - e.start), ...e.repeat ? { repeat: follow(e.repeat, e.start, start) } : {} });
  const setAllDay = (allDay: boolean) => {
    if (allDay) put({ allDay, start: L.startOfDay(e.start), end: L.addDays(L.lastDay(e), 1), showAs: e.showAs === 'busy' ? 'free' : e.showAs, reminderMinutes: e.reminderMinutes === 15 ? 1080 : e.reminderMinutes });
    else { const s = draft.allDay ? defaultSlot(e.start) : { start: L.at(e.start, L.minuteOf(draft.start)), end: 0 }; put({ allDay, start: s.start, end: L.at(L.lastDay(e), L.minuteOf(s.start)) + (draft.allDay ? 30 * L.MINUTE : draft.end - draft.start), showAs: e.showAs === 'free' ? 'busy' : e.showAs, reminderMinutes: e.reminderMinutes === 1080 ? 15 : e.reminderMinutes }); }
  };
  const ends = (e: EventInput) => e.end < e.start || (e.allDay && e.end <= e.start), stops = (e: EventInput) => !!e.repeat?.until && dayFrom(e.repeat.until) < L.startOfDay(e.start);
  const wrongEnd = ends(e), wrongUntil = stops(e);
  const reminders = REMINDERS.some(r => r[0] === e.reminderMinutes) ? REMINDERS : [...REMINDERS, [e.reminderMinutes, reminderText(e.reminderMinutes)] as [number, string]];

  async function save(ev?: FormEvent) {
    ev?.preventDefault();
    if (saving) return;
    setSaving('names');
    // It's only known now who is invited, so what is saved is read again after this.
    const people = await who.current!.settle('then save again.'), e = now.current; if (!form.current) return; // closed meanwhile
    setOpen(people);
    if (ends(e) || people || stops(e)) { setSaving(''); form.current.querySelector<HTMLElement>(ends(e) ? '.end-row input' : people ? `[id="${id}people"]` : '.ed-repeat .date-field input')?.focus(); return; }
    setSaving('event');
    try {
      const input = { ...e, subject: e.subject.trim(), location: e.location.trim() }, saved = await (part === 'following' ? call('events.save', input, part) : call('events.save', input));
      // The other dates of a series are only known once the calendar has been read again.
      if (part === 'one') events.put(saved, event?.id); if (part !== 'one' || saved.recurring) await events.reload();
      cal.set({ editor: null, slot: null, ...part === 'one' ? { selected: saved.id } : {} });
    }
    catch (err) { setFailed((err as Error).message); setSaving(''); }
  }
  const leave = async () => !dirty || !!await attempt(call('host.confirm', { message: 'Discard your changes?', detail: 'This event has changes that haven’t been saved.', ok: 'Discard', cancel: 'Keep editing', danger: true }));
  const close = async () => { if (await leave()) cal.set({ editor: null }); };
  useEffect(() => { eventForm.leave = dirty && !saving ? leave : null; return () => { eventForm.leave = null; }; });
  // Only Microsoft 365 sends invitations itself; elsewhere the list of people is just a note.
  const account = accounts.find(a => a.id === e.accountId), sends = e.attendees.length > 0 && account?.kind === 'graph', shared = isShared(account);
  // Some calendars can only be looked at. The form is still the place to read everything about an event.
  const locked = event !== null && Boolean(account?.calendar), calendars = accounts.filter(a => a.id === e.accountId || writableCalendars(accounts).includes(a));
  const kind = e.attendees.length ? 'Meeting' : e.allDay ? 'Event' : 'Appointment';
  return <Dialog title={`${e.subject.trim() || 'Untitled'} – ${kind}`} onClose={() => void close()} width={800} className="event-dialog">
    <form ref={form} onSubmit={ev => void save(ev)} onKeyDown={ev => { if ((ev.ctrlKey || ev.metaKey) && (ev.key === 's' || ev.key === 'Enter')) { ev.preventDefault(); const at = document.activeElement as HTMLElement | null; at?.blur(); at?.focus(); /* a date or time that was just typed counts */ void save(); } }}>
      <div className="ed-tools" role="toolbar" aria-label="Event">
        <Button primary icon="save" type="submit" disabled={saving === 'event' || locked}>{saving === 'event' ? 'Saving…' : saving ? 'Checking names…' : sends ? 'Save & Send' : 'Save & Close'}</Button>
        {event && <Button icon="delete" disabled={locked} onClick={() => { cal.set({ editor: null }); void remove(event, event.recurring ? part : undefined); }}>{event.cancelled ? 'Remove from calendar' : 'Delete'}</Button>}
        <label className="ed-tool"><span>Show as</span><select disabled={locked} value={e.showAs} onChange={ev => put({ showAs: ev.target.value as EventInput['showAs'] })}>{Object.entries(SHOW_AS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        {!shared && <label className="ed-tool"><span>Reminder</span><select value={String(e.reminderMinutes)} onChange={ev => put({ reminderMinutes: ev.target.value === 'null' ? null : Number(ev.target.value) })}>{reminders.map(([m, text]) => <option key={String(m)} value={String(m)}>{text}</option>)}</select></label>}
        <label className="ed-tool"><span>Category</span><span className="ed-category" style={eventColor(e, accounts, categories)}><i className="swatch" /><select disabled={locked} value={e.category} onChange={ev => put({ category: ev.target.value })}><option value="">None</option>{categories.map(c => <option key={c.name}>{c.name}</option>)}{e.category && !categories.some(c => c.name === e.category) && <option>{e.category}</option>}</select></span></label>
      </div>
      {locked && <p className="ed-note"><Icon name="info" size={16} />You can look at the calendar of {account!.name}, but not change it. Ask your IT admin if you should be able to.</p>}
      {event?.recurring && <p className="ed-note"><Icon name="arrow_repeat_all" size={16} /><span>{series ? <>{part === 'all' ? 'This is the entire series.' : 'This changes this date and all that follow.'}
        {series.changed > 0 && ` ${series.changed === 1 ? 'One of its dates was' : `${series.changed} of its dates were`} changed or deleted separately. If you change the time or how it repeats, ${series.changed === 1 ? 'that one goes' : 'those go'} back to the pattern.`}
        {series.zone && ` It goes by the clock in ${series.zone.split('/').at(-1)!.replace(/_/g, ' ')}, so its time here can shift when the clocks change.`}</>
        : `${event.repeat && event.repeat.every !== 'other' ? `${repeatText(event.repeat, weekStart)}.` : 'This event repeats.'} Changes here apply only to this one, not the whole series.`}</span>
        {!series && event.seriesId !== null && <button type="button" className="mw-link" onClick={() => void leave().then(ok => { if (ok) void openEditor(event, 'all'); })}>Open the series</button>}</p>}
      {event?.cancelled ? <p className="ed-note"><Icon name="calendar_cancel" size={16} />This meeting has been cancelled.</p>
        : event?.response && !locked && <div className="ed-note"><Icon name="people" size={16} /><span>{event.response === 'none' ? 'You haven’t answered this invitation yet.' : SAID[event.response]}</span><Answers said={event.response} onAnswer={async a => { if (await leave()) await respond(event, a, part === 'following' ? undefined : part); }} /></div>}
      {failed && <p className="ed-note bad" role="alert"><Icon name="error_circle" size={16} />{failed}</p>}
      <fieldset className="ed-grid" disabled={locked}>
        <label htmlFor={`${id}title`}>Title</label>
        <input id={`${id}title`} className="ed-title" data-first value={e.subject} maxLength={255} placeholder="Add a title" onChange={ev => put({ subject: ev.target.value })} />
        <label htmlFor={`${id}people`}>Invite</label>
        <div><AttendeeField ref={who} id={`${id}people`} value={e.attendees} onChange={attendees => put({ attendees })} describedBy={`${id}people-error`} />
          <span id={`${id}people-error`} role="alert" className="field-error">{open}</span>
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
        {part === 'one' && event?.recurring ? null : <RepeatFields id={`${id}repeat`} value={e.repeat ?? null} start={e.start} wrong={wrongUntil} onChange={repeat => put({ repeat })} />}
        <label htmlFor={`${id}place`}>Location</label>
        <input id={`${id}place`} value={e.location} placeholder="Add a room, an address or a link" onChange={ev => put({ location: ev.target.value })} />
        {calendars.length > 1 && <><label htmlFor={`${id}cal`}>Calendar</label>
          <select id={`${id}cal`} value={e.accountId} disabled={fixed} title={fixed ? 'Meetings and repeating events stay in the calendar they were made in.' : undefined} onChange={ev => { const to = calendars.find(a => a.id === ev.target.value)!; put({ accountId: to.id, ...!event && isShared(to) !== shared ? { reminderMinutes: isShared(to) ? null : e.allDay ? 1080 : 15 } : {} }); }}>{calendars.map(a => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}</select></>}
        <label htmlFor={`${id}notes`} className="top">Notes</label>
        <textarea id={`${id}notes`} rows={6} value={e.notes} onChange={ev => put({ notes: ev.target.value })} />
      </fieldset>
    </form>
  </Dialog>;
}
