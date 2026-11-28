/**
 * 会话内联「记忆提议确认卡」的数据层。
 *
 * 背景：记忆写入是**提议优先**的——自动抽取与 `memory_manage` 工具都不会直接落记忆，
 * 而是写一行 `memory_proposals`（`status='pending'`），唯一写入门是
 * `POST /memories/proposals/:id/decision`。确认入口原先只在 `设置 → 记忆`，chat 里
 * 只剩一句「已提交待确认」，用户得自己找过去；本 hook 支撑转录尾部那张就地确认卡。
 *
 * 取数口径：`GET /memories/proposals?status=pending&sessionId=<当前会话>`，
 * `source_session_id` 由网关侧（自动抽取 / `memory_manage`）写入，因此这里天然只拿到
 * 「本次对话产生的提议」。
 *
 * 三条不变量：
 * 1. **不做轮询**。自动抽取发生在网关回合收尾，其余时刻这份列表不会变；由调用方在
 *    「会话回到空闲 / attach 快照落定」这两个时刻调用 `refresh()` 即可（见
 *    `ChatPage.tsx` 的刷新窗口 effect）。hook 自身**不**在挂载时自动加载，否则会与
 *    调用方的首次刷新撞成两次相同请求。
 * 2. **世代号守卫**：`sessionId` / `gatewayUrl` / `active` 或「是否已登录」变化时推进
 *    `generationRef`，在途响应回来发现世代不符就直接丢弃——否则切会话后上一会话的
 *    提议会显示在新会话里，而且用户点「记住」时打的是别人的提议。
 * 3. **绝不向渲染树抛错**：`try/catch` 全部收进模块级 `runGuarded`（React Compiler
 *    对 hook 内 try/finally 支持有限，与 `pages/settings/memory/use-memory-proposals.ts`
 *    同一处理），失败只落到 `error` 状态。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createMemoriesClient } from '@openAwork/web-client';
import type { MemoryProposal } from '@openAwork/web-client';
import { logger } from '../../../utils/log/logger.js';

/** 列表加载状态。 */
export type PendingMemoryProposalsStatus = 'idle' | 'loading' | 'loaded' | 'error';

/** 用户对一条提议的两种裁决。 */
export type MemoryProposalDecision = 'approve' | 'reject';

/** 单会话一次最多拉取多少条待确认提议。 */
export const PENDING_MEMORY_PROPOSAL_LIMIT = 20;

const LOAD_ERROR_MESSAGE = '加载待确认记忆失败';
const DECIDE_ERROR_MESSAGE = '确认失败，请重试';
const INACTIVE_ERROR_MESSAGE = '当前会话已关闭，无法确认。';
const GATEWAY_REJECTED_MESSAGE = '网关未接受这次决策，请重试';

export interface UsePendingMemoryProposalsResult {
  proposals: MemoryProposal[];
  status: PendingMemoryProposalsStatus;
  /** 加载或决策失败的文案；成功后清空。 */
  error: string | null;
  /** 决策失败的提议 id；与 `error` 配套，供卡片就地显示。 */
  errorProposalId: string | null;
  /** 正在提交决策的提议 id（提交期间该卡片的按钮禁用）。 */
  decidingProposalId: string | null;
  refresh: () => Promise<void>;
  decide: (proposalId: string, decision: MemoryProposalDecision) => Promise<void>;
  /** 本地隐藏一条卡片（不拒绝）。同一会话内不再出现，换会话后重新可见。 */
  dismiss: (proposalId: string) => void;
}

interface UsePendingMemoryProposalsInput {
  gatewayUrl: string;
  token: string | null;
  sessionId: string | null;
  /** 该确认卡当前是否应当取数（页面激活 + 会话已就绪）。 */
  active: boolean;
}

function toErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

/** 把 `try/catch` 下沉到模块级：hook 内部只看到一次普通函数调用。 */
async function runGuarded(ctx: {
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<boolean> {
  try {
    await ctx.run();
    return true;
  } catch (error) {
    ctx.onError(error);
    return false;
  }
}

/**
 * 把刚被乐观移除的条目按原顺序放回。
 *
 * 顺序以移除前的列表（闭包里的 `proposals`）为准，避免失败回滚后卡片跳到列表末尾——
 * 用户刚点的那一条突然「跑掉」比原地显示错误更容易被当成操作成功。
 */
function restoreProposal(
  current: MemoryProposal[],
  proposal: MemoryProposal,
  order: ReadonlyMap<string, number>,
): MemoryProposal[] {
  if (current.some((item) => item.id === proposal.id)) {
    return current;
  }
  return [...current, proposal].toSorted(
    (left, right) =>
      (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(right.id) ?? Number.MAX_SAFE_INTEGER),
  );
}

export function usePendingMemoryProposals({
  gatewayUrl,
  token,
  sessionId,
  active,
}: UsePendingMemoryProposalsInput): UsePendingMemoryProposalsResult {
  const [proposals, setProposals] = useState<MemoryProposal[]>([]);
  const [status, setStatus] = useState<PendingMemoryProposalsStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [errorProposalId, setErrorProposalId] = useState<string | null>(null);
  const [decidingProposalId, setDecidingProposalId] = useState<string | null>(null);

  // 令牌会随续期轮换，但它**不是**「换了一个上下文」的信号：把 token 本身放进重置
  // 依赖里会让卡片在每次续期时被清空一次。这里只按「是否已登录」参与重置，实际令牌
  // 走 ref 读取（赋值在 effect / 事件里，渲染期不读）。
  const tokenRef = useRef<string | null>(token);
  const activeRef = useRef(false);
  const generationRef = useRef(0);
  const dismissedRef = useRef<Set<string>>(new Set<string>());
  const hasToken = token !== null;

  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  useEffect(() => {
    activeRef.current = active && hasToken && sessionId !== null;
    generationRef.current += 1;
    dismissedRef.current = new Set<string>();
    setProposals([]);
    setStatus('idle');
    setError(null);
    setErrorProposalId(null);
    setDecidingProposalId(null);
    return () => {
      activeRef.current = false;
      generationRef.current += 1;
    };
  }, [active, gatewayUrl, hasToken, sessionId]);

  const refresh = useCallback(async (): Promise<void> => {
    const currentToken = tokenRef.current;
    if (!currentToken || sessionId === null || !activeRef.current) {
      return;
    }
    const generation = generationRef.current;
    const isCurrent = () => activeRef.current && generationRef.current === generation;
    setStatus('loading');
    setError(null);
    setErrorProposalId(null);
    await runGuarded({
      onError: (cause) => {
        if (!isCurrent()) return;
        setError(toErrorMessage(cause, LOAD_ERROR_MESSAGE));
        setStatus('error');
        logger.error('failed to load pending memory proposals', cause);
      },
      run: async () => {
        const next = await createMemoriesClient(gatewayUrl).listProposals(currentToken, {
          status: 'pending',
          sessionId,
          limit: PENDING_MEMORY_PROPOSAL_LIMIT,
        });
        if (!isCurrent()) return;
        // 本地隐藏（dismiss）的条目在后续刷新里也不能复活。
        const hidden = dismissedRef.current;
        setProposals(next.filter((proposal) => !hidden.has(proposal.id)));
        setStatus('loaded');
      },
    });
  }, [gatewayUrl, sessionId]);

  const decide = useCallback(
    async (proposalId: string, decision: MemoryProposalDecision): Promise<void> => {
      const currentToken = tokenRef.current;
      if (!currentToken || sessionId === null || !activeRef.current) {
        setError(INACTIVE_ERROR_MESSAGE);
        setErrorProposalId(proposalId);
        return;
      }
      const target = proposals.find((proposal) => proposal.id === proposalId);
      // 已经不在列表里（重复点击 / 另一端已处理）：什么都不用做，也不报错。
      if (!target) {
        return;
      }
      const generation = generationRef.current;
      const isCurrent = () => activeRef.current && generationRef.current === generation;
      const order = new Map(proposals.map((proposal, index) => [proposal.id, index]));
      let failure: string | null = null;

      setDecidingProposalId(proposalId);
      setError(null);
      setErrorProposalId(null);
      // 乐观移除：确认/拒绝都是一次点击就要「卡片消失」的操作，等往返会让用户重复点。
      setProposals((current) => current.filter((proposal) => proposal.id !== proposalId));

      const ok = await runGuarded({
        onError: (cause) => {
          failure = toErrorMessage(cause, DECIDE_ERROR_MESSAGE);
          logger.error('failed to decide memory proposal', cause);
        },
        run: async () => {
          const result = await createMemoriesClient(gatewayUrl).decideProposal(
            currentToken,
            proposalId,
            { decision },
          );
          if (result.ok === false) {
            failure = GATEWAY_REJECTED_MESSAGE;
          }
        },
      });

      // 会话已切换 / 卡片已卸载：本地状态已在重置 effect 里清空，这里不再回写。
      if (!isCurrent()) {
        return;
      }
      setDecidingProposalId((current) => (current === proposalId ? null : current));
      if (ok && failure === null) {
        return;
      }
      const message = failure ?? DECIDE_ERROR_MESSAGE;
      setProposals((current) => restoreProposal(current, target, order));
      setError(message);
      setErrorProposalId(proposalId);
    },
    [gatewayUrl, proposals, sessionId],
  );

  const dismiss = useCallback((proposalId: string): void => {
    dismissedRef.current.add(proposalId);
    setProposals((current) => current.filter((proposal) => proposal.id !== proposalId));
    // 该条的错误文案随卡片一起消失：`error` 只在 `errorProposalId` 命中的卡片上渲染，
    // 清掉配对 id 就够了，不必抹掉整条 `error`（它可能属于另一条重试中的提议）。
    setErrorProposalId((current) => (current === proposalId ? null : current));
  }, []);

  return {
    proposals,
    status,
    error,
    errorProposalId,
    decidingProposalId,
    refresh,
    decide,
    dismiss,
  };
}
