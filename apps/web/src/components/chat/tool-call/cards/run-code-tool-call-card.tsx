import { useState } from 'react';
import { createSubCallOutputClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../../stores/auth/auth.js';
import { resolveToolVisualStatus, type ToolCallCardProps } from '@openAwork/shared-ui';
import { ToolIcon } from '../display/tool-icon.js';
import { ToolApprovalActions } from '../shared/tool-approval-actions.js';
import { useToolCallExpandState } from '../shared/use-tool-call-expand-state.js';
import { ToolCardExpansionProvider } from '../shared/tool-card-expansion.js';
import { useToolExpandDefault } from '../../../../stores/settings/use-tool-expand-default.js';
import { buildToolFailureView } from '../shared/tool-failure-view.js';
import { RunCodeCallList, type FullOutputState } from './run-code/call-list.js';
import { RunCodeCallTimeline } from './run-code/call-timeline.js';
import { RunCodeCodeBlock } from './run-code/code-block.js';
import { RunCodeInsights } from './run-code/insights-bar.js';
import { RunCodeResultSection } from './run-code/result-section.js';
import {
  buildRunCodeView,
  formatRunCodeElapsed,
  resolveRunCodeHeadline,
  type RunCodeCallRow,
} from './run-code/view-model.js';
import { RUN_CODE_DISPLAY_NAME } from '../shared/tool-call-presentation.js';

/**
 * `run_code`（PTC）的专属卡片。
 *
 * ## 为什么不复用 `BatchToolCallCard`
 *
 * 两者的**可见信息不同**。batch 的价值在「N 个子调用各自跑成什么样」，所以它的
 * 主体是子调用行；run_code 的价值在「代码跑完之后模型拿到了什么结论」，子调用
 * 只是过程。把结论塞进通用输出里，用户就得展开原始 JSON 才能看到模型真正的依据。
 *
 * ## 四层信息（按「读到的顺序」排，不按实现顺序）
 *
 * 1. **结论**——常驻可见，不需要点开（`result-section.tsx`）。形态由 `result.kind`
 *    决定：对象先做形状识别（表格 / 行卡 / 路径 / 指标），认不出才落键值树；markdown
 *    走渲染；纯文本走 `<pre>`；空结论显式说「没有返回结论」。这一层回答「这次执行
 *    到底产出了什么」，是用户最先要的东西。
 * 2. **概览**——读/写/命令的构成与失败数（`insights-bar.tsx`）。它回答「这批调用
 *    是什么性质」：读了 100 个文件与写了 3 个文件在平铺列表里长得一样，风险却不同。
 * 3. **可读性提示**——失败说明 / 降级提示 / 截断提示。它们决定「上面那份结论能
 *    不能直接信」，所以同样常驻。
 * 4. **过程**——代码 / 日志 / 子调用 / 耗时条，收在「详情」里（`call-list.tsx`）。
 *    执行中例外：实时行与进度条直接摊开，否则用户只能盯着「执行中…」。
 *
 * 卡片本身还支持整体收起（点标题行）：连续多次 PTC 调用时，收起态仍带着结论
 * 首行摘要，扫列表就能看出每次跑成了什么。
 *
 * ## 两层折叠与「显示偏好」的关系
 *
 * 两层都跟 `useToolExpandDefault()`（设置里的折叠档位 / 类别开关 / 全局开关）走：
 * 整卡是「这张卡要不要摊开」，详情是「过程（代码 / 日志 / 子调用）要不要摊开」——
 * 任一层次写死，档位名与观感就对不上（两者都踩过这个坑）。
 *
 * 强制展开只加在**整卡**这一层：正在执行 / 待审批属于「必须让用户看见」，否则看不到
 * 进度、点不到批准。详情不需要这一层——执行中的实时行与代码本就摊在详情之外
 *（见 `showLiveRows` / `showLiveCode`）。用户点标题行 / 点「展开详情」是手动覆盖，
 * 优先级与其它卡片一致。
 */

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
 * 批量拉取一次最多多少条。
 *
 * 与网关 `routes/sub-call-output.ts` 的 `MAX_BATCH_INDEXES` 同口径。超出的部分
 * **不报错**，留给下一次点击：分页一次只放 40 行，只有「显示全部」之后才会越过。
 */
const MAX_BATCH_SUB_CALLS = 50;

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
  const [budgetExhausted, setBudgetExhausted] = useState(false);
  /**
   * 完整结论的加载态。`undefined` = 用户还没点过（不请求、也不渲染额外 UI）。
   *
   * 与 `fullOutputs` 分开存：结论只有一份，入口在结论区而不是详情列表里。
   */
  const [fullResult, setFullResult] = useState<FullOutputState | undefined>(undefined);

  const loadFullOutput = (row: RunCodeCallRow) => {
    // 三者缺一不可：没有会话 id 就只能发一个注定 404 的请求，
    // 没有 toolCallId 更会直接拉到别人的文件（键不同）。宁可不显示。
    if (!sessionId || !toolCallId || !token) return;
    const index = row.index;
    setFullOutputs((previous) => ({ ...previous, [index]: { status: 'loading' } }));
    void loadSubCallFullOutput({ gatewayUrl, token, sessionId, toolCallId, index })
      .then((next) => setFullOutputs((previous) => ({ ...previous, [index]: next })))
      .catch(() => setFullOutputs((previous) => ({ ...previous, [index]: { status: 'error' } })));
  };

  /**
   * 批量拉取这些行的全文（一次往返）。
   *
   * 这是「展开详情后要看全文得点 40 次」的直接对症。单条入口仍然保留：批量有
   * 50 条 / 2 MiB 双上限，超出的部分只能逐条拉，而单条路径没有总预算。
   */
  const loadVisibleOutputs = (rows: readonly RunCodeCallRow[]) => {
    if (!sessionId || !toolCallId || !token) return;
    const indexes = rows
      .map((row) => row.index)
      .filter((index) => fullOutputs[index] === undefined);
    if (indexes.length === 0) return;

    const batch = indexes.slice(0, MAX_BATCH_SUB_CALLS);
    setFullOutputs((previous) => {
      const next = { ...previous };
      for (const index of batch) next[index] = { status: 'loading' };
      return next;
    });

    void createSubCallOutputClient(gatewayUrl)
      .readMany(token, { sessionId, toolCallId, indexes: batch })
      .then((result) => {
        setFullOutputs((previous) => {
          const next = { ...previous };
          for (const entry of result.entries) {
            next[entry.index] =
              entry.record === null
                ? { status: 'missing' }
                : { status: 'ready', text: entry.record.text };
          }
          // 撞上网关字节预算：剩下那些不能一直停在「加载中…」，标成 error
          // 让用户能逐条重试（单条路径没有总预算）。
          if (result.budgetExhausted) {
            const returned = new Set(result.entries.map((entry) => entry.index));
            for (const index of batch) {
              if (!returned.has(index)) next[index] = { status: 'error' };
            }
          }
          return next;
        });
        setBudgetExhausted(result.budgetExhausted);
      })
      .catch(() => {
        // 整包失败：全部退回可重试态，而不是让它们停在加载中。
        setFullOutputs((previous) => {
          const next = { ...previous };
          for (const index of batch) next[index] = { status: 'error' };
          return next;
        });
      });
  };

  /**
   * 拉取被 `CODE_RUN_RESULT_MAX_CHARS` 裁掉的**完整结论**。
   *
   * 网关只在结论超限时落盘（未超限时结论已原样在 output 里），所以 404 是正常状态：
   * 标成 `missing` 并提示「已过保留期」，而不是当错误反复重试。
   */
  const loadFullResult = () => {
    if (!sessionId || !toolCallId || !token) return;
    setFullResult({ status: 'loading' });
    void createSubCallOutputClient(gatewayUrl)
      .readResult(token, { sessionId, toolCallId })
      .then((record) => {
        setFullResult(
          record === null ? { status: 'missing' } : { status: 'ready', text: record.text },
        );
      })
      .catch(() => {
        setFullResult({ status: 'error' });
      });
  };

  const resolvedVisualState = resolveToolVisualStatus({
    defaultStatus: 'running',
    isError,
    output,
    status,
  });
  // `run_code` 的 output **只在工具真正结束时**写入（执行期间只有 `input._batchProgress`
  // 承载实时输出），所以「有 output 却仍报 running」只可能是 `tool_result` 没写回这一份
  // part（提交边界 / 断线重连 / 事件乱序）。此时卡片会永久转圈，用户唯一的出路是整页
  // 刷新（刷新走服务端快照，那里的 status 是 completed）。这里按 output 收口。
  //
  // 共享的 `resolveToolVisualStatus` **不能**这么改：其它工具确实会在跑的同时产出部分
  // 输出（skill 加载、文件变更卡的外层状态），按 output 判完成会让那些卡片提前收起。
  const visualState =
    resolvedVisualState === 'running' && output !== undefined ? 'completed' : resolvedVisualState;
  const view = buildRunCodeView({ input, output, visualState, durationMs });
  const headline = resolveRunCodeHeadline(view);
  const elapsedLabel = formatRunCodeElapsed(view.elapsedMs);
  // 详情的展开态必须跟着显示偏好走（`useToolExpandDefault`）。写死 `false` 的后果是：
  // 设置里选「完全不折叠」时，过程段确实平铺了，但 PTC 卡仍旧只给结论，代码 / 日志 /
  // 子调用一个都看不见 —— 档位名与观感直接对不上。batch / block / inline / computer_use /
  // web_search 都已接这条口径，此前只有这里漏了。
  //
  // `shouldAutoExpand` 保持 `false`：本卡在执行中已经把实时行与代码直接摊开
  // （见 `showLiveRows` / `showLiveCode`），不需要「因正在跑而强制展开详情」这一层；
  // 偏好值变化仍由 `useToolCallExpandState` 内部的偏好分支负责即时生效。
  const shouldExpandByDefault = useToolExpandDefault()('run_code');
  const [detailsOpen, toggleDetails] = useToolCallExpandState({
    shouldAutoExpand: false,
    shouldExpandByDefault,
  });
  // 卡片整体折叠：与「详情」是两层。收起时只剩标题行 + 结论摘要，用于
  // 「一屏里跑了很多次 PTC」时把版面还给正文。
  //
  // 这层**必须跟偏好走**——曾经写成 `useState(true)` 的裸硬编码，结果「简洁」/「折叠」
  // 等所有设置对 PTC 卡的一级（整卡）形态全部失效：执行完一律整卡撑开，用户只能逐张点。
  // 三个输入沿用 `useToolCallExpandState` 的同一口径：
  // - `shouldAutoExpand`：正在执行 / 待审批 / 失败属于「必须让用户看见」（否则看不到
  //   进度、点不到批准、看不出失败原因），强制展开；
  // - `shouldExpandByDefault`：偏好的默认展开值；
  // - 用户手动点标题行 = 手动覆盖，优先级与其它卡片一致。
  const shouldAutoExpand = visualState === 'running' || view.pendingApproval;
  const [cardOpen, toggleCard] = useToolCallExpandState({
    shouldAutoExpand,
    shouldExpandByDefault,
  });

  // 执行中且结论未出：实时行与代码直接摊开（不塞进折叠区），否则用户只能
  // 盯着「执行中…」干等。完成后重新收进详情，把版面让给结论。
  const runningWithoutResult =
    visualState === 'running' && view.result.kind === 'empty' && view.calls.length > 0;
  const showLiveRows = runningWithoutResult;
  const showLiveCode = visualState === 'running' && view.code.length > 0;

  // 结构化失败卡：网关会把子工具的原始错误包一层「工具 X 返回错误：」信封，
  // 直接铺成 `<pre>` 就是让用户读一段带转义的 JSON。能认出形态时改走失败卡
  // （与直接调 `write` 时的体验一致）；认不出时仍原样铺开 —— 不硬凑字段。
  const structuredFailure = view.failed ? buildToolFailureView(view.failureCandidate, true) : null;
  const showFailureCard = structuredFailure?.kind === 'structured';

  const detailsHint = [
    view.code.length > 0 ? '代码' : '',
    view.logs.length > 0 ? '日志' : '',
    view.calls.length > 0 ? '子调用' : '',
  ]
    .filter((part) => part.length > 0)
    .join(' · ');

  const callList = (
    <RunCodeCallList
      calls={view.calls}
      callsTruncated={view.callsTruncated}
      fullOutputs={fullOutputs}
      onLoadFullOutput={loadFullOutput}
      onLoadVisibleOutputs={loadVisibleOutputs}
      budgetExhausted={budgetExhausted}
    />
  );

  return (
    <div className="tool-call-run-code" data-tool-status={visualState}>
      <button
        type="button"
        className="tool-call-run-code-header"
        aria-expanded={cardOpen}
        onClick={toggleCard}
      >
        <ToolIcon kind={kind} toolName="run_code" status={visualState} size={13} />
        <span className="tool-call-run-code-name">{RUN_CODE_DISPLAY_NAME}</span>
        {visualState === 'running' && <span className="tool-call-run-code-spinner" aria-hidden />}
        <span className="tool-call-run-code-meta">{view.headerMeta}</span>
        {/* 收起态的结论摘要：这是「看不到效果如何」的直接对症——扫列表就能看出
            每次调用产出了什么，而不必逐张点开。 */}
        {!cardOpen && headline.length > 0 && (
          <span className="tool-call-run-code-headline" title={headline}>
            {headline}
          </span>
        )}
        {elapsedLabel.length > 0 && (
          <span className="tool-call-run-code-elapsed">{elapsedLabel}</span>
        )}
        <span className="tool-call-run-code-chevron">{cardOpen ? '▾' : '▸'}</span>
      </button>

      {cardOpen && (
        <>
          {/* 运行中进度：网关在子调用边界发 tool_progress，进度条把它变成「还剩几步」，
              而不是让用户从「N 次调用」里猜。 */}
          {view.progress && (
            <div
              className="tool-call-run-code-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={view.progress.total}
              aria-valuenow={view.progress.completed}
            >
              <div
                className="tool-call-run-code-progress-fill"
                style={{
                  width: `${Math.round((view.progress.completed / view.progress.total) * 100)}%`,
                }}
              />
            </div>
          )}

          {/* 执行中的代码：模型已经把这段代码写完了才开始执行，所以这里就是它
              真正在跑的东西。默认只铺前若干行，可展开。 */}
          {showLiveCode && (
            <section className="tool-call-run-code-live-code">
              <RunCodeCodeBlock text={view.code} highlight maxLines={12} label="执行中" />
            </section>
          )}

          {/* 概览只放「这批调用是什么性质」：耗时在标题行、结论体量在结论区标题，
              两处都已常驻，不在这一行重复。 */}
          <RunCodeInsights
            kindCounts={view.kindCounts}
            toolGroups={view.toolGroups}
            errorCount={view.errorCount}
          />

          <RunCodeResultSection
            view={view}
            failed={view.failed}
            showFailureCard={showFailureCard}
            pendingApproval={view.pendingApproval}
            running={visualState === 'running'}
            fullResult={fullResult}
            onLoadFullResult={loadFullResult}
          />

          {/* 等待批准：常驻且与「失败」互斥。子调用撞审批时网关返回 `ok: false`，
              若按失败渲染，用户会以为脚本挂了，而实际是等他点批准。 */}
          {view.pendingApproval && (
            <p className="tool-call-run-code-pending">
              {view.pendingTools.length > 0
                ? `等待批准：${view.pendingTools.join('、')}`
                : '等待批准'}
              。批准后继续执行，已完成的子调用不会重跑。
            </p>
          )}

          {/* 失败说明常驻：像「重放不一致，副作用可能重复」这种，藏进折叠区等于
              没说 —— 用户必须一眼看到它。结论区已经渲染了结构化失败卡时不再重复：
              两者同源（`failure.message` 就是 `result.error`）。 */}
          {view.failureMessage.length > 0 && !showFailureCard && !view.pendingApproval && (
            <p className="tool-call-run-code-failure">{view.failureMessage}</p>
          )}

          {view.degradedCalls > 0 && (
            <p className="tool-call-run-code-degraded">
              有 {view.degradedCalls} 次调用因审批重放未重新执行，结论可能基于截断后的预览。
              需要完整内容请单独再调一次对应工具。
            </p>
          )}

          {showLiveRows && callList}

          {(view.code.length > 0 || view.logs.length > 0 || view.calls.length > 0) && (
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

          {/* 详情区展开后，它自己就是那唯一一次披露动作：包上 provider 之后，里面的
              嵌套预览（子调用行）不再各自要求第二次点击，与 batch 子行 / grouped pill
              同一口径（见 `shared/tool-card-expansion.tsx`）。 */}
          {detailsOpen && (
            <ToolCardExpansionProvider>
              <div className="tool-call-run-code-details">
                <RunCodeCallTimeline segments={view.timeline} totalMs={view.timelineTotalMs} />
                {/* 执行中已经在上面铺过代码，这里不重复。 */}
                {view.code.length > 0 && !showLiveCode && (
                  <section>
                    <div className="tool-call-run-code-result-label">代码</div>
                    <RunCodeCodeBlock text={view.code} highlight />
                  </section>
                )}
                {view.logs.length > 0 && (
                  <section>
                    <div className="tool-call-run-code-result-label">日志</div>
                    <RunCodeCodeBlock
                      text={view.logs.join('\n')}
                      label={view.logsTruncated > 0 ? `已省略 ${view.logsTruncated} 条` : undefined}
                    />
                  </section>
                )}
                {!showLiveRows && callList}
              </div>
            </ToolCardExpansionProvider>
          )}
        </>
      )}

      <ToolApprovalActions approvalActions={approvalActions} />
    </div>
  );
}
