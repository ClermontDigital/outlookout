import type { DraftAttachment } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { BLANK, BODY, inert } from './sanitize.ts';

/** Pictures inside a draft: shown from blob: addresses, saved as cid: references to an attachment. */
export class Pictures {
  private urls = new Map<string, string>();
  /** Every picture that has been in this message, so ones deleted from the text can be dropped on send. */
  readonly seen = new Set<string>();
  private draftId: number;
  constructor(draftId: number) { this.draftId = draftId; }

  add(cid: string, data: Uint8Array, mime: string) {
    const url = URL.createObjectURL(new Blob([data as BlobPart], { type: mime }));
    this.urls.set(cid, url); this.seen.add(cid);
    return url;
  }
  /** Turn our own blob: addresses back into cid: so copying a picture within the message keeps working. */
  toCid(html: string) {
    for (const [cid, url] of this.urls) html = html.replaceAll(url, `cid:${cid}`);
    return html;
  }
  /** Fill in placeholders left by clean(). */
  async show(root: ParentNode) {
    await Promise.all([...root.querySelectorAll<HTMLImageElement>('img[data-cid]')].map(async img => {
      const cid = img.dataset.cid!;
      this.seen.add(cid);
      if (img.src.startsWith('blob:')) return;
      if (!this.urls.has(cid)) {
        const part = await call('body.part', this.draftId, cid).catch(() => null);
        if (part && /^image\//i.test(part.mime) && !/svg/i.test(part.mime) && !this.urls.has(cid)) this.add(cid, part.data, part.mime);
      }
      const url = this.urls.get(cid);
      if (url) img.src = url; else img.alt ||= 'Picture not available';
    }));
  }
}

/** The editor's content as it should be stored and sent, wrapped so that it carries its default font. */
export function serialise(root: HTMLElement): string {
  const wrap = inert.createElement('div');
  wrap.id = BODY;
  wrap.style.fontFamily = root.style.fontFamily; wrap.style.fontSize = root.style.fontSize;
  wrap.append(...inert.importNode(root, true).childNodes);
  for (const img of wrap.querySelectorAll('img')) {
    const { cid, remote } = img.dataset, src = img.getAttribute('src');
    if (cid) img.setAttribute('src', `cid:${cid}`);
    else if (remote && /^https?:\/\//i.test(remote)) img.setAttribute('src', remote);
    else if (!src || src === BLANK || src.startsWith('blob:')) { img.remove(); continue; }
    img.removeAttribute('data-cid'); img.removeAttribute('data-remote');
  }
  // The hint about following links is only for this window.
  for (const a of wrap.querySelectorAll('a[title*="+click to follow"]')) a.removeAttribute('title');
  return wrap.outerHTML;
}

/** Attachments that belong in the attachment row: everything except pictures shown in the text. */
export const listed = (all: DraftAttachment[], pictures: Pictures) => all.filter(a => !a.cid || !pictures.seen.has(a.cid));
