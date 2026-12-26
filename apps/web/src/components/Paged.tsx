import { useEffect, useState } from 'react';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { get } from '../api';
import { t } from '../i18n';

export function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => { const h = setTimeout(() => setV(value), ms); return () => clearTimeout(h); }, [value, ms]);
  return v;
}

const url = (path: string, params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams(Object.entries(params).flatMap(([k, v]) => (v === undefined || v === '' ? [] : [[k, String(v)]])));
  return `${path}?${q}`;
};

/**
 * A long list, read piece by piece: the first page at once, the next ones on demand, the search done by the server.
 * `by: 'id'` continues after the last row shown (a log that grows meanwhile), otherwise by position.
 */
export function usePages<T extends { id?: number } = any>(key: unknown[], path: string, { limit = 50, q = '', by, refetchInterval }: { limit?: number; q?: string; by?: 'id'; refetchInterval?: number } = {}) {
  const query = useInfiniteQuery({
    queryKey: [...key, { q, limit }],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => get<{ items: T[]; total?: number; more?: boolean }>(url(path, { limit, q, [by ? 'before' : 'offset']: pageParam || undefined })),
    getNextPageParam: (last, all) => {
      const shown = all.reduce((n, p) => n + p.items.length, 0);
      if (!last.items.length || !(last.more ?? shown < (last.total ?? 0))) return undefined;
      return by ? last.items[last.items.length - 1].id : shown;
    },
    placeholderData: keepPreviousData,
    // Refreshing by itself is for someone watching the top of the list, not for the pages read further down.
    refetchInterval: refetchInterval ? (s) => ((s.state.data?.pages.length ?? 0) <= 1 ? refetchInterval : false) : undefined,
  });
  const pages = query.data?.pages;
  return { ...query, first: pages?.[0], items: pages?.flatMap((p) => p.items), total: pages?.[0]?.total };
}

/** « Show more » under a list read with usePages. */
export function ShowMore({ q }: { q: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown } }) {
  if (!q.hasNextPage) return null;
  return <div className="mt-3 text-center"><button type="button" className="btn-ghost" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>{q.isFetchingNextPage ? t('Loading…') : t('Show more')}</button></div>;
}
