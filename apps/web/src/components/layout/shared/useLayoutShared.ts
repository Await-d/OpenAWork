/**
 * useLayoutShared — Layout 层共享逻辑 Hook。
 *
 * 包含两种布局模式共用的 state、effects、callbacks：
 * - 认证状态
 * - 窄屏检测
 * - uiState store 关键字段
 * - 命令面板
 * - 权限/问题订阅
 * - 键盘快捷键
 * - 会话搜索
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { useAuthStore } from '../../../stores/auth/auth.js';
import type { CommandItem } from '@openAwork/shared-ui';
import { useCommandRegistry } from '../../../hooks/command/useCommandRegistry.js';
import { preloadRouteModuleByPath } from '../../../routes/preloadable-route-modules.js';
import { createQuestionsClient, createSessionsClient } from '@openAwork/web-client';
import type { PendingQuestionRequest, SessionSearchResult } from '@openAwork/web-client';
import {
  requestCurrentSessionRefresh,
  requestSessionListRefresh,
  subscribeCurrentSessionRefresh,
  subscribeSessionPendingPermission,
  subscribeSessionPendingQuestion,
} from '../../../utils/session/session-list-events.js';
import { publishDialogueModeSwitchFromReply } from '../../../utils/session/dialogue-mode-events.js';
import {
  toSessionPendingPermissionStateFromRequest,
  type SessionPendingPermissionState,
} from '../../../utils/permission/pending-permission-state.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';
import { getRecoveryPendingInteractions } from '../../conversation-runtime/session/recovery-read-model.js';
import { isWithinTerminalScope } from '../../../utils/terminal-scope.js';
import {
  fetchSessionRecoveryOnce,
  SESSION_RECOVERY_CHILD_TURN_LIMIT,
  SESSION_RECOVERY_MESSAGE_LIMIT,
} from '../../../utils/session/session-recovery-flight.js';
import { copyTextToClipboard } from '../file-tree/file-tree-actions.js';

type PendingQuestionReplyStatus = 'answered' | 'dismissed';

function resolveQuestionReplyError(error: unknown): {
  dismissPrompt: boolean;
  inlineMessage: string;
  toastMessage?: string;
} {
  const httpError =
    typeof error === 'object' && error !== null && typeof Reflect.get(error, 'status') === 'number'
      ? {
          status: Reflect.get(error, 'status') as number,
          data: Reflect.get(error, 'data') as { error?: string } | undefined,
        }
      : null;

  if (httpError) {
    if (httpError.status === 409 && httpError.data?.error === 'Question request expired') {
      return {
        dismissPrompt: true,
        inlineMessage: '该问题已过期，正在重新同步。',
        toastMessage: '问题已过期，已重新同步状态。',
      };
    }

    if (httpError.status === 409 && httpError.data?.error === 'Question request already resolved') {
      return {
        dismissPrompt: true,
        inlineMessage: '该问题已被处理，正在重新同步。',
        toastMessage: '问题已被处理，已重新同步状态。',
      };
    }

    if (httpError.status === 404) {
      return {
        dismissPrompt: true,
        inlineMessage: '问题已不存在，正在重新同步。',
        toastMessage: '问题已不存在，已重新同步状态。',
      };
    }
  }

  return {
    dismissPrompt: false,
    inlineMessage: error instanceof Error ? error.message : '提交回答失败，请重试。',
  };
}

export interface LayoutSharedState {
  // auth
  readonly accessToken: string | null;
  readonly clearAuth: () => void;
  readonly gatewayUrl: string;

  // viewport
  readonly isNarrowViewport: boolean;

  // uiState
  readonly layoutMode: 'fusion' | 'classic';
  readonly sidebarTab: 'sessions' | 'files';
  readonly setSidebarTab: (tab: 'sessions' | 'files') => void;
  readonly leftSidebarOpen: boolean;
  readonly toggleLeftSidebar: () => void;
  readonly setLeftSidebarOpen: (open: boolean) => void;
  readonly chatView: string;
  readonly navigateToHome: () => void;
  readonly pinnedSessions: string[];
  readonly togglePinSession: (sessionId: string) => void;
  readonly isPinned: (sessionId: string) => boolean;

  // routing
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly location: ReturnType<typeof useLocation>;
  readonly preloadRoute: (path: string) => void;
  readonly isChatRoute: boolean;
  readonly isTeamRoute: boolean;
  readonly currentChatSessionId: string | null;

  // command palette
  readonly isPaletteOpen: boolean;
  readonly setIsPaletteOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  readonly paletteQuery: string;
  readonly setPaletteQuery: (query: string) => void;
  readonly paletteCommands: CommandItem[];

  // pending permission
  readonly pendingPermissionIndicator: boolean;
  readonly setPendingPermissionIndicator: (v: boolean) => void;
  readonly setPendingConfirmDialog: (
    dialog: {
      skillName: string;
      permissions: import('@openAwork/shared-ui').PermissionItem[];
      trustLevel: 'full' | 'standard' | 'restricted';
    } | null,
  ) => void;
  readonly pendingConfirmDialog: {
    skillName: string;
    permissions: import('@openAwork/shared-ui').PermissionItem[];
    trustLevel: 'full' | 'standard' | 'restricted';
  } | null;

  // pending question
  readonly pendingQuestion: PendingQuestionRequest | null;
  readonly pendingQuestionAnswers: string[][];
  readonly pendingQuestionReplyStatus: PendingQuestionReplyStatus | null;
  readonly pendingQuestionReplyError: string | null;
  readonly togglePendingQuestionAnswer: (
    questionIndex: number,
    optionLabel: string,
    multiple: boolean,
  ) => void;
  readonly replyPendingQuestion: (status: 'answered' | 'dismissed') => Promise<void>;

  // layout transition
  readonly layoutModeKey: string;
}

/**
 * 待处理问题回复的统一包装：`run` 全流程留在 try 内，catch 交给 `onError`，finally 收尾。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，也不支持 try 内的
 * 值块（`...(cond ? … : {})`、三元）。语义逐字照搬。
 */
async function runPendingQuestionReplyOnce(ctx: {
  onError: (error: unknown) => void;
  onFinally: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.onFinally();
  }
}

export function useLayoutShared(
  theme: 'dark' | 'light',
  onToggleTheme?: () => void,
): LayoutSharedState {
  const accessToken = useAuthStore((s) => s.accessToken);
  const clearAuth = useAuthStore((s) => s.clearAuth);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);

  // 侧栏常驻门槛与会话面板停靠门槛 `canDockSidePanel` 统一到 `desktopMin`（1180）：
  // 1180 以下侧栏一律浮层。历史上这里用 960，与 1180 之间留下 220px 空隙 ——
  // 1024 横屏下侧栏吃掉 260px、会话面板再叠 520px overlay，对话区只剩 244px。
  //
  // ⚠ 这句「一律浮层」原先只是**意图**：经典布局的 `AppSidebar` 一直是
  // `flexShrink: 0` 的静态 flex 项，从未真正浮层化（融合布局的 `FusionSidebar`
  // 走的是自己那套 ≤640 抽屉）。现在由 `useClassicSidebarPresentation`
  // 消费同一个 `MEDIA.belowDesktop` 落实，两处判据同源。
  const isNarrowViewport = useMediaQuery(MEDIA.belowDesktop);

  const uiState = useUIStateStore();
  const layoutMode = uiState.workbenchLayoutMode;
  const sidebarTab = uiState.sidebarTab;
  const setSidebarTab = uiState.setSidebarTab;
  const leftSidebarOpen = uiState.leftSidebarOpen;
  const toggleLeftSidebar = uiState.toggleLeftSidebar;
  const setLeftSidebarOpen = uiState.setLeftSidebarOpen;
  const chatView = uiState.chatView;
  const navigateToHome = uiState.navigateToHome;
  const pinnedSessions = uiState.pinnedSessions;
  const togglePinSession = uiState.togglePinSession;
  // 不能直接取 `uiState.isPinned`：它是 store 创建时定义一次的闭包，引用**永不变化**。
  // 而 `SessionSidebarSessionRow` 是按 props 浅比较的 memo 组件——函数引用不变就会
  // bail out，即使本 hook 重渲染了，行上的置顶图标也不会更新。
  // 现场表现：「置顶后立刻排到前面（排序读的是数组），但图标要刷新页面才出现」。
  const isPinned = useMemo(() => {
    const pinned = new Set(pinnedSessions);
    return (sessionId: string) => pinned.has(sessionId);
  }, [pinnedSessions]);

  const navigate = useNavigate();
  const location = useLocation();
  const preloadRoute = useCallback((path: string) => {
    void preloadRouteModuleByPath(path);
  }, []);
  const isChatRoute = location.pathname.startsWith('/chat');
  const isTeamRoute = location.pathname.startsWith('/team');
  // 注意：team 路由 + 窄视口（≤1179）下**不再隐藏全局侧栏**。team 页自己的侧栏已
  // 移除（会话列表由全局侧栏承载），隐藏它会让小平板看不见会话列表。
  // - fusion：与 chat 同口径 —— 641–1179 为 Rail + Panel 常驻，≤640 走 compact 抽屉；
  // - classic：AppSidebar 在这一档本来就是 overlay 浮层抽屉（≤1179）。
  const currentChatSessionId = location.pathname.split('/chat/')[1]?.split('/')[0] ?? null;
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteSearchResults, setPaletteSearchResults] = useState<SessionSearchResult[]>([]);
  const paletteDescriptors = useCommandRegistry('palette');

  const [pendingPermissionIndicator, setPendingPermissionIndicator] = useState(false);
  const [pendingConfirmDialog, setPendingConfirmDialog] = useState<{
    skillName: string;
    permissions: import('@openAwork/shared-ui').PermissionItem[];
    trustLevel: 'full' | 'standard' | 'restricted';
  } | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestionRequest | null>(null);
  const [pendingQuestionAnswers, setPendingQuestionAnswers] = useState<string[][]>([]);
  const [pendingQuestionReplyStatus, setPendingQuestionReplyStatus] =
    useState<PendingQuestionReplyStatus | null>(null);
  const [pendingQuestionReplyError, setPendingQuestionReplyError] = useState<string | null>(null);

  const pendingPermissionRef = useRef<SessionPendingPermissionState | null>(null);

  const updatePendingPermission = useCallback((next: SessionPendingPermissionState | null) => {
    pendingPermissionRef.current = next;
    setPendingPermissionIndicator(next !== null);
  }, []);

  const applyPendingQuestion = useCallback(
    (
      nextQuestion: PendingQuestionRequest | null,
      options?: { preserveAnswersForSameRequest?: boolean },
    ) => {
      setPendingQuestion((previous) => {
        const nextQuestionId = nextQuestion?.requestId ?? null;
        const preserveAnswers =
          options?.preserveAnswersForSameRequest === true &&
          nextQuestionId !== null &&
          previous?.requestId === nextQuestionId;

        setPendingQuestionReplyStatus(null);
        setPendingQuestionReplyError(null);
        if (!preserveAnswers) {
          setPendingQuestionAnswers(nextQuestion ? nextQuestion.questions.map(() => []) : []);
        }

        return nextQuestion;
      });
    },
    [],
  );

  const loadPendingInteractionState = useCallback(
    async (
      sessionId: string,
      options?: { preserveQuestionAnswersForSameRequest?: boolean; signal?: AbortSignal },
    ) => {
      if (!accessToken) {
        updatePendingPermission(null);
        applyPendingQuestion(null);
        return;
      }

      // 走 recovery 在途单飞：同一时刻 ChatPage 的会话切换大 effect 也在读
      // 同一份读模型，本调用直接复用它在途的那一次往返，不再单独发请求。
      // messageLimit 必须与 ChatPage 对齐（见 SESSION_RECOVERY_MESSAGE_LIMIT）：
      // 两边同值才能合并成一次请求，流量不增反减。
      const recovery = await fetchSessionRecoveryOnce({
        gatewayUrl,
        token: accessToken,
        sessionId,
        messageLimit: SESSION_RECOVERY_MESSAGE_LIMIT,
        // 本链路只取待处理权限 / 提问，子会话正文一个字节都不读。
        childTurnLimit: SESSION_RECOVERY_CHILD_TURN_LIMIT,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const pendingInteractions = getRecoveryPendingInteractions(recovery);
      updatePendingPermission(
        toSessionPendingPermissionStateFromRequest(pendingInteractions.pendingPermission),
      );
      applyPendingQuestion(pendingInteractions.pendingQuestion, {
        preserveAnswersForSameRequest: options?.preserveQuestionAnswersForSameRequest === true,
      });
    },
    [accessToken, applyPendingQuestion, gatewayUrl, updatePendingPermission],
  );

  // 窄屏 overlay 收起只在「路由 / 视口状态实际变化」时触发：
  // 挂载首帧必须让位于持久化偏好——否则刷新后用户上次的展开状态会被
  // 这里无条件按掉（leftSidebarOpen 本身是持久化的，被忘掉的全是这类
  // 挂载期强制重置）。StrictMode 双跑 effect 也会被 prevKey 相同挡住。
  const narrowSidebarPrevKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const nextKey = `${isChatRoute}:${isNarrowViewport}`;
    const prevKey = narrowSidebarPrevKeyRef.current;
    narrowSidebarPrevKeyRef.current = nextKey;
    if (prevKey === null || prevKey === nextKey) {
      return;
    }
    if (isChatRoute && isNarrowViewport) {
      setLeftSidebarOpen(false);
    }
  }, [isChatRoute, isNarrowViewport, setLeftSidebarOpen]);

  useEffect(() => {
    if (!accessToken) {
      pendingPermissionRef.current = null;
      setPendingPermissionIndicator(false);
      return;
    }
    return subscribeSessionPendingPermission((sessionId, permission) => {
      // 其它会话的切换 / 重置空广播不能把当前会话的指示点熄灭；同会话空广播才清。
      if (
        permission === null &&
        pendingPermissionRef.current !== null &&
        pendingPermissionRef.current.targetSessionId !== sessionId
      ) {
        return;
      }
      pendingPermissionRef.current = permission;
      setPendingPermissionIndicator(permission !== null);
    });
  }, [accessToken]);

  useEffect(() => {
    if (!accessToken || !currentChatSessionId) {
      applyPendingQuestion(null);
      return;
    }

    applyPendingQuestion(null);

    const controller = new AbortController();
    void loadPendingInteractionState(currentChatSessionId, { signal: controller.signal }).catch(
      () => {
        if (controller.signal.aborted) {
          return;
        }
      },
    );

    return () => controller.abort();
  }, [accessToken, applyPendingQuestion, currentChatSessionId, loadPendingInteractionState]);

  useEffect(() => {
    if (!currentChatSessionId) {
      return;
    }

    return subscribeCurrentSessionRefresh((sessionId) => {
      if (sessionId !== currentChatSessionId) {
        return;
      }
      void loadPendingInteractionState(sessionId, {
        preserveQuestionAnswersForSameRequest: true,
      }).catch(() => {
        return;
      });
    });
  }, [currentChatSessionId, loadPendingInteractionState]);

  const togglePendingQuestionAnswer = useCallback(
    (questionIndex: number, optionLabel: string, multiple: boolean) => {
      setPendingQuestionAnswers((previous) => {
        const next = previous.map((answers) => [...answers]);
        while (next.length <= questionIndex) {
          next.push([]);
        }
        const currentAnswers = next[questionIndex] ?? [];
        if (multiple) {
          next[questionIndex] = currentAnswers.includes(optionLabel)
            ? currentAnswers.filter((answer) => answer !== optionLabel)
            : [...currentAnswers, optionLabel];
        } else {
          next[questionIndex] = currentAnswers.includes(optionLabel) ? [] : [optionLabel];
        }
        return next;
      });
    },
    [],
  );

  const replyPendingQuestion = useCallback(
    async (status: 'answered' | 'dismissed') => {
      if (!accessToken || !pendingQuestion) {
        applyPendingQuestion(null);
        return;
      }

      const payload =
        status === 'answered'
          ? { answers: pendingQuestionAnswers, requestId: pendingQuestion.requestId, status }
          : { requestId: pendingQuestion.requestId, status };
      const currentSessionId = currentChatSessionId;
      const targetSessionId = pendingQuestion.sessionId;

      // try/catch/finally 下沉到模块级 `runPendingQuestionReplyOnce`（见其注释）。
      await runPendingQuestionReplyOnce({
        onError: (error) => {
          const resolved = resolveQuestionReplyError(error);
          if (resolved.dismissPrompt) {
            applyPendingQuestion(null);
            toast(resolved.toastMessage ?? resolved.inlineMessage, 'warning', 4200);
            if (currentSessionId) {
              requestCurrentSessionRefresh(currentSessionId);
            }
            if (targetSessionId !== currentSessionId) {
              requestCurrentSessionRefresh(targetSessionId);
            }
            requestSessionListRefresh();
          } else {
            setPendingQuestionReplyError(resolved.inlineMessage);
          }
        },
        onFinally: () => {
          setPendingQuestionReplyStatus(null);
        },
        run: async () => {
          setPendingQuestionReplyStatus(status);
          setPendingQuestionReplyError(null);
          const replyResult = await createQuestionsClient(gatewayUrl).reply(
            accessToken,
            pendingQuestion.sessionId,
            payload,
          );
          // 澄清模式共识确认 / 计划批准会触发服务端自动切换对话模式。
          publishDialogueModeSwitchFromReply({
            ...(replyResult.dialogueMode ? { dialogueMode: replyResult.dialogueMode } : {}),
            sessionId: pendingQuestion.sessionId,
          });
          applyPendingQuestion(null);
          if (currentSessionId) {
            requestCurrentSessionRefresh(currentSessionId);
          }
          if (targetSessionId !== currentSessionId) {
            requestCurrentSessionRefresh(targetSessionId);
          }
          requestSessionListRefresh();
        },
      });
    },
    [
      accessToken,
      applyPendingQuestion,
      currentChatSessionId,
      gatewayUrl,
      pendingQuestion,
      pendingQuestionAnswers,
    ],
  );

  useEffect(() => {
    if (!currentChatSessionId) {
      return;
    }

    return subscribeSessionPendingQuestion((sessionId, question) => {
      if (sessionId === currentChatSessionId) {
        applyPendingQuestion(question, { preserveAnswersForSameRequest: true });
      }
    });
  }, [applyPendingQuestion, currentChatSessionId]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // 焦点在终端面板内时全部放行：这些键位归 xterm 的按键矩阵管
      // （Ctrl/⌘+K = clear-buffer 等，见 terminal-key-handlers.ts）。
      if (isWithinTerminalScope(e.target)) return;
      const ctrl = e.metaKey || e.ctrlKey;
      if (ctrl && e.key === 'k') {
        e.preventDefault();
        setIsPaletteOpen((o) => !o);
        return;
      }
      if (ctrl && e.key === 'b') {
        e.preventDefault();
        toggleLeftSidebar();
        return;
      }
      if (ctrl && e.key === 'n') {
        e.preventDefault();
        navigateToHome();
        preloadRoute('/chat');
        void navigate('/chat');
        return;
      }
      if (ctrl && e.key === ',') {
        e.preventDefault();
        preloadRoute('/settings');
        void navigate('/settings');
        return;
      }
      if (ctrl && e.shiftKey && e.key === 'C') {
        e.preventDefault();
        const text = document.querySelector('.outlet-content-wrap')?.textContent ?? '';
        void copyTextToClipboard(text).catch((copyError: unknown) => {
          console.warn('复制页面内容失败', copyError);
        });
        return;
      }
      if (e.key === 'Escape') {
        (document.activeElement as HTMLElement | null)?.blur();
        return;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [toggleLeftSidebar, navigateToHome, navigate, preloadRoute]);

  const paletteCommands = useMemo<CommandItem[]>(() => {
    const commandItems = paletteDescriptors.flatMap((command) => {
      const action = command.action;

      switch (action.kind) {
        case 'navigate':
          return [
            {
              id: command.id,
              label: command.label,
              description: command.description,
              shortcut: command.shortcut,
              onExecute: () => {
                preloadRoute(action.to);
                void navigate(action.to);
              },
            },
          ];
        case 'toggle_theme':
          if (!onToggleTheme) return [];
          return [
            {
              id: command.id,
              label: command.label,
              description: theme === 'dark' ? '切换到亮色' : '切换到暗色',
              shortcut: command.shortcut,
              onExecute: onToggleTheme,
            },
          ];
        default:
          return [];
      }
    });

    const searchItems = paletteSearchResults.map(
      (result) =>
        ({
          id: `session-search:${result.messageId}`,
          label: `会话 · ${result.title?.trim() || result.sessionId}`,
          description: result.snippet.replaceAll('<mark>', '').replaceAll('</mark>', ''),
          onExecute: () => {
            preloadRoute('/chat');
            void navigate(`/chat/${result.sessionId}`);
          },
          shortcut: '结果',
        }) satisfies CommandItem,
    );

    return [...searchItems, ...commandItems];
  }, [navigate, onToggleTheme, paletteDescriptors, paletteSearchResults, preloadRoute, theme]);

  useEffect(() => {
    if (!isPaletteOpen || !accessToken || paletteQuery.trim().length < 2) {
      setPaletteSearchResults([]);
      return;
    }

    const controller = new AbortController();
    const handle = window.setTimeout(() => {
      void createSessionsClient(gatewayUrl)
        .search(accessToken, paletteQuery.trim(), {
          limit: 6,
          signal: controller.signal,
        })
        .then((results) => {
          if (!controller.signal.aborted) {
            setPaletteSearchResults(results);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setPaletteSearchResults([]);
          }
        });
    }, 120);

    return () => {
      controller.abort();
      window.clearTimeout(handle);
    };
  }, [accessToken, gatewayUrl, isPaletteOpen, paletteQuery]);

  return {
    accessToken,
    clearAuth,
    gatewayUrl,
    isNarrowViewport,
    layoutMode,
    sidebarTab,
    setSidebarTab,
    leftSidebarOpen,
    toggleLeftSidebar,
    setLeftSidebarOpen,
    chatView,
    navigateToHome,
    pinnedSessions,
    togglePinSession,
    isPinned,
    navigate,
    location,
    preloadRoute,
    isChatRoute,
    isTeamRoute,
    currentChatSessionId,
    isPaletteOpen,
    setIsPaletteOpen,
    paletteQuery,
    setPaletteQuery,
    paletteCommands,
    pendingPermissionIndicator,
    setPendingPermissionIndicator,
    setPendingConfirmDialog,
    pendingConfirmDialog,
    pendingQuestion,
    pendingQuestionAnswers,
    pendingQuestionReplyStatus,
    pendingQuestionReplyError,
    togglePendingQuestionAnswer,
    replyPendingQuestion,
    layoutModeKey: `layout-body-${layoutMode}`,
  };
}
