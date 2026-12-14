/**
 * Development and test SSH gateway standing in for ContainerSSH: same contract (public key checked by the
 * panel, signature verified, session opened once), then a simulated shell — it never runs real commands.
 */
import type { Ctx } from '../app-context.js';
import { verifyTerminalKey } from './terminal.js';
import { generateSshKeyPair } from '../lib/sshkeys.js';
import { t } from '../lib/i18n.js';

export async function startDemoGateway(ctx: Ctx): Promise<{ port: number; close: () => void }> {
  const { Server, utils } = await (await import('../lib/ssh2.js')).loadSsh2();
  const hostKey = (await generateSshKeyPair('navirack-demo-gateway')).privateKey;
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    let envSlug = '';
    client.on('authentication', (auth: any) => {
      if (auth.method !== 'publickey') return auth.reject(['publickey']);
      const pub = `${auth.key.algo} ${auth.key.data.toString('base64')}`;
      void verifyTerminalKey(ctx, auth.username, pub, false).then(async (s) => {
        if (!s) return auth.reject();
        if (!auth.signature) return auth.accept(); // key query: acceptable, signature comes next
        const parsed: any = utils.parseKey(pub);
        if (!parsed || parsed instanceof Error || parsed.verify(auth.blob, auth.signature, auth.hashAlgo) !== true) return auth.reject();
        const r = await ctx.db.query(`UPDATE terminal_sessions SET status='open', opened_at=now() WHERE id=$1 AND status='pending' RETURNING id`, [s.id]);
        if (!r.rows.length) return auth.reject();
        envSlug = s.env_slug;
        auth.accept();
      }).catch(() => auth.reject());
    });
    client.on('ready', () => {
      client.on('session', (accept: any) => {
        const session = accept();
        session.on('pty', (ok: any) => ok?.());
        session.on('window-change', (ok: any) => ok?.());
        session.on('shell', (ok: any) => fakeShell(ok(), envSlug));
      });
    });
    client.on('error', () => { /* client went away */ });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port as number;
  return { port, close: () => server.close() };
}

function fakeShell(stream: any, env: string) {
  const prompt = () => stream.write(`\x1b[32mwww-data@${env}\x1b[0m:\x1b[34m/workspace\x1b[0m$ `);
  stream.write(`Terminal de démonstration (aucune commande réelle n'est exécutée) — ${env}\r\nConnexion par clé ed25519 jetable, sans mot de passe.\r\n`);
  prompt();
  let line = '';
  const run = (cmd: string) => {
    const out: Record<string, string> = {
      pwd: '/workspace', whoami: 'www-data', ls: 'index.php  wp-config.php  wp-content  wp-includes',
      'php -v': t('PHP 8.5.0 (cli) (demo)'), 'wp --version': t('WP-CLI 2.12.0 (demo)'), 'node -v': t('v24.0.0 (demo)'),
      help: t('Simulated commands: pwd, whoami, ls, php -v, wp --version, node -v, clear, exit'),
    };
    if (cmd === 'exit') { stream.write('déconnexion\r\n'); stream.exit(0); stream.end(); return false; }
    if (cmd === 'clear') { stream.write('\x1b[2J\x1b[H'); return true; }
    if (cmd) stream.write(`${out[cmd] ?? `${cmd.split(' ')[0]} : commande simulée (tapez help)`}\r\n`);
    return true;
  };
  stream.on('data', (d: Buffer) => {
    for (const ch of d.toString('utf8')) {
      if (ch === '\r' || ch === '\n') { stream.write('\r\n'); const keep = run(line.trim()); line = ''; if (!keep) return; prompt(); }
      else if (ch === '\x7f' || ch === '\b') { if (line) { line = line.slice(0, -1); stream.write('\b \b'); } }
      else if (ch === '\x03') { line = ''; stream.write('^C\r\n'); prompt(); }
      else if (ch >= ' ') { line += ch; stream.write(ch); }
    }
  });
}
