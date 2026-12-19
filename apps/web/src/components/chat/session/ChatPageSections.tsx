import React, { Fragment, useEffect, useState } from 'react';
import '../message/chat-message.css';
import './ChatPageSections.css';
import type { AlwaysScopeLevel, GenerativeUIMessage } from '@openAwork/shared-ui';
import type { InputImageContent } from '@openAwork/shared';
import { GenerativeUIRenderer, isSubagentToolName } from '@openAwork/shared-ui';
import { usePrefersReducedMotion } from '../../../hooks/ui/usePrefersReducedMotion.js';
import { useRunAcceptedStore } from '../../../stores/chat/run-accepted.js';
import {
  PENDING_WAIT_HINT_THRESHOLD_MS,
  formatPendingWaitLabel,
} from '../../../utils/pending-wait.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import { mergeReasoningDisplayBlocks } from '@openAwork/shared';
import {
  type AssistantTracePayload,
  type AssistantTraceToolCall,
  type ChatMessage,
  type ChatReasoningPart,
  type ChatToolPart,
  createCompactionCardContent,
  extractNestedCompactionCardContent,
  parseAssistantEventContent,
  parseAssistantTraceContent,
  parseCopiedToolCardContent,
  readAssistantTracePayload,
} from '../../conversation-runtime/messages/support.js';
import {
  resolveTaskToolRuntimeSnapshot,
  type TaskToolRuntimeLookup,
} from '../../../pages/chat-page/conversation/render/task-tool-runtime.js';
import {
  AssistantErrorContent,
  looksLikeAssistantErrorContent,
} from '../assistant/assistant-error-content.js';
import { AssistantEventRow } from '../assistant/assistant-event-row.js';
import {
  resolveReasoningPreviewLine,
  shouldStreamLocalReasoningBlock,
} from '../assistant/assistant-reasoning-block.helpers.js';
import { AssistantReasoningBlock } from '../assistant/assistant-reasoning-block.js';
import { createReasoningExpandedBodyStyle } from '../assistant/reasoning-window.js';
import { CollapsibleAssistantContent } from '../message/collapsible-assistant-content.js';
import { CollapsibleUserContent } from '../message/collapsible-user-content.js';
import { UserInputFileIndexCard } from '../message/user-input-file-index-card.js';
import { FoldDisabledContext } from '../markdown/fold-policy.js';
import { renderMessageMediaAttachments } from './message-media-attachments.js';
import { ModifiedFilesSummaryCard } from '../misc/modified-files-summary-card.js';
import StreamingMarkdownContent from '../markdown/streaming-markdown-content.js';
import { TaskToolInline } from '../tool-call/display/task-tool-inline.js';
import { isToolInputPending } from '../tool-call/shared/pending-tool-input.js';
import { shouldSuppressQuestionToolCall } from '../tool-call/shared/question-tool-suppression.js';
import { ToolCallPendingCard } from '../tool-call/display/tool-call-pending-card.js';
import {
  GroupedToolCallPill,
  groupConsecutiveTools,
  ToolCallDisplay,
} from '../tool-call/display/tool-call-inline.js';
import { tryFormatJson, looksLikeJson } from '../../../utils/format-json.js';
import {
  tryParseIncidentJson,
  IncidentReadableCard,
} from '../../../pages/team/conversation/extras/incident-readable-card.js';
import { groupMessageParts } from './parts-grouping-helper.js';
import {
  groupExecutionSegments,
  mergeProcessSegmentsForCompactStats,
  resolveExecutionProcessItemKey,
  type ExecutionProcessItem,
  type ExecutionProcessRun,
} from '../execution-trace/group-execution-segments.js';
import { ExecutionTraceSection } from '../execution-trace/execution-trace-section.js';
import { ThoughtRunRow } from '../execution-trace/thought-run-row.js';
export { MessageRow } from './message-row.js';
export { WelcomeScreen } from './welcome-screen.js';

export const sharedUiThemeVars = {
  '--color-bg': 'var(--bg-base)',
  '--color-surface': 'var(--bg-overlay)',
  '--color-surface-2': 'var(--bg-overlay)',
  '--color-surface-glass': 'var(--bg-overlay)',
  '--color-border': 'var(--border-default)',
  '--color-border-subtle': 'var(--border-subtle)',
  '--color-text': 'var(--fg-strong)',
  '--color-muted': 'var(--fg-muted)',
  '--color-accent': 'var(--accent)',
  '--color-accent-hover': 'var(--accent-hover)',
  '--color-success': 'var(--success)',
  '--color-warning': 'var(--warning)',
  '--color-danger': 'var(--danger)',
  '--color-info': 'var(--info)',
} as React.CSSProperties;

export { ModelPicker, ModelSettingsPopover } from '../model-picker/model-picker-panels.js';

const MarkdownMessageContent = React.lazy(() => import('../markdown/markdown-message-content.js'));

export function renderChatMessageContent(m: ChatMessage) {
  if (m.role !== 'assistant') {
    if (m.userInputFile) {
      return <UserInputFileIndexCard meta={m.userInputFile} content={m.content} />;
    }
    return <CollapsibleUserContent content={m.content} />;
  }
  return renderAssistantMessageContentValue(m.content, { messageId: m.id });
}

export function renderStreamingChatMessageContent(content: string) {
  return renderAssistantMessageContentValue(content, { streaming: true });
}

export interface ChatToolRenderOptions {
  messageId?: string;
  onOpenChildSession?: (sessionId: string) => void;
  presentationMode?: 'chat' | 'team';
  /**
   * 当前消息所属会话 id。
   *
   * 上传的非图片附件是**磁盘型产物**，读取面按会话寻址
   * （`GET /sessions/:id/artifacts/:artifactId/content`）。缺省时：音视频引用降级为
   * 文件卡片、文件卡片下载会给出明确错误 —— 而不是发一个注定 404 的请求。
   */
  sessionId?: string | undefined;
  resolveInlinePermissionActions?: (requestId: string) =>
    | {
        errorMessage?: string;
        helperMessage?: string;
        items: Array<{
          danger?: boolean;
          disabled?: boolean;
          hint?: string;
          id: string;
          label: string;
          onClick: () => void;
          primary?: boolean;
        }>;
        pendingLabel?: string;
        scopeLevels?: AlwaysScopeLevel[];
        selectedScopeCategory?: AlwaysScopeLevel['category'];
        selectedScopePattern?: string;
        onSelectScopeLevel?: (level: AlwaysScopeLevel) => void;
      }
    | undefined;
  selectedChildSessionId?: string | null;
  streaming?: boolean;
  /**
   * 该消息所属**回合**是否仍在进行（宿主按请求 id 判定）。
   *
   * 供「折叠执行过程」的「回答完成后折叠」档使用：回合进行中过程段保持展开，
   * 回合结束后自动收成一行。**不得**用 `message.status` 代替 —— 网关按轮
   * 持久化助手消息，中间轮在下一轮开始时就已 `completed`。
   */
  turnActive?: boolean;
  taskRuntimeLookup?: TaskToolRuntimeLookup;
}

export function renderChatMessageContentWithOptions(
  m: ChatMessage,
  options?: Omit<ChatToolRenderOptions, 'streaming'>,
) {
  if (m.role !== 'assistant') {
    // 附件与媒体的渲染整体落在 `message-media-attachments.tsx`：该职责域此前一直堆在
    // 本文件里（图集 + 文件卡片 + 下载），把本文件推到 1462 行 —— 已按 `AGENTS.md`
    // 「1300–1500 为预警区间，应主动评估拆分」抽出，主文件回落到 1300 行以下。
    // 返回 `null` 表示没有正文之外的额外内容，此时交给用户消息正文折叠渲染。
    const mediaAttachments = renderMessageMediaAttachments(m, options?.sessionId);
    if (mediaAttachments !== null) return mediaAttachments;
    // 用户长输入已自动落盘为工作区文件：气泡展示文件索引卡（原文可展开），
    // 让用户一眼看到「模型收到的是索引、按需读文件」，而不是以为原文照旧整段发出。
    if (m.userInputFile) {
      return <UserInputFileIndexCard meta={m.userInputFile} content={m.content} />;
    }
    // 用户消息正文长度不受约束（粘贴整段日志 / 源码很常见），超长时必须默认折叠，
    // 否则一条几万字符的消息会把整个会话页撑开，后面的对话被推到几屏之外。
    return <CollapsibleUserContent content={m.content} />;
  }
  return renderAssistantMessageContentValue(m, { ...options, messageId: m.id });
}

export function renderStreamingChatMessageContentWithOptions(
  contentOrMessage: ChatMessage | string,
  options?: Omit<ChatToolRenderOptions, 'streaming'>,
) {
  return renderAssistantMessageContentValue(contentOrMessage, {
    ...options,
    streaming: true,
    // 流式渲染本身就是「回合进行中」：未显式传入时按 true 处理。
    // 否则「回答完成后折叠」档会在流式期间就把过程段收起来（默认档缺省
    // `turnActive` = false，等于把「正在跑」误判成「已结算」）。
    turnActive: options?.turnActive ?? true,
  });
}

function renderToolCallContent(input: {
  approvalActions?: {
    errorMessage?: string;
    helperMessage?: string;
    items: Array<{
      danger?: boolean;
      disabled?: boolean;
      hint?: string;
      id: string;
      label: string;
      onClick: () => void;
      primary?: boolean;
    }>;
    pendingLabel?: string;
    scopeLevels?: AlwaysScopeLevel[];
    selectedScopeCategory?: AlwaysScopeLevel['category'];
    selectedScopePattern?: string;
    onSelectScopeLevel?: (level: AlwaysScopeLevel) => void;
  };
  /** tool result 的图片附件（`computer_use` 最终截图），其余工具为空。 */
  attachments?: readonly InputImageContent[];
  fileDiffs?: unknown;
  durationMs?: number;
  isError?: boolean;
  kind?: 'agent' | 'mcp' | 'skill' | 'tool';
  onOpenChildSession?: (sessionId: string) => void;
  output?: unknown;
  pendingPermissionRequestId?: string;
  reactKey?: React.Key;
  resumedAfterApproval?: boolean;
  selectedChildSessionId?: string | null;
  status?: 'running' | 'paused' | 'completed' | 'failed';
  taskRuntimeLookup?: TaskToolRuntimeLookup;
  toolCallId?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  /** 会话 id：透给工具卡，供文件变更卡「按需加载完整快照」。 */
  sessionId?: string | undefined;
}) {
  // 提问工具在「等待回答」期间不产出任何流内条目（含骨架卡）——唯一入口是 composer
  // 上方的 `InlineQuestionPanel`。这道闸必须放在 `isToolInputPending` **之前**，否则
  // 入参没收全时会先闪一张骨架卡，正是「先工具调用、后跳成提问面板」的根源。
  // 裁决口径与「结算后必须恢复可见」的理由见 `question-tool-suppression.ts`。
  if (
    shouldSuppressQuestionToolCall({
      toolName: input.toolName,
      isError: input.isError,
      output: input.output,
      status: input.status,
    })
  ) {
    return null;
  }

  // 流式入参未收全：先给骨架占位，不要拿半截 JSON（`input.raw`）去渲染真实卡片。
  // 子代理（task）也走这里：它不经 `ToolCallDisplay`，否则会漏掉同一道闸。
  if (
    isToolInputPending({
      input: input.toolInput,
      isError: input.isError,
      output: input.output,
      status: input.status,
    })
  ) {
    return <ToolCallPendingCard key={input.reactKey} toolName={input.toolName} />;
  }

  if (isSubagentToolName(input.toolName)) {
    return (
      <TaskToolInline
        key={input.reactKey}
        {...input}
        input={input.toolInput}
        onOpenChildSession={input.onOpenChildSession}
        runtimeSnapshot={resolveTaskToolRuntimeSnapshot(
          input.toolInput,
          input.output,
          input.taskRuntimeLookup,
          input.toolCallId,
        )}
        selectedChildSessionId={input.selectedChildSessionId}
      />
    );
  }

  return (
    <ToolCallDisplay
      approvalActions={input.approvalActions}
      attachments={input.attachments}
      fileDiffs={input.fileDiffs}
      key={input.reactKey}
      input={input.toolInput}
      isError={input.isError}
      kind={input.kind}
      output={input.output}
      resumedAfterApproval={input.resumedAfterApproval}
      status={input.status}
      durationMs={input.durationMs}
      toolCallId={input.toolCallId}
      toolName={input.toolName}
      sessionId={input.sessionId}
    />
  );
}

function renderAssistantMessageContentValue(
  contentOrMessage: ChatMessage | string,
  options?: ChatToolRenderOptions,
) {
  // Parts-first 短路：带工具 / 思考分段、且正文足够长（trace JSON 内含大量工具输出）
  // 的消息，最终一律由 parts 渲染，下面针对 `content` 的「结构化 JSON 探测」在这类
  // 消息上纯属浪费——它会把整段 trace JSON 做一次 `JSON.parse`，而且发生在**每次
  // 重渲染**上：流式期间可能每帧一次，权限弹窗出现 / 消失时又会把整段历史重建一次。
  // 短正文（压缩卡片、权限卡片、轻量 trace）仍走下方原路径，保持既有判定语义。
  if (
    typeof contentOrMessage !== 'string' &&
    Array.isArray(contentOrMessage.parts) &&
    contentOrMessage.content.length > 4_096 &&
    contentOrMessage.parts.some((part) => part.type === 'reasoning' || part.type === 'tool')
  ) {
    return <AssistantPartsContent message={contentOrMessage} options={options} />;
  }

  // 统一拦截：将 assistant_event + kind:'compaction' 消息转为格式化的 compaction 卡片
  // 此拦截在 parts/content 路径分流之前，确保所有压缩事件都使用 UICompaction 渲染
  const earlyContent =
    typeof contentOrMessage === 'string' ? contentOrMessage : contentOrMessage.content;
  if (earlyContent && looksLikeStructuredJsonContent(earlyContent)) {
    try {
      const earlyParsed = JSON.parse(earlyContent) as {
        type?: string;
        payload?: Record<string, unknown>;
      };
      // 同 AssistantRichContentBody：可选链读值先落局部变量，避免
      // "Unexpected terminal in optional" 让本函数脱靶。payload 单独取出还顺带保住
      // TS 的收窄（否则分支内 `earlyParsed.payload[...]` 会报 possibly undefined）。
      const earlyType = earlyParsed?.type;
      const earlyPayload = earlyParsed.payload;
      if (earlyPayload && earlyType === 'assistant_event' && earlyPayload.kind === 'compaction') {
        const card = createCompactionCardContent({
          title: (earlyPayload['title'] as string)?.trim() || 'compact',
          summary: (earlyPayload['message'] as string) || '',
          trigger: 'automatic',
          phase:
            earlyPayload['status'] === 'running'
              ? 'started'
              : earlyPayload['status'] === 'error'
                ? 'failed'
                : 'completed',
        });
        return <GenerativeUIRenderer message={JSON.parse(card) as GenerativeUIMessage} />;
      }
    } catch {
      // Fall through to normal rendering
    }
  }

  // Parts-first path: when the message carries structured parts that
  // include any reasoning / tool / event segment, render them in their
  // original order. This is the only way to faithfully show the wire
  // arrival sequence (e.g. tool → text → tool, reasoning interleaved with
  // tool output). Plain text-only parts fall through to the trace path so
  // copied-tool-card / generative-UI / companion-block detection still work.
  if (
    typeof contentOrMessage !== 'string' &&
    Array.isArray(contentOrMessage.parts) &&
    contentOrMessage.parts.length > 0 &&
    contentOrMessage.parts.some(
      (part) => part.type === 'reasoning' || part.type === 'tool' || part.type === 'event',
    )
  ) {
    return <AssistantPartsContent message={contentOrMessage} options={options} />;
  }
  const content =
    typeof contentOrMessage === 'string' ? contentOrMessage : contentOrMessage.content;
  // 可选链读值先落局部变量：把 `options?.resolveInlinePermissionActions` 直接写进
  // 逻辑测试再做三元，会让编译器报 "Unexpected terminal in optional" 并放弃优化本函数。
  const resolveInlinePermissionActions = options?.resolveInlinePermissionActions;
  const copiedToolCard = parseCopiedToolCardContent(content);
  if (copiedToolCard) {
    return renderToolCallContent({
      kind: copiedToolCard.kind,
      toolName: copiedToolCard.toolName,
      toolInput: copiedToolCard.input,
      output: copiedToolCard.output,
      fileDiffs: copiedToolCard.fileDiffs,
      isError: copiedToolCard.isError,
      onOpenChildSession: options?.onOpenChildSession,
      pendingPermissionRequestId: copiedToolCard.pendingPermissionRequestId,
      approvalActions:
        copiedToolCard.pendingPermissionRequestId && resolveInlinePermissionActions
          ? resolveInlinePermissionActions(copiedToolCard.pendingPermissionRequestId)
          : undefined,
      durationMs: copiedToolCard.durationMs,
      resumedAfterApproval: copiedToolCard.resumedAfterApproval,
      selectedChildSessionId: options?.selectedChildSessionId,
      status: copiedToolCard.status,
      taskRuntimeLookup: options?.taskRuntimeLookup,
      sessionId: options?.sessionId,
    });
  }

  if (!looksLikeStructuredJsonContent(content)) {
    const companionBlocks = extractCompanionBlocks(content);
    if (companionBlocks) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {companionBlocks.mainContent && (
            <AssistantRichContent
              content={companionBlocks.mainContent}
              streaming={options?.streaming}
              messageId={options?.messageId}
            />
          )}
          {companionBlocks.companionContent && (
            <CompanionInlineBlock content={companionBlocks.companionContent} />
          )}
        </div>
      );
    }
    return (
      <AssistantRichContent
        content={content}
        streaming={options?.streaming}
        messageId={options?.messageId}
      />
    );
  }

  try {
    const parsed = JSON.parse(content) as GenerativeUIMessage & {
      payload?: Record<string, unknown>;
      type?: string;
    };
    if (parsed?.type === 'tool_call') {
      const payload = parsed.payload ?? {};
      return renderToolCallContent({
        kind:
          payload['kind'] === 'agent' ||
          payload['kind'] === 'mcp' ||
          payload['kind'] === 'skill' ||
          payload['kind'] === 'tool'
            ? payload['kind']
            : undefined,
        toolCallId: typeof payload['toolCallId'] === 'string' ? payload['toolCallId'] : undefined,
        toolName: typeof payload['toolName'] === 'string' ? payload['toolName'] : 'tool',
        toolInput:
          payload['input'] &&
          typeof payload['input'] === 'object' &&
          !Array.isArray(payload['input'])
            ? (payload['input'] as Record<string, unknown>)
            : {},
        output: payload['output'],
        fileDiffs: payload['fileDiffs'],
        isError: payload['isError'] === true,
        pendingPermissionRequestId:
          typeof payload['pendingPermissionRequestId'] === 'string'
            ? payload['pendingPermissionRequestId']
            : undefined,
        approvalActions:
          typeof payload['pendingPermissionRequestId'] === 'string' &&
          options?.resolveInlinePermissionActions
            ? options.resolveInlinePermissionActions(payload['pendingPermissionRequestId'])
            : undefined,
        durationMs:
          typeof payload['durationMs'] === 'number' && Number.isFinite(payload['durationMs'])
            ? payload['durationMs']
            : undefined,
        resumedAfterApproval: payload['resumedAfterApproval'] === true,
        taskRuntimeLookup: options?.taskRuntimeLookup,
        sessionId: options?.sessionId,
        status:
          payload['status'] === 'running' ||
          payload['status'] === 'paused' ||
          payload['status'] === 'completed' ||
          payload['status'] === 'failed'
            ? payload['status']
            : undefined,
      });
    }

    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed.type === 'form' ||
        parsed.type === 'table' ||
        parsed.type === 'chart' ||
        parsed.type === 'approval' ||
        parsed.type === 'code_diff' ||
        parsed.type === 'status' ||
        parsed.type === 'compaction' ||
        parsed.type === 'tool_call')
    ) {
      return <GenerativeUIRenderer message={parsed} />;
    }
  } catch {
    // Fall through to assistant-trace / assistant-event parsing.
  }

  const nestedCompactionCard = extractNestedCompactionCardContent(content);
  if (nestedCompactionCard) {
    try {
      return (
        <GenerativeUIRenderer message={JSON.parse(nestedCompactionCard) as GenerativeUIMessage} />
      );
    } catch {
      // Fall through to assistant-trace rendering if the nested payload is malformed.
    }
  }

  const assistantTrace =
    typeof contentOrMessage === 'string'
      ? parseAssistantTraceContent(content)
      : readAssistantTracePayload(contentOrMessage);
  if (assistantTrace) {
    const reasoningBlocksEndedFlags =
      typeof contentOrMessage === 'string' ? undefined : contentOrMessage.reasoningBlocksEndedFlags;
    const reasoningBlocksDurationsMs =
      typeof contentOrMessage === 'string'
        ? undefined
        : contentOrMessage.reasoningBlocksDurationsMs;
    return (
      <AssistantTraceContent
        messageId={options?.messageId}
        payload={assistantTrace}
        presentationMode={options?.presentationMode}
        reasoningBlocksEndedFlags={reasoningBlocksEndedFlags}
        reasoningBlocksDurationsMs={reasoningBlocksDurationsMs}
        resolveInlinePermissionActions={options?.resolveInlinePermissionActions}
        streaming={options?.streaming}
        onOpenChildSession={options?.onOpenChildSession}
        selectedChildSessionId={options?.selectedChildSessionId}
        sessionId={options?.sessionId}
        taskRuntimeLookup={options?.taskRuntimeLookup}
        turnActive={options?.turnActive === true}
      />
    );
  }

  const assistantEvent = parseAssistantEventContent(content);
  if (assistantEvent) {
    return <AssistantEventRow payload={assistantEvent} />;
  }

  return (
    <AssistantRichContent
      content={content}
      streaming={options?.streaming}
      messageId={options?.messageId}
    />
  );
}

/**
 * 过程项是否为思考。
 *
 * `ThoughtRunRow` 只接受思考项；run 在聚合层已按类型切好（`groupProcessItemsIntoRuns`），
 * 这里只做类型收窄，不做第二次分组判定 —— 两处各判一次就会在「工具组算不算工具」
 * 这类边界上分叉。
 */
function isReasoningProcessItem(
  item: ExecutionProcessItem,
): item is Extract<ExecutionProcessItem, { type: 'reasoning' }> {
  return item.type === 'reasoning';
}

function AssistantPartsContent({
  message,
  options,
}: {
  message: ChatMessage;
  options?: ChatToolRenderOptions;
}) {
  // 等待回答的提问工具在流内不产出条目（唯一入口是 composer 上方的专属面板），
  // 先在数据层剔除：既避免它参与分组 / 高度估算，也让「只剩这一个工具」的消息
  // 能走到下面的空内容短路（否则会留下一个空的 `assistant-rich-content` 空壳）。
  // 判据与 `renderToolCallContent` 共用同一纯函数（幂等，重复判定无副作用）。
  const parts = (message.parts ?? []).filter(
    (part) =>
      part.type !== 'tool' ||
      !shouldSuppressQuestionToolCall({
        toolName: part.toolName,
        isError: part.isError,
        output: part.output,
        status: part.status,
      }),
  );
  const streaming = options?.streaming === true;
  const showReasoningBlock = useDisplayPreferencesStore((s) => s.showReasoningBlock);
  // 空壳短路需要与 `ExecutionTraceSection` 同源判定「这一档会不会把过程段整个隐掉」。
  const executionTraceMode = useDisplayPreferencesStore((s) => s.executionTraceMode);
  const executionTraceCompactStats = useDisplayPreferencesStore(
    (s) => s.executionTraceCompactStats,
  );
  const reasoningParts = parts.filter(
    (part): part is ChatReasoningPart => part.type === 'reasoning',
  );
  const totalReasoning = reasoningParts.length;
  const reasoningEndedFlags = message.reasoningBlocksEndedFlags;
  const reasoningDurations = message.reasoningBlocksDurationsMs;
  const reasoningFlagsMatchParts = reasoningEndedFlags?.length === totalReasoning;
  const reasoningDurationsMatchParts = reasoningDurations?.length === totalReasoning;
  // 展示层投影：把一条消息内的多个思考块合并为单个展示块，只在首个思考块位置渲染。
  // 这里只派生新数组，不修改 message.parts / reasoningBlocksEndedFlags / reasoningBlocksDurationsMs。
  const mergedReasoning = mergeReasoningDisplayBlocks(
    reasoningParts.map((part, index) => {
      // Default to "ended" when no streaming flag list is supplied
      // (i.e. message is finalized / loaded from history). While
      // streaming, prefer the per-block flag, then fall back to
      // segment-level endedAt set by `markStreamingReasoningSegmentEnded`.
      const ended = reasoningFlagsMatchParts
        ? reasoningEndedFlags[index] === true
        : !streaming || part.endedAt !== undefined;
      const rawDuration = reasoningDurationsMatchParts ? reasoningDurations?.[index] : undefined;
      const persistedDuration =
        typeof part.startedAt === 'number' &&
        typeof part.endedAt === 'number' &&
        part.endedAt >= part.startedAt
          ? part.endedAt - part.startedAt
          : undefined;
      const durationMs =
        typeof rawDuration === 'number' && rawDuration >= 0 ? rawDuration : persistedDuration;
      return { id: part.id, text: part.text, ended, durationMs };
    }),
  );
  const hasActiveToolCall = parts.some(
    (part): part is ChatToolPart =>
      part.type === 'tool' && (part.status === 'running' || part.status === 'paused'),
  );
  const hasAssistantText = parts.some(
    (part) => part.type === 'text' && part.text.trim().length > 0,
  );

  // 将 parts 转换为支持分组的渲染序列，连续的 tool parts 会被合并。
  // 去手写 memo，交由编译器自动 memoize（保留 useMemo 会让编译器报
  // 「Existing memoization could not be preserved」而放弃优化整个组件）。
  const groupedParts = groupMessageParts(parts);

  // 一条消息可能被拆成多个文本段（text → tool → text）。光标只交给**最后一个
  // 非空文本段**：工具卡不绘制光标，而推理块仅在没有正文时才绘制（见
  // `shouldStreamLocalReasoningBlock` 的 `hasAssistantText` 分支），因此这样
  // 恰好只有一个光标，且存在正文时不会退化为零。若给每个文本段都画，就会同时
  // 出现多个闪烁光标。
  //
  // 段聚合在分组**之后**：工具分组是段内的事，先分组合再聚段，折叠头的计数
  // 才与展开后看到的一致。
  const rawSegments = groupExecutionSegments(groupedParts);
  // 紧凑统计行：一条消息只留一行统计摘要——把多个过程段收敛到首个过程段位置。
  // 只在**有折叠头**的档位收敛：`never-collapse` 会平铺过程项（搬移会打乱过程与
  // 正文的真实顺序）；`minimal`（简洁）不收敛——它的口径是「一段过程一行、正文
  // 过渡语各自成行」，把整轮并成一行恰好抹掉了过渡语的分界。
  const segments =
    executionTraceCompactStats &&
    executionTraceMode !== 'minimal' &&
    executionTraceMode !== 'never-collapse'
      ? mergeProcessSegmentsForCompactStats(rawSegments)
      : rawSegments;
  let activeTextSegmentKey: string | null = null;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment?.kind === 'text' && segment.part.text.trim().length > 0) {
      activeTextSegmentKey = segment.key;
      break;
    }
  }

  // 管理简化思考过程的展开/收起状态
  const [expandedReasoningIds, setExpandedReasoningIds] = useState<Set<string>>(new Set());

  const toggleReasoning = (id: string) => {
    setExpandedReasoningIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  // 过滤后全空（典型：这条消息只有一次尚未回答的提问调用）时不要留下一个
  // 空的 `assistant-rich-content` 空壳——专属提问面板在 composer 上方独立渲染。
  if (parts.length === 0 && !message.modifiedFilesSummary) {
    return null;
  }

  /**
   * 空壳短路：一条消息既没有段、也没有文件变更卡时，不留 `assistant-rich-content`
   * 空壳（典型：只有一次尚未回答的提问调用，那条已在数据层被剔除）。
   *
   * 「简洁」档不再参与这条判定：它现在把过程段折成一行摘要渲染出来（见
   * `use-execution-trace-collapse`），纯工具 / 纯思考轮不再是空白消息，所以
   * 「段存在 = 有可见内容」对所有档位都成立。
   */
  if (segments.length === 0 && !message.modifiedFilesSummary) {
    return null;
  }

  // 单个过程项的渲染。原先是 `groupedParts.map` 的回调体；抽出来是因为正文段与
  // 过程段现在走两条路径：过程段整体交给 `ExecutionTraceSection` 折叠（它自己
  // 用 `Fragment key` 包每一项，因此这里不再各自带 key）。
  const renderProcessItem = (item: ExecutionProcessItem): React.ReactNode => {
    if (item.type === 'reasoning') {
      const part = item.part;
      // 展示层合并：同一条消息的所有思考块只在首个思考块位置渲染。
      if (!mergedReasoning || part.id !== mergedReasoning.id) {
        return null;
      }
      if (!showReasoningBlock) {
        if (options?.presentationMode === 'team') {
          return null;
        }
        return (
          <HiddenReasoningNotice
            index={0}
            streaming={streaming}
            total={1}
            content={mergedReasoning.text}
            onToggle={() => toggleReasoning(mergedReasoning.id)}
            expanded={expandedReasoningIds.has(mergedReasoning.id)}
          />
        );
      }
      return (
        <AssistantReasoningBlock
          content={mergedReasoning.text}
          durationMs={mergedReasoning.durationMs}
          ended={mergedReasoning.ended}
          index={0}
          messageStreaming={streaming}
          renderBody={renderReasoningRichBody}
          streaming={shouldStreamLocalReasoningBlock({
            ended: mergedReasoning.ended,
            hasActiveToolCall,
            hasAssistantText,
            index: 0,
            streaming,
            total: 1,
          })}
          total={1}
        />
      );
    }
    if (item.type === 'tool-group') {
      // 分组的工具调用，渲染为可展开的 pill
      return (
        <GroupedToolCallPill
          groupKey={item.groupKey}
          toolName={item.toolName}
          calls={item.calls.map((tp) => ({
            toolCallId: tp.toolCallId,
            toolName: tp.toolName,
            input: tp.input,
            output: tp.output,
            fileDiffs: tp.fileDiffs,
            isError: tp.isError,
            kind: tp.kind,
            status: tp.status,
            durationMs: tp.durationMs,
            pendingPermissionRequestId: tp.pendingPermissionRequestId,
            resumedAfterApproval: tp.resumedAfterApproval,
          }))}
        />
      );
    }
    if (item.type === 'tool-single') {
      const part = item.part;
      return renderToolCallContent({
        reactKey: part.id,
        attachments: part.attachments,
        fileDiffs: part.fileDiffs,
        kind: part.kind,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        toolInput: part.input,
        output: part.output,
        isError: part.isError,
        onOpenChildSession: options?.onOpenChildSession,
        pendingPermissionRequestId: part.pendingPermissionRequestId,
        approvalActions:
          part.pendingPermissionRequestId && options?.resolveInlinePermissionActions
            ? options.resolveInlinePermissionActions(part.pendingPermissionRequestId)
            : undefined,
        durationMs: part.durationMs,
        resumedAfterApproval: part.resumedAfterApproval,
        selectedChildSessionId: options?.selectedChildSessionId,
        status: part.status,
        taskRuntimeLookup: options?.taskRuntimeLookup,
        sessionId: options?.sessionId,
      });
    }
    if (item.type === 'event') {
      const part = item.part;
      // 压缩事件使用专门的 UICompaction 卡片渲染，而非通用事件行
      if (part.payload.kind === 'compaction') {
        const compactionCard = createCompactionCardContent({
          title: part.payload.title?.trim() || 'compact',
          summary: part.payload.message || '',
          trigger: 'automatic',
          phase:
            part.payload.status === 'running'
              ? 'started'
              : part.payload.status === 'error'
                ? 'failed'
                : 'completed',
        });
        try {
          return (
            <GenerativeUIRenderer message={JSON.parse(compactionCard) as GenerativeUIMessage} />
          );
        } catch {
          // Fall through to AssistantEventRow if parsing fails
        }
      }
      return <AssistantEventRow payload={part.payload} />;
    }
    return null;
  };

  /**
   * 「简洁」档展开体的一层聚合：连续同类再聚一次（见 `groupProcessItemsIntoRuns`）。
   *
   * 只有思考 run 需要新画法 —— 连续的几段思考聚成一行「思考 · 耗时」，点开才逐段铺
   * 正文。工具 / 事件 run 仍逐项交给 `renderProcessItem`：工具卡 / 工具组 pill 本身
   * 就是一行折叠头，再套一层只会让人多点一次。
   *
   * 思考正文用 `renderReasoningRichBody` 直接铺开，不复用 `AssistantReasoningBlock`：
   * 后者自带折叠头与预览行，套在「思考」行下面就是第三层折叠。
   */
  const renderProcessRun = (run: ExecutionProcessRun): React.ReactNode => {
    if (run.kind !== 'thought') {
      return run.items.map((item) => (
        <Fragment key={resolveExecutionProcessItemKey(item)}>{renderProcessItem(item)}</Fragment>
      ));
    }
    return (
      <ThoughtRunRow
        items={run.items.filter(isReasoningProcessItem)}
        renderText={(part) => renderReasoningRichBody(part.text, false)}
        streaming={streaming}
      />
    );
  };

  return (
    <div className="assistant-rich-content" style={{ minWidth: 0, gap: 4 }}>
      {segments.map((segment) => {
        if (segment.kind === 'text') {
          return (
            <AssistantRichContentBody
              key={segment.key}
              content={segment.part.text}
              streaming={streaming}
              streamingCaret={streaming && segment.key === activeTextSegmentKey}
              messageId={message.id}
            />
          );
        }
        return (
          <ExecutionTraceSection
            key={segment.key}
            items={segment.items}
            collapsible={segment.collapsible}
            turnActive={options?.turnActive === true}
            renderItem={(item) => renderProcessItem(item)}
            renderRun={renderProcessRun}
          />
        );
      })}
      {message.modifiedFilesSummary && (
        <ModifiedFilesSummaryCard summary={message.modifiedFilesSummary} />
      )}
    </div>
  );
}

/**
 * 把扁平 trace 的工具调用塔成 `ChatToolPart`（过程段聚合需要 part 形态）。
 *
 * trace 的 `toolCallId` 可能缺失（旧数据），用 `seed` 补一个稳定 id：段内 key
 * 与 React 重渲染的稳定性都依赖它。
 */
function toChatToolPart(call: AssistantTraceToolCall, seed: string): ChatToolPart {
  const callId = call.toolCallId ?? `trace-tool-${seed}`;
  return {
    id: callId,
    type: 'tool',
    toolCallId: callId,
    toolName: call.toolName,
    input: call.input,
    ...(call.kind ? { kind: call.kind } : {}),
    ...(call.output !== undefined ? { output: call.output } : {}),
    ...(call.fileDiffs !== undefined ? { fileDiffs: call.fileDiffs } : {}),
    ...(call.isError !== undefined ? { isError: call.isError } : {}),
    ...(call.status ? { status: call.status } : {}),
    ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
    ...(call.pendingPermissionRequestId
      ? { pendingPermissionRequestId: call.pendingPermissionRequestId }
      : {}),
    ...(call.resumedAfterApproval !== undefined
      ? { resumedAfterApproval: call.resumedAfterApproval }
      : {}),
  };
}

function AssistantTraceContent({
  messageId,
  onOpenChildSession,
  payload,
  presentationMode = 'chat',
  reasoningBlocksEndedFlags,
  reasoningBlocksDurationsMs,
  resolveInlinePermissionActions,
  selectedChildSessionId,
  sessionId,
  streaming = false,
  taskRuntimeLookup,
  turnActive = false,
}: {
  messageId?: string;
  onOpenChildSession?: (sessionId: string) => void;
  payload: AssistantTracePayload;
  presentationMode?: 'chat' | 'team';
  reasoningBlocksEndedFlags?: boolean[];
  reasoningBlocksDurationsMs?: number[];
  resolveInlinePermissionActions?: ChatToolRenderOptions['resolveInlinePermissionActions'];
  selectedChildSessionId?: string | null;
  /** 当前消息所属会话 id（透给工具卡，供文件变更卡按需加载完整快照）。 */
  sessionId?: string | undefined;
  streaming?: boolean;
  taskRuntimeLookup?: TaskToolRuntimeLookup;
  /** 该消息所属回合是否仍在进行（见 `ChatToolRenderOptions.turnActive`）。 */
  turnActive?: boolean;
}) {
  const hasActiveToolCall = payload.toolCalls.some(
    (toolCall) => toolCall.status === 'running' || toolCall.status === 'paused',
  );
  const hasAssistantText = payload.text.trim().length > 0;
  const showReasoningBlockStreaming = useDisplayPreferencesStore((s) => s.showReasoningBlock);

  // 管理简化思考过程的展开/收起状态
  const [expandedReasoningIds, setExpandedReasoningIds] = useState<Set<string>>(new Set());

  const toggleReasoning = (id: string) => {
    setExpandedReasoningIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const reasoningBlocks = payload.reasoningBlocks ?? [];
  // 逐块的展示态：既喂给合并块（非「简洁」档的渲染与摘要兜底），也直接构成
  // 「简洁」档 run 层的思考项（见下方 processItems）—— 该档展开后要逐段铺正文，
  // 只剩一个合并块就看不到分段了。
  const reasoningDisplayBlocks = reasoningBlocks.map((reasoning, index) => {
    // Default: when no explicit ended-flag list is supplied (i.e. the
    // message is finalized / loaded from history), treat every reasoning
    // block as ended. While streaming, use the per-block flag from the
    // upstream `thinking_end` event.
    const ended = reasoningBlocksEndedFlags
      ? reasoningBlocksEndedFlags[index] === true
      : !streaming;
    const rawDuration = reasoningBlocksDurationsMs?.[index];
    const persistedTiming = payload.reasoningBlocksTimings?.[index];
    const persistedDuration =
      persistedTiming &&
      typeof persistedTiming.startedAt === 'number' &&
      typeof persistedTiming.endedAt === 'number' &&
      persistedTiming.endedAt >= persistedTiming.startedAt
        ? persistedTiming.endedAt - persistedTiming.startedAt
        : undefined;
    const durationMs =
      typeof rawDuration === 'number' && rawDuration >= 0
        ? rawDuration
        : typeof persistedDuration === 'number'
          ? persistedDuration
          : undefined;
    return {
      id: `reasoning-${index}`,
      text: reasoning,
      startedAt: persistedTiming?.startedAt,
      endedAt: persistedTiming?.endedAt,
      ended,
      durationMs,
    };
  });
  // 展示层投影：把 payload 中的多个思考块合并为单个展示块，只派生新数组，不修改 payload。
  const mergedReasoning = mergeReasoningDisplayBlocks(reasoningDisplayBlocks);

  // trace 路径只有「思考 / 工具 / 正文」三段扁平信息，没有逐分片位置。
  // 过程项按「思考 → 工具」构造；正文单独渲染在最后（见下方注释）。
  // 思考项**逐块**（而不是一个合并项）：非「简洁」档的渲染只画合并块（见
  // `renderProcessItem` 的 `part.id !== mergedReasoning.id` 短路），摘要取逐块
  // 时长之和 —— 与合并块的 `durationMs` 相等（`mergeReasoningDisplayBlocks` 的
  // 全知分支就是求和），所以逐块化不改变摘要数字；而「简洁」档的 run 层要靠这些
  // 块逐段铺正文。
  //
  // 两个前提：块数与合并块一致（没有空块被丢弃）、且每块都带时长。任一不满足就
  // 退回单个合并项，保持原有的摘要兜底（缺时长时只写「思考」不写秒数）。
  const processItems: ExecutionProcessItem[] = [];
  const canEmitPerBlockReasoning =
    reasoningDisplayBlocks.length > 0 &&
    reasoningDisplayBlocks.every(
      (block) => block.text.trim().length > 0 && typeof block.durationMs === 'number',
    );
  if (canEmitPerBlockReasoning) {
    for (const block of reasoningDisplayBlocks) {
      const durationMs = block.durationMs;
      if (typeof durationMs !== 'number') continue;
      processItems.push({
        type: 'reasoning',
        part: {
          id: block.id,
          type: 'reasoning',
          text: block.text,
          // trace 只带每块时长、没有逐块起止；补成 [0, duration] 让摘要与 run 行显示秒数
          startedAt: 0,
          endedAt: durationMs,
        },
      });
    }
  } else if (mergedReasoning !== null) {
    processItems.push({
      type: 'reasoning',
      part: {
        id: mergedReasoning.id,
        type: 'reasoning',
        text: mergedReasoning.text,
        // trace 只带总时长、没有逐块起止；补成 [0, duration] 让折叠摘要能显示秒数
        ...(typeof mergedReasoning.durationMs === 'number'
          ? { startedAt: 0, endedAt: mergedReasoning.durationMs }
          : {}),
      },
    });
  }
  for (const entry of groupConsecutiveTools(payload.toolCalls)) {
    if (entry.kind === 'group') {
      processItems.push({
        type: 'tool-group',
        groupKey: entry.groupKey,
        toolName: entry.toolName,
        calls: entry.calls.map((call, index) =>
          toChatToolPart(call, `${entry.startIndex}-${index}`),
        ),
        startIndex: entry.startIndex,
      });
      continue;
    }
    processItems.push({
      type: 'tool-single',
      part: toChatToolPart(entry.call, `${entry.index}`),
    });
  }

  const renderProcessItem = (item: ExecutionProcessItem): React.ReactNode => {
    if (item.type === 'reasoning') {
      const part = item.part;
      if (!mergedReasoning || part.id !== mergedReasoning.id) {
        return null;
      }
      if (showReasoningBlockStreaming) {
        return (
          <AssistantReasoningBlock
            content={mergedReasoning.text}
            durationMs={mergedReasoning.durationMs}
            ended={mergedReasoning.ended}
            index={0}
            messageStreaming={streaming}
            renderBody={renderReasoningRichBody}
            streaming={shouldStreamLocalReasoningBlock({
              ended: mergedReasoning.ended,
              hasActiveToolCall,
              hasAssistantText,
              index: 0,
              streaming,
              total: 1,
            })}
            total={1}
          />
        );
      }
      if (presentationMode === 'team') {
        return null;
      }
      return (
        <HiddenReasoningNotice
          index={0}
          streaming={streaming}
          total={1}
          content={mergedReasoning.text}
          onToggle={() => toggleReasoning(mergedReasoning.id)}
          expanded={expandedReasoningIds.has(mergedReasoning.id)}
        />
      );
    }
    if (item.type === 'tool-group') {
      return (
        <GroupedToolCallPill groupKey={item.groupKey} toolName={item.toolName} calls={item.calls} />
      );
    }
    if (item.type === 'tool-single') {
      const part = item.part;
      return renderToolCallContent({
        reactKey: part.id,
        kind: part.kind,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        toolInput: part.input,
        output: part.output,
        fileDiffs: part.fileDiffs,
        isError: part.isError,
        onOpenChildSession,
        pendingPermissionRequestId: part.pendingPermissionRequestId,
        approvalActions:
          part.pendingPermissionRequestId && resolveInlinePermissionActions
            ? resolveInlinePermissionActions(part.pendingPermissionRequestId)
            : undefined,
        durationMs: part.durationMs,
        resumedAfterApproval: part.resumedAfterApproval,
        selectedChildSessionId,
        status: part.status,
        taskRuntimeLookup,
        sessionId,
      });
    }
    return null;
  };

  /**
   * 空壳短路：与 `AssistantPartsContent` 同一口径 —— 有过程项就有可见内容（「简洁」档
   * 也会渲染一行组头），所以只有「无过程项、无正文、无文件变更卡」才整条不渲染。
   */
  if (processItems.length === 0 && payload.text.length === 0 && !payload.modifiedFilesSummary) {
    return null;
  }

  return (
    <div className="assistant-rich-content" style={{ minWidth: 0, gap: 4 }}>
      {processItems.length > 0 && (
        <ExecutionTraceSection
          items={processItems}
          collapsible={processItems.length >= 2}
          turnActive={turnActive}
          renderItem={(item) => renderProcessItem(item)}
          renderRun={(run) =>
            run.kind === 'thought' ? (
              <ThoughtRunRow
                items={run.items.filter(isReasoningProcessItem)}
                renderText={(part) => renderReasoningRichBody(part.text, false)}
                streaming={streaming}
              />
            ) : (
              run.items.map((item) => (
                <Fragment key={resolveExecutionProcessItemKey(item)}>
                  {renderProcessItem(item)}
                </Fragment>
              ))
            )
          }
        />
      )}
      {/* 正文排在工具卡**之后**：一轮里模型通常先跑工具、最后才写总结（收尾轮
          `tool_use → … → text`）。扁平 trace 没有段序信息，只能按「先执行、后总结」
          重建；正文放在工具卡之前会把总结顶到上面，与真实顺序整块颠倒——而运行中
          走 parts 路径（`AssistantPartsContent`，按 wire 顺序）是对的，于是同一条
          消息「运行中正确、刷新后颠倒」。这与 `partsFromAssistantTrace` 是同一语义，
          两条路径不得再分叉。 */}
      {payload.text.length > 0 && (
        <AssistantRichContentBody
          content={payload.text}
          streaming={streaming}
          messageId={messageId}
        />
      )}
      {payload.modifiedFilesSummary && (
        <ModifiedFilesSummaryCard summary={payload.modifiedFilesSummary} />
      )}
    </div>
  );
}

function HiddenReasoningNotice({
  index,
  streaming,
  total,
  content,
  onToggle,
  expanded,
}: {
  index: number;
  streaming: boolean;
  total: number;
  content: string;
  onToggle: () => void;
  expanded: boolean;
}) {
  const label = total > 1 ? `思考过程 ${index + 1}` : '思考过程';
  // 折叠态与工具行同构：**一行**里既有标题也有信息。此前只有「思考过程」四个字
  // 独占一行，夹在工具行之间像一条空行（用户口径）。右侧补的是思考内容的
  // 「最新一句」——收起时也能看出模型想到哪儿了，而不是必须点开。
  // 展开态不再重复这句预览：正文就在下面，重复一遍等于同一句话出现两次。
  const previewLine = expanded ? '' : resolveReasoningPreviewLine(content);

  return (
    <div className="assistant-reasoning-notice-wrap">
      <button
        type="button"
        onClick={onToggle}
        aria-label={label}
        aria-expanded={expanded}
        className="assistant-reasoning-notice"
      >
        <span className="assistant-reasoning-notice-label">{label}</span>
        {previewLine.length > 0 && (
          <span className="assistant-reasoning-notice-preview" title={previewLine}>
            {previewLine}
          </span>
        )}
        {streaming && <span className="assistant-reasoning-notice-status">生成中</span>}
      </button>
      {expanded && content && (
        <div
          className="assistant-reasoning-block"
          data-streaming="false"
          style={{ marginTop: 8, marginBottom: 0 }}
        >
          {/* 展开态与主思考块共用同一份窗口样式：高度上限 `REASONING_EXPANDED_MAX_HEIGHT`
              不变、块内滚动回看更早的思考。缺了这层限高，点开「思考过程」就会把整条消息
              撑成好几屏（且没有块内滚动），与「显示推理过程」时的展开态完全不一致。 */}
          <div className="assistant-reasoning-body" style={createReasoningExpandedBodyStyle()}>
            {/* 思考占位展开后的正文由标题按钮控制折叠，不再叠加消息级「展开全部」，
                内部的围栏块也不再自折叠 */}
            <FoldDisabledContext value={true}>
              <AssistantRichContentBody content={content} foldMode="disabled" streaming={false} />
            </FoldDisabledContext>
          </div>
        </div>
      )}
    </div>
  );
}

function AssistantRichContent({
  content,
  streaming = false,
  messageId,
}: {
  content: string;
  streaming?: boolean;
  messageId?: string;
}) {
  return (
    <div className="assistant-rich-content">
      <AssistantRichContentBody content={content} streaming={streaming} messageId={messageId} />
    </div>
  );
}

// Stable module-level reference for AssistantReasoningBlock.renderBody.
// Must be defined AFTER AssistantRichContentBody to avoid TDZ when read.
// React components reference it at render time (post module-eval), so safe.
// eslint-disable-next-line @typescript-eslint/no-use-before-define
const renderReasoningRichBody = (reasoningContent: string, isStreaming: boolean) => (
  // eslint-disable-next-line @typescript-eslint/no-use-before-define
  // foldMode="disabled"：思考块自带 展开/收起，内部不再叠加消息级「展开全部」折叠。
  // FoldDisabledContext：思考块内部的围栏块（代码 / Markdown 预览 / ```thinking）
  // 同样不再自折叠——"展开思考"就等于看到全部思考内容，避免二级「展开全部 N 行」。
  <FoldDisabledContext value={true}>
    <AssistantRichContentBody
      content={reasoningContent}
      foldMode="disabled"
      streaming={isStreaming}
    />
  </FoldDisabledContext>
);

/**
 * 尝试把正文解析成 compaction 卡片（不是该形态 / 解析失败时返回 null）。
 *
 * 必须留在模块级：`try/catch` 内的值块（条件 / 逻辑 / 可选链）会让 React Compiler
 * 报 "Support value blocks ... within a try/catch statement"（去掉 `?.` 也仍是同一
 * 诊断，只是换个说法）并放弃优化调用方组件——实测 `AssistantRichContentBody` 因此
 * 脱靶。模块级普通函数不在编译器检查范围内，语义逐字不变：同一份解析、同样
 * 「失败即跳过」。
 */
function tryCreateCompactionCard(content: string): string | null {
  try {
    const parsed = JSON.parse(content) as { type?: string; payload?: Record<string, unknown> };
    const parsedType = parsed?.type;
    const parsedPayload = parsed.payload;
    if (parsedPayload && parsedType === 'assistant_event' && parsedPayload.kind === 'compaction') {
      return createCompactionCardContent({
        title: (parsedPayload['title'] as string)?.trim() || 'compact',
        summary: (parsedPayload['message'] as string) || '',
        trigger: 'automatic',
        phase:
          parsedPayload['status'] === 'running'
            ? 'started'
            : parsedPayload['status'] === 'error'
              ? 'failed'
              : 'completed',
      });
    }
  } catch {
    return null;
  }
  return null;
}

function AssistantRichContentBody({
  content,
  foldMode = 'auto',
  streaming = false,
  streamingCaret = streaming,
  messageId,
}: {
  content: string;
  /**
   * 消息级折叠策略（`CollapsibleAssistantContent`，长正文裁到 ~60vh + 「展开全部 · N 字符」）。
   * - `auto`：默认，按长度阈值决定是否折叠。
   * - `disabled`：该正文自带折叠控件（思考块 / 思考占位），不再叠加消息级折叠——
   *   否则用户点开思考后还要再点一次「展开全部」，同一内容出现两层折叠提示，
   *   且第二层仍把内容裁到 60vh，"展开"名不副实。
   */
  foldMode?: 'auto' | 'disabled';
  streaming?: boolean;
  /**
   * 是否在该 body 上绘制流式光标（`data-streaming`），默认为 `streaming`。
   * 一条消息可能拆成多个文本段（如 text → tool → text），调用方应只把最后一个
   * 非空文本段置为 true；若每个文本段都置 true，会同时出现多个闪烁光标。
   */
  streamingCaret?: boolean;
  messageId?: string;
}) {
  if (streaming && content.trim().length === 0) {
    return <AssistantPendingBubble />;
  }

  if (looksLikeAssistantErrorContent(content)) {
    return <AssistantErrorContent content={content} />;
  }

  // JSON 内容：先尝试解析为 incident 卡片，否则格式化为代码块
  if (!streaming && looksLikeJson(content)) {
    // 0. assistant_event + kind:'compaction' → 格式化的 compaction 卡片
    // 解析（含 try/catch）已下沉到模块级 `tryCreateCompactionCard`，见其注释。
    const compactionCard = tryCreateCompactionCard(content);
    if (compactionCard) {
      return <GenerativeUIRenderer message={JSON.parse(compactionCard) as GenerativeUIMessage} />;
    }

    // 1. 尝试解析为 incident JSON → 人类可读卡片
    const incident = tryParseIncidentJson(content);
    if (incident) {
      return (
        <div className="assistant-rich-content-body">
          <IncidentReadableCard data={incident} />
        </div>
      );
    }
    // 2. 其他 JSON → 格式化代码块
    const formatted = tryFormatJson(content);
    if (formatted !== content) {
      return (
        <div className="assistant-rich-content-body">
          <pre
            style={{
              margin: 0,
              padding: '10px 12px',
              borderRadius: 8,
              background: 'var(--bg-base)',
              border: '1px solid var(--border-subtle)',
              fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
              fontSize: 11.5,
              lineHeight: 1.6,
              color: 'var(--fg-default)',
              whiteSpace: 'pre',
              overflowX: 'auto',
            }}
          >
            {formatted}
          </pre>
        </div>
      );
    }
  }

  if (streaming) {
    return (
      <div
        className="assistant-rich-content-body"
        data-streaming={streamingCaret ? 'true' : undefined}
      >
        <React.Suspense fallback={<div className="chat-markdown-streaming">{content}</div>}>
          <StreamingMarkdownContent content={content} />
        </React.Suspense>
      </div>
    );
  }

  const markdownBody = (
    <React.Suspense fallback={<div className="chat-markdown-streaming">{content}</div>}>
      <MarkdownMessageContent content={content} />
    </React.Suspense>
  );

  return (
    <div className="assistant-rich-content-body">
      {foldMode === 'disabled' ? (
        markdownBody
      ) : (
        <CollapsibleAssistantContent content={content} messageId={messageId}>
          {markdownBody}
        </CollapsibleAssistantContent>
      )}
    </div>
  );
}

/**
 * 首 token 到达前的占位气泡——用户按下发送后看到的**第一条**助手侧反馈。
 *
 * 语义必须明确表达「消息已被接收」，因此文案是「已收到你的消息，正在处理」而不是
 * 含义模糊的「正在对话」：复杂任务下这一段可能长达数十秒（网关要构建系统提示词与
 * 工具面、拉起 MCP、再由上游产出首 token），用户需要先能确认「发出去了」，再能判断
 * 「还在动」。
 *
 * 计时起点即组件挂载时刻，等价于本轮请求发出（气泡只在首 token 之前存在，挂载与
 * 发送同帧发生，见 `startStandardChatStream`）。气泡自带的「停止生成」操作不受影响。
 */
function AssistantPendingBubble() {
  const prefersReducedMotion = usePrefersReducedMotion();
  // 服务端受理凭据（`run_accepted` 流事件）。只判断「有没有」，不比较时间戳：新一轮
  // 发送在 `startStandardChatStream` 复位，会话切换 / 流收尾 / 错误清理统一在
  // `resetStreamState()`，因此 null 就等价于「本轮还没被受理」，浏览器与服务端的
  // 时钟偏差也不影响判定。
  const serverAcceptedAt = useRunAcceptedStore((state) => state.acceptedAt);
  const [startedAt] = useState(() => Date.now());
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    const tick = () => setElapsedMs(Date.now() - startedAt);
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  const showElapsedHint = elapsedMs >= PENDING_WAIT_HINT_THRESHOLD_MS;

  return (
    <div
      data-testid="chat-streaming-placeholder"
      // 屏幕阅读器会在气泡出现、以及文案切到「服务端已接收」时各播报一次；走动的
      // 秒数标记为 aria-hidden，否则每秒都会触发一次播报。
      role="status"
      aria-live="polite"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 8,
        minHeight: 26,
        color: 'var(--fg-default)',
        animation: prefersReducedMotion ? undefined : 'fade-in 180ms ease-out',
      }}
    >
      <span
        style={{
          fontSize: 12,
          fontWeight: 600,
          letterSpacing: '0.01em',
          color: 'var(--fg-strong)',
        }}
      >
        {serverAcceptedAt === null
          ? '消息已发送，正在等待服务端接收'
          : '服务端已接收，正在准备上下文与工具'}
      </span>
      <span
        aria-hidden="true"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
        }}
      >
        {[0, 1, 2].map((index) => (
          <span
            key={index}
            style={{
              width: 5,
              height: 5,
              borderRadius: '50%',
              background: 'var(--accent)',
              opacity: 0.45,
              animation: prefersReducedMotion ? undefined : 'pulse 1.1s ease-in-out infinite',
              animationDelay: `${index * 140}ms`,
            }}
          />
        ))}
      </span>
      {showElapsedHint ? (
        <span
          aria-hidden="true"
          style={{
            fontSize: 11.5,
            color: 'var(--fg-muted)',
            // 等宽数字：秒数每秒跳动时不让气泡左右抖动。
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          已等待 {formatPendingWaitLabel(elapsedMs)}
        </span>
      ) : null}
    </div>
  );
}

function looksLikeStructuredJsonContent(content: string): boolean {
  const normalized = content.trim();
  if (!normalized.startsWith('{')) {
    return false;
  }

  return normalized.includes('"type"') || normalized.endsWith('}');
}

export type ResolveInlinePermissionActionsFn = (requestId: string) =>
  | {
      errorMessage?: string;
      helperMessage?: string;
      items: Array<{
        danger?: boolean;
        disabled?: boolean;
        hint?: string;
        id: string;
        label: string;
        onClick: () => void;
        primary?: boolean;
      }>;
      pendingLabel?: string;
      scopeLevels?: AlwaysScopeLevel[];
      selectedScopeCategory?: AlwaysScopeLevel['category'];
      selectedScopePattern?: string;
      onSelectScopeLevel?: (level: AlwaysScopeLevel) => void;
    }
  | undefined;

export { InlinePermissionQuickBar } from './inline-permission-quick-bar.js';
import { InlinePermissionQuickBar } from './inline-permission-quick-bar.js';

const COMPANION_FENCE_PATTERN = /```companion\n([\s\S]*?)```/;

function extractCompanionBlocks(
  content: string,
): { mainContent: string; companionContent: string } | null {
  const match = COMPANION_FENCE_PATTERN.exec(content);
  if (!match) {
    return null;
  }

  const companionContent = match[1]?.trim() ?? '';
  const mainContent = content.replace(match[0], '').trim();

  if (!companionContent) {
    return null;
  }

  return { mainContent, companionContent };
}

function CompanionInlineBlock({ content }: { content: string }) {
  return (
    <div
      style={{
        padding: '8px 12px',
        borderRadius: 10,
        border: '1px solid color-mix(in oklch, var(--accent) 20%, transparent)',
        background: 'color-mix(in oklch, var(--accent) 6%, var(--bg-overlay))',
        fontSize: 12,
        lineHeight: 1.5,
        color: 'color-mix(in oklch, var(--accent) 82%, var(--fg-on-accent) 18%)',
        display: 'flex',
        alignItems: 'flex-start',
        gap: 8,
      }}
    >
      <span style={{ fontSize: 14, flexShrink: 0, marginTop: -1 }}>◈</span>
      <span>{content}</span>
    </div>
  );
}
