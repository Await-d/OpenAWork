/**
 * composer 上方状态栈的统一视觉语言（色板 + 卡片框架）。
 *
 * 状态栈（`chat-page/conversation/ChatConversationView`）里同时挂着四种提示：
 * 快照同步、排队、流错误、运行状态。此前它们分成两套形态——运行状态条与流错误条是
 * 「860 居中、圆角、带描边的卡片」，快照同步与排队却是「满宽贴边条」。宽屏下两条同时
 * 出现时一眼能看出断裂：一条横贯整个列宽、一条居中收窄到 860，宽屏下尤其明显。
 *
 * 因此把「卡片几何」与「两种语义色」收进本模块，四个成员从同一处取值：改一处即全体
 * 生效，不会再出现某一条悄悄退回旧形态。**新增状态栈成员时不要另写一套样式**，用
 * `STATUS_STACK_CARD_STYLE` + `STATUS_STACK_TONES`（延迟显形与高度过渡直接复用
 * `StatusStackBar`）。
 *
 * 色值刻意与既有实现逐字节一致（`session-run-state-bar.tsx` 此前的
 * `ACCENT_TONE` / `WARNING_TONE`），搬到本文件属于纯提取、零视觉变化。
 */
import type { CSSProperties } from 'react';

/** 状态栈提示的语义色：主强调（进行中）/ 对比色（在等、待处理）。 */
export type StatusStackTone = 'accent' | 'warning';

export interface StatusStackToneStyle {
  /** 状态点填充色。 */
  dotColor: string;
  /** 状态点外圈光晕；`none` 表示不发光。 */
  dotShadow: string;
  /** 卡片底色。 */
  background: string;
  /** 卡片描边。 */
  border: string;
}

export const STATUS_STACK_TONES: Record<StatusStackTone, StatusStackToneStyle> = {
  accent: {
    dotColor: 'var(--accent)',
    dotShadow: '0 0 0 3px color-mix(in oklch, var(--accent) 14%, transparent)',
    background: 'color-mix(in oklch, var(--bg-overlay) 86%, var(--accent) 14%)',
    border: '1px solid color-mix(in oklch, var(--accent) 30%, var(--border-default))',
  },
  warning: {
    dotColor: 'var(--warning)',
    dotShadow: '0 0 0 3px color-mix(in srgb, var(--warning) 14%, transparent)',
    background: 'color-mix(in srgb, var(--warning) 8%, var(--bg-overlay))',
    border: '1px solid color-mix(in srgb, var(--warning) 26%, var(--border-default))',
  },
};

/**
 * 卡片几何：860 上限宽度 + 居中 + 圆角 `--radius-md`。
 *
 * 860 是消息区正文的阅读宽度上限（`SessionRunStateBar` / `ChatStreamErrorBar` 同值），
 * 状态条跟正文同宽才不会在宽屏下拉成横贯整列的色带。`minWidth: 0` 让内部文案可以收缩
 * 到省略号，而不是把卡片撑破。
 */
export const STATUS_STACK_CARD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  maxWidth: 860,
  margin: '0 auto',
  padding: '4px 8px',
  borderRadius: 'var(--radius-md)',
  minWidth: 0,
};
