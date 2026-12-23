import type { AutomaticReplies } from './types.ts';

/** Whether they are switched on. A time range that has gone by is off, as in Outlook, though the server goes on calling it scheduled. */
export const switchedOn = (r: AutomaticReplies | null | undefined, now: number) => !!r && (r.status === 'on' || (r.status === 'scheduled' && r.end !== null && r.end > now));
/** Whether they go out at this very moment. */
export const answering = (r: AutomaticReplies | null | undefined, now: number) => switchedOn(r, now) && (r!.status === 'on' || (r!.start !== null && r!.start <= now));
/** Whether there is anything in it that somebody would see. */
export const written = (html: string) => /<img\b/i.test(html) || html.replace(/<(style|script|head)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->|<[^>]*>|&nbsp;|&#160;/gi, '').trim() !== '';
