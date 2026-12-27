/**
 * TeamPageV2 中间区（内容列）装配逻辑。
 *
 * 只产出「数据 + 可见性 + 回调」，不产出 JSX（本文件是 .ts）；
 * 具体节点组装见 views/TeamPageMiddleArea.tsx。
 *
 * 边界：
 *   - 负责中间区渲染所需的派生值：classic 运营条数据、对话流尾部卡片可见性、
 *     共享会话覆盖条件、layer-todo 侧栏开关、失败任务数 / 重试、classic 聚焦滚动。
 *   - 会话级 view state（middleTab / 焦点模式等）由页面从 useTeamSessionViewState
 *     传入，本 hook 不读写 localStorage，也不复制这些状态。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { TeamClient } from '@openAwork/web-client';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { resolveSupersededClarificationIds } from '../../../stores/team/clarification-identity.js';
import type {
  ClarificationItem,
  HandoffEntry,
  LayerNode,
} from '../../../stores/team/team-events.js';
import {
  filterActiveAuditEntries,
  useRollbackVoidWindows,
} from '../../../stores/team/rollback-tombstones.js';
import type {
  AgentTeamsSidebarTeam,
  AgentTeamsWorkspaceGroup,
} from '../runtime/data/team-runtime-types.js';
import type { TeamRuntimeReferenceViewData } from '../runtime/data/team-runtime-reference-types.js';
import type { TeamPageMode } from '../runtime/hooks/use-team-page-state.js';
import type { SuggestionContext } from '../runtime/shell/controls/SmartInputGuide.js';
import type { MiddleTabKey } from '../runtime/tabs/MiddleTabRouter.js';

export interface UseTeamMiddleAreaParams {
  readonly accessToken: string | null;
  readonly clarificationItems: readonly ClarificationItem[];
  readonly data: TeamRuntimeReferenceViewData;
  readonly effectiveFocusMode: boolean;
  readonly effectiveMode: TeamPageMode;
  readonly effectiveWorkspaceGroups: readonly AgentTeamsWorkspaceGroup[];
  readonly isClassicWorkbench: boolean;
  readonly isMobile: boolean;
  readonly isSelectedSharedSession: boolean;
  readonly layerNodesMap: ReadonlyMap<string, LayerNode>;
  readonly middleTab: MiddleTabKey;
  readonly pauseResumeBusy: boolean;
  readonly refreshWorkspaceSnapshot: () => void;
  readonly scopedHandoffs: readonly HandoffEntry[];
  readonly selectedRuntimeSessionScope: ReadonlySet<string> | null;
  readonly selectedTeam: AgentTeamsSidebarTeam | null;
  readonly selectedTeamId: string;
  readonly setFocusMode: Dispatch<SetStateAction<boolean>>;
  readonly teamClient: TeamClient | null;
}

export interface TeamMiddleAreaState {
  readonly classicConversationChromeActive: boolean;
  readonly classicConversationSurface: boolean;
  readonly classicFailedHandoffs: HandoffEntry[];
  readonly classicLayerNodes: LayerNode[];
  readonly classicPendingClarifications: ClarificationItem[];
  readonly classicRunningHandoffs: HandoffEntry[];
  readonly conversationReceptionSessionId: string | null;
  readonly failedTaskCount: number;
  readonly handleClassicFocusFail: () => void;
  readonly handleClassicFocusWorkbench: () => void;
  readonly handleRetryFailed: () => Promise<void>;
  readonly isSelectedSharedSession: boolean;
  readonly retryingFailed: boolean;
  readonly setSuggestionDismissed: Dispatch<SetStateAction<boolean>>;
  readonly showErrorDiagnostics: boolean;
  readonly showSmartSuggestion: boolean;
  readonly showWorkbenchSidePanel: boolean;
  readonly suggestionContext: SuggestionContext;
}

/**
 * 重试失败任务的统一包装：置 busy → try → catch 交给 `onError` → finally 清 busy。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本 hook 这处 try
 * 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runRetryFailedOnce(ctx: {
  setBusy: (busy: boolean) => void;
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setBusy(true);
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.setBusy(false);
  }
}

export function useTeamMiddleArea({
  accessToken,
  clarificationItems,
  data,
  effectiveFocusMode,
  effectiveMode,
  effectiveWorkspaceGroups,
  isClassicWorkbench,
  isMobile,
  isSelectedSharedSession,
  layerNodesMap,
  middleTab,
  pauseResumeBusy,
  refreshWorkspaceSnapshot,
  scopedHandoffs,
  selectedRuntimeSessionScope,
  selectedTeam,
  selectedTeamId,
  setFocusMode,
  teamClient,
}: UseTeamMiddleAreaParams): TeamMiddleAreaState {
  // 派生当前选中会话的失败任务数（用于标签页红点 + 错误面板）
  const rollbackVoidWindows = useRollbackVoidWindows();
  const failedTaskCount = useMemo(() => {
    const activeFailedHandoffCount = filterActiveAuditEntries(
      scopedHandoffs,
      rollbackVoidWindows,
    ).filter((handoff) => handoff.state === 'failed').length;
    return selectedTeam?.taskFailed ?? activeFailedHandoffCount;
  }, [rollbackVoidWindows, scopedHandoffs, selectedTeam?.taskFailed]);

  // 当前输入建议上下文
  const selectedTeamStatus = selectedTeam?.status;
  const suggestionContext = useMemo<SuggestionContext>(() => {
    // 新一轮已经在跑时优先提示运行态：上一轮的失败记录还在，但用户刚重新发送
    // 需求后不应继续顶着「失败建议」。会话自身在生成中（即使尚未产生 handoff）
    // 同样不算空闲，避免流式回复下方继续顶着输入建议气泡。
    if (effectiveMode === 'running' || selectedTeamStatus === 'running') return 'running';
    if (effectiveMode === 'paused' || selectedTeamStatus === 'paused') return 'clarifying';
    if (failedTaskCount > 0) return 'failure';
    if (effectiveMode === 'idle') return 'idle';
    return 'default';
  }, [effectiveMode, failedTaskCount, selectedTeamStatus]);

  const [suggestionDismissed, setSuggestionDismissed] = useState(false);

  // 失败任务数变化时重置 dismiss 状态
  useEffect(() => {
    if (failedTaskCount > 0) {
      setSuggestionDismissed(false);
    }
  }, [failedTaskCount]);

  const [retryingFailed, setRetryingFailed] = useState(false);
  const recoverableFailedHandoffs = useMemo(
    () =>
      scopedHandoffs.filter(
        (handoff) =>
          handoff.state === 'failed' &&
          handoff.reviewDispositionHandled !== true &&
          handoff.recoverableFailure === true,
      ),
    [scopedHandoffs],
  );

  const handleRetryFailed = useCallback(async () => {
    if (
      !accessToken ||
      !teamClient ||
      !selectedTeamId ||
      isSelectedSharedSession ||
      pauseResumeBusy
    ) {
      return;
    }
    // 置 busy 与 try/catch/finally 一起下沉到模块级 `runRetryFailedOnce`（见其注释）。
    await runRetryFailedOnce({
      setBusy: setRetryingFailed,
      onError: (error) => {
        const message = error instanceof Error ? error.message : '重试失败任务时发生错误';
        toast(`重试失败：${message}`, 'error');
      },
      run: async () => {
        // failed 派发的重试入口是 remediation（retryFailedHandoff），不是 resume-all：
        // resume-all 只恢复 paused 的 handoff，对 failed 一条都不会动，点了等于没反应。
        if (recoverableFailedHandoffs.length > 0) {
          const result = await teamClient.runRuntimeAlertRemediation(
            accessToken,
            'handoff-failure',
            { sessionId: selectedTeamId },
          );
          refreshWorkspaceSnapshot();
          if (result.resetCount > 0) {
            toast(`已提交 ${result.resetCount} 个失败任务重试请求，正在断点续传…`, 'success');
          } else {
            toast('失败任务暂不可自动重试，请重新发送需求或重新规划。', 'warning');
          }
          return;
        }
        const result = await teamClient.resumeAllRuntimeSessions(accessToken, selectedTeamId);
        refreshWorkspaceSnapshot();
        if (result.resumedHandoffCount > 0 || result.resumedSessionCount > 0) {
          toast('已提交恢复请求，正在断点续传…', 'success');
        } else {
          toast('没有可自动重试的失败任务，请重新发送需求或重新规划。', 'warning');
        }
      },
    });
  }, [
    accessToken,
    isSelectedSharedSession,
    pauseResumeBusy,
    recoverableFailedHandoffs,
    refreshWorkspaceSnapshot,
    selectedTeamId,
    teamClient,
  ]);

  const conversationReceptionSessionId = useMemo(() => {
    if (!data.defaultReceptionSessionId) {
      return null;
    }
    const receptionSession = effectiveWorkspaceGroups
      .flatMap((group) => group.sessions)
      .find((session) => session.id === data.defaultReceptionSessionId);
    return receptionSession?.isSharedSession ? null : data.defaultReceptionSessionId;
  }, [data.defaultReceptionSessionId, effectiveWorkspaceGroups]);

  const classicFailedHandoffs = useMemo(
    () => scopedHandoffs.filter((h) => h.state === 'failed'),
    [scopedHandoffs],
  );
  const classicRunningHandoffs = useMemo(
    () => scopedHandoffs.filter((h) => h.state === 'running' || h.state === 'claimed'),
    [scopedHandoffs],
  );
  const supersededClarificationIds = useMemo(
    () => resolveSupersededClarificationIds(clarificationItems),
    [clarificationItems],
  );
  const classicPendingClarifications = useMemo(() => {
    const pending = clarificationItems.filter(
      (item) => item.status === 'pending' && !supersededClarificationIds.has(item.id),
    );
    if (!selectedRuntimeSessionScope) {
      // 未选中本地运行树会话时，不跨会话展示澄清，避免脏状态
      return selectedTeamId
        ? pending.filter(
            (item) => item.sessionId === selectedTeamId || item.fromSessionId === selectedTeamId,
          )
        : [];
    }
    return pending.filter(
      (item) =>
        selectedRuntimeSessionScope.has(item.sessionId) ||
        selectedRuntimeSessionScope.has(item.fromSessionId),
    );
  }, [clarificationItems, selectedRuntimeSessionScope, selectedTeamId, supersededClarificationIds]);

  const handleClassicFocusFail = useCallback(() => {
    // 优先滚到对话内联失败/澄清卡，否则滚到运营条 attention 锚点
    const inline = document.querySelector(
      '[data-team-classic-inline-cards] [data-team-attention-anchor="true"]',
    );
    const target =
      inline ??
      document.querySelector('[data-team-classic-ops-chrome] [data-team-attention-anchor="true"]');
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, []);

  const handleClassicFocusWorkbench = useCallback(() => {
    if (effectiveFocusMode) {
      setFocusMode(false);
    }
    // 澄清已内联在输入框上方（对话流内直接回答）；这里退出专注模式后把内联面板滚进视野。
    if (typeof document === 'undefined') return;
    const scrollToClarificationPanel = () => {
      const panel = document.querySelector<HTMLElement>('[data-team-clarification-anchor="true"]');
      panel?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    scrollToClarificationPanel();
    requestAnimationFrame(scrollToClarificationPanel);
  }, [effectiveFocusMode, setFocusMode]);

  // 层级节点快照：classic 右侧 layer/todo 工作台与工作流画布共用（画布侧会再按会话作用域过滤）。
  const classicLayerNodes = useMemo(() => Array.from(layerNodesMap.values()), [layerNodesMap]);
  // 右侧 layer/todo 工作台只挂在「对话」中间区；其它主 tab（含 office）必须回到中间内容切换。
  // 注意不能把 office 也算进来：office 是独立 3D 视图（MiddleTabRouter 的 case 'office'），
  // 若走 classicConversationSurface 会渲染成对话区，导致 3D 按钮第一次点击无任何变化、
  // 必须点第二次（middleTab 已是 office 时触发全屏）才“进入”。
  const classicConversationSurface = middleTab === 'conversation';
  const classicConversationChromeActive =
    isClassicWorkbench && Boolean(selectedTeamId) && !isSelectedSharedSession;
  const showErrorDiagnostics =
    !isClassicWorkbench && !isSelectedSharedSession && failedTaskCount > 0;
  // 失败态不再叠加建议气泡：首屏已经有「当前卡点卡 → 对话流运行提示卡 → 错误诊断简报」
  // 三处讲同一件事，第四条只会在输入框上方再堆一行红字。建议气泡只服务空闲首轮。
  const showSmartSuggestion =
    !isClassicWorkbench &&
    Boolean(selectedTeamId) &&
    suggestionContext === 'idle' &&
    !suggestionDismissed &&
    !isMobile;
  const showWorkbenchSidePanel =
    isClassicWorkbench && classicConversationSurface && !effectiveFocusMode && !isMobile;

  return {
    classicConversationChromeActive,
    classicConversationSurface,
    classicFailedHandoffs,
    classicLayerNodes,
    classicPendingClarifications,
    classicRunningHandoffs,
    conversationReceptionSessionId,
    failedTaskCount,
    handleClassicFocusFail,
    handleClassicFocusWorkbench,
    handleRetryFailed,
    isSelectedSharedSession,
    retryingFailed,
    setSuggestionDismissed,
    showErrorDiagnostics,
    showSmartSuggestion,
    showWorkbenchSidePanel,
    suggestionContext,
  };
}
