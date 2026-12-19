/**
 * A host a customer may not point the server at: a loopback, private, link-local or otherwise local address written as is,
 * or a local name. The server's Git client and ssh-keyscan run on the host itself, so such an address would reach the
 * machine's own services or its private network (port scanning, cloud metadata). Staff may still use a Git server on
 * their own network. Names that resolve to such addresses are not caught here (no DNS lookup on this path).
 */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h) || !h.includes('.') && !h.includes(':')) return true;
  if (h.includes(':')) {
    if (h.startsWith('::ffff:')) return isLocalHost(h.slice(7));
    return h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('ff') || h.startsWith('64:ff9b:');
  }
  if (!/^\d+(\.\d+){3}$/.test(h)) return false;
  const [a, b, c] = h.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && c === 0) || a >= 224;
}

/** Host of a Git address as typed (URL or git@host:path), or null when it cannot be read. */
export function gitAddressHost(repo: string): string | null {
  const scp = /^[^@/\s]+@([^:/\s]+):/.exec(repo.trim());
  if (scp) return scp[1].toLowerCase();
  try { return new URL(repo.trim()).hostname.toLowerCase() || null; } catch { return null; }
}
