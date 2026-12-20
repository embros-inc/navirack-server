/**
 * Just enough X.509 for the panel's own certificates, with node:crypto only (no extra dependency):
 * an ECDSA P-256 key, a certificate signing request (PKCS#10) for Cloudflare's Origin CA, and a
 * self-signed certificate for the simulated provider (tests, demo). DER is built by hand: the few
 * structures needed are fixed and small.
 */
import { createHash, createPublicKey, generateKeyPairSync, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { t } from './i18n.js';

// ------------------------------------------------------------------ DER
const len = (n: number) => {
  if (n < 0x80) return Buffer.from([n]);
  const b: number[] = [];
  for (let x = n; x > 0; x >>= 8) b.unshift(x & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
};
const tlv = (tag: number, ...parts: Buffer[]) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(body.length), body]); };
const seq = (...p: Buffer[]) => tlv(0x30, ...p);
const set = (...p: Buffer[]) => tlv(0x31, ...p);
const int = (n: Buffer | number) => {
  let b = typeof n === 'number' ? Buffer.from([n]) : n;
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
};
const oid = (s: string) => {
  const p = s.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const b: number[] = [v & 0x7f];
    for (let x = v >> 7; x > 0; x >>= 7) b.unshift((x & 0x7f) | 0x80);
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
};
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bits = (b: Buffer) => tlv(0x03, Buffer.from([0]), b);
const octets = (b: Buffer) => tlv(0x04, b);
const ctx = (n: number, ...p: Buffer[]) => tlv(0xa0 + n, ...p);
const time = (d: Date) => { // UTCTime until 2049, GeneralizedTime after (RFC 5280)
  const iso = d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(iso.slice(2))) : tlv(0x18, Buffer.from(iso));
};

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const name = (cn: string) => seq(set(seq(oid('2.5.4.3'), utf8(cn))));
/** subjectAltName extension: dNSName entries ([2] IA5String). */
const san = (hosts: string[]) => seq(oid('2.5.29.17'), octets(seq(...hosts.map((h) => tlv(0x82, Buffer.from(h, 'ascii'))))));
const spki = (k: KeyObject) => createPublicKey(k).export({ type: 'spki', format: 'der' }) as Buffer;
const signed = (tbs: Buffer, key: KeyObject) => seq(tbs, ECDSA_SHA256, bits(sign('sha256', tbs, { key, dsaEncoding: 'der' })));
const pem = (label: string, der: Buffer) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;

// ------------------------------------------------------------------ API
export function newKey(): { key: KeyObject; pem: string } {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { key: privateKey, pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}

/** PKCS#10 request: subject CN = first host, every host in subjectAltName (extensionRequest attribute). */
export function csr(key: KeyObject, hosts: string[]): string {
  const ext = seq(oid('1.2.840.113549.1.9.14'), set(seq(san(hosts))));
  const info = seq(int(0), name(hosts[0]), spki(key), ctx(0, ext));
  return pem('CERTIFICATE REQUEST', signed(info, key));
}

/** Reads one DER element at offset o: [tag, start of content, end]. */
const read = (b: Buffer, o: number): [number, number, number] => {
  let l = b[o + 1], h = o + 2;
  if (l & 0x80) { const n = l & 0x7f; l = 0; for (let i = 0; i < n; i++) l = l * 256 + b[h + i]; h += n; }
  return [b[o], h, h + l];
};
/** The public key (SubjectPublicKeyInfo, DER) of a certificate signing request. */
export function spkiFromCsr(csrPem: string): Buffer {
  const der = Buffer.from(csrPem.replace(/-----[^-]+-----|\s/g, ''), 'base64');
  const [, reqBody] = read(der, 0);           // CertificationRequest
  const [, infoBody] = read(der, reqBody);    // certificationRequestInfo
  let o = read(der, infoBody)[2];             // skip version
  o = read(der, o)[2];                        // skip subject
  const [tag, , end] = read(der, o);
  if (tag !== 0x30) throw new Error(t('unreadable certificate request'));
  return der.subarray(o, end);
}

/** Certificate for the key of subject (a key, or a public key in DER), signed by signer (simulated Origin CA). */
export function issue(signer: KeyObject, subject: KeyObject | Buffer, hosts: string[], days: number, issuer = 'Navirack simulated Origin CA', now = new Date()): string {
  const serial = createHash('sha256').update(`${hosts.join(',')}${now.getTime()}${Math.random()}`).digest().subarray(0, 16);
  // Positive and minimal in DER: no top bit, and never a leading zero byte (OpenSSL refuses a non-minimal INTEGER,
  // which made 1 certificate in 128 unreadable).
  serial[0] = (serial[0] & 0x7f) || 0x01;
  const tbs = seq(ctx(0, int(2)), int(serial), ECDSA_SHA256, name(issuer),
    seq(time(new Date(now.getTime() - 60_000)), time(new Date(now.getTime() + days * 86400_000))), name(hosts[0]),
    Buffer.isBuffer(subject) ? subject : spki(subject), ctx(3, seq(san(hosts))));
  return pem('CERTIFICATE', signed(tbs, signer));
}

/** SHA-256 of the leaf certificate (DER), lower-case hex: the same fingerprint the agent reports. */
export function certInfo(certPem: string): { fingerprint: string; notAfter: Date; issuer: string; hosts: string[] } {
  const c = new X509Certificate(certPem);
  return { fingerprint: c.fingerprint256.replace(/:/g, '').toLowerCase(), notAfter: new Date(c.validTo), issuer: /CN=([^\n]+)/.exec(c.issuer)?.[1] ?? c.issuer,
    hosts: (c.subjectAltName ?? '').split(', ').filter((x) => x.startsWith('DNS:')).map((x) => x.slice(4)) };
}
