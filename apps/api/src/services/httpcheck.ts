/**
 * HTTP / TLS diagnostic of a public domain: certificate (issuer, expiry, trusted), HTTP/2 negotiation (ALPN),
 * HTTP/3 advertisement (Alt-Svc header), http:// → https:// redirect, HSTS and X-Robots-Tag headers.
 * HTTP/3 itself is not tested (Node has no QUIC client): only its advertisement by the server.
 */
import tls from 'node:tls';
import type { Ctx } from '../app-context.js';
import { envRecipients, queueMail } from './mail.js';
import { t } from '../lib/i18n.js';
import { checkTarget, egressFetch } from '../lib/egress.js';

export interface HttpCheck {
  domain: string; ok: boolean; error?: string;
  status: number | null; h2: boolean; h3_advertised: boolean; redirects_to_https: boolean | null;
  cert: { issuer: string; valid_to: string; days_left: number; trusted: boolean } | null;
  hsts: boolean; noindex: boolean;
}
export type HttpChecker = (domain: string) => Promise<HttpCheck>;

const tlsInfo = (domain: string, address: string) => new Promise<{ h2: boolean; cert: HttpCheck['cert'] }>((resolve, reject) => {
  const s = tls.connect({ host: address, port: 443, servername: domain, ALPNProtocols: ['h2', 'http/1.1'], rejectUnauthorized: false, timeout: 8000 }, () => {
    const c = s.getPeerCertificate();
    const validTo = c?.valid_to ? new Date(c.valid_to) : null;
    resolve({ h2: s.alpnProtocol === 'h2', cert: validTo ? { issuer: String(c.issuer?.O ?? c.issuer?.CN ?? '?'), valid_to: validTo.toISOString(), days_left: Math.floor((validTo.getTime() - Date.now()) / 86400_000), trusted: s.authorized } : null });
    s.end();
  });
  s.on('timeout', () => { s.destroy(); reject(new Error(t('timed out (port 443)'))); });
  s.on('error', reject);
});

export const defaultHttpChecker: HttpChecker = async (domain) => {
  const base: HttpCheck = { domain, ok: false, status: null, h2: false, h3_advertised: false, redirects_to_https: null, cert: null, hsts: false, noindex: false };
  try {
    // The domain is typed by the site's owner: only an allowed target is contacted, at the address that was checked.
    const { address } = await checkTarget(`https://${domain}/`, { scope: 'customer' });
    const t = await tlsInfo(domain, address);
    const r = await egressFetch(`https://${domain}/`, { timeoutMs: 10_000, headers: { 'user-agent': 'Navirack-check/1.0' }, scope: 'customer' });
    await r.body?.cancel();
    let redirects: boolean | null = null;
    try {
      const h = await egressFetch(`http://${domain}/`, { timeoutMs: 8000, scope: 'customer', httpsOnly: false });
      await h.body?.cancel();
      redirects = [301, 302, 307, 308].includes(h.status) && (h.headers.get('location') ?? '').startsWith('https://');
    } catch { /* port 80 closed: reported as unknown */ }
    return { ...base, ok: r.status < 500 && !!t.cert?.trusted, status: r.status, h2: t.h2, cert: t.cert, redirects_to_https: redirects,
      h3_advertised: /\bh3\b/.test(r.headers.get('alt-svc') ?? ''), hsts: r.headers.has('strict-transport-security'), noindex: /noindex/i.test(r.headers.get('x-robots-tag') ?? '') };
  } catch (e) {
    return { ...base, error: (e as Error).message };
  }
};

export const publicDomains = (domains: string[]) => domains.filter((d) => !d.endsWith('.localhost')).slice(0, 5);

/** Daily: warns the client when a certificate expires within 14 days (at most once a week per environment). */
export async function checkCertificates(ctx: Ctx, checker: HttpChecker = defaultHttpChecker, now = new Date()) {
  const envs = (await ctx.db.query(`SELECT e.id, e.name, e.domains, s.name AS site_name, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.status='running'`)).rows;
  for (const e of envs) {
    for (const d of publicDomains(e.domains)) {
      const r = await checker(d);
      if (!r.cert || r.cert.days_left >= 14) continue;
      const key = `cert-alert:${e.id}`;
      const last = (await ctx.db.query(`SELECT last_run FROM scheduler_runs WHERE job=$1`, [key])).rows[0];
      if (last && now.getTime() - new Date(last.last_run).getTime() < 7 * 86400_000) continue;
      await ctx.db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ($1,$2) ON CONFLICT (job) DO UPDATE SET last_run=$2`, [key, now]);
      for (const to of await envRecipients(ctx.db, e.client_id)) await queueMail(ctx.db, to, 'security.certificate', { domain: d, site: e.site_name, days: r.cert.days_left, issuer: r.cert.issuer });
      break;
    }
  }
}
