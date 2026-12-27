import { useState } from 'react';
import type { RunEvent } from '@openAwork/shared';
import { getTeamRichTextPreviewText } from './team-message-content.js';
import {
  buildTeamInstructionView,
  resolveTeamInstructionMeta,
} from '../../../../components/chat/tool-call/cards/team-instruction/view-model.js';
import './team-run-events-preview.css';

type RunEventPreviewKind = 'text' | 'thinking' | 'tool' | 'task' | 'error';

interface RunEventPreviewItem {
  detail: string;
  id: string;
  kind: RunEventPreviewKind;
  /** 事件携带的发生时刻（ms）；缺失时为 null，不伪造时间。 */
  occurredAt: number | null;
  tone: 'default' | 'danger' | 'info';
  title: string;
}

const RUN_EVENT_KIND_LABELS: ReadonlyArray<{
  readonly kind: RunEventPreviewKind;
  readonly label: string;
}> = [
  { kind: 'text', label: '文本' },
  { kind: 'thinking', label: '分析' },
  { kind: 'tool', label: '工具' },
  { kind: 'task', label: '任务' },
  { kind: 'error', label: '错误' },
];

/** 折叠态只展示最新一条的标题 + 详情；标题过长时截断，详情交给 CSS 单行省略。 */
const COLLAPSED_TITLE_MAX_LENGTH = 48;
const MAX_PREVIEW_ITEMS = 8;

function truncate(value: string, max = 180): string {
  return getTeamRichTextPreviewText(value, max);
}

function resolveOccurredAt(event: RunEvent): number | null {
  if ('occurredAt' in event && typeof event.occurredAt === 'number') {
    return Number.isFinite(event.occurredAt) ? event.occurredAt : null;
  }
  return null;
}

function formatEventTime(occurredAt: number | null): string | null {
  if (occurredAt === null) {
    return null;
  }
  const date = new Date(occurredAt);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function parseToolInputRecord(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 流式输入尚未收全 / 非法 JSON：保留原始文本兜底。
  }
  return null;
}

function mergeTextEvents(events: RunEvent[]): {
  items: RunEventPreviewItem[];
  total: number;
} {
  const items: RunEventPreviewItem[] = [];
  let textBuffer = '';
  let textOccurredAt: number | null = null;
  let reasoningBuffer = '';
  let reasoningOccurredAt: number | null = null;
  let toolBuffer = new Map<
    string,
    { toolName: string; input: string; occurredAt: number | null }
  >();

  const flushText = () => {
    if (textBuffer.trim()) {
      items.push({
        detail: truncate(textBuffer.trim()),
        id: `text-${items.length}`,
        kind: 'text',
        occurredAt: textOccurredAt,
        title: '文本生成',
        tone: 'default',
      });
      textBuffer = '';
      textOccurredAt = null;
    }
    if (reasoningBuffer.trim()) {
      items.push({
        detail: truncate(reasoningBuffer.trim()),
        id: `thinking-${items.length}`,
        kind: 'thinking',
        occurredAt: reasoningOccurredAt,
        title: '分析过程',
        tone: 'info',
      });
      reasoningBuffer = '';
      reasoningOccurredAt = null;
    }
    if (toolBuffer.size > 0) {
      for (const [toolCallId, tool] of toolBuffer) {
        const meta = resolveTeamInstructionMeta(tool.toolName);
        const inputRecord = meta ? parseToolInputRecord(tool.input) : null;
        const view =
          meta && inputRecord
            ? buildTeamInstructionView({ toolName: tool.toolName, input: inputRecord })
            : null;
        items.push({
          detail: truncate(view?.headline || tool.input || '工具参数仍在流式生成'),
          id: `tool-${toolCallId}`,
          kind: 'tool',
          occurredAt: tool.occurredAt,
          title: meta
            ? `工具调用 · ${meta.layerLabel} · ${meta.actionTitle}`
            : `工具调用 · ${tool.toolName}`,
          tone: 'info',
        });
      }
      toolBuffer = new Map();
    }
  };

  for (const event of events) {
    const occurredAt = resolveOccurredAt(event);
    if (event.type === 'text_delta') {
      textBuffer += event.delta;
      if (occurredAt !== null) textOccurredAt = occurredAt;
      continue;
    }
    if (event.type === 'thinking_delta') {
      reasoningBuffer += event.delta;
      if (occurredAt !== null) reasoningOccurredAt = occurredAt;
      continue;
    }
    if (event.type === 'tool_call_delta') {
      const existing = toolBuffer.get(event.toolCallId);
      toolBuffer.set(event.toolCallId, {
        input: `${existing?.input ?? ''}${event.inputDelta}`,
        occurredAt: occurredAt ?? existing?.occurredAt ?? null,
        toolName: event.toolName,
      });
      continue;
    }

    flushText();

    if (event.type === 'tool_result') {
      const resultMeta = resolveTeamInstructionMeta(event.toolName);
      items.push({
        detail: event.isError
          ? truncate(event.reason ?? '工具执行失败')
          : truncate(
              resultMeta
                ? `已返回${resultMeta.actionTitle}结果`
                : `已返回 ${event.toolName} 执行结果`,
            ),
        id: `tool-result-${event.toolCallId}-${items.length}`,
        kind: 'tool',
        occurredAt,
        title: resultMeta ? `工具结果 · ${resultMeta.actionTitle}` : `工具结果 · ${event.toolName}`,
        tone: event.isError ? 'danger' : 'default',
      });
      continue;
    }
    if (event.type === 'task_update') {
      items.push({
        detail: truncate(event.result ?? event.errorMessage ?? event.label),
        id: `task-${event.taskId}-${items.length}`,
        kind: 'task',
        occurredAt,
        title: `任务状态 · ${event.status}`,
        tone: event.status === 'failed' ? 'danger' : 'default',
      });
      continue;
    }
    if (event.type === 'error') {
      items.push({
        detail: truncate(event.message),
        id: `error-${event.eventId ?? items.length}`,
        kind: 'error',
        occurredAt,
        title: `错误 · ${event.code}`,
        tone: 'danger',
      });
    }
  }

  flushText();
  return {
    items: items.slice(-MAX_PREVIEW_ITEMS),
    total: items.length,
  };
}

function RunTimelineItem({ item, latest }: { item: RunEventPreviewItem; latest: boolean }) {
  const timeLabel = formatEventTime(item.occurredAt);
  return (
    <li
      className="team-run-timeline__item"
      data-tone={item.tone}
      data-latest={latest ? 'true' : undefined}
    >
      <span className="team-run-timeline__rail" aria-hidden="true">
        <i />
      </span>
      <div className="team-run-timeline__card">
        <div className="team-run-timeline__meta">
          <span className="team-run-timeline__item-title">{item.title}</span>
          {latest ? <span className="team-run-timeline__badge">最新</span> : null}
          {timeLabel ? <time className="team-run-timeline__time">{timeLabel}</time> : null}
        </div>
        <p className="team-run-timeline__detail" title={item.detail}>
          {item.detail}
        </p>
      </div>
    </li>
  );
}

export function TeamRunEventsPreview({ runEvents }: { runEvents: RunEvent[] }) {
  const [expanded, setExpanded] = useState(false);
  const { items, total } = mergeTextEvents(runEvents);
  const latest = items[items.length - 1];
  if (!latest) {
    return null;
  }
  const kindCounts: Record<RunEventPreviewKind, number> = {
    text: 0,
    thinking: 0,
    tool: 0,
    task: 0,
    error: 0,
  };
  for (const item of items) {
    kindCounts[item.kind] += 1;
  }
  const breakdown = RUN_EVENT_KIND_LABELS.filter(({ kind }) => kindCounts[kind] > 0);

  return (
    <section
      className="team-run-timeline"
      data-expanded={expanded ? 'true' : 'false'}
      aria-label="过程时间线"
    >
      <div className="team-run-timeline__head">
        <div className="team-run-timeline__heading">
          <span className="team-run-timeline__pulse" data-tone={latest.tone} aria-hidden="true" />
          <strong className="team-run-timeline__title">过程时间线</strong>
          <span className="team-run-timeline__count" title={`共 ${total} 条过程事件`}>
            {total}
          </span>
          {expanded ? null : (
            <span
              className="team-run-timeline__latest"
              title={`${latest.title} · ${latest.detail}`}
            >
              <span className="team-run-timeline__latest-title" data-tone={latest.tone}>
                {truncate(latest.title, COLLAPSED_TITLE_MAX_LENGTH)}
              </span>
              <span className="team-run-timeline__latest-detail">{latest.detail}</span>
            </span>
          )}
        </div>
        <button
          type="button"
          className="team-v2-control team-run-timeline__toggle"
          aria-expanded={expanded}
          aria-label={expanded ? '收起过程时间线' : '展开过程时间线'}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>{expanded ? '收起' : '展开'}</span>
          <svg
            className="team-run-timeline__chevron"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
      {expanded ? (
        <div className="team-run-timeline__expanded">
          <div className="team-run-timeline__breakdown" aria-label="过程事件分类统计">
            {breakdown.map(({ kind, label }) => (
              <span key={kind} className="team-run-timeline__kind" data-kind={kind}>
                {label} {kindCounts[kind]}
              </span>
            ))}
          </div>
          <ol className="team-run-timeline__body">
            {items.map((item, index) => (
              <RunTimelineItem key={item.id} item={item} latest={index === items.length - 1} />
            ))}
            {total > items.length ? (
              <li className="team-run-timeline__truncated">
                仅展示最近 {items.length} 条，共 {total} 条过程事件
              </li>
            ) : null}
          </ol>
        </div>
      ) : null}
    </section>
  );
}
