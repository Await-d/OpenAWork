import { useState } from 'react';

import { formatElapsed } from '../../shared/format.js';
import { useIsInsideExpandedToolCard } from '../../shared/tool-card-expansion.js';
import {
  DEFAULT_RUN_CODE_CALL_FILTER,
  DEFAULT_VISIBLE_CALLS,
  filterCalls,
  groupCallsByTool,
  isCallFailure,
  type RunCodeCallFilter,
} from './insights.js';
import type { RunCodeCallRow } from './view-model.js';
import { summarizeCallPreview } from './preview-summary.js';

/**
 * 子调用全文的懒加载状态。
 *
 * `missing` 与 `error` 必须分开：前者是「这份全文本来就不存在」（已过 7 天保留期、
 * 或这次执行前就中断了），静默即可；后者是「本该有但拉取失败」，要给重试入口。
 * 把二者合并成一句「加载失败」会让用户对本来不存在的东西反复重试。
 */
export type FullOutputState =
  | { status: 'loading' }
  | { status: 'ready'; text: string }
  | { status: 'missing' }
  | { status: 'error' };

/**
 * 子调用列表。
 *
 * ## 为什么不再是「一列平铺的行」
 *
 * 真实 PTC 调用动辄上百次子调用（本仓库的实测会话里一次 101 次）。平铺时有三个
 * 问题：找不到失败的那几条、看不出这批调用的构成、以及长到必须滚很久。
 * 因此这里加了三件事，且都**只作用于展示**（不改数据、不影响落盘下标）：
 *
 * 1. **工具聚合 chips**：`glob ×80` 点一下就只看 glob，再点一次回到全部；
 * 2. **只看失败**：错误在头部只有一个数字，这里是它的定位入口；
 * 3. **分页**：默认 40 行 + 「显示全部」，避免展开详情变成一次长滚动。
 *
 * ## 三条不可动的边界
 *
 * - 行首序号用 `call.index + 1`（**原始下标**）：它与耗时条的分段、以及「完整输出」
 *   的落盘文件名同源。改用过滤后的行号会让这三处对不上。
 * - 「完整输出」按钮在行按钮**之外**：嵌套 `<button>` 在 HTML 里非法，且点击会
 *   冒泡成「展开 preview」。
 * - preview 展开是纯前端行为：`preview` 本身只有 300 字符（网关截断），拉全文是
 *   另一条按需网络路径，不能混为一谈。
 *
 * ## 卡片已展开时不再要求第二次点击
 *
 * 详情体外面包了 `ToolCardExpansionProvider`（见 `run-code-tool-call-card.tsx`）：
 * 用户点开「展开详情」本身就是「我要看过程」的表达，此时每行再各点一次才有全文，
 * 等于把「一次 40 行的展开」变成 41 次点击。所以这里在 `useIsInsideExpandedToolCard()`
 * 为真时把**有更多内容**的预览直接铺全量；短预览仍走行内摘要——给它们套一个
 * `<pre>` 只是把同一句话放大成块。
 */
export function RunCodeCallList({
  calls,
  callsTruncated,
  fullOutputs,
  onLoadFullOutput,
  onLoadVisibleOutputs,
  budgetExhausted = false,
}: {
  calls: readonly RunCodeCallRow[];
  /** 明细被封顶省略的条数（网关 `callsTruncated`）。 */
  callsTruncated: number;
  fullOutputs: Record<number, FullOutputState>;
  onLoadFullOutput: (row: RunCodeCallRow) => void;
  /**
   * 批量加载这些行的全文（一次往返）。
   *
   * 与 `onLoadFullOutput` 并存而不是替换：批量有 50 条 / 2 MiB 的双上限，超出时
   * 仍然只能逐条点。两条路径共用同一份 `fullOutputs` 状态。
   */
  onLoadVisibleOutputs: (rows: readonly RunCodeCallRow[]) => void;
  /** 上一次批量加载撞上网关字节预算：剩余项需要逐条加载。 */
  budgetExhausted?: boolean;
}) {
  const [filter, setFilter] = useState<RunCodeCallFilter>(DEFAULT_RUN_CODE_CALL_FILTER);
  const [showAll, setShowAll] = useState(false);
  const [expandedPreviews, setExpandedPreviews] = useState<ReadonlySet<number>>(new Set());
  /**
   * 这个列表是否已经在「展开详情」里（`ToolCardExpansionProvider`，见
   * `run-code-tool-call-card.tsx`）。
   *
   * 为真时行内预览直接铺全量、不再给逐行的展开入口：外层「展开详情」那一次点击已经
   * 是唯一必要的披露动作（口径见 `shared/tool-card-expansion.tsx`，与 batch 子行 /
   * grouped pill 一致）。否则一次「展开详情」之后还要 40 行 × 1 次点击。
   */
  const insideExpandedCard = useIsInsideExpandedToolCard();

  const groups = groupCallsByTool(calls);
  // 「失败」不含「在等批准」：见 `isCallFailure`。
  const errorCount = calls.filter((call) => isCallFailure(call)).length;
  const visible = filterCalls(calls, filter);
  const shown = showAll ? visible : visible.slice(0, DEFAULT_VISIBLE_CALLS);
  const hidden = visible.length - shown.length;
  const filtered = filter.tool !== null || filter.onlyErrors;
  /** 当前可见行里还没拉过全文的条数；为 0 时批量入口没有意义。 */
  const loadableCount = shown.filter((row) => fullOutputs[row.index] === undefined).length;

  const updateFilter = (next: RunCodeCallFilter) => {
    setFilter(next);
    // 换筛选条件时回到第一页：否则「全部 + 已展开」切到「bash」会直接铺满，
    // 用户会以为自己点错了。
    setShowAll(false);
  };

  const togglePreview = (index: number) => {
    setExpandedPreviews((previous) => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  if (calls.length === 0) {
    return callsTruncated > 0 ? (
      <p className="tool-call-run-code-truncated">另有 {callsTruncated} 条明细已省略</p>
    ) : null;
  }

  return (
    <div className="tool-call-run-code-calls-block">
      {(groups.length >= 2 || errorCount > 0 || filtered) && (
        <div className="tool-call-run-code-call-filters" role="group" aria-label="子调用筛选">
          <button
            type="button"
            className="tool-call-run-code-filter"
            data-active={filter.tool === null ? 'true' : undefined}
            onClick={() => updateFilter({ ...filter, tool: null })}
          >
            {'全部 '}
            {calls.length}
          </button>
          {groups.map((group) => (
            <button
              type="button"
              className="tool-call-run-code-filter"
              data-kind={group.kind}
              data-active={filter.tool === group.tool ? 'true' : undefined}
              key={group.tool}
              onClick={() =>
                updateFilter({ ...filter, tool: filter.tool === group.tool ? null : group.tool })
              }
              title={
                group.errorCount > 0
                  ? `${group.tool} 共 ${group.count} 次，其中 ${group.errorCount} 次失败`
                  : `${group.tool} 共 ${group.count} 次`
              }
            >
              {/* 单个文本节点：拆成多个 span 会让「按精确文本取元素」的断言与查询歧义化。 */}
              {`${group.tool} ×${group.count}${group.errorCount > 0 ? ` · ${group.errorCount} 失败` : ''}`}
            </button>
          ))}
          {errorCount > 0 && (
            <button
              type="button"
              className="tool-call-run-code-filter"
              data-tone="danger"
              data-active={filter.onlyErrors ? 'true' : undefined}
              onClick={() => updateFilter({ ...filter, onlyErrors: !filter.onlyErrors })}
            >
              {'只看失败 '}
              {errorCount}
            </button>
          )}
        </div>
      )}

      {loadableCount > 0 && (
        <div className="tool-call-run-code-call-filters" role="group" aria-label="批量加载全文">
          <button
            type="button"
            className="tool-call-run-code-filter"
            onClick={() => onLoadVisibleOutputs(shown)}
            title="一次请求取回这些子调用的完整输出（最多 50 条 / 2 MiB）"
          >
            {`加载这 ${loadableCount} 条的完整输出`}
          </button>
        </div>
      )}

      {budgetExhausted && (
        <p className="tool-call-run-code-calls-empty">
          其余输出体积过大，未一次性加载，请逐条点「完整输出」。
        </p>
      )}

      {visible.length === 0 ? (
        <p className="tool-call-run-code-calls-empty">没有符合当前筛选条件的子调用。</p>
      ) : (
        <ol className="tool-call-run-code-calls">
          {shown.map((call) => {
            // 行内摘要与展开正文都走同一个解码器：`edit` / `write` 的 preview 是
            // 被截断的 JSON，里面的 `\n` 是**字面转义**（两个字符），直接渲染会把整段
            // 代码压成一行、宽度翻倍——那就是「子调用被挤出本身宽度」的成因。
            const summary = summarizeCallPreview(call.preview);
            const previewExpanded =
              summary.expandable && (insideExpandedCard || expandedPreviews.has(call.index));
            const expandable = summary.expandable && !insideExpandedCard;
            // 嵌套三元写不清「为什么禁用」，所以拆成显式分支。
            let toggleTitle = '这条调用没有预览';
            if (insideExpandedCard) toggleTitle = '卡片已展开，这里直接铺全量预览';
            else if (expandable) toggleTitle = '展开 / 收起这条调用的预览';
            const fullState = fullOutputs[call.index];
            return (
              <li
                className="tool-call-run-code-call"
                data-call-status={call.status || 'unknown'}
                key={`${call.tool}-${call.index}`}
              >
                <div className="tool-call-run-code-call-row">
                  <button
                    type="button"
                    className="tool-call-run-code-call-main"
                    aria-expanded={expandable ? previewExpanded : undefined}
                    disabled={!expandable}
                    onClick={() => togglePreview(call.index)}
                    title={toggleTitle}
                  >
                    <span className="tool-call-run-code-call-index">{call.index + 1}</span>
                    <span className="tool-call-run-code-call-icon" aria-hidden>
                      {resolveStatusIcon(call)}
                    </span>
                    <span className="tool-call-run-code-call-tool">{call.tool || 'unknown'}</span>
                    <span className="tool-call-run-code-call-status">{call.statusLabel}</span>
                    {call.resumed && (
                      <span className="tool-call-run-code-call-resumed">未重跑</span>
                    )}
                    {typeof call.durationMs === 'number' && (
                      <span className="tool-call-run-code-call-duration">
                        {formatElapsed(call.durationMs)}
                      </span>
                    )}
                    {!previewExpanded && (
                      <span className="tool-call-run-code-call-preview">{summary.inline}</span>
                    )}
                  </button>
                  <FullOutputAction state={fullState} onLoad={() => onLoadFullOutput(call)} />
                </div>
                {previewExpanded && (
                  <pre className="tool-call-run-code-call-preview-full">{summary.expanded}</pre>
                )}
                {/* 全文放在**行下方**而不是行内：`<pre>` 作为 flex item 会按内容宽度
                    参与空间分配（`flex-basis: auto`），把工具名 / 状态挤成一两个字宽，
                    甚至掉到上一行去——那正是「子调用被挤出本身宽度」的成因。 */}
                {fullState?.status === 'ready' ? (
                  <pre className="tool-call-run-code-call-preview-full">{fullState.text}</pre>
                ) : null}
              </li>
            );
          })}

          {hidden > 0 && (
            <li className="tool-call-run-code-call-more">
              <button
                type="button"
                className="tool-call-run-code-filter"
                onClick={() => setShowAll(true)}
              >
                {'显示全部 '}
                {visible.length}
                {' 条（还有 '}
                {hidden}
                {' 条）'}
              </button>
            </li>
          )}

          {callsTruncated > 0 && (
            <li className="tool-call-run-code-call-more">
              <span className="tool-call-run-code-truncated">
                另有 {callsTruncated} 条明细已省略
              </span>
            </li>
          )}
        </ol>
      )}
    </div>
  );
}

/**
 * 状态图标。
 *
 * 与 batch 卡同一套字形（`✓ / ✗ / ⊘ / ⏸ / ◌`）：两个卡片的子调用行放在一起看时，
 * 状态不该用两种视觉语言表达。
 *
 * `pending` 必须排在 `isError` **之前**：网关给「等批准」的子调用写的是
 * `isError: true`（控制流信号），先判 `isError` 会让这一行永远显示 ✗，
 * 下面的 `⏸` 分支成了死代码。
 */
function resolveStatusIcon(call: RunCodeCallRow): string {
  if (call.status === 'pending') return '⏸';
  if (call.isError) return '✗';
  if (call.status === 'skipped') return '⊘';
  if (call.status === 'running') return '◌';
  return '✓';
}

/**
 * 行尾的全文**入口**（不含全文本身）。
 *
 * 全文**不随 `tool_result` 下发**（那是模型上下文），而是按需从
 * `GET /sessions/:id/sub-call-outputs/:toolCallId/:index` 拉取。因此这里必须是
 * 「未点击前只有一个按钮」，而不是把全文提前加载好——后者会退回我们刚拆开的那个
 * 耦合（存储体积随行数膨胀）。
 *
 * **ready 态返回 null**：全文由调用方渲染在行下方（见 `RunCodeCallList`）。把它
 * 塞进这一行会让 `<pre>` 与工具名/状态争同一行宽度。
 */
function FullOutputAction({
  state,
  onLoad,
}: {
  state: FullOutputState | undefined;
  onLoad: () => void;
}) {
  if (state === undefined) {
    return (
      <button type="button" className="tool-call-run-code-full-output" onClick={onLoad}>
        完整输出
      </button>
    );
  }
  if (state.status === 'loading') {
    return <span className="tool-call-run-code-full-output-hint">加载中…</span>;
  }
  if (state.status === 'missing') {
    return <span className="tool-call-run-code-full-output-hint">完整输出已过保留期</span>;
  }
  if (state.status === 'error') {
    return (
      <button type="button" className="tool-call-run-code-full-output" onClick={onLoad}>
        重试
      </button>
    );
  }
  return null;
}
