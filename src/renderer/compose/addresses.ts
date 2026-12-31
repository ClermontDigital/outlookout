import type { Address, ContactGroup } from '../../shared/types.ts';

/**
 * A name typed without an address goes through a few states. looking: it's being looked up. choices: who it may be, until somebody says who is meant.
 * guess: this person was filled in for what was typed, at that time, without being the only one it could mean word for word.
 */
export interface Token extends Address { key: number; looking?: boolean; choices?: Address[]; guess?: { typed: string; at: number } }
let next = 1;
/** Marks that make text run backwards. They have no place in a name, and can dress up one address as another. */
const TURN = /[\u202A-\u202E\u2066-\u2069]/g;
export const readable = (s: string) => s.replace(TURN, '').trim();
/** True when a name contains an email address that isn't the one the mail goes to. */
export const misleads = (a: Address) => (readable(a.name).match(/[^\s<>()[\]"',;:]*[@\uFF20\uFE6B][^\s<>()[\]"',;:]*/g) ?? []).some(x => x.toLowerCase() !== a.address.toLowerCase());
export const token = (a: Address): Token => ({ name: readable(a.name), address: a.address, key: next++ });
export const plain = (t: Address): Address => ({ name: t.name, address: t.address });
export const isValid = (address: string) => address.search(TURN) < 0 && /^[^\s@<>(),;:"[\]\\]{1,64}@([\p{L}\p{N}]([\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,63}$/u.test(address) && !/^\.|\.\.|\.@/.test(address);
export const same = (a: Address, b: Address) => a.address.toLowerCase() === b.address.toLowerCase();
export const display = (a: Address) => readable(a.name && a.name !== a.address ? `${readable(a.name)} <${a.address}>` : a.address);

/** The same as text to be edited and read again: whatever is in the name, parseList finds this one person in it. */
export const written = (a: Address) => {
  const quote = (s: string) => /[,;<>"\\@]|^'|'$/.test(s) ? `"${s.replace(/["\\]/g, '\\$&')}"` : s, name = readable(a.name).replace(/\s+/g, ' ');
  return name && name !== a.address ? `${quote(name)} <${a.address}>` : isValid(a.address) ? a.address : quote(a.address);
};
/** Whether what is typed so far has opened a quote and not closed it. Commas in there are part of a name. */
export const inQuotes = (text: string) => (text.replace(/\\./g, '').match(/"/g)?.length ?? 0) % 2 === 1;

/** The groups a few typed letters may mean. */
export const groupsLike = (all: ContactGroup[], typed: string) => { const p = typed.trim().toLowerCase().replace(/\s+/g, ' '); return p ? all.filter(g => ` ${g.name.toLowerCase()}`.includes(` ${p}`)) : []; };
export const groupNamed = (all: ContactGroup[], typed: string) => groupsLike(all, typed).find(g => g.name.toLowerCase() === typed.trim().toLowerCase().replace(/\s+/g, ' '));

/** Split a typed or pasted list. Commas inside quotes, brackets or angle brackets don't separate people. */
export function parseList(text: string): Address[] {
  const parts: { text: string; comma: boolean }[] = [];
  let cur = '', quoted = false, angle = false, comma = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!, aside = c === '(' && !quoted && !angle && /^\([^()<>@"\r\n]*\)/.exec(text.slice(i, i + 200))?.[0];
    if (aside) { cur += aside; i += aside.length - 1; continue; }
    if (quoted && c === '\\' && i + 1 < text.length) { cur += c + text[++i]; continue; }
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === '<') angle = true;
    else if (!quoted && c === '>') {
      // "Jane <jane@x.com> Bob <bob@x.com>": two people with nothing but a space between them.
      if (angle && /^[ \t]+[^\s,;(]/.test(text.slice(i + 1, i + 50))) { parts.push({ text: (cur + c).trim(), comma }); comma = false; cur = ''; angle = false; continue; }
      angle = false;
    }
    if (c === '\n' || c === '\r' || (!quoted && !angle && (c === ',' || c === ';' || c === '\t'))) { parts.push({ text: cur.trim(), comma }); comma = c === ','; cur = ''; quoted = angle = false; } else cur += c;
  }
  parts.push({ text: cur.trim(), comma });
  // "Doe, Jane <jane@x.com>" is one person: join a nameless piece to the bracketed address after it.
  const joined: string[] = [];
  for (const { text: p, comma } of parts.filter(p => p.text)) {
    const before = joined.at(-1);
    if (before && comma && /^[^<@"]*<[^>]+>$/.test(p) && !/[@<"]/.test(before)) joined[joined.length - 1] = `${before}, ${p}`;
    else joined.push(p);
  }
  const unquote = (s: string) => { const m = /^"((?:[^"\\]|\\.)*)"$/s.exec(s); return m ? m[1]!.replace(/\\(.)/gs, '$1') : null; };
  return joined.flatMap(p => {
    const m = /^(.*?)<\s*(?:mailto:)?([^<>]*?)\s*>$/s.exec(p);
    if (m) return [{ name: (unquote(m[1]!.trim()) ?? m[1]!.trim().replace(/^["']|["']$/g, '').replace(/\\(.)/g, '$1')).trim(), address: m[2]! }];
    const whole = unquote(p); if (whole !== null) return whole.trim() ? [{ name: '', address: whole.trim() }] : [];
    const words = p.replace(/^mailto:/i, '').split(/\s+/);
    // Addresses separated only by spaces.
    if (words.length > 1 && words.every(w => w.includes('@'))) return words.map(address => ({ name: '', address }));
    return [{ name: '', address: p.replace(/^mailto:/i, '') }];
  });
}
