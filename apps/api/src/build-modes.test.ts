import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { isFloatingImage, isImageRef, startsWithFrom } from './lib/image-ref.js';

// Build modes « image » (ready-made image) and « inline » (Dockerfile written in the panel), schema 47.
describe('inline Dockerfile start', () => {
  it('only blank lines, comments and ARG may come before FROM', () => {
    expect(startsWithFrom('FROM nginx:1.29\n')).toBe(true);
    expect(startsWithFrom('# syntax=docker/dockerfile:1\nARG V=1\n\n# base\nfrom node:22\n')).toBe(true);
    expect(startsWithFrom('RUN rm -rf /\nFROM nginx\n')).toBe(false);
    expect(startsWithFrom('ARG V\nRUN id\nFROM x\n')).toBe(false);
    expect(startsWithFrom('# only a comment\n')).toBe(false);
  });
});

describe('image references', () => {
  it('accepts what registries accept, nothing that could become an option or a second word', () => {
    for (const ok of ['nginx', 'nginx:1.29-alpine', 'gotenberg/gotenberg:8.20.1', 'ghcr.io/agence/app:v2', 'registry.agence.ci:5000/team/app:2026.12', `n8nio/n8n@sha256:${'a'.repeat(64)}`]) expect(isImageRef(ok), ok).toBe(true);
    for (const bad of ['Nginx', 'nginx latest', '--privileged', 'nginx:1.0\nRUN id', 'a//b', '../x', 'nginx:', `x@sha256:${'z'.repeat(64)}`]) expect(isImageRef(bad), bad).toBe(false);
    expect(isFloatingImage('nginx')).toBe(true);
    expect(isFloatingImage('nginx:latest')).toBe(true);
    expect(isFloatingImage('registry.agence.ci:5000/app')).toBe(true);
    expect(isFloatingImage('nginx:1.29')).toBe(false);
  });
});

let app: any, ctx: any, orch: FakeOrchestrator, clientId = 0;
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };
const specOf = (slug: string) => [...orch.deployments.values()].map((d) => d.spec).filter((s) => s?.environmentSlug === slug).at(-1);

beforeAll(async () => {
  orch = new FakeOrchestrator();
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  clientId = (await call('POST', '/api/clients', { name: 'Lagune', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@lagune.ci' } })).body.client.id;
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

describe('build modes', () => {
  it('a ready-made image runs as is: no build from code, no pack user, its own port', async () => {
    const r = await call('POST', '/api/sites', { client_id: clientId, name: 'Pdf', runtime_pack: 'node', mode: 'files', build_mode: 'image', source_image: 'gotenberg/gotenberg:8.20.1', app_port: 3000 });
    expect(r.status).toBe(200);
    await drain();
    const spec = specOf(r.body.environment.slug);
    expect(spec).toMatchObject({ dockerfile: 'FROM gotenberg/gotenberg:8.20.1\n', git: null, port: 3000, volumePath: '/app/storage', imageTag: `navirack/image:${r.body.environment.slug}` });
    expect(spec?.runAsUser).toBeUndefined();
    expect(spec?.files).toEqual([]);
    const dep = (await ctx.db.query(`SELECT status FROM deployments WHERE environment_id=$1`, [r.body.environment.id])).rows[0];
    expect(dep.status).toBe('succeeded');
  });

  it('a new image version is a settings change; the image is checked again', async () => {
    const env = (await ctx.db.query(`SELECT e.id FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.name='Pdf'`)).rows[0];
    expect((await call('PATCH', `/api/environments/${env.id}`, { source_image: 'gotenberg/gotenberg:8.21.0' })).status).toBe(200);
    expect((await call('PATCH', `/api/environments/${env.id}`, { source_image: 'gotenberg/gotenberg:8 --privileged' })).status).toBe(422);
    expect((await call('PATCH', `/api/environments/${env.id}`, { inline_dockerfile: 'FROM nginx' })).status).toBe(422);
  });

  it('a Dockerfile written in the panel builds alone or with the repository as its context', async () => {
    const dockerfile = '# syntax=docker/dockerfile:1\nARG V=1.29\nFROM nginx:${V}-alpine\nCOPY . /usr/share/nginx/html\n';
    const alone = await call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'static', mode: 'files', build_mode: 'inline', inline_dockerfile: dockerfile, app_port: 80 });
    expect(alone.status).toBe(200);
    const repo = await call('POST', '/api/sites', { client_id: clientId, name: 'Docs', runtime_pack: 'static', mode: 'git', git_repo: 'https://github.com/lagune/docs.git', build_mode: 'inline', inline_dockerfile: dockerfile, app_port: 80 });
    expect(repo.status).toBe(200);
    await drain();
    expect(specOf(alone.body.environment.slug)).toMatchObject({ dockerfile, git: null, port: 80 });
    expect(specOf(repo.body.environment.slug)).toMatchObject({ dockerfile, git: { repo: 'https://github.com/lagune/docs.git', ref: 'main' } });
  });

  it('refuses mismatched or incomplete choices', async () => {
    const base = { client_id: clientId, runtime_pack: 'node', mode: 'files' };
    expect((await call('POST', '/api/sites', { ...base, name: 'A1', build_mode: 'image' })).status).toBe(422);
    expect((await call('POST', '/api/sites', { ...base, name: 'A2', build_mode: 'image', source_image: 'Nginx Latest' })).status).toBe(422);
    expect((await call('POST', '/api/sites', { ...base, name: 'A3', mode: 'git', git_repo: 'https://github.com/a/b.git', build_mode: 'image', source_image: 'nginx:1.29' })).status).toBe(422);
    expect((await call('POST', '/api/sites', { ...base, name: 'A4', build_mode: 'inline', inline_dockerfile: 'RUN rm -rf /' })).status).toBe(422);
    expect((await call('POST', '/api/sites', { ...base, name: 'A5', source_image: 'nginx:1.29' })).status).toBe(422);
  });

  it('a copied environment builds the same way as its source', async () => {
    const site = (await ctx.db.query(`SELECT s.id, e.id AS env FROM sites s JOIN environments e ON e.site_id=s.id WHERE s.name='Pdf'`)).rows[0];
    const copy = await call('POST', `/api/sites/${site.id}/environments`, { name: 'staging', clone_from: site.env });
    expect(copy.status).toBe(200);
    expect(copy.body).toMatchObject({ build_mode: 'image', source_image: 'gotenberg/gotenberg:8.21.0', app_port: 3000 });
  });
});
