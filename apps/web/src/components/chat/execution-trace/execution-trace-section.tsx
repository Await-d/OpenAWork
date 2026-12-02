/**
 * 执行过程段的折叠容器 —— 把「思考 + 工具 + 事件」收成一行摘要。
 *
 * 纯展示壳：折叠判定在 `useExecutionTraceCollapse`，摘要文案在
 * `summarizeExecutionSegment`，过程项怎么渲染由宿主通过 `renderItem` 注入
 * （工具卡需要一整套渲染上下文：子会话跳转、内联审批、会话 id、任务运行时……，
 * 把它们逐个搬进本组件只会让两个模块互相耦合）。
 *
 * 渲染分支只有三条：
 * 1. `!visible`（「简洁」档且无必须可见项）→ 不渲染；
 * 2. 无折叠头（单项段 / 完全不折叠档）→ 平铺；
 * 3. 有折叠头 → 头 + （展开时）平铺内容。
 *
 * 折叠头的 `aria-disabled` 只在存在必须可见项时置真，并用 `title` 说明原因 ——
 * 「点了没反应」会被当成按钮坏了（与 composer 待发队列 ↑ 的处理同口径）。
 */

import type { ReactNode } from 'react';
import { Fragment } from 'react';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import {
  hasForcedVisibleProcessItem,
  isForcedVisibleProcessItem,
  resolveExecutionProcessItemKey,
  type ExecutionProcessItem,
} from './group-execution-segments.js';
import { summarizeExecutionSegment } from './summarize-execution-segment.js';
import { useExecutionTraceCollapse } from './use-execution-trace-collapse.js';
import './execution-trace.css';

/** 折叠头被禁用时的原因文案（悬停可见）。 */
const HEADER_DISABLED_HINT = '执行中或存在待处理项，结算后可折叠';

export interface ExecutionTraceSectionProps {
  items: readonly ExecutionProcessItem[];
  /** 该段是否值得折叠（由 `groupExecutionSegments` 给出）。 */
  collapsible: boolean;
  /**
   * 该段所属回合是否仍在进行。
   *
   * **不能用 `message.status` 代替**：网关按轮持久化助手消息，中间轮在下一轮开始时
   * 就已经是 `completed`，按消息状态折叠会让前几轮在用户眼前逐个收缩。
   * 宿主应按请求 id 判定（`clientRequestId` 的 base 前缀）。
   */
  turnActive: boolean;
  /** 渲染单个过程项，宿主注入（含工具卡所需的全部上下文）。 */
  renderItem: (item: ExecutionProcessItem, index: number) => ReactNode;
}

export function ExecutionTraceSection({
  items,
  collapsible,
  turnActive,
  renderItem,
}: ExecutionTraceSectionProps) {
  const mode = useDisplayPreferencesStore((s) => s.executionTraceMode);
  const hasForcedVisible = hasForcedVisibleProcessItem(items);
  const { visible, showHeader, interactive, expanded, toggle } = useExecutionTraceCollapse({
    mode,
    collapsible,
    turnActive,
    hasForcedVisible,
  });

  if (!visible) return null;

  const summary = summarizeExecutionSegment(items);
  // 「简洁」档只在存在必须可见项时才渲染到这里，此时只保留那些项：
  // 整段 `return null` 会把等待审批的工具卡一起吞掉，用户点不到「批准」。
  const renderedItems =
    mode === 'minimal' ? items.filter((item) => isForcedVisibleProcessItem(item)) : items;

  return (
    <div
      className="execution-trace"
      data-expanded={expanded ? 'true' : 'false'}
      // 只在「简洁」档被消费（去掉过程段的左缩进，见 execution-trace.css）：
      // 该档没有折叠头，剩下的强制可见项就是正文的一部分，必须与正文左缘齐平。
      data-mode={mode}
    >
      {showHeader && (
        <button
          type="button"
          className="execution-trace-header"
          aria-expanded={expanded}
          aria-disabled={interactive ? undefined : true}
          // 可交互时悬停看完整摘要（CSS 会按容器宽度省略）；禁用时说明为什么点不动。
          title={interactive ? summary.text : HEADER_DISABLED_HINT}
          onClick={interactive ? toggle : undefined}
        >
          <svg className="execution-trace-chevron" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M6 3.5 10.5 8 6 12.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span className="execution-trace-summary">{summary.text}</span>
          {summary.errorCount > 0 && (
            <span className="execution-trace-errors">{summary.errorCount} 失败</span>
          )}
          {summary.active && <span className="execution-trace-status">进行中</span>}
        </button>
      )}
      {(!showHeader || expanded) && (
        <div className="execution-trace-body">
          {renderedItems.map((item, index) => (
            <Fragment key={resolveExecutionProcessItemKey(item)}>
              {renderItem(item, index)}
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
