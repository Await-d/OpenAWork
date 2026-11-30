import { useState } from 'react';
import { createSubCallOutputClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../../stores/auth/auth.js';
import { resolveToolVisualStatus, type ToolCallCardProps } from '@openAwork/shared-ui';
import { ToolIcon } from '../display/tool-icon';
import { formatElapsed } from '../shared/format.js';
import { ToolApprovalActions } from '../shared/tool-approval-actions.js';
import { useToolCallExpandState } from '../shared/use-tool-call-expand-state.js';
import { buildToolFailureView } from '../shared/tool-failure-view.js';
import { ToolFailurePreview } from '../previews/tool-failure-preview.js';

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
  /** 因超限被省略的日志条数；后端显式回报，前端必须显示。 */
  logsTruncated?: unknown;
  /** 明细被封顶省略的条数；头部次数取 totalCalls，列表尾提示这条。 */
  callsTruncated?: unknown;
  /** 网关回报的失败归属（`{ kind, message }`）；成功时缺席。 */
  failure?: unknown;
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

/**
 * 失败归属的中文标签。
 *
 * 六个 kind 的动作含义完全不同（重试 / 改代码 / 等审批 / 换 batch / 拆顶层 / 修返回值），
 * 所以文案必须可区分——统一显示「执行失败」等于把这层信息丢掉。
 */
const FAILURE_KIND_LABELS: Record<string, string> = {
  exception: '代码抛错',
  timeout: '超时',
  'pending-approval': '等待审批',
  'call-limit': '子调用次数用尽',
  'blocked-tool': '调用了禁止的工具',
  // 这条必须说得直白：它意味着文件或命令可能已经被执行了第二次。
  'replay-divergence': '重放不一致，副作用可能重复',
  'invalid-output': '返回值无法序列化',
};

function readFailureMessage(value: unknown): string {
  if (typeof value !== 'object' || value === null) return '';
  const message = (value as { message?: unknown }).message;
  return typeof message === 'string' ? message.trim() : '';
}

function readFailureKind(value: unknown): string {
  if (typeof value !== 'object' || value === null) return '';
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || kind.length === 0) return '';
  return FAILURE_KIND_LABELS[kind] ?? kind;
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

/**
 * 取「原始失败文本」（给失败卡做结构化解析）。
 *
 * 优先级：`result.error`（网关把 `sandboxError` 原样塞在这里）→ `failure.message`
 * （两者同源，但旧数据可能只有其一）。两者都拿不到时返回空串，表示没东西可结构化，
 * 由调用方继续铺原文。
 */
function readFailureCandidate(result: unknown, failureMessage: string): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const error = (result as { error?: unknown }).error;
    if (typeof error === 'string' && error.trim().length > 0) return error;
  }
  return failureMessage;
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

/**
 * 子调用全文的懒加载状态。
 *
 * `missing` 与 `error` 必须分开：前者是「这份全文本来就不存在」（已过 7 天保留期、
 * 或这次执行前就中断了），静默即可；后者是「本该有但拉取失败」，要给重试入口。
 * 把二者合并成一句「加载失败」会让用户对本来不存在的东西反复重试。
 */
type FullOutputState =
  | { status: 'loading' }
  | { status: 'ready'; text: string }
  | { status: 'missing' }
  | { status: 'error' };

async function loadSubCallFullOutput(input: {
  gatewayUrl: string;
  token: string;
  sessionId: string;
  toolCallId: string;
  index: number;
}): Promise<FullOutputState> {
  const record = await createSubCallOutputClient(input.gatewayUrl).read(input.token, {
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    index: input.index,
  });
  // 客户端把 404 归一成 null —— 那就是「没有全文」，不是错误。
  return record === null ? { status: 'missing' } : { status: 'ready', text: record.text };
}

/**
 * 子调用行尾的全文入口。
 *
 * 全文**不随 `tool_result` 下发**（那是模型上下文），而是按需从
 * `GET /sessions/:id/sub-call-outputs/:toolCallId/:index` 拉取。因此这里必须是
 * 「未点击前只有一个按钮」，而不是把全文提前加载好——后者会退回我们刚拆开的那个
 * 耦合（存储体积随行数膨胀）。
 */
function FullOutputSlot({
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
  return <pre className="tool-call-run-code-pre">{state.text}</pre>;
}

export function RunCodeToolCallCard({
  approvalActions,
  kind,
  input,
  output,
  status,
  isError,
  durationMs,
  sessionId,
  toolCallId,
}: {
  approvalActions?: ToolCallCardProps['approvalActions'];
  kind?: ToolCallCardProps['kind'];
  input: Record<string, unknown>;
  output?: unknown;
  status?: ToolCallCardProps['status'];
  isError?: boolean;
  /** 工具调用的总耗时（含无子调用的纯计算场景）。 */
  durationMs?: number;
  /** 当前会话 id：拉取子调用全文需要它（端点路径按会话归属）。 */
  sessionId?: string;
  /** 本张卡片对应的顶层 tool_call id：落盘文件名以它为前缀。 */
  toolCallId?: string;
}) {
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const token = useAuthStore((state) => state.accessToken);
  const [fullOutputs, setFullOutputs] = useState<Record<number, FullOutputState>>({});

  const loadFullOutput = (index: number) => {
    // 三者缺一不可：没有会话 id 就只能发一个注定 404 的请求，
    // 没有 toolCallId 更会直接拉到别人的文件（键不同）。宁可不显示。
    if (!sessionId || !toolCallId || !token) return;
    setFullOutputs((previous) => ({ ...previous, [index]: { status: 'loading' } }));
    void loadSubCallFullOutput({ gatewayUrl, token, sessionId, toolCallId, index })
      .then((next) => setFullOutputs((previous) => ({ ...previous, [index]: next })))
      .catch(() => setFullOutputs((previous) => ({ ...previous, [index]: { status: 'error' } })));
  };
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
  // 日志被截断时必须显式告知：否则读者（含模型）会把这段当成全部日志。
  const logsTruncated = typeof parsed?.logsTruncated === 'number' ? parsed.logsTruncated : 0;
  // 明细封顶时头部次数必须取 `totalCalls`（真实总数）：否则「210 次」配 200 行，
  // 看起来像渲染 bug。流式期间没有 output，退回实时行数。
  const callsTruncated = typeof parsed?.callsTruncated === 'number' ? parsed.callsTruncated : 0;
  const totalCalls =
    typeof parsed?.totalCalls === 'number' && parsed.totalCalls > calls.length
      ? parsed.totalCalls
      : calls.length;
  const code = readString(input.code);
  const resultText = formatResult(parsed?.result);
  const degradedCalls = typeof parsed?.degradedCalls === 'number' ? parsed.degradedCalls : 0;
  // 失败归属由网关给出（正交枚举），这里只做中文映射与兜底：
  // 未知 kind 原样展示而不是吞掉——保留线索比"干净"重要。
  const failureKind = readString(readFailureKind(parsed?.failure));
  // 说明文字比标签重要得多：标签只说「哪一类」，说明才告诉用户发生了什么、该怎么办。
  const failureMessage = readString(readFailureMessage(parsed?.failure));
  const failed = parsed?.ok === false || visualState === 'failed';
  // 失败结论的结构化视图：网关会把子工具的原始错误包一层「工具 X 返回错误：」信封，
  // 直接铺成 `<pre>` 就是让用户读一段带转义的 JSON。能认出形态时改走失败卡（与直接
  // 调 `write` 时的体验一致）；认不出时仍原样铺开 —— 不硬凑字段。
  const failureCandidate = readFailureCandidate(parsed?.result, failureMessage);
  const structuredFailure = failed ? buildToolFailureView(failureCandidate, true) : null;
  const showFailureCard = structuredFailure?.kind === 'structured';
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
      : `${totalCalls} 次调用${errorCount > 0 ? ` · ${errorCount} 失败` : ''}`;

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
            <FullOutputSlot state={fullOutputs[index]} onLoad={() => loadFullOutput(index)} />
            {typeof call.durationMs === 'number' && (
              <span className="tool-call-run-code-call-duration">
                {formatElapsed(call.durationMs)}
              </span>
            )}
            <span className="tool-call-run-code-call-preview">{readString(call.preview)}</span>
          </li>
        ))}
        {callsTruncated > 0 ? (
          <li className="tool-call-run-code-call" data-call-status="truncated">
            <span className="tool-call-run-code-truncated">另有 {callsTruncated} 条明细已省略</span>
          </li>
        ) : null}
      </ol>
    ) : null;

  return (
    <div className="tool-call-run-code" data-tool-status={visualState}>
      <div className="tool-call-run-code-header">
        <ToolIcon kind={kind} toolName="run_code" status={visualState} size={13} />
        <span className="tool-call-run-code-name">PTC 模式</span>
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
            {failed
              ? `结论（执行失败${failureKind.length > 0 ? ` · ${failureKind}` : ''}）`
              : '结论'}
          </div>
          {showFailureCard ? (
            <ToolFailurePreview output={failureCandidate} />
          ) : (
            <pre className="tool-call-run-code-pre">{resultText}</pre>
          )}
        </section>
      )}

      {/* 解析失败（旧数据 / 被通用截断切过）：原样显示，至少不让信息消失。 */}
      {parsed === undefined && typeof output === 'string' && output.length > 0 && (
        <section className="tool-call-run-code-result">
          <div className="tool-call-run-code-result-label">原始输出</div>
          <pre className="tool-call-run-code-pre">{output}</pre>
        </section>
      )}

      {/* 失败说明常驻：像「重放不一致，副作用可能重复」这种，
          藏进折叠区等于没说 —— 用户必须一眼看到它。
          结论区已经渲染了结构化失败卡时不再重复：两者同源（`failure.message`
          就是 `result.error`），叠在一起就是同一段话出现的第二遍。 */}
      {failureMessage.length > 0 && !showFailureCard && (
        <p className="tool-call-run-code-failure">{failureMessage}</p>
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
              <div className="tool-call-run-code-result-label">
                日志
                {logsTruncated > 0 ? (
                  <span className="tool-call-run-code-truncated">已省略 {logsTruncated} 条</span>
                ) : null}
              </div>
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
