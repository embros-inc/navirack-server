import { useMutation } from '@tanstack/react-query';
import { ScanSearch } from 'lucide-react';
import { post } from '../api';
import { ErrorBox } from './ui';
import { t } from '../i18n';

export interface RepoAnalysisResult {
  analysis: {
    kind: 'dockerfile' | 'pack' | 'compose' | 'unknown'; pack: string | null; framework: string | null; runtime_branch: string | null;
    runtime_variant: string | null; preset: string | null; dockerfile_path: string | null; port: number | null;
    env: { name: string; required: boolean; generate: boolean }[]; databases: string[]; warnings: string[]; confidence: 'high' | 'medium' | 'low';
  };
  checks: { status: 'ok' | 'warn' | 'fail'; subject: string; message: string }[] | null;
  source: { provider: string; repository: string; branch: string; files: number };
}

const DB_LABEL: Record<string, string> = { postgresql: 'PostgreSQL', mysql: 'MySQL / MariaDB', redis: 'Redis', mongodb: 'MongoDB' };
const CHECK_TONE = { ok: 'text-emerald-700', warn: 'text-amber-700', fail: 'text-red-700' } as const;

/**
 * « Detect the stack »: reads the repository (public on a well-known forge, or through a forge connection) and proposes
 * the technology, the port, the variables and the databases it needs. Nothing is applied without the user seeing it.
 */
export function RepoAnalysis({ repo, branch, forge, clientId, onApply, labelOf = (id) => id }: {
  repo: string; branch: string; forge: { forge_connection_id: number; forge_repo: string } | null; clientId: number | null;
  onApply: (r: RepoAnalysisResult) => void;
  /** Display name of a technology of the catalogue (node → Node.js). */
  labelOf?: (id: string) => string;
}) {
  const m = useMutation<RepoAnalysisResult>({
    mutationFn: () => post('/repo-analysis', {
      git_branch: branch || 'main', client_id: clientId ?? undefined,
      ...(forge ? { forge_connection_id: forge.forge_connection_id, forge_repo: forge.forge_repo } : { git_repo: repo.trim() }),
    }),
    onSuccess: onApply,
  });
  const r = m.data;
  const a = r?.analysis;
  const needed = a?.env.filter((v) => v.required) ?? [];
  return (
    <div className="col-span-3 space-y-2">
      <button type="button" className="btn-ghost inline-flex items-center gap-1.5" disabled={(!repo.trim() && !forge) || m.isPending} onClick={() => m.mutate()}>
        <ScanSearch className="h-4 w-4" aria-hidden />{m.isPending ? t('Reading the repository…') : t('Detect the stack')}
      </button>
      <ErrorBox error={m.error} />
      {a && (
        <div className="rounded-lg border border-stone-200 px-3 py-2.5 text-sm" role="status">
          <div className="font-medium">
            {a.kind === 'dockerfile' ? t('Dockerfile found: Navirack builds it as is') : a.kind === 'pack' ? t('Detected: {value}', { value: [a.pack && labelOf(a.pack), a.framework].filter(Boolean).join(' · ') })
              : a.kind === 'compose' ? t('Docker Compose project: add a Dockerfile for the web service, or import it as services') : t('Stack not recognised: choose it below')}
            {a.kind !== 'unknown' && a.confidence !== 'high' && <span className="ml-2 text-xs font-normal text-stone-500">{t('to be checked')}</span>}
          </div>
          <ul className="mt-1 space-y-0.5 text-xs text-stone-600">
            {a.port && <li>{t('Port of the application')} : {a.port}</li>}
            {a.databases.length > 0 && <li>{t('Databases used: {value}. Create them in Services, then connect them to the site.', { value: a.databases.map((d) => DB_LABEL[d] ?? d).join(', ') })}</li>}
            {needed.length > 0 && <li>{t('Variables to fill in after creation: {value}', { value: needed.map((v) => v.name).join(', ') })}</li>}
            {a.env.some((v) => v.generate) && <li>{t('Secrets to set to a long random value: {value}', { value: a.env.filter((v) => v.generate).map((v) => v.name).join(', ') })}</li>}
            {a.warnings.map((w) => <li key={w} className="text-amber-700">{w}</li>)}
          </ul>
          {r!.checks && r!.checks.length > 0 && (
            <div className="mt-2 border-t border-stone-100 pt-2">
              <div className="text-xs font-medium">{t('Requirements of navirack-software.yaml')}</div>
              <ul className="mt-0.5 space-y-0.5 text-xs">{r!.checks.map((c) => <li key={c.subject + c.message} className={CHECK_TONE[c.status]}>{c.message}</li>)}</ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
