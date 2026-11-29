/**
 * MCP server (Model Context Protocol, JSON-RPC 2.0 over Streamable HTTP, JSON responses): lets an AI
 * agent (Claude, an IDE…) drive the panel with a personal API token. Every tool is a call to the
 * panel's own API made with the caller's token, so the same rules apply: plan features, site rights,
 * read-only tokens refused on actions, no account management. Each call is audited.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor, Ctx } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';

const PROTOCOL = '2025-06-18';
type Tool = { description: string; input: Record<string, unknown>; write?: boolean; call: (a: Record<string, any>) => { method: string; url: string; body?: unknown } };
const envId = { environment_id: { type: 'integer', description: 'Identifiant de l\'environnement (voir list_sites)' } };
const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties: props, required, additionalProperties: false });

export const TOOLS: Record<string, Tool> = {
  list_sites: { description: 'Liste les sites accessibles et leurs environnements (id, nom, état, domaines).', input: obj({}), call: () => ({ method: 'GET', url: '/api/sites' }) },
  get_environment: { description: 'Détail d\'un environnement : technologie, version, état, domaines, dernier déploiement.', input: obj(envId, ['environment_id']), call: (a) => ({ method: 'GET', url: `/api/environments/${a.environment_id}` }) },
  list_deployments: { description: 'Derniers déploiements d\'un environnement.', input: obj(envId, ['environment_id']), call: (a) => ({ method: 'GET', url: `/api/environments/${a.environment_id}/deployments` }) },
  get_logs: { description: 'Journaux d\'un environnement (secrets masqués).', input: obj({ ...envId, kind: { type: 'string', enum: ['error', 'access', 'app'] }, lines: { type: 'integer', minimum: 10, maximum: 500 }, search: { type: 'string', maxLength: 200 } }, ['environment_id']),
    call: (a) => ({ method: 'GET', url: `/api/environments/${a.environment_id}/logs?kind=${encodeURIComponent(a.kind ?? 'error')}&lines=${Number(a.lines ?? 100)}${a.search ? `&q=${encodeURIComponent(a.search)}` : ''}` }) },
  get_usage: { description: 'Processeur, mémoire et disque d\'un environnement face aux limites du forfait.', input: obj(envId, ['environment_id']), call: (a) => ({ method: 'GET', url: `/api/environments/${a.environment_id}/usage` }) },
  list_backups: { description: 'Sauvegardes d\'un environnement.', input: obj(envId, ['environment_id']), call: (a) => ({ method: 'GET', url: `/api/environments/${a.environment_id}/backups` }) },
  security_summary: { description: 'Failles et fichiers suspects ouverts, par priorité.', input: obj({}), call: () => ({ method: 'GET', url: '/api/security' }) },
  wordpress_status: { description: 'WordPress d\'un environnement : version, extensions, mises à jour disponibles.', input: obj(envId, ['environment_id']), call: (a) => ({ method: 'GET', url: `/api/environments/${a.environment_id}/wordpress` }) },
  deploy: { description: 'Lance un déploiement (git_ref facultatif).', write: true, input: obj({ ...envId, git_ref: { type: 'string', maxLength: 100 } }, ['environment_id']),
    call: (a) => ({ method: 'POST', url: `/api/environments/${a.environment_id}/deployments`, body: a.git_ref ? { git_ref: a.git_ref } : {} }) },
  restart: { description: 'Redémarre, démarre ou arrête un environnement.', write: true, input: obj({ ...envId, action: { type: 'string', enum: ['restart', 'start', 'stop'] } }, ['environment_id', 'action']),
    call: (a) => ({ method: 'POST', url: `/api/environments/${a.environment_id}/actions/${a.action}` }) },
  create_backup: { description: 'Lance une sauvegarde manuelle.', write: true, input: obj({ ...envId, note: { type: 'string', maxLength: 200 } }, ['environment_id']),
    call: (a) => ({ method: 'POST', url: `/api/environments/${a.environment_id}/backups`, body: a.note ? { note: a.note } : {} }) },
};

export function registerMcp(app: FastifyInstance, ctx: Ctx) {
  const ok = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
  const err = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  app.get('/api/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send({ error: 'Utilisez POST (JSON-RPC)' }));
  app.post('/api/mcp', async (req: FastifyRequest, reply) => {
    const a: Actor | null = req.actor;
    if (!a?.token) throw new HttpError(401, 'Jeton d\'API requis (Authorization: Bearer gsm_…)');
    const m = req.body as { jsonrpc?: string; id?: unknown; method?: string; params?: any };
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return err(m?.id, -32600, 'Requête JSON-RPC invalide');
    if (m.id === undefined) return reply.code(202).send(); // notification (e.g. notifications/initialized)
    switch (m.method) {
      case 'initialize':
        return ok(m.id, { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'gsm', version: process.env.GSM_VERSION ?? 'dev' },
          instructions: 'Panneau d\'hébergement GSM. Commencez par list_sites. Les actions (deploy, restart, create_backup) demandent un jeton qui autorise les modifications.' });
      case 'ping': return ok(m.id, {});
      case 'tools/list':
        return ok(m.id, { tools: Object.entries(TOOLS).filter(([, t]) => !t.write || !a.token!.readOnly).map(([name, t]) => ({
          name, description: t.description, inputSchema: t.input, annotations: { readOnlyHint: !t.write, destructiveHint: false } })) });
      case 'tools/call': {
        const name = String(m.params?.name ?? '');
        const t = TOOLS[name];
        if (!t) return err(m.id, -32602, `Outil inconnu : ${name}`);
        const args = (m.params?.arguments ?? {}) as Record<string, any>;
        for (const k of (t.input as any).required ?? []) if (args[k] === undefined) return err(m.id, -32602, `Argument manquant : ${k}`);
        if (args.environment_id !== undefined && !Number.isInteger(args.environment_id)) return err(m.id, -32602, 'environment_id doit être un entier');
        const c = t.call(args);
        const r = await app.inject({ method: c.method as any, url: c.url, payload: c.body as any, headers: { authorization: req.headers.authorization!, 'x-forwarded-for': req.ip } });
        await audit(ctx.db, { actorId: a.id, ip: a.ip, clientId: a.clientId, action: 'mcp.tool_called', details: { tool: name, status: r.statusCode, environment_id: args.environment_id ?? null } });
        const text = r.body.length > 60_000 ? `${r.body.slice(0, 60_000)}\n… (tronqué)` : r.body;
        return ok(m.id, { content: [{ type: 'text', text }], isError: r.statusCode >= 400 });
      }
      default: return err(m.id, -32601, `Méthode non prise en charge : ${m.method}`);
    }
  });
}
