/**
 * Stable interface offered by the web app to the web bundle of an extension module (API version 1).
 *
 * The bundle is an ES module served by the panel itself (same origin, listed by GET /api/extensions). Its default
 * export is `setup(host: WebExtensionHost, context: WebExtensionContext): WebExtension`. It never bundles its own React, router or query client:
 * it uses the ones given here, so its components share the app's state (session, cache, toasts, theme).
 */
import * as React from 'react';
import type { ComponentType } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from './api';
import { ConfirmByName, Empty, ErrorBox, fmtDate, Loading, Modal, PageHeader, SecretOnce, Status, useToast } from './components/ui';
import { BrandMark } from './components/Brand';
import { hasFeature, isStaff, useMe } from './me';

export const WEB_EXTENSION_API_VERSION = 1;

const host = {
  apiVersion: WEB_EXTENSION_API_VERSION,
  React,
  query: { useQuery, useMutation, queryClient },
  router: { Link, useParams, useNavigate, useLocation },
  api: { api, get, post },
  ui: { PageHeader, Empty, ErrorBox, Loading, Modal, SecretOnce, Status, ConfirmByName, useToast, fmtDate, BrandMark },
  me: { useMe, isStaff, hasFeature },
};
export type WebExtensionHost = typeof host;
export const webExtensionHost: WebExtensionHost = host;

/**
 * Places in core pages where an extension may add a block:
 *   clients.list.after    end of the Clients page (staff)            props: {}
 *   client.detail.after   end of a client's page                     props: { clientId: number; client: any }
 */
export type SlotName = 'clients.list.after' | 'client.detail.after';

/** Second argument of setup(): what the panel knows about the loaded module. */
export interface WebExtensionContext { name: string; version: string; features: string[] }

export interface WebExtension {
  /** Pages, matched on the path (react-router patterns, e.g. "/reseller" or "/reseller/:id"). */
  routes?: { path: string; component: ComponentType<any> }[];
  slots?: Partial<Record<SlotName, ComponentType<any>>>;
}
