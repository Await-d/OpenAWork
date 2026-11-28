/**
 * 把免密钥搜索引擎注册到 agent-core 的 `websearch` 工具插槽上。
 *
 * 背景：`open_websearch` MCP 的 `search` 工具默认已被收口（见
 * `builtin-mcps.ts` 的 `open_websearch` 分支），它独有的取正文 / README
 * 能力保留在 MCP 侧，但其免密钥引擎能力不能随之丢失 —— 因此把同一实现
 * 接到原生 `websearch` 的 provider 插槽。实现复用 `open-websearch` 包
 * （本包依赖），agent-core 只定义插槽，依赖方向保持 gateway → agent-core。
 *
 * 注册清单：
 *   - `baidu` / `sogou` / `startpage`：这些引擎没有公开 API，只能抓取。
 *   - `duckduckgo`：agent-core 的内置实现打的是 `api.duckduckgo.com` 的
 *     **Instant Answer API**（只回百科摘要与「相关主题」，对技术长尾查询
 *     几乎必然空结果），不是网页搜索。这里的注册项是**真正的网页搜索**
 *     （HTML 抓取），`searchWithConfig` 在存在注册项时优先使用它；
 *     未注册时（agent-core 独立使用 / 单测）仍回退到内置实现。
 *   - `bing`：官方 API 需要 Key（agent-core 侧行为不变）；这里的注册项是
 *     **无 Key 时的回退实现**，由 `bingSearch` 在未配置 Key 时调用。
 */
import { registerWebSearchProvider, type WebSearchProviderExecutor } from '@openAwork/agent-core';
import { loadOpenWebSearchSearchService } from '../mcp/open-websearch-services.js';

/** 免密钥抓取引擎（与 `open_websearch` 的引擎集一致）。 */
type KeylessEngine = 'bing' | 'baidu' | 'sogou' | 'startpage' | 'duckduckgo';

function createSingleEngineExecutor(engine: KeylessEngine): WebSearchProviderExecutor {
  return async (query, config, _signal) => {
    const maxResults = config.maxResults ?? 5;
    const service = await loadOpenWebSearchSearchService();
    const response = await service.execute({
      engines: [engine],
      limit: maxResults,
      query,
      searchMode: 'request',
    });
    if (response.results.length === 0) {
      // 「引擎失败」与「真的没有结果」必须区分。前者若静默成
      // `No results found for: ...`，模型会以为查询本身没有结果，而真实原因是
      // 抓取被反爬 / 限流 —— 与本次排障收敛的「静默失败」是同一类问题。
      // 尤其 duckduckgo 走 HTML 抓取，被限流的概率比 API 高。
      const failure = response.partialFailures[0];
      if (failure) {
        throw new Error(
          `${failure.engine} 引擎执行失败（${failure.code}）：${failure.message}。` +
            '请重试一次；若持续失败，改用其它提供商（如 tavily / exa / serper）。',
        );
      }
      return `No results found for: ${query}`;
    }
    // 输出格式与 agent-core 的 formatResults 对齐（编号 / 摘要 / URL 三行），
    // 保证 merge 模式的结果解析（parseFormattedResults）对两个入口一视同仁。
    return response.results
      .slice(0, maxResults)
      .map(
        (item, index) =>
          `${index + 1}. ${item.title}\n   ${item.description ?? ''}\n   ${item.url}`,
      )
      .join('\n\n');
  };
}

let registered = false;

/** 幂等注册免密钥引擎；在 `tool-aliases` 模块加载时调用一次。 */
export function registerKeylessWebSearchProviders(): void {
  if (registered) return;
  registered = true;
  registerWebSearchProvider('bing', createSingleEngineExecutor('bing'));
  registerWebSearchProvider('duckduckgo', createSingleEngineExecutor('duckduckgo'));
  registerWebSearchProvider('baidu', createSingleEngineExecutor('baidu'));
  registerWebSearchProvider('sogou', createSingleEngineExecutor('sogou'));
  registerWebSearchProvider('startpage', createSingleEngineExecutor('startpage'));
}
