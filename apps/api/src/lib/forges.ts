/**
 * Forge connections (schema 49): an account on GitHub, GitLab, Gitea/Forgejo or Bitbucket, reached with a personal
 * access token. Navirack uses it to list the account's repositories and, when a site is created from one, to add a
 * read-only deploy key and a push webhook to that repository, so nothing has to be copied by hand.
 *
 * Every call goes to the connection's HTTPS address only (public hosts, no redirects); the token never leaves the panel
 * except in the Authorization header of these calls.
 */
import { t } from './i18n.js';

export type ForgeProvider = 'github' | 'gitlab' | 'gitea' | 'bitbucket';
export const FORGE_PROVIDERS: ForgeProvider[] = ['github', 'gitlab', 'gitea', 'bitbucket'];

/** Default web address of each hosted forge; Gitea/Forgejo has none (always self-hosted or Codeberg). */
export const FORGE_DEFAULT_URL: Record<ForgeProvider, string | null> = {
  github: 'https://github.com', gitlab: 'https://gitlab.com', gitea: null, bitbucket: 'https://bitbucket.org',
};

export interface ForgeRepo { full_name: string; private: boolean; default_branch: string; ssh_url: string; https_url: string }
export interface ForgeAccess { provider: ForgeProvider; url: string; token: string; username?: string | null }
export type ForgeFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'error' }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

/** Web address as stored: https, no path (GitLab and Gitea may live under a path prefix), no trailing slash, no credentials. */
export function normalizeForgeUrl(v: string): string | null {
  let u: URL;
  try { u = new URL(v.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
}

/** API root of a forge from its web address. */
export function apiBase(provider: ForgeProvider, url: string): string {
  if (provider === 'github') return url === 'https://github.com' ? 'https://api.github.com' : `${url}/api/v3`;
  if (provider === 'gitlab') return `${url}/api/v4`;
  if (provider === 'gitea') return `${url}/api/v1`;
  return 'https://api.bitbucket.org/2.0';
}

function headers(a: ForgeAccess): Record<string, string> {
  const h: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'navirack' };
  if (a.provider === 'github') h.authorization = `Bearer ${a.token}`;
  else if (a.provider === 'gitlab') h['private-token'] = a.token;
  else if (a.provider === 'gitea') h.authorization = `token ${a.token}`;
  else h.authorization = `Basic ${Buffer.from(`${a.username ?? ''}:${a.token}`).toString('base64')}`;
  return h;
}

async function call(f: ForgeFetch, a: ForgeAccess, method: string, path: string, body?: unknown): Promise<any> {
  const r = await f(`${apiBase(a.provider, a.url)}${path}`, { method, headers: headers(a), body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error' });
  if (r.status === 401 || r.status === 403) throw new Error(t('the forge refused the token (expired, or missing rights)'));
  if (r.status === 404) throw new Error(t('not found on the forge (or the token cannot see it)'));
  if (r.status === 422 || r.status === 409) {
    const j = await r.json().catch(() => ({}));
    const already = JSON.stringify(j).toLowerCase();
    if (already.includes('already') || already.includes('has already been taken') || already.includes('exists')) return { already: true };
    throw new Error(t('the forge refused the request ({status})', { status: r.status }));
  }
  if (!r.ok) throw new Error(t('the forge answered {status}', { status: r.status }));
  return r.status === 204 ? {} : r.json();
}

/** Account name behind the token (also proves the token works). */
export async function forgeAccount(f: ForgeFetch, a: ForgeAccess): Promise<string> {
  const u = await call(f, a, 'GET', '/user');
  const name = u.login ?? u.username ?? u.nickname;
  if (typeof name !== 'string' || !name) throw new Error(t('unexpected answer from the forge'));
  return name;
}

const enc = (fullName: string) => fullName.split('/').map(encodeURIComponent).join('/');

/** One page (50) of the account's repositories, most recently active first. */
export async function forgeRepos(f: ForgeFetch, a: ForgeAccess, page = 1, search = ''): Promise<ForgeRepo[]> {
  const q = encodeURIComponent(search);
  let list: ForgeRepo[];
  if (a.provider === 'github') {
    const rows = await call(f, a, 'GET', `/user/repos?per_page=50&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`);
    list = rows.map((r: any) => ({ full_name: r.full_name, private: !!r.private, default_branch: r.default_branch ?? 'main', ssh_url: r.ssh_url, https_url: r.clone_url }));
  } else if (a.provider === 'gitlab') {
    const rows = await call(f, a, 'GET', `/projects?membership=true&simple=true&per_page=50&page=${page}&order_by=last_activity_at${q ? `&search=${q}` : ''}`);
    list = rows.map((r: any) => ({ full_name: r.path_with_namespace, private: r.visibility !== 'public', default_branch: r.default_branch ?? 'main', ssh_url: r.ssh_url_to_repo, https_url: r.http_url_to_repo }));
  } else if (a.provider === 'gitea') {
    const rows = await call(f, a, 'GET', `/user/repos?limit=50&page=${page}`);
    list = rows.map((r: any) => ({ full_name: r.full_name, private: !!r.private, default_branch: r.default_branch ?? 'main', ssh_url: r.ssh_url, https_url: r.clone_url }));
  } else {
    const r = await call(f, a, 'GET', `/repositories?role=member&pagelen=50&page=${page}&sort=-updated_on${q ? `&q=${encodeURIComponent(`name~"${search.replace(/"/g, '')}"`)}` : ''}`);
    list = (r.values ?? []).map((x: any) => ({
      full_name: x.full_name, private: !!x.is_private, default_branch: x.mainbranch?.name ?? 'main',
      ssh_url: x.links?.clone?.find((c: any) => c.name === 'ssh')?.href ?? `git@bitbucket.org:${x.full_name}.git`,
      https_url: x.links?.clone?.find((c: any) => c.name === 'https')?.href?.replace(/^https:\/\/[^@/]+@/, 'https://') ?? `https://bitbucket.org/${x.full_name}.git`,
    }));
  }
  const s = search.toLowerCase();
  return list.filter((r) => typeof r.full_name === 'string' && (!s || r.full_name.toLowerCase().includes(s)));
}

/** Adds a read-only deploy key to the repository (an identical key already there is fine). */
export async function forgeAddDeployKey(f: ForgeFetch, a: ForgeAccess, fullName: string, title: string, publicKey: string): Promise<void> {
  const p = enc(fullName);
  if (a.provider === 'github') await call(f, a, 'POST', `/repos/${p}/keys`, { title, key: publicKey, read_only: true });
  else if (a.provider === 'gitlab') await call(f, a, 'POST', `/projects/${encodeURIComponent(fullName)}/deploy_keys`, { title, key: publicKey, can_push: false });
  else if (a.provider === 'gitea') await call(f, a, 'POST', `/repos/${p}/keys`, { title, key: publicKey, read_only: true });
  else await call(f, a, 'POST', `/repositories/${p}/deploy-keys`, { label: title, key: publicKey });
}

/** Adds a push webhook to the repository, signed with the environment's secret (see services/automation.ts parsePush). */
export async function forgeAddWebhook(f: ForgeFetch, a: ForgeAccess, fullName: string, url: string, secret: string): Promise<void> {
  const p = enc(fullName);
  if (a.provider === 'github') await call(f, a, 'POST', `/repos/${p}/hooks`, { name: 'web', active: true, events: ['push'], config: { url, content_type: 'json', secret, insecure_ssl: '0' } });
  else if (a.provider === 'gitlab') await call(f, a, 'POST', `/projects/${encodeURIComponent(fullName)}/hooks`, { url, token: secret, push_events: true, enable_ssl_verification: true });
  else if (a.provider === 'gitea') await call(f, a, 'POST', `/repos/${p}/hooks`, { type: 'gitea', active: true, events: ['push'], config: { url, content_type: 'json', secret } });
  else await call(f, a, 'POST', `/repositories/${p}/hooks`, { description: 'Navirack', url, active: true, events: ['repo:push'], secret });
}

/** The full name ("owner/repo") is what the forge shows; refused if it could escape the API path. */
export function isRepoFullName(v: string): boolean {
  return v.length <= 300 && /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+){1,5}$/.test(v) && !v.split('/').some((s) => s === '.' || s === '..');
}
