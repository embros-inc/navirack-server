/**
 * Backup destinations. Everything goes through restic on the host (deduplicated, encrypted, compressed);
 * S3-compatible services (AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO) use restic's s3 backend.
 */
import { z } from 'zod';
import { t } from './i18n.js';

export const PROVIDERS = {
  local: { label: t('Server disk'), endpoint: null },
  aws: { label: 'Amazon S3', endpoint: 's3.amazonaws.com' },
  r2: { label: 'Cloudflare R2', endpoint: '<compte>.r2.cloudflarestorage.com' },
  b2: { label: 'Backblaze B2 (S3)', endpoint: 's3.<région>.backblazeb2.com' },
  wasabi: { label: 'Wasabi', endpoint: 's3.<région>.wasabisys.com' },
  minio: { label: 'MinIO', endpoint: 'minio.exemple.ci:9000' },
  other: { label: 'Autre service compatible S3', endpoint: null },
} as const;
export type Provider = keyof typeof PROVIDERS;

const host = z.string().trim().min(3).max(200).regex(/^(https?:\/\/)?[a-z0-9.-]+(:\d+)?$/i, t('Service address: host name, without a path'));
export const targetSchema = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('local'), name: z.string().trim().min(2).max(60), prefix: z.string().regex(/^[a-z0-9._/-]{1,80}$/i).default('navirack') }),
  z.object({
    provider: z.enum(['aws', 'r2', 'b2', 'wasabi', 'minio', 'other']), name: z.string().trim().min(2).max(60),
    endpoint: host, bucket: z.string().trim().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, t('Invalid bucket name')),
    region: z.string().trim().max(40).optional(), prefix: z.string().regex(/^[a-z0-9._/-]{1,80}$/i).default('navirack'),
    access_key: z.string().trim().min(3).max(200), secret_key: z.string().min(3).max(300),
  }),
]);

export interface TargetSpec {
  id: number; provider: Provider; repository: string; repoPassword: string;
  accessKey?: string; secretKey?: string; region?: string;
}

/** restic repository string: local path, or s3:<scheme>://<endpoint>/<bucket>/<prefix>. */
export function repositoryOf(t: { provider: string; endpoint?: string | null; bucket?: string | null; prefix: string }, localRoot = `${process.env.NAVIRACK_DATA || '/var/lib/navirack'}/backups/restic`): string {
  if (t.provider === 'local') return `${localRoot}/${t.prefix}`;
  const ep = (t.endpoint ?? '').replace(/\/+$/, '');
  const withScheme = /^https?:\/\//.test(ep) ? ep : `https://${ep}`;
  return `s3:${withScheme}/${t.bucket}/${t.prefix}`;
}
