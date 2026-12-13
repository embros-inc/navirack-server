/**
 * Installs a secondary server from the panel, the way Coolify adds a server: the administrator gives the
 * address and an SSH key; the panel connects once, installs Docker and the agent in join mode with a
 * fresh server token and the panel's signing key, then forgets the key. From then on the agent keeps
 * the link by itself (outbound HTTPS, signed calls), and nothing is left open on the server.
 *
 * Secrets never reach a command line: the token travels in the script sent on the SSH session's
 * standard input, so it shows neither in `ps` nor in the shell history of the server.
 */
import { createHash } from 'node:crypto';
import type { Queryable } from '../db/index.js';
import { loadSsh2 } from '../lib/ssh2.js';
import { t } from '../lib/i18n.js';

export interface SshTarget { host: string; port: number; username: string; privateKey: string; passphrase?: string; hostKeySha256?: string }

const LOG_MAX = 64 * 1024;

/** The script run on the server (read by `sh -s`, so its content never shows in the process list). */
export function joinScript(o: { panelUrl: string; token: string; panelKey: string; installDocker: boolean }): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return [
    'set -eu',
    `NAVIRACK_JOIN_TOKEN=${q(o.token)}; export NAVIRACK_JOIN_TOKEN`,
    'command -v curl >/dev/null 2>&1 || { (apt-get update -qq && apt-get install -y -qq curl) >/dev/null 2>&1 || dnf install -y -q curl >/dev/null 2>&1 || { echo "curl is missing" >&2; exit 1; }; }',
    'f=$(mktemp)',
    `printf 'header = "Authorization: Bearer %s"\\n' "$NAVIRACK_JOIN_TOKEN" | curl -fsS --config - -o "$f" ${q(o.panelUrl + '/api/agent/install.sh')}`,
    `sh "$f" --join ${q(o.panelUrl)} --panel-key ${q(o.panelKey)} --yes${o.installDocker ? ' --install-docker' : ''}`,
    'rc=$?; rm -f "$f"; exit $rc',
    '',
  ].join('\n');
}

/** SHA256 fingerprint of a host key, as `ssh-keygen -lf` prints it. */
export const hostKeyFingerprint = (key: Buffer) => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

/**
 * Connects, runs the script as root (sudo -n for another user) and records the outcome on the server.
 * Resolves when the installation is over; never throws (the outcome is in the server's row).
 */
export async function installOverSsh(db: Queryable, serverId: number, target: SshTarget, script: string, timeoutMs = 20 * 60_000): Promise<'succeeded' | 'failed'> {
  let log = '';
  const add = (s: string) => { log += s; if (log.length > LOG_MAX) log = log.slice(-LOG_MAX); };
  let hostKey: string | null = null;
  const save = (status: 'succeeded' | 'failed') => db.query(`UPDATE servers SET install_status=$2, install_log=$3, install_host_key=$4, install_at=now() WHERE id=$1`, [serverId, status, log, hostKey]);
  try {
    const { Client } = await loadSsh2();
    const conn = new Client();
    const code = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => { conn.end(); reject(new Error(t('installation timed out'))); }, timeoutMs);
      conn.on('ready', () => {
        const cmd = target.username === 'root' ? 'sh -s' : 'sudo -n sh -s';
        conn.exec(cmd, (err, ch) => {
          if (err) { clearTimeout(timer); conn.end(); return reject(err); }
          ch.on('data', (d: Buffer) => add(d.toString('utf8')));
          ch.stderr.on('data', (d: Buffer) => add(d.toString('utf8')));
          ch.on('close', (c: number | null) => { clearTimeout(timer); conn.end(); resolve(c ?? 1); });
          ch.end(script);
        });
      });
      conn.on('error', (e) => { clearTimeout(timer); reject(e); });
      conn.connect({
        host: target.host, port: target.port, username: target.username, privateKey: target.privateKey, passphrase: target.passphrase,
        readyTimeout: 20_000, keepaliveInterval: 15_000,
        hostVerifier: (key: Buffer) => {
          hostKey = hostKeyFingerprint(key);
          if (target.hostKeySha256 && target.hostKeySha256.replace(/=+$/, '') !== hostKey) {
            add(t('Unexpected SSH server key ({value}): connection refused', { value: hostKey }) + '\n');
            return false;
          }
          return true;
        },
      });
    });
    add(`\n${code === 0 ? t('Installation finished.') : t('Installation failed (exit code {value}).', { value: code })}\n`);
    await save(code === 0 ? 'succeeded' : 'failed');
    return code === 0 ? 'succeeded' : 'failed';
  } catch (e) {
    add(`\n${t('SSH connection failed: {value}', { value: (e as Error).message })}\n`);
    await save('failed');
    return 'failed';
  } finally {
    // The key only lived in this call's arguments: drop the reference for good measure.
    target.privateKey = ''; target.passphrase = undefined;
  }
}
