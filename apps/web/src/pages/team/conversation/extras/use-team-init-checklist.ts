/**
 * use-team-init-checklist · 团队会话「初始化阶段」清单交互 hook
 *
 * 负责：
 *   - 从传入的 sessionMetadata.teamInit 取初始状态（避免首屏多一次请求）
 *   - 调 web-client 的 confirm / skip / run 端点执行 / 跳过步骤
 *   - 「全部执行」走一次批量端点（POST /init/run），不再逐步骤串行 HTTP；
 *     部分步骤失败时按 results 汇总失败原因展示
 *   - 操作返回的最新 teamInit 直接驱动本地状态；同时 session.init.changed 事件
 *     会触发外层 reload，metadata 更新后通过 effect 同步进来
 *
 * 设计要点：每个带副作用的步骤都需要用户显式点「执行 / 跳过」，与方案约束一致。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createTeamClient, type TeamInitActionResult } from '@openAwork/web-client';
import type { TeamInitState, TeamInitStepKey } from '@openAwork/shared';
import { isTeamInitFinished } from '@openAwork/shared';
import { useAuthStore } from '../../../../stores/auth/auth.js';

interface UseTeamInitChecklistInput {
  sessionId: string;
  /** 已解析的会话 metadata（含 teamInit），来源同 TeamSessionEmptyState。 */
  sessionMetadata?: Record<string, unknown> | null;
}

export interface TeamInitChecklistState {
  teamInit: TeamInitState | null;
  /** 当前正在执行的步骤 key（用于禁用按钮 / 显示 spinner）。 */
  pendingStepKey: TeamInitStepKey | 'all' | null;
  /** 当前批量/自动执行中具体在跑的步骤（用于精确展示每步 running 态）。 */
  runningStepKeys: TeamInitStepKey[];
  error: string | null;
  finished: boolean;
  confirmStep: (stepKey: TeamInitStepKey) => Promise<void>;
  skipStep: (stepKey: TeamInitStepKey) => Promise<void>;
  skipAll: () => Promise<void>;
  confirmAllPending: () => Promise<void>;
}

/** 只读分析类步骤：进入会话后自动后台执行，不需要用户确认。 */
const READ_ONLY_INIT_STEP_KEYS = new Set<TeamInitStepKey>([
  'read-project-level1',
  'extract-project-memory',
  'understand-architecture',
]);

function extractTeamInit(metadata?: Record<string, unknown> | null): TeamInitState | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = metadata['teamInit'];
  if (!raw || typeof raw !== 'object') return null;
  return raw as TeamInitState;
}

/**
 * 「置 pendingStepKey → 执行 → 必清 pendingStepKey」的统一包装（**无 catch**：异常继续
 * 向上抛给调用方，与原语义一致）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本 hook 4 处
 * 该类动作会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runWithPendingStepKey(ctx: {
  pendingKey: TeamInitStepKey | 'all';
  setPendingStepKey: (key: TeamInitStepKey | 'all' | null) => void;
  setRunningStepKeys?: (keys: TeamInitStepKey[]) => void;
  runningKeys?: TeamInitStepKey[];
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setPendingStepKey(ctx.pendingKey);
  ctx.setRunningStepKeys?.(ctx.runningKeys ?? []);
  try {
    await ctx.run();
  } finally {
    ctx.setPendingStepKey(null);
    ctx.setRunningStepKeys?.([]);
  }
}

interface InitStepRunResultLike {
  stepKey: TeamInitStepKey;
  ok: boolean;
  reason?: string;
}

/**
 * 汇总批量执行结果中的失败步骤（标题 + 原因）。
 * 全部成功 / 无 results 时返回 null。
 */
function summarizeInitStepFailures(
  results: InitStepRunResultLike[] | undefined,
  teamInit: TeamInitState | null,
): string | null {
  const failed = (results ?? []).filter((result) => !result.ok);
  if (failed.length === 0) return null;
  const titleByKey = new Map((teamInit?.steps ?? []).map((step) => [step.key, step.title]));
  const parts = failed.map((result) => {
    const title = titleByKey.get(result.stepKey) ?? result.stepKey;
    const reason = result.reason?.trim();
    return reason ? `${title}（${reason}）` : title;
  });
  return `以下初始化步骤执行失败：${parts.join('；')}`;
}

export function useTeamInitChecklist(input: UseTeamInitChecklistInput): TeamInitChecklistState {
  const accessToken = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const client = useMemo(() => createTeamClient(gatewayUrl), [gatewayUrl]);

  const metadataTeamInit = extractTeamInit(input.sessionMetadata);
  const [teamInit, setTeamInit] = useState<TeamInitState | null>(metadataTeamInit);
  const [pendingStepKey, setPendingStepKey] = useState<TeamInitStepKey | 'all' | null>(null);
  const [runningStepKeys, setRunningStepKeys] = useState<TeamInitStepKey[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** 已为哪条会话触发过「只读步骤自动执行」，避免同一次挂载内重复触发。 */
  const autoRanSessionRef = useRef<string | null>(null);
  const metadataSignature = JSON.stringify(metadataTeamInit);
  /**
   * 最近一次从 metadata 同步过的签名。操作返回的 teamInit 直接驱动本地状态，
   * 而 pendingStepKey 归零时 metadata 通常还是操作前的旧值——只按签名变化同步，
   * 避免「pending 从步骤 key 回到 null」这一拍把刚拿到的结果覆盖回旧状态。
   */
  const syncedMetadataSignatureRef = useRef<string | null>(null);

  // metadata（来自 reload）更新时同步本地状态——但不要覆盖正在进行的乐观更新。
  useEffect(() => {
    if (pendingStepKey !== null) return;
    if (syncedMetadataSignatureRef.current === metadataSignature) return;
    syncedMetadataSignatureRef.current = metadataSignature;
    setTeamInit(metadataTeamInit);
    // metadataTeamInit 是每次渲染新建的对象，用 JSON 签名做依赖，避免无限循环。
    // 依赖省略是刻意取舍。不要在此处加回 lint 抑制指令——编译器按文本匹配
    // 识别它，会把整个 hook 判为「已手动抑制」而放弃优化。
  }, [metadataSignature, pendingStepKey]);

  const applyResult = useCallback((result: TeamInitActionResult) => {
    if (result.ok) {
      if (result.teamInit) setTeamInit(result.teamInit);
      setError(null);
    } else {
      if (result.teamInit) setTeamInit(result.teamInit);
      setError(result.errorMessage ?? '初始化操作失败。');
    }
  }, []);

  const confirmStep = useCallback(
    async (stepKey: TeamInitStepKey) => {
      if (!accessToken || pendingStepKey !== null) return;
      // try/finally 下沉到模块级 `runWithPendingStepKey`（见其注释）。
      await runWithPendingStepKey({
        pendingKey: stepKey,
        setPendingStepKey,
        run: async () => {
          const result = await client.confirmSessionInitStep(accessToken, input.sessionId, stepKey);
          applyResult(result);
        },
      });
    },
    [accessToken, applyResult, client, input.sessionId, pendingStepKey],
  );

  const skipStep = useCallback(
    async (stepKey: TeamInitStepKey) => {
      if (!accessToken || pendingStepKey !== null) return;
      // try/finally 下沉到模块级 `runWithPendingStepKey`（见其注释）。
      await runWithPendingStepKey({
        pendingKey: stepKey,
        setPendingStepKey,
        run: async () => {
          const result = await client.skipSessionInitStep(accessToken, input.sessionId, stepKey);
          applyResult(result);
        },
      });
    },
    [accessToken, applyResult, client, input.sessionId, pendingStepKey],
  );

  const skipAll = useCallback(async () => {
    if (!accessToken || pendingStepKey !== null) return;
    // try/finally 下沉到模块级 `runWithPendingStepKey`（见其注释）。
    await runWithPendingStepKey({
      pendingKey: 'all',
      setPendingStepKey,
      run: async () => {
        const result = await client.skipSessionInit(accessToken, input.sessionId);
        applyResult(result);
      },
    });
  }, [accessToken, applyResult, client, input.sessionId, pendingStepKey]);

  // 统一批量执行入口（手动「一键执行全部」与只读步骤自动执行共用）。
  const runInitSteps = useCallback(
    async (stepKeys: TeamInitStepKey[]) => {
      if (!accessToken || pendingStepKey !== null || !teamInit || stepKeys.length === 0) return;
      // try/finally 下沉到模块级 `runWithPendingStepKey`（见其注释）。
      await runWithPendingStepKey({
        pendingKey: 'all',
        setPendingStepKey,
        setRunningStepKeys,
        runningKeys: stepKeys,
        run: async () => {
          const result = await client.runSessionInit(accessToken, input.sessionId, stepKeys);
          if (result.teamInit) setTeamInit(result.teamInit);
          const failureSummary = summarizeInitStepFailures(
            result.results,
            result.teamInit ?? teamInit,
          );
          if (failureSummary) {
            setError(failureSummary);
            return;
          }
          if (!result.ok) {
            setError(result.errorMessage ?? '初始化操作失败。');
            return;
          }
          setError(null);
        },
      });
    },
    [accessToken, client, input.sessionId, pendingStepKey, teamInit],
  );

  // 一次调用批量端点执行所有 proposed 步骤（不再逐步骤串行 HTTP）。
  const confirmAllPending = useCallback(async () => {
    if (!teamInit) return;
    const pendingKeys = teamInit.steps
      .filter((step) => step.status === 'proposed')
      .map((step) => step.key);
    await runInitSteps(pendingKeys);
  }, [runInitSteps, teamInit]);

  // 只读分析步骤自动后台执行（无需用户确认）；写操作步骤（如工具绑定）仍需确认。
  useEffect(() => {
    if (!accessToken || pendingStepKey !== null || !teamInit || isTeamInitFinished(teamInit)) {
      return;
    }
    if (autoRanSessionRef.current === input.sessionId) return;
    const readOnlyKeys = teamInit.steps
      .filter((step) => READ_ONLY_INIT_STEP_KEYS.has(step.key) && step.status === 'proposed')
      .map((step) => step.key);
    if (readOnlyKeys.length === 0) return;
    autoRanSessionRef.current = input.sessionId;
    void runInitSteps(readOnlyKeys);
  }, [accessToken, input.sessionId, pendingStepKey, runInitSteps, teamInit]);

  return {
    teamInit,
    pendingStepKey,
    runningStepKeys,
    error,
    finished: isTeamInitFinished(teamInit),
    confirmStep,
    skipStep,
    skipAll,
    confirmAllPending,
  };
}
