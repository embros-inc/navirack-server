/**
 * Minimal Kubernetes API client (no client library): plain HTTPS with Node's http/https modules, and pods/exec over
 * WebSocket with `ws` (already installed with @fastify/websocket).
 *
 * Credentials: the service-account token and the CA bundle are read from files (or K8S_TOKEN from the environment),
 * never put on a command line, never logged, and masked out of every error message. In the cluster, the projected
 * token of the pod is re-read every minute (bound tokens rotate).
 */
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Readable } from 'node:stream';
import WebSocket from 'ws';
import { t } from '../lib/i18n.js';

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

export interface KubeConnection {
  /** API server, e.g. https://10.43.0.1:443 (http:// only for tests). */
  server: string;
  /** Current bearer token (re-read from its file when it comes from one). */
  token: () => string;
  /** CA bundle of the API server; absent: the system's CAs. */
  ca?: Buffer;
  /** Where the connection came from, for the status page (never the token). */
  source: 'in-cluster' | 'configured';
}

/** Reads a token file at most once a minute. */
function tokenFile(file: string): () => string {
  let cached = '', at = 0;
  return () => {
    if (!cached || Date.now() - at > 60_000) {
      try { cached = readFileSync(file, 'utf8').trim(); at = Date.now(); } catch { if (!cached) throw new Error(`jeton Kubernetes illisible (${file})`); }
    }
    return cached;
  };
}

/**
 * Connection from the environment:
 *  - K8S_API_URL + K8S_TOKEN_FILE (or K8S_TOKEN) + K8S_CA_FILE: panel outside the cluster (token of a service account);
 *  - otherwise, inside a pod: KUBERNETES_SERVICE_HOST/PORT and the mounted service-account token and CA.
 */
export function loadKubeConnection(env: NodeJS.ProcessEnv = process.env): KubeConnection {
  if (env.K8S_API_URL) {
    const server = env.K8S_API_URL.replace(/\/+$/, '');
    if (!/^https:\/\//.test(server) && env.NODE_ENV === 'production') throw new Error(t('K8S_API_URL must be https:// in production'));
    let token: () => string;
    if (env.K8S_TOKEN_FILE) token = tokenFile(env.K8S_TOKEN_FILE);
    else if (env.K8S_TOKEN) { const t = env.K8S_TOKEN.trim(); token = () => t; }
    else throw new Error(t('K8S_TOKEN_FILE (or K8S_TOKEN) is required with K8S_API_URL'));
    let ca: Buffer | undefined;
    if (env.K8S_CA_FILE) { try { ca = readFileSync(env.K8S_CA_FILE); } catch { throw new Error(t('unreadable Kubernetes certificate authority ({K8S_CA_FILE})', { K8S_CA_FILE: env.K8S_CA_FILE })); } }
    return { server, token, ca, source: 'configured' };
  }
  if (env.KUBERNETES_SERVICE_HOST) {
    const host = env.KUBERNETES_SERVICE_HOST.includes(':') ? `[${env.KUBERNETES_SERVICE_HOST}]` : env.KUBERNETES_SERVICE_HOST;
    let ca: Buffer | undefined;
    try { ca = readFileSync(`${SA_DIR}/ca.crt`); } catch { throw new Error(t('service account certificate not found (token mount turned off?)')); }
    return { server: `https://${host}:${env.KUBERNETES_SERVICE_PORT ?? '443'}`, token: tokenFile(env.K8S_TOKEN_FILE ?? `${SA_DIR}/token`), ca, source: 'in-cluster' };
  }
  throw new Error(t('Kubernetes: neither K8S_API_URL nor in-cluster configuration (KUBERNETES_SERVICE_HOST)'));
}

/** Error of the API, with every secret masked (token, values of the object sent). */
export class KubeError extends Error {
  constructor(public status: number, public reason: string, message: string) { super(message); }
}

export function maskAll(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('••••');
  // URL credentials (git addresses with a token) and bearer tokens, whatever produced them.
  return out.replace(/(https?:\/\/)[^/@\s"']+@/g, '$1•••@').replace(/(bearer\s+)[A-Za-z0-9._\-]+/gi, '$1••••');
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | string[] | undefined>;
  contentType?: string;
  /** Values to mask in errors (e.g. the data of a Secret being written). */
  secrets?: string[];
  /** Return the body as text (pods/log). */
  text?: boolean;
  timeoutMs?: number;
}

export interface ExecResult { exitCode: number; stdout: Buffer; stderr: Buffer }

function queryString(q: RequestOptions['query']): string {
  if (!q) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) p.append(k, x); else p.append(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export class KubeClient {
  constructor(public conn: KubeConnection) {}

  async request<T = any>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    const url = new URL(this.conn.server + path + queryString(opts.query));
    const token = this.conn.token();
    const secrets = [token, ...(opts.secrets ?? [])];
    const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: opts.text ? '*/*' : 'application/json' };
    if (payload) { headers['content-type'] = opts.contentType ?? 'application/json'; headers['content-length'] = String(payload.length); }
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = send(url, { method, headers, ...(url.protocol === 'https:' && this.conn.ca ? { ca: this.conn.ca } : {}), timeout: opts.timeoutMs ?? 30_000 }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size <= 32 * 1024 * 1024) chunks.push(c); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error(t('timed out'))));
      req.on('error', (e) => reject(new KubeError(0, 'Unreachable', `Kubernetes injoignable (${method} ${url.pathname}) : ${maskAll(e.message, secrets)}`)));
      if (payload) req.write(payload);
      req.end();
    });
    if (status < 200 || status >= 300) {
      let reason = String(status), message = text.slice(0, 300);
      try { const s = JSON.parse(text); reason = s.reason ?? reason; message = s.message ?? message; } catch { /* not a Status object */ }
      throw new KubeError(status, reason, `Kubernetes ${method} ${url.pathname} → ${status} : ${maskAll(message, secrets)}`);
    }
    if (opts.text) return text as T;
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** GET, null when the object does not exist. */
  async get<T = any>(path: string): Promise<T | null> {
    try { return await this.request<T>('GET', path); } catch (e) { if (e instanceof KubeError && e.status === 404) return null; throw e; }
  }

  async list<T = any>(path: string, labelSelector?: string): Promise<T[]> {
    const r = await this.request<{ items?: T[] }>('GET', path, undefined, { query: { labelSelector } });
    return r.items ?? [];
  }

  /** Server-side apply (create or update) with the field manager "navirack". [P-1] apply-patch accepted as JSON. */
  async apply<T = any>(path: string, obj: unknown, secrets?: string[]): Promise<T> {
    return this.request<T>('PATCH', path, obj, { contentType: 'application/apply-patch+yaml', query: { fieldManager: 'navirack', force: true }, secrets });
  }

  async mergePatch<T = any>(path: string, patch: unknown): Promise<T> {
    return this.request<T>('PATCH', path, patch, { contentType: 'application/merge-patch+json' });
  }

  async create<T = any>(path: string, obj: unknown, secrets?: string[]): Promise<T> {
    return this.request<T>('POST', path, obj, { secrets });
  }

  /** DELETE, ignoring objects already gone. */
  async delete(path: string): Promise<void> {
    try { await this.request('DELETE', path, { kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: 'Background' }); }
    catch (e) { if (!(e instanceof KubeError && e.status === 404)) throw e; }
  }

  /**
   * pods/exec over WebSocket (channel protocol v5, v4 as fallback): byte 0 of each frame is the channel
   * (0 stdin, 1 stdout, 2 stderr, 3 status). The command is an argument vector: no shell is involved unless the
   * command itself starts one, so paths passed as arguments are never interpreted.
   * [P-1] Checked against a fake API server only; to check on a real API server (protocol negotiation, status frame).
   */
  exec(ns: string, pod: string, container: string, command: string[], opts: { stdin?: Buffer | Readable; timeoutMs?: number; maxOutput?: number } = {}): Promise<ExecResult> {
    const base = this.conn.server.replace(/^http/, 'ws');
    const path = `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(pod)}/exec`;
    const url = base + path + queryString({ container, command, stdout: 1, stderr: 1, stdin: opts.stdin ? 1 : undefined });
    const token = this.conn.token();
    const max = opts.maxOutput ?? 64 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, ['v5.channel.k8s.io', 'v4.channel.k8s.io'], {
        headers: { authorization: `Bearer ${token}` }, ...(this.conn.ca ? { ca: this.conn.ca } : {}), handshakeTimeout: 15_000,
      });
      const out: Buffer[] = [], err: Buffer[] = [];
      let size = 0, status: any = null, done = false;
      const finish = (f: () => void) => { if (!done) { done = true; clearTimeout(timer); try { ws.close(); } catch { /* closed */ } f(); } };
      const timer = setTimeout(() => finish(() => resolve({ exitCode: 124, stdout: Buffer.concat(out), stderr: Buffer.concat([...err, Buffer.from('\n[délai dépassé]')]) })), opts.timeoutMs ?? 120_000);
      ws.on('open', () => {
        if (!opts.stdin) return;
        // Stdin in chunks; v5 can also signal its end (channel 255, then the stream number).
        const end = () => { if (ws.protocol === 'v5.channel.k8s.io') ws.send(Buffer.from([255, 0])); };
        if (Buffer.isBuffer(opts.stdin)) {
          for (let i = 0; i < opts.stdin.length || i === 0; i += 256 * 1024) ws.send(Buffer.concat([Buffer.from([0]), opts.stdin.subarray(i, i + 256 * 1024)]));
          return end();
        }
        const input = opts.stdin;
        ws.on('close', () => input.destroy());
        void (async () => { // one piece at a time: the next is read once this one has left
          for await (const c of input) await new Promise<void>((ok, ko) => ws.send(Buffer.concat([Buffer.from([0]), c as Buffer]), (e) => (e ? ko(e) : ok())));
          end();
        })().catch((e) => finish(() => reject(e as Error)));
      });
      ws.on('message', (data: Buffer) => {
        const b = Buffer.isBuffer(data) ? data : Buffer.from(data as any);
        if (!b.length) return;
        const ch = b[0], body = b.subarray(1);
        if (ch === 1 || ch === 2) { size += body.length; if (size > max) return finish(() => reject(new Error('sortie trop volumineuse'))); (ch === 1 ? out : err).push(body); }
        else if (ch === 3) { try { status = JSON.parse(body.toString('utf8')); } catch { status = { status: 'Failure', message: body.toString('utf8') }; } }
      });
      ws.on('unexpected-response', (_req, res) => {
        let text = '';
        res.on('data', (c: Buffer) => { text += c.toString('utf8'); });
        res.on('end', () => {
          let msg = text.slice(0, 300);
          try { msg = JSON.parse(text).message ?? msg; } catch { /* not JSON */ }
          finish(() => reject(new KubeError(res.statusCode ?? 0, 'ExecRefused', `Kubernetes exec ${path} → ${res.statusCode} : ${maskAll(msg, [token])}`)));
        });
      });
      ws.on('error', (e) => finish(() => reject(new KubeError(0, 'Unreachable', `Kubernetes exec injoignable : ${maskAll(e.message, [token])}`))));
      ws.on('close', () => finish(() => {
        let exitCode = 0;
        if (status && status.status !== 'Success') {
          const cause = (status.details?.causes ?? []).find((c: any) => c.reason === 'ExitCode');
          if (status.reason === 'NonZeroExitCode' && cause) exitCode = Number(cause.message) || 1;
          else return reject(new KubeError(500, status.reason ?? 'ExecFailed', t('Kubernetes exec: {value}', { value: maskAll(String(status.message ?? 'échec'), [token]) })));
        }
        resolve({ exitCode, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
      }));
    });
  }
}
