import { describe, expect, it } from 'vitest';
import { dnsSummary, type HostInfo } from './agent-host.js';

describe('DNS servers of a machine, in one line', () => {
  const host = (dns?: HostInfo['dns']) => ({ dns }) as HostInfo;
  it('names the silent ones', () => {
    const self = { address: '172.19.0.1', ok: true, ms: 0, sites: true };
    expect(dnsSummary(host([self, { address: '9.9.9.9', ok: true, ms: 4, sites: false }]))).toEqual({ ok: true, detail: '172.19.0.1, 9.9.9.9 (4 ms)' });
    expect(dnsSummary(host([self, { address: '192.0.2.53', ok: false, ms: 0, sites: false }]))).toMatchObject({ ok: false, detail: expect.stringContaining('192.0.2.53') });
  });
  it('says nothing for an older agent', () => { expect(dnsSummary(host())).toBeNull(); expect(dnsSummary(null)).toBeNull(); });
});
