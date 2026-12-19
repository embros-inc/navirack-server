import { afterEach, describe, expect, it } from 'vitest';
import { isPrivateAddress, assertPublicHttps, assertAllowedHost } from './lib/ssrf.js';

// Hermetic: every host is a literal IP, so assertAllowedHost does no DNS lookup.
afterEach(() => { delete process.env.NAVIRACK_SSRF_ALLOW; });

describe('SSRF address classification', () => {
  it('marks loopback, private, link-local, CGNAT and metadata addresses as private', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.9.1', '172.31.255.1', '192.168.1.1',
      '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });
  it('marks public addresses as public', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.0.1', '172.32.0.1', '2606:4700::1']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

describe('assertPublicHttps', () => {
  it('refuses http and private https targets', async () => {
    await expect(assertPublicHttps('http://8.8.8.8/x')).rejects.toThrow();
    await expect(assertPublicHttps('https://127.0.0.1/x')).rejects.toThrow();
    await expect(assertPublicHttps('https://169.254.169.254/latest/meta-data')).rejects.toThrow();
    await expect(assertPublicHttps('https://[::1]/x')).rejects.toThrow();
  });
  it('accepts a public https target', async () => {
    await expect(assertPublicHttps('https://8.8.8.8/archive.tar.gz')).resolves.toBeUndefined();
  });
});

describe('admin allow-list (NAVIRACK_SSRF_ALLOW)', () => {
  it('re-permits a specific private IP or CIDR but nothing else', async () => {
    process.env.NAVIRACK_SSRF_ALLOW = '10.0.0.5, 192.168.10.0/24';
    await expect(assertAllowedHost('10.0.0.5')).resolves.toBeUndefined();
    await expect(assertAllowedHost('192.168.10.42')).resolves.toBeUndefined();
    await expect(assertAllowedHost('10.0.0.6')).rejects.toThrow();
    await expect(assertAllowedHost('192.168.11.1')).rejects.toThrow();
  });
});
