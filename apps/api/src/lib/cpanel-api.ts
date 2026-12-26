/**
 * The few calls made to a customer-level cPanel account (port 2083), with an API token ("Manage API Tokens") or the
 * account's password: check the access, ask for a full backup in the home directory, wait for it, download it.
 * Nothing is changed or deleted on the cPanel side besides that backup file.
 */
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { egressFetch, type EgressInit } from './egress.js';
import { t } from './i18n.js';

export interface CpanelAccess { host: string; user: string; auth: 'token' | 'password'; secret: string }
export type CpanelFetch = (url: string, init: EgressInit) => Promise<Response>;
const defaultFetch: CpanelFetch = (url, init) => egressFetch(url, { ...init, scope: 'team' });

export class CpanelClient {
  constructor(private access: CpanelAccess, private fetcher: CpanelFetch = defaultFetch) {}
  private headers() {
    const a = this.access;
    return { authorization: a.auth === 'token' ? `cpanel ${a.user}:${a.secret}` : `Basic ${Buffer.from(`${a.user}:${a.secret}`).toString('base64')}`, accept: '*/*' };
  }
  private async request(path: string, init: EgressInit = {}): Promise<Response> {
    let r: Response;
    try { r = await this.fetcher(`https://${this.access.host}:2083${path}`, { timeoutMs: 60_000, maxBytes: 8 * 1048576, ...init, headers: this.headers() }); }
    catch (e) {
      const m = String((e as Error).message ?? e);
      if (/certificate|self.signed|altname/i.test(m)) throw new Error(t('The certificate of {host} is not valid for this name: use the server name given by the host (often shown in cPanel, Server Information)', { host: this.access.host }));
      throw new Error(t('cPanel at {host} does not answer: {error}', { host: this.access.host, error: m }));
    }
    if (r.status === 401 || r.status === 403) { await r.body?.cancel(); throw new Error(t('cPanel refused the sign-in: check the user name and the token')); }
    return r;
  }
  private async json(path: string): Promise<any> {
    const r = await this.request(path);
    const body = await r.text();
    try { return JSON.parse(body); }
    catch { throw new Error(t('Unexpected answer from cPanel (HTTP {status})', { status: r.status })); }
  }
  private async uapi(call: string, params: Record<string, string> = {}): Promise<any> {
    const j = await this.json(`/execute/${call}?${new URLSearchParams(params)}`);
    const r = j.result ?? j;
    if (Number(r.status) !== 1) throw new Error(t('cPanel refused « {call} »: {error}', { call, error: (r.errors ?? []).join(' ') || '?' }));
    return r.data;
  }
  /** Number of mailboxes of the account; also proves that the access works. */
  async countMailboxes(): Promise<number> { return ((await this.uapi('Email/list_pops')) ?? []).filter((m: any) => String(m.email ?? '').includes('@')).length; }
  async homeDir(): Promise<string> {
    const home = String((await this.uapi('Variables/get_user_information', { name: 'home' }))?.home ?? '');
    if (!/^\/[A-Za-z0-9._/-]+$/.test(home)) throw new Error(t('cPanel did not give the home directory of the account'));
    return home;
  }
  async startBackup(): Promise<void> { await this.uapi('Backup/fullbackup_to_homedir', { homedir: 'include' }); }
  /** Full backups present in the home directory, with their state ("complete", "inprogress"…). */
  async listBackups(): Promise<{ file: string; complete: boolean; failed: boolean; time: number }[]> {
    const qs = new URLSearchParams({ cpanel_jsonapi_user: this.access.user, cpanel_jsonapi_apiversion: '2', cpanel_jsonapi_module: 'Backups', cpanel_jsonapi_func: 'listfullbackups' });
    const j = await this.json(`/json-api/cpanel?${qs}`);
    const rows = j.cpanelresult?.data;
    if (!Array.isArray(rows)) throw new Error(t('cPanel refused « {call} »: {error}', { call: 'Backups/listfullbackups', error: j.cpanelresult?.error ?? '?' }));
    return rows.filter((b: any) => /^[A-Za-z0-9._-]+\.tar\.gz$/.test(String(b.file ?? '')))
      .map((b: any) => ({ file: String(b.file), complete: /^complete$/i.test(String(b.status)), failed: /timeout|fail/i.test(String(b.status)), time: Number(b.time) || 0 }));
  }
  /** Downloads one backup to `path`. An HTML page instead of an archive means this host does not allow it. */
  async download(home: string, file: string, path: string, max: number, onBytes: (n: number) => Promise<void>): Promise<number> {
    const r = await this.request(`/download?${new URLSearchParams({ skipencode: '1', file: `${home}/${file}` })}`, { timeoutMs: 12 * 3600_000, maxBytes: max });
    if (r.status !== 200 || !r.body || /text\/html/i.test(r.headers.get('content-type') ?? '')) {
      await r.body?.cancel();
      throw new Error(t('cPanel made the backup {file} but does not let Navirack download it: download it from cPanel (File Manager), then send it on this page', { file }));
    }
    const expected = Number(r.headers.get('content-length') ?? 0);
    let n = 0;
    const count = new Transform({ transform(c: Buffer, _e, cb) { n += c.length; onBytes(n).then(() => cb(null, c), cb); } });
    await pipeline(Readable.fromWeb(r.body as any), count, createWriteStream(path, { mode: 0o600 }));
    if (expected && n !== expected) throw new Error(t('The archive is cut or damaged: transfer it again'));
    return n;
  }
}
