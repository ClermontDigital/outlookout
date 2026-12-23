/** A word that was searched for, where it was looked for ('' is everywhere), and whether it was in quotes. */
export interface SearchWord { text: string; field: '' | 'from' | 'to' | 'subject' | 'body' | 'files'; exact: boolean }

const PART = '[\\p{L}\\p{N}_]', parts = new RegExp(`${PART}+`, 'gu');
/** Capitals and accents don't count, as in the search index. `at` says where each letter came from. */
function fold(text: string): { s: string; at: number[] | null } {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(text)) return { s: text.toLowerCase(), at: null };
  let s = '', i = 0; const at: number[] = [];
  for (const c of text) { const f = c.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); for (let k = 0; k < f.length; k++) at.push(i); s += f; i += c.length; }
  at.push(i);
  return { s, at };
}

/** Something that finds these words in a text the way the search index does: from the start of a word, or whole when quoted. Returns [from, to] pairs in order. */
export function finder(words: SearchWord[]): ((text: string) => [number, number][]) | null {
  const all = words.map(w => ({ w: fold(w.text).s.match(parts) ?? [], exact: w.exact })).filter(x => x.w.length).sort((a, b) => b.w.join().length - a.w.join().length);
  if (!all.length) return null;
  const re = new RegExp(`(?<!${PART})(?:${all.map(x => x.w.join(`[^\\p{L}\\p{N}_]+`) + (x.exact ? `(?!${PART})` : '')).join('|')})`, 'gu');
  return text => { const { s, at } = fold(text); return [...s.matchAll(re)].map(m => { const to = m.index + m[0].length; return at ? [at[m.index]!, at[to]!] : [m.index, to]; }); };
}
