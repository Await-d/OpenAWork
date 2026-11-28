/**
 * `ToolSearchPreview` 三视口验收 harness。
 *
 * 用真实浏览器渲染真实组件，覆盖 jsdom 覆盖不到的部分：
 *   - 长参数签名在 375px 下三行内的完整性（`-webkit-line-clamp` 只有真实引擎才算数）
 *   - 375px 下「必填其一」tag 与工具名同行时的换行、不溢出
 *   - 空态的建议关键词 chip 换行且不撑破容器
 *
 * 运行方式见同目录 `README.md`；断言与截图由 `verify-tool-search-preview.ts` 产出。
 */
import { createRoot } from 'react-dom/client';
import { ToolSearchPreview } from '../src/components/chat/tool-call/previews/tool-search-preview.js';
import type { ToolSearchHit } from '../src/components/chat/tool-call/shared/tool-search-view.js';
import '../src/components/chat/message/chat-message.css';

/** 与真实 `codegraph_node` 同一形状：七八个参数 + 顶级 anyOf 的「必填其一」。 */
const LONG_SIGNATURE_TOOL: ToolSearchHit = {
  name: 'codegraph_node',
  description:
    '查看当前工作区内某个符号或文件的 codegraph 节点、关系和 bounded 源码片段；遇到 stale 时用 read/LSP 确认。',
  parameters: [
    { name: 'workspaceRoot', type: 'string', required: false },
    { name: 'symbol', type: 'string', required: false },
    { name: 'file', type: 'string', required: false },
    { name: 'includeCode', type: 'boolean', required: false },
    { name: 'offset', type: 'integer', required: false },
    { name: 'limit', type: 'integer', required: false },
    { name: 'symbolsOnly', type: 'boolean', required: false },
  ],
  requiredAlternatives: 'symbol | file',
};

const SHORT_TOOL: ToolSearchHit = {
  name: 'session_read',
  description: '读取指定会话的转录内容。',
  parameters: [
    { name: 'sessionId', type: 'string', required: true },
    { name: 'limit', type: 'number', required: false },
  ],
};

const BARE_TOOL: ToolSearchHit = { name: 'look_at', parameters: [] };

function Case(props: { label: string; caseName: string; children: React.ReactNode }) {
  return (
    <div className="case" data-case={props.caseName}>
      <div className="case-label">{props.label}</div>
      {props.children}
    </div>
  );
}

function Viewport(props: { label: string; width: number }) {
  return (
    <div className="viewport" style={{ width: props.width }} data-viewport={props.width}>
      <div className="viewport-label">{props.label}</div>

      <Case label="命中 · 长签名 + 必填其一" caseName="matches">
        <ToolSearchPreview
          limit={8}
          view={{ kind: 'matches', tools: [LONG_SIGNATURE_TOOL, SHORT_TOOL, BARE_TOOL] }}
        />
      </Case>

      <Case label="命中 · 结果数达到 limit" caseName="matches-truncated">
        <ToolSearchPreview limit={2} view={{ kind: 'matches', tools: [SHORT_TOOL, BARE_TOOL] }} />
      </Case>

      <Case label="未命中 · 带搜索词与建议关键词" caseName="empty">
        <ToolSearchPreview
          view={{
            kind: 'empty',
            query: '+session_read',
            suggestions: ['lsp', 'session', 'mcp', 'media'],
          }}
        />
      </Case>

      <Case label="未命中 · 无搜索词无建议" caseName="empty-bare">
        <ToolSearchPreview view={{ kind: 'empty', suggestions: [] }} />
      </Case>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <>
    <Viewport label="375px" width={375} />
    <Viewport label="768px" width={768} />
    <Viewport label="1280px" width={1280} />
  </>,
);
