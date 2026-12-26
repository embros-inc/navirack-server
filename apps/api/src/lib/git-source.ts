/**
 * Git sources: reading a repository address (HTTPS or SSH), putting an access token into an HTTPS address for one
 * fetch, and checking the SSH host keys of the big forges against the fingerprints they publish. A host that is
 * not pinned here is trusted on first use: its keys are read once when the deploy key is created, shown to the
 * user and stored; every fetch then checks them (StrictHostKeyChecking=yes on the agent).
 */
import { fingerprint } from './sshkeys.js';
import { t } from './i18n.js';

export interface GitAddress { protocol: 'https' | 'ssh'; host: string; port: number; path: string }

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PATH = /^(?:[A-Za-z0-9._~/-]|%20){1,300}$/; // %20: Azure DevOps projects have spaces in their names

/** https://host/owner/repo(.git), ssh://git@host[:port]/owner/repo.git or git@host:owner/repo.git; null otherwise. */
export function parseGitAddress(input: string): GitAddress | null {
  const s = input.trim();
  if (s.length > 500 || /[\s\x00-\x1f]/.test(s) || s.startsWith('-')) return null;
  let m = /^git@([^:/]+):(.+)$/.exec(s);
  if (m) return check({ protocol: 'ssh', host: m[1].toLowerCase(), port: 22, path: m[2] });
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.search || u.hash) return null;
  if (u.protocol === 'https:') {
    if (u.port && u.port !== '443') return check({ protocol: 'https', host: u.hostname.toLowerCase(), port: Number(u.port), path: u.pathname.slice(1) });
    return check({ protocol: 'https', host: u.hostname.toLowerCase(), port: 443, path: u.pathname.slice(1) });
  }
  if (u.protocol === 'ssh:') {
    if (u.password) return null;
    return check({ protocol: 'ssh', host: u.hostname.toLowerCase(), port: u.port ? Number(u.port) : 22, path: u.pathname.slice(1) });
  }
  return null;
}
function check(a: GitAddress): GitAddress | null {
  if (!HOST.test(a.host) || !PATH.test(a.path) || a.path.split('/').includes('..') || a.port < 1 || a.port > 65535) return null;
  return a;
}

/** Address without any credential, for display and logs. */
export function displayAddress(input: string): string {
  return input.replace(/^(https?:\/\/)[^/@\s]+@/, '$1');
}

/** User name each forge expects with an access token over HTTPS. */
export function tokenUser(host: string): string {
  if (host === 'gitlab.com' || host.startsWith('gitlab.')) return 'oauth2';
  if (host === 'bitbucket.org') return 'x-token-auth';
  return 'x-access-token';
}

/** HTTPS address carrying the token, for one fetch on the agent (which never stores it in the repository). */
export function withToken(repo: string, token: string, username?: string | null): string {
  const a = parseGitAddress(repo);
  if (!a || a.protocol !== 'https') throw new Error(t('An access token needs an HTTPS address'));
  const u = new URL(displayAddress(repo));
  u.username = encodeURIComponent(username || tokenUser(a.host));
  u.password = encodeURIComponent(token);
  return u.toString();
}

/**
 * SHA256 fingerprints published by the forges. Keys read for these hosts must all be among them, or the deploy key
 * is refused (someone in the middle). Sources: GitHub and GitLab documentation, https://bitbucket.org/site/ssh.
 */
export const PINNED_HOST_KEYS: Record<string, string[]> = {
  'github.com': ['SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU', 'SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM', 'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s'],
  'gitlab.com': ['SHA256:eUXGGm1YGsMAS7vkcx6JOJdOGHPem5gQp4taiCfCLB8', 'SHA256:HbW3g8zUjNSksFbqTiUWPWg2Bq1x8xdGUrliXFzSnUw', 'SHA256:ROQFvPThGrW4RuWLoL9tq9I9zJ42fK4XywyRtbOz/EQ'],
  'bitbucket.org': ['SHA256:ybgmFkzwOSotHTHLJgHO0QN8L0xErw6vd0VhFA9m3SM', 'SHA256:FC73VB6C4OQLSCrjEayhMp9UMxS97caD/Yyi2bhW/J0', 'SHA256:46OSHA1Rmj8E8ERTC6xkNcmGOw9oFxYr0WF6zWW8l1E'],
};

export interface HostKeyCheck { knownHosts: string; fingerprints: string[]; pinned: boolean }

/**
 * Keeps the well-formed host key lines of `host` (as ssh-keyscan prints them) and checks them against the pinned
 * fingerprints when the host has some. Throws when nothing usable remains or a pinned host shows another key.
 */
export function checkHostKeys(host: string, port: number, lines: string[]): HostKeyCheck {
  const label = port === 22 ? host : `[${host}]:${port}`;
  const keys = lines.map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 3 && p[0] === label
    && /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa)$/.test(p[1]) && /^[A-Za-z0-9+/]+={0,3}$/.test(p[2]));
  if (!keys.length) throw new Error(t('no SSH host key received from {value}', { value: label }));
  const fingerprints = keys.map((p) => fingerprint(`${p[1]} ${p[2]}`));
  const pins = PINNED_HOST_KEYS[host];
  if (pins && port === 22) {
    const unknown = fingerprints.filter((f) => !pins.includes(f));
    if (unknown.length) throw new Error(t('host key of {host} does not match the published one ({value}): connection refused', { host, value: unknown.join(', ') }));
  }
  return { knownHosts: keys.map((p) => `${label} ${p[1]} ${p[2]}`).join('\n'), fingerprints, pinned: !!pins && port === 22 };
}
