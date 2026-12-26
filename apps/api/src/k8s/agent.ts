/**
 * Agent features of an environment on the Kubernetes engine. The host agent works on Docker volumes of its own
 * server; on a cluster the site's files live in a PersistentVolumeClaim mounted in its pod, so the
 * environment-scoped calls are redirected here:
 *   - implemented through pods/exec in the running site container (same image, volume and variables, as the
 *     site's own non-root user): file manager, command execution, volume size; pods/log for the application log;
 *     metrics.k8s.io for CPU and memory;
 *   - not yet available (explicit error, never a silent fallback to the Docker host): backups and restores, WP-CLI,
 *     malware scans and quarantine, imports, copies between environments. See README "Kubernetes (support no. 2)".
 * Host-level calls (system state, SSH events, panel backup…) and the shared MariaDB calls go to the host agent as
 * before.
 *
 * Paths: the panel sends paths already normalized inside the volume; the script below resolves them again under the
 * volume root and refuses anything (symbolic links included) that leads outside it. [P-1] relies on sh, readlink -f,
 * stat -c, head -c and timeout in the site image (busybox and coreutils both have them; distroless images do not).
 */
import type { Readable } from 'node:stream';
import type { Agent, FileEntry } from '../agent.js';
import type { Queryable } from '../db/index.js';
import { KubernetesOrchestrator } from '../orchestrator-kubernetes.js';
import { clientNamespace, SITE_CONTAINER } from './manifests.js';
import { t } from '../lib/i18n.js';

/** Every operation receives its paths as positional arguments ($2…): they never reach a shell parser. */
export const FS_SCRIPT = [
  'set -u; op=$1; R=$(readlink -f -- "$2") || exit 3',
  'inside() { case "$1" in "$R"|"$R"/*) return 0;; esac; return 1; }',
  'real() { p=$(readlink -f -- "$1") || return 1; inside "$p" || return 1; printf %s "$p"; }',
  // A target that may not exist yet (or a symbolic link itself): real parent + last component.
  'dest() { d=$(dirname -- "$1"); b=$(basename -- "$1"); case "$b" in ""|.|..|/) return 1;; esac; pd=$(real "$d") || return 1; printf %s/%s "${pd%/}" "$b"; }',
  'out() { echo "$1" >&2; exit 3; }',
  'case "$op" in',
  'stat) [ -e "$3" ] || [ -L "$3" ] || exit 2; p=$(real "$3") || out outside; stat -c "%F|%s|%Y" -- "$p";;',
  'list) p=$(real "$3") || out outside; [ -d "$p" ] || { echo notdir >&2; exit 4; }; cd -- "$p" || exit 1; for f in * .[!.]* ..?*; do if [ -e "$f" ] || [ -L "$f" ]; then stat -c "%F|%s|%Y|%n" -- "$f"; fi; done;;',
  'read) p=$(real "$3") || out outside; [ -f "$p" ] || { echo notfile >&2; exit 4; }; cat -- "$p";;',
  'write) t=$(dest "$3") || out outside; [ ! -d "$t" ] || { echo isdir >&2; exit 4; }; tmp="${t%/*}/.navirack-upload.$$"; if head -c "$4" > "$tmp" && [ "$(wc -c < "$tmp")" -eq "$4" ] && mv -f -- "$tmp" "$t"; then :; else rm -f -- "$tmp"; exit 1; fi;;',
  'mkdir) t=$(dest "$3") || out outside; mkdir -p -- "$t";;',
  'rename) s=$(dest "$3") || out outside; [ "$s" != "$R" ] || out root; t=$(dest "$4") || out outside; [ ! -e "$t" ] || { echo exists >&2; exit 5; }; mv -- "$s" "$t";;',
  'delete) [ -e "$3" ] || [ -L "$3" ] || exit 2; t=$(dest "$3") || out outside; [ "$t" != "$R" ] || out root; rm -rf -- "$t";;',
  'du) du -sk -- "$R" | cut -f1;;',
  'esac',
].join('\n');

const UNAVAILABLE = new Set(['backup', 'restore', 'restorePath', 'snapshotTables', 'verifyBackup', 'checkRepository', 'wpInventory', 'wpUpdate', 'wpRepairCore', 'scanMalware', 'scanMalwareMany', 'quarantine', 'restoreQuarantined',
  'wpSearchReplace', 'wpAvailableUpdates', 'wpMaintenance', 'wpSetPluginActive', 'wpAdmins', 'wpSetPassword', 'installApp', 'importSite', 'importCheck', 'checkDatabase', 'loadDatabase', 'uploadStart', 'uploadPiece', 'siteProgress', 'syncEnvironment']);

const enoent = (p: string) => Object.assign(new Error(`${p} introuvable`), { code: 'ENOENT' });

function parseStat(line: string, name: string): FileEntry {
  const [type, size, mtime] = line.split('|');
  return { name, type: type.startsWith('directory') ? 'dir' : 'file', size: Number(size) || 0, mtime: new Date((Number(mtime) || 0) * 1000).toISOString() };
}

export function kubernetesAgent(base: Agent, orch: KubernetesOrchestrator, db: () => Queryable): Agent {
  const k = orch.client;
  const nsOf = async (slug: string) => {
    const r = (await db().query(`SELECT c.slug, c.orchestrator_ref FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE e.slug=$1`, [slug])).rows[0];
    if (!r) throw new Error(`environnement ${slug} inconnu`);
    return /^navirack-[a-z0-9-]+$/.test(r.orchestrator_ref ?? '') ? r.orchestrator_ref as string : clientNamespace(r.slug);
  };
  /** op, then paths inside the volume (prefixed with its mount point), then plain arguments (a size). */
  const fs = async (slug: string, op: string, paths: string[], extra: string[] = [], stdin?: Buffer | Readable) => {
    const ns = await nsOf(slug);
    const { pod, volumePath } = await orch.sitePod(ns, slug);
    return k.exec(ns, pod, SITE_CONTAINER, ['sh', '-c', FS_SCRIPT, 'navirack-fs', op, volumePath, ...paths.map((p) => `${volumePath}${p}`), ...extra],
      { stdin, timeoutMs: stdin ? (Buffer.isBuffer(stdin) ? 300_000 : 3600_000) : 120_000 });
  };
  const check = (r: { exitCode: number; stderr: Buffer }, p: string) => {
    if (r.exitCode === 0) return;
    if (r.exitCode === 2) throw enoent(p);
    const why = r.stderr.toString('utf8').trim().split('\n').pop() ?? '';
    throw new Error(({ outside: t('{p}: path outside the site', { p }), root: t('the site root cannot be moved or deleted'), notdir: t('{p} is not a folder', { p }),
      notfile: t('{p} is not a file', { p }), isdir: t('{p} is a folder', { p }), exists: t('{p} already exists', { p }) } as Record<string, string>)[why] ?? t('operation refused on {p} (code {exitCode})', { p, exitCode: r.exitCode }));
  };

  const impl: Partial<Agent> = {
    async fsStat(slug, p) {
      const r = await fs(slug, 'stat', [p]);
      if (r.exitCode === 2) return null;
      check(r, p);
      return parseStat(r.stdout.toString('utf8').trim(), p === '/' ? '/' : p.slice(p.lastIndexOf('/') + 1));
    },
    async fsList(slug, p) {
      const r = await fs(slug, 'list', [p]);
      check(r, p);
      return r.stdout.toString('utf8').split('\n').filter(Boolean).map((l) => { const parts = l.split('|'); return parseStat(l, parts.slice(3).join('|')); });
    },
    async fsRead(slug, p) { const r = await fs(slug, 'read', [p]); check(r, p); return r.stdout; },
    // The script reads exactly data.length bytes from stdin (no end-of-stream signal needed).
    async fsWrite(slug, p, data) { const r = await fs(slug, 'write', [p], [String(data.length)], data); check(r, p); },
    async fsWriteFile(slug, p, file) { const r = await fs(slug, 'write', [p], [String(file.size)], file.open()); check(r, p); },
    async fsMkdir(slug, p) { check(await fs(slug, 'mkdir', [p]), p); },
    async fsRename(slug, from, to) { check(await fs(slug, 'rename', [from, to]), from); },
    async fsDelete(slug, p) { const r = await fs(slug, 'delete', [p]); if (r.exitCode !== 2) check(r, p); },
    /** In the running site container (not a separate tool container as with Docker), time-limited by `timeout`. */
    async exec(slug, command, timeoutS) {
      const ns = await nsOf(slug);
      const { pod } = await orch.sitePod(ns, slug);
      const s = Math.max(1, Math.min(3600, Math.floor(timeoutS)));
      const r = await k.exec(ns, pod, SITE_CONTAINER, ['timeout', String(s), 'sh', '-c', command], { timeoutMs: (s + 15) * 1000, maxOutput: 4 * 1024 * 1024 });
      return { exitCode: r.exitCode, output: Buffer.concat([r.stdout, r.stderr]).toString('utf8') };
    },
    async logs(slug, kind, lines) {
      // Access and error logs are those of the ingress controller and the application output on Kubernetes.
      if (kind !== 'app') return [];
      const ns = await nsOf(slug);
      const { pod } = await orch.sitePod(ns, slug);
      const text = await k.request<string>('GET', `/api/v1/namespaces/${ns}/pods/${pod}/log`, undefined, { text: true, query: { container: SITE_CONTAINER, tailLines: Math.max(1, Math.min(5000, lines)), timestamps: true } });
      return text.split('\n').filter(Boolean);
    },
    async healthCheck(slug) {
      try { const ns = await nsOf(slug); return (await orch.status(`${ns}/${slug}`)) === 'running'; } catch { return false; }
    },
    /** metrics.k8s.io (metrics-server) for CPU and memory, `du` in the pod for the volume. [P-1] */
    async usage(slug) {
      const ns = await nsOf(slug);
      const { pod } = await orch.sitePod(ns, slug);
      let cpuPct = 0, memMb = 0, diskMb = 0;
      try {
        const m = await k.request<any>('GET', `/apis/metrics.k8s.io/v1beta1/namespaces/${ns}/pods/${pod}`);
        const c = (m.containers ?? []).find((x: any) => x.name === SITE_CONTAINER);
        cpuPct = Math.round(cpuCores(c?.usage?.cpu) * 1000) / 10;
        memMb = Math.round(bytes(c?.usage?.memory) / 1048576);
      } catch { /* metrics-server not installed */ }
      try { const r = await fs(slug, 'du', []); if (r.exitCode === 0) diskMb = Math.round(Number(r.stdout.toString('utf8').trim()) / 1024); } catch { /* no du */ }
      return { cpuPct, memMb, diskMb };
    },
  };

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in impl) return (impl as any)[prop];
      if (typeof prop === 'string' && UNAVAILABLE.has(prop)) {
        return async () => { throw new Error(t('Feature not available with the Kubernetes engine for now (see README, “Kubernetes (support n°2)”)')); };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

function cpuCores(q: string | undefined): number {
  if (!q) return 0;
  const m = /^([0-9.]+)(n|u|m)?$/.exec(q);
  if (!m) return 0;
  const v = Number(m[1]);
  return m[2] === 'n' ? v / 1e9 : m[2] === 'u' ? v / 1e6 : m[2] === 'm' ? v / 1000 : v;
}
function bytes(q: string | undefined): number {
  if (!q) return 0;
  const m = /^([0-9.]+)(Ki|Mi|Gi|K|M|G)?$/.exec(q);
  if (!m) return 0;
  const f: Record<string, number> = { Ki: 1024, Mi: 1048576, Gi: 1073741824, K: 1e3, M: 1e6, G: 1e9 };
  return Number(m[1]) * (m[2] ? f[m[2]] : 1);
}
