/**
 * The form of an e-mail, as the recipients' servers and mail programs will read it. Shared by the gateway of the sites
 * and by the panel when it delivers mail itself. What is checked here is what is sent: a sender that two programs could
 * read in two ways is written again plainly when all its addresses are in the domain that was checked, else refused.
 */
import { createHash, createSign, randomUUID } from 'node:crypto';

/** A message that will never be accepted as it is. */
export class MessageRefused extends Error {}

const MAX_HEAD = 256 * 1024;
const CR = 13, LF = 10;

/** Spaces as mail knows them: trim() would also take the last byte of "à", and with it the signature. */
function strip(s: string): string {
  let a = 0, b = s.length;
  while (a < b && (s[a] === ' ' || s[a] === '\t')) a++;
  while (b > a && (s[b - 1] === ' ' || s[b - 1] === '\t')) b--;
  return s.slice(a, b);
}

const HEADER = /^([!-9;-~]+)[ \t]*:/;

/** The header fields (unfolded lines kept as they were, CRLF inside) and where the content begins. */
function readHead(raw: Buffer): { fields: { name: string; text: string }[]; body: number } {
  let pos = 0;
  while (raw[pos] === LF || (raw[pos] === CR && raw[pos + 1] === LF)) pos += raw[pos] === LF ? 1 : 2;
  const start = pos, fields: { name: string; text: string }[] = [];
  let skipping = false, text: { kept: number; at: number } | null = null;
  while (pos < raw.length) {
    let nl = raw.indexOf(LF, pos);
    if (nl < 0) nl = raw.length;
    if (nl - start > MAX_HEAD) throw new MessageRefused('headers too long');
    let end = nl;
    while (end > pos && raw[end - 1] === CR) end--;
    const line = raw.toString('latin1', pos, end);
    const from = pos;
    pos = nl + 1;
    if (!line) return { fields, body: Math.min(pos, raw.length) };
    if (/[\r\0]/.test(line)) throw new MessageRefused('invalid character in the headers');
    if (/^[ \t]/.test(line)) {
      if (strip(line) && fields.length && !skipping) fields[fields.length - 1].text += `\r\n${line}`; // a blank continuation could pass for the end of the headers
      continue;
    }
    const m = HEADER.exec(line);
    skipping = !m;
    if (m) fields.push({ name: m[1].toLowerCase(), text: `${m[1]}:${line.slice(m[0].length)}` });
    // Not a header (hand-written scripts, the separator of a mailbox): left out with the lines that continue it.
    else if (from > start && !line.includes(':')) {
      // A forgotten empty line: this is already the text, unless more headers follow.
      if (fields.length && !HEADER.test(raw.toString('latin1', pos, Math.min(pos + 200, raw.length)))) return { fields, body: from };
      text ??= { kept: fields.length, at: from };
    }
  }
  // No empty line at all: the content begins where the headers stop looking like headers.
  return text ? { fields: fields.slice(0, text.kept), body: text.at } : { fields, body: raw.length };
}

const valueOf = (text: string) => strip(text.slice(text.indexOf(':') + 1).replace(/\r\n/g, ''));
const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase();

/** The one address of a From or Sender header; null when there is none, several, or any doubt. */
export function soleAddress(value: string): string | null {
  const NAME = String.raw`(?:"(?:[^"\\]|\\.)*"|\([^()<>@"\\]*\)|[^<>@"()\\])*`;
  const ADDRESS = String.raw`[A-Za-z0-9.!#$%&'*+/=?^_\`{|}~-]+@[A-Za-z0-9.-]+`;
  const NOTE = String.raw`\s*(?:\([^()<>@"\\]*\)\s*)?`;
  // Read in one pass: the name must not be tried again and again on a long header.
  if (value.length > 4000) return null;
  const at = value.lastIndexOf('<');
  if (at < 0) return new RegExp(`^${NOTE}(${ADDRESS})${NOTE}$`).exec(value)?.[1] ?? null;
  const address = new RegExp(`^<(${ADDRESS})>${NOTE}$`).exec(value.slice(at))?.[1];
  return address && new RegExp(`^${NAME}$`).test(value.slice(0, at)) ? address : null;
}

/** A sender written loosely, put plainly: only when every address in it is in the wanted domain. Null otherwise. */
function plainSender(value: string, want: string): string | null {
  if (value.length > 4000) return null;
  const found = (s: string) => s.split(/[\s<>(),;:"\\]+/).filter((x) => x.includes('@')).map((x) => x.replace(/^[.'`[\]]+|[.'`[\]]+$/g, ''));
  const all = found(value), at = value.indexOf('<');
  if (!all.length || all.some((x) => x.split('@').length !== 2 || domainOf(x) !== want)) return null;
  const address = (at >= 0 && found(value.slice(at))[0]) || all[0];
  const name = at > 0 ? strip(value.slice(0, at).replace(/["\\<>\x00-\x1f\x7f]/g, '').replace(/[ \t]+/g, ' ')).slice(0, 200) : '';
  // An encoded name (=?utf-8?…?=) is only read outside quotes.
  const plain = !name ? address : `${/^[A-Za-z0-9 =?_*+/!-]+$/.test(name) ? name : `"${name}"`} <${address}>`;
  return soleAddress(plain) === address ? plain : null;
}

/** Makes the sender headers plain, in place. Returns the header that shows someone else, if any. */
function senderProblem(fields: { name: string; text: string }[], envelopeSender: string): string | null {
  const want = envelopeSender.includes('@') ? domainOf(envelopeSender) : '';
  for (const [name, label] of [['from', 'From'], ['sender', 'Sender']] as const) {
    const found = fields.filter((f) => f.name === name);
    if (!found.length) continue;
    if (!want) return label;
    for (const f of found) {
      const value = valueOf(f.text), address = soleAddress(value);
      if (address && domainOf(address) === want) continue;
      const plain = address ? null : plainSender(value, want);
      if (!plain) return label;
      f.text = `${label}: ${plain}`;
    }
    // Several, all in the domain: one is enough, and leaves no choice to the reader.
    if (found.length > 1) {
      const extra = new Set(found.slice(1));
      let n = 0;
      for (const f of fields) if (!extra.has(f)) fields[n++] = f;
      fields.length = n;
    }
  }
  return null;
}

/**
 * The message as it may be handed on: the same bytes, or headers written again when they were not clear. Throws
 * MessageRefused when the sender shown is not in the envelope sender's domain. A missing From: is left to who delivers it.
 */
export function checkedMessage(raw: Buffer, envelopeSender: string): Buffer {
  const { fields, body } = readHead(raw);
  const bad = senderProblem(fields, envelopeSender);
  if (bad) throw new MessageRefused(`Sender header does not match the envelope sender (${bad})`);
  const head = Buffer.from(`${fields.map((f) => `${f.text}\r\n`).join('')}\r\n`, 'latin1');
  if (head.toString('latin1') === raw.toString('latin1', 0, body).replace(/\r?\n/g, '\r\n')) return raw;
  return Buffer.concat([head, raw.subarray(body)]);
}

/** Lines ended by CRLF and never longer than 998 characters. Two passes over the bytes, whatever the content. */
function contentLines(b: Buffer): Buffer {
  const pass = (out: Buffer | null): number => {
    let n = 0, col = 0;
    const end = () => { if (out) { out[n] = CR; out[n + 1] = LF; } n += 2; col = 0; };
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      if (c === CR || c === LF) { if (c === CR && b[i + 1] === LF) i++; end(); continue; }
      // Cut at a space when there is one near the limit, and never inside a UTF-8 character.
      if ((col >= 900 && c === 32) || (col >= 990 && (c & 0xc0) !== 0x80) || col >= 997) end();
      if (out) out[n] = c;
      n++; col++;
    }
    if (col) end();
    return n;
  };
  const out = Buffer.allocUnsafe(pass(null));
  pass(out);
  return out;
}

export interface Prepared { head: string; body: Buffer; /** The addresses shown as the sender. */ shown: string[] }
/**
 * What a receiving server expects of a message (PHP mail() often gives less): line ends, a date, an identifier, one
 * sender. Blind copies are taken out. Throws MessageRefused when the sender shown is not the one that was checked.
 */
export function prepareMessage(raw: Buffer, sender: string, domain = domainOf(sender)): Prepared {
  const { fields, body } = readHead(raw);
  const bad = senderProblem(fields, sender);
  if (bad) throw new MessageRefused(`Sender header does not match the envelope sender (${bad})`);
  const kept = fields.filter((f) => f.name !== 'bcc' && f.name !== 'return-path');
  const has = (n: string) => kept.some((f) => f.name === n);
  const add = (name: string, value: string) => { if (!has(name.toLowerCase())) kept.push({ name: name.toLowerCase(), text: `${name}: ${value}` }); };
  add('From', sender);
  add('Date', new Date().toUTCString().replace('GMT', '+0000'));
  add('Message-ID', `<${randomUUID()}@${domain}>`);
  return { shown: kept.filter((f) => f.name === 'from' || f.name === 'sender').map((f) => (soleAddress(valueOf(f.text)) ?? '').toLowerCase()), head: kept.map((f) => `${f.text}\r\n`).join(''), body: contentLines(raw.subarray(body)) };
}

/** Signed even when absent, once more than present: nobody can add a second one to a signed message. */
const SEALED = ['from', 'sender', 'reply-to', 'to', 'cc', 'subject', 'date', 'message-id', 'content-type'];
const SIGNED = ['mime-version', 'content-transfer-encoding', 'in-reply-to', 'references', 'list-unsubscribe', 'list-unsubscribe-post'];

/** The DKIM-Signature header of a message (rsa-sha256, relaxed headers, content as it is). */
export function dkimHeader(m: Prepared, key: { domain: string; selector: string; privatePem: string }): string {
  const relaxed = (text: string) => { const i = text.indexOf(':'); return `${strip(text.slice(0, i)).toLowerCase()}:${strip(text.slice(i + 1).replace(/\r\n/g, '').replace(/[ \t]+/g, ' '))}`; };
  const fields = m.head.split(/\r\n(?![ \t])/).filter(Boolean).map((text) => ({ name: strip(text.slice(0, text.indexOf(':'))).toLowerCase(), text }));
  const names: string[] = [], lines: string[] = [];
  for (const n of [...SEALED, ...SIGNED]) {
    // The last one first, as verifiers read them.
    const own = fields.filter((f) => f.name === n).reverse();
    for (const f of own) { names.push(n); lines.push(relaxed(f.text)); }
    if (SEALED.includes(n)) names.push(n);
  }
  let end = m.body.length;
  while (end >= 2 && m.body[end - 2] === CR && m.body[end - 1] === LF) end -= 2;
  const bh = createHash('sha256').update(m.body.subarray(0, end)).update('\r\n').digest('base64');
  const list = names.join(':').replace(/(.{40,70}?:)(?=.)/g, '$1\r\n ');
  const header = `DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/simple; d=${key.domain}; s=${key.selector};\r\n t=${Math.floor(Date.now() / 1000)}; h=${list};\r\n bh=${bh};\r\n b=`;
  const signature = createSign('RSA-SHA256').update([...lines, relaxed(header)].join('\r\n'), 'latin1').sign(key.privatePem, 'base64');
  return `${header}${signature.replace(/.{70}(?=.)/g, '$&\r\n ')}\r\n`;
}
