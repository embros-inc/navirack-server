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
  /** In-memory messages per address, so export and import can be exercised without a server. */
  stores = new Map<string, MemoryStore>();
  sieve = new Map<string, string>();
  store(address: string) { let s = this.stores.get(address); if (!s) this.stores.set(address, (s = new MemoryStore())); return s; }
  async openMailbox(address: string) { return new MemoryMailboxSession(this.store(address)); }
  async setSieve(address: string, script: string | null) { if (script) this.sieve.set(address, script); else this.sieve.delete(address); }
}

/**
 * [P-1] Stalwart management API. Stalwart is documented as reading accounts from an SQL directory but not
 * quotas, and as configuring catch-all on the domain; the endpoint paths and payloads below must be checked
 * against the API of the deployed Stalwart version before production use.
 */
export interface StalwartMaster {
  /** Account holding the "impersonate" permission (no second factor, regular password, not an app password). */
  user: string;
  password: string;
  imapHost: string;
  imapPort: number;
  /** TLS server name expected on the IMAP certificate (MAIL_HOSTNAME), when the host is an internal name. */
  servername?: string;
}

export class StalwartMailServer implements MailServer {
  readonly name = 'stalwart';
  constructor(private url: string, private token: string, private master?: StalwartMaster) {}
  private requireMaster() {
    if (!this.master) throw new Error(t('Stalwart master account not configured (STALWART_MASTER_USER, STALWART_MASTER_PASSWORD)'));
    return this.master;
  }
  /**
   * [P-1] Master-user login: Stalwart documents impersonation as signing in with the composite user name
   * "<target>%<impersonator>" and the impersonator's own password (IMAP LOGIN, SASL PLAIN, HTTP Basic). The
   * impersonator needs the "impersonate" and "authenticate" permissions, cannot use two-factor authentication
   * or an app password, and the target must not be suspended. To verify on the deployed version, including
   * for accounts that never signed in (a 0.16 issue reported with migrations was fixed upstream in May 2026).
   */
  private login(address: string) { const m = this.requireMaster(); return { user: `${address}%${m.user}`, pass: m.password }; }
  async openMailbox(address: string): Promise<MailboxSession> {
    const m = this.requireMaster();
    const l = this.login(address);
    return ImapMailboxSession.connect({ host: m.imapHost, port: m.imapPort, tls: m.imapPort === 993, login: l.user, password: l.pass, servername: m.servername });
  }
  /**
   * [P-1] Sieve scripts through JMAP for Sieve (RFC 9661, capability urn:ietf:params:jmap:sieve), authenticated
   * as the account with the master login over HTTP Basic: the script is uploaded as a blob, then created or
   * updated with SieveScript/set and activated on success. The server's own VacationResponse object is not
   * used: enabling it would replace the active script, so the autoresponder lives in the panel's script.
   */
  async setSieve(address: string, script: string | null) {
    const l = this.login(address);
    const base = this.url.replace(/\/$/, '');
    const auth = `Basic ${Buffer.from(`${l.user}:${l.pass}`).toString('base64')}`;
    const sr = await fetch(`${base}/.well-known/jmap`, { headers: { authorization: auth } });
    if (!sr.ok) throw new Error(`Stalwart JMAP session: HTTP ${sr.status}`);
    const session = await sr.json() as { apiUrl: string; uploadUrl: string; primaryAccounts: Record<string, string> };
    const accountId = session.primaryAccounts['urn:ietf:params:jmap:sieve'];
    if (!accountId) throw new Error(t('JMAP for Sieve not available on this server'));
    const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:sieve'];
    const call = async (methodCalls: unknown[]) => {
      const r = await fetch(session.apiUrl, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify({ using, methodCalls }) });
      if (!r.ok) throw new Error(`Stalwart JMAP: HTTP ${r.status}`);
      return (await r.json() as { methodResponses: [string, any, string][] }).methodResponses;
    };
    const found = await call([['SieveScript/query', { accountId, filter: { name: SIEVE_NAME } }, 'q'], ['SieveScript/query', { accountId, filter: { name: LEGACY_SIEVE_NAME } }, 'l']]);
    const existing: string | undefined = found[0]?.[1]?.ids?.[0];
    const legacy: string[] = found[1]?.[1]?.ids ?? [];
    if (!script) {
      const ids = [...(existing ? [existing] : []), ...legacy];
      if (ids.length) await call([['SieveScript/set', { accountId, onSuccessDeactivateScript: true }, 'd'], ['SieveScript/set', { accountId, destroy: ids }, 'x']]);
      return;
    }
    const up = await fetch(session.uploadUrl.replace('{accountId}', encodeURIComponent(accountId)), { method: 'POST', headers: { authorization: auth, 'content-type': 'application/sieve' }, body: script });
    if (!up.ok) throw new Error(`Stalwart JMAP upload: HTTP ${up.status}`);
    const { blobId } = await up.json() as { blobId: string };
    const set = existing
      ? { accountId, update: { [existing]: { blobId } }, onSuccessActivateScript: existing }
      : { accountId, create: { s: { name: SIEVE_NAME, blobId } }, onSuccessActivateScript: '#s' };
    const res = await call([['SieveScript/set', set, 's']]);
    const r = res[0]?.[1] ?? {};
    const err = r.notCreated?.s ?? (existing ? r.notUpdated?.[existing] : undefined) ?? (res[0]?.[0] === 'error' ? r : undefined);
    if (err) throw new Error(t('Sieve script refused: {value}', { value: err.description ?? err.type ?? 'erreur' }));
    if (legacy.length) await call([['SieveScript/set', { accountId, destroy: legacy }, 'x']]);
  }
  private async call(method: string, path: string, body?: unknown) {
    const r = await fetch(`${this.url.replace(/\/$/, '')}${path}`, {
      method, headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok && r.status !== 404) throw new Error(`Stalwart ${method} ${path}: HTTP ${r.status}`);
    return r.status === 204 ? null : r.json().catch(() => null);
  }
  async ensureDomain(domain: string, dkim: { selector: string; privateKeyPem: string }) {
    await this.call('POST', '/api/principal', { type: 'domain', name: domain }).catch(() => null);
    await this.call('POST', '/api/dkim', { id: `${dkim.selector}-${domain}`, domain, selector: dkim.selector, algorithm: 'Rsa', privateKey: dkim.privateKeyPem });
  }
  async removeDomain(domain: string) { await this.call('DELETE', `/api/principal/${encodeURIComponent(domain)}`); }
  async setCatchAll(domain: string, address: string | null) { await this.call('PATCH', `/api/principal/${encodeURIComponent(domain)}`, [{ action: 'set', field: 'catchAll', value: address }]); }
  async setQuota(address: string, mb: number) { await this.call('PATCH', `/api/principal/${encodeURIComponent(address)}`, [{ action: 'set', field: 'quota', value: mb * 1024 * 1024 }]); }
  async usage(addresses: string[]) {
    const out: Record<string, number> = {};
    for (const a of addresses) {
      const p = await this.call('GET', `/api/principal/${encodeURIComponent(a)}`).catch(() => null) as { data?: { usedQuota?: number } } | null;
      out[a] = Math.round((p?.data?.usedQuota ?? 0) / 1048576);
    }
    return out;
  }
  async purgeAccount(address: string) { await this.call('DELETE', `/api/principal/${encodeURIComponent(address)}`); }
  // [P-1] Health endpoint path to confirm on the deployed Stalwart version.
  async ping() { try { const r = await fetch(`${this.url.replace(/\/$/, '')}/healthz/ready`); return { ok: r.ok, detail: `HTTP ${r.status}` }; } catch (e) { return { ok: false, detail: (e as Error).message }; } }
}
