import type * as T from '../../shared/types.ts';
import type { MailStore } from './mailstore.ts';

export class Pim {
  readonly store: MailStore;
  constructor(store: MailStore) { this.store = store; }
  contacts(_search?: string): T.Contact[] { return []; }
  saveContact(_c: T.ContactInput): T.Contact { throw new Error('not built yet'); }
  deleteContact(_id: number): void {}
  suggest(_prefix: string): T.Address[] { return []; }
  events(_start: number, _end: number): T.CalendarEvent[] { return []; }
  saveEvent(_e: T.EventInput): T.CalendarEvent { throw new Error('not built yet'); }
  deleteEvent(_id: number): void {}
  tasks(): T.Task[] { return []; }
  saveTask(_t: T.TaskInput): T.Task { throw new Error('not built yet'); }
  deleteTask(_id: number): void {}
  dueReminders(_now: number): T.CalendarEvent[] { return []; }
}
