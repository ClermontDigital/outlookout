import type { Address, ContactGroup } from '../../shared/types.ts';

/** choices: a name that several people have, until somebody says who is meant. */
export interface Token extends Address { key: number; choices?: Address[] }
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

/** The groups a few typed letters may mean. */
export const groupsLike = (all: ContactGroup[], typed: string) => { const p = typed.trim().toLowerCase().replace(/\s+/g, ' '); return p ? all.filter(g => ` ${g.name.toLowerCase()}`.includes(` ${p}`)) : []; };
export const groupNamed = (all: ContactGroup[], typed: string) => groupsLike(all, typed).find(g => g.name.toLowerCase() === typed.trim().toLowerCase().replace(/\s+/g, ' '));

/** Split a typed or pasted list. Commas inside quotes or angle brackets don't separate people. */
export function parseList(text: string): Address[] {
  const parts: string[] = [];
  let cur = '', quoted = false, angle = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === '<') angle = true;
    else if (!quoted && c === '>') angle = false;
    if (c === '\n' || c === '\r' || (!quoted && !angle && (c === ',' || c === ';' || c === '\t'))) { parts.push(cur); cur = ''; quoted = angle = false; } else cur += c;
  }
  parts.push(cur);
  // "Doe, Jane <jane@x.com>" is one person: join a nameless piece to the bracketed address after it.
  const joined: string[] = [];
  for (const p of parts.map(s => s.trim()).filter(Boolean)) {
    const before = joined.at(-1);
    if (before && /^[^<@]*<[^>]+>$/.test(p) && !/[@<]/.test(before)) joined[joined.length - 1] = `${before}, ${p}`;
    else joined.push(p);
  }
  return joined.flatMap(p => {
    const m = /^(.*?)<\s*(?:mailto:)?([^<>]*?)\s*>$/s.exec(p);
    if (m) return [{ name: m[1]!.trim().replace(/^["']|["']$/g, '').replace(/\\(.)/g, '$1').trim(), address: m[2]! }];
    const words = p.replace(/^mailto:/i, '').split(/\s+/);
    // Addresses separated only by spaces.
    if (words.length > 1 && words.every(w => w.includes('@'))) return words.map(address => ({ name: '', address }));
    return [{ name: '', address: p.replace(/^mailto:/i, '') }];
  });
}
