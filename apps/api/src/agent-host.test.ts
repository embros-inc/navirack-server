import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostAgent } from './agent-host.js';

// End-to-end with the real Go agent binary (NAVIRACK_AGENT_BIN), a real Docker daemon and restic.
const BIN = process.env.NAVIRACK_AGENT_BIN;
const run = BIN && existsSync(BIN) ? describe : describe.skip;
const TOKEN = 'jeton-de-test-suffisamment-long-0123';

run('agent serveur réel (Go)', () => {
  let proc: ChildProcess, agent: HostAgent, dir: string;
  const vol = 'navirack_vol_it-node';
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'navirack-agent-'));
    try { execFileSync('docker', ['volume', 'rm', '-f', vol]); } catch { /* absent */ }
    execFileSync('docker', ['volume', 'create', vol]);
    const sock = join(dir, 'agent.sock');
    proc = spawn(BIN!, [], { env: { ...process.env, AGENT_SOCKET: sock, AGENT_TOKEN: TOKEN, NAVIRACK_DATA: dir, AGENT_REPO_PASSWORD: 'depot-local-de-test' }, stdio: 'ignore' });
    for (let i = 0; i < 50 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
    agent = new HostAgent(sock, TOKEN);
  });
  afterAll(() => { proc?.kill(); try { execFileSync('docker', ['volume', 'rm', '-f', vol]); } catch { /* ignore */ } });

  it('health, rejected token, unknown method', async () => {
    expect((await agent.health()).version).toMatch(/^\d+\.\d+\.\d+$/);
    await expect(new HostAgent((agent as any).socketPath, 'mauvais-jeton').fsList('it-node', '/')).rejects.toThrow('jeton refusé');
    await expect(agent.call('inconnue')).rejects.toThrow('unknown method');
  });
  it('site files on a real Docker volume, refuses to leave the volume', async () => {
    await agent.fsMkdir('it-node', '/wp-content');
    await agent.fsWrite('it-node', '/wp-content/a.txt', Buffer.from('bonjour'));
    expect((await agent.fsRead('it-node', '/wp-content/a.txt')).toString()).toBe('bonjour');
    expect((await agent.fsList('it-node', '/')).map((f) => f.name)).toEqual(['wp-content']);
    expect(await agent.fsStat('it-node', '/absent')).toBeNull();
    await expect(agent.fsList('../etc', '/')).rejects.toThrow('invalid environment slug');
  });
  it('real restic backup to a target, restore, forget', async () => {
    const repo = join(dir, 'repo');
    const target = { id: 1, provider: 'local' as const, repository: repo, repoPassword: 'mot-de-passe-du-depot' };
    expect(await agent.checkTarget(target)).toMatchObject({ ok: true, initialized: true });
    await agent.fsWrite('it-node', '/index.php', Buffer.from('v1'));
    const snap = await agent.backup('it-node', null, target);
    expect(snap.snapshotRef).toMatch(/^[0-9a-f]{64}$/);
    await agent.fsWrite('it-node', '/index.php', Buffer.from('piraté'));
    await agent.restore('it-node', snap.snapshotRef, null, target);
    expect((await agent.fsRead('it-node', '/index.php')).toString()).toBe('v1');
    await agent.forget([snap.snapshotRef], target);
    await expect(agent.restore('it-node', snap.snapshotRef, null, target)).rejects.toThrow();
  });
  it('archives and system state without errors', async () => {
    const s = await agent.systemStatus();
    expect(s?.os).toBeTruthy();
    writeFileSync(join(dir, 'x'), '');
    expect(Array.isArray(await agent.archiveLogs('2026-11-28'))).toBe(true);
  });
});
