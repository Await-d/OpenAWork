/**
 * 固定提问条的宿主壳。
 *
 * 只做三件事：调 `usePinnedQuestionTurn` 拿「当前视口所在那一轮」与「跳回某轮」，
 * 再把结果交给纯展示的 `ChatPinnedQuestionBar`。把这两步合在这里而不是塞进页面，
 * 是为了让页面侧只剩一行挂载 —— 判据、测量、滚动全部留在 `views/` 内，
 * 消费方（chat / team）不需要了解虚拟列表与内容坐标系的推导。
 */

import type { RefObject } from 'react';

import { ChatPinnedQuestionBar } from './pinned-question-bar.js';
import { usePinnedQuestionTurn, type PinnedQuestionTurn } from './use-pinned-question-turn.js';

export type { PinnedQuestionTurn };

export interface ChatPinnedQuestionLayerProps {
  /** 消息滚动容器（`chat-scroll-region`）。 */
  scrollRegionRef: RefObject<HTMLDivElement | null>;
  /** 会话标识：切换会话时清空测量缓存。 */
  sessionKey: string | null;
  /** 全部提问，顺序必须与文档顺序一致。 */
  turns: ReadonlyArray<PinnedQuestionTurn>;
  /** 关掉时条一律收起（例如搜索浮层打开时让位）。 */
  enabled?: boolean;
  /** 台账里还有更早的轮次：首条时 ↑ 变成「载入更早」。 */
  hasOlder?: boolean;
  /** 向更早翻一页。 */
  onLoadOlder?: () => void;
  /**
   * 把提问弄进渲染窗口的宿主入口（`useEnsureMessageVisible`）。
   *
   * 跳转目标若被虚拟化卸载或分页裁掉，条上没有任何坐标可用，只能请宿主扩窗 /
   * 载入历史。不传时跳转仅对已挂载 / 已测量的目标生效。
   */
  ensureMessageVisible?: (messageId: string) => Promise<void> | void;
  /**
   * 「消息 id → 在完整消息顺序中的位置」的宿主解析。
   *
   * 一条提问锚点都没挂载时（超长回复中段 / 提问被分页裁掉），判据靠它反查
   * 「已越过顶边的已挂载行」之前最近的一轮 —— 没有它固定条会整条消失。
   */
  resolveMessageOrder?: (messageId: string) => number | null;
}

export function ChatPinnedQuestionLayer({
  scrollRegionRef,
  sessionKey,
  turns,
  enabled = true,
  hasOlder = false,
  onLoadOlder,
  ensureMessageVisible,
  resolveMessageOrder,
}: ChatPinnedQuestionLayerProps) {
  const { activeIndex, jumpToTurn } = usePinnedQuestionTurn({
    scrollRegionRef,
    turns,
    sessionKey,
    enabled,
    ...(ensureMessageVisible ? { ensureMessageVisible } : {}),
    ...(resolveMessageOrder ? { resolveMessageOrder } : {}),
  });

  return (
    <ChatPinnedQuestionBar
      turns={turns}
      activeIndex={activeIndex}
      onJumpToTurn={jumpToTurn}
      hasOlder={hasOlder}
      {...(onLoadOlder ? { onLoadOlder } : {})}
    />
  );
}
