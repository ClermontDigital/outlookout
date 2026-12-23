// Days are written down as days ('2027-03-09'), so that they stay the same day when the computer changes time zone.
const two = (n: number) => String(n).padStart(2, '0');
export const dayText = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
/** The moment that day starts here. */
export const dayStart = (s: string) => new Date(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10))).getTime();
