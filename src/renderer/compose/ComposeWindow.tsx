import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ownAccounts } from '../../shared/accounts.ts';
import type { Account, Address, Draft, DraftAttachment, Importance, MessageDetail } from '../../shared/types.ts';
import { call, isMac, isWindows, mod, on, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, boot, openDialog, toast, useStore } from '../lib/store.ts';
import { findTheme } from '../lib/theme.ts';
import { Button, focusAfter, openMenu, type MenuItem } from '../lib/ui.tsx';
import { bytes, clock } from '../mail/format.ts';
import { Ribbon } from '../mail/Ribbon.tsx';
import { parse } from '../../shared/themes.ts';
import { canOpen } from '../../shared/unsafe.ts';
import { lookingUp, openQuestions, unseen } from '../people/lookup.tsx';
import { ask } from '../dialogs/ask.tsx';
import { DialogHost } from '../dialogs/DialogHost.tsx';
import { announceSend, askWhen } from '../dialogs/outbox.ts';
import { Toasts } from '../dialogs/Toasts.tsx';
import { display, isValid, readable, same, token, type Token } from './addresses.ts';
import { EmojiPicker, LinkDialog, TablePicker } from './insert.tsx';
import { listed, Pictures, serialise } from './pictures.ts';
import { addresses, RecipientField, type FieldHandle, type FieldName } from './RecipientField.tsx';
import { composeTabs, type RibbonActions } from './ribbon.ts';
import { newCid, NO_FORMAT, RichText, signatureGist, type Format } from './richtext.ts';
import '../styles/compose.css';

const MB = 1024 * 1024, WARN = 20 * MB, MOST = 150 * MB;
const FORGOT = /\b(attach(ed|ing|ment|ments)|enclosed)\b/i;

export default function ComposeWindow({ id }: { id: number }) {
  const ready = useStore(s => s.ready);
  const [draft, setDraft] = useState<Draft | null>(null), [source, setSource] = useState<MessageDetail | null>(null);
  const [failed, setFailed] = useState('');
  useEffect(() => {
    const load = async () => {
      const d = await call('compose.load', id);
      if (d.sourceId !== null && (d.mode === 'reply' || d.mode === 'replyAll')) setSource(await call('messages.get', d.sourceId).catch(() => null));
      return d;
    };
    // When the engine wasn't there yet, the draft is asked for once more after it is.
    const first = load(); first.catch(() => {});
    void boot().then(() => first).catch(load).then(setDraft, e => setFailed((e as Error).message));
  }, [id]);
  if (failed) return <div className="cw"><header className="cw-title"><span>Message</span></header><div className="cw-failed"><Icon name="error_circle" size={32} /><p>{failed}</p><Button onClick={() => window.close()}>Close</Button></div></div>;
  return ready && draft ? <Compose draft={draft} source={source} /> : null;
}

interface Fields { accountId: string; to: Token[]; cc: Token[]; bcc: Token[]; subject: string; importance: Importance; readReceipt: boolean }
type Panel = { kind: 'table' | 'emoji'; at: DOMRect } | { kind: 'link'; text: string; href: string } | null;

/** Imported mail belongs to this computer, which has no address to send from: use the account it was sent to, or the first one. Never a shared mailbox, unless it is there. */
function senderFor(d: Draft, source: MessageDetail | null, all: Account[]) {
  const able = all.filter(a => a.email), own = ownAccounts(able), got = [...source?.toList ?? [], ...source?.ccList ?? []];
  return (able.find(a => a.id === d.accountId) ?? own.find(a => got.some(x => same(x, { name: '', address: a.email }))) ?? own[0])?.id ?? d.accountId;
}

function Compose({ draft, source }: { draft: Draft; source: MessageDetail | null }) {
  const id = draft.id;
  const settings = useStore(s => s.settings), accounts = useStore(s => s.accounts);
  const [f, setFields] = useState<Fields>(() => ({ accountId: senderFor(draft, source, accounts), to: draft.to.map(token), cc: draft.cc.map(token), bcc: draft.bcc.map(token), subject: draft.subject, importance: draft.importance, readReceipt: draft.readReceipt }));
  const now = useRef(f);
  const [files, setFilesState] = useState(draft.attachments);
  const filesNow = useRef(files);
  const setFiles = (d: Draft) => { filesNow.current = d.attachments; setFilesState([...d.attachments]); };
  const [pictures] = useState(() => new Pictures(id));
  const [format, setFormat] = useState<Format>(NO_FORMAT);
  const [ink, setInk] = useState('#C00000'), [marker, setMarker] = useState('#FFFF00');
  const [flagged, setFlagged] = useState(false);
  const [showBcc, setShowBcc] = useState(draft.bcc.length > 0), [showFrom, setShowFrom] = useState(false);
  const [status, setStatus] = useState(''), [notice, setNotice] = useState(''), [sending, setSending] = useState(false), [adding, setAdding] = useState(0);
  const [panel, setPanel] = useState<Panel>(null), [dropping, setDropping] = useState(false);
  const theme = findTheme(settings), canDarken = Math.max(...parse(theme.colors.readingBg)) < 64;
  const [dark, setDark] = useState(() => localStorage.getItem('compose-paper') !== 'light');
  const page = useRef<HTMLDivElement>(null), text = useRef<RichText>(null!), picker = useRef<HTMLInputElement>(null), subject = useRef<HTMLInputElement>(null);
  const fields = { to: useRef<FieldHandle>(null), cc: useRef<FieldHandle>(null), bcc: useRef<FieldHandle>(null) };

  // ---- saving: one queue, so saves, attachments and sending always reach the engine in order ----
  const dirty = useRef(false), touched = useRef(false), done = useRef(false), timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(0);
  const queue = <T,>(job: () => Promise<T>): Promise<T> => { waiting.current++; const p = tail.current.then(job); tail.current = p.catch(() => {}).then(() => { waiting.current--; }); return p; };
  const html = () => serialise(page.current!);
  const save = async () => {
    clearTimeout(timer.current);
    if (!dirty.current || done.current) return;
    dirty.current = false;
    const v = now.current;
    try {
      const d = await call('compose.save', { id, accountId: v.accountId, mode: draft.mode, sourceId: draft.sourceId, to: addresses(v.to), cc: addresses(v.cc), bcc: addresses(v.bcc), subject: v.subject, html: html(), importance: v.importance, readReceipt: v.readReceipt });
      setStatus(`Draft saved ${clock(d.savedAt || Date.now())}`);
    } catch (e) {
      dirty.current = true; timer.current = setTimeout(() => void flush().catch(() => {}), 5000);
      setStatus('Not saved yet. Trying again in a moment.');
      throw e;
    }
  };
  const flush = () => queue(save);
  // Files still being read from the disk aren't in the queue yet; sending and closing wait for them.
  const arriving = useRef(new Set<Promise<unknown>>());
  const track = (job: Promise<unknown>) => { arriving.current.add(job); void job.finally(() => arriving.current.delete(job)).catch(() => {}); };
  const arrived = async () => { while (arriving.current.size) await Promise.allSettled([...arriving.current]); };
  const touch = () => {
    dirty.current = touched.current = true;
    clearTimeout(timer.current); timer.current = setTimeout(() => void flush().catch(() => {}), 1500);
  };
  /** Each account signs in its own way. A signature the person changed, took out or wrote themselves is left alone. */
  const signFor = (from: string, to: string, quiet?: boolean) => {
    const { signatures, signatureFor } = settings, of = (a: string) => signatures.find(s => s.id === signatureFor[a]?.[draft.mode === 'new' ? 'new' : 'reply'])?.html ?? null;
    const was = of(from), next = of(to), now = text.current.signature(), is = (html: string | null) => html !== null && signatureGist(html) === now;
    if (was !== next && (now === null ? was === null : is(was) || (next && signatures.some(s => is(s.html))))) text.current.setSignature(next, quiet);
  };
  const update = (patch: Partial<Fields>) => { now.current = { ...now.current, ...patch }; setFields(now.current); setNotice(''); touch(); };

  // ---- closing ----
  const mine = () => !!(text.current.ownText() || text.current.hasOwnPictures() || listed(filesNow.current, pictures).length > (draft.mode === 'forward' ? listed(draft.attachments, pictures).length : 0) || (draft.mode === 'new' && (now.current.subject || now.current.to.length || now.current.cc.length || now.current.bcc.length)));
  // Chromium ignores a close that comes straight after one was held back, so ask until it happens.
  const leave = () => { done.current = true; clearTimeout(timer.current); window.close(); setInterval(() => window.close(), 120); };
  const settled = () => !dirty.current && !waiting.current && !arriving.current.size && (touched.current || !!draft.savedAt) && !Object.values(fields).some(r => r.current?.pending());
  const finish = async () => {
    await Promise.all(Object.values(fields).map(r => r.current?.commit()));
    await arrived();
    // A new message nobody touched leaves nothing behind, as in Outlook.
    if (!touched.current && !draft.savedAt) { await call('compose.discard', id).catch(() => {}); leave(); return; }
    try { await flush(); leave(); }
    catch (e) {
      const a = await ask({ title: 'Your last changes aren’t saved', text: `${(e as Error).message} You can keep the window open and copy your text somewhere safe.`, buttons: [{ id: 'retry', label: 'Try again', primary: true }, { id: 'stay', label: 'Keep open' }, { id: 'lose', label: 'Close anyway', danger: true }] });
      if (a === 'retry') void finish(); else if (a === 'lose') leave();
    }
  };
  const discard = async () => {
    if ((touched.current || draft.savedAt) && mine() && await ask({ title: 'Discard this message?', text: 'The draft and anything attached to it will be deleted.', buttons: [{ id: 'keep', label: 'Keep writing' }, { id: 'yes', label: 'Discard', danger: true }] }) !== 'yes') return;
    done.current = true;
    await queue(() => call('compose.discard', id)).then(leave, e => { done.current = false; toast((e as Error).message, { error: true }); });
  };

  // ---- attachments and pictures ----
  const attachFiles = async (list: File[]) => {
    for (const file of list) {
      if (file.size > MOST) { toast(`${file.name} is ${bytes(file.size)}, which is too big to email. Share a link to it instead.`, { error: true }); continue; }
      setAdding(n => n + 1); touched.current = true;
      try {
        const data = await file.arrayBuffer().catch(() => { throw new Error('If it’s a folder, compress it into a zip file first.'); });
        setFiles(await queue(() => call('compose.attach', id, [{ name: file.name, mime: file.type || 'application/octet-stream', data: new Uint8Array(data) }])));
      } catch (e) { toast(`${file.name} couldn’t be attached. ${(e as Error).message}`, { error: true }); }
      finally { setAdding(n => n - 1); }
    }
  };
  const embed = (cid: string, file: File) => {
    track(file.arrayBuffer().then(b => queue(() => call('compose.attach', id, [{ name: file.name, mime: file.type, data: new Uint8Array(b), cid }]))).then(setFiles, e => {
      page.current?.querySelector(`img[data-cid="${cid}"]`)?.remove();
      toast(`The picture couldn’t be added. ${(e as Error).message}`, { error: true });
    }));
    touch();
  };
  const placePictures = async (list: File[]) => {
    for (const file of list) {
      const cid = newCid(), url = pictures.add(cid, new Uint8Array(await file.arrayBuffer()), file.type), img = new Image();
      img.src = url;
      try { await img.decode(); } catch { track(attachFiles([file])); continue; }
      const name = /^image\.\w+$/.test(file.name) ? `image${String(pictures.seen.size).padStart(3, '0')}.${file.name.split('.').pop()}` : file.name;
      text.current.insertPicture(url, cid, Math.min(img.naturalWidth, 640), '');
      embed(cid, new File([file], name, { type: file.type }));
    }
  };
  const takeFiles = (list: File[], inText: boolean) => {
    const show = (x: File) => inText && /^image\/(png|jpeg|gif|webp|bmp)$/.test(x.type);
    track(placePictures(list.filter(show))); track(attachFiles(list.filter(x => !show(x))));
  };
  const pick = async (kind: 'attach' | 'image') => {
    const got = await attempt(call('host.pickFiles', kind));
    if (got?.length) takeFiles(got.map(g => new File([g.data! as BlobPart], g.name, { type: g.mime })), kind === 'image');
  };
  const fileList = useRef<HTMLUListElement>(null);
  const detach = async (a: DraftAttachment) => {
    const d = await attempt(queue(() => call('compose.detach', id, a.id))); if (!d) return;
    const all = [...fileList.current?.children ?? []], at = all.findIndex(li => li.contains(document.activeElement));
    if (at < 0) { setFiles(d); return; }
    focusAfter(() => setFiles(d), () => { const left = fileList.current?.querySelectorAll<HTMLElement>('.cw-file'); return left?.[Math.min(at, left.length - 1)] ?? page.current; });
  };
  const openFile = (a: DraftAttachment, el: Element) => { if (canOpen(a.name)) void attempt(call('host.openAttached', id, a.id)); else openMenu(el, fileMenuFor(a)); };
  const fileMenuFor = (a: DraftAttachment): MenuItem[] => [
    { label: 'Open', icon: 'open', disabled: !canOpen(a.name), run: () => void attempt(call('host.openAttached', id, a.id)) },
    { label: 'Save as…', icon: 'save', run: () => void attempt(call('host.saveAttached', id, a.id)).then(p => { if (p) toast(`Saved to ${p}`); }) },
    'separator', { label: 'Remove', icon: 'delete', shortcut: isMac ? '⌫' : 'Delete', run: () => void detach(a) },
  ];

  // ---- recipients ----
  const move = (key: number, to: FieldName, before?: number) => {
    const v = now.current, all = [...v.to, ...v.cc, ...v.bcc], t = all.find(x => x.key === key);
    if (!t || key === before) return;
    const without = { to: v.to.filter(x => x !== t), cc: v.cc.filter(x => x !== t), bcc: v.bcc.filter(x => x !== t) };
    const i = before === undefined ? -1 : without[to].findIndex(x => x.key === before);
    without[to].splice(i < 0 ? without[to].length : i, 0, t);
    if (to === 'bcc') setShowBcc(true);
    update(without);
  };
  const learn = (key: number, typed: string | null, what: Address[] | Partial<Token>, guess?: Token['guess']) => {
    const v = now.current, name = (['to', 'cc', 'bcc'] as const).find(n => v[n].some(t => t.key === key && (typed === null || t.address === typed))); if (!name) return;
    update({ [name]: v[name].flatMap(t => t.key !== key ? [t] : Array.isArray(what) ? what.filter(a => !v[name].some(b => b.key !== key && same(b, a))).map((a, i) => ({ ...token(a), guess, ...i ? {} : { key } })) : [{ ...t, ...what }]) });
  };
  const choose = (field: FieldName) => {
    void Promise.all(Object.values(fields).map(r => r.current?.commit())).then(() => openDialog('recipients', {
      field, to: addresses(now.current.to), cc: addresses(now.current.cc), bcc: addresses(now.current.bcc),
onDone: (r: Record<FieldName, Address[]>) => {
        // Whoever was there already stays as they were, with what is known about them.
        const were = [...now.current.to, ...now.current.cc, ...now.current.bcc], back = (a: Address) => { const i = were.findIndex(t => t.name === a.name && t.address === a.address); return i < 0 ? token(a) : were.splice(i, 1)[0]!; };
        if (r.bcc.length) setShowBcc(true); update({ to: r.to.map(back), cc: r.cc.map(back), bcc: r.bcc.map(back) });
        for (const f of Object.values(fields)) void f.current?.commit(true);
      },
    }));
  };

  // ---- sending ----
  const busy = useRef(false);
  const send = async (later = false) => {
    if (busy.current) return;
    busy.current = true;
    try {
      if (!await ready()) return;
      const at = later ? await askWhen() : undefined;
      if (at !== null) await deliver(at);
    } finally { busy.current = false; }
  };
  /** Whether the message can go as it is. Asks about what looks forgotten. */
  const asking = useRef(false);
  useEffect(() => { if (notice && asking.current) { asking.current = false; document.querySelector<HTMLElement>('.cw-token.many')?.focus(); } }, [notice]); // once the name is there to be clicked
  const ready = async (): Promise<boolean> => {
    await arrived();
    setNotice('');
    const since = Date.now(), all = Object.values(fields).flatMap(r => r.current ?? []), CHECKING = 'Checking names…', slow = setTimeout(() => setStatus(CHECKING), 250);
    await Promise.all(all.map(f => f.commit(true)));
    for (let more; (more = lookingUp());) await more;
    clearTimeout(slow); setStatus(s => s === CHECKING ? '' : s); if (done.current) return false; // closed meanwhile
    // Somebody is writing in there again. Half an address can be another one, so what it is so far isn't taken.
    const writing = all.find(f => f.pending()); if (writing) { setNotice('You were changing who this goes to while names were being checked. Finish that, then send again.'); writing.focus(); return false; }
    const v = now.current, people = [...v.to, ...v.cc, ...v.bcc], open = people.filter(p => !isValid(p.address)), typed = (some: Token[]) => some.map(display), guessed = people.filter(p => unseen(p.guess, since));
    const told = openQuestions({ unknown: typed(open.filter(p => !p.choices)), several: typed(open.filter(p => p.choices && p.choices.length > 1)), unclear: typed(open.filter(p => p.choices?.length === 1)), guessed }, 'then send again.');
    if (told) {
      // They have been told about those now, so sending again is a yes.
      if (guessed.length) { const known = (l: Token[]) => l.map(t => guessed.includes(t) ? { ...t, guess: undefined } : t); update({ to: known(v.to), cc: known(v.cc), bcc: known(v.bcc) }); }
      asking.current = true; setNotice(told);
      return false;
    }
    if (!people.length) { setNotice('Add at least one person to To, Cc or Bcc, then send again.'); fields.to.current?.focus(); return false; }
    // Not sending is what Enter does: it can be put right, and mail that has gone can't.
    const no = { id: 'no', label: 'Don’t send', primary: true } as const, sure = async (title: string, body: string, yes: string) => await ask({ title, text: body, buttons: [{ id: 'yes', label: yes }, no] }) === 'yes';
    if (!v.subject.trim() && !await sure('Send without a subject?', 'This message has no subject, so it’s harder for people to find and more likely to be treated as junk.', 'Send anyway')) { subject.current?.focus(); return false; }
    if (FORGOT.test(`${v.subject && draft.mode === 'new' ? v.subject : ''}\n${text.current.ownText()}`) && !listed(filesNow.current, pictures).length && !text.current.hasOwnPictures()) {
      const a = await ask({ title: 'Did you forget an attachment?', text: 'Your message mentions an attachment, but nothing is attached.', buttons: [{ id: 'yes', label: 'Send without it' }, { id: 'attach', label: 'Attach a file…' }, no] });
      if (a === 'attach') void pick('attach');
      if (a !== 'yes') return false;
    }
    return !(draft.mode === 'replyAll' && people.length > 25) || await sure(`Reply to all ${people.length} people?`, 'Everyone on this list will get your reply.', 'Send to everyone');
  };
  const deliver = async (at?: number) => {
    setSending(true);
    try {
      // Pictures deleted from the text shouldn't travel along as hidden attachments.
      dirty.current = true; await flush();
      const body = html();
      for (const a of filesNow.current) if (a.cid && pictures.seen.has(a.cid) && !body.includes(`cid:${a.cid}`)) setFiles(await queue(() => call('compose.detach', id, a.id)));
      const r = await queue(() => call('compose.send', id, at));
      announceSend({ ...r, subject: now.current.subject, later: at !== undefined });
      leave();
    } catch (e) { setSending(false); setNotice(`The message wasn’t sent. ${(e as Error).message}`); }
  };

  // Listeners outlive a render; this always points at the current functions.
  const act = useRef({ flush, finish, settled, send, takeFiles, embed, touch }); act.current = { flush, finish, settled, send, takeFiles, embed, touch };

  useEffect(() => {
    const el = page.current!;
    el.style.fontFamily = settings.replyFont; el.style.fontSize = `${settings.replySize}pt`;
    const rt = new RichText(el, pictures, { change: () => act.current.touch(), format: setFormat, files: l => act.current.takeFiles(l, true), embed: (c, x) => act.current.embed(c, x), askLink: () => askLink() });
    text.current = rt; rt.load(draft.html); if (!draft.savedAt) signFor(draft.accountId, now.current.accountId, true); touched.current = false; setFiles(draft);
    if (draft.to.length || draft.mode === 'reply' || draft.mode === 'replyAll') rt.focusStart(); else fields.to.current?.focus();
    void call('messages.get', id).then(m => setFlagged(m?.flag === 1)).catch(() => {});
    return () => rt.destroy();
  }, []);
  useEffect(() => {
    const quiet = () => void act.current.flush().catch(() => {});
    const before = (e: BeforeUnloadEvent) => { if (done.current || act.current.settled()) return; e.preventDefault(); void act.current.finish(); };
    const last = () => { if (!done.current) quiet(); };
    const keys = (e: KeyboardEvent) => {
      if ((mod(e) && e.key === 'Enter') || (!isMac && e.altKey && !e.ctrlKey && e.code === 'KeyS')) { e.preventDefault(); e.stopPropagation(); void act.current.send(); }
      else if (mod(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); void act.current.flush().catch(() => {}); }
      else if (isWindows && e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'w') { e.preventDefault(); window.close(); }
    };
    const paste = (e: ClipboardEvent) => { const l = [...e.clipboardData?.files ?? []]; if (l.length && !e.defaultPrevented && !e.clipboardData!.getData('text/html')) { e.preventDefault(); act.current.takeFiles(l, false); } };
    const stop = new AbortController(), o = { signal: stop.signal };
    addEventListener('blur', quiet, o); addEventListener('visibilitychange', quiet, o); addEventListener('beforeunload', before, o); addEventListener('pagehide', last, o); addEventListener('keydown', keys, { ...o, capture: true }); addEventListener('paste', paste, o);
    const off = on('command', e => {
      if (e.command === 'new-mail') void attempt(call('host.compose', { mode: 'new' }));
      else if (e.command === 'options') openDialog('options'); else if (e.command === 'sync') void attempt(call('sync.now'));
      else if (e.command === 'print') void act.current.flush().then(() => call('host.print', id)).catch(() => {});
    });
    return () => { stop.abort(); off(); };
  }, []);
  // Attachments and notices come and go above the text; the line being written stays where it is.
  const above = useRef<number>(undefined), scrolled = page.current?.scrollTop ?? 0;
  useLayoutEffect(() => { const y = page.current!.offsetTop, by = y - (above.current ?? y); above.current = y; if (by) text.current.hold(by, scrolled); });
  const title = `${f.subject || 'Untitled'} - Message (HTML)`;
  useEffect(() => { document.title = title; }, [title]);

  const senders = accounts.filter(a => a.email || a.id === f.accountId), manyFrom = senders.length > 1 || showFrom;
  const askLink = () => setPanel({ kind: 'link', text: text.current.linkText(), href: text.current.link()?.getAttribute('href') ?? '' });
  const closePanel = () => { setPanel(null); requestAnimationFrame(() => text.current.restore()); };
  const actions: RibbonActions = {
    text: () => text.current,
    clip: a => { if (!(document.activeElement instanceof HTMLInputElement)) text.current.restore(); void attempt(call('host.edit', a)); },
    attach: () => void pick('attach'), picture: () => void pick('image'), link: askLink,
    table: el => setPanel({ kind: 'table', at: el.getBoundingClientRect() }), emoji: el => setPanel({ kind: 'emoji', at: el.getBoundingClientRect() }),
    signature: h => text.current.setSignature(h), editSignatures: () => openDialog('options', { tab: 'compose' }),
    ink: c => { setInk(c); text.current.exec('foreColor', c); }, marker: c => { if (c) setMarker(c); text.current.exec('hiliteColor', c ?? 'transparent'); }, moreInk: () => picker.current?.click(),
    importance: importance => update({ importance }), receipt: () => update({ readReceipt: !now.current.readReceipt }),
    flag: () => { setFlagged(!flagged); void attempt(call('messages.setFlag', [id], flagged ? 0 : 1)); },
    bcc: () => { if (!showBcc || !f.bcc.length) setShowBcc(!showBcc); }, from: () => setShowFrom(!showFrom),
    paper: () => { localStorage.setItem('compose-paper', dark ? 'light' : 'dark'); setDark(!dark); },
    later: () => void send(true), save: () => { dirty.current = touched.current = true; void flush().catch(() => {}); }, discard: () => void discard(),
  };
  const tabs = useMemo(() => composeTabs({ format, ink, marker, importance: f.importance, readReceipt: f.readReceipt, flagged, bcc: showBcc, from: manyFrom, signatures: settings.signatures, darkPaper: canDarken ? dark : null, row: settings.ribbon === 'simplified' }, actions),
    [format, ink, marker, f.importance, f.readReceipt, f.bcc.length, flagged, showBcc, manyFrom, settings.signatures, canDarken, dark, settings.ribbon]);

  const sendItems: MenuItem[] = [{ label: 'Send', icon: 'send', shortcut: isMac ? '⌘↩' : 'Ctrl+Enter', run: () => void send() }, { label: 'Send later…', icon: 'mail_clock', run: () => void send(true) }];
  const fileMenu = () => {
    const r = document.querySelector('.ribbon-tab.file')!.getBoundingClientRect();
    openMenu({ x: r.left, y: r.bottom }, [
      { label: 'Save', icon: 'save', shortcut: shortcut('Ctrl+S'), run: actions.save }, ...sendItems, { label: 'Attach file…', icon: 'attach', run: actions.attach },
      { label: 'Print…', icon: 'print', run: () => { dirty.current = touched.current = true; void attempt(flush().then(() => call('host.print', id))); } }, 'separator',
      { label: 'Options…', icon: 'settings', run: () => openDialog('options') }, 'separator', { label: 'Discard', icon: 'delete', danger: true, run: () => void discard() }, { label: 'Close', icon: 'dismiss', run: () => window.close() },
    ]);
  };
  const row = listed(files, pictures), total = files.reduce((n, a) => n + a.size, 0);
  // A message can ask for its replies to go somewhere else. Usual for lists and shops, and also how people get tricked, so say where.
  const everyone = [...f.to, ...f.cc, ...f.bcc], isSender = (a: Address) => same(a, { name: '', address: source!.fromAddr });
  const elsewhere = source ? everyone.filter(a => !isSender(a) && source.replyTo.some(r => same(r, a))).map(a => readable(a.address)) : [];
  const account = accounts.find(a => a.id === f.accountId);
  const field = (name: FieldName, next: () => void) => <RecipientField ref={fields[name]} name={name} tokens={f[name]} now={now} onLearn={learn} onChange={t => update({ [name]: t })} onMove={move} onPick={() => choose(name)} onNext={next} />;
  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');

  return <div className="cw" onDragEnter={e => { if (hasFiles(e)) setDropping(true); }} onDragOver={e => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
    onDragLeave={e => { if (!e.relatedTarget) setDropping(false); }}
    onDrop={e => { setDropping(false); if (!hasFiles(e)) return; e.preventDefault(); const inText = page.current!.contains(e.target as Node); if (inText) text.current.caretAt(e.clientX, e.clientY); takeFiles([...e.dataTransfer.files], inText); }}>
    <header className={`cw-title${isMac ? ' mac' : ''}`}><span>{title}</span></header>
    <Ribbon tabs={tabs} onFile={fileMenu} />
    <main className="cw-card" inert={sending}>
      {f.importance !== 1 && <div className="cw-notice"><Icon name={f.importance === 2 ? 'important' : 'arrow_down'} size={16} /><span>This message will be sent with {f.importance === 2 ? 'high' : 'low'} importance.</span></div>}
      <div className="cw-head">
        <div className="cw-sends"><button type="button" className="cw-send" onClick={() => void send()} disabled={sending} title={`Send (${isMac ? '⌘↩' : 'Ctrl+Enter or Alt+S'})`}><Icon name="send" size={26} /><span>Send</span></button>
          <button type="button" className="cw-later" aria-label="More ways to send" title="More ways to send" aria-haspopup="menu" disabled={sending} onClick={e => openMenu(e.currentTarget.parentElement!, sendItems)}><Icon name="chevron_down" size={12} /></button></div>
        <div className="cw-fields">
          {manyFrom && <div className="cw-row"><span className="cw-label flat" id="from">From</span><select aria-labelledby="from" className="bare" value={f.accountId} onChange={e => { signFor(f.accountId, e.target.value); update({ accountId: e.target.value }); }}>{senders.map(a => <option key={a.id} value={a.id}>{a.name && a.email && a.name !== a.email ? `${a.name} <${a.email}>` : a.email || a.name}</option>)}</select></div>}
          {field('to', () => fields.cc.current?.focus())}
          {field('cc', () => (showBcc ? fields.bcc.current?.focus() : subject.current?.focus()))}
          {showBcc && field('bcc', () => subject.current?.focus())}
          <div className="cw-row"><label className="cw-label flat" htmlFor="subject">Subject</label><input ref={subject} id="subject" dir="auto" className="bare subject" value={f.subject} spellCheck onChange={e => update({ subject: e.target.value })} onKeyDown={e => { if (e.key === 'Enter' && !mod(e)) { e.preventDefault(); text.current.restore(); } }} /></div>
        </div>
      </div>
      {elsewhere.length > 0 && <div className="cw-notice" role="status"><Icon name="info" size={16} /><span>Replies to this message go to {elsewhere.slice(0, 3).join(', ')}{elsewhere.length > 3 ? ` and ${elsewhere.length - 3} more` : ''}, {everyone.some(isSender) ? 'as well as' : 'not'} to the sender.</span></div>}
      {notice && <div className="cw-notice bad" role="alert"><Icon name="error_circle" size={16} /><span>{notice}</span><button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setNotice('')}><Icon name="dismiss" size={14} /></button></div>}
      {total > WARN && <div className="cw-notice" role="status"><Icon name="warning" size={16} /><span>The attachments add up to {bytes(total)}. Many mail systems refuse messages over 20–25 MB, so it may come back.</span></div>}
      {(row.length > 0 || adding > 0) && <ul className="cw-files" aria-label="Attachments" ref={fileList}>
        {row.map(a => <li key={a.id} className={draft.attachments.some(x => x.id === a.id) ? 'there' : undefined} onContextMenu={e => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, fileMenuFor(a)); }}>
          {/* A click only selects, so that it takes a real double click to start another program. Enter and screen readers come without a mouse click. */}
          <button type="button" className="cw-file" title={`${a.name} (${bytes(a.size)})\n${canOpen(a.name) ? 'Double-click to open' : 'This type of file could be unsafe, so it can’t be opened from here'}`} onClick={e => { if (!e.detail) openFile(a, e.currentTarget); }} onDoubleClick={e => openFile(a, e.currentTarget)}
            onKeyDown={e => { if ((e.key === 'Delete' || e.key === 'Backspace') && !mod(e)) { e.preventDefault(); void detach(a); } }}>
            <Icon className={canOpen(a.name) ? undefined : 'unsafe'} name={!canOpen(a.name) ? 'shield' : /^image\//.test(a.mime) ? 'image' : /pdf/.test(a.mime) ? 'document_pdf' : /message/.test(a.mime) ? 'mail' : 'document'} size={24} /><span><b>{a.name}</b><small>{bytes(a.size)}</small></span></button>
          <button type="button" className="icon-btn" aria-label={`Remove ${a.name}`} onClick={() => void detach(a)}><Icon name="dismiss" size={14} /></button></li>)}
        {adding > 0 && <li className="busy" role="status"><span>Adding {adding === 1 ? 'a file' : `${adding} files`}…</span></li>}
      </ul>}
      <div ref={page} className={`cw-page selectable${canDarken && dark ? ' dark' : ''}`} contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label="Message" spellCheck data-pane="editor" />
      {dropping && <div className="cw-drop"><Icon name="attach" size={28} /><b>Drop to attach</b><span>Pictures dropped on the text go into the message</span></div>}
    </main>
    <footer className="cw-status"><span role="status">{sending ? 'Sending…' : status}</span><span>{account?.email}</span></footer>
    <input ref={picker} type="color" className="sr" tabIndex={-1} aria-hidden="true" defaultValue={ink} onChange={e => actions.ink(e.target.value)} />
    {panel?.kind === 'table' && <TablePicker at={panel.at} onClose={closePanel} onPick={(r, c) => { setPanel(null); text.current.insertTable(r, c); }} />}
    {panel?.kind === 'emoji' && <EmojiPicker at={panel.at} onClose={closePanel} onPick={c => { setPanel(null); text.current.exec('insertText', c); }} />}
    {panel?.kind === 'link' && <LinkDialog text={panel.text} href={panel.href} onClose={closePanel} onSave={(t, h) => { setPanel(null); requestAnimationFrame(() => text.current.setLink(t, h)); }} onRemove={panel.href ? () => { setPanel(null); requestAnimationFrame(() => text.current.unlink()); } : undefined} />}
    <Toasts /><DialogHost />
  </div>;
}
