import { deflateSync } from 'node:zlib';
import type { Address, FlagState } from '../shared/types.ts';
import * as C from './demo-content.ts';
import { buildMime, mailbox, mailboxes, mailDate, type FilePart } from './importers/build.ts';
import { saveBatch, type Incoming, type Meta } from './importers/save.ts';
import { htmlToText } from './mime.ts';
import type { MailStore } from './store/mailstore.ts';
import { localZone } from './timezones.ts';

const DAY = 86_400_000, MIN = 60_000;
const tick = () => new Promise<void>(r => setImmediate(r));
/** Repeatable "random" numbers, so the sample mailbox is the same every time. */
function dice(seed: number) {
  const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  return { next, int: (a: number, b: number) => a + Math.floor(next() * (b - a + 1)), pick: <X>(a: readonly X[]): X => a[Math.floor(next() * a.length)]!, chance: (p: number) => next() < p };
}

// ---- pictures and PDFs, made here so the app ships no sample files ------------------------------
const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function png(w: number, h: number, at: (x: number, y: number) => number[]): Buffer {
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0, o = 0; y < h; y++) { o++; for (let x = 0; x < w; x++) for (const c of at(x, y)) rows[o++] = Math.max(0, Math.min(255, c)); }
  const chunk = (type: string, data: Buffer) => {
    const b = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(b.length + 8); let c = 0xffffffff;
    for (const x of b) c = CRC[(c ^ x) & 255]! ^ (c >>> 8);
    out.writeUInt32BE(data.length); b.copy(out, 4); out.writeUInt32BE((c ^ 0xffffffff) >>> 0, b.length + 4);
    return out;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i]! - v) * Math.max(0, Math.min(1, t)));
/** Hills in morning fog. */
function hills(w: number, h: number, seed: number, sky: number[][], land: number[][]) {
  const ridge = (x: number, i: number) => h * (0.42 + i * 0.13) + Math.sin(x / w * (5 + i * 2) + seed + i * 2.1) * h * 0.07 + Math.sin(x / w * (13 + i * 5) + seed * 3 + i) * h * 0.025;
  return png(w, h, (x, y) => {
    let c = mix(sky[0]!, sky[1]!, y / h / 0.6);
    const sun = Math.hypot(x - w * 0.72, y - h * 0.3); c = mix(c, [255, 246, 220], 1 - Math.max(0, (sun - h * 0.075) / 1.5)); c = mix(c, [255, 240, 205], 0.5 * (1 - sun / (h * 0.5)));
    for (let i = 0; i < 4; i++) { const d = y - ridge(x, i); if (d > -1) c = mix(c, mix(mix(land[0]!, land[1]!, i / 3), [236, 236, 230], Math.max(0, 0.5 - i * 0.13) * Math.min(1, d / (h * 0.2))), d + 1); }
    return c;
  });
}
/** A contour plan with a boundary and corner marks. */
function contours(w: number, h: number) {
  const peaks = [[0.3, 0.35, 0.22, 9], [0.7, 0.6, 0.28, 11], [0.85, 0.15, 0.16, 5], [0.12, 0.85, 0.2, 6]] as const;
  const height = (x: number, y: number) => peaks.reduce((z, [px, py, r, k]) => z + k * Math.exp(-(((x / w - px) ** 2) + ((y / h - py) * h / w) ** 2) / (r * r)), 0) + x / w * 3;
  const lot = [[0.16, 0.2], [0.86, 0.12], [0.92, 0.74], [0.5, 0.9], [0.14, 0.78]].map(([x, y]) => [x! * w, y! * h] as const);
  const edge = (x: number, y: number) => Math.min(...lot.map((a, i) => { const b = lot[(i + 1) % lot.length]!, dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy))); return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy); }));
  return png(w, h, (x, y) => {
    const z = height(x, y), slope = Math.hypot(height(x + 1, y) - z, height(x, y + 1) - z) || 1e-6, line = (every: number, wide: number) => 1 - (Math.abs(z / every - Math.round(z / every)) * every / slope - wide);
    let c = mix([250, 249, 244], [232, 240, 226], z / 14);
    c = mix(c, [176, 150, 116], line(0.5, 0.1) * 0.75); c = mix(c, [136, 100, 62], line(2.5, 0.6));
    c = mix(c, [196, 43, 28], 1.9 - edge(x, y));
    const corner = Math.min(...lot.map(p => Math.hypot(x - p[0], y - p[1])));
    if (corner < 7) c = mix(corner < 4 ? [255, 255, 255] : [196, 43, 28], c, corner - 6);
    return x < 2 || y < 2 || x >= w - 2 || y >= h - 2 ? [90, 98, 104] : c;
  });
}
/** A one-page A4 PDF. Lines are [x, y from the top, size, text, bold]. */
export function pdf(lines: [x: number, y: number, size: number, text: string, bold?: boolean][], rules: number[] = []): Buffer {
  const safe = (s: string) => s.replace(/[^\x20-\x7e]/g, '-').replace(/[\\()]/g, '\\$&');
  const draw = ['0.12 0.35 0.29 rg 0 822 595 20 re f 0 g', ...rules.map(y => `0.8 G 50 ${842 - y} m 545 ${842 - y} l S`), ...lines.map(([x, y, size, text, bold]) => `BT /F${bold ? 2 : 1} ${size} Tf ${x} ${842 - y} Td (${safe(text)}) Tj ET`)].join('\n');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>',
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'];
  let out = '%PDF-1.4\n'; const at = objects.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; }), xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(p => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const money = (n: number) => `$${n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
const longDate = (t: number) => new Date(t).toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' });
function invoice(from: string, number: string, at: number, items: [string, number][]): Buffer {
  const sum = items.reduce((n, i) => n + i[1], 0), foot = 330 + items.length * 26;
  return pdf([[50, 80, 22, from, true], [50, 104, 10, 'ABN 00 000 000 000'], [400, 80, 16, 'TAX INVOICE', true], [400, 104, 10, `Number: ${number}`], [400, 120, 10, `Date: ${longDate(at)}`], [400, 136, 10, `Due: ${longDate(at + 14 * DAY)}`],
    [50, 180, 10, 'Bill to', true], [50, 196, 10, 'Harrow & Finch Surveyors'], [50, 211, 10, '12 Mill Street, Corrigal'], [50, 290, 10, 'Description', true], [460, 290, 10, 'Amount', true],
    ...items.map(([d, n], i): [number, number, number, string] => [50, 320 + i * 26, 11, d]), ...items.map(([, n], i): [number, number, number, string] => [460, 320 + i * 26, 11, money(n)]),
    [360, foot + 24, 11, 'Subtotal'], [460, foot + 24, 11, money(sum)], [360, foot + 44, 11, 'GST 10%'], [460, foot + 44, 11, money(sum / 10)], [360, foot + 70, 13, 'Total', true], [460, foot + 70, 13, money(sum * 1.1), true],
    [50, foot + 120, 9, 'Please quote the invoice number with your payment. Thank you for your business.']], [300, foot]);
}
const report = (title: string, paragraphs: string[]) => pdf([[50, 90, 20, title, true], ...paragraphs.map((p, i): [number, number, number, string] => [50, 130 + i * 22, 11, p])]);

// ---- messages -------------------------------------------------------------------------------------
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const FONT = 'font-family:Aptos,Calibri,Arial,sans-serif';
function paragraphs(text: string, picture?: string): string {
  return text.split('\n\n').map(p => {
    if (p === '[picture]') return picture ?? '';
    const lines = p.split('\n'), first = lines.findIndex(l => l.startsWith('- '));
    if (first < 0) return `<p style="margin:0 0 11pt">${lines.map(esc).join('<br>')}</p>`;
    return `${first ? `<p style="margin:0 0 4pt">${lines.slice(0, first).map(esc).join('<br>')}</p>` : ''}<ul style="margin:0 0 11pt;padding-left:22pt">${lines.filter(l => l.startsWith('- ')).map(l => `<li>${esc(l.slice(2))}</li>`).join('')}</ul>${lines.slice(first).some(l => !l.startsWith('- ')) ? `<p style="margin:0 0 11pt">${lines.slice(first).filter(l => !l.startsWith('- ')).map(esc).join('<br>')}</p>` : ''}`;
  }).join('\n');
}
const signature = (p: C.Person) => `<table cellpadding="0" cellspacing="0" style="margin-top:14pt;${FONT};font-size:9.5pt;color:#51606b"><tr><td style="border-left:3px solid ${p.company.startsWith('Harrow') ? '#1f5a4a' : '#9aa7b0'};padding-left:9pt"><b style="color:#24313a;font-size:10.5pt">${esc(p.name)}</b><br>${esc(p.role)}, ${esc(p.company)}<br>${esc(p.phone)}</td></tr></table>`;
const banner = (color: string, title: string, sub: string) => `<tr><td style="background:${color};padding:22px 28px;color:#ffffff"><div style="font:700 25px Georgia,serif">${title}</div><div style="font:14px Arial,sans-serif;opacity:.85">${sub}</div></td></tr>`;
const button = (color: string, text: string, url: string) => `<a href="${url}" style="display:inline-block;background:${color};color:#ffffff;text-decoration:none;font:700 14px Arial,sans-serif;padding:10px 18px;border-radius:4px">${text}</a>`;
const sheet = (inner: string, bg: string, foot: string) => `<table width="100%" cellpadding="0" cellspacing="0" style="background:${bg}"><tr><td align="center" style="padding:20px 8px"><table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;max-width:600px">${inner}<tr><td style="padding:18px 28px;background:#f4f4f1;color:#6b6b66;font:12px/1.5 Arial,sans-serif">${foot}</td></tr></table></td></tr></table>`;
const story = ([title, text]: [string, string], url: string, color: string) => `<tr><td style="padding:16px 28px 0"><div style="font:700 18px Georgia,serif;color:#24313a">${esc(title)}</div><p style="font:15px/1.5 Arial,sans-serif;color:#44515a;margin:6px 0 8px">${esc(text)}</p><a href="${url}" style="color:${color};font:700 14px Arial,sans-serif">Read more</a></td></tr>`;

interface Spec {
  from: C.Person | Address; to: Address[]; cc?: Address[]; at: number; subject: string; text: string; html?: string; sign?: boolean; plain?: boolean; picture?: FilePart;
  files?: FilePart[]; read?: boolean; flag?: FlagState; category?: string[]; importance?: 0 | 1 | 2; answered?: boolean; forwarded?: boolean; draft?: boolean;
  id: string; refs?: string[]; quote?: Spec; calendar?: { ics: string; method: string }; headers?: [string, string][];
}
const shown = (a: Address) => a.name || a.address;
function compose(s: Spec): { raw: Buffer; meta: Meta } {
  const person = 'role' in s.from ? s.from : null, picture = s.picture && `<p style="margin:0 0 11pt"><img src="cid:${s.picture.cid}" width="560" alt="${esc(s.picture.name)}"></p>`;
  let html = s.html, text = s.text.replace(/\n\n\[picture\]/, '');
  if (!html && !s.plain) html = `<div style="${FONT};font-size:11pt;color:#1f1f1f">${paragraphs(s.text, picture)}${person && s.sign !== false ? signature(person) : ''}</div>`;
  if (html && s.quote) {
    const q = s.quote, sent = new Date(q.at).toLocaleString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    html += `<div style="${FONT};font-size:11pt;margin-top:18pt;border-top:1px solid #e1e1e1;padding-top:6pt"><p style="margin:0 0 11pt"><b>From:</b> ${esc(shown(q.from))} &lt;${q.from.address}&gt;<br><b>Sent:</b> ${sent}<br><b>To:</b> ${esc(q.to.map(shown).join('; '))}<br><b>Subject:</b> ${esc(q.subject)}</p>${paragraphs(q.text.replace(/\n\n\[picture\]/, ''))}</div>`;
    text += `\n\n________________________________\nFrom: ${shown(q.from)}\nSent: ${sent}\nTo: ${q.to.map(shown).join('; ')}\nSubject: ${q.subject}\n\n${q.text}`;
  }
  if (html) html = `<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body>${html}</body></html>`;
  if (!s.text && html) text = htmlToText(html);
  const files = [...s.files ?? [], ...s.picture ? [s.picture] : []], from = { name: s.from.name, address: s.from.address };
  const raw = buildMime({
    headers: [['From', mailbox(from)], ['To', mailboxes(s.to)], ['Cc', mailboxes(s.cc ?? [])], ['Subject', ''], ['Date', mailDate(s.at, -new Date(s.at).getTimezoneOffset())], ['Message-ID', s.id], ['In-Reply-To', s.refs?.at(-1) ?? ''], ['References', s.refs?.join(' ') ?? ''],
      ...s.importance === 2 ? [['Importance', 'high'], ['X-Priority', '1']] as [string, string][] : s.importance === 0 ? [['Importance', 'low']] as [string, string][] : [], ...s.headers ?? []].map(([n, v]) => n === 'Subject' ? ['Subject', s.subject] : [n!, v!]),
    text, html, calendar: s.calendar, files,
  });
  return { raw, meta: {
    messageId: s.id, inReplyTo: s.refs?.at(-1) ?? null, references: s.refs ?? [], subject: s.subject, from, to: s.to, cc: s.cc, received: s.at, size: raw.length, preview: text.slice(0, 1500).replace(/\s+/g, ' ').trim().slice(0, 255),
    isRead: s.read ?? true, flag: s.flag ?? 0, isAnswered: s.answered, isForwarded: s.forwarded, isDraft: s.draft, importance: s.importance ?? 1, hasAttachments: Boolean(s.files?.length || s.calendar), categories: s.category,
  } };
}

/** Fills an empty mailbox with six months of believable mail, calendar, contacts and tasks for an invented surveying firm. */
export async function seedDemo(store: MailStore, now = Date.now()): Promise<void> {
  const r = dice(1962), P = C.PEOPLE, midnight = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  const day = (n: number, time = '00:00') => { const d = new Date(now), [h, m] = time.split(':').map(Number); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, h, m).getTime(); };
  // Mail for today keeps its order and never lands in the future, whatever time the sample is opened.
  const when = (ago: number, time: string) => {
    const t = day(-ago, time); if (ago || now >= day(0, '17:00')) return t;
    const start = Math.max(midnight(now), Math.min(day(0, '07:00'), now - 60 * MIN)); return Math.floor(start + (t - day(0, '07:00')) / (day(0, '17:00') - day(0, '07:00')) * (now - start - 3 * MIN));
  };
  const weekday = (t: number) => { const d = new Date(t).getDay(); return t - (d === 6 ? DAY : d === 0 ? 2 * DAY : 0); };
  const spin = (s: string, v: Record<string, string> = {}) => s.replace(/\{([^{}]*)\}/g, (_, o: string) => r.pick(o.split('|'))).replace(/\$(client_first|site|job|first)\b/g, (_, k: string) => v[k] ?? '').replace(/\$n/g, () => v.n ?? String(r.int(1, 8)));
  const first = (p: C.Person) => /\(([^ )]+)/.exec(p.name)?.[1] ?? p.name.split(' ')[0]!;

  const work = store.addAccount({ kind: 'local', email: P.me.address, name: P.me.name, config: {} }), home = store.addAccount({ kind: 'local', email: 'robin@finchfamily.example', name: P.me.name, config: {} });
  store.updateAccount(work, { position: 0 }); store.updateAccount(home, { position: 1 });
  const box = (role: 'inbox' | 'sent' | 'drafts' | 'archive' | 'junk' | 'trash', account = work) => store.role(account, role).id, sub = (name: string, parent: number | null, account = work) => store.createFolder(account, parent, name).id;
  const jobs = sub('Jobs', box('inbox')), jobFolder = new Map(C.JOBS.slice(0, 8).map(j => [j.job, sub(`${j.job} ${j.site}`, jobs)]));
  const F = { inbox: box('inbox'), sent: box('sent'), drafts: box('drafts'), archive: box('archive'), trash: box('trash'), junk: box('junk'), council: sub('Council', box('inbox')), suppliers: sub('Suppliers', box('inbox')), news: sub('Newsletters', null), accounts: sub('Accounts payable', null), team: sub('Team', box('inbox')), home: box('inbox', home), homeSent: box('sent', home), family: sub('Family', box('inbox', home), home) };
  for (const id of [F.inbox, F.sent, jobFolder.get('2614')!, jobFolder.get('2609')!]) store.setFavorite(id, true);

  const fog = hills(560, 240, 1.3, [[120, 160, 190], [246, 214, 178]], [[150, 168, 172], [38, 66, 60]]), drawing = contours(560, 320), masthead = hills(600, 180, 4.2, [[92, 140, 130], [236, 222, 178]], [[122, 158, 138], [24, 74, 60]]);
  const art: Record<string, () => FilePart> = {
    photo: () => ({ name: 'view from the top paddock.png', type: 'image/png', data: fog, cid: 'photo@harrowfinch.example', inline: true }), contour: () => ({ name: 'contours-rev-C.png', type: 'image/png', data: drawing, cid: 'contours@harrowfinch.example', inline: true }),
  };
  const file = (kind: string, v: { job: string; site: string; at: number; number?: string }): FilePart => {
    const name = (n: string) => ({ name: n, type: 'application/pdf' });
    switch (kind) {
      case 'invoice': { const number = v.number ?? `PL-${20000 + Number(v.job)}`; return { ...name(`Invoice ${number}.pdf`), data: invoice('Plumbline Instrument Supply', number, v.at, [['Hardwood survey pegs, pack of 100', 148], ['Marking paint, pink, box of 12', 96.5], ['Delivery', 18]]) }; }
      case 'contour': return { name: `${v.job}-contours.png`, type: 'image/png', data: drawing };
      case 'title': return { ...name('Lot 8 title and 1958 plan.pdf'), data: report('Title search: Lot 8 Quarry Lane', ['Area: 4,046 square metres', 'Encumbrances: right of carriageway 3.5 wide, southern boundary', 'Original plan registered 1958. Boundary marks: iron pins at all corners.']) };
      case 'conditions': return { ...name('Stage 3 conditions of approval.pdf'), data: report('Riverbend Estate Stage 3: conditions', ['14. Drainage easement along the rear of lots 24 to 27 to be 4 metres wide.', '22. Permanent survey marks to be placed at both ends of the new road.', '31. As-built plans to be provided within 20 days of completion.']) };
      case 'report': return { ...name('Calloway borehole report.pdf'), data: report('Geotechnical report: Calloway subdivision', ['Four boreholes, 3.5 to 6.0 metres deep.', 'Topsoil to 0.3 m, firm clay from 1.2 m, sandstone from 3.5 m.', 'Creek crossing: piers to be founded in sandstone.']) };
      case 'comments': return { name: 'Combined comments.csv', type: 'text/csv', data: Buffer.from('Number,From,Comment,For\r\n4,Trust,Show the churn on the floor plan,Survey\r\n9,Shire,Add levels at the loading dock,Survey\r\n17,Trust,How far does the eastern wall lean?,Survey\r\n18,Neighbours,Confirm the shared wall position,Survey\r\n30,Fire engineer,Distance from exit to kerb,Survey\r\n') };
      default: return { ...name(`${v.job} ${kind} for ${v.site}.pdf`), data: report(`${v.site}: ${kind}`, [`Job ${v.job}`, `Prepared ${longDate(v.at)}`, 'Heights are on the Australian Height Datum. Areas are subject to final survey.']) };
    }
  };

  const queue: Incoming[] = [], put = (folderId: number, s: Spec) => queue.push({ folderId, ...compose(s) });
  let count = 0; const id = (domain = 'harrowfinch.example') => `<${(++count).toString(36).padStart(4, '0')}.${Math.floor(r.next() * 1e12).toString(36)}@${domain}>`, domain = (a: Address) => a.address.split('@')[1]!;

  const peg = (issue: number, at: number, remote: boolean): Pick<Spec, 'subject' | 'html' | 'text' | 'files'> & { picture?: FilePart } => {
    const pick = [0, 1, 2].map(i => C.HEADLINES[(issue * 3 + i) % C.HEADLINES.length]!), url = `https://www.boundarypeg.example/issues/${120 + issue}`;
    const image = remote ? 'https://images.boundarypeg.example/masthead.png' : 'cid:masthead@boundarypeg.example';
    return { subject: `${pick[0]![0]}, and ${pick[1]![0].charAt(0).toLowerCase()}${pick[1]![0].slice(1)}`, text: '', picture: remote ? undefined : { name: 'masthead.png', type: 'image/png', data: masthead, cid: 'masthead@boundarypeg.example', inline: true },
      html: sheet(`${banner('#1f5a4a', 'The Boundary Peg', `Issue ${120 + issue} &nbsp;|&nbsp; ${longDate(at)}`)}<tr><td><img src="${image}" width="600" height="180" alt="Hills at first light" style="display:block;width:100%"></td></tr>${pick.map(h => story(h, url, '#1f5a4a')).join('')}<tr><td style="padding:22px 28px">${button('#1f5a4a', 'Read the whole issue', url)}</td></tr>`, '#e9ece6', `You're receiving this because you subscribed to The Boundary Peg.<br><a href="${url}/unsubscribe" style="color:#6b6b66">Unsubscribe</a>`) };
  };
  const chamber = (issue: number, at: number) => { const pick = [0, 1, 2, 3].map(i => C.CHAMBER[(issue * 3 + i) % C.CHAMBER.length]!), url = 'https://www.corrigalchamber.example/news'; return { subject: `This month: ${pick[0]![0].toLowerCase()}, ${pick[1]![0].toLowerCase()} and more`, text: '', html: sheet(`${banner('#7a3e1d', 'Corrigal Chamber of Commerce', new Date(at).toLocaleDateString('en-AU', { month: 'long', year: 'numeric' }))}${pick.map(h => story(h, url, '#a4501f')).join('')}<tr><td style="padding:22px 28px">${button('#a4501f', 'See the full calendar', url)}</td></tr>`, '#f3ece4', `Corrigal Chamber of Commerce, Main Street, Corrigal<br><a href="${url}/unsubscribe" style="color:#6b6b66">Unsubscribe</a>`) }; };
  const offer = (n: number) => { const items: [string, string, string][] = [['Timber tripod', '$189', '$236'], ['Prism set', '$142', '$178'], ['Field bag', '$64', '$85'], ['Laser staff', '$98', '$120']], url = 'https://www.plumblinesupply.example/offers'; return { subject: ['End-of-season prices on tripods, prisms and field bags', 'New in: lighter tripods and brighter vests', 'Stocktake week: small prices on big boxes'][n % 3]!, text: '', html: sheet(`${banner('#24435c', 'Plumbline Instrument Supply', 'Prices end on the last day of the month')}<tr><td style="padding:20px 20px 0"><table width="100%" cellpadding="8"><tr>${items.map(([name, price, was]) => `<td align="center" style="font:14px Arial,sans-serif;color:#24313a;border:1px solid #e3e7ea"><b>${name}</b><br><span style="font-size:22px;color:#b4451f">${price}</span><br><s style="color:#8a959c">${was}</s></td>`).join('')}</tr></table></td></tr><tr><td style="padding:22px 28px">${button('#b4451f', 'Shop the offers', url)}</td></tr>`, '#e8edf1', `Prices include GST and are while stock lasts.<br><a href="${url}/unsubscribe" style="color:#6b6b66">Unsubscribe</a>`) }; };

  // The individually written mail, oldest first so replies can quote what they answer.
  const threads = new Map<string, Spec>(), toMe = [{ name: P.me.name, address: P.me.address }], addr = (w: C.Who) => ({ name: P[w].name, address: P[w].address });
  const inviteStart = day(1, '07:00'), stamp = (t: number) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, '');
  for (const [list, account] of [[C.HEROES, work], [C.HOME, home]] as const) for (const h of [...list].sort((a, b) => when(a.day, a.at) - when(b.day, b.at))) {
    const from = typeof h.from === 'string' ? P[h.from] : { name: h.from[0], address: h.from[1] }, at = when(h.day, h.at), before = h.thread ? threads.get(h.thread) : undefined, job = C.JOBS.find(j => h.subject.includes(j.site)) ?? C.JOBS[0]!;
    const me = account === work ? toMe : [{ name: P.me.name, address: 'robin@finchfamily.example' }];
    const special = h.kind === 'newsletter' ? peg(0, at, true) : h.kind === 'chamber' ? { ...chamber(0, at), subject: h.subject } : h.kind === 'offer' ? offer(0) : null;
    const picture = h.kind === 'picture' ? art[h.files!.find(f => art[f])!]!() : undefined;
    const spec: Spec = {
      from, to: h.to?.map(addr) ?? me, cc: h.cc?.map(addr), at, subject: h.subject, text: h.text, plain: h.kind === 'plain', sign: h.folder !== 'drafts', read: !h.unread, flag: h.flag, category: h.category, importance: h.high ? 2 : h.low ? 0 : 1, answered: h.answered, forwarded: h.forwarded, draft: h.folder === 'drafts',
      id: id(domain(from)), refs: before && [...before.refs ?? [], before.id], quote: before, ...special, picture: special && 'picture' in special ? special.picture : picture,
      files: h.files?.filter(f => !picture || f === 'contour' && h.from === 'noor').map(f => file(f, { ...job, at, number: /PL-\d+/.exec(h.subject)?.[0] })), headers: special ? [['List-Unsubscribe', `<mailto:unsubscribe@${domain(from)}>`]] : undefined,
    };
    if (h.kind === 'invite') spec.calendar = { method: 'REQUEST', ics: ['BEGIN:VCALENDAR', 'PRODID:-//Harrow and Finch//Calendar//EN', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:bridge-set-out@harrowfinch.example', `DTSTAMP:${stamp(at)}`, `DTSTART:${stamp(inviteStart)}`, `DTEND:${stamp(inviteStart + 180 * MIN)}`, `SUMMARY:${h.subject}`, 'LOCATION:Wattle Creek\\, northern side', `ORGANIZER;CN=${P.tobias.name}:mailto:${P.tobias.address}`, `ATTENDEE;CN=${P.me.name};PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${P.me.address}`, `ATTENDEE;CN=${P.hamish.name};PARTSTAT=ACCEPTED:mailto:${P.hamish.address}`, 'SEQUENCE:0', 'STATUS:CONFIRMED', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n') };
    if (h.thread) threads.set(h.thread, spec);
    put(account === home ? F.home : { inbox: F.inbox, sent: F.sent, drafts: F.drafts, archive: F.archive, trash: F.trash, job: jobFolder.get(h.job ?? '2614') ?? F.inbox }[h.folder ?? 'inbox'], spec);
  }

  // Conversations about the firm's jobs, going back six months.
  const notBefore = 5; let turn = 0;
  for (let use = 0; use < 4; use++) for (const [n, s] of C.SCRIPTS.entries()) {
    const job = C.JOBS[(n * 3 + use * 5) % C.JOBS.length]!, client = P[job.client], v = { site: job.site, job: job.job, first: first(client), client_first: first(client), n: String(r.int(2, 8)) };
    const age = notBefore + (turn++ + r.next()) / (C.SCRIPTS.length * 4) * 172, folder = jobFolder.get(job.job) ?? (use < 2 ? F.inbox : F.archive), subject = spin(s.subject, v);
    let at = weekday(day(-Math.round(age), `${r.int(7, 15)}:${String(r.int(0, 59)).padStart(2, '0')}`)), before: Spec | undefined;
    for (const [i, [who, line]] of s.lines.entries()) {
      const from = who === 'them' ? client : P[who], mine = who === 'me', others = s.lines.map(l => l[0] === 'them' ? client : P[l[0]]).filter(p => p !== from && p !== P.me);
      const target = mine ? before ? [before.from] : others.slice(0, 1) : [P.me], last = i === s.lines.length - 1;
      const spec: Spec = {
        from, to: target.map(p => ({ name: p.name, address: p.address })), at, subject: before ? `Re: ${subject}` : subject, text: spin(line, v), id: id(domain(from)), refs: before && [...before.refs ?? [], before.id], quote: before, answered: !mine && !last,
        flag: s.flag === i && r.chance(0.3) ? (r.chance(0.6) ? 2 : 1) : 0, category: s.category && r.chance(0.5) ? [s.category] : undefined, importance: s.high && i === 0 ? 2 : 1, read: mine || age > 12 || r.chance(0.8), files: s.files?.[i] ? [file(s.files[i]!, { ...job, at })] : undefined,
      };
      put(mine ? F.sent : folder, spec); before = spec;
      at = weekday(Math.min(at + r.int(35, 60 * 20) * MIN, now - (notBefore - 2) * DAY + i * 60 * MIN));
      if (new Date(at).getHours() < 7 || new Date(at).getHours() > 18) at = new Date(at).setHours(r.int(8, 16), r.int(0, 59));
    }
    if (use % 2) await tick();
  }

  for (const [n, [who, subject, text, reply]] of C.NOTES.entries()) {
    const at = weekday(day(-6 - n * 12 - r.int(0, 5), `${r.int(8, 16)}:${r.int(10, 59)}`)), everyone = /^(hi all|hello everyone|morning,|i've put|notes from|the roster)/i.test(text);
    const spec: Spec = { from: P[who], to: toMe, cc: everyone ? (['marg', 'priya', 'tobias', 'callum'] as const).filter(w => w !== who).map(addr) : undefined, at, subject, text, id: id(), answered: Boolean(reply), ...who === 'wes' && /Photos/.test(subject) ? { text: `${text}\n\n[picture]`, picture: art.photo!() } : {} };
    put(F.team, spec);
    if (reply) put(F.sent, { from: P.me, to: [addr(who)], at: at + r.int(20, 200) * MIN, subject: `Re: ${subject}`, text: reply, id: id(), refs: [spec.id], quote: spec });
  }
  for (let n = 1; n <= 12; n++) { const at = day(-n * 14, '10:30'), from = { name: 'The Boundary Peg', address: 'hello@boundarypeg.example' }; put(F.news, { from, to: toMe, at, id: id(domain(from)), read: n > 2, ...peg(n, at, n % 3 === 0) }); }
  for (let n = 1; n <= 5; n++) { const at = weekday(day(-n * 30, '08:20')), from = { name: 'Corrigal Chamber of Commerce', address: 'news@corrigalchamber.example' }; put(F.news, { from, to: toMe, at, id: id(domain(from)), ...chamber(n, at) }); }
  for (let n = 1; n <= 5; n++) { const from = { name: 'Plumbline Instrument Supply', address: 'news@plumblinesupply.example' }; put(n % 2 ? F.news : F.trash, { from, to: toMe, at: day(-n * 31 - 3, '09:05'), id: id(domain(from)), importance: 0, ...offer(n) }); }
  for (let use = 0; use < 7; use++) for (const [n, [name, address, subject, text]] of C.NOTICES.entries()) {
    const job = C.JOBS[(use * 2 + n) % C.JOBS.length]!, v = { site: job.site, job: job.job, n: String(r.int(1, 9)) }, at = weekday(day(-7 - use * 24 - n * 3, `${r.int(6, 17)}:${r.int(10, 59)}`)), from = { name, address };
    put(n < 3 ? F.council : n < 5 ? F.accounts : F.suppliers, { from, to: toMe, at, subject: spin(subject, v), text: spin(text, v), id: id(domain(from)), read: use > 0 || n % 3 > 0, files: n === 5 ? [file('invoice', { ...job, at })] : undefined, category: n === 2 && use < 2 ? ['Green category'] : undefined });
  }
  for (const [n, [name, address, subject, text]] of C.JUNK.entries()) for (const ago of [2 + n * 3, 24 + n * 2]) put(F.junk, { from: { name, address }, to: toMe, at: day(-ago, `${r.int(0, 23)}:${r.int(10, 59)}`), subject, text: ago < 24 ? text : text.replace(/\n.*$/s, ''), id: id(domain({ name, address })), read: ago > 20 });
  const homeMe = { name: P.me.name, address: 'robin@finchfamily.example' };
  for (let use = 0; use < 4; use++) for (const [n, [name, address, subject, text]] of C.HOME_NOTES.entries()) {
    if (use && n < 2) continue; // family news doesn't repeat
    const at = day(-6 - use * 41 - n * 5, `${r.int(7, 21)}:${r.int(10, 59)}`), spec: Spec = { from: { name, address }, to: [homeMe], at, subject, text, id: id(domain({ name, address })), answered: n === 5 };
    put(n < 2 ? F.family : F.home, spec);
    if (n === 5) put(F.homeSent, { from: homeMe, to: [spec.from], at: at + 90 * MIN, subject: `Re: ${subject}`, text: r.pick(['Yes to both the ride and the pie. See you at nine.', "Can't this week, but keep a slice for me.", 'Only if we go the flat way this time.']), id: id('finchfamily.example'), refs: [spec.id], quote: spec });
  }

  const owner = new Map(store.folders().map(f => [f.id, f.accountId]));
  for (const [account, all] of Map.groupBy(queue, q => owner.get(q.folderId)!)) for (let i = 0; i < all.length; i += 60) { saveBatch(store, account, all.slice(i, i + 60)); await tick(); }

  store.db.tx(() => {
    for (const q of queue) if (q.folderId === F.sent || q.folderId === F.homeSent) for (const a of q.meta.to) store.remember(a, q.meta.received);
    const people = Object.values(P).filter(p => p !== P.me);
    for (const [i, p] of people.entries()) store.db.run('INSERT INTO contacts(account_id,name,company,title,emails,phones,address,notes) VALUES(?,?,?,?,?,?,?,?)', work, p.name, p.company, p.role, JSON.stringify([p.address]), JSON.stringify([{ label: 'Mobile', number: p.phone }].map(x => p.phone.startsWith('(') ? { ...x, label: 'Work' } : x)), p.company.startsWith('Harrow') ? '12 Mill Street, Corrigal' : `${3 + i * 7} ${['Station Street', 'Main Street', 'River Road', 'Quarry Lane'][i % 4]}, Corrigal`, p === P.ines ? 'Prefers a phone call. Two dogs, both friendly.' : p === P.owen ? 'Has the keys to the Butter Factory.' : '');
    for (const [name, address, phone] of [['Juniper Finch', 'juniper@finchfamily.example', '0491 574 632'], ['Dev Marlowe', 'dev@marlowe-household.example', '0491 575 254'], ['Hillside Veterinary', 'reminders@hillsidevet.example', '(02) 5550 0109']] as const) store.db.run('INSERT INTO contacts(account_id,name,emails,phones) VALUES(?,?,?,?)', home, name, JSON.stringify([address]), JSON.stringify([{ label: 'Mobile', number: phone }]));
    store.setKv('groups', JSON.stringify([{ id: 1, name: 'Office', members: people.filter(p => p.company.startsWith('Harrow')).map(({ name, address }) => ({ name, address })) }]));
    for (const [subject, notes, due, done, high] of C.TASKS) store.db.run('INSERT INTO tasks(account_id,subject,notes,due,done,importance) VALUES(?,?,?,?,?,?)', work, subject, notes, due === null ? null : day(due), Number(done), high ? 2 : 1);

    const event = (start: number, end: number, subject: string, o: { location?: string; allDay?: boolean; show?: string; category?: string; who?: C.Who[]; reminder?: number | null; rule?: string; account?: string } = {}) => store.db.run('INSERT INTO events(account_id,uid,kind,here,rule,zone,subject,location,start,end,all_day,show_as,category,reminder,attendees,organizer,is_meeting,reminded) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      o.account ?? work, `demo-${subject.toLowerCase().replace(/\W+/g, '-')}@harrowfinch.example`, o.rule ? 'master' : 'single', Number(!!o.rule), o.rule ?? null, o.rule ? localZone() : null, subject, o.location ?? '', start, end, Number(o.allDay ?? false), o.show ?? 'busy', o.category ?? '', o.reminder ?? null,
      JSON.stringify(o.who?.map((w, i) => ({ ...addr(w), response: i % 4 === 3 ? 'tentative' : i % 5 === 4 ? 'none' : 'accepted' })) ?? []), P.me.address, Number(Boolean(o.who?.length)), o.rule ? now : Number(start < now));
    // Working days only: an offset counts Mondays to Fridays from today.
    const workday = (n: number) => { let d = 0; for (let left = Math.abs(n); left; ) { d += Math.sign(n); if (new Date(day(d)).getDay() % 6) left--; } return d; };
    for (const [n, time, minutes, subject, location, show, category, who, reminder] of C.EVENTS) { const start = day(workday(n), time); event(start, start + minutes * MIN, subject, { location, show, category, who, reminder }); }
    // The invitation among the mail is for this one, and hasn't been answered.
    store.db.run("UPDATE events SET uid='bridge-set-out@harrowfinch.example', organizer=?, response='none', show_as='tentative' WHERE subject='Site meeting: Wattle Creek bridge set-out'", P.tobias.address);
    const monday = -((new Date(now).getDay() + 6) % 7);
    const crew = day(monday - 28, '08:00'), row = day(monday - 23, '06:15');
    event(crew, crew + 30 * MIN, 'Crew meeting', { location: 'Depot', who: ['priya', 'tobias', 'callum', 'wes'], reminder: 10, rule: 'FREQ=WEEKLY;BYDAY=MO', category: 'Blue category' });
    event(row, row + 90 * MIN, 'Rowing', { location: 'Boat shed', rule: 'FREQ=WEEKLY;BYDAY=SA', account: home, show: 'free' });
    event(day(monday + 3), day(monday + 5), 'Callum on leave', { allDay: true, show: 'free' }); event(day(monday + 9), day(monday + 12), 'Corrigal Show week', { allDay: true, show: 'free', category: 'Purple category' }); event(day(monday - 5), day(monday - 4), 'Total station away for calibration', { allDay: true, show: 'free', category: 'Yellow category' });
  });
  store.onChange({ accounts: true, folders: true, calendar: true, contacts: true, tasks: true, messages: [...owner.keys()] });
}

/** A very large mailbox for speed tests: plain rows, with real content behind the newest ones. Goes into the first mail account's Inbox unless told otherwise. */
/** The sample shared mailbox, made the moment somebody opens it. */
export async function openSample(store: MailStore, email: string, add: (m: { email: string; name: string }) => string, now = Date.now()): Promise<string> {
  const E = C.ENQUIRIES; if (email.toLowerCase() !== E.address) throw new Error(`There’s no mailbox with that address here. In this sample there is one shared mailbox: ${E.address}.`);
  const time = (days: number, at: string) => { const d = new Date(now), [h, m] = at.split(':').map(Number); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, m).getTime(); };
  const account = add({ email: E.address, name: E.name }), inbox = store.role(account, 'inbox').id, sent = store.role(account, 'sent').id, us = { name: E.name, address: E.address };
  saveBatch(store, account, E.mail.map(([ago, at, [name, address], subject, text, o], i) => ({ folderId: o.sent ? sent : inbox, ...compose({
    // Today's mail came before now, however early it is.
    from: o.sent ? us : { name, address }, to: [o.sent ? { name, address } : us], at: Math.min(time(-ago, at), now - (i + 2) * 11 * MIN), subject, text, id: `<enquiries-${i + 1}@${o.sent ? 'harrowfinch.example' : address.split('@')[1]}>`, read: o.read ?? o.sent ?? false, answered: o.answered, flag: o.flag,
  }) })));
  for (const [ahead, at, minutes, subject, location] of E.events) store.db.run("INSERT INTO events(account_id,uid,subject,location,start,end,organizer,reminded) VALUES(?,?,?,?,?,?,?,1)", account, `enquiries-${ahead}@harrowfinch.example`, subject, location ?? '', time(ahead, at), time(ahead, at) + minutes * MIN, E.address);
  store.onChange({ accounts: true, folders: true, calendar: true, messages: [inbox, sent] });
  return account;
}

export async function seedBulk(store: MailStore, count: number, folderId?: number, bodies = Math.min(count, 500)): Promise<number> {
  const r = dice(count), account = store.accounts().find(a => a.kind !== 'local' || a.email)?.id ?? store.addAccount({ kind: 'local', email: C.PEOPLE.me.address, name: C.PEOPLE.me.name, config: {} });
  const folder = store.folder(folderId ?? store.role(account, 'inbox').id), people = Object.values(C.PEOPLE), now = Date.now(), step = 6 * 365 * DAY / count, me = { name: C.PEOPLE.me.name, address: C.PEOPLE.me.address };
  const scripts = C.SCRIPTS.map(s => ({ subject: s.subject, text: s.lines[0]![1].replace(/\{([^|}]*)[^}]*\}/g, '$1').replace(/\$(first|client_first)/g, 'Robin').replace(/\$n/g, '4') }));
  const make = (i: number): Spec => {
    const from = r.pick(people), job = r.pick(C.JOBS), s = r.pick(scripts), fill = (t: string) => t.replaceAll('$site', job.site).replaceAll('$job', job.job);
    return { from, to: [me], at: Math.floor(now - i * step - r.next() * step), subject: `${r.chance(0.4) ? 'Re: ' : ''}${fill(s.subject)}`, text: fill(s.text), id: `<bulk-${folder.id}-${i}@harrowfinch.example>`, read: r.chance(0.9), flag: r.chance(0.02) ? 1 : 0, importance: r.chance(0.03) ? 2 : 1 };
  };
  for (let i = 0; i < bodies; i += 100) { saveBatch(store, folder.accountId, Array.from({ length: Math.min(100, bodies - i) }, (_, k) => ({ folderId: folder.id, ...compose(make(i + k)) }))); await tick(); }
  for (let i = bodies; i < count; i += 5000) {
    store.db.tx(() => {
      for (let k = i; k < Math.min(count, i + 5000); k++) { const s = make(k); store.insert(folder.accountId, folder.id, { messageId: s.id, subject: s.subject, from: { name: s.from.name, address: s.from.address }, to: s.to, received: s.at, size: 4000 + r.int(0, 90_000), preview: s.text.replace(/\s+/g, ' ').slice(0, 200), isRead: s.read!, flag: s.flag!, importance: s.importance, hasAttachments: r.chance(0.2) }); }
      store.db.run("UPDATE messages SET body_state=2, body_error='This sample message has no content.' WHERE folder_id=? AND body_state=0 AND content_hash IS NULL AND id>?", folder.id, Number(store.db.get('SELECT MAX(id) n FROM messages')!.n) - 5000);
    });
    await tick();
  }
  store.onChange({ messages: [folder.id], folders: true });
  return folder.id;
}
