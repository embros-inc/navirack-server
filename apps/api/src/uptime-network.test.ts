import { describe, expect, it } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import http from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { egressFetch, EgressRefused, type EgressTimings } from './lib/egress.js';
import { failureText } from './services/uptime.js';

const to = (...ips: string[]) => async () => ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

describe('the panel visiting the sites', () => {
  it('an address without a route is an error of that visit, not the end of the panel', async () => {
    // 255.255.255.255 fails at once inside connect(), like IPv6 on a server that has none.
    for (const ip of ['255.255.255.255', '2001:db8::1']) {
      await expect(egressFetch('https://site.test/', { scope: 'team', timeoutMs: 3000, resolver: to(ip) })).rejects.toThrow();
    }
  });

  it('tries every address of a site before calling it down, and still says where the time went', async () => {
    const srv = http.createServer((_q, r) => r.end('ok'));
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const { port } = srv.address() as AddressInfo;
    let timings: EgressTimings | undefined;
    // Nothing listens on 127.0.0.2 with this port.
    const r = await egressFetch(`http://site.test:${port}/`, { scope: 'team', httpsOnly: false, resolver: to('127.0.0.2', '127.0.0.1'), onTimings: (x) => { timings = x; } });
    expect(await r.text()).toBe('ok');
    expect(timings!.connect).toBeGreaterThan(0);
    expect(timings!.tls).toBe(0);
    srv.close();
  });

  it('the reason given to a customer never names an internal address or certificate', () => {
    const err = (code: string, message: string) => Object.assign(new Error(message), { code });
    const texts = [err('ECONNREFUSED', 'connect ECONNREFUSED 10.0.0.7:443'), err('EHOSTUNREACH', 'connect EHOSTUNREACH 10.0.0.8:443'),
      err('ERR_TLS_CERT_ALTNAME_INVALID', "Host: a.ci. is not in the cert's altnames: DNS:vault.internal.corp")].map(failureText);
    expect(texts.join()).not.toMatch(/10\.0|vault|ECONN/);
    expect(texts[0]).toBe(texts[1]); // a machine that refuses and one that does not exist look the same
    expect(failureText(new EgressRefused('why'))).toBe('why');
  });
});

describe.skipIf(spawnSync('php', ['-v']).status !== 0)('WordPress tasks started by a visit (prepend.php)', () => {
  const file = new URL('../../../packs/php/images/prepend/prepend.php', import.meta.url).pathname;
  const call = async (args: string, ini: string[] = []) => {
    let seen = '';
    const srv = createServer((s) => s.on('data', (d) => { seen += d; s.end('HTTP/1.1 200 OK\r\n\r\n'); }));
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const code = `require '${file}'; $f = $GLOBALS['wp_filter']['pre_http_request'][10]['navirack_cron']['function'];
      echo $f(false, ${args}, 'https://blog.ci/sub/wp-cron.php?doing_wp_cron=1.5') === false ? 'usual' : 'direct';`;
    const { stdout } = await promisify(execFile)('php', [...ini, '-r', code], { env: { ...process.env, PORT: String((srv.address() as AddressInfo).port) } });
    srv.close();
    return { stdout, seen };
  };
  it('goes straight to the container', async () => {
    const r = await call(`['blocking' => false, 'headers' => [], 'cookies' => []]`);
    expect(r.stdout).toBe('direct');
    expect(r.seen).toContain('POST /sub/wp-cron.php?doing_wp_cron=1.5 HTTP/1.1\r\nHost: blog.ci\r\nX-Forwarded-Proto: https');
  });
  it('leaves WordPress its usual call when the site added a password, or PHP cannot open a connection', async () => {
    expect(await call(`['blocking' => false, 'headers' => ['Authorization' => 'Basic eA==']]`)).toEqual({ stdout: 'usual', seen: '' });
    expect((await call(`['blocking' => false]`, ['-d', 'disable_functions=stream_socket_client'])).stdout).toBe('usual');
    expect((await call(`['blocking' => true]`)).stdout).toBe('usual');
  });
});
