/**
 * 快照同步提示条 —— 「缓存视图已渲染、最新数据尚未返回」这段窗口的明示。
 *
 * 背景：会话切换命中视图缓存时，`run-chat-session-switch-effect` 会立刻用缓存消息
 * 渲染并跳过骨架屏（秒开），随后才异步拉 `/recovery`。这段窗口里界面没有任何加载
 * 信号，用户会以为自己看到的就是最新内容；接口慢时更糟。本组件把该窗口显式表达为
 * 「正在获取最新内容…」，数据到达后立即撤下。
 *
 * 落点是 **composer 上方状态栈**，与 `ChatStreamErrorBar` / `SessionRunStateBar`
 * 同级（见 `ChatConversationView`），而不是消息区顶部的覆盖层：状态类提示统一在
 * 输入框上方呈现，用户不必在两处分别找状态。
 *
 * 形态交给 `StatusStackBar`（860 居中圆角卡片 + 高度过渡 + 延迟显形）。这里是刻意的
 * 薄封装：本条提示自身只剩「文案 + 语义色 + 延迟阈值」三个决策，样式与过渡不再各写
 * 一份——此前它与运行状态条是两套形态（满宽贴边条 vs 居中卡片），宽屏下同屏出现时
 * 一眼能看出断裂。
 */
import { StatusStackBar } from '../../conversation-runtime/views/status-stack-bar.js';

/** 快照未就绪超过该时长才显形：挡住「请求很快、提示只闪一帧」的噪声。 */
const SHOW_DELAY_MS = 200;

export interface ChatSnapshotSyncBarProps {
  /**
   * 缓存已渲染、最新快照尚未到达时为 true。
   *
   * 由会话切换 effect 在缓存分支置 true，`/recovery` 应用（或失败）后置 false。
   */
  pending: boolean;
}

export function ChatSnapshotSyncBar({ pending }: ChatSnapshotSyncBarProps) {
  return (
    <StatusStackBar
      testId="chat-snapshot-sync-bar"
      active={pending}
      label="正在获取最新内容…"
      tone="accent"
      delayMs={SHOW_DELAY_MS}
      animatedDot
    />
  );
}
