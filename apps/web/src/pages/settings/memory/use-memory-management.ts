import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createMemoriesClient,
  type ListMemoriesQuery,
  type MemoryEntry as WebMemoryEntry,
} from '@openAwork/web-client';
import { logger } from '../../../utils/log/logger.js';
import type {
  MemoryActionFeedback,
  MemoryCreateInput,
  MemoryEnabledFilter,
  MemoryEntry,
  MemoryLoadMoreStatus,
  MemoryLoadStatus,
  MemorySettings,
  MemorySource,
  MemoryStats,
  MemoryType,
  MemoryTypeFilter,
  UseMemoryManagementResult,
} from './memory-types.js';

const DEFAULT_SETTINGS: MemorySettings = {
  enabled: true,
  autoExtract: true,
  semanticMaintenance: false,
  autoApplySafeMaintenance: false,
  maxTokenBudget: 2000,
  minConfidence: 0.3,
  autoWriteMinConfidence: 0.65,
  reviewLowConfidence: true,
};

const FEEDBACK_CLEAR_MS = 4000;

/** 单页条目数：服务端 `limit` 上限是 200，50 是「一屏够用、单次响应也不大」的折中。 */
export const MEMORY_PAGE_SIZE = 50;

/** 搜索防抖窗口：连续输入只在停下来之后发一次请求。 */
export const MEMORY_SEARCH_DEBOUNCE_MS = 300;

interface UseMemoryManagementInput {
  /**
   * 网关 URL —— 用 `createMemoriesClient(gatewayUrl)` 在每个回调里构造客户端，
   * 避免把整个 client 实例提升到 hook 顶层产生不必要的 re-render。
   */
  gatewayUrl: string;
  token: string | null;
  active: boolean;
}

interface MemoryStatsResponse {
  stats?: MemoryStats;
}

interface MemorySettingsResponse {
  settings?: MemorySettings;
}

interface MemoryMutationResponse {
  memory?: MemoryEntry;
}

interface MemoryExtractResponse {
  extracted?: number;
  blocked?: number;
  created?: number;
  duplicates?: number;
  rejected?: number;
  reviewed?: number;
  updated?: number;
}

/**
 * 记忆管理动作的统一包装：置状态 / 清错误 → try → catch 交给 `onError` → finally 收尾。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，也不支持 try 内
 * 的值块（`??`、三元）。语义逐字照搬。
 */
async function runMemoryActionOnce(ctx: {
  onStart: () => void;
  onError: (error: unknown) => void;
  onFinally: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.onStart();
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.onFinally();
  }
}

/**
 * 组装一次列表请求的查询参数。
 *
 * 三个筛选**全部下推**给服务端：客户端过滤只能看见「已经拿到的那几页」，记忆一多就会漏检
 * （这正是分页改造前的缺陷形态）。
 */
function buildListQuery(input: {
  search: string;
  typeFilter: MemoryTypeFilter;
  enabledFilter: MemoryEnabledFilter;
  offset: number;
}): ListMemoriesQuery {
  return {
    ...(input.search.length > 0 ? { search: input.search } : {}),
    ...(input.typeFilter === 'all' ? {} : { type: input.typeFilter }),
    ...(input.enabledFilter === 'all' ? {} : { enabled: input.enabledFilter === 'enabled' }),
    limit: MEMORY_PAGE_SIZE,
    offset: input.offset,
  };
}

const MEMORY_TYPE_VALUES: readonly MemoryType[] = [
  'preference',
  'fact',
  'instruction',
  'project_context',
  'learned_pattern',
];

const MEMORY_SOURCE_VALUES: readonly MemorySource[] = ['manual', 'auto_extracted', 'api'];

/** 服务端 `type` 是普通字符串；收敛到设置页认识的枚举，未知值退回中性默认。 */
function toMemoryType(value: string): MemoryType {
  return MEMORY_TYPE_VALUES.find((candidate) => candidate === value) ?? 'fact';
}

/** 同上：`source` 只用于显示中文标签，未知值按「手动」呈现，不显示空白。 */
function toMemorySource(value: string): MemorySource {
  return MEMORY_SOURCE_VALUES.find((candidate) => candidate === value) ?? 'manual';
}

/**
 * web-client 的 `MemoryEntry`（`type` / `source` 是宽松 `string`，与网关契约对齐）→
 * 设置页的 `MemoryEntry`（收窄成枚举，供 `TYPE_LABELS` / `SOURCE_LABELS` 直接索引）。
 *
 * 放在边界处转换一次，比在渲染层到处用断言安全：未知取值会被收敛成中性默认，而不是让
 * 标签查表拿到 `undefined` 渲染成空白。
 */
function toDisplayEntry(entry: WebMemoryEntry): MemoryEntry {
  return {
    ...entry,
    type: toMemoryType(entry.type),
    source: toMemorySource(entry.source),
  };
}

/**
 * 追加下一页，按 `id` 去重。
 *
 * 去重不是洁癖：翻页期间若有条目被删除 / 新增，`offset` 会错位，同一行可能落在相邻两页里，
 * 不去重就会渲染出两张 `key` 相同的卡片。
 */
function mergeMemoryPage(previous: MemoryEntry[], next: MemoryEntry[]): MemoryEntry[] {
  const seen = new Set(previous.map((entry) => entry.id));
  const merged = [...previous];
  for (const entry of next) {
    if (!seen.has(entry.id)) {
      seen.add(entry.id);
      merged.push(entry);
    }
  }
  return merged;
}

export function useMemoryManagement({
  gatewayUrl,
  token,
  active,
}: UseMemoryManagementInput): UseMemoryManagementResult {
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loadStatus, setLoadStatus] = useState<MemoryLoadStatus>('idle');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadMoreStatus, setLoadMoreStatus] = useState<MemoryLoadMoreStatus>('idle');
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [statsStatus, setStatsStatus] = useState<MemoryLoadStatus>('idle');
  const [settings, setSettings] = useState<MemorySettings>(DEFAULT_SETTINGS);
  const [settingsStatus, setSettingsStatus] = useState<MemoryLoadStatus>('idle');
  const [actionFeedback, setActionFeedback] = useState<MemoryActionFeedback>({
    status: 'idle',
    message: null,
  });
  const [searchQuery, setSearchQuery] = useState('');
  /** 防抖后的关键字：只有它变化才会触发重新拉取，避免每个按键打一次网关。 */
  const [appliedSearch, setAppliedSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<MemoryTypeFilter>('all');
  const [enabledFilter, setEnabledFilter] = useState<MemoryEnabledFilter>('all');

  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasLoadedRef = useRef(false);
  /**
   * 列表请求序号。
   *
   * 「新查询」会自增（切用户、改搜索、改筛选、手动刷新）；「加载更多」只在发起时记下当前
   * 序号、不自增——它的迟到响应只有在这个序号仍然成立时才允许追加，于是「先点了加载更多、
   * 紧接着改了搜索」不会被上一页的结果污染。
   */
  const requestSeqRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);

  const showFeedback = useCallback((status: MemoryActionFeedback['status'], message: string) => {
    if (feedbackTimerRef.current) {
      clearTimeout(feedbackTimerRef.current);
    }
    setActionFeedback({ status, message });
    if (status === 'success' || status === 'error') {
      feedbackTimerRef.current = setTimeout(() => {
        setActionFeedback({ status: 'idle', message: null });
        feedbackTimerRef.current = null;
      }, FEEDBACK_CLEAR_MS);
    }
  }, []);

  const clearActionFeedback = useCallback(() => {
    if (feedbackTimerRef.current) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setActionFeedback({ status: 'idle', message: null });
  }, []);

  // 搜索防抖：每个按键重置一次定时器，只有停下来 300ms 才把关键字交给请求。
  useEffect(() => {
    const trimmed = searchQuery.trim();
    const timer = setTimeout(() => {
      // 同值时返回原值（React 会跳过渲染与后续 effect），因此「输入后清空」不会多发一次请求。
      setAppliedSearch((previous) => (previous === trimmed ? previous : trimmed));
    }, MEMORY_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [searchQuery]);

  /**
   * 拉第一页（筛选变化、身份变化、手动刷新都走这里）。
   *
   * 任何筛选变化都从 `offset: 0` 重新开始：继续沿用旧的 offset 会把「第 3 页」的起点套到
   * 一个新的结果集上，用户会看到凭空跳过的一截。
   */
  const refreshMemories = useCallback(async () => {
    if (!token) {
      return;
    }
    const requestSeq = requestSeqRef.current + 1;
    requestSeqRef.current = requestSeq;
    const isCurrent = () => requestSeqRef.current === requestSeq;
    // 置状态 / 清错误与 try/catch 一起下沉到模块级 `runMemoryActionOnce`（见其注释）。
    await runMemoryActionOnce({
      onStart: () => {
        setLoadStatus('loading');
        setLoadError(null);
        setLoadMoreError(null);
      },
      onError: (error) => {
        if (!isCurrent()) {
          return;
        }
        const message = error instanceof Error ? error.message : '加载记忆列表失败';
        setLoadError(message);
        setLoadStatus('error');
        logger.error('failed to load memories', error);
      },
      onFinally: () => {},
      run: async () => {
        const page = await createMemoriesClient(gatewayUrl).listPage(
          token,
          buildListQuery({ search: appliedSearch, typeFilter, enabledFilter, offset: 0 }),
        );
        if (!isCurrent()) {
          return;
        }
        setMemories(page.memories.map(toDisplayEntry));
        setTotal(page.total);
        setLoadStatus('loaded');
      },
    });
  }, [appliedSearch, enabledFilter, gatewayUrl, token, typeFilter]);

  const loadMore = useCallback(async () => {
    if (!token || loadMoreInFlightRef.current) {
      return;
    }
    const requestSeq = requestSeqRef.current;
    loadMoreInFlightRef.current = true;
    await runMemoryActionOnce({
      onStart: () => {
        setLoadMoreStatus('loading');
        setLoadMoreError(null);
      },
      onError: (error) => {
        if (requestSeqRef.current !== requestSeq) {
          return;
        }
        const message = error instanceof Error ? error.message : '加载更多失败';
        // 失败**不清空**：已经看到的条目仍然有效，只就地提示并保留「加载更多」入口。
        setLoadMoreError(message);
        logger.error('failed to load more memories', error);
      },
      onFinally: () => {
        loadMoreInFlightRef.current = false;
        setLoadMoreStatus('idle');
      },
      run: async () => {
        const page = await createMemoriesClient(gatewayUrl).listPage(
          token,
          buildListQuery({
            search: appliedSearch,
            typeFilter,
            enabledFilter,
            offset: memories.length,
          }),
        );
        if (requestSeqRef.current !== requestSeq) {
          return;
        }
        setMemories((previous) => mergeMemoryPage(previous, page.memories.map(toDisplayEntry)));
        setTotal(page.total);
      },
    });
  }, [appliedSearch, enabledFilter, gatewayUrl, memories.length, token, typeFilter]);

  const refreshStats = useCallback(async () => {
    if (!token) {
      return;
    }
    // try/catch 下沉到模块级 `runMemoryActionOnce`（见其注释）。
    await runMemoryActionOnce({
      onStart: () => {
        setStatsStatus('loading');
      },
      onError: (error) => {
        setStatsStatus('error');
        logger.error('failed to load memory stats', error);
      },
      onFinally: () => {},
      run: async () => {
        const payload = (await createMemoriesClient(gatewayUrl).getStats(
          token,
        )) as MemoryStatsResponse;
        setStats(payload.stats ?? null);
        setStatsStatus('loaded');
      },
    });
  }, [gatewayUrl, token]);

  const loadSettings = useCallback(async () => {
    if (!token) {
      return;
    }
    // 同 stats：整段下沉到 `runMemoryActionOnce`（见其注释）。
    await runMemoryActionOnce({
      onStart: () => {
        setSettingsStatus('loading');
      },
      onError: (error) => {
        setSettingsStatus('error');
        logger.error('failed to load memory settings', error);
      },
      onFinally: () => {},
      run: async () => {
        const payload = (await createMemoriesClient(gatewayUrl).getSettings(
          token,
        )) as MemorySettingsResponse;
        setSettings(payload.settings ?? DEFAULT_SETTINGS);
        setSettingsStatus('loaded');
      },
    });
  }, [gatewayUrl, token]);

  // 身份（用户 / 网关）已换：把列表与统计全部清空并让在途请求作废，避免把上一个人的条目
  // 短暂显示给下一个人；紧跟着的 `refreshMemories` 会重新拉第一页。
  useEffect(() => {
    requestSeqRef.current += 1;
    hasLoadedRef.current = false;
    loadMoreInFlightRef.current = false;
    setMemories([]);
    setTotal(0);
    setLoadStatus('idle');
    setLoadError(null);
    setLoadMoreStatus('idle');
    setLoadMoreError(null);
    setStats(null);
    setStatsStatus('idle');
  }, [gatewayUrl, token]);

  // 列表：首次进入与任一筛选变化都重新拉第一页（`refreshMemories` 的身份里已包含筛选）。
  useEffect(() => {
    if (!active || !token) {
      return;
    }
    void refreshMemories();
  }, [active, refreshMemories, token]);

  // 统计与设置只加载一次（改动后由各自的动作主动刷新），避免每次翻页都多打两个接口。
  useEffect(() => {
    if (!active || !token || hasLoadedRef.current) {
      return;
    }
    hasLoadedRef.current = true;
    void Promise.all([refreshStats(), loadSettings()]);
  }, [active, loadSettings, refreshStats, token]);

  const createMemory = useCallback(
    async (input: MemoryCreateInput) => {
      if (!token) {
        return;
      }
      showFeedback('pending', '正在创建记忆…');
      // try/catch 下沉到模块级 `runMemoryActionOnce`（见其注释）。
      await runMemoryActionOnce({
        onStart: () => {},
        onError: (error) => {
          const message = error instanceof Error ? error.message : '创建记忆失败';
          showFeedback('error', message);
          logger.error('failed to create memory', error);
        },
        onFinally: () => {},
        run: async () => {
          const payload = (await createMemoriesClient(gatewayUrl).create(token, {
            type: input.type,
            key: input.key,
            value: input.value,
            workspaceRoot:
              input.workspaceRoot.trim().length > 0 ? input.workspaceRoot.trim() : null,
            source: 'manual',
          })) as MemoryMutationResponse;
          const hasFilters =
            appliedSearch.length > 0 || typeFilter !== 'all' || enabledFilter !== 'all';
          if (payload.memory && !hasFilters) {
            // 无筛选时直接插到首位（即时可见）；有筛选时它未必符合条件，交给服务端重排。
            setMemories((previous) => [payload.memory!, ...previous]);
            setTotal((previous) => previous + 1);
          } else {
            await refreshMemories();
          }
          showFeedback('success', '记忆已创建');
          void refreshStats();
        },
      });
    },
    [
      appliedSearch,
      enabledFilter,
      gatewayUrl,
      refreshMemories,
      refreshStats,
      showFeedback,
      token,
      typeFilter,
    ],
  );

  const deleteMemory = useCallback(
    async (id: string) => {
      if (!token) {
        return;
      }
      showFeedback('pending', '正在删除…');
      // 同上：整段下沉到 `runMemoryActionOnce`（见其注释）。
      await runMemoryActionOnce({
        onStart: () => {},
        onError: (error) => {
          const message = error instanceof Error ? error.message : '删除记忆失败';
          showFeedback('error', message);
          logger.error('failed to delete memory', error);
        },
        onFinally: () => {},
        run: async () => {
          await createMemoriesClient(gatewayUrl).remove(token, id);
          setMemories((previous) => previous.filter((memory) => memory.id !== id));
          // 本地同减：不重拉整页，列表位置保持不动；下一次刷新会拿到服务端的真值。
          setTotal((previous) => Math.max(0, previous - 1));
          showFeedback('success', '已删除');
          void refreshStats();
        },
      });
    },
    [gatewayUrl, refreshStats, showFeedback, token],
  );

  const updateMemory = useCallback(
    async (id: string, value: string) => {
      if (!token) {
        return;
      }
      showFeedback('pending', '正在保存…');
      // 同上：整段下沉到 `runMemoryActionOnce`（见其注释）。
      await runMemoryActionOnce({
        onStart: () => {},
        onError: (error) => {
          const message = error instanceof Error ? error.message : '更新记忆失败';
          showFeedback('error', message);
          logger.error('failed to update memory', error);
        },
        onFinally: () => {},
        run: async () => {
          const payload = (await createMemoriesClient(gatewayUrl).update(token, id, {
            value,
          })) as MemoryMutationResponse;
          if (payload.memory) {
            setMemories((previous) =>
              previous.map((memory) => (memory.id === id ? payload.memory! : memory)),
            );
          }
          showFeedback('success', '已保存');
        },
      });
    },
    [gatewayUrl, showFeedback, token],
  );

  const extractMemories = useCallback(async () => {
    if (!token) {
      return;
    }
    showFeedback('pending', '正在提取记忆…');
    // 同上：整段下沉到 `runMemoryActionOnce`（见其注释）。
    await runMemoryActionOnce({
      onStart: () => {},
      onError: (error) => {
        const message = error instanceof Error ? error.message : '提取记忆失败';
        showFeedback('error', message);
        logger.error('failed to extract memories', error);
      },
      onFinally: () => {},
      run: async () => {
        const payload = (await createMemoriesClient(gatewayUrl).extract(
          token,
          {},
        )) as MemoryExtractResponse;
        const written = payload.extracted ?? payload.created ?? 0;
        const reviewed = payload.reviewed ?? 0;
        const skipped =
          (payload.duplicates ?? 0) + (payload.rejected ?? 0) + (payload.blocked ?? 0);
        showFeedback(
          'success',
          `已写入 ${String(written)} 条，待确认 ${String(reviewed)} 条，已跳过 ${String(skipped)} 条`,
        );
        await Promise.all([refreshMemories(), refreshStats()]);
      },
    });
  }, [gatewayUrl, refreshMemories, refreshStats, showFeedback, token]);

  const updateSettings = useCallback(
    async (patch: Partial<MemorySettings>) => {
      if (!token) {
        return;
      }
      const previous = settings;
      const nextSettings = { ...settings, ...patch };
      setSettings(nextSettings);
      // 同上：整段下沉到 `runMemoryActionOnce`（见其注释）。
      await runMemoryActionOnce({
        onStart: () => {},
        onError: (error) => {
          setSettings(previous);
          const message = error instanceof Error ? error.message : '保存记忆设置失败';
          showFeedback('error', message);
          logger.error('failed to save memory settings', error);
        },
        onFinally: () => {},
        run: async () => {
          const payload = (await createMemoriesClient(gatewayUrl).putSettings(
            token,
            nextSettings,
          )) as MemorySettingsResponse;
          setSettings(payload.settings ?? nextSettings);
          showFeedback('success', '设置已保存');
        },
      });
    },
    [gatewayUrl, settings, showFeedback, token],
  );

  return {
    memories,
    loadStatus,
    loadError,
    total,
    hasMore: memories.length < total,
    loadMoreStatus,
    loadMoreError,
    loadMore,
    stats,
    statsStatus,
    settings,
    settingsStatus,
    actionFeedback,
    clearActionFeedback,
    refreshMemories,
    refreshStats,
    createMemory,
    deleteMemory,
    updateMemory,
    extractMemories,
    updateSettings,
    searchQuery,
    setSearchQuery,
    typeFilter,
    setTypeFilter,
    enabledFilter,
    setEnabledFilter,
  };
}
