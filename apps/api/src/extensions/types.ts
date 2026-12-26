/**
 * Stable interface between the Navirack core and an in-process extension module (API version 1).
 *
 * A module is a directory (NAVIRACK_PRO_DIR, default /opt/navirack-pro) holding a package.json with a "navirack" field
 * ("gsm" in modules built before the rename to Navirack):
 *   { "name": "@navirack/pro", "version": "1.2.0", "type": "module",
 *     "navirack": { "apiVersion": 1, "name": "hosting", "title": "Hosting providers", "edition": "hosting",
 *              "entry": "dist/server/index.js", "web": "dist/web/manifest.json" } }
 * The core imports `entry` (ESM, self-contained: it must not import the core's files or packages) only when a
 * licence of the same edition, signed with a key embedded in the core, is installed. Its default export is a
 * NavirackExtension. Everything the module needs from the core comes through ExtensionHost: the core's file layout
 * may change, this interface only changes with a new apiVersion.
 *
 * Web bundle: `web` points to a manifest { "entry": "index-<hash>.js", "styles": ["index-<hash>.css"] } in the same
 * folder. The browser imports the entry from the panel's own origin (/api/extensions/<name>/web/<file>); its default
 * export is a function setup(host: WebExtensionHost) => WebExtension (see apps/web/src/extension-host.ts).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
// Cookie helpers on requests and replies (session cookie), for type-checking modules against this interface.
import type {} from '@fastify/cookie';
import type { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import type { Db, Queryable } from '../db/index.js';
import type { Branding } from '../services/branding.js';
import type { PanelLinks } from '../lib/panel-links.js';
/** Help links and custom buttons of one customer (null: the platform's apply). */
export type PanelLinksResolver = (q: import('../db/index.js').Queryable, clientId: number) => Promise<Partial<PanelLinks> | null>;
import type { LicencePayload, LicenceState } from './licence.js';

export const EXTENSION_API_VERSION = 1;

/** Additive SQL migration of a module. Statements are separated by ";\n"; applied once, in a transaction. */
export interface ExtensionMigration { version: number; sql: string }

export interface ExtensionNavEntry {
  /** Path of a page the module's web bundle provides, e.g. "/reseller". */
  path: string;
  label: string;
  /** Icon name from the core's allow-list: store, palette, plug, users, credit-card, building, key, globe. */
  icon?: string;
  /** Main navigation (everyone) or the Administration section (staff). Default: main. */
  section?: 'main' | 'admin';
  /**
   * Menu group the entry goes in: hosting, domains, customers, infrastructure, security, customize or account.
   * Default: account for the main section, customize for the administration section.
   */
  group?: 'hosting' | 'domains' | 'customers' | 'infrastructure' | 'security' | 'customize' | 'account';
  /** Shown only when this returns true for the signed-in actor (default: always). */
  visible?: (actor: Actor, db: Queryable) => boolean | Promise<boolean>;
}

/** Resolves the brand seen by a client (clientId) or on a host name (anonymous visitors, staff). Null: default. */
export type BrandingResolver = (q: Queryable, who: { clientId: number | null; host?: string }) => Promise<Branding | null>;

export interface ExtensionLicence {
  licensee: string;
  edition: string;
  features: string[];
  has(feature: string): boolean;
  /** Current state, re-read from the database at most once a minute. */
  state(): Promise<LicenceState>;
  payload: LicencePayload;
}

/** Helpers of the core a module may rely on. */
export interface CoreApi {
  z: typeof z;
  HttpError: typeof import('../lib/core.js').HttpError;
  forbidden: typeof import('../lib/core.js').forbidden;
  notFound: typeof import('../lib/core.js').notFound;
  audit: typeof import('../lib/core.js').audit;
  slugify: typeof import('../lib/core.js').slugify;
  sha256: typeof import('../lib/core.js').sha256;
  /** Signed-in actor of a request, or a 401 error. */
  actor(req: FastifyRequest): Actor;
  isStaff(a: Actor): boolean;
  requireStaff(a: Actor): void;
  requireSuperadmin(a: Actor): void;
  featureKeys: readonly string[];
  createUser: typeof import('../routes/api.js').createUser;
  createSession: typeof import('../services/auth.js').createSession;
  setSessionCookie(reply: FastifyReply, token: string, hours: number): void;
  setClientStatus: typeof import('../routes/api.js').setClientStatus;
  createSite: typeof import('../routes/api.js').createSite;
  createDeployment: typeof import('../services/operations.js').createDeployment;
  enqueue: typeof import('../services/operations.js').enqueue;
  /** Queues a backup of every mailbox of a customer, kept like those asked by hand; returns their ids. */
  backupMailboxes: typeof import('../services/mail-backup.js').backupClientMailboxes;
  config: { publicUrl: string; sessionTtlHours: number };
  /** Validation of help links and custom buttons (same rules as Settings > Links and buttons). */
  panelLinksSchema: typeof import('../lib/panel-links.js').panelLinksSchema;
  /** Shape of a wildcard domain for provisional addresses (the platform's setting uses the same check). */
  previewDomainRe?: RegExp;
  /** Runtime packs of the catalogue (id, display name, site modes). */
  /** Technologies offered to new sites, with what a site may choose to install (presets, PHP extensions, tools). */
  runtimePacks(): {
    id: string; name: string; modes: string[];
    presets: { key: string; label: string }[];
    extensions: { available: string[]; default: string[] } | null;
    tools: { key: string; label: string }[];
  }[];
}

export interface ExtensionHost {
  /**
   * Fastify scope of the module: its routes get the core's authentication (req.actor) and error handling. When the
   * licence is restricted, the core refuses every non-GET request of this scope with a 403 and a French message.
   */
  app: FastifyInstance;
  db: Db;
  /** Opaque handle to pass back to core helpers that take it (setClientStatus, createSite, createDeployment). */
  ctx: Ctx;
  core: CoreApi;
  licence: ExtensionLicence;
  /** Adds an entry to the panel's navigation. */
  nav(entry: ExtensionNavEntry): void;
  hooks: {
    /** Replaces the default brand (interface, login page, passkeys, e-mail footer). One resolver per panel. */
    branding(resolver: BrandingResolver): void;
    /** A customer's own help links and buttons (a reseller's), replacing the platform's for that customer. */
    panelLinks(resolver: PanelLinksResolver): void;
    /** Catalogue applications hidden from a customer (its reseller's choice), on top of the platform's. */
    catalogHidden(resolver: (q: Queryable, clientId: number) => Promise<string[] | null>): void;
    /** A customer's own wildcard domain for provisional addresses (its reseller's), instead of the platform's. */
    previewDomain(resolver: (q: Queryable, clientId: number) => Promise<string | null>): void;
    onClose(fn: () => void | Promise<void>): void;
  };
  /** Settings of the module, namespaced in navirack_meta as ext:<name>:<key> (JSON values). */
  settings: { get<T = unknown>(key: string): Promise<T | null>; set(key: string, value: unknown): Promise<void> };
  log: { info(msg: string): void; warn(msg: string): void };
}

export interface NavirackExtension {
  meta: { name: string; version: string; apiVersion: number };
  migrations?: ExtensionMigration[];
  register(host: ExtensionHost): void | Promise<void>;
}
