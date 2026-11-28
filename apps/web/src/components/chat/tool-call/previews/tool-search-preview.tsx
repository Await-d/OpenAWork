import type { ToolSearchHit, ToolSearchView } from '../shared/tool-search-view.js';
import { renderParameterSignature } from '../shared/tool-search-view.js';

/**
 * `tool_search`（折叠工具检索）的结果卡。
 *
 * 两种形态各一张：
 * - **命中**：工具清单。名称 mono 强调、描述两行截断、参数签名单独一行——用户要能
 *   一眼看出「搜到了哪些工具、各自要什么参数」，而不是去展开一坨 JSON Schema。
 * - **未命中**：中文空态 + 搜索词 + 建议关键词。网关原文是英文的
 *   `No folded tool matched "x". Try a broader keyword (e.g. …)`，那是给模型看的，
 *   原样铺出来既刺眼又没告诉用户「接下来怎么办」。
 */
export function ToolSearchPreview({
  view,
  limit,
}: {
  view: ToolSearchView;
  /** 本次调用的 `limit`（网关默认 8）：用于提示「结果可能被截断」。 */
  limit?: number;
}) {
  if (view.kind === 'empty') {
    return (
      <div className="tool-search-empty">
        <div className="tool-search-empty-title">未匹配到折叠工具</div>
        {view.query !== undefined && (
          <div className="tool-search-empty-body">
            搜索词 <code className="tool-search-query">{view.query}</code>
          </div>
        )}
        {view.suggestions.length > 0 && (
          <div className="tool-search-empty-hint">
            <span>换个更宽泛的关键词试试</span>
            {view.suggestions.map((suggestion) => (
              <span className="tool-search-chip" key={suggestion}>
                {suggestion}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  // 结果数刚好等于 limit 时，网关很可能还有更多没返回——直接说出来，比让用户
  // 以为「一共就这么多」有用。
  const maybeTruncated = limit !== undefined && view.tools.length >= limit;
  const note = maybeTruncated
    ? `匹配 ${view.tools.length} 个折叠工具 · 已达上限 ${limit}，可用更大的 limit 再查`
    : `匹配 ${view.tools.length} 个折叠工具`;

  return (
    <div className="tool-search">
      <div className="tool-search-note">{note}</div>
      <div className="tool-search-list">
        {view.tools.map((tool, index) => (
          <ToolSearchItem hit={tool} index={index} key={`${tool.name}-${index}`} />
        ))}
      </div>
    </div>
  );
}

function ToolSearchItem({ hit, index }: { hit: ToolSearchHit; index: number }) {
  const signature = renderParameterSignature(hit.parameters);
  return (
    <div className="tool-search-item" data-tool-search-hit={index}>
      <div className="tool-search-head">
        <span className="tool-search-name" title={hit.name}>
          {hit.name}
        </span>
        {hit.requiredAlternatives !== undefined && (
          <span className="tool-search-alt" title="这组字段必须至少给出一个">
            必填其一 {hit.requiredAlternatives}
          </span>
        )}
      </div>
      {hit.description !== undefined && (
        <div className="tool-search-desc" title={hit.description}>
          {hit.description}
        </div>
      )}
      <div className="tool-search-signature" title={signature}>
        {signature}
      </div>
    </div>
  );
}
