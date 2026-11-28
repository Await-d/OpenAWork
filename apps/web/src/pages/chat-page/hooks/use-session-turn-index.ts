import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  createSessionsClient,
  type SessionTurnsPage,
  type SessionTurnSummaryRecord,
} from '@openAwork/web-client';

/**
 * 会话「轮次台账」客户端状态。
 *
 * 数据来自 `GET /sessions/:id/turns`（只含 user 消息：真实轮次号 + 摘要 + messageId），
 * 而不是客户端 `messages`：后者只覆盖已加载范围，更早的轮次列不出来，序号也只能是
 * 窗口内序号。
 *
 * 三条刷新时机：
 * - 会话切换 / token 变化 → 重拉最新页并重建；
 * - 本地 user 消息数增加（发出一条新提问）→ 重拉最新页并与已加载的更早页合并；
 * - 用户点「载入更早提问」→ 用游标向更早翻一页，前插。
 *
 * 拉取失败一律降级为空台账：它是导航辅助，不能让聊天主链路跟着报错。
 */

/** 单页条数。60 轮已覆盖绝大多数会话，剩下的靠 `loadOlder` 翻。 */
const TURN_PAGE_LIMIT = 60;

export interface SessionTurnIndexState {
  /** 旧 → 新。 */
  turns: SessionTurnSummaryRecord[];
  /** 服务端 user 消息总数（真实轮次总数）。 */
  total: number;
  /** 还有更早的轮次未加载。 */
  hasOlder: boolean;
  loading: boolean;
  /** 向更早翻一页（`hasOlder` 为真时才有意义）。 */
  loadOlder: () => void;
}

/**
 * 上游返回畸形（旧网关没有该端点、测试 mock 未实现）时按空页处理。
 *
 * 台账是**导航辅助**：它坏掉最多是条不出现，绝不能让整页在渲染期炸掉 —— 读取后
 * 立刻归一化，后续逻辑只面对形状确定的对象。
 */
function normalizeTurnPage(input: unknown): SessionTurnsPage {
  const record = input as Partial<SessionTurnsPage> | null | undefined;
  const turns = Array.isArray(record?.turns) ? record.turns : [];
  return {
    turns,
    total: typeof record?.total === 'number' ? record.total : turns.length,
    more: record?.more === true,
    ...(typeof record?.cursor === 'string' ? { cursor: record.cursor } : {}),
  };
}

/** 把两段台账按 messageId 去重合并，`older` 在前、保持各自原有顺序。 */
function mergeTurnPages(
  older: readonly SessionTurnSummaryRecord[],
  newer: readonly SessionTurnSummaryRecord[],
): SessionTurnSummaryRecord[] {
  if (older.length === 0) return [...newer];
  if (newer.length === 0) return [...older];
  const seen = new Set(older.map((turn) => turn.messageId));
  return [...older, ...newer.filter((turn) => !seen.has(turn.messageId))];
}

export function useSessionTurnIndex(input: {
  sessionId: string | null;
  gatewayUrl: string;
  token: string | null;
  /**
   * 本地已加载的 user 消息数。**只有数量变化才触发重拉**：流式期间它不变，
   * 不会把台账打成一帧一次请求。
   */
  userMessageCount: number;
}): SessionTurnIndexState {
  const { sessionId, gatewayUrl, token, userMessageCount } = input;

  // effect 依赖必须稳定：每次渲染新建 client 会让「重拉最新页」变成无限循环。
  const client = useMemo(() => createSessionsClient(gatewayUrl), [gatewayUrl]);

  const [turns, setTurns] = useState<SessionTurnSummaryRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [hasOlder, setHasOlder] = useState(false);
  const [loading, setLoading] = useState(false);

  /** 请求世代：响应回来时世代不符即丢弃（会话已切走 / 已被新请求取代）。 */
  const latestEpochRef = useRef(0);
  /** 「当前最旧一条」的游标；重拉最新页时不能丢，否则会重复拉同一段。 */
  const oldestCursorRef = useRef<string | undefined>(undefined);
  const loadingOlderRef = useRef(false);

  useEffect(() => {
    if (!sessionId || !token) {
      latestEpochRef.current += 1;
      oldestCursorRef.current = undefined;
      setTurns([]);
      setTotal(0);
      setHasOlder(false);
      setLoading(false);
      return undefined;
    }

    const epoch = latestEpochRef.current + 1;
    latestEpochRef.current = epoch;
    const controller = new AbortController();
    setLoading(true);

    void (async () => {
      try {
        const page = normalizeTurnPage(
          await client.listTurns(token, sessionId, {
            limit: TURN_PAGE_LIMIT,
            signal: controller.signal,
          }),
        );
        if (latestEpochRef.current !== epoch) return;

        const hadOlderPages = oldestCursorRef.current !== undefined;
        setTurns((previous) => mergeTurnPages(hadOlderPages ? previous : [], page.turns));
        setTotal(page.total);
        if (!hadOlderPages) {
          // 尚未翻过页：游标与「还有更早」都跟着最新页走
          oldestCursorRef.current = page.cursor;
          setHasOlder(page.more);
        }
      } catch {
        // 台账是辅助信息：失败时不打断聊天，也不清掉已有数据（可能只是瞬时网络问题）
      } finally {
        if (latestEpochRef.current === epoch) setLoading(false);
      }
    })();

    return () => controller.abort();
    // `userMessageCount` 是刻意的刷新信号：新提问落库后条上要立刻出现它。
  }, [client, sessionId, token, userMessageCount]);

  const loadOlder = useCallback(() => {
    const cursor = oldestCursorRef.current;
    if (!sessionId || !token || !cursor || loadingOlderRef.current) return;

    const epoch = latestEpochRef.current;
    loadingOlderRef.current = true;
    void (async () => {
      try {
        const page = normalizeTurnPage(
          await client.listTurns(token, sessionId, {
            before: cursor,
            limit: TURN_PAGE_LIMIT,
          }),
        );
        if (latestEpochRef.current !== epoch) return;
        setTurns((previous) => mergeTurnPages(page.turns, previous));
        oldestCursorRef.current = page.cursor;
        setHasOlder(page.more);
      } catch {
        // 翻页失败保持现状，用户可以再点一次
      } finally {
        loadingOlderRef.current = false;
      }
    })();
  }, [client, sessionId, token]);

  return { turns, total, hasOlder, loading, loadOlder };
}
