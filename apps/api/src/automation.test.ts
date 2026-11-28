import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { base32Encode, currentStep, parsePush, schedulerTick, syncCatalog, totp, verifyTotp } from './services/automation.js';
import { branchViews } from './packs.js';

const orch = new FakeOrchestrator();
let app: any, ctx: any;
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };
let envId: number, envSlug: string;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: true, publicUrl: 'https://panel.test' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('TOTP', () => {
  it('respecte le vecteur de test RFC 6238 et refuse le rejeu', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(totp(secret, Math.floor(59 / 30))).toBe('287082');
    expect(totp(secret, Math.floor(1111111109 / 30))).toBe('081804');
    const now = 1_800_000_000_000;
    const code = totp(secret, currentStep(now));
    const step = verifyTotp(secret, code, now)!;
    expect(step).toBe(currentStep(now));
    expect(verifyTotp(secret, code, now, step)).toBeNull();
    expect(verifyTotp(secret, '000000', now)).toBeNull();
  });

  it("le personnel doit activer la double authentification avant d'utiliser le panneau", async () => {
    expect((await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123' })).status).toBe(200);
    expect((await call('GET', '/api/me')).body.require2fa).toBe(true);
    const blocked = await call('GET', '/api/clients');
    expect(blocked.status).toBe(403);
    expect(blocked.body.details.require2fa).toBe(true);
    const setup = await call('POST', '/api/me/2fa/setup');
    expect(setup.body.qr).toMatch(/^data:image\/png;base64,/);
    expect((await call('POST', '/api/me/2fa/enable', { code: '123456' })).status).toBe(422);
    expect((await call('POST', '/api/me/2fa/enable', { code: totp(setup.body.secret, currentStep()) })).status).toBe(200);
    expect((await call('GET', '/api/clients')).status).toBe(200);
    await call('POST', '/api/auth/logout');
    const noCode = await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123' });
    expect(noCode.status).toBe(401);
    expect(noCode.body.details.totp).toBe(true);
    const ok = await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123', code: totp(setup.body.secret, currentStep() + 1) });
    expect(ok.status).toBe(200);
  });
});

describe('webhooks Git', () => {
  it('prépare un site Node en mode Git', async () => {
    const plan = (await call('GET', '/api/plans')).body[1];
    const c = await call('POST', '/api/clients', { name: 'Startup Abidjan', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@startup.test' } });
    const s = await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'API', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/example/api.git', git_branch: 'main' });
    expect(s.status).toBe(200);
    envId = s.body.environment.id; envSlug = s.body.environment.slug;
    expect(s.body.environment.runtime_branch).toBe('24');
    await drain();
  });

  it('un push signé sur la branche suivie déclenche un déploiement avec le commit', async () => {
    const wh = (await call('GET', `/api/environments/${envId}/webhook`)).body;
    expect(wh.url).toBe(`https://panel.test/hooks/git/${envSlug}`);
    const payload = JSON.stringify({ ref: 'refs/heads/main', after: 'abc1234def5678', head_commit: { message: 'Fix checkout\n\ndetails', author: { name: 'Kofi' } } });
    const sig = 'sha256=' + createHmac('sha256', wh.secret).update(payload).digest('hex');
    const send = (body: string, headers: Record<string, string>) => app.inject({ method: 'POST', url: `/hooks/git/${envSlug}`, payload: body, headers: { 'content-type': 'application/json', ...headers } });
    expect((await send(payload, { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=bad' })).statusCode).toBe(401);
    expect((await send(payload, { 'x-github-event': 'push', 'x-hub-signature-256': sig })).json().deployment).toBe(2);
    const other = JSON.stringify({ ref: 'refs/heads/feature', after: 'fff' });
    expect((await send(other, { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', wh.secret).update(other).digest('hex') })).json().ignored).toMatch(/feature/);
    expect((await app.inject({ method: 'POST', url: '/hooks/git/inconnu', payload, headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': sig } })).statusCode).toBe(401);
    await drain();
    const deps = (await call('GET', `/api/environments/${envId}/deployments`)).body;
    expect(deps[0]).toMatchObject({ trigger: 'push', commit_sha: 'abc1234def5678', commit_message: 'Fix checkout', status: 'succeeded' });
  });

  it('reconnaît GitLab et Gitea', () => {
    const body = Buffer.from(JSON.stringify({ ref: 'refs/heads/main', checkout_sha: 'c0ffee', commits: [{ message: 'msg', author: { name: 'A' } }] }));
    expect(parsePush({ 'x-gitlab-event': 'Push Hook', 'x-gitlab-token': 's3cret' }, body, 's3cret')).toMatchObject({ provider: 'gitlab', branch: 'main', sha: 'c0ffee' });
    expect(parsePush({ 'x-gitlab-event': 'Push Hook', 'x-gitlab-token': 'nope' }, body, 's3cret')).toBeNull();
    const sig = createHmac('sha256', 'k').update(body).digest('hex');
    expect(parsePush({ 'x-gitea-event': 'push', 'x-gitea-signature': sig }, body, 'k')?.provider).toBe('gitea');
  });
});

describe('planificateur', () => {
  it('sauvegarde quotidienne à l\'heure prévue, une seule fois', async () => {
    const at = new Date('2026-11-29T02:10:00Z');
    expect(await schedulerTick(ctx, at, { fetcher: async () => ({ result: { releases: [] } }) })).toContain('backups');
    await drain();
    const b = (await call('GET', `/api/environments/${envId}/backups`)).body;
    expect(b.filter((x: any) => x.kind === 'scheduled')).toHaveLength(1);
    await schedulerTick(ctx, new Date('2026-11-29T02:20:00Z'));
    await drain();
    expect((await call('GET', `/api/environments/${envId}/backups`)).body.filter((x: any) => x.kind === 'scheduled')).toHaveLength(1);
  });

  it("réconcilie l'état réel du moteur (dérive)", async () => {
    const env = (await call('GET', `/api/environments/${envId}`)).body;
    await orch.stop(env.orchestrator_ref);
    await schedulerTick(ctx, new Date('2026-11-29T03:00:00Z'));
    expect((await call('GET', `/api/environments/${envId}`)).body.status).toBe('stopped');
    expect((await call('GET', `/api/environments/${envId}/journal`)).body.some((e: any) => e.action === 'environment.drift')).toBe(true);
  });

  it('synchronise le catalogue : nouvelle branche en candidate, puis publiée', async () => {
    const fetcher = async (url: string) => url.endsWith('/php') ? { result: { releases: [
      { name: '8.7', releaseDate: '2027-11-25', isLts: false, isEol: false, eolFrom: '2031-12-31', latest: { name: '8.7.0' } },
      { name: '8.5', releaseDate: '2025-11-20', isLts: false, isEol: false, eolFrom: '2029-12-31', latest: { name: '8.5.14' } },
    ] } } : { result: { releases: [] } };
    const report = await syncCatalog(ctx, fetcher);
    expect(report.find((r: any) => r.pack === 'php')?.added).toEqual(['8.7']);
    const php = ctx.packs.get('php');
    expect(php.branches.find((b: any) => b.branch === '8.5').latest_patch).toBe('8.5.14');
    const later = new Date('2027-12-01');
    expect(branchViews(php, later).find((b) => b.branch === '8.7')?.status).toBe('candidate');
    expect((await call('POST', '/api/catalog/php/8.7/publish')).status).toBe(200);
    const views = branchViews(php, later);
    expect(views.filter((b) => b.status === 'managed').map((b) => b.branch)).toEqual(['8.7', '8.6', '8.5']);
    expect(views.find((b) => b.branch === '8.4')?.status).toBe('legacy');
  });
});
