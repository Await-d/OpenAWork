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
  const loadMoreRequestRef = useRef<AbortController | null>(null);
  const loadMoreInFlightRef = useRef(false);
  const generationRef = useRef(0);

  const kind = filters.kind;
  const status = filters.status;

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    requestRef.current?.abort();
    loadMoreRequestRef.current?.abort();
    loadMoreRequestRef.current = null;
    loadMoreInFlightRef.current = false;
    setLoadingMore(false);
    setNextCursor(null);

    const controller = new AbortController();
    requestRef.current = controller;
    if (!accessToken) {
      setItems([]);
      setCounts(EMPTY_COUNTS);
      setLoading(false);
      setError('登录已失效，请重新登录。');
      return () => {
        controller.abort();
        if (requestRef.current === controller) requestRef.current = null;
      };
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
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setItems(page.items);
        setCounts(page.counts);
        setNextCursor(page.nextCursor);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setError(cause instanceof Error ? cause.message : '读取任务池失败。');
      })
      .finally(() => {
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setLoading(false);
      });
    return () => {
      controller.abort();
      if (requestRef.current === controller) requestRef.current = null;
      if (generationRef.current === generation) {
        generationRef.current += 1;
        loadMoreRequestRef.current?.abort();
        loadMoreRequestRef.current = null;
        loadMoreInFlightRef.current = false;
      }
    };
  }, [accessToken, client, kind, status, tick]);

  function loadMore(): void {
    const cursor = nextCursor;
    if (!accessToken || !cursor || loading || loadMoreInFlightRef.current) return;
    const generation = generationRef.current;
    const controller = new AbortController();
    loadMoreRequestRef.current = controller;
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);
    setError('');
    void client
      .list(accessToken, {
        cursor,
        ...(kind ? { kind } : {}),
        limit: PAGE_LIMIT,
        signal: controller.signal,
        ...(status ? { status } : {}),
      })
      .then((page) => {
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setItems((previous) => {
          const incoming = new Map(page.items.map((item) => [`${item.kind}:${item.id}`, item]));
          const seen = new Set(previous.map((item) => `${item.kind}:${item.id}`));
          return [
            ...previous.map((item) => incoming.get(`${item.kind}:${item.id}`) ?? item),
            ...page.items.filter((item) => !seen.has(`${item.kind}:${item.id}`)),
          ];
        });
        setCounts(page.counts);
        setNextCursor(page.nextCursor);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setError(cause instanceof Error ? cause.message : '加载更多失败。');
      })
      .finally(() => {
        if (loadMoreRequestRef.current !== controller) return;
        loadMoreRequestRef.current = null;
        loadMoreInFlightRef.current = false;
        if (generationRef.current === generation) {
          setLoadingMore(false);
        }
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
