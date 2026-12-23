/** The longest anything waits for its next try. A time further ahead was worked out while this computer's clock was fast, so it has come already. */
export const LONGEST = 30 * 60_000;
export const isDue = (at: number) => at <= Date.now() || at > Date.now() + LONGEST;
/** How long ago something was. If that is still to come the clock has been put back since, and then it counts as long ago. */
export const ago = (at: number) => { const ms = Date.now() - at; return ms < 0 ? Infinity : ms; };
