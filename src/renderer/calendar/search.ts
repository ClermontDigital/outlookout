import { createStore } from '../lib/rows.ts';

/** What is typed in the calendar's search box. Kept apart, as the title bar is there before the calendar is. */
export const search = createStore({ text: '' });
