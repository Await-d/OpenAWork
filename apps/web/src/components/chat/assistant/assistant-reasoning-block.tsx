import React, { memo, useEffect, useState } from 'react';
import { getLocalReasoningLabel } from './assistant-reasoning-block.helpers.js';
import {
  createReasoningCollapsedBodyStyle,
  createReasoningExpandedBodyStyle,
} from './reasoning-window.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';

function formatReasoningEndedBadge(durationMs?: number): string {
  if (typeof durationMs !== 'number' || durationMs < 0) {
    return '思考完成';
  }
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  const seconds = durationMs / 1000;
  if (seconds < 60) {
    const formatted = seconds >= 10 ? seconds.toFixed(1) : seconds.toFixed(2);
    return `${formatted}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.round(seconds - minutes * 60);
  return `${minutes}m ${remainingSeconds}s`;
}

// Memoized: all props are primitives EXCEPT `renderBody` (function) which
// must be passed as a stable module-level reference from the parent — see
// `renderReasoningRichBody` in ChatPageSections.tsx. Combined, shallow
// comparison hits 100% when neither content nor surrounding flags change,
// allowing recovery commits to skip the embedded markdown re-parse here.
export const AssistantReasoningBlock = memo(function AssistantReasoningBlock({
  content,
  durationMs,
  ended = false,
  index,
  messageStreaming = false,
  renderBody,
  streaming = false,
  total,
}: {
  content: string;
  durationMs?: number;
  ended?: boolean;
  index: number;
  messageStreaming?: boolean;
  renderBody: (content: string, streaming: boolean) => React.ReactNode;
  streaming?: boolean;
  total: number;
}) {
  // 直接从 store 读取设置，确保设置变化时能响应
  const reasoningExpandedByDefaultPref = useDisplayPreferencesStore(
    (s) => s.reasoningExpandedByDefault,
  );
  /**
   * 「完全不折叠」档（`executionTraceMode`）是过程级总策略，要求过程始终展开，
   * 因此它**优先于** `reasoningExpandedByDefault` 细项。
   *
   * 这里不再有 `defaultExpanded` prop：它从未被本组件使用（状态一直自读 store），
   * 留着只会让调用方以为“传 true 就能强制展开”。现在默认展开只有一个合成
   * 入口 `expandByDefault`。
   */
  const executionTraceMode = useDisplayPreferencesStore((s) => s.executionTraceMode);
  const expandByDefault = executionTraceMode === 'never-collapse' || reasoningExpandedByDefaultPref;

  // 使用用户设置作为初始值，但仍允许手动展开/折叠
  const [expanded, setExpanded] = useState(expandByDefault);

  // 当设置变化时，重置展开状态（仅当用户没有手动操作过时）
  const [userInteracted, setUserInteracted] = useState(false);

  /**
   * **换档时必须丢弃手动覆盖**（与 `useExecutionTraceCollapse` 的 `setOverride(null)` 同口径）。
   *
   * 否则：用户在「回答完成后折叠」档手动收起过思考块 → `userInteracted` 恒为 true →
   * 之后切到「完全不折叠」档，思考块仍保持收起 —— 档位名与行为又对不上，且**不会自愈**
   * （只有重新挂载组件才会恢复）。
   *
   * 只跟 `executionTraceMode`，**不跟 `expandByDefault`**：后者由「档位 OR 细项」合成，
   * 跟着它会让用户在设置里拨动 `reasoningExpandedByDefault` 时也丢掉手动覆盖。
   */
  useEffect(() => {
    setUserInteracted(false);
  }, [executionTraceMode]);

  useEffect(() => {
    if (!userInteracted) {
      setExpanded(expandByDefault);
    }
  }, [expandByDefault, userInteracted]);

  const label = getLocalReasoningLabel({ index, streaming, total });
  const lineCount = content.split('\n').length;
  const isLive = streaming || messageStreaming;
  // 折叠阈值与是否流式无关：流式与静态使用同一限高，finalize 时高度/内容不跳动
  const isCollapsible = lineCount > 1;

  const shouldCollapse = isCollapsible && !expanded;
  const showLiveEndedBadge = isLive && ended;
  const showExpandButton = !expanded && isCollapsible;
  const showCollapseButton = expanded && isCollapsible;

  // 折叠与展开共用同一套「贴底窗口」（见 `reasoning-window.ts`）：`column-reverse` 把内容
  // 钉在容器底部，超出部分从**顶部**裁掉，可见区始终落在最新的若干行上 —— 流式期间新内容
  // 自动进入窗口（无需 JS 跟随滚动 / 无滚动位置跳变），用户手动收起后看到的也是最新思考。
  // 流式与静态共用同一布局，finalize 时不会出现"末 N 行 → 前 N 行"的跳动。
  // 展开只是把窗口从折叠态行数放宽到 `REASONING_EXPANDED_MAX_HEIGHT` 并在块内滚动：
  // 想回看更早的思考向上滚即可，窗口方向不变、内容不会翻回开头。
  const bodyStyle: React.CSSProperties | undefined = shouldCollapse
    ? createReasoningCollapsedBodyStyle()
    : expanded && isCollapsible
      ? createReasoningExpandedBodyStyle()
      : undefined;

  return (
    <section
      className="assistant-reasoning-block"
      data-streaming={streaming ? 'true' : 'false'}
      data-ended={ended ? 'true' : undefined}
      data-collapsed={shouldCollapse ? 'true' : undefined}
      data-collapsed-window={shouldCollapse ? 'tail' : undefined}
      data-duration-ms={typeof durationMs === 'number' ? String(durationMs) : undefined}
    >
      <span className="assistant-reasoning-label">{label}</span>
      <div className="assistant-reasoning-body" style={bodyStyle}>
        {renderBody(content, streaming)}
      </div>
      {showExpandButton && (
        <button
          type="button"
          onClick={() => {
            setExpanded(true);
            setUserInteracted(true);
          }}
          className="chat-markdown-code-copy"
          style={{ fontSize: 10, marginTop: 4, display: 'inline', color: 'var(--fg-muted)' }}
        >
          展开
        </button>
      )}
      {showCollapseButton && (
        <button
          type="button"
          onClick={() => {
            setExpanded(false);
            setUserInteracted(true);
          }}
          className="chat-markdown-code-copy"
          style={{ fontSize: 10, marginTop: 4, display: 'inline', color: 'var(--fg-muted)' }}
        >
          收起
        </button>
      )}
      {showLiveEndedBadge && (
        <span
          className="assistant-reasoning-ended-badge"
          aria-label="思考已完成"
          style={{
            fontSize: 10,
            color: 'var(--fg-muted)',
            marginTop: 4,
          }}
        >
          {formatReasoningEndedBadge(durationMs)}
        </span>
      )}
    </section>
  );
});
