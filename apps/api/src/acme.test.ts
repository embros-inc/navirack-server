import { describe, expect, it } from 'vitest';
import { X509Certificate } from 'node:crypto';
import { AcmeClient } from './lib/acme.js';
import { fakeAcme } from './lib/acme-fake.js';
import { newKey } from './lib/x509.js';

describe('client ACME (DNS-01)', () => {
  it('compte, commande, TXT écrits puis retirés, certificat émis pour la clé du site', async () => {
    const txt = new Map<string, string[]>();
    const acme = fakeAcme(async (name) => txt.get(name) ?? []);
    const client = new AcmeClient({ directory: acme.directory, fetch: acme.fetch, waitMs: 0, pollMs: 0 }, { keyPem: AcmeClient.newAccountKey(), kid: null });
    const dns = {
      add: async (d: string, v: string) => { const n = `_acme-challenge.${d}`; txt.set(n, [...(txt.get(n) ?? []), v]); return v; },
      remove: async (d: string, v: string) => { const n = `_acme-challenge.${d}`; txt.set(n, (txt.get(n) ?? []).filter((x) => x !== v)); },
    };
    const k = newKey();
    const chain = await client.issue(['kouadio.ci', 'www.kouadio.ci'], k.key, dns);
    const x = new X509Certificate(chain);
    expect(x.checkPrivateKey(k.key)).toBe(true);
    expect(x.checkHost('www.kouadio.ci')).toBe('www.kouadio.ci');
    expect(client.account.kid).toMatch(/acct\/0$/);
    expect([...txt.values()].flat()).toEqual([]); // challenge records removed
    expect(acme.stats.validated).toEqual(['kouadio.ci', 'www.kouadio.ci']);
    // Same account reused (kid), second order.
    await client.issue(['kouadio.ci'], newKey().key, dns);
    expect(acme.stats.orders).toBe(2);
  });

  it('TXT absent : erreur claire, rien laissé dans la zone', async () => {
    const acme = fakeAcme(async () => []);
    const client = new AcmeClient({ directory: acme.directory, fetch: acme.fetch, waitMs: 0, pollMs: 0 }, { keyPem: AcmeClient.newAccountKey(), kid: null });
    let removed = 0;
    await expect(client.issue(['kouadio.ci'], newKey().key, { add: async () => 'x', remove: async () => { removed++; } })).rejects.toThrow(/validation DNS refusé/);
    expect(removed).toBe(1);
  });
});
