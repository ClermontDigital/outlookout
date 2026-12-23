import type { Address } from '../../shared/types.ts';

export interface Token extends Address { key: number }
let next = 1;
export const token = (a: Address): Token => ({ name: a.name, address: a.address, key: next++ });
export const plain = (t: Address): Address => ({ name: t.name, address: t.address });
export const isValid = (address: string) => /^[^\s@<>(),;:"[\]\\]{1,64}@([\p{L}\p{N}]([\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,63}$/u.test(address) && !/^\.|\.\.|\.@/.test(address);
export const same = (a: Address, b: Address) => a.address.toLowerCase() === b.address.toLowerCase();
export const display = (a: Address) => a.name && a.name !== a.address ? `${a.name} <${a.address}>` : a.address;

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
