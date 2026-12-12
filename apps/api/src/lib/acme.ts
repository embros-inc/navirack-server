/**
 * Minimal ACME v2 client (RFC 8555) for Let's Encrypt over DNS-01, with node:crypto and fetch only.
 *
 * The panel validates a domain by writing the TXT record _acme-challenge.<domain> in the zone it manages
 * (Cloudflare with the client's token, or the server's own PowerDNS), so the server never needs to be
 * reachable over HTTP for the validation: this works behind Cloudflare's proxy in "Full (strict)", for names
 * that do not go through the proxy, and later for wildcard names (*.client.com).
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { csr } from './x509.js';
import { t } from './i18n.js';

export const LETSENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const pemToDer = (pem: string) => Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64');

/** Public JWK of an EC P-256 key, members in the order RFC 7638 hashes them. */
export function jwkOf(key: KeyObject): { crv: string; kty: string; x: string; y: string } {
  const j = createPublicKey(key).export({ format: 'jwk' }) as any;
  return { crv: j.crv, kty: j.kty, x: j.x, y: j.y };
}
export const thumbprint = (key: KeyObject) => b64u(createHash('sha256').update(JSON.stringify(jwkOf(key))).digest());
/** Value of the TXT record for a challenge token. */
export const dnsValue = (token: string, accountKey: KeyObject) => b64u(createHash('sha256').update(`${token}.${thumbprint(accountKey)}`).digest());

export interface AcmeAccount { keyPem: string; kid: string | null }
export interface DnsChallenger {
  /** Writes TXT _acme-challenge.<domain> = value; returns what remove() needs. */
  add(domain: string, value: string): Promise<string>;
  remove(domain: string, ref: string): Promise<void>;
}
export interface AcmeOptions {
  directory: string;
  email?: string | null;
  fetch?: typeof fetch;
  /** Wait after writing the TXT records, before asking for the validation (DNS propagation). */
  waitMs?: number;
  /** Delay between polls of an authorization or an order. */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class AcmeError extends Error {}

export class AcmeClient {
  private dir: Record<string, string> | null = null;
  private nonce: string | null = null;
  private key: KeyObject;
  private f: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  constructor(private opts: AcmeOptions, public account: AcmeAccount) {
    this.key = createPrivateKey(account.keyPem);
    this.f = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }
  static newAccountKey(): string {
    return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  }

  private async directory() {
    if (!this.dir) {
      const r = await this.f(this.opts.directory, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new AcmeError(t('ACME: directory unreachable (HTTP {value})', { value: r.status }));
      this.dir = await r.json() as Record<string, string>;
    }
    return this.dir;
  }
  private async freshNonce() {
    if (this.nonce) { const n = this.nonce; this.nonce = null; return n; }
    const r = await this.f((await this.directory()).newNonce, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
    const n = r.headers.get('replay-nonce');
    if (!n) throw new AcmeError(t('ACME: no nonce'));
    return n;
  }
  /** Signed POST (payload null: POST-as-GET). Retries once on badNonce. */
  async post(url: string, payload: unknown, accept?: string, retry = true): Promise<{ status: number; headers: Headers; body: any; text: string }> {
    const prot: Record<string, unknown> = { alg: 'ES256', nonce: await this.freshNonce(), url };
    if (this.account.kid) prot.kid = this.account.kid; else prot.jwk = jwkOf(this.key);
    const p = b64u(JSON.stringify(prot)), pl = payload === null ? '' : b64u(JSON.stringify(payload));
    const signature = b64u(sign('sha256', Buffer.from(`${p}.${pl}`), { key: this.key, dsaEncoding: 'ieee-p1363' }));
    const r = await this.f(url, { method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/jose+json', ...(accept ? { accept } : {}) }, body: JSON.stringify({ protected: p, payload: pl, signature }) });
    this.nonce = r.headers.get('replay-nonce');
    const text = await r.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { /* certificate chain (PEM) */ }
    if (r.status >= 400) {
      if (retry && body?.type === 'urn:ietf:params:acme:error:badNonce') return this.post(url, payload, accept, false);
      throw new AcmeError(`Let's Encrypt: ${body?.detail ?? `HTTP ${r.status}`}`);
    }
    return { status: r.status, headers: r.headers, body, text };
  }

  /** Registers the account on first use (kid stored by the caller). */
  async register() {
    if (this.account.kid) return this.account;
    const r = await this.post((await this.directory()).newAccount, { termsOfServiceAgreed: true, ...(this.opts.email ? { contact: [`mailto:${this.opts.email}`] } : {}) });
    const kid = r.headers.get('location');
    if (!kid) throw new AcmeError(t('ACME: account without an id'));
    this.account = { ...this.account, kid };
    return this.account;
  }

  private async poll(url: string, done: (b: any) => boolean, what: string) {
    for (let i = 0; i < 40; i++) {
      const r = await this.post(url, null);
      if (r.body.status === 'invalid') {
        const why = r.body.challenges?.find((c: any) => c.error)?.error?.detail ?? r.body.error?.detail ?? t('refused');
        throw new AcmeError(t('Let\'s Encrypt: {what} refused: {why}', { what: t(what), why }));
      }
      if (done(r.body)) return r.body;
      await this.sleep(this.opts.pollMs ?? 3000);
    }
    throw new AcmeError(t('Let\'s Encrypt: {what} took too long', { what: t(what) }));
  }

  /** Orders a certificate for the domains, validated over DNS-01; returns the PEM chain. */
  async issue(domains: string[], certKey: KeyObject, dns: DnsChallenger): Promise<string> {
    await this.register();
    const dir = await this.directory();
    const order = await this.post(dir.newOrder, { identifiers: domains.map((value) => ({ type: 'dns', value })) });
    const orderUrl = order.headers.get('location')!;
    const written: { domain: string; ref: string }[] = [];
    try {
      const pending: { url: string; challenge: string }[] = [];
      for (const az of order.body.authorizations as string[]) {
        const a = (await this.post(az, null)).body;
        if (a.status === 'valid') continue;
        const ch = (a.challenges as any[]).find((c) => c.type === 'dns-01');
        if (!ch) throw new AcmeError(t('Let\'s Encrypt: no DNS validation for {value}', { value: a.identifier.value }));
        written.push({ domain: a.identifier.value, ref: await dns.add(a.identifier.value, dnsValue(ch.token, this.key)) });
        pending.push({ url: az, challenge: ch.url });
      }
      if (pending.length) await this.sleep(this.opts.waitMs ?? 20_000);
      for (const p of pending) await this.post(p.challenge, {});
      for (const p of pending) await this.poll(p.url, (b) => b.status === 'valid', 'DNS validation');
      const ready = await this.poll(orderUrl, (b) => b.status === 'ready' || b.status === 'valid', 'order');
      if (ready.status === 'ready') await this.post(ready.finalize, { csr: b64u(pemToDer(csr(certKey, domains))) });
      const valid = await this.poll(orderUrl, (b) => b.status === 'valid' && !!b.certificate, 'issuance');
      const chain = await this.post(valid.certificate, null, 'application/pem-certificate-chain');
      if (!chain.text.includes('BEGIN CERTIFICATE')) throw new AcmeError(t('Let\'s Encrypt: unreadable certificate'));
      return chain.text;
    } finally {
      for (const w of written) await dns.remove(w.domain, w.ref).catch(() => undefined);
    }
  }
}
