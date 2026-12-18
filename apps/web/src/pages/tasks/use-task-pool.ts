import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createTaskPoolClient,
  type TaskPoolCountsView,
  type TaskPoolItemView,
  type TaskPoolKind,
  type TaskPoolStatusBucket,
} from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';

export interface UseTaskPoolFilters {
  kind?: TaskPoolKind;
  status?: TaskPoolStatusBucket;
}

export interface UseTaskPoolResult {
  counts: TaskPoolCountsView;
  error: string;
  items: TaskPoolItemView[];
  loading: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  nextCursor: string | null;
  refresh: () => void;
}

const EMPTY_COUNTS: TaskPoolCountsView = { dispatch: 0, handoff: 0, subagent: 0 };
const PAGE_LIMIT = 30;

export function useTaskPool(filters: UseTaskPoolFilters): UseTaskPoolResult {
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const accessToken = useAuthStore((state) => state.accessToken);
  const client = useMemo(() => createTaskPoolClient(gatewayUrl), [gatewayUrl]);
  const [items, setItems] = useState<TaskPoolItemView[]>([]);
  const [counts, setCounts] = useState<TaskPoolCountsView>(EMPTY_COUNTS);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const requestRef = useRef<AbortController | null>(null);

  const kind = filters.kind;
  const status = filters.status;

  useEffect(() => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    if (!accessToken) {
      setItems([]);
      setCounts(EMPTY_COUNTS);
      setNextCursor(null);
      setLoading(false);
      setError('登录已失效，请重新登录。');
      return;
    }

    setLoading(true);
    setError('');
    void client
      .list(accessToken, {
        ...(kind ? { kind } : {}),
        limit: PAGE_LIMIT,
        signal: controller.signal,
        ...(status ? { status } : {}),
      })
      .then((page) => {
        if (controller.signal.aborted) return;
        setItems(page.items);
        setCounts(page.counts);
        setNextCursor(page.nextCursor);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '读取任务池失败。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [accessToken, client, kind, status, tick]);

  function loadMore(): void {
    if (!accessToken || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError('');
    void client
      .list(accessToken, {
        cursor: nextCursor,
        ...(kind ? { kind } : {}),
        limit: PAGE_LIMIT,
        ...(status ? { status } : {}),
      })
      .then((page) => {
        setItems((previous) => {
          const seen = new Set(previous.map((item) => `${item.kind}:${item.id}`));
          return [
            ...previous,
            ...page.items.filter((item) => !seen.has(`${item.kind}:${item.id}`)),
          ];
        });
        setCounts(page.counts);
        setNextCursor(page.nextCursor);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '加载更多失败。');
      })
      .finally(() => {
        setLoadingMore(false);
      });
  }

  return {
    counts,
    error,
    items,
    loading,
    loadingMore,
    loadMore,
    nextCursor,
    refresh: () => setTick((value) => value + 1),
  };
}
