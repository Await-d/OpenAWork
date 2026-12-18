/**
 * 连续思考 run 的一行折叠头 —— 「简洁」档展开体里的中间层。
 *
 * ## 为什么需要它
 *
 * 「简洁」档的过程段展开后若逐项平铺，一个跑了 4 段思考的段就是 4 个同级思考块，
 * 与工具卡混在一起、彼此没有分界。参照 opencode compact 档的口径：**连续同类再聚
 * 一次**——连续思考聚成一行「思考 · 12.3s」，点开才逐段看内容。
 *
 * 层级因此是三层，与 opencode 同构：
 *
 * ```
 * 段头（「读取了 2 个文件 · 搜索了 1 次内容」）← ExecutionTraceSection
 *   └ 思考（3.9s）                        ← 本组件
 *       └ 思考 1 … / 思考 2 …             ← renderText 铺开的正文
 *   └ 工具卡 / 工具组 pill                 ← 各自的折叠头
 * ```
 *
 * ## 为什么逐段铺正文，而不是复用 `AssistantReasoningBlock`
 *
 * `AssistantReasoningBlock` 自带折叠头与预览行，套在本组件的头下面就是第三层折叠
 * 头，用户要点三次才看到文字。本组件既然已经提供了「思考」这一行，正文就必须直接
 * 铺开（opencode 的 `reasoning-part-run` 也是直接铺 `PacedMarkdown`）。
 *
 * ## 段的耗时口径
 *
 * 摘要文案复用 `summarizeExecutionSegment`（与段头同一函数）：思考时长在那里已经
 * 有「缺任一块起止就只写『思考』、不报偏小的假时长」的判定，本组件不另写一份，
 * 否则同一个 run 在段头与行头会报出两个不同的秒数。
 */

import type { ReactNode } from 'react';
import { useState } from 'react';
import {
  resolveExecutionProcessItemKey,
  type ExecutionProcessItem,
} from './group-execution-segments.js';
import { ThoughtGlyph } from './execution-trace-glyphs.js';
import { summarizeExecutionSegment } from './summarize-execution-segment.js';
import './execution-trace.css';

/** run 内只可能是思考项；类型在聚合层已收窄，这里再声明一次供调用方对齐。 */
type ThoughtItem = Extract<ExecutionProcessItem, { type: 'reasoning' }>;

/**
 * 拆 `summarizeExecutionSegment` 产出的思考摘要（「思考 3.90s」/「思考」）为
 * 动词与耗时。
 *
 * 只认「思考 [秒数]」这一种形态（该函数的思考分支只产出这两种）——其余形态
 * （脏数据兜底的「执行过程」）整串当动词、不带耗时。
 */
export function splitThoughtSummary(text: string): { verb: string; elapsed: string } {
  const matched = /^(思考)\s*(.+)$/.exec(text);
  if (!matched) return { verb: text.length > 0 ? text : '思考', elapsed: '' };
  return { verb: matched[1] ?? '思考', elapsed: (matched[2] ?? '').trim() };
}

export interface ThoughtRunRowProps {
  /** run 内的连续思考项（顺序即 wire 顺序）。 */
  items: readonly ThoughtItem[];
  /**
   * 渲染单段思考正文。
   *
   * 宿主注入而不是本组件内联 `AssistantRichContentBody`：思考正文的 fold 策略
   * （`foldMode="disabled"` + `FoldDisabledContext`）归 `ChatPageSections` 所有，
   * 两处各写一份会让「展开思考」在两条渲染路径下出现不同的二级折叠。
   */
  renderText: (part: ThoughtItem['part'], index: number) => ReactNode;
  /** 该 run 所属回合是否仍在进行（只影响头部的「进行中」标记）。 */
  streaming?: boolean;
}

export function ThoughtRunRow({ items, renderText, streaming = false }: ThoughtRunRowProps) {
  const [expanded, setExpanded] = useState(false);

  if (items.length === 0) return null;

  const summary = summarizeExecutionSegment(items);
  // 摘要为空说明这段思考既没正文也没有可用时长（脏数据），此时不给可点的空行。
  const headerText = summary.text.length > 0 ? summary.text : '思考';
  const onlyOne = items.length === 1;

  /**
   * 把 `summarizeExecutionSegment` 的「思考 3.90s」拆成「动词」与「耗时」两段。
   *
   * 参考实现的思考行是 `verb`（muted）+ `elapsed`（独立节点、等宽数字、贴右），
   * 整串当一个节点渲染时秒数会跟着文字一起被省略号截断 —— 而秒数恰恰是收起态
   * 里唯一想知道的量化信息。没有可用时长（缺起止时间）时 `elapsed` 为空。
   */
  const { verb, elapsed } = splitThoughtSummary(summary.text);

  return (
    <div
      className="execution-thought-run"
      data-expanded={expanded ? 'true' : 'false'}
      data-count={items.length}
    >
      <button
        type="button"
        className="execution-trace-header execution-thought-run-header"
        aria-expanded={expanded}
        title={headerText}
        onClick={() => setExpanded((value) => !value)}
      >
        {/* 行首类别图标：与活动行共用同一套行形态（见 execution-trace-glyphs.tsx） */}
        <ThoughtGlyph />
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
        <span className="execution-trace-summary execution-thought-run-verb">{verb}</span>
        {elapsed.length > 0 && <span className="execution-thought-run-elapsed">{elapsed}</span>}
        {streaming && <span className="execution-trace-status">进行中</span>}
      </button>
      {expanded && (
        <div className="execution-thought-run-body">
          {items.map((item, index) => (
            <div key={resolveExecutionProcessItemKey(item)} className="execution-thought-run-part">
              {/* 单段思考不标序号：label 反而让人以为后面还有第二段 */}
              {!onlyOne && <span className="execution-thought-run-index">思考 {index + 1}</span>}
              {renderText(item.part, index)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
