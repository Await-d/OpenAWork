import { resolveToolVisualStatus, type ToolCallCardProps } from '@openAwork/shared-ui';
import { ToolIcon } from '../display/tool-icon.js';
import { CopyBtn } from '../shared/copy-btn.js';
import { formatElapsed } from '../shared/format.js';
import { resultAvatarText, resultToneIndex } from '../shared/result-view.js';
import { ToolApprovalActions } from '../shared/tool-approval-actions.js';
import { ToolCallStatus } from '../shared/tool-call-presentation.js';
import { useToolCallExpandState } from '../shared/use-tool-call-expand-state.js';
import { useToolExpandDefault } from '../../../../stores/settings/use-tool-expand-default.js';
import {
  buildWebSearchView,
  type WebSearchItem,
  type WebSearchView,
} from './web-search/view-model.js';

/**
 * `websearch` 的专属结果卡。
 *
 * ## 为什么不复用 `BlockToolCall` 的 web 分支
 *
 * 那个分支是给 **`webfetch`** 写的：它的主体是「一个 URL 的正文」（Markdown / 图片 /
 * 结构化 JSON），折叠行上的状态码与域名才有意义。而 `websearch` 的主体是**一串链接**——
 * 没有单一 URL、没有状态码，最有价值的信息是「搜到了哪几条、能不能点」。
 *
 * `websearch` 原先被塞进同一个分支后，拿到的是通用搜索列表：链接是 `<div>`（点不动）、
 * 摘要在 1 行处被 clamp、9px 的 URL 压到 0.6 不透明度。搜索这一步的产物就是「可点开的
 * 链接」，所以这张卡的核心只有一件事：**每条结果都是一个能点开的卡片**。
 *
 * ## 三层信息
 *
 * 1. **折叠行**：搜索词 + 结果量 + 耗时。不展开也知道「搜了什么、有没有结果」。
 * 2. **结果卡**：域名首字母色块（同名同色，跨会话稳定）+ 标题 + 摘要 + 域名，
 *    整卡可点、新窗口打开。没有链接的条目降级成 `<div>`（不给假的可点击感）。
 * 3. **原始输出**：模型看到的那份正文原样收进折叠区。它是排查「卡片解析对不对」的
 *    唯一依据，也是被截断 / 认不出形态时的兜底正文。
 *
 * 失败与空结果各自有专属形态：失败把原因放在折叠行（用户最先要知道的是「为什么没有」），
 * 空结果区分「上游明确说没搜到」与「没拿到可读内容」——两者的下一步动作完全不同。
 */
export function WebSearchToolCallCard({
  approvalActions,
  pendingPermissionRequestId,
  kind,
  toolName,
  input,
  output,
  status,
  isError,
  durationMs,
  embedded = false,
}: {
  approvalActions?: ToolCallCardProps['approvalActions'];
  pendingPermissionRequestId?: string;
  kind?: ToolCallCardProps['kind'];
  toolName: string;
  input: Record<string, unknown>;
  output?: unknown;
  status?: ToolCallCardProps['status'];
  isError?: boolean;
  durationMs?: number;
  /** 嵌在 batch 子行展开区里：外层行已提供标题 / 状态，这里只渲染内容本体。 */
  embedded?: boolean;
}) {
  const visualState = resolveToolVisualStatus({
    defaultStatus: 'running',
    isError,
    output,
    status,
  });
  const view = buildWebSearchView({
    input,
    output,
    failed: visualState === 'failed',
    running: visualState === 'running' || visualState === 'pending',
  });

  const shouldExpandByDefault = useToolExpandDefault()(toolName);
  const [open, toggleOpen] = useToolCallExpandState({
    shouldAutoExpand: false,
    shouldExpandByDefault,
  });
  // embedded：外层 batch 子行就是唯一的 disclosure，嵌套卡直接摊开内容。
  const effectiveOpen = embedded || open;

  const state = view.state;
  const headline = view.query ? `搜索「${view.query}」` : '搜索了网络';
  const copyText = buildCopyText(view);

  return (
    <div className="web-search-card" data-tool-status={visualState}>
      {!embedded && (
        <button
          type="button"
          className="web-search-header"
          onClick={toggleOpen}
          aria-expanded={open}
        >
          <ToolIcon kind={kind} toolName={toolName} status={visualState} size={13} />
          <ToolCallStatus status={visualState} toolName={toolName} />
          <span className="web-search-headline" title={view.query}>
            {headline}
          </span>
          {state.kind === 'results' && view.resultLabel && (
            <span className="web-search-count">{view.resultLabel}</span>
          )}
          {state.kind === 'empty' && (
            <span className="web-search-count" data-tone="muted">
              {view.resultLabel ?? '没有结果'}
            </span>
          )}
          {state.kind === 'failed' && (
            <span className="web-search-failure" title={state.message}>
              {state.message}
            </span>
          )}
          {visualState !== 'running' && durationMs != null && durationMs > 0 && (
            <span
              className="web-search-elapsed"
              data-duration-tier={
                durationMs >= 10_000 ? 'slow' : durationMs >= 1_000 ? 'normal' : 'fast'
              }
            >
              {formatElapsed(durationMs)}
            </span>
          )}
          <span className="web-search-chevron">{open ? '▾' : '▸'}</span>
        </button>
      )}

      {effectiveOpen && (
        <div className="web-search-body" data-embedded={embedded ? 'true' : undefined}>
          {/* 查询行：搜索词可复制（「刚才那句话是怎么问的」是复现问题的第一步）。 */}
          {view.query && (
            <div className="web-search-query-row">
              <span className="web-search-query" title={view.query}>
                {view.query}
              </span>
              <CopyBtn text={view.query} title="复制搜索词" />
            </div>
          )}

          {state.kind === 'results' && (
            <div className="web-search-results">
              {state.items.map((item, index) => (
                <WebSearchResultRow
                  item={item}
                  index={index}
                  key={`${item.url ?? item.title}-${index}`}
                />
              ))}
            </div>
          )}

          {/* 省略提示与「复制结果列表」共用一行脚注：前者只在超限时出现，后者常驻——
              把复制做成单独一行 20px 的悬浮图标会让它几乎不可能被找到。 */}
          {state.kind === 'results' && (view.hiddenCount > 0 || copyText.length > 0) && (
            <div className="web-search-footnote">
              <span className="web-search-more">
                {view.hiddenCount > 0 ? `另有 ${view.hiddenCount} 条结果已省略` : ''}
              </span>
              {copyText.length > 0 && <CopyBtn text={copyText} title="复制结果列表" />}
            </div>
          )}

          {state.kind === 'empty' && (
            <div className="web-search-empty" data-reason={state.reason}>
              <span className="web-search-empty-title">
                {state.reason === 'no-results' ? '没有找到相关结果' : '搜索没有返回可读内容'}
              </span>
              <span className="web-search-empty-hint">
                {state.reason === 'no-results'
                  ? '换个更具体的关键词，或在设置里换一个搜索引擎再试。'
                  : '上游返回的内容无法解析成结果条目，原文见下方「原始输出」。'}
              </span>
            </div>
          )}

          {state.kind === 'failed' && (
            <div className="web-search-error">
              {/* 失败原因常驻，不塞进折叠区——用户最先要读到的就是它。完整错误（例如
                  每个 provider 各自的失败原因）在下面的原始输出里。 */}
              <p className="web-search-error-title">{state.message}</p>
              <p className="web-search-error-hint">
                可能是 provider 缺 API Key、被限流，或网络不可达；可在设置里换一个搜索引擎后重试。
              </p>
            </div>
          )}

          {view.rawText.trim().length > 0 && (
            <details className="web-search-raw">
              <summary>原始输出</summary>
              <pre className="web-search-raw-body">{view.rawText}</pre>
            </details>
          )}
        </div>
      )}

      <ToolApprovalActions
        approvalActions={approvalActions}
        permissionRequestId={pendingPermissionRequestId}
      />
    </div>
  );
}

/**
 * 单条结果。
 *
 * 有链接时才用 `<a>`——没链接的条目渲染成 `<a>`（或按钮）会给出「点得开」的错觉，
 * 而它点了什么都不会发生。
 */
function WebSearchResultRow({ item, index }: { item: WebSearchItem; index: number }) {
  const seed = item.host ?? item.title;
  const body = (
    <>
      <span className="web-search-item-avatar" data-tone={resultToneIndex(seed)} aria-hidden="true">
        {resultAvatarText(seed)}
      </span>
      <span className="web-search-item-main">
        <span className="web-search-item-title">{item.title}</span>
        {item.snippet && <span className="web-search-item-desc">{item.snippet}</span>}
        {item.host && <span className="web-search-item-host">{item.host}</span>}
      </span>
    </>
  );

  if (!item.url) {
    return (
      <div className="web-search-item" data-index={index + 1}>
        {body}
      </div>
    );
  }

  return (
    <a
      className="web-search-item"
      data-index={index + 1}
      href={item.url}
      target="_blank"
      rel="noreferrer noopener"
      title={item.url}
    >
      {body}
    </a>
  );
}

/**
 * 「复制结果列表」的正文：保留编号与链接的纯文本，直接粘进别的窗口就能用。
 *
 * 与「复制搜索词」分开：复制搜索词是为了重新搜一次，复制结果列表是为了把发现交出去。
 */
function buildCopyText(view: WebSearchView): string {
  if (view.state.kind !== 'results') return '';
  return view.state.items
    .map((item, index) => {
      const url = item.url ? `\n   ${item.url}` : '';
      const snippet = item.snippet ? `\n   ${item.snippet}` : '';
      return `${index + 1}. ${item.title}${url}${snippet}`;
    })
    .join('\n\n');
}
