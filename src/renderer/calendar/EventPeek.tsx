import type { CalendarEvent } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, useStore } from '../lib/store.ts';
import { Avatar, Button } from '../lib/ui.tsx';
import { Popup, responseText } from './pickers.tsx';
import { SHOW_AS, accountLabel, cal, edit, events, organizerName, reminderText, remove, useEventColor, whenText } from './store.ts';

const MEETING = /https:\/\/(?:[\w-]+\.)*(?:teams\.microsoft\.com|teams\.live\.com|zoom\.us|meet\.google\.com|webex\.com)\/[^\s<>"')]+/i;
const MARK = { accepted: 'checkmark', tentative: 'question_circle', declined: 'dismiss', organizer: 'star', none: '' };

/** The card that opens beside an event when you click it. */
export function EventPeek() {
  const peek = cal.use(s => s.peek), event = events.use(s => peek ? s.items.find(e => e.id === peek.id) : undefined);
  return peek && event && peek.anchor.isConnected ? <Card key={event.id} event={event} anchor={peek.anchor} focus={peek.focus} /> : null;
}

function Card({ event: e, anchor, focus }: { event: CalendarEvent; anchor: Element; focus: boolean }) {
  const accounts = useStore(s => s.accounts), color = useEventColor();
  const account = accounts.find(a => a.id === e.accountId);
  const link = MEETING.exec(`${e.location} ${e.notes}`)?.[0];
  const people = e.attendees.filter(a => a.response !== 'organizer');
  const close = () => { if (cal.get().peek?.anchor === anchor) cal.set({ peek: null }); };
  return <Popup anchor={anchor} side="right" onClose={close} focus={focus} label={e.subject || 'Event'} className="peek">
    <div className={'peek-top ' + e.showAs} style={color(e)}>
      <h3 className="selectable">{e.subject || '(No subject)'}</h3>
      <button className="icon-btn" aria-label="Close" onClick={close}><Icon name="dismiss" size={16} /></button>
    </div>
    <div className="peek-body">
      <p className="peek-row"><Icon name="clock" size={16} /><span className="selectable">{whenText(e)}{e.recurring && <small><Icon name="arrow_repeat_all" size={12} /> Repeats</small>}</span></p>
      {e.location && <p className="peek-row"><Icon name="location" size={16} /><span className="selectable">{e.location}</span></p>}
      {e.organizer && e.isMeeting && <p className="peek-row"><Icon name="person" size={16} /><span className="selectable">{organizerName(e, account)}<small>Organizer</small></span></p>}
      {people.length > 0 && <div className="peek-row"><Icon name="people" size={16} /><ul className="peek-people">
        {people.slice(0, 6).map(a => <li key={a.address}><Avatar name={a.name} address={a.address} size={24} /><span className="selectable" title={a.address}>{a.name || a.address}</span><small className={a.response}>{MARK[a.response] && <Icon name={MARK[a.response]} size={12} />}{responseText(a.response)}</small></li>)}
        {people.length > 6 && <li className="quiet">and {people.length - 6} more</li>}
      </ul></div>}
      {e.reminderMinutes !== null && <p className="peek-row"><Icon name="alert" size={16} /><span>{reminderText(e.reminderMinutes)}</span></p>}
      {e.notes.trim() && <p className="peek-row"><Icon name="note" size={16} /><span className="selectable peek-notes">{e.notes.trim()}</span></p>}
      <p className="peek-tags"><span>{SHOW_AS[e.showAs]}</span>{e.category && <span><i className="swatch" style={{ background: 'var(--c)', ...color(e) }} />{e.category}</span>}{accounts.length > 1 && account && <span>{accountLabel(account)}</span>}</p>
    </div>
    <div className="peek-foot">
      {link && <Button primary icon="open" onClick={() => void attempt(call('host.openLink', link))}>Join</Button>}
      <Button primary={!link} icon="edit" data-autofocus onClick={() => edit(e)}>Edit</Button>
      <Button icon="delete" onClick={() => void remove(e)}>Delete</Button>
    </div>
  </Popup>;
}
