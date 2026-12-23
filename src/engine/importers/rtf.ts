import { decodeText } from './pst-file.ts';

// Outlook keeps many message bodies only as compressed RTF. Often that RTF is a wrapper around the original HTML.
const PRESET = Buffer.from('{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx', 'latin1');
const MAX = 64 * 2 ** 20;

/** [MS-OXRTFCP]: a 4 KB sliding window that starts out holding common RTF. */
export function decompressRtf(b: Buffer): Buffer {
  if (b.length < 16) throw new Error('Too short to be RTF');
  const size = b.readUInt32LE(4), kind = b.toString('latin1', 8, 12);
  if (kind === 'MELA') return b.subarray(16, 16 + size);
  if (kind !== 'LZFu' || size > MAX) throw new Error('Not a form of RTF we know');
  const out = Buffer.alloc(size + 32), win = Buffer.alloc(4096, 32); PRESET.copy(win);
  let at = PRESET.length, n = 0, i = 16;
  while (i < b.length && n < size) for (let flags = b[i++]!, k = 0; k < 8 && n < size && i < b.length; k++, flags >>= 1) {
    if (!(flags & 1)) { out[n++] = win[at] = b[i++]!; at = (at + 1) & 4095; continue; }
    if (i + 1 >= b.length) return out.subarray(0, n);
    const ref = b.readUInt16BE(i); i += 2; let from = ref >> 4; if (from === at) return out.subarray(0, n);
    for (let c = (ref & 15) + 2; c > 0 && n < size; c--) { out[n++] = win[at] = win[from]!; at = (at + 1) & 4095; from = (from + 1) & 4095; }
  }
  return out.subarray(0, n);
}

interface State { skip: boolean; tag: boolean; hidden: boolean; uc: number; font: number; b: boolean; i: boolean; u: boolean; size: number; color: number }
const SKIP = /^(fonttbl|colortbl|stylesheet|info|pict|object|header|footer|headerl|headerr|footerl|footerr|footnote|generator|xmlnstbl|listtable|listoverridetable|rsidtbl|themedata|datastore|latentstyles|fldinst|nonshppict|bkmkstart|bkmkend|private)$/;
const CHARSETS: Record<number, number> = { 77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250 };
const SYMBOLS: Record<string, string> = { tab: '\t', emdash: '—', endash: '–', bullet: '•', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', emspace: '\u2003', enspace: '\u2002', cell: '\t' };
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;');

/** The HTML inside RTF if it was made from HTML, its text if made from text, or a plain HTML version of real RTF. */
export function readRtf(raw: Buffer): { html: string } | { text: string } {
  const s = raw.toString('latin1'), top = s.slice(0, 2000), wrapped = /\\fromhtml1?\b/.test(top), plain = !wrapped && /\\fromtext\b/.test(top);
  const fonts = new Map<number, number>(), colors: string[] = [], out: string[] = [], base = Number(/\\ansicpg(\d+)/.exec(top)?.[1]) || 1252;
  const table = (name: string, end: RegExp) => { const at = s.indexOf(`{\\${name}`); return at < 0 ? '' : end.exec(s.slice(at, at + 200_000))?.[0] ?? ''; };
  for (const m of table('fonttbl', /^[\s\S]*?\}\s*\}/).matchAll(/\\f(\d+)\b[^{};]{0,200}?\\fcharset(\d+)/g)) fonts.set(Number(m[1]), CHARSETS[Number(m[2])] ?? base);
  for (const c of table('colortbl', /^[^}]*\}/).split(';', 5000)) { const v = (n: string) => Math.min(255, Number(new RegExp(`\\\\${n}(\\d+)`).exec(c)?.[1] ?? 0)); colors.push(/\\red/.test(c) ? `rgb(${v('red')},${v('green')},${v('blue')})` : ''); }
  let st: State = { skip: false, tag: false, hidden: false, uc: 1, font: 0, b: false, i: false, u: false, size: 0, color: 0 }, bytes = Buffer.alloc(4096), held = 0, drop = 0, open = '', line = false;
  const stack: State[] = [];
  const style = () => `${st.b ? 'font-weight:bold;' : ''}${st.i ? 'font-style:italic;' : ''}${st.u ? 'text-decoration:underline;' : ''}${st.size && st.size !== 20 ? `font-size:${st.size / 2}pt;` : ''}${colors[st.color] && colors[st.color] !== 'rgb(0,0,0)' ? `color:${colors[st.color]};` : ''}`;
  const show = (t: string) => {
    if (!t || st.skip || st.hidden) return;
    if (plain || st.tag) { out.push(t); return; }
    if (wrapped) { out.push(escape(t)); return; }
    const want = style(); if (!line) { out.push('<p style="margin:0">'); line = true; open = ''; }
    if (want !== open) { if (open) out.push('</span>'); if (want) out.push(`<span style="${want}">`); open = want; }
    out.push(escape(t).replace(/\t/g, '&emsp;'));
  };
  const flush = () => { if (held) { const b = bytes.subarray(0, held); held = 0; show(decodeText(b, st.tag ? base : fonts.get(st.font) ?? base)); } };
  const newline = (para: boolean) => {
    flush(); if (st.skip || st.hidden) return;
    if (plain) out.push('\n'); else if (wrapped) out.push('\r\n'); else if (!para) { show(' '); out.push('<br>'); } else { if (!line) out.push('<p style="margin:0">&nbsp;'); if (open) out.push('</span>'); out.push('</p>\n'); line = false; open = ''; }
  };
  const byte = (c: number) => { if (drop) { drop--; return; } if (!c || st.skip || st.hidden) return; if (held === bytes.length) bytes = Buffer.concat([bytes, bytes], held * 2); bytes[held++] = c; };
  const re = /\\([a-z]{1,32})(-?\d{1,10})? ?|\\'([0-9a-f]{2})|\\([^a-z])|([{}])|[\r\n]+|([^\\{}\r\n]+)/gi;
  for (let m: RegExpExecArray | null; (m = re.exec(s)) && out.length < 4e6;) {
    if (m[6] !== undefined) { for (let i = 0; i < m[6].length; i++) byte(m[6].charCodeAt(i)); continue; }
    if (m[3]) { byte(parseInt(m[3], 16)); continue; }
    if (m[5] === '{') { flush(); drop = 0; if (stack.length > 10_000) break; stack.push(st); st = { ...st }; const dest = /^\\\*\\([a-z]+)/i.exec(s.slice(re.lastIndex, re.lastIndex + 40))?.[1]; if (dest === 'htmltag' && wrapped) { st.tag = true; st.hidden = false; } else if (dest) st.skip = true; continue; }
    if (m[5] === '}') { flush(); drop = 0; st = stack.pop() ?? st; if (!stack.length) break; continue; }
    if (m[4]) {
      const c = m[4]; if (c === '*') continue; if (c === '\r' || c === '\n') { newline(true); continue; }
      if (drop) { drop--; continue; } if (c === '~') { flush(); show('\u00a0'); } else if (c === '_') { flush(); show('\u2011'); } else if (c === '-') { flush(); } else byte(c.charCodeAt(0));
      continue;
    }
    if (!m[1]) continue;
    const word = m[1], n = m[2] === undefined ? null : Number(m[2]);
    if (word === 'bin') { re.lastIndex += Math.max(0, n ?? 0); continue; }
    if (word === 'u' && n !== null) { flush(); show(String.fromCharCode(n & 0xffff)); drop = st.uc; continue; }
    if (word === 'htmlrtf') { flush(); st.hidden = n !== 0; continue; }
    if (SYMBOLS[word]) { if (drop) { drop--; continue; } flush(); show(SYMBOLS[word]); continue; }
    if (word === 'htmltag' || word === 'uc' && ((st.uc = Math.min(8, Math.max(0, n ?? 1))), true)) continue;
    if (SKIP.test(word)) { flush(); st.skip = true; continue; }
    if (word === 'par' || word === 'row' || word === 'sect' || word === 'page') newline(true); else if (word === 'line') newline(false);
    else if (/^(f|b|i|ul|ulnone|fs|cf|plain|pard)$/.test(word)) {
      flush();
      if (word === 'f') st.font = n ?? 0; else if (word === 'b') st.b = n !== 0; else if (word === 'i') st.i = n !== 0; else if (word === 'ul') st.u = n !== 0; else if (word === 'ulnone') st.u = false; else if (word === 'fs') st.size = Math.min(200, n ?? 0); else if (word === 'cf') st.color = n ?? 0;
      else if (word === 'plain') { st.b = st.i = st.u = false; st.size = st.color = 0; }
    }
  }
  flush();
  if (!wrapped && !plain && line) out.push(open ? '</span></p>' : '</p>');
  const all = out.join('');
  return plain ? { text: all.trimEnd() } : { html: wrapped ? all : `<html><body style="font-family:Calibri,Arial,sans-serif;font-size:11pt">${all}</body></html>` };
}
