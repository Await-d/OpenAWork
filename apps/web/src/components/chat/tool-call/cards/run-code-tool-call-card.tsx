import { resolveToolVisualStatus, type ToolCallCardProps } from '@openAwork/shared-ui';
import { ToolIcon } from '../display/tool-icon';
import { formatElapsed } from '../shared/format.js';
import { ToolApprovalActions } from '../shared/tool-approval-actions.js';
import { useToolCallExpandState } from '../shared/use-tool-call-expand-state.js';

/**
 * `run_code`（PTC）的专属卡片。
 *
 * 为什么不复用 `BatchToolCallCard`：两者的**可见信息不同**。batch 的价值在
 * 「N 个子调用各自跑成什么样」，所以它的主体是子调用行；run_code 的价值在
 * 「代码跑完之后模型拿到了什么结论」，子调用只是过程。把结论塞进通用输出里，
 * 用户就得展开原始 JSON 才能看到模型真正的依据。
 *
 * 因此布局按重要性排：**结论常驻可见**（不需要点开），代码 / 日志 / 子调用
 * 收在「详情」里——它们只在排障时才需要。
 */

/** 网关 `codeRunToolOutputSchema` 的前端镜像（逐字段 optional：可能来自旧数据）。 */
interface RunCodeCallLike {
  tool?: unknown;
  status?: unknown;
  isError?: unknown;
  preview?: unknown;
  durationMs?: unknown;
  resumed?: unknown;
}

interface RunCodeOutputLike {
  ok?: unknown;
  result?: unknown;
  logs?: unknown;
  calls?: unknown;
  totalCalls?: unknown;
  degradedCalls?: unknown;
}

/**
 * `output` 可能是对象，也可能是被截断/序列化后的字符串（历史消息走的是
 * `JSON.stringify` 落库路径）。解析失败返回 `undefined`，由调用方降级成
 * 「只显示原始文本」，绝不因解析失败整卡不渲染。
 */
function parseRunCodeOutput(output: unknown): RunCodeOutputLike | undefined {
  if (typeof output === 'string') {
    try {
      const parsed: unknown = JSON.parse(output);
      return parsed && typeof parsed === 'object' ? (parsed as RunCodeOutputLike) : undefined;
    } catch {
      return undefined;
    }
  }
  return output && typeof output === 'object' ? (output as RunCodeOutputLike) : undefined;
}

function toCalls(value: unknown): RunCodeCallLike[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is RunCodeCallLike => !!entry && typeof entry === 'object');
}

function toLogs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 结论渲染：字符串原样，其余 JSON 美化；空结论给占位而不是空白。 */
function formatResult(result: unknown): string {
  if (result === undefined) return '';
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result, null, 2) ?? '';
  } catch {
    return '[返回值无法展示]';
  }
}

function callStatusLabel(status: unknown, isError: unknown): string {
  if (status === 'pending') return '待审批';
  if (status === 'skipped') return '跳过';
  if (status === 'error' || isError === true) return '失败';
  if (status === 'completed') return '完成';
  return '进行中';
}

/**
 * 运行中的实时行。
 *
 * 网关在子调用边界发 `tool_progress`，前端把它写回工具的 `input._batchProgress`
 * （与 batch / computer_use 同源，见 `streaming-segments.ts`）。**不读它，卡片在
 * 整个执行期间就只剩「执行中…」**——而网关明明在发进度，用户却看不到任何一行，
 * 长脚本会看起来像卡死了。
 */
function toLiveCalls(progress: unknown): RunCodeCallLike[] {
  if (!progress || typeof progress !== 'object') return [];
  const subTools = (progress as { subTools?: unknown }).subTools;
  if (!Array.isArray(subTools)) return [];
  return subTools
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => ({
      tool: entry['tool'],
      status: entry['status'],
      isError: entry['isError'],
      // 实时行里内容在 `output`；`partialOutput` 只有 bash 会填。
      preview: entry['output'] ?? entry['partialOutput'],
      durationMs: entry['durationMs'],
    }));
}

export function RunCodeToolCallCard({
  approvalActions,
  kind,
  input,
  output,
  status,
  isError,
  durationMs,
}: {
  approvalActions?: ToolCallCardProps['approvalActions'];
  kind?: ToolCallCardProps['kind'];
  input: Record<string, unknown>;
  output?: unknown;
  status?: ToolCallCardProps['status'];
  isError?: boolean;
  /** 工具调用的总耗时（含无子调用的纯计算场景）。 */
  durationMs?: number;
}) {
  const visualState = resolveToolVisualStatus({
    defaultStatus: 'running',
    isError,
    output,
    status,
  });
  const parsed = parseRunCodeOutput(output);
  // 落库后以 `output.calls` 为准（含 resumed / degradedCalls）；执行中还没 output，
  // 退回实时快照。两者不同时用——否则同一行会重复出现两次。
  const persistedCalls = toCalls(parsed?.calls);
  const calls = persistedCalls.length > 0 ? persistedCalls : toLiveCalls(input._batchProgress);
  const logs = toLogs(parsed?.logs);
  const code = readString(input.code);
  const resultText = formatResult(parsed?.result);
  const degradedCalls = typeof parsed?.degradedCalls === 'number' ? parsed.degradedCalls : 0;
  const failed = parsed?.ok === false || visualState === 'failed';
  const errorCount = calls.filter(
    (call) => call.isError === true || call.status === 'error',
  ).length;
  // 子调用是**顺序**执行的，所以耗时可以累加（batch 是并发，那边取 max）。
  // 无子调用时退回工具级 `durationMs`，避免「纯计算跑了 3 秒却显示无耗时」。
  const callMs = calls.reduce(
    (acc, call) => (typeof call.durationMs === 'number' ? acc + call.durationMs : acc),
    0,
  );
  const totalMs = callMs > 0 ? callMs : typeof durationMs === 'number' ? durationMs : 0;
  const [detailsOpen, toggleDetails] = useToolCallExpandState({
    shouldAutoExpand: false,
    shouldExpandByDefault: false,
  });
  // 执行中且结论未出：实时行直接摊开（不塞进折叠区），否则用户只能盯着
  // 「执行中…」干等。完成后重新收进详情，把版面让给结论。
  const showLiveRows = visualState === 'running' && resultText.length === 0 && calls.length > 0;

  const headerMeta =
    calls.length === 0
      ? visualState === 'running'
        ? '执行中…'
        : '无子调用'
      : `${calls.length} 次调用${errorCount > 0 ? ` · ${errorCount} 失败` : ''}`;

  // 折叠区里有哪几块内容。在渲染前拼好，而不是在 JSX 里嵌三层模板字符串——
  // 后者可读性差，还容易被解析器误判。
  const detailsHint = [
    code.length > 0 ? '代码' : '',
    logs.length > 0 ? '日志' : '',
    calls.length > 0 ? '子调用' : '',
  ]
    .filter((part) => part.length > 0)
    .join(' · ');

  // 子调用列表只渲染一处：运行中直接摊在卡片里，完成后收进详情。
  const callList =
    calls.length > 0 ? (
      <ol className="tool-call-run-code-calls">
        {calls.map((call, index) => (
          <li
            key={`${readString(call.tool)}-${index}`}
            className="tool-call-run-code-call"
            data-call-status={readString(call.status) || 'unknown'}
          >
            <span className="tool-call-run-code-call-tool">
              {readString(call.tool) || 'unknown'}
            </span>
            <span className="tool-call-run-code-call-status">
              {callStatusLabel(call.status, call.isError)}
            </span>
            {call.resumed === true && (
              <span className="tool-call-run-code-call-resumed">未重跑</span>
            )}
            {typeof call.durationMs === 'number' && (
              <span className="tool-call-run-code-call-duration">
                {formatElapsed(call.durationMs)}
              </span>
            )}
            <span className="tool-call-run-code-call-preview">{readString(call.preview)}</span>
          </li>
        ))}
      </ol>
    ) : null;

  return (
    <div className="tool-call-run-code" data-tool-status={visualState}>
      <div className="tool-call-run-code-header">
        <ToolIcon kind={kind} toolName="run_code" status={visualState} size={13} />
        <span className="tool-call-run-code-name">代码编排</span>
        {visualState === 'running' && <span className="tool-call-run-code-spinner" aria-hidden />}
        <span className="tool-call-run-code-meta">{headerMeta}</span>
        {totalMs > 0 && (
          <span className="tool-call-run-code-elapsed">{formatElapsed(totalMs)}</span>
        )}
      </div>

      {/* 结论常驻可见：这是模型据以继续推理的东西，不该藏在展开区里。 */}
      {resultText.length > 0 && (
        <section className="tool-call-run-code-result" data-failed={failed ? 'true' : undefined}>
          <div className="tool-call-run-code-result-label">
            {failed ? '结论（执行失败）' : '结论'}
          </div>
          <pre className="tool-call-run-code-pre">{resultText}</pre>
        </section>
      )}

      {/* 解析失败（旧数据 / 被通用截断切过）：原样显示，至少不让信息消失。 */}
      {parsed === undefined && typeof output === 'string' && output.length > 0 && (
        <section className="tool-call-run-code-result">
          <div className="tool-call-run-code-result-label">原始输出</div>
          <pre className="tool-call-run-code-pre">{output}</pre>
        </section>
      )}

      {degradedCalls > 0 && (
        <p className="tool-call-run-code-degraded">
          有 {degradedCalls} 次调用因审批重放未重新执行，结论可能基于截断后的预览。
          需要完整内容请单独再调一次对应工具。
        </p>
      )}

      {showLiveRows && callList}

      {(code.length > 0 || logs.length > 0 || calls.length > 0) && (
        <button
          type="button"
          className="tool-call-run-code-details-toggle"
          aria-expanded={detailsOpen}
          onClick={toggleDetails}
        >
          {detailsOpen ? '收起详情' : '展开详情'}
          <span className="tool-call-run-code-details-hint">{detailsHint}</span>
        </button>
      )}

      {detailsOpen && (
        <div className="tool-call-run-code-details">
          {code.length > 0 && (
            <section>
              <div className="tool-call-run-code-result-label">代码</div>
              <pre className="tool-call-run-code-pre">{code}</pre>
            </section>
          )}
          {logs.length > 0 && (
            <section>
              <div className="tool-call-run-code-result-label">日志</div>
              <pre className="tool-call-run-code-pre">{logs.join('\n')}</pre>
            </section>
          )}
          {!showLiveRows && callList}
        </div>
      )}

      <ToolApprovalActions approvalActions={approvalActions} />
    </div>
  );
}
