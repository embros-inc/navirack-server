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
}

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
}

/**
 * [P-1] Stalwart management API. Stalwart is documented as reading accounts from an SQL directory but not
 * quotas, and as configuring catch-all on the domain; the endpoint paths and payloads below must be checked
 * against the API of the deployed Stalwart version before production use.
 */
export class StalwartMailServer implements MailServer {
  readonly name = 'stalwart';
  constructor(private url: string, private token: string) {}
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
