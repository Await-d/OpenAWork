import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './message-model.js';
import { reconcileSnapshotChatMessages } from './snapshot-reconciliation.js';

/**
 * 现场缺陷：提交用户交互后，**整段历史被追加渲染一遍**，刷新才正常。
 *
 * ## 机制
 *
 * `reconcileSnapshotChatMessages` 在启发式匹配前有一道**总闸**：
 *
 * ```ts
 * if (!canAdoptSnapshotRound(candidate.clientRequestId, snapshotMessage.clientRequestId)) continue;
 * ```
 *
 * `canAdoptSnapshotRound` 只允许「本地 base → 快照派生」**单向**。因此本地 assistant
 * 的轮次号一旦与快照不一致（本地 `:assistant:11`、快照 `:assistant:1`），它会恒为
 * false，所有候选都被跳过 ⇒ 消息判为「服务端新消息」⇒ 追加到转录末尾。
 *
 * 本地历史里有几条 assistant 就追加几条，看起来就是「整段历史重复了」；刷新时
 * `messages` 被快照整体重建，所以立刻恢复正常。
 *
 * ## 已修 / 未修
 *
 * - **已修**：`canAdoptSnapshotRound` 与内容判据的口径原本相反——总闸放行
 *   「本地 base ↔ 快照派生」，而内容判据在「字面不等」时直接返回 false，于是同一轮
 *   的两份副本永远认不上（正是「整段追加」的主因之一）。现在方向性放行收口在
 *   调用方（`snapshot-reconciliation.ts` 的 `isAdoptedLocalBaseRoundTwin`），
 *   折叠函数本身保持保守（见 `message-equivalence.ts` 的注释）。
 * - **未修（已知限制，见下方 `it.fails`）**：两侧都是**派生** id、只是轮次号不同
 *   （本地 `:assistant:11` vs 快照 `:assistant:1`）。对账层无法安全折叠，必须从
 *   轮次号生成侧消除。
 */

function user(id: string, clientRequestId: string, content: string): ChatMessage {
  return { id, role: 'user', content, status: 'completed', clientRequestId };
}

function assistant(id: string, clientRequestId: string, content: string): ChatMessage {
  return { id, role: 'assistant', content, status: 'completed', clientRequestId };
}

describe('reconcileSnapshotChatMessages：本地轮次号与快照不一致', () => {
  /**
   * 已知限制（用 `it.fails` 锁定）。
   *
   * 试过的判据是「同 base + 正文逐字相同 + 快照里该 base 只有一个派生轮」。它能修好
   * 这个场景，但会误伤两条既有防护用例（「不同轮次共享分片时不得由附近匹配吞掉本地
   * 轮次」「同文同时间但请求 ID 不同的两轮 assistant 不会被折叠」）：`snapshotMessages`
   * 只是回收窗口，窗口外还有同 base 的其他轮次，所以「快照里只有一条」并不等于
   * 「真实只有一轮」。移除该判据时那两条用例确实变红，因此它不可接受。
   *
   * 这一形态必须从**轮次号生成侧**消除（本地提交的轮次号要与网关一致，见
   * `round-request-id.ts` 的 `resolveAttachCommitRoundIndex`），而不是在对账层放宽
   * 折叠 —— 放宽会真的吃掉一轮。此用例留在 `it.fails`：源头修好后它会变红，提示更新。
   */
  it.fails('【已知限制】两侧都是派生 id、仅轮次号不同时仍会多追加一份', () => {
    const previous = [
      user('l-u1', 'req-A', '第一问'),
      assistant('l-a1', 'req-A:assistant:1', '本轮结论：网关已启动'),
      user('l-u2', 'req-B', '第二问'),
      // 本地 attach 提交时铸出的轮次号与网关落库的不同
      assistant('l-a2', 'req-B:assistant:11', '第二轮结论：配置已就绪'),
    ];
    const snapshot = [
      user('s-u1', 'req-A', '第一问'),
      assistant('s-a1', 'req-A:assistant:1', '本轮结论：网关已启动'),
      user('s-u2', 'req-B', '第二问'),
      assistant('s-a2', 'req-B:assistant:1', '第二轮结论：配置已就绪'),
    ];

    const result = reconcileSnapshotChatMessages(previous, snapshot);

    expect(result).toHaveLength(4);
    expect(result.filter((message) => message.content === '第二轮结论：配置已就绪')).toHaveLength(
      1,
    );
  });

  it('本地 base 与快照派生（可采纳方向）能正确合并为一条', () => {
    const previous = [user('l-u1', 'req-A', '问'), assistant('l-a1', 'req-A', '结论')];
    const snapshot = [user('s-u1', 'req-A', '问'), assistant('s-a1', 'req-A:assistant:1', '结论')];

    const result = reconcileSnapshotChatMessages(previous, snapshot);

    expect(result).toHaveLength(2);
    expect(result.filter((message) => message.content === '结论')).toHaveLength(1);
  });
});
