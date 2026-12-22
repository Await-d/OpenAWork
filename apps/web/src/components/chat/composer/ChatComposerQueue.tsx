import { useState } from 'react';
import type { ComposerQueueDeliveryMode } from '@openAwork/web-client';
import { ComposerHintChip } from './chat-composer-primitives.js';

export interface QueuedComposerMessage {
  deliveryMode?: ComposerQueueDeliveryMode;
  readonly id: string;
  readonly label: string;
  readonly requiresAttachmentRebind?: boolean;
  readonly title?: string;
  readonly exceedsMessageLimit?: boolean;
}

export interface ChatComposerQueueProps {
  readonly queuedMessages: readonly QueuedComposerMessage[];
  /**
   * 上移 / 下移一位。
   *
   * 缺省时不渲染该操作（team 端等未接入此能力的宿主仍按纯排队语义展示）。
   * 顺序的**真相源在网关**：这里只发起调整，落库与跨端广播都由网关完成，
   * 因此另一个端与网关自己的自动续跑拿到的是同一份顺序。
   */
  readonly onMoveQueuedMessage?: (id: string, direction: 'down' | 'up') => void;
  readonly onRemoveQueuedMessage: (id: string) => void;
  readonly onRestoreQueuedMessage?: (id: string) => void;
  /**
   * 「立刻发送」：把这条消息交给网关，在当前回合的下一个工具调用边界插进对话。
   *
   * 缺省时不渲染该操作（team 端等未接入此能力的宿主仍按纯排队语义展示）。
   */
  readonly onSteerQueuedMessage?: (id: string) => void;
  /**
   * 「立刻发送」此刻不可用的原因（例如会话正等待审批 / 回答）。
   *
   * 有值时按钮变为 `aria-disabled` 并显示该提示，**而不是**点击后毫无反应——后者
   * 会让用户以为按钮坏了。用 `aria-disabled` 而非 `disabled`：真 `disabled` 的元素
   * 在部分浏览器不触发 hover，提示文案就看不到了。
   */
  readonly steerDisabledHint?: string;
}

/**
 * 输入框上方的待发队列面板。
 *
 * 展开态是默认：用户刚按下 Enter 排了一条消息，最想知道的就是「它还在不在、什么时候
 * 发」。折叠头始终显示条数，收起后仍能一眼看到队列规模。
 *
 * 每一行的四个操作对应**完全不同**的意图，缺一不可：
 * - 「上移 / 下移」：只改先后次序（谁先发），不动条目本身；
 * - 「立刻发送」：插到当前回合中间（网关在下个工具边界落库）；
 * - 「编辑」：恢复到输入框，改完再发（条目同时出队，避免出现两份）；
 * - 「移除」：不要了。
 *
 * 上移 / 下移刻意做成按钮而不是拖拽：队列面板同时出现在桌面端与触屏 Web 上，
 * 原生 HTML5 拖放在触屏不可用，而引入拖拽库只为几行文本不值当。按钮还有额外好处
 * ——键盘可达、边界状态（队首 / 队尾）能显式表达。
 */
export function ChatComposerQueue({
  queuedMessages,
  onMoveQueuedMessage,
  onRemoveQueuedMessage,
  onRestoreQueuedMessage,
  onSteerQueuedMessage,
  steerDisabledHint,
}: ChatComposerQueueProps) {
  const [expanded, setExpanded] = useState(true);

  if (queuedMessages.length === 0) return null;

  const steeringCount = queuedMessages.filter((item) => item.deliveryMode === 'steering').length;

  return (
    <section className="composer-queue" data-expanded={expanded ? 'true' : 'false'}>
      <button
        type="button"
        className="composer-queue-header"
        onClick={() => setExpanded((previous) => !previous)}
        aria-expanded={expanded}
        title={expanded ? '收起待发队列' : '展开待发队列'}
      >
        <svg
          className="composer-queue-chevron"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          aria-hidden="true"
        >
          <path
            d="M4 6l4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className="composer-queue-label">队列 ({queuedMessages.length})</span>
        {steeringCount > 0 && (
          <ComposerHintChip label={`${steeringCount} 条下一步发送`} tone="accent" />
        )}
      </button>

      {queuedMessages[0]?.exceedsMessageLimit && (
        <p role="alert" className="composer-queue-limit-warning">
          队首消息超过最大可发送字符数，队列已暂停。请恢复编辑或移除该消息。
        </p>
      )}

      {expanded && (
        <ul className="composer-queue-list">
          {queuedMessages.map((item, index) => {
            const steering = item.deliveryMode === 'steering';
            const atFirst = index === 0;
            const atLast = index === queuedMessages.length - 1;
            return (
              <li
                key={item.id}
                className={`composer-queue-item${item.requiresAttachmentRebind ? ' warning' : ''}${
                  steering ? ' steering' : ''
                }`}
              >
                <span className="composer-queue-item-text" title={item.title ?? item.label}>
                  {item.label}
                </span>
                {steering && (
                  <span
                    className="composer-queue-badge"
                    title="网关会在当前回合的下一个工具调用边界发送这条消息"
                  >
                    下一步发送
                  </span>
                )}
                {item.requiresAttachmentRebind && (
                  <span
                    className="composer-queue-badge warn"
                    title="原有附件已失效，恢复后需重新选择文件"
                  >
                    需重选附件
                  </span>
                )}
                <span className="composer-queue-item-actions">
                  {onMoveQueuedMessage && queuedMessages.length > 1 && (
                    <>
                      <button
                        type="button"
                        className={`composer-queue-icon-button${atFirst ? ' unavailable' : ''}`}
                        onClick={() => {
                          // 队首不可再上移：与「立刻发送」同一处理——保留可见与 hover 提示，
                          // 只吞掉点击（真 disabled 在部分浏览器不触发 hover，提示就看不到了）。
                          if (atFirst) return;
                          onMoveQueuedMessage(item.id, 'up');
                        }}
                        title={atFirst ? '已经在队首' : '上移一位，更早发出'}
                        aria-label="上移一位"
                        aria-disabled={atFirst ? true : undefined}
                      >
                        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                          <path
                            d="M4 10l4-4 4 4"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className={`composer-queue-icon-button${atLast ? ' unavailable' : ''}`}
                        onClick={() => {
                          if (atLast) return;
                          onMoveQueuedMessage(item.id, 'down');
                        }}
                        title={atLast ? '已经在队尾' : '下移一位，更晚发出'}
                        aria-label="下移一位"
                        aria-disabled={atLast ? true : undefined}
                      >
                        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                          <path
                            d="M4 6l4 4 4-4"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                    </>
                  )}
                  {onSteerQueuedMessage && !steering && (
                    <button
                      type="button"
                      className={`composer-queue-icon-button${
                        steerDisabledHint ? ' unavailable' : ''
                      }`}
                      onClick={() => {
                        // 不可用时吞掉点击：真 disabled 会让 title 不可达，这里自行判定。
                        if (steerDisabledHint) return;
                        onSteerQueuedMessage(item.id);
                      }}
                      title={steerDisabledHint ?? '立刻发送：在当前回合的下一个步骤结束后发出'}
                      aria-label="立刻发送"
                      aria-disabled={steerDisabledHint ? true : undefined}
                    >
                      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                        <path
                          d="M8 12.5V3.5M8 3.5L4 7.5M8 3.5l4 4"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  )}
                  {onRestoreQueuedMessage && (
                    <button
                      type="button"
                      className="composer-queue-icon-button"
                      onClick={() => onRestoreQueuedMessage(item.id)}
                      title={
                        item.requiresAttachmentRebind
                          ? '恢复到输入框，并重新选择附件后发送'
                          : '恢复到输入框继续编辑'
                      }
                      aria-label="恢复到输入框"
                    >
                      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                        <path
                          d="M10.8 2.9l2.3 2.3-7.2 7.2-3 .7.7-3z"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  )}
                  <button
                    type="button"
                    className="composer-queue-icon-button danger"
                    onClick={() => onRemoveQueuedMessage(item.id)}
                    title="移出队列"
                    aria-label="移出队列"
                  >
                    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                      <path
                        d="M3.5 5h9M6.5 5V3.5h3V5M5 5l.7 8h4.6L11 5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
