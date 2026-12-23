// Finding somebody by what is typed of their name or address. Used where the directory is asked and where the answers are shown.

/** The words in it: letters and numbers of any script, and nothing else. */
export const wordsOf = (s: string): string[] => s.normalize('NFC').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
/** One letter says too little to go looking for. In Chinese, Japanese and Korean it can be a whole surname. */
export const enough = (typed: string) => { const letters = wordsOf(typed).join(''); return [...letters].length > 1 || /[\p{sc=Han}\p{sc=Hangul}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(letters); };
/** Without capitals and accents. */
const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** "McDonald" is found by "donald" as well, and "O'Brien" by "obrien". */
const starts = (name: string) => [...wordsOf(name), ...wordsOf(name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')), ...name.split(/\s+/).map(w => wordsOf(w).join(''))].map(plain);

/** How well someone fits what is typed: 0 best, null not at all. */
export function fits(p: { name: string; address: string }, typed: string): number | null {
  const q = plain(typed.trim().replace(/\s+/g, ' ')); if (!q) return null;
  if (plain(p.name).startsWith(q)) return 0;
  const all = wordsOf(typed).map(plain), names = starts(p.name);
  if (!q.includes('@') && all.length && all.every(w => names.some(n => n.startsWith(w)))) return 1;
  return plain(p.address).startsWith(q) ? 2 : null;
}
const order = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
export const bestFirst = <P extends { name: string; address: string }>(people: P[], typed: string): P[] =>
  people.map(p => ({ p, n: fits(p, typed) ?? 3 })).sort((a, b) => a.n - b.n || order.compare(a.p.name, b.p.name) || order.compare(a.p.address, b.p.address)).map(x => x.p);
/** The part of an address that says which organisation it is. */
export const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();
