/**
 * In-process ACME server (tests, demo): checks the JWS signatures, the nonces and the DNS-01 TXT records
 * through lookup(), and issues 90-day certificates from its own simulated CA. Used as the fetch of AcmeClient.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { issue, newKey } from './x509.js';

const B = 'https://acme.test';
const b64u = (s: string) => Buffer.from(s, 'base64url');
const thumb = (jwk: any) => createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');

export function fakeAcme(lookup: (name: string) => Promise<string[]>) {
  const ca = newKey().key;
  const nonces = new Set<string>();
  const accounts: { key: KeyObject; jwk: any }[] = [];
  const orders: { ids: string[]; status: string; authz: { domain: string; token: string; status: string }[]; cert?: string; account: number }[] = [];
  let n = 0;
  const stats = { orders: 0, validated: [] as string[] };
  const reply = (status: number, body: unknown, extra: Record<string, string> = {}) => {
    const nonce = `n${++n}`; nonces.add(nonce);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'replay-nonce': nonce, ...extra } });
  };
  const err = (status: number, type: string, detail: string) => reply(status, { type: `urn:ietf:params:acme:error:${type}`, detail });
  const orderBody = (i: number) => {
    const o = orders[i];
    return { status: o.status, identifiers: o.ids.map((value) => ({ type: 'dns', value })), authorizations: o.authz.map((_, j) => `${B}/authz/${i}/${j}`),
      finalize: `${B}/finalize/${i}`, ...(o.cert ? { certificate: `${B}/cert/${i}` } : {}) };
  };

  const handler = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const path = url.replace(B, '');
    if (path === '/directory') return new Response(JSON.stringify({ newNonce: `${B}/nonce`, newAccount: `${B}/account`, newOrder: `${B}/order` }));
    if (path === '/nonce') return reply(200, '');
    const jws = JSON.parse(String(init.body));
    const prot = JSON.parse(b64u(jws.protected).toString());
    if (!nonces.delete(prot.nonce)) return err(400, 'badNonce', 'nonce inconnu');
    if (prot.url !== url || prot.alg !== 'ES256') return err(400, 'malformed', 'en-tête protégé');
    let acc = -1;
    if (prot.jwk) { acc = accounts.length; accounts.push({ key: createPublicKey({ key: prot.jwk, format: 'jwk' }), jwk: prot.jwk }); }
    else acc = Number(String(prot.kid).split('/').pop());
    const a = accounts[acc];
    if (!a || !verify('sha256', Buffer.from(`${jws.protected}.${jws.payload}`), { key: a.key, dsaEncoding: 'ieee-p1363' }, b64u(jws.signature))) return err(401, 'unauthorized', 'signature');
    const payload = jws.payload ? JSON.parse(b64u(jws.payload).toString()) : null;
    if (prot.jwk && path !== '/account') return err(400, 'malformed', 'kid attendu');
    if (path === '/account') {
      if (!payload?.termsOfServiceAgreed) return err(400, 'malformed', 'conditions');
      return reply(201, { status: 'valid' }, { location: `${B}/acct/${acc}` });
    }
    if (path === '/order') {
      stats.orders++;
      const ids: string[] = payload.identifiers.map((x: any) => x.value);
      const i = orders.push({ ids, status: 'pending', account: acc, authz: ids.map((domain) => ({ domain, token: `t${++n}`, status: 'pending' })) }) - 1;
      return reply(201, orderBody(i), { location: `${B}/order/${i}` });
    }
    let m = /^\/order\/(\d+)$/.exec(path);
    if (m) return reply(200, orderBody(Number(m[1])));
    m = /^\/authz\/(\d+)\/(\d+)$/.exec(path);
    if (m) {
      const z = orders[Number(m[1])].authz[Number(m[2])];
      return reply(200, { status: z.status, identifier: { type: 'dns', value: z.domain }, challenges: [{ type: 'http-01', url: `${B}/nope`, token: z.token },
        { type: 'dns-01', url: `${B}/chall/${m[1]}/${m[2]}`, token: z.token, ...(z.status === 'invalid' ? { error: { detail: `TXT incorrect pour ${z.domain}` } } : {}) }] });
    }
    m = /^\/chall\/(\d+)\/(\d+)$/.exec(path);
    if (m) {
      const o = orders[Number(m[1])], z = o.authz[Number(m[2])];
      const want = createHash('sha256').update(`${z.token}.${thumb(accounts[o.account].jwk)}`).digest('base64url');
      z.status = (await lookup(`_acme-challenge.${z.domain}`)).includes(want) ? 'valid' : 'invalid';
      if (z.status === 'valid') stats.validated.push(z.domain);
      o.status = o.authz.some((x) => x.status === 'invalid') ? 'invalid' : o.authz.every((x) => x.status === 'valid') ? 'ready' : 'pending';
      return reply(200, { type: 'dns-01', status: z.status });
    }
    m = /^\/finalize\/(\d+)$/.exec(path);
    if (m) {
      const o = orders[Number(m[1])];
      if (o.status !== 'ready') return err(403, 'orderNotReady', 'commande pas prête');
      const { spkiFromCsr } = await import('./x509.js');
      const csrPem = `-----BEGIN CERTIFICATE REQUEST-----\n${Buffer.from(payload.csr, 'base64url').toString('base64')}\n-----END CERTIFICATE REQUEST-----\n`;
      o.cert = issue(ca, spkiFromCsr(csrPem), o.ids, 90, '(SIMULATION) Let\'s Encrypt R11');
      o.status = 'valid';
      return reply(200, orderBody(Number(m[1])));
    }
    m = /^\/cert\/(\d+)$/.exec(path);
    if (m) return reply(200, orders[Number(m[1])].cert!);
    return err(404, 'malformed', 'inconnu');
  };
  return { fetch: handler as typeof fetch, directory: `${B}/directory`, stats };
}
