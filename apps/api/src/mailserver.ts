import { ImapMailboxSession, MemoryMailboxSession, MemoryStore, type MailboxSession } from './lib/mailstore.js';
import { t } from './lib/i18n.js';

/**
 * Mail server driver. Accounts, passwords and aliases are read by the server from the panel's SQL views;
 * what the server does NOT take from SQL (domains, DKIM keys, catch-all, quotas, stored data) goes through here.
 */
export interface MailServer {
  readonly name: string;
  ensureDomain(domain: string, dkim: { selector: string; privateKeyPem: string }): Promise<void>;
  removeDomain(domain: string): Promise<void>;
  setCatchAll(domain: string, address: string | null): Promise<void>;
  setQuota(address: string, megabytes: number): Promise<void>;
  /** Storage used, in MB, per address. */
  usage(addresses: string[]): Promise<Record<string, number>>;
  /** Deletes the stored messages of an account (after its row is gone). */
  purgeAccount(address: string): Promise<void>;
  ping(): Promise<{ ok: boolean; detail?: string }>;
  /** Accounts changed in the panel (password, suspension, aliases): what the server remembers of them is dropped. */
  accountsChanged(): Promise<void>;
  /** Whether the server ever heard of this account: one suspended before its first message has nothing to open. */
  hasAccount?(address: string): Promise<boolean>;
  /** Opens the messages of a hosted mailbox with the panel's own credential (never the user's password). */
  openMailbox(address: string): Promise<MailboxSession>;
  /** Installs (or removes, with null) the account's panel-managed Sieve script and makes it the active one. */
  setSieve(address: string, script: string | null): Promise<void>;
}

/** Name of the Sieve script managed by the panel (autoresponder, filters, antispam). */
export const SIEVE_NAME = 'navirack-panel';
/** Its name before the rename to Navirack: replaced by the current one at the account's next change. */
const LEGACY_SIEVE_NAME = 'gsm-panel';

export class FakeMailServer implements MailServer {
  readonly name = 'fake';
  domains = new Map<string, { selector: string; catchAll: string | null }>();
  quotas = new Map<string, number>();
  purged: string[] = [];
  used = new Map<string, number>();
  async ensureDomain(domain: string, dkim: { selector: string }) { this.domains.set(domain, { selector: dkim.selector, catchAll: this.domains.get(domain)?.catchAll ?? null }); }
  async removeDomain(domain: string) { this.domains.delete(domain); }
  async setCatchAll(domain: string, address: string | null) { const d = this.domains.get(domain); if (d) d.catchAll = address; }
  async setQuota(address: string, mb: number) { this.quotas.set(address, mb); }
  async usage(addresses: string[]) { return Object.fromEntries(addresses.map((a) => [a, this.used.get(a) ?? 0])); }
  async purgeAccount(address: string) { this.purged.push(address); this.quotas.delete(address); }
  async ping() { return { ok: true, detail: 'simulation' }; }
  accountChanges = 0;
  async accountsChanged() { this.accountChanges++; }
  /** In-memory messages per address, so export and import can be exercised without a server. */
  stores = new Map<string, MemoryStore>();
  sieve = new Map<string, string>();
  store(address: string) { let s = this.stores.get(address); if (!s) this.stores.set(address, (s = new MemoryStore())); return s; }
  async openMailbox(address: string) { return new MemoryMailboxSession(this.store(address)); }
  async setSieve(address: string, script: string | null) { if (script) this.sieve.set(address, script); else this.sieve.delete(address); }
}

/**
 * Stalwart 1.x, checked against 1.3.2. Everything goes through JMAP (`urn:stalwart:jmap` objects: Domain, Account,
 * DkimSignature…); the REST API of the 0.x versions no longer exists. The panel signs in as the administrator pinned by
 * STALWART_RECOVERY_ADMIN in the mail stack, which may also act as any mailbox ("<address>%<administrator>").
 *
 * Accounts live in the panel's SQL views: Stalwart creates its own copy of an account the first time it hears of it
 * (sign-in or incoming mail). Quotas are not read from SQL, they are set on that copy.
 */
export interface StalwartOptions {
  url: string;
  user: string;
  password: string;
  imapHost: string;
  imapPort: number;
  /** TLS server name expected on the IMAP certificate (MAIL_HOSTNAME). */
  servername?: string;
}

/** What the first start of a new Stalwart needs (mail-setup, called by install.sh). */
export interface StalwartSetup {
  hostname: string;
  database: { host: string; port: number; name: string; user: string; password: string };
}

const CORE = 'urn:ietf:params:jmap:core', MANAGE = 'urn:stalwart:jmap', SIEVE = 'urn:ietf:params:jmap:sieve';

export class StalwartMailServer implements MailServer {
  readonly name = 'stalwart';
  constructor(private o: StalwartOptions) {}
  private get base() { return this.o.url.replace(/\/$/, ''); }
  private basic(address?: string) {
    return `Basic ${Buffer.from(`${address ? `${address}%` : ''}${this.o.user}:${this.o.password}`).toString('base64')}`;
  }

  async openMailbox(address: string): Promise<MailboxSession> {
    const o = this.o;
    await this.accountId(address);
    return ImapMailboxSession.connect({
      host: o.imapHost, port: o.imapPort, tls: o.imapPort !== 143, login: `${address}%${o.user}`, password: o.password, servername: o.servername,
      // A container name on this host's own network: the certificate, when there is one, carries the public name, and
      // until it is issued Stalwart serves a self-signed one.
      trustAnyCertificate: !o.imapHost.includes('.'),
    });
  }

  /** The URLs of the session carry the public host name: only their path is used, on the address the panel reaches. */
  private local(u: string) { const x = new URL(u, this.base); return `${this.base}${decodeURI(x.pathname)}${x.search}`; }

  private async jmap(calls: [string, Record<string, unknown>][], using: string[], address?: string): Promise<any[]> {
    const r = await fetch(`${this.base}/jmap/`, { method: 'POST', headers: { authorization: this.basic(address), 'content-type': 'application/json' },
      body: JSON.stringify({ using: [CORE, ...using], methodCalls: calls.map(([m, a], i) => [m, a, String(i)]) }), signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`Stalwart JMAP: HTTP ${r.status}`);
    const out = (await r.json() as { methodResponses: [string, any, string][] }).methodResponses;
    for (const [name, res] of out) {
      if (name === 'error') throw new Error(`Stalwart: ${res.description ?? res.type}`);
      const refused = Object.values({ ...res.notCreated, ...res.notUpdated, ...res.notDestroyed })[0] as any;
      if (refused) throw new Error(`Stalwart: ${refused.description ?? refused.type}${refused.properties ? ` (${refused.properties.join(', ')})` : ''}`);
    }
    return out.map((x) => x[1]);
  }
  private manage(...calls: [string, Record<string, unknown>][]) { return this.jmap(calls, [MANAGE]); }

  private async domainId(domain: string): Promise<string | null> {
    return (await this.manage(['x:Domain/query', { filter: { name: domain } }]))[0].ids[0] ?? null;
  }
  private async findAccount(address: string): Promise<string | null> {
    const at = address.lastIndexOf('@');
    const domainId = await this.domainId(address.slice(at + 1));
    if (!domainId) return null;
    return (await this.manage(['x:Account/query', { filter: { name: address.slice(0, at), domainId } }]))[0].ids[0] ?? null;
  }
  async hasAccount(address: string) { return (await this.findAccount(address)) !== null; }
  /** Id of the account; signing in as it makes Stalwart create its copy when it has none yet. */
  private async accountId(address: string): Promise<string> {
    const known = await this.findAccount(address);
    if (known) return known;
    const r = await fetch(`${this.base}/jmap/session`, { headers: { authorization: this.basic(address) }, signal: AbortSignal.timeout(30_000) });
    const id = r.ok ? await this.findAccount(address) : null;
    if (!id) throw new Error(t('The mail server does not know {address} (HTTP {status})', { address, status: r.status }));
    return id;
  }

  async setSieve(address: string, script: string | null) {
    await this.accountId(address);
    const sr = await fetch(`${this.base}/jmap/session`, { headers: { authorization: this.basic(address) } });
    if (!sr.ok) throw new Error(`Stalwart JMAP session: HTTP ${sr.status}`);
    const session = await sr.json() as { uploadUrl: string; primaryAccounts: Record<string, string> };
    const accountId = session.primaryAccounts[SIEVE];
    if (!accountId) throw new Error(t('JMAP for Sieve not available on this server'));
    const call = (...calls: [string, Record<string, unknown>][]) => this.jmap(calls, [SIEVE], address);
    const found = await call(['SieveScript/query', { accountId, filter: { name: SIEVE_NAME } }], ['SieveScript/query', { accountId, filter: { name: LEGACY_SIEVE_NAME } }]);
    const existing: string | undefined = found[0].ids[0];
    const legacy: string[] = found[1].ids;
    if (!script) {
      const ids = [...(existing ? [existing] : []), ...legacy];
      if (ids.length) await call(['SieveScript/set', { accountId, onSuccessDeactivateScript: true }], ['SieveScript/set', { accountId, destroy: ids }]);
      return;
    }
    const up = await fetch(this.local(session.uploadUrl).replace('{accountId}', encodeURIComponent(accountId)), { method: 'POST', headers: { authorization: this.basic(address), 'content-type': 'application/sieve' }, body: script });
    if (!up.ok) throw new Error(`Stalwart JMAP upload: HTTP ${up.status}`);
    const { blobId } = await up.json() as { blobId: string };
    try {
      await call(['SieveScript/set', existing
        ? { accountId, update: { [existing]: { blobId } }, onSuccessActivateScript: existing }
        : { accountId, create: { s: { name: SIEVE_NAME, blobId } }, onSuccessActivateScript: '#s' }]);
    } catch (e) { throw new Error(t('Sieve script refused: {value}', { value: (e as Error).message })); }
    if (legacy.length) await call(['SieveScript/set', { accountId, destroy: legacy }]);
  }

  /** Creates the domain with the panel's own DKIM key (the one whose DNS record the customer publishes). */
  async ensureDomain(domain: string, dkim: { selector: string; privateKeyPem: string }) {
    let id = await this.domainId(domain);
    if (!id) id = (await this.manage(['x:Domain/set', { create: { d: { name: domain, dkimManagement: { '@type': 'Manual' } } } }]))[0].created.d.id as string;
    const keys = await this.dkimKeys(id);
    if (!keys.some((k) => k.selector === dkim.selector)) {
      await this.manage(['x:DkimSignature/set', { create: { k: { '@type': 'Dkim1RsaSha256', domainId: id, selector: dkim.selector, privateKey: { '@type': 'Text', secret: dkim.privateKeyPem } } } }]);
    }
  }
  private async dkimKeys(domainId: string): Promise<{ id: string; selector: string }[]> {
    const ids = (await this.manage(['x:DkimSignature/query', { filter: { domainId } }]))[0].ids as string[];
    return ids.length ? (await this.manage(['x:DkimSignature/get', { ids, properties: ['id', 'selector'] }]))[0].list : [];
  }
  /** The accounts of the domain go first (Stalwart refuses to remove a domain that is still used). */
  async removeDomain(domain: string) {
    const id = await this.domainId(domain);
    if (!id) return;
    const accounts = (await this.manage(['x:Account/query', { filter: { domainId: id } }]))[0].ids as string[];
    if (accounts.length) await this.manage(['x:Account/set', { destroy: accounts }]);
    const keys = await this.dkimKeys(id);
    if (keys.length) await this.manage(['x:DkimSignature/set', { destroy: keys.map((k) => k.id) }]);
    await this.manage(['x:Domain/set', { destroy: [id] }]);
  }
  async setCatchAll(domain: string, address: string | null) {
    const id = await this.domainId(domain);
    if (!id) throw new Error(t('The mail server does not know {address} (HTTP {status})', { address: domain, status: 404 }));
    await this.manage(['x:Domain/set', { update: { [id]: { catchAllAddress: address } } }]);
  }
  async setQuota(address: string, mb: number) {
    const id = await this.accountId(address);
    await this.manage(['x:Account/set', { update: { [id]: { 'quotas/maxDiskQuota': mb * 1048576 } } }]);
  }
  async usage(addresses: string[]) {
    const out: Record<string, number> = Object.fromEntries(addresses.map((a) => [a, 0]));
    for (const domain of new Set(addresses.map((a) => a.slice(a.lastIndexOf('@') + 1)))) {
      const domainId = await this.domainId(domain);
      if (!domainId) continue;
      const ids = (await this.manage(['x:Account/query', { filter: { domainId } }]))[0].ids as string[];
      for (let i = 0; i < ids.length; i += 200) {
        const list = (await this.manage(['x:Account/get', { ids: ids.slice(i, i + 200), properties: ['emailAddress', 'usedDiskQuota'] }]))[0].list as { emailAddress: string; usedDiskQuota?: number }[];
        for (const x of list) if (x.emailAddress in out) out[x.emailAddress] = Math.round((x.usedDiskQuota ?? 0) / 1048576);
      }
    }
    return out;
  }
  async purgeAccount(address: string) {
    const id = await this.findAccount(address);
    if (id) await this.manage(['x:Account/set', { destroy: [id] }]);
  }
  async accountsChanged() { await this.manage(['x:Action/set', { create: { r: { '@type': 'InvalidateCaches' } } }]); }
  async ping() { try { const r = await fetch(`${this.base}/healthz/ready`, { signal: AbortSignal.timeout(10_000) }); return { ok: r.ok, detail: `HTTP ${r.status}` }; } catch (e) { return { ok: false, detail: (e as Error).message }; } }

  /**
   * Stalwart's own limits suit a handful of mailboxes: 5 connections a second from one address (the webmail is one
   * address for all its users), 10 messages per connection, 25 messages an hour from a domain to one mailbox (the
   * messages of a contact form), 16 IMAP connections per mailbox (three devices). Those meant against unknown senders
   * stay for them, a little wider; signed-in ones are not held. A value changed in Stalwart's administration is kept.
   */
  private async widerLimits(): Promise<[string, Record<string, unknown>][]> {
    const [throttles, data, imap] = await this.manage(['x:MtaInboundThrottle/get', { ids: null }], ['x:MtaStageData/get', { ids: ['singleton'] }], ['x:Imap/get', { ids: ['singleton'] }]);
    const update: Record<string, unknown> = {};
    for (const x of throttles.list) {
      if (x.match?.else !== 'true' || Object.keys(x.match.match ?? {}).length) continue;
      if (x.key?.remoteIp && x.rate.count === 5 && x.rate.period === 1000) update[x.id] = { rate: { count: 50, period: 1000 }, match: { match: {}, else: 'local_port == 25' } };
      if (x.key?.senderDomain && x.key.rcpt && x.rate.count === 25 && x.rate.period === 3_600_000) update[x.id] = { rate: { count: 500, period: 3_600_000 }, match: { match: {}, else: 'is_empty(authenticated_as)' } };
    }
    const out: [string, Record<string, unknown>][] = [];
    if (Object.keys(update).length) out.push(['x:MtaInboundThrottle/set', { update }]);
    if (data.list[0]?.maxMessages?.else === '10') out.push(['x:MtaStageData/set', { update: { singleton: { maxMessages: { match: {}, else: '1000' } } } }]);
    if (imap.list[0]?.maxConcurrentConnections === 16) out.push(['x:Imap/set', { update: { singleton: { maxConcurrentConnections: 100 } } }]);
    return out;
  }

  /**
   * First start: gives a new Stalwart its host name and the panel's accounts. Returns 'restart' when the container must
   * be restarted for it to apply, 'ready' when it was already done.
   */
  async setup(s: StalwartSetup): Promise<'restart' | 'ready'> {
    let first: any;
    try { first = (await this.manage(['x:Bootstrap/get', { ids: ['singleton'] }]))[0].list[0]; } catch { first = null; }
    if (!first) {
      // The panel copies whole mailboxes (backup, restore, import): the default 2000 requests a minute would cut it off.
      await this.manage(['x:Imap/set', { update: { singleton: { rateLimit: { count: 100_000, period: 60_000 }, maxRequestSize: 80 * 1048576 } } }],
        ...await this.widerLimits(), ['x:Action/set', { create: { r: { '@type': 'ReloadSettings' } } }]);
      return 'ready';
    }
    const d = s.database;
    await this.manage(['x:Bootstrap/set', { update: { singleton: {
      // A sub-domain of the host name nobody can have a mailbox on: customers' domains are added by the panel.
      defaultHostname: s.hostname, defaultDomain: s.hostname, requestTlsCertificate: false, generateDkimKeys: false,
      tracer: { '@type': 'Stdout', enable: true, level: 'info' },
      directory: {
        '@type': 'Sql', description: 'Navirack',
        store: { '@type': 'PostgreSql', host: d.host, port: d.port, database: d.name, authUsername: d.user, authSecret: { '@type': 'Value', secret: d.password } },
        queryLogin: 'SELECT name, secret, description, type FROM navirack_mail_accounts WHERE name = $1 AND active = true',
        queryRecipient: 'SELECT a.name, a.secret, a.description, a.type FROM navirack_mail_accounts a WHERE a.active = true AND (a.name = $1 OR a.name IN (SELECT e.name FROM navirack_mail_emails e WHERE e.address = $1))',
        queryMemberOf: 'SELECT member_of FROM navirack_mail_group_members WHERE name = $1',
        queryEmailAliases: 'SELECT address FROM navirack_mail_emails WHERE name = $1',
      },
    } } }]);
    return 'restart';
  }
}
