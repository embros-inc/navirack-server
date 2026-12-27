import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { classifyFile, compareVersions, isAffected, normalizeWordfence, notifyFindings, priorityOf, storeVulns } from './services/security.js';

const agent = new FakeAgent();
const mailer = new LogMailer();
let app: any, ctx: any;
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };
const envs: { id: number; slug: string }[] = [];

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer, pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[1];
  const c = await call('POST', '/api/clients', { name: 'Agence', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@agence.test' } });
  for (const name of ['Boutique', 'Vitrine', 'Blog']) {
    const s = await call('POST', '/api/sites', { client_id: c.body.client.id, name, runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
    envs.push({ id: s.body.environment.id, slug: s.body.environment.slug });
  }
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('rules', () => {
  it('compares versions and affected ranges', () => {
    expect(compareVersions('6.4.10', '6.4.9')).toBe(1);
    expect(compareVersions('2.0', '2.0.0')).toBe(0);
    expect(isAffected({ affected_from: '*', affected_to: '3.2.1', to_inclusive: true }, '3.2.1')).toBe(true);
    expect(isAffected({ affected_from: '*', affected_to: '3.2.1', to_inclusive: false }, '3.2.1')).toBe(false);
    expect(isAffected({ affected_from: '2.0', affected_to: '3.0', to_inclusive: true }, '1.9')).toBe(false);
  });
  it('prioritises by CVSS, exploitation, activity and e-commerce', () => {
    expect(priorityOf({ cvss: 9.8, kev: false, unauthenticated: true }, { active: true, ecommerce: false })).toBe('P0');
    expect(priorityOf({ cvss: 9.1, kev: false, unauthenticated: false }, { active: true, ecommerce: false })).toBe('P1');
    expect(priorityOf({ cvss: 7.5, kev: false, unauthenticated: false }, { active: true, ecommerce: true })).toBe('P1');
    expect(priorityOf({ cvss: 9.1, kev: false, unauthenticated: false }, { active: false, ecommerce: false })).toBe('P2');
    expect(priorityOf({ cvss: 5, kev: true, unauthenticated: false }, { active: false, ecommerce: false })).toBe('P0');
  });
  it('classifies files before any action', () => {
    expect(classifyFile('wp-includes/version.php')).toBe('core');
    expect(classifyFile('wp-content/uploads/2026/11/x.php')).toBe('intruder');
    expect(classifyFile('wp-content/uploads/2026/11/photo.jpg')).toBe('media');
    expect(classifyFile('/wp-content/uploads/2026/11/x.php')).toBe('intruder'); // as the agent gives it
    expect(classifyFile('wp-config.php')).toBe('sensitive');
    expect(classifyFile('wp-content/themes/mon-theme/functions.php')).toBe('custom');
    expect(classifyFile('wp-content/plugins/contact-form-7/x.php', { officialPlugin: true })).toBe('official');
  });
  it('normalises the Wordfence v3 feed', () => {
    const v = normalizeWordfence({ abc: { id: 'abc', title: 'Contact Form X <= 5.8.3 - Unauthenticated RCE', cvss: { score: 9.8 },
      software: [{ type: 'plugin', slug: 'contact-form-x', patched_versions: ['5.8.4'], affected_versions: { '* - 5.8.3': { from_version: '*', from_inclusive: true, to_version: '5.8.3', to_inclusive: true } } }] } });
    expect(v[0]).toMatchObject({ slug: 'contact-form-x', affected_to: '5.8.3', patched_in: '5.8.4', cvss: 9.8, unauthenticated: true });
  });
});

describe('critical vulnerability on every affected site', () => {
  it("detects the vulnerability from installed versions and alerts only once per client", async () => {
    agent.inventory.set(envs[0].slug, [{ type: 'core', slug: 'wordpress', version: '6.8.3', active: true }, { type: 'plugin', slug: 'contact-form-x', version: '5.8.1', active: true }, { type: 'plugin', slug: 'woocommerce', version: '10.2.0', active: true }]);
    agent.inventory.set(envs[1].slug, [{ type: 'core', slug: 'wordpress', version: '6.8.3', active: true }, { type: 'plugin', slug: 'contact-form-x', version: '5.8.3', active: false }]);
    agent.inventory.set(envs[2].slug, [{ type: 'core', slug: 'wordpress', version: '6.8.3', active: true }, { type: 'plugin', slug: 'contact-form-x', version: '5.9.0', active: true }]);
    await storeVulns(ctx.db, normalizeWordfence({ abc: { id: 'abc', title: 'Contact Form X <= 5.8.3 - Unauthenticated RCE', cvss: { score: 9.8 },
      software: [{ type: 'plugin', slug: 'contact-form-x', patched_versions: ['5.8.4'], affected_versions: { x: { from_version: '*', to_version: '5.8.3', to_inclusive: true } } }] } }));
    for (const e of envs) await call('POST', `/api/environments/${e.id}/security/scan`);
    await drain();
    const overview = (await call('GET', '/api/security')).body;
    expect(overview.findings.map((f: any) => [f.environment, f.priority]).sort()).toEqual([[envs[0].slug, 'P0'], [envs[1].slug, 'P1']].sort());
    await notifyFindings(ctx);
    await notifyFindings(ctx);
    await flushOutbox(ctx.db, mailer);
    const alerts = mailer.sent.filter((m) => /Alerte de sécurité/.test(m.subject));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].text).not.toMatch(/password/i);
  });

  it('fixes all sites in one click: backup, minimum fixed version, check', async () => {
    const ref = (await call('GET', '/api/security')).body.findings[0].ref;
    expect((await call('POST', '/api/vulnerabilities/fix-all', { ref })).body.queued).toBe(2);
    await drain();
    expect((await call('GET', '/api/security')).body.findings).toHaveLength(0);
    expect(agent.updates.filter((u) => u.slug === 'contact-form-x').map((u) => u.version)).toEqual(['5.8.4', '5.8.4']);
    const backups = (await call('GET', `/api/environments/${envs[0].id}/backups`)).body;
    expect(backups.some((b: any) => b.kind === 'pre-change' && /contact-form-x/.test(b.note))).toBe(true);
  });

  it("rolls back if the site stops answering after the update", async () => {
    agent.inventory.get(envs[2].slug)!.push({ type: 'plugin', slug: 'gallery-y', version: '1.0.0', active: true });
    await storeVulns(ctx.db, [{ id: 'gy', source: 'test', title: 'Gallery Y XSS', type: 'plugin', slug: 'gallery-y', affected_from: null, affected_to: '1.0.0', to_inclusive: true, patched_in: '1.0.1', cvss: 7.2, kev: false, unauthenticated: false }]);
    await call('POST', `/api/environments/${envs[2].id}/security/scan`);
    await drain();
    const f = (await call('GET', `/api/environments/${envs[2].id}/security`)).body.findings.find((x: any) => x.component === 'plugin:gallery-y');
    agent.failHealth = true;
    await call('POST', `/api/findings/${f.id}/fix`);
    await drain();
    agent.failHealth = false;
    const after = (await call('GET', `/api/environments/${envs[2].id}/security`)).body.findings.find((x: any) => x.id === f.id);
    expect(after.status).toBe('open');
    expect(after.details.last_fix).toBe('rolled_back');
  });
});

describe('nettoyage sans perte', () => {
  it('quarantines intruders, repairs the core, leaves the client\'s files for review', async () => {
    const e = envs[1];
    agent.infections.set(e.slug, [
      { path: 'wp-content/uploads/2026/11/cache.php', signature: 'Php.Webshell.Generic', sha256: 'a'.repeat(64) },
      { path: 'wp-includes/load.php', signature: 'Php.Injected.Eval', sha256: 'b'.repeat(64) },
      { path: 'wp-content/themes/mon-theme/functions.php', signature: 'Php.Injected.Eval', sha256: 'c'.repeat(64) },
    ]);
    await call('POST', `/api/environments/${e.id}/security/scan`);
    await drain();
    const sec = (await call('GET', `/api/environments/${e.id}/security`)).body;
    const byClass = Object.fromEntries(sec.findings.filter((f: any) => f.kind === 'malware').map((f: any) => [f.component, f.status]));
    expect(byClass).toEqual({ intruder: 'quarantined', core: 'fixed', custom: 'open' });
    expect(sec.quarantine).toHaveLength(1);
    const backups = (await call('GET', `/api/environments/${e.id}/backups`)).body;
    expect(backups.some((b: any) => b.kind === 'evidence')).toBe(true);
    expect((await call('POST', `/api/quarantine/${sec.quarantine[0].id}/restore`)).status).toBe(200);
  });
});

describe('sites WordPress cannot list', () => {
  it('are scanned for malware all the same; only a real failure of the inventory is reported', async () => {
    const e = envs[0], original = agent.wpInventory;
    const scan = async (message: string, path: string) => {
      agent.wpInventory = async () => { throw new Error(message); };
      agent.infections.set(e.slug, [{ path, signature: 'Php.Webshell.Generic', sha256: 'd'.repeat(64) }]);
      const { rows: [before] } = await ctx.db.query(`SELECT COALESCE(max(id), 0) AS id FROM operations`);
      await call('POST', `/api/environments/${e.id}/security/scan`);
      await drain();
      expect((await call('GET', `/api/environments/${e.id}/security`)).body.quarantine.map((x: any) => x.original_path)).toContain(path);
      return (await ctx.db.query(`SELECT status, error FROM operations WHERE kind='scan' AND id > $1`, [before.id])).rows[0];
    };
    try {
      expect((await scan('wp core version: This does not seem to be a WordPress installation.', 'wp-content/uploads/a.php')).status).toBe('succeeded');
      expect(await scan('PHP Fatal error in a plugin', 'wp-content/uploads/b.php')).toMatchObject({ status: 'failed', error: expect.stringContaining('Fatal error') });
    } finally { agent.wpInventory = original; }
  });
});

describe('compliance and abuse reports', () => {
  it('self-hosted: disabled by default (404), can be enabled by the super admin', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/public/abuse', payload: {} })).statusCode).toBe(404);
    expect((await call('GET', '/api/settings/compliance')).body).toMatchObject({ enabled: false, edition: 'self-hosted', locked: false });
    expect((await call('PUT', '/api/settings/compliance', { enabled: true })).status).toBe(200);
  });
  it('the public abuse form acknowledges receipt and links the site', async () => {
    expect((await call('PATCH', `/api/environments/${envs[0].id}`, { domains: ['boutique-agence.ci'] })).status).toBe(422);
    expect((await call('PUT', `/api/environments/${envs[0].id}/domains`, { domains: ['boutique-agence.ci'], redeploy: false })).status).toBe(200);
    const r = await app.inject({ method: 'POST', url: '/api/public/abuse', payload: { url: 'https://boutique-agence.ci/login', category: 'phishing', description: 'Page imitant une banque, demande les identifiants.' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().reference).toMatch(/^SIG-\d{6}$/);
    const list = (await call('GET', '/api/abuse')).body;
    expect(list[0].environment).toBe(envs[0].slug);
  });

  it('the controls carry their legal basis', async () => {
    const c = (await call('GET', '/api/compliance')).body;
    const byId = Object.fromEntries(c.controls.map((x: any) => [x.id, x]));
    expect(byId.B1.legal).toContain('RGPD art. 32(1)(b)');
    expect(byId.B1.status).toBe('fail'); // admin without 2FA in this test run
    expect(byId.I1.legal).toContain('DSA art. 16');
    expect(byId.C3.legal).toContain('Décret n° 2021-1362');
    expect(byId.D2.status).toBe('unknown');
    expect(c.controls.every((x: any) => x.legal.length > 0)).toBe(true);
  });
});

describe('antivirus on the whole server', () => {
  it('scans every site in one antivirus run and handles each site like its own scan', async () => {
    const calls: string[][] = [];
    const orig = agent.scanMalwareMany.bind(agent);
    agent.scanMalwareMany = async (slugs: string[]) => { calls.push(slugs); return orig(slugs); };
    agent.infections.set(envs[0].slug, [{ path: 'wp-content/uploads/2026/12/x.php', signature: 'Php.Webshell.Generic', sha256: 'd'.repeat(64) }]);
    const r = await call('POST', '/api/security/server-scan', {});
    expect(r.status).toBe(200);
    expect((await call('POST', '/api/security/server-scan', {})).status).toBe(409); // one at a time
    await drain();
    expect(calls).toHaveLength(1);
    expect(calls[0].sort()).toEqual(envs.map((e) => e.slug).sort());
    const last = (await call('GET', '/api/security/server-scan')).body.last;
    expect(last.status).toBe('succeeded');
    const sec = (await call('GET', `/api/environments/${envs[0].id}/security`)).body;
    expect(sec.quarantine.some((q: any) => q.original_path === 'wp-content/uploads/2026/12/x.php')).toBe(true);
    expect(sec.lastScan).toBeTruthy();
    agent.scanMalwareMany = orig;
  });

  it('fails with the reason when the antivirus cannot run', async () => {
    const orig = agent.scanMalwareMany.bind(agent);
    agent.scanMalwareMany = async () => { throw new Error('agent : ClamAV absent'); };
    await call('POST', '/api/security/server-scan', {});
    await drain();
    const last = (await call('GET', '/api/security/server-scan')).body.last;
    expect(last.status).toBe('failed');
    expect(last.error).toMatch(/ClamAV absent/);
    agent.scanMalwareMany = orig;
  });

  it('is not shown as succeeded when one of the servers could not be scanned', async () => {
    const orig = agent.scanMalwareMany.bind(agent);
    const second = (await ctx.db.query(`INSERT INTO servers (name) VALUES ('Second') RETURNING id`)).rows[0].id;
    await ctx.db.query(`UPDATE environments SET server_id=$2 WHERE id=$1`, [envs[2].id, second]);
    agent.scanMalwareMany = async (slugs: string[]) => { if (slugs.includes(envs[2].slug)) throw new Error('agent : ClamAV absent'); return orig(slugs); };
    await call('POST', '/api/security/server-scan', {});
    await drain();
    const failed = (await call('GET', '/api/security/server-scan')).body.last;
    // Switched off there on purpose: the others were scanned, nothing failed.
    agent.scanMalwareMany = async (slugs: string[]) => { if (slugs.includes(envs[2].slug)) throw new Error('agent : The antivirus is switched off on this server: switch it on'); return orig(slugs); };
    await call('POST', '/api/security/server-scan', {});
    await drain();
    expect((await call('GET', '/api/security/server-scan')).body.last.status).toBe('succeeded');
    // No site could be read: nothing was scanned.
    agent.scanMalwareMany = async (slugs: string[]) => ({ results: {}, skipped: Object.fromEntries(slugs.map((s) => [s, 'volume missing'])) });
    await call('POST', '/api/security/server-scan', {});
    await drain();
    expect((await call('GET', '/api/security/server-scan')).body.last).toMatchObject({ status: 'failed', error: "Aucun site n'a pu être analysé : les fichiers de 3 site(s) n'ont pas pu être lus" });
    agent.scanMalwareMany = orig;
    await ctx.db.query(`UPDATE environments SET server_id=NULL WHERE id=$1`, [envs[2].id]);
    await ctx.db.query(`DELETE FROM environment_placements WHERE server_id=$1`, [second]);
    await ctx.db.query(`DELETE FROM servers WHERE id=$1`, [second]);
    expect(failed).toMatchObject({ status: 'failed', error: 'Second : agent : ClamAV absent' });
    expect((await ctx.db.query(`SELECT details->>'scanned' AS scanned FROM audit_events WHERE action='security.server_scan' ORDER BY id DESC LIMIT 3`)).rows.map((r: any) => r.scanned)).toEqual(['0', '2', '2']);
  });
});

describe('security tools of a server', () => {
  it('lists them, queues a change in its own lane, refuses a second one and keeps the error', async () => {
    const server = (await call('GET', '/api/servers')).body.find((s: any) => s.is_local);
    const list = (await call('GET', `/api/servers/${server.id}/security-tools`)).body;
    expect(list.available).toBe(true);
    expect(list.tools.map((x: any) => x.id)).toEqual(['clamav', 'crowdsec', 'crowdsec-firewall-bouncer', 'fail2ban', 'security-updates']);
    expect((await call('POST', `/api/servers/${server.id}/security-tools/nmap`, { action: 'install' })).status).toBe(422);
    // A long server scan does not hold the install back.
    await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, status) VALUES (NULL,'scan-server','{}','running')`);
    expect((await call('POST', `/api/servers/${server.id}/security-tools/fail2ban`, { action: 'install' })).status).toBe(200);
    expect((await call('POST', `/api/servers/${server.id}/security-tools/fail2ban`, { action: 'install' })).status).toBe(409);
    await drain();
    await ctx.db.query(`UPDATE operations SET status='succeeded' WHERE kind='scan-server' AND status='running'`);
    let after = (await call('GET', `/api/servers/${server.id}/security-tools`)).body;
    expect(after.tools.find((x: any) => x.id === 'fail2ban')).toMatchObject({ installed: true, active: true });
    expect(after.operations[0]).toMatchObject({ tool: 'fail2ban', action: 'install', status: 'succeeded' });
    await call('POST', `/api/servers/${server.id}/security-tools/crowdsec-firewall-bouncer`, { action: 'install' });
    await drain();
    after = (await call('GET', `/api/servers/${server.id}/security-tools`)).body;
    expect(after.operations[0]).toMatchObject({ tool: 'crowdsec-firewall-bouncer', status: 'failed' });
    expect(after.operations[0].error).toMatch(/CrowdSec first/);
    expect(agent.toolActions).toEqual(['fail2ban:install', 'crowdsec-firewall-bouncer:install']);
  });
  it('a second click on a site scan does not queue a second scan', async () => {
    const a = await call('POST', `/api/environments/${envs[0].id}/security/scan`);
    const b = await call('POST', `/api/environments/${envs[0].id}/security/scan`);
    expect(b.body).toMatchObject({ operationId: a.body.operationId, already: true });
    await drain();
  });
  it('classifies the agent\'s paths, which start with "/"', () => {
    expect(classifyFile('/wp-content/uploads/2026/12/x.php')).toBe('intruder');
    expect(classifyFile('/wp-includes/load.php')).toBe('core');
  });
});
