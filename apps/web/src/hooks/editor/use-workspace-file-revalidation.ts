/**
 * 活动文件重校验：轻量指纹轮询 + `workspace.files.changed` 脏标记快路径。
 *
 * 只监控「当前活动且宿主可见」的单个文件：
 *   - 轮询 `GET /workspace/file/stat`（只做一次 stat，不传正文），ETag 变化才回调；
 *   - 收到同工作区的 `workspace.files.changed` 时 300ms 合并后立即校验；
 *   - 页面隐藏时暂停定时器，重新可见 / 窗口聚焦 / 网络恢复时立即校验；
 *   - 同一时刻只允许一个在途请求；失败按指数退避（最长 30s）。
 *
 * 这里只负责「发现变化」，不负责重读内容：调用方根据 `baseline` / `changed` /
 * `missing` 决定自动刷新、标记外部修改还是标记缺失。这样钩子可以同时服务编辑器
 * 与只读预览，且不会在未保存编辑上静默覆盖。
 */

import { useEffect, useRef } from 'react';
import {
  createWorkspaceClient,
  type WorkspaceClient,
  type WorkspaceFileStat,
} from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useWorkspaceReadIdentity, type WorkspaceReadIdentity } from '../../stores/ui/uiState.js';
import { subscribeNotificationEvents } from '../../stores/notification-events.js';
import { isPathWithinRoot } from '../../utils/workspace-path.js';
import {
  fetchWorkspaceFileStat,
  isMissingFileError,
} from '../../utils/file/workspace-file-stat.js';

/** 活动文件轮询间隔。指纹请求只有一次 stat，2s 足够及时且开销可控。 */
const DEFAULT_POLL_INTERVAL_MS = 2_000;
/** 脏标记合并窗口：一次 agent 回合可能连写多个文件，合并成一次校验。 */
const DIRTY_SIGNAL_COALESCE_MS = 300;
/** 失败退避上限。 */
const MAX_BACKOFF_MS = 30_000;

export type WorkspaceFileRevalidationOutcome =
  | { kind: 'baseline'; path: string; stat: WorkspaceFileStat }
  | { kind: 'changed'; path: string; stat: WorkspaceFileStat }
  | { kind: 'missing'; path: string };

type StatProbeResult =
  { kind: 'ok'; stat: WorkspaceFileStat } | { kind: 'missing' } | { kind: 'error' };

async function probeWorkspaceFileStat(input: {
  client: WorkspaceClient;
  token: string;
  path: string;
  workspaceRoot: string | null;
  identity: WorkspaceReadIdentity;
  allowOutsideWorkspace?: boolean;
  signal: AbortSignal;
}): Promise<StatProbeResult> {
  try {
    const stat = await fetchWorkspaceFileStat(input);
    return { kind: 'ok', stat };
  } catch (error) {
    if (isMissingFileError(error)) {
      return { kind: 'missing' };
    }
    return { kind: 'error' };
  }
}

/**
 * 脏标记里的工作区根是否与当前文件相关。
 *
 * 优先按工作区根等价比较；根未知时退回「活动文件是否落在事件根内」。
 * 两种情况都用 `isPathWithinRoot` 归一化分隔符与 Windows 大小写。
 */
function isWorkspaceEventRelevant(input: {
  eventRoot: string;
  workspaceRoot: string | null;
  filePath: string;
}): boolean {
  if (input.workspaceRoot !== null) {
    if (
      isPathWithinRoot(input.eventRoot, input.workspaceRoot) &&
      isPathWithinRoot(input.workspaceRoot, input.eventRoot)
    ) {
      return true;
    }
  }
  return isPathWithinRoot(input.filePath, input.eventRoot);
}

export interface UseWorkspaceFileRevalidationOptions {
  /** 宿主是否可见（keep-alive 面板隐藏时传 false，暂停轮询）。 */
  enabled: boolean;
  /** 当前活动文件路径；null 表示没有要校验的文件。 */
  path: string | null;
  /** 当前已知的磁盘指纹；undefined 表示尚未建立基线。 */
  etag?: string | undefined;
  /** 工作区边界根。 */
  workspaceRoot?: string | null;
  /** 只读预览允许目标落在边界根之外（与正文读取同一口径）。 */
  allowOutsideWorkspace?: boolean;
  /** 指纹变化 / 文件缺失 / 首次拿到基线时回调。 */
  onOutcome: (outcome: WorkspaceFileRevalidationOutcome) => void;
  /**
   * 收到同工作区的文件脏标记（已 300ms 合并、且宿主可见）时回调。
   * 用于 HTML 等「文件本身没变但引用的资源变了」的派生预览刷新。
   */
  onWorkspaceChanged?: () => void;
  /** 轮询间隔，默认 2s。 */
  pollIntervalMs?: number;
}

export function useWorkspaceFileRevalidation(options: UseWorkspaceFileRevalidationOptions): void {
  const {
    enabled,
    path,
    etag,
    workspaceRoot = null,
    allowOutsideWorkspace = false,
    onOutcome,
    onWorkspaceChanged,
  } = options;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const identity = useWorkspaceReadIdentity();

  const onOutcomeRef = useRef(onOutcome);
  const onWorkspaceChangedRef = useRef(onWorkspaceChanged);
  const etagRef = useRef(etag);
  const workspaceRootRef = useRef<string | null>(workspaceRoot);
  const allowOutsideWorkspaceRef = useRef(allowOutsideWorkspace);
  const pollIntervalRef = useRef(pollIntervalMs);

  // 渲染期不得写 ref（React Compiler 会放弃优化整个 hook），统一在 effect 里同步。
  useEffect(() => {
    onOutcomeRef.current = onOutcome;
    onWorkspaceChangedRef.current = onWorkspaceChanged;
    etagRef.current = etag;
    workspaceRootRef.current = workspaceRoot;
    allowOutsideWorkspaceRef.current = allowOutsideWorkspace;
    pollIntervalRef.current = pollIntervalMs;
  }, [onOutcome, onWorkspaceChanged, etag, workspaceRoot, allowOutsideWorkspace, pollIntervalMs]);

  useEffect(() => {
    if (!enabled || path === null || !token || !gatewayUrl) return;

    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dirtyTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let pendingCheck = false;
    let pendingReason: 'poll' | 'urgent' | 'dirty' = 'poll';
    let pendingWorkspaceRefresh = false;
    let failureCount = 0;
    let controller: AbortController | null = null;

    const client = createWorkspaceClient(gatewayUrl);

    const isDocumentVisible = (): boolean =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden';

    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const clearDirtyTimer = (): void => {
      if (dirtyTimer !== null) {
        clearTimeout(dirtyTimer);
        dirtyTimer = null;
      }
    };

    const scheduleNext = (delayMs: number): void => {
      if (disposed || !isDocumentVisible()) return;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        void runCheck('poll');
      }, delayMs);
    };

    const flushPendingWorkspaceRefresh = (): void => {
      if (!pendingWorkspaceRefresh) return;
      pendingWorkspaceRefresh = false;
      onWorkspaceChangedRef.current?.();
    };

    const runCheck = async (reason: 'poll' | 'urgent' | 'dirty'): Promise<void> => {
      if (disposed) return;
      if (!isDocumentVisible()) {
        if (reason !== 'poll') pendingWorkspaceRefresh = true;
        return;
      }
      if (inFlight) {
        pendingCheck = true;
        if (reason === 'urgent' || reason === 'dirty') pendingReason = reason;
        return;
      }
      clearTimer();
      inFlight = true;
      const abortController = new AbortController();
      controller = abortController;
      const knownEtag = etagRef.current;
      const result = await probeWorkspaceFileStat({
        client,
        token,
        path,
        workspaceRoot: workspaceRootRef.current,
        identity,
        ...(allowOutsideWorkspaceRef.current ? { allowOutsideWorkspace: true } : {}),
        signal: abortController.signal,
      });
      if (disposed) return;
      inFlight = false;
      if (controller === abortController) controller = null;
      if (abortController.signal.aborted) return;
      if (!isDocumentVisible()) return;

      if (result.kind === 'ok') {
        failureCount = 0;
        if (knownEtag === undefined) {
          onOutcomeRef.current({ kind: 'baseline', path, stat: result.stat });
        } else if (result.stat.etag !== knownEtag) {
          onOutcomeRef.current({ kind: 'changed', path, stat: result.stat });
        }
      } else if (result.kind === 'missing') {
        failureCount = 0;
        onOutcomeRef.current({ kind: 'missing', path });
      } else {
        failureCount = Math.min(failureCount + 1, 5);
      }

      if (disposed) return;
      if (pendingCheck) {
        pendingCheck = false;
        const nextReason = pendingReason;
        pendingReason = 'poll';
        void runCheck(nextReason);
        return;
      }
      const base = pollIntervalRef.current;
      const delay =
        result.kind === 'error' ? Math.min(base * 2 ** failureCount, MAX_BACKOFF_MS) : base;
      scheduleNext(delay);
    };

    const requestUrgentCheck = (): void => {
      if (disposed) return;
      if (!isDocumentVisible()) return;
      clearTimer();
      flushPendingWorkspaceRefresh();
      void runCheck('urgent');
    };

    const handleVisibilityChange = (): void => {
      if (disposed) return;
      if (!isDocumentVisible()) {
        clearTimer();
        return;
      }
      requestUrgentCheck();
    };

    const handleOnline = (): void => {
      requestUrgentCheck();
    };

    const unsubscribe = subscribeNotificationEvents({
      onWorkspaceFilesChanged: (event) => {
        if (disposed) return;
        if (
          !isWorkspaceEventRelevant({
            eventRoot: event.workspaceRoot,
            workspaceRoot: workspaceRootRef.current,
            filePath: path,
          })
        ) {
          return;
        }
        // 300ms 合并：一次回合里的多次写盘只换一次 stat + 一次派生预览刷新。
        if (dirtyTimer !== null) return;
        dirtyTimer = setTimeout(() => {
          dirtyTimer = null;
          if (disposed) return;
          if (!isDocumentVisible()) {
            pendingWorkspaceRefresh = true;
            return;
          }
          onWorkspaceChangedRef.current?.();
          void runCheck('dirty');
        }, DIRTY_SIGNAL_COALESCE_MS);
      },
    });

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', requestUrgentCheck);
      window.addEventListener('online', handleOnline);
    }

    // 首次进入（或切换活动文件 / 宿主重新可见）立即校验一次。
    if (isDocumentVisible()) {
      void runCheck('poll');
    }

    return () => {
      disposed = true;
      clearTimer();
      clearDirtyTimer();
      unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', requestUrgentCheck);
        window.removeEventListener('online', handleOnline);
      }
      controller?.abort();
    };
  }, [enabled, path, token, gatewayUrl, identity]);
}
