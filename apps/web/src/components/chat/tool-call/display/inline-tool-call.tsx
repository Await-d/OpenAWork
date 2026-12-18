import { resolveToolVisualStatus, type ToolCallCardProps } from '@openAwork/shared-ui';
import { useMemo, type KeyboardEvent } from 'react';
import { useToolExpandDefault } from '../../../../stores/settings/use-tool-expand-default.js';
import { useToolCallExpandState } from '../shared/use-tool-call-expand-state.js';
import { ToolIcon } from './tool-icon';
import { colorizeSummary, getToolCategory } from '../shared/colorize-summary.js';
import { extractErrorSummary } from '../shared/extract-error-summary.js';
import { resolveMcpBuiltinToolName, unwrapMcpPayload } from '../shared/mcp-builtin-alias.js';
import { buildLspInlineSummary } from '../shared/lsp-summary.js';
import {
  toolCallSummary,
  toolDisplayName,
  ToolCallStatus,
} from '../shared/tool-call-presentation.js';
import { ToolApprovalActions } from '../shared/tool-approval-actions.js';
import {
  extractTodosFromOutput,
  type TodoLikeItem,
  TodoListPreview,
} from '../previews/todo-list-preview.js';
import { ToolInputPreview } from '../io/tool-input-preview.js';
import { resolveToolInputSection } from '../shared/tool-input-fields.js';
import { ToolOutputPreview } from '../io/tool-output-preview.js';
import { ToolCardExpansionProvider } from '../shared/tool-card-expansion.js';
import { extractSkillContent } from '../previews/skill-content-preview.js';
import { ExpandableOutput } from '../shared/expandable-output.js';

/* ── InlineToolCall ── */

export function InlineToolCall({
  approvalActions,
  pendingPermissionRequestId,
  kind,
  toolName,
  input,
  output,
  status,
  isError,
  embedded = false,
  sessionId,
}: {
  approvalActions?: ToolCallCardProps['approvalActions'];
  pendingPermissionRequestId?: string;
  kind?: ToolCallCardProps['kind'];
  toolName: string;
  input: Record<string, unknown>;
  output?: unknown;
  status?: ToolCallCardProps['status'];
  isError?: boolean;
  /**
   * 嵌在 batch 子行展开区里渲染：外层行已提供工具名 / 摘要 / 状态，
   * 这里隐藏整行 header，只渲染输出本体（入参不展示——用户口径：入参不重要）。
   */
  embedded?: boolean;
  /** 当前消息所属会话 id（仅供文件变更卡按需加载完整快照，可选）。 */
  sessionId?: string | undefined;
}) {
  const normalized = toolName.trim().toLowerCase();
  const visualState = resolveToolVisualStatus({
    defaultStatus: 'running',
    isError,
    output,
    status,
  });

  // LSP tools 仍以单行摘要为主（位置 + 状态，见 `shared/lsp-summary.ts`），但展开
  // 能力必须保留：摘要只说「0 个引用」「诊断 3 个问题」时，用户需要能点开看到
  // 具体位置与诊断内容，否则这条调用等于不可查证。
  //
  // 虚拟 LSP MCP（`mcp__lsp__find_references`）映射回内置名 `lsp_find_references`，
  // 这样位置描述与状态汇总直接复用同一套纯函数，不会出现两套文案口径。
  const builtinToolName = resolveMcpBuiltinToolName(toolName, input);
  const lspToolName = builtinToolName ?? toolName;
  const isLsp = lspToolName.trim().toLowerCase().startsWith('lsp_');

  const summary = useMemo(() => {
    if (isLsp) {
      // MCP 通道的 output 是 `{ content: [{ type: 'text', text }] }` 包装，摘要函数
      // 认的是内层载荷（`path:line:col` 文本 / 诊断 map），否则只会显示「✓ 完成」。
      const lspOutput = builtinToolName ? unwrapMcpPayload(output) : output;
      return buildLspInlineSummary({
        toolName: lspToolName,
        input,
        output: lspOutput,
        visualState,
        ...(isError !== undefined ? { isError } : {}),
      });
    }
    return toolCallSummary(toolName, input, output, visualState);
  }, [isLsp, builtinToolName, lspToolName, toolName, input, output, visualState, isError]);

  // 所有 inline 工具都可展开，保证用户总能查看原始入参与输出。LSP 也不例外：
  // 摘要里的位置与状态只是入口，真正的定义 / 引用 / 诊断内容在展开体里。
  const hasInput = Object.keys(input).length > 0;
  const hasOutput = output !== undefined;
  const canExpand = hasInput || hasOutput;
  const shouldExpandByDefault = useToolExpandDefault()(toolName);
  // 瞬时槽固定 `false`：本卡没有「必须立刻可见」的瞬时理由——运行中的进度由卡内
  // 常驻区（实时行 / 进度条 / 状态行）承担，不需要为它把整卡撑开。
  //
  // 曾经写成 `shouldAutoExpand: shouldExpandByDefault`：在 `useToolCallExpandState`
  // 的语义下两者恒等，行为等价于 `false`，却把偏好伪装成「瞬时原因」——
  // `canExpand` 从 false→true（流式里 output 到货）会走「强制展开」分支，把用户
  // 刚手动折叠的卡片弹回去。形态的唯一来源是 `shouldExpandByDefault`。
  const [expanded, toggleExpanded] = useToolCallExpandState({
    canExpand,
    shouldAutoExpand: false,
    shouldExpandByDefault,
  });

  // Surface a short red error line in the header on failure so users
  // see *what went wrong* without expanding. The full payload (stack
  // traces, stderr) is still available in the expanded output panel.
  const errorSummary = useMemo(
    () => (visualState === 'failed' ? extractErrorSummary(output, isError) : null),
    [visualState, output, isError],
  );

  // 待办族（todowrite / subtodowrite / todoread / subtodoread）都解析成同一份清单：
  // 写操作把入参回显成 `metadata.todos`，读操作直接返回 `metadata.todos`。若同时渲染
  // `参数`（`input.todos`）与 `输出`（`metadata.todos`），同一批待办会带两个粗重的大写
  // 标签上下叠两遍。所以整组**只渲染一份**清单，且必须是这里唯一的分支——
  // 渲染层已用 `isTodoFamily ? … : 通用参数/输出` 结构收口，`null` 也不再回落到通用
  // 渲染（那正是「两份清单」的来源）。
  //
  // 取数优先级：输出（执行后的权威结果）→ 入参（流式进行中的写操作，输出还没回来）。
  // 两者都认不出时返回 `null`，由渲染层显示「暂无可展示的待办项」。
  const isTodoFamily =
    normalized === 'todowrite' ||
    normalized === 'subtodowrite' ||
    normalized === 'todoread' ||
    normalized === 'subtodoread';
  const todoFamilyTodos = useMemo<TodoLikeItem[] | null>(() => {
    if (!isTodoFamily) return null;
    const fromOutput = extractTodosFromOutput(output);
    if (fromOutput !== null) return fromOutput;
    if (Array.isArray(input.todos)) return input.todos as TodoLikeItem[];
    return null;
  }, [isTodoFamily, input, output]);

  // embedded：外层 batch 子行就是唯一的 disclosure，直接渲染输出面板。
  const showInlineRow = !embedded;
  const showOutputPanel = embedded || (expanded && canExpand);
  // 查看类（read）/ 提问类（question）：内容本体（文件预览 / 问答对）已经把入参
  // 表达出来，展开区不再出现「参数」等分区标签（用户口径：不要多余的分区提示）。
  // LSP 也归入「摘要已表达入参」：`file:line:char → "newName"` 就在标题里，
  // 展开区再铺一遍参数只会把输出区推得更远。
  const hideParams =
    normalized === 'read' ||
    normalized === 'question' ||
    normalized === 'askuserquestion' ||
    isLsp ||
    (normalized === 'skill' && visualState === 'completed' && extractSkillContent(output) !== null);
  // read 展开态：路径 + 行区间已经在预览的 meta 行里（带「点击预览」），摘要不再
  // 重复展示同一个路径（用户口径：两处合成一处，且保留 meta 的点击预览）。
  const summaryText =
    normalized === 'read' && showOutputPanel
      ? toolCallSummary(toolName, input, output, visualState, { omitPath: true })
      : summary;

  return (
    <div className="tool-call-inline-wrap" data-tool-status={visualState}>
      {showInlineRow && (
        <div
          className="tool-call-inline"
          data-tool-status={visualState}
          {...(canExpand
            ? {
                role: 'button',
                tabIndex: 0,
                onClick: toggleExpanded,
                'aria-expanded': expanded,
                onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    toggleExpanded();
                  }
                },
                style: { cursor: 'pointer' },
              }
            : {})}
        >
          <ToolIcon kind={kind} toolName={toolName} status={visualState} size={13} />
          <ToolCallStatus status={visualState} toolName={toolName} />
          <span className="tool-call-inline-name" data-tool-category={getToolCategory(toolName)}>
            {toolDisplayName(toolName)}
          </span>
          <span className="tool-call-inline-summary">{colorizeSummary(summaryText)}</span>
          {/* 展开后由失败卡自己的标题行承载同一句结论，pill 收起——与
              `collapsedSummary` 的既有约定一致（展开态不再重复折叠态摘要）。 */}
          {errorSummary && !expanded && (
            <span className="tool-call-error-summary" title={errorSummary}>
              {errorSummary}
            </span>
          )}
          {canExpand && <span className="tool-call-inline-chevron">{expanded ? '▾' : '▸'}</span>}
        </div>
      )}
      {showOutputPanel && (
        <ToolCardExpansionProvider>
          <div className="tool-call-inline-output" data-embedded={embedded ? 'true' : undefined}>
            {isTodoFamily ? (
              todoFamilyTodos === null ? (
                // 认不出 todos 数组（畸形入参 / 输出形状不符）：抽屉里**只留提示**。
                //
                // 回退到通用的「参数 + 输出」会渲染出第二份清单（参数区 `input.todos`
                // 一份、输出区 `metadata.todos` 一份），同一批待办上下叠两次；而这道
                // 抽屉里唯一想表达的就是「这批待办长什么样」，认不出时如实说更好。
                <div className="tool-call-inline-empty">（暂无可展示的待办项）</div>
              ) : todoFamilyTodos.length === 0 ? (
                <div className="tool-call-inline-empty">（暂无待办项）</div>
              ) : (
                <TodoListPreview todos={todoFamilyTodos} />
              )
            ) : (
              <>
                {hasInput && !embedded && !hideParams && (
                  <div className="tool-call-inline-section" data-inline-row="true">
                    {/* 渠道发送类展示的是消息正文，标题用「内容」（与预览同一规则源）。 */}
                    <div className="tool-call-inline-section-label">
                      {resolveToolInputSection(toolName, input, kind).title}
                    </div>
                    <ToolInputPreview toolName={toolName} input={input} kind={kind} />
                  </div>
                )}
                {hasOutput && (
                  <div className="tool-call-inline-section">
                    {normalized === 'skill' &&
                    visualState !== 'completed' &&
                    extractSkillContent(output) !== null ? (
                      <ExpandableOutput text={String(output)} />
                    ) : (
                      <ToolOutputPreview
                        toolName={toolName}
                        output={output}
                        input={input}
                        isError={isError === true || visualState === 'failed'}
                        sessionId={sessionId}
                      />
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </ToolCardExpansionProvider>
      )}
      <ToolApprovalActions
        approvalActions={approvalActions}
        permissionRequestId={pendingPermissionRequestId}
      />
    </div>
  );
}
