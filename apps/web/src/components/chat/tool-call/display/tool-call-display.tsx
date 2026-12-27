import type { InputImageContent } from '@openAwork/shared';
import { shellToolTerminalId, useShellProgress } from '../../shell-progress.js';
import { isSubagentToolName } from '@openAwork/shared-ui';
import type { ToolCallCardProps } from '@openAwork/shared-ui';
import { BatchToolCallCard } from '../cards/batch-tool-call-card.js';
import { RunCodeToolCallCard } from '../cards/run-code-tool-call-card.js';
import { BlockToolCall } from './block-tool-call.js';
import { ComputerUseToolCard } from '../cards/computer-use-tool-card.js';
import { DesktopToolCard } from '../cards/desktop-tool-card.js';
import { isDesktopTool } from '../shared/desktop-tool-view.js';
import { GenerateImageToolCard } from '../cards/generate-image-tool-card.js';
import { ConvertMediaToolCard } from '../cards/convert-media-tool-card.js';
import { GenerateAudioToolCard } from '../cards/generate-audio-tool-card.js';
import { ExtractVideoFrameToolCard } from '../cards/extract-video-frame-tool-card.js';
import { InlineToolCall } from './inline-tool-call.js';
import { isInlineTool } from '../shared/inline-tool-set.js';
import { resolveMcpBuiltinBridge } from '../shared/mcp-builtin-alias.js';
import { resolveToolInvokeBridge } from '../shared/tool-invoke-alias.js';
import { isSearchToolName } from '../shared/web-helpers.js';
import { isToolInputPending } from '../shared/pending-tool-input.js';
import { shouldSuppressQuestionToolCall } from '../shared/question-tool-suppression.js';
import { ToolCallPendingCard } from './tool-call-pending-card.js';
import { WebSearchToolCallCard } from '../cards/web-search-tool-call-card.js';
import { TeamInstructionToolCard } from '../cards/team-instruction-tool-card.js';
import { isTeamInstructionToolName } from '../cards/team-instruction/view-model.js';

/* ── Router: pick inline vs block ── */

export interface ToolCallDisplayProps {
  approvalActions?: ToolCallCardProps['approvalActions'];
  toolName: string;
  input: Record<string, unknown>;
  output?: unknown;
  status?: ToolCallCardProps['status'];
  isError?: boolean;
  durationMs?: number;
  resumedAfterApproval?: boolean;
  kind?: ToolCallCardProps['kind'];
  toolCallId?: string;
  pendingPermissionRequestId?: string;
  /**
   * 嵌在 batch 子行展开区里渲染：外层行已经提供标题 / 状态 / 摘要，
   * 嵌套卡只渲染内容本体（block 卡隐藏 header，inline 卡隐藏整行）。
   */
  embedded?: boolean;
  /**
   * tool result 的图片附件通道（`StreamToolResultChunk.attachments`）。
   *
   * 目前只有 `computer_use` 消费它（最终截图不在 output 里）；其余卡片忽略。
   */
  attachments?: readonly InputImageContent[];
  fileDiffs?: unknown;
  /** 当前消息所属会话 id（可选，仅供文件变更卡按需加载完整快照）。 */
  sessionId?: string | undefined;
}

export function ToolCallDisplay(props: ToolCallDisplayProps) {
  const shellProgress = useShellProgress();
  // 提问工具在「等待回答」期间的唯一入口是 composer 上方的专属面板
  // （`InlineQuestionPanel`），消息流里再画一条工具条目会让同一件事出现两份，
  // 且必然产生「先工具调用、后跳成提问面板」的时序跳变。裁决与「结算后必须恢复
  // 可见」的理由见 `question-tool-suppression.ts`。必须放在下面
  // `isToolInputPending` 之前：骨架卡同样属于「流内工具条目」。
  if (
    shouldSuppressQuestionToolCall({
      toolName: props.toolName,
      isError: props.isError,
      output: props.output,
      status: props.status,
    })
  ) {
    return null;
  }
  // 流式入参还没收全（`tool_call_delta` 只到了半截 JSON）：此刻渲染真实卡片只会
  // 把原始格式铺给用户，等尾部的 `}` 到了又跳成正常内容。统一换成骨架占位，
  // 参数收全 / `tool_result` 到达后自动回落下面的真实卡片路由。
  if (
    isToolInputPending({
      input: props.input,
      isError: props.isError,
      output: props.output,
      status: props.status,
    })
  ) {
    return <ToolCallPendingCard embedded={props.embedded === true} toolName={props.toolName} />;
  }

  // `tool_invoke` 的呈报名仍是外层工具名（网关 `ToolResult.toolName` 取 `request.toolName`），
  // 但实际执行的是内层折叠工具。先解出内层三件套再走下面的卡片路由，否则
  // `tool_invoke({ tool: 'convert_media' })` / `generate_image` 这类折叠工具会永远落到
  // BlockToolCall 的通用字段表——专属卡片、图片预览与音视频播放器全部失效。
  // 解析不出来（非 tool_invoke / 入参未收全）时保持原 props，行为不变。
  const invokeBridge = resolveToolInvokeBridge(props.toolName, props.output, props.input);
  const toolName = invokeBridge?.toolName ?? props.toolName;
  const input = invokeBridge?.input ?? props.input;
  const output = invokeBridge?.output ?? props.output;
  const normalized = toolName.trim().toLowerCase();

  const terminalId = shellToolTerminalId(toolName, input, output);
  if (
    terminalId &&
    !props.pendingPermissionRequestId &&
    !props.approvalActions &&
    shellProgress?.knownIds.has(terminalId) &&
    !shellProgress.visibleIds.has(terminalId)
  ) {
    return null;
  }

  if (isSubagentToolName(normalized)) {
    return null; // Task tools handled separately by TaskToolInline
  }

  // 团队五层内置指令（reply_direct / route_to_orchestrate / submit_artifact /
  // dispatch_package / ...）走专属可视化卡片，不能落到 BlockToolCall 的通用
  // 字段表——它们的入参是结构化业务字段，输出是「一句确认 + data」。
  if (isTeamInstructionToolName(normalized)) {
    return (
      <TeamInstructionToolCard
        approvalActions={props.approvalActions}
        pendingPermissionRequestId={props.pendingPermissionRequestId}
        kind={props.kind}
        toolName={toolName}
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
        embedded={props.embedded === true}
      />
    );
  }

  // `run_code`（PTC）与 batch 是**两张卡**：batch 的主体是子调用行，run_code 的
  // 主体是代码结论（`result`）。把结论埋进通用输出里，用户得展开原始 JSON 才
  // 看得到模型真正的依据——那等于没做呈现。
  if (normalized === 'run_code') {
    return (
      <RunCodeToolCallCard
        approvalActions={props.approvalActions}
        kind={props.kind}
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
        sessionId={props.sessionId}
        toolCallId={props.toolCallId}
      />
    );
  }

  if (normalized === 'batch') {
    return (
      <BatchToolCallCard
        approvalActions={props.approvalActions}
        kind={props.kind}
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        sessionId={props.sessionId}
        renderToolCallDisplay={(p) => <ToolCallDisplay {...p} />}
      />
    );
  }

  if (normalized === 'generate_image') {
    return (
      <GenerateImageToolCard
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
      />
    );
  }

  if (normalized === 'convert_media') {
    return (
      <ConvertMediaToolCard
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
      />
    );
  }

  if (normalized === 'generate_audio') {
    return (
      <GenerateAudioToolCard
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
      />
    );
  }

  if (normalized === 'extract_video_frame') {
    return (
      <ExtractVideoFrameToolCard
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
      />
    );
  }

  // 搜索类工具走专属结果卡（`websearch` / `web_search` / `google_search`，以及
  // 归一化后的 MCP 通道 `mcp__open_websearch__search` / `mcp__websearch__web_search_exa`）。
  //
  // 为什么不能留在 `BlockToolCall` 的 web 分支：那个分支的主体是「一个 URL 的正文」，
  // 搜索的结果列表在它那里被渲染成不可点的 `<div>`——而「能点开搜到的链接」正是
  // 搜索这一步的全部价值。归一化必须在这里做（而不是卡片内部）：同一能力经 MCP
  // 通道调用时，工具名与载荷形态都不同，只有 `resolveMcpBuiltinBridge` 两者都掌握。
  const mcpBridge = resolveMcpBuiltinBridge(toolName, output, input);
  if (isSearchToolName(mcpBridge?.toolName ?? normalized)) {
    return (
      <WebSearchToolCallCard
        approvalActions={props.approvalActions}
        pendingPermissionRequestId={props.pendingPermissionRequestId}
        kind={props.kind}
        toolName={toolName}
        input={input}
        output={mcpBridge ? mcpBridge.output : output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
        embedded={props.embedded === true}
      />
    );
  }

  // computer_use 必须早于 isInlineTool 兜底：它不在 inline 名单里，但仍放在
  // 兜底之前，避免后续有人把它误加进 INLINE_TOOLS 后静默退化成一行的 pill。
  if (normalized === 'computer_use') {
    return (
      <ComputerUseToolCard
        approvalActions={props.approvalActions}
        attachments={props.attachments}
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
        kind={props.kind}
        pendingPermissionRequestId={props.pendingPermissionRequestId}
      />
    );
  }

  // 桌面 / 浏览器自动化：动作语义在入参里，通用输出只能给出 `{ok:true}` 的字段表，
  // 因此单独成卡（动作 + 目标 + 截图 + 读取类动作的真实返回）。
  if (isDesktopTool(normalized)) {
    return (
      <DesktopToolCard
        approvalActions={props.approvalActions}
        pendingPermissionRequestId={props.pendingPermissionRequestId}
        kind={props.kind}
        toolName={toolName}
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        durationMs={props.durationMs}
      />
    );
  }

  if (isInlineTool(toolName)) {
    return (
      <InlineToolCall
        approvalActions={props.approvalActions}
        pendingPermissionRequestId={props.pendingPermissionRequestId}
        kind={props.kind}
        toolName={toolName}
        input={input}
        output={output}
        status={props.status}
        isError={props.isError}
        embedded={props.embedded === true}
        sessionId={props.sessionId}
      />
    );
  }

  return (
    <BlockToolCall
      fileDiffs={props.fileDiffs}
      approvalActions={props.approvalActions}
      pendingPermissionRequestId={props.pendingPermissionRequestId}
      kind={props.kind}
      toolName={toolName}
      input={input}
      output={output}
      status={props.status}
      isError={props.isError}
      durationMs={props.durationMs}
      embedded={props.embedded === true}
      sessionId={props.sessionId}
    />
  );
}
