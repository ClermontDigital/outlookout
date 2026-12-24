import DOMPurify from 'dompurify';

// Quoted mail, pasted content, signatures and saved drafts all come from outside. This page can talk to the
// mail engine, so nothing reaches the editor without going through clean() first.

const TAGS = 'a abbr address b bdi bdo big blockquote br caption center cite code col colgroup dd del dfn div dl dt em figcaption figure font h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp small span strike strong sub sup table tbody td tfoot th thead time tr tt u ul var wbr'.split(' ');
const ATTRS = 'href src alt title width height align valign bgcolor color face size border cellpadding cellspacing colspan rowspan style dir lang start type nowrap hspace vspace id'.split(' ');
const STYLES = /^(color|background-color|direction|display|float|clear|width|height|(min|max)-(width|height)|line-height|letter-spacing|word-spacing|white-space(-collapse)?|word-break|overflow-wrap|vertical-align|list-style-(type|position)|table-layout|box-sizing|caption-side|text-wrap-mode|(font|text|margin|padding|border)(-.*)?)$/;
/** Ids the engine and this editor use to find parts of a draft. Any other id is dropped. */
export const QUOTE = 'outlookout-quote', SIGNATURE = 'outlookout-signature', BODY = 'outlookout-body';
const IDS = new Set([QUOTE, SIGNATURE, BODY]);
/** Phone numbers and chats are for whoever gets the mail. Outlookout itself opens nothing but web pages and new messages, whatever is clicked: see openLink in main.ts. */
const LINK = /^(https?:\/\/|mailto:|tel:|sips?:)/i;
const PICTURE = /^(https?:\/\/|cid:|data:image\/(png|jpe?g|gif|webp|bmp);base64,)/i;
export const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const purify = DOMPurify(window);
/** A document that never loads pictures or runs anything. */
export const inert = document.implementation.createHTMLDocument('');

/** Keep only harmless declarations. Values that call anything but a colour function or calc() can load files. */
function cleanStyle(css: string) {
  const s = inert.createElement('span').style;
  s.cssText = css;
  for (const p of [...s]) {
    const v = s.getPropertyValue(p);
    if (!v || !STYLES.test(p) || /\b(?!(rgba?|hsla?|calc)\()[\w-]+\(/i.test(v)) s.removeProperty(p);
  }
  return s.cssText;
}

purify.addHook('uponSanitizeAttribute', (el, a) => {
  if (a.attrName === 'style') { a.attrValue = cleanStyle(a.attrValue); if (!a.attrValue) a.keepAttr = false; }
  else if (a.attrName === 'id') a.keepAttr = IDS.has(a.attrValue);
  else if (a.attrName === 'href') a.keepAttr = LINK.test(a.attrValue.trim());
  else if (a.attrName === 'src') a.keepAttr = el.nodeName === 'IMG' && PICTURE.test(a.attrValue.trim());
});
purify.addHook('afterSanitizeAttributes', el => {
  // Pictures on the web are kept for the recipient but never loaded here, so opening a draft can't be tracked.
  if (el.nodeName !== 'IMG') return;
  const src = el.getAttribute('src');
  if (!src) return;
  if (/^https?:/i.test(src)) { el.setAttribute('data-remote', src); el.setAttribute('src', BLANK); }
  else if (/^cid:/i.test(src)) { el.setAttribute('data-cid', src.slice(4)); el.setAttribute('src', BLANK); }
});

const CONFIG = { ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ATTRS, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, ALLOW_UNKNOWN_PROTOCOLS: false,
  // DOMPurify's own, without the ones we don't use, and with sip. It looks at every attribute, so what isn't an address has to pass; LINK and PICTURE look at those that are.
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|sips?|cid):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i };

/** Safe html as a string. Pictures held elsewhere come out as placeholders carrying data-cid or data-remote. */
export const clean = (html: string): string => purify.sanitize(inlineStyleSheets(html), CONFIG);

/** Copy rules from style blocks onto the elements they match, because the blocks themselves are removed. */
function inlineStyleSheets(html: string): string {
  if (!/<style/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const base = new Map<Element, CSSStyleDeclaration>();
  let budget = 40_000;
  for (const block of doc.querySelectorAll('style')) {
    const sheet = new CSSStyleSheet();
    try { sheet.replaceSync((block.textContent ?? '').replace(/^\s*<!--|-->\s*$/g, '')); } catch { continue; }
    for (const rule of sheet.cssRules) {
      if (!(rule instanceof CSSStyleRule)) continue;
      let hits: Element[] = [];
      try { hits = [...doc.body.querySelectorAll(rule.selectorText)]; } catch { continue; }
      for (const el of hits) {
        if ((budget -= rule.style.length) < 0) return doc.body.innerHTML;
        const s = base.get(el) ?? inert.createElement('span').style;
        base.set(el, s);
        for (const p of rule.style) if (STYLES.test(p)) s.setProperty(p, rule.style.getPropertyValue(p));
      }
    }
  }
  for (const [el, s] of base) el.setAttribute('style', `${s.cssText}${el.getAttribute('style') ?? ''}`);
  return doc.body.innerHTML;
}

/** Tidy html from Word, Excel or a web page, then clean it. */
export function cleanPaste(html: string): string {
  const doc = new DOMParser().parseFromString(html.replace(/<!--StartFragment-->|<!--EndFragment-->/g, ''), 'text/html');
  wordLists(doc);
  // Copied out of this editor: give web pictures back their address, which clean() then checks like any other.
  for (const i of doc.querySelectorAll('img[data-remote]')) i.setAttribute('src', i.getAttribute('data-remote')!);
  // Word relies on a style block for "no space between paragraphs".
  for (const p of doc.querySelectorAll<HTMLElement>('p[class^=Mso]')) if (!p.style.margin && !/margin/i.test(p.getAttribute('style') ?? '')) p.style.margin = '0';
  for (const e of doc.querySelectorAll('meta, title, link, script')) e.remove();
  return clean(doc.documentElement.outerHTML);
}

/** Word writes lists as paragraphs with the bullet typed in. Turn runs of them back into real lists. */
function wordLists(doc: Document) {
  const level = (p: Element) => Number(/mso-list:[^;"]*level(\d)/i.exec(p.getAttribute('style') ?? '')?.[1] ?? 0);
  let stack: Element[] = [], last: Element | null = null;
  for (const p of doc.querySelectorAll('p')) {
    const n = level(p);
    if (!n) continue;
    const marker = [...p.querySelectorAll('span')].find(s => /mso-list:\s*Ignore/i.test(s.getAttribute('style') ?? ''));
    const tag = /^\s*\(?[\da-z]{1,4}[.)]/i.test(marker?.textContent ?? '') ? 'ol' : 'ul';
    marker?.remove();
    if (!last || p.previousElementSibling !== last) stack = [];
    while (stack.length > n) stack.pop();
    while (stack.length < n) {
      const list = doc.createElement(tag), parent = stack.at(-1);
      if (parent) (parent.lastElementChild ?? parent).append(list); else { p.before(list); last = list; }
      stack.push(list);
    }
    const li = doc.createElement('li');
    li.append(...p.childNodes);
    stack.at(-1)!.append(li);
    p.remove();
  }
}
