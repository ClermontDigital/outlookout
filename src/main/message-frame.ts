// Paging through the message on screen, and finding words in it.
import type { WebContents } from 'electron';

/** How long a message gets to answer. */
const PATIENCE = 5000;

/**
 * A message can't run scripts, and our own page can't see into it. Both stay exactly so: these few lines get in through
 * the browser's debugging interface, for as long as one call takes and in a world of their own, where nothing in the
 * message can reach them. What comes back is numbers, never anything from the message.
 */
async function inside<A extends unknown[], R>(contents: WebContents, id: number, code: (...args: A) => R, args: A): Promise<R | null> {
  const d = contents.debugger, shows = new RegExp(`^outlookout://mail/${Number(id)}(\\?|$)`);
  let frame = '', session = '', timer: NodeJS.Timeout | undefined;
  const found = (_e: unknown, method: string, p: { sessionId: string; targetInfo: { url: string; targetId: string } }) => { if (method === 'Target.attachedToTarget' && shows.test(p.targetInfo.url)) { session = p.sessionId; frame = p.targetInfo.targetId; } };
  try { d.attach('1.3'); } catch { return null; /* the developer tools are open, or the window is closing */ }
  // A message that is stuck, or went away at that very moment, never answers. The next call must not wait for it.
  const late = new Promise<never>((_r, no) => { timer = setTimeout(no, PATIENCE, new Error('no answer')); }), ask = (method: string, params: object, to?: string) => Promise.race([d.sendCommand(method, params, to), late]);
  try {
    d.on('message', found);
    await ask('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    if (!frame) return null;
    const world = await ask('Page.createIsolatedWorld', { frameId: frame, worldName: 'outlookout' }, session) as { executionContextId: number };
    const r = await ask('Runtime.evaluate', { contextId: world.executionContextId, returnByValue: true, expression: `(${code})(...${JSON.stringify(args)})` }, session) as { result: { value?: R }; exceptionDetails?: unknown };
    return r.exceptionDetails ? null : r.result.value ?? null;
  } catch { return null; /* the message made way for another one */ }
  finally { clearTimeout(timer); d.off('message', found); try { d.detach(); } catch { /* it went by itself */ } }
}
const turns = new WeakMap<WebContents, Promise<unknown>>();
/** One call at a time in each window. */
const run: typeof inside = (contents, ...rest) => {
  const next = (turns.get(contents) ?? Promise.resolve()).then(() => inside(contents, ...rest));
  turns.set(contents, next); return next;
};

// The two functions below are sent into the message as text, so they can't use anything from outside themselves. A picture
// or link called "body" takes the place of document.body, so what the page itself says is asked for by way of the prototypes.

function turn(pages: number): 'moved' | 'end' | null {
  const doc = <K extends 'readyState' | 'scrollingElement'>(k: K) => Object.getOwnPropertyDescriptor(Document.prototype, k)!.get!.call(document) as Document[K];
  if (doc('readyState') === 'loading' || !doc('scrollingElement')) return null;
  const was = scrollY;
  scrollBy({ top: pages * innerHeight * .9, behavior: 'instant' });
  return Math.abs(scrollY - was) >= 1 ? 'moved' : 'end';
}

function mark(words: string, nth: number): { count: number; at: number } | null {
  const MOST = 1000, doc = <K extends 'readyState'>(k: K) => Object.getOwnPropertyDescriptor(Document.prototype, k)!.get!.call(document) as Document[K];
  if (doc('readyState') === 'loading') return null;
  // Compared without capitals, accents, line breaks, curly quotes and characters nobody can see.
  const plain = (c: string) => /\s/.test(c) ? ' ' : /[\u00ad\u0300-\u036f\u200b-\u200d\u2060\ufeff]/.test(c) ? '' : /[‘’]/.test(c) ? "'" : /[“”]/.test(c) ? '"' : (/[\u00c0-\u024f\u1e00-\u1eff]/.test(c) ? c.normalize('NFD')[0]! : c).toLowerCase()[0]!;
  const wanted = words.split('').map(plain).join('').replace(/ +/g, ' ').trim();
  CSS.highlights.clear();
  if (!wanted) return { count: 0, at: -1 };

  let text = '', last: Element | null = null;
  const nodes: Text[] = [], from: number[] = [], offsets: number[] = [];
  const add = (c: string, node: number, offset: number) => { if (c === ' ' && /[ \n]$/.test(text)) return; text += c; from.push(node); offsets.push(offset); };
  const known = new Map<Element, { seen: boolean; block: Element }>(), up = (n: Node) => Object.getOwnPropertyDescriptor(Node.prototype, 'parentElement')!.get!.call(n) as Element | null;
  const about = (e: Element): { seen: boolean; block: Element } => {
    let k = known.get(e); if (k) return k;
    const over = up(e), inline = over && /^(inline|contents|ruby)/.test(getComputedStyle(e).display);
    k = { seen: Element.prototype.checkVisibility.call(e, { visibilityProperty: true, opacityProperty: true }), block: inline ? about(over).block : e };
    known.set(e, k); return k;
  };
  const walk = Document.prototype.createTreeWalker.call(document, document, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!(n instanceof Text)) { if ((n as Element).localName === 'br') add(' ', nodes.length - 1, 0); continue; }
    const over = up(n), k = over && about(over); if (!k?.seen) continue;
    // Words in two paragraphs, or in two cells of a table, aren't next to each other.
    if (k.block !== last) { last = k.block; if (text) add('\n', nodes.length - 1, 0); }
    const i = nodes.push(n) - 1;
    for (let o = 0; o < n.data.length; o++) { const c = plain(n.data[o]!); if (c) add(c, i, o); }
  }

  const all: Range[] = [];
  for (let i = text.indexOf(wanted); i >= 0 && all.length <= MOST; i = text.indexOf(wanted, i + wanted.length)) {
    const r = new Range(), end = i + wanted.length - 1;
    r.setStart(nodes[from[i]!]!, offsets[i]!); r.setEnd(nodes[from[end]!]!, offsets[end]! + 1);
    if ([...r.getClientRects()].some(b => b.width > 0 && b.height > 0)) all.push(r);
  }
  if (!all.length) return { count: 0, at: -1 };
  const at = ((nth % all.length) + all.length) % all.length, now = all[at]!;
  const sheet = new CSSStyleSheet(); sheet.replaceSync('::highlight(lk-find){background:#ffe066;color:#000}::highlight(lk-found){background:#ff9632;color:#000}');
  document.adoptedStyleSheets = [sheet];
  CSS.highlights.set('lk-find', new Highlight(...all)); const one = new Highlight(now); one.priority = 1; CSS.highlights.set('lk-found', one);
  const b = now.getBoundingClientRect(), room = Math.min(48, innerHeight / 4);
  if (b.top < room || b.bottom > innerHeight - room) scrollBy({ top: b.top - innerHeight / 3, behavior: 'instant' });
  if (b.left < 0 || b.right > innerWidth) scrollBy({ left: b.left - innerWidth / 3, behavior: 'instant' });
  return { count: all.length, at };
}

/** Moves the message up or down. "end" when it was already as far as it goes; null when that message isn't on screen yet. */
export const turnPage = (contents: WebContents, id: number, pages: number) => run(contents, id, turn, [Number(pages) || 0]);
/** Marks these words wherever they are in the message, and brings one of them into view. Without words, the marks go. */
export const findWords = (contents: WebContents, id: number, words: string, nth: number) => run(contents, id, mark, [String(words).slice(0, 500), Math.trunc(Number(nth)) || 0]);
