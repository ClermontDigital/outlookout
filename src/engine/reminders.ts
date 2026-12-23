import type { Reminder } from '../shared/types.ts';

/** Something with times to be reminded at: the calendar, and whatever else comes to have them. */
export interface ReminderSource {
  kind: Reminder['kind'];
  /** What has come up and nobody has dealt with, without what was put off until later. */
  due(now: number): Omit<Reminder, 'key' | 'kind'>[];
  /** Come back to it at that time, or with null, not again. */
  set(id: number, until: number | null): void;
}
const keyOf = (kind: string, r: { id: number; start: number }) => `${kind}:${r.id}:${r.start}`;

/** Everything there is to be reminded of. The sources keep what was put off or dealt with, so that a restart changes nothing. */
export class Reminders {
  private sources: ReminderSource[];
  private told = new Set<string>();
  private last = '[]';
  constructor(sources: ReminderSource[]) { this.sources = sources; }
  /** Soonest first. */
  due(now: number): Reminder[] { return this.sources.flatMap(s => s.due(now).map(r => ({ key: keyOf(s.kind, r), kind: s.kind, ...r }))).sort((a, b) => a.start - b.start); }
  /** What is due and which of it is new since the last time. null when nothing is different. */
  check(now: number): { due: Reminder[]; fresh: string[] } | null {
    const due = this.due(now), text = JSON.stringify(due); if (text === this.last) return null;
    const fresh = due.map(r => r.key).filter(k => !this.told.has(k)); this.last = text; this.told = new Set(due.map(r => r.key));
    return { due, fresh };
  }
  set(keys: string[], until: number | null) {
    for (const key of keys) { const [kind, id] = key.split(':'); this.sources.find(s => s.kind === kind)?.set(Number(id), until); }
  }
}
