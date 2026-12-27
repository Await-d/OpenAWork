/**
 * 执行过程段的折叠容器 —— 把「思考 + 工具 + 事件」收成一行摘要。
 *
 * 纯展示壳：折叠判定在 `useExecutionTraceCollapse`，摘要文案在
 * `summarizeExecutionSegment`，过程项怎么渲染由宿主通过 `renderItem` 注入
 * （工具卡需要一整套渲染上下文：子会话跳转、内联审批、会话 id、任务运行时……，
 * 把它们逐个搬进本组件只会让两个模块互相耦合）。
 *
 * 渲染分支只有三条：
 * 1. 无折叠头（单项段 / 完全不折叠档）→ 平铺；
 * 2. 有折叠头且收起 → 只有头；
 * 3. 有折叠头且展开 → 头 + 内容。
 *
 * ## 「简洁」档的展开体为什么走 `renderRun`
 *
 * 该档的紧凑不只是「收成一行」：展开后还要按**连续同类**再聚一次（连续思考一行
 * 「思考」、连续工具成组、连续事件成串），否则一个跑了十几项的段展开后仍是一串
 * 同级条目，思考与工具彼此没有分界。聚合在 `groupProcessItemsIntoRuns`，怎么画由
 * 宿主的 `renderRun` 决定 —— 本组件只负责「先切 run，再按序摆放」。
 *
 * 「过程折叠」档仍逐项平铺：那两个档位的观感差异正是从这里来的。
 *
 * 折叠头的 `aria-disabled` 只在存在必须可见项时置真，并用 `title` 说明原因 ——
 * 「点了没反应」会被当成按钮坏了（与 composer 待发队列 ↑ 的处理同口径）。
 */

import type { ReactNode } from 'react';
import { Fragment } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import {
  groupProcessItemsIntoRuns,
  hasForcedVisibleProcessItem,
  resolveExecutionProcessItemKey,
  type ExecutionProcessItem,
  type ExecutionProcessRun,
} from './group-execution-segments.js';
import { splitActivityLabelParts, summarizeActivityLabel } from './activity-label.js';
import { ActivityGlyph } from './execution-trace-glyphs.js';
import { formatActivityStatsText, summarizeActivityCounts } from './summarize-activity-counts.js';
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
  /**
   * 「简洁」档展开体的 run 渲染器（见文件头）。
   *
   * 只在 `executionTraceMode === 'minimal'` 时被消费；不传时该档退回逐项平铺，
   * 与其它档一致。工具 / 事件 run 通常直接复用 `renderItem` 逐个渲染，思考 run
   * 交给 `ThoughtRunRow` 聚成一行。
   */
  renderRun?: (run: ExecutionProcessRun) => ReactNode;
}

export function ExecutionTraceSection({
  items,
  collapsible,
  turnActive,
  renderItem,
  renderRun,
}: ExecutionTraceSectionProps) {
  // 两个显示偏好共用一次订阅（`useShallow` 保证对象引用稳定），
  // 不拆成两个 selector —— 那是 MessageRow memo 教训里的「每字段一个 hook 订阅」。
  const { mode, compactStats } = useDisplayPreferencesStore(
    useShallow((s) => ({
      mode: s.executionTraceMode,
      compactStats: s.executionTraceCompactStats,
    })),
  );
  // 「简洁」档把失败的工具与普通运行中项都算普通过程项：折叠头已用红字标出「N 失败」
  // （`summary.errorCount`）、用「进行中」标签与活动摘要呈现执行中——点开就是对应卡片。
  // 若把它们算强制可见，整段会被锁在展开态（运行中每次工具执行都「撑开 → 结算后
  // 折回一行」），页面高度反复跳变、滚动位置被钳位；一次工具报错也会把整轮合并锁死。
  const hasForcedVisible = hasForcedVisibleProcessItem(items, {
    includeFailures: mode !== 'minimal',
    includeRunning: mode !== 'minimal',
  });
  const { showHeader, interactive, expanded, toggle } = useExecutionTraceCollapse({
    mode,
    collapsible,
    turnActive,
    hasForcedVisible,
  });

  const summary = summarizeExecutionSegment(items);
  // 紧凑统计行：按大类报数。计数为空（只有事件行 / 空段）时回退下面的常规文案，
  // 折叠头不允许渲染成空行——「点了没反应」的观感就是从这里来的。
  const compactSummary =
    compactStats && showHeader ? formatActivityStatsText(summarizeActivityCounts(items)) : '';

  /**
   * 「简洁」档的组头走**活动标签**（动词短语、按主活动排序、不含思考），其余档沿用
   * 文字摘要。两档文案不同是刻意的：参考实现的紧凑档组头读起来像一句话，而文字摘要
   * 里那个「思考 3.90s」在展开体里还有一行同名的「思考」行（见 `activity-label.ts`）。
   */
  const headerText =
    compactSummary || (mode === 'minimal' ? summarizeActivityLabel(items) : summary.text);

  /**
   * 纯思考段在「简洁」档**不渲染组头**：组头与展开体里的「思考」行说的是同一件事
   * （参考实现里纯思考段直接就是那一行）。渲染两层等于让用户为一个信息点两次。
   */
  const thoughtsOnly = items.length > 0 && items.every((item) => item.type === 'reasoning');
  const headerVisible = showHeader && !(mode === 'minimal' && thoughtsOnly);

  // 「简洁」档按「连续同类」再聚；其余档逐项平铺（两档的观感差异见文件头）。
  const runs = mode === 'minimal' && renderRun ? groupProcessItemsIntoRuns(items) : undefined;

  /**
   * 「简洁」档组头的「动词 / 内容」两段渲染（参考实现的 verb muted + detail base）。
   *
   * 只在该档生效：其余档的 headerText 是 `summarizeExecutionSegment` 的文字摘要
   * （「思考 12.3s · 运行了 5 次命令」），句式不同，拆不出稳定的动词段。
   */
  const labelParts =
    mode === 'minimal' && !compactSummary ? splitActivityLabelParts(headerText) : [];
  const hasLabelParts = labelParts.length > 0;

  return (
    <div
      className="execution-trace"
      data-expanded={expanded ? 'true' : 'false'}
      // 紧凑统计行形态标记（供样式与测试区分，不参与折叠判定）。
      data-stats={compactSummary ? 'compact' : 'text'}
      // 供样式与测试区分档位形态（「简洁」档的展开体是 run 列表）。
      data-mode={mode}
      // 有无组头：CSS 只在有组头时给展开体挂 rail（见 execution-trace.css）。
      data-head={headerVisible ? 'visible' : 'hidden'}
    >
      {headerVisible && (
        <button
          type="button"
          className="execution-trace-header"
          aria-expanded={expanded}
          aria-disabled={interactive ? undefined : true}
          // 可交互时悬停看完整摘要（CSS 会按容器宽度省略）；禁用时说明为什么点不动。
          // 紧凑计数行下面挂的是**文字摘要**（比计数详细），其余档挂当前文案本身。
          title={interactive ? (compactSummary ? summary.text : headerText) : HEADER_DISABLED_HINT}
          onClick={interactive ? toggle : undefined}
        >
          {/* 行首类别图标（参考实现的每一行都有）：只在「简洁」档渲染 */}
          {mode === 'minimal' && <ActivityGlyph />}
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
          <span className="execution-trace-summary">
            {hasLabelParts
              ? labelParts.map((part, index) => (
                  <Fragment key={`${part.verb}:${part.detail}:${index}`}>
                    {index > 0 && <span className="execution-trace-label-sep"> · </span>}
                    {part.verb.length > 0 && (
                      <span className="execution-trace-label-verb">{part.verb}</span>
                    )}
                    {/* 原单元格的 verb / detail 之间有一个空格（「运行了 1 次命令」）：
                        两个 span 紧挨着会把 `textContent` 变成「运行了1 次命令」，
                        title 与复制出来的文本都会少这个空格。 */}
                    {part.verb.length > 0 && part.detail.length > 0 && ' '}
                    {part.detail.length > 0 && (
                      <span className="execution-trace-label-detail">{part.detail}</span>
                    )}
                  </Fragment>
                ))
              : headerText}
          </span>
          {summary.errorCount > 0 && (
            <span className="execution-trace-errors">{summary.errorCount} 失败</span>
          )}
          {summary.active && <span className="execution-trace-status">进行中</span>}
        </button>
      )}
      {(!headerVisible || expanded) && (
        <div className="execution-trace-body">
          {runs
            ? runs.map((run) => <Fragment key={run.key}>{renderRun?.(run)}</Fragment>)
            : items.map((item, index) => (
                <Fragment key={resolveExecutionProcessItemKey(item)}>
                  {renderItem(item, index)}
                </Fragment>
              ))}
        </div>
      )}
    </div>
  );
}
