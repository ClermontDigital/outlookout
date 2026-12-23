import { isShared } from '../../shared/accounts.ts';
import type { CalendarEvent } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, useStore } from '../lib/store.ts';
import { Avatar, Button } from '../lib/ui.tsx';
import { Answers, SAID } from './Answers.tsx';
import { Popup, responseText } from './pickers.tsx';
import { repeatText } from './repeat.ts';
import { SHOW_AS, accountLabel, cal, edit, organizerName, reminderText, remove, respond, useEvent, useEventColor, whenText } from './store.ts';

const MEETING = /https:\/\/(?:[\w-]+\.)*(?:teams\.microsoft\.com|teams\.live\.com|zoom\.us|meet\.google\.com|webex\.com)\/[^\s<>"')]+/i;
const MARK = { accepted: 'checkmark', tentative: 'question_circle', declined: 'dismiss', organizer: 'star', none: '' };

/** The card that opens beside an event when you click it. */
export function EventPeek() {
  const peek = cal.use(s => s.peek), event = useEvent(peek?.id);
  return peek && event && peek.anchor.isConnected ? <Card key={event.id} event={event} anchor={peek.anchor} focus={peek.focus} /> : null;
}

function Card({ event: e, anchor, focus }: { event: CalendarEvent; anchor: Element; focus: boolean }) {
  const accounts = useStore(s => s.accounts), weekStart = useStore(s => s.settings.weekStart), color = useEventColor();
  const account = accounts.find(a => a.id === e.accountId);
  const link = MEETING.exec(`${e.location} ${e.notes}`)?.[0];
  // The list is the organizer's, who may not have heard yet what you answered.
  const people = e.attendees.filter(a => a.response !== 'organizer').map(a => e.response && a.address.toLowerCase() === account?.email.toLowerCase() ? { ...a, response: e.response } : a);
  const close = () => { if (cal.get().peek?.anchor === anchor) cal.set({ peek: null }); };
  return <Popup anchor={anchor} side="right" onClose={close} focus={focus} label={e.subject || 'Event'} className="peek">
    <div className={'peek-top ' + e.showAs} style={color(e)}>
      <h2 className="selectable">{e.subject || '(No subject)'}</h2>
      <button className="icon-btn" aria-label="Close" onClick={close}><Icon name="dismiss" size={16} /></button>
    </div>
    <div className="peek-body">
      {e.cancelled ? <p className="peek-row peek-off"><Icon name="calendar_cancel" size={16} /><span>This meeting has been cancelled.</span></p>
        : e.response && !account?.calendar && <div className="peek-answer"><p>{e.response === 'none' ? 'You haven’t answered yet.' : SAID[e.response]}</p><Answers said={e.response} onAnswer={a => respond(e, a)} /></div>}
      <p className="peek-row"><Icon name="clock" size={16} /><span className="selectable">{whenText(e)}{e.recurring && <small><Icon name="arrow_repeat_all" size={12} /> {e.repeat && e.repeat.every !== 'other' ? repeatText(e.repeat, weekStart) : 'Repeats'}</small>}</span></p>
      {e.location && <p className="peek-row"><Icon name="location" size={16} /><span className="selectable">{e.location}</span></p>}
      {e.organizer && e.isMeeting && <p className="peek-row"><Icon name="person" size={16} /><span className="selectable">{organizerName(e, account)}<small>Organizer</small></span></p>}
      {people.length > 0 && <div className="peek-row"><Icon name="people" size={16} /><ul className="peek-people">
        {people.slice(0, 6).map(a => <li key={a.address}><Avatar name={a.name} address={a.address} size={24} /><span className="selectable" title={a.address}>{a.name || a.address}</span><small className={a.response}>{MARK[a.response] && <Icon name={MARK[a.response]} size={12} />}{responseText(a.response)}</small></li>)}
        {people.length > 6 && <li className="quiet">and {people.length - 6} more</li>}
      </ul></div>}
      {e.reminderMinutes !== null && !isShared(account) && <p className="peek-row"><Icon name="alert" size={16} /><span>{reminderText(e.reminderMinutes)}</span></p>}
      {e.notes.trim() && <p className="peek-row"><Icon name="note" size={16} /><span className="selectable peek-notes">{e.notes.trim()}</span></p>}
      <p className="peek-tags"><span>{SHOW_AS[e.showAs]}</span>{e.category && <span><i className="swatch" style={{ background: 'var(--c)', ...color(e) }} />{e.category}</span>}{accounts.length > 1 && account && <span>{accountLabel(account)}</span>}</p>
    </div>
    <div className="peek-foot">
      {link && <Button primary icon="open" onClick={() => void attempt(call('host.openLink', link))}>Join</Button>}
      <Button primary={!link} icon="edit" data-autofocus onClick={() => void edit(e)}>{account?.calendar ? 'Open' : 'Edit'}</Button>
      <Button icon="delete" disabled={Boolean(account?.calendar)} onClick={() => void remove(e)}>{e.cancelled ? 'Remove from calendar' : 'Delete'}</Button>
    </div>
  </Popup>;
}
