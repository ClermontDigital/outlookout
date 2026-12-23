/** Letters written from right to left: Hebrew, Arabic, Syriac, Thaana, N'Ko and their relatives. */
export const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;
/** The way a line reads, by its first letter; nothing when it has no letters. "Re:" and the like say nothing about what follows. */
export function direction(line: string): 'rtl' | 'ltr' | undefined {
  const first = /\p{L}/u.exec(line.replace(/^\s*(?:(?:re|fwd?|aw|wg|sv|vs|tr|rif|rv|enc)\s*(?:\[\d+\])?\s*:\s*)+/i, ''))?.[0];
  return first ? RTL.test(first) ? 'rtl' : 'ltr' : undefined;
}
