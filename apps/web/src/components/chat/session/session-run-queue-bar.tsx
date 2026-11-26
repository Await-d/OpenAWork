/**
 * 排队提示条 —— 「本会话正在等执行槽位」的明示。
 *
 * 背景：网关的 agent 回合并发闸门（`session-run-concurrency`）默认只允许 4 个回合同时
 * 在跑，其余排队。排队期间该会话的 `activeStream` 是 `null`（runtime 心跳要等取到槽位
 * 才开始），于是界面既不是「运行中」也没有任何加载信号——用户点了发送却看不到任何反应，
 * 只会以为卡死了。
 *
 * 数据来源是 `/status` 的 `runQueue.selfQueued`：由网关**精确登记**（`queuedSessionIds`），
 * 不是「全局有人在排队」的近似推断，因此不会把别人的排队显示成自己的。
 *
 * 落点与 `ChatSnapshotSyncBar` 相同（composer 上方状态栈，见 `ChatConversationView`），
 * 形态同样交给 `StatusStackBar`：860 居中圆角卡片，宽度跟着正文而不是拉成横贯整列的
 * 色带。占布局的代价落在消息区（滚动区 `flex: 1`、composer 贴底），composer 位置不动。
 *
 * 两个刻意设计：
 *  - **延迟显形**（`SHOW_DELAY_MS`）：槽位可能在几百毫秒内就让出来，立即显示只会闪一帧，
 *    反而更吵；
 *  - **色彩用对比色而非主强调色**：排队不是错误、也不是当前操作焦点，琥珀（warning 语义）
 *    比主强调色更准确地表达「在等」。
 */
import type { SessionRunQueueState } from '@openAwork/web-client';
import { StatusStackBar } from '../../conversation-runtime/views/status-stack-bar.js';

/** 排队持续超过该时长才显形：挡住「立刻就让出槽位」的一帧闪烁。 */
const SHOW_DELAY_MS = 350;

export interface SessionRunQueueBarProps {
  /** `/status` 下发的排队状态；旧网关不返回时为 `null` / `undefined`。 */
  runQueue?: SessionRunQueueState | null;
}

/**
 * 文案只表达「在等」与「全局水位」，**不声称「你是第 N 位」**：闸门按优先级分两条队列，
 * 精确位次对用户没有决策价值，猜错反而误导。
 */
function buildLabel(runQueue: SessionRunQueueState): string {
  const queuedTotal = runQueue.queuedInteractive + runQueue.queuedBackground;
  const ahead = Math.max(0, queuedTotal - 1);
  const head = '排队中 · 等待执行槽位';
  const tail = `运行中 ${runQueue.active}/${runQueue.limit}`;
  return ahead > 0 ? `${head}（前面还有 ${ahead} 个；${tail}）` : `${head}（${tail}）`;
}

export function SessionRunQueueBar({ runQueue }: SessionRunQueueBarProps) {
  const selfQueued = runQueue?.selfQueued === true;

  return (
    <StatusStackBar
      testId="session-run-queue-bar"
      active={selfQueued}
      label={selfQueued && runQueue ? buildLabel(runQueue) : ''}
      tone="warning"
      delayMs={SHOW_DELAY_MS}
      animatedDot
    />
  );
}
