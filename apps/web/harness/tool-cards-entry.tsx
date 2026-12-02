/**
 * 工具卡可视化验收入口。
 *
 * 目的只有一个：把「只在真实浏览器里才看得出对错」的东西摆出来截图 ——
 * 折叠行在窄宽度下的省略、结果卡的可点击区域、diff 的增删着色、权限详情卡的
 * 徽章色档。这些用 jsdom 断言不到（jsdom 不做布局，也没有 oklch 求值）。
 *
 * **必须走 `ToolCallDisplay`**：它是消息流里唯一真实入口，负责选中卡片形态并套上
 * `.tool-call-block` 外壳。早先这里直接渲染 `WebSearchToolCallCard` /
 * `ToolOutputPreview` 之类的**内容组件**，截出来的图里它们没有卡片边框、没有折叠行，
 * 于是被误判成「容器样式不统一」——那只是 harness 少了外壳。
 *
 * `data-mode` 从 query 读，支持深色 / 浅色各截一张：两套 token 下都要能读。
 */

import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ToolCallDisplay } from '../src/components/chat/tool-call/display/tool-call-display.js';
import { ResultViewPreview } from '../src/components/chat/tool-call/previews/result-view-preview.js';
import { TaskToolInline } from '../src/components/chat/tool-call/display/task-tool-inline.js';
import { useDisplayPreferencesStore } from '../src/stores/settings/display-preferences.js';
import '../src/index.css';
import '../src/styles/layout-tokens.css';
import '../src/components/chat/message/chat-message.css';

document.documentElement.dataset.theme = 'carbon';
document.documentElement.dataset.mode = new URLSearchParams(location.search).get('mode') ?? 'dark';

/**
 * 让卡片默认全展开。
 *
 * 不这么做，截图里只能看到折叠行——而这次要验的恰恰是展开体（结果卡 / diff /
 * 详情字段）。`never-collapse` 是产品里真实存在的档位，不是为截图造的开关。
 */
useDisplayPreferencesStore.setState({
  executionTraceMode: 'never-collapse',
  toolCallsExpandedByDefault: true,
});

/** 摘要写长一点：必须能触发 2 行 clamp，否则验不到省略行为。 */
const SEARCH_TEXT = [
  '1. OpenAWork 发布 v2 · 跨平台 AI Agent 工作台正式版',
  '   本地优先的 AI 工作台，支持 Web / 桌面 / 移动端三端一致体验，内置工具调用、工作流编排、',
  '   技能沙箱与产物管理，本轮发布补齐了待发队列的跨端互斥与消息轮次对账。',
  '   https://www.example.com/openawork-release',
  '',
  '2. Introducing the Agent Workspace pattern',
  '   How teams structure long-running agent sessions with tool budgets, review gates and',
  '   durable hand-offs between humans and autonomous workers.',
  '   https://engineering.example.org/agent-workspace-pattern',
  '',
  '3. Hephaestus — 工程交付的深度工作模式',
  '   探索、实现、验证三段式执行模型的实际落地经验，含长任务拆分与回归护栏的取舍。',
  '   https://blog.example.cn/hephaestus-deep-work',
].join('\n');

const DIFF_TEXT = [
  '--- a/src/components/chat/tool-call/display/tool-call-display.tsx',
  '+++ b/src/components/chat/tool-call/display/tool-call-display.tsx',
  '@@ -120,6 +120,14 @@',
  '   if (normalized === "run_code") {',
  '     return <RunCodeToolCallCard {...props} />;',
  '   }',
  '+',
  '+  // 搜索类工具走专属结果卡',
  '+  const mcpBridge = resolveMcpBuiltinBridge(props.toolName, props.output, props.input);',
  '+  if (isSearchToolName(mcpBridge?.toolName ?? normalized)) {',
  '+    return <WebSearchToolCallCard {...props} />;',
  '+  }',
  ' ',
  '   if (normalized === "batch") {',
].join('\n');

const PERMISSION_OUTPUT = {
  request: {
    requestId: 'perm_01HQ2X8K4M9WZP',
    toolName: 'bash',
    scope: 'bash:rm -rf dist *',
    reason: '需要清理构建产物后重新打包，命令会删除 dist 目录下的全部文件。',
    riskLevel: 'high',
    status: 'approved',
    decision: 'allow',
    previewAction: '删除构建目录 dist/（约 214 MB，共 1,842 个文件）',
    createdAt: '2026-01-02 03:04:05',
    updatedAt: '2026-01-02 03:05:12',
    expiresAt: Date.parse('2026-01-02T04:04:05Z'),
    execution: {
      available: true,
      toolCallId: 'call_01HQ2X8K4N',
      rawInput: { command: 'rm -rf dist && bun run build', cwd: '/home/await/project/OpenAWork' },
    },
  },
};

/**
 * `?only=<title 片段>` 时只渲染匹配的那一块。
 *
 * 为什么需要：整页 9 张卡叠起来有 5000+ px 高，缩略图里 9–10px 的字号和 1px 描边
 * 完全看不清，视觉判断会给出**互相矛盾甚至编造**的结论（实测：把 `--accent` 亮蓝
 * 读成「绿色成功色」、把夹具里不存在的模型名当成事实）。单卡 + 2× 放大才够分辨。
 */
function Block({ title, children }: { title: string; children: ReactNode }) {
  const only = new URLSearchParams(location.search).get('only');
  if (only && !title.toLowerCase().includes(only.toLowerCase())) return null;
  return (
    <section className="harness-block">
      <h2>{title}</h2>
      <div className="harness-stack">{children}</div>
    </section>
  );
}

function Harness() {
  return (
    <div className="harness-column">
      <Block title="websearch · 有结果（3 条，摘要 2 行 clamp）">
        <ToolCallDisplay
          toolName="websearch"
          input={{ query: 'openawork 发布' }}
          output={SEARCH_TEXT}
          status="completed"
          durationMs={820}
        />
      </Block>

      <Block title="websearch · 空结果 / 失败">
        <ToolCallDisplay
          toolName="websearch"
          input={{ query: '一个不存在的查询词' }}
          output="No results found for: 一个不存在的查询词"
          status="completed"
          durationMs={410}
        />
        <ToolCallDisplay
          toolName="websearch"
          input={{ query: 'boom' }}
          output="All web search providers failed: [duckduckgo] network unreachable; [tavily] invalid api key"
          status="failed"
          isError
          durationMs={3100}
        />
      </Block>

      <Block title="tool_invoke → codegraph_search（归一化后继承内层预览）">
        <ToolCallDisplay
          toolName="tool_invoke"
          input={{ tool: 'codegraph_search', arguments: { query: 'resolveToolInvokeBridge' } }}
          output={{
            results: [
              { name: 'resolveToolInvokeBridge', file: 'shared/tool-invoke-alias.ts', line: 42 },
              { name: 'resolveMcpBuiltinBridge', file: 'shared/mcp-builtin-alias.ts', line: 158 },
            ],
            total: 2,
          }}
          status="completed"
          durationMs={37}
        />
      </Block>

      <Block title="workspace_review_diff（走 block 卡的 resolveDiffView 分支）">
        <ToolCallDisplay
          toolName="workspace_review_diff"
          input={{
            path: '/home/await/project/OpenAWork',
            filePath: 'src/components/chat/tool-call/display/tool-call-display.tsx',
          }}
          output={{
            path: '/home/await/project/OpenAWork',
            filePath: 'src/components/chat/tool-call/display/tool-call-display.tsx',
            diff: DIFF_TEXT,
          }}
          status="completed"
          durationMs={120}
        />
      </Block>

      <Block title="permission_get · 已批准">
        <ToolCallDisplay
          toolName="permission_get"
          input={{ session_id: 'sess_01HQ2X8', request_id: 'perm_01HQ2X8K4M9WZP' }}
          output={PERMISSION_OUTPUT}
          status="completed"
          durationMs={12}
        />
      </Block>

      <Block title="permission_get · 未找到">
        <ToolCallDisplay
          toolName="permission_get"
          input={{ session_id: 'sess_01HQ2X8', request_id: 'perm_missing' }}
          output={{ request: null }}
          status="completed"
          durationMs={9}
        />
      </Block>
      <Block title="管理类结果卡 · 首字母色板 6 档（与搜索卡共用 shared.css）">
        <ResultViewPreview
          view={{
            groups: [
              {
                rows: [0, 1, 2, 3, 4, 5].map((tone) => ({
                  avatar: ['M', 'P', 'S', 'A', 'T', 'X'][tone] ?? '?',
                  tone,
                  title: `tone ${tone}`,
                  description: '色块应当只有靖青 / 靖蓝两种色相，不能出现红绿瑰。',
                })),
              },
            ],
          }}
        />
      </Block>

      <Block title="结果卡 · 多字段 meta（两个字段不能被读成一句话）">
        <ResultViewPreview
          view={{
            groups: [
              {
                rows: [
                  {
                    avatar: 'T',
                    title: 'todoread',
                    meta: ['type: string', 'head: /home/await/project/OpenAWork/.omo/todo.md'],
                  },
                  {
                    avatar: 'R',
                    title: 'read',
                    meta: ['1.4 KB', '128 行', '2 秒前'],
                  },
                  {
                    avatar: '国',
                    title: '中华人民共和国国家标准文件汇编',
                    meta: [
                      '类型: 规范',
                      '路径: /home/await/project/OpenAWork/docs/standards/gb-t-9704-2012.md',
                      '修订时间: 2026-03-21',
                    ],
                  },
                ],
              },
            ],
          }}
        />
      </Block>

      <Block title="batch · 3 个子调用（成功 / 成功 / 失败）">
        <ToolCallDisplay
          toolName="batch"
          input={{
            tool_calls: [
              { tool: 'bash', parameters: { command: 'bun run typecheck' } },
              {
                tool: 'read',
                parameters: {
                  filePath: 'src/components/chat/tool-call/io/tool-output-preview.tsx',
                },
              },
              { tool: 'grep', parameters: { pattern: 'TODO', path: 'src' } },
            ],
          }}
          output={{
            results: [
              {
                toolName: 'bash',
                status: 'completed',
                output: 'Exited with code 0',
                durationMs: 1240,
              },
              {
                toolName: 'read',
                status: 'completed',
                output: 'export function ToolOutputPreview() {…}',
                durationMs: 28,
              },
              {
                toolName: 'grep',
                status: 'failed',
                isError: true,
                output: 'No files found',
                durationMs: 11,
              },
            ],
          }}
          status="completed"
        />
      </Block>

      <Block title="run_code（PTC）· 代码 + 结论 + 子调用">
        <ToolCallDisplay
          toolName="run_code"
          input={{
            code: 'const files = await tools.glob({ pattern: "**/*.test.ts" });\nconst lines = files.split("\\n").filter(Boolean);\nreturn { testFiles: lines.length };',
          }}
          output={{
            result: { testFiles: 102 },
            // `tool` 而不是 `toolName`：view-model 的 `normalizeCalls` 读的是 `tool`
            // （网关 `calls[]` 的真实字段名），写成 `toolName` 会让这一行被过滤掉，
            // 于是这一节一直显示「无子调用」——验收时会被误读成「渲染坏了」。
            calls: [
              {
                tool: 'glob',
                status: 'completed',
                preview: 'src/a.test.ts\nsrc/b.test.ts…',
                isError: false,
              },
            ],
            logs: ['[glob] 102 files matched'],
            durationMs: 318,
          }}
          status="completed"
          durationMs={318}
        />
      </Block>

      <Block title="run_code（PTC）· 结论区「这次执行」说明 + 键名副标">
        <ToolCallDisplay
          toolName="run_code"
          input={{
            code: 'const files = await tools.glob({ pattern: "**/*.ts" });\nconst sample = files.slice(0, 3);\nreturn { count: files.length, sample, byKind, scannedRoot };',
          }}
          output={{
            ok: true,
            result: {
              count: 19,
              sample: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
              byKind: { ts: 15, tsx: 4 },
              scannedRoot: '/home/await/project/OpenAWork/apps/web/src',
            },
            calls: [
              {
                tool: 'glob',
                status: 'completed',
                isError: false,
                preview: '**/*.ts',
                durationMs: 12,
              },
              {
                tool: 'read',
                status: 'completed',
                isError: false,
                preview: 'src/a.ts',
                durationMs: 30,
              },
              {
                tool: 'grep',
                status: 'completed',
                isError: false,
                preview: 'export',
                durationMs: 18,
              },
            ],
            totalCalls: 3,
            logs: [],
            durationMs: 60,
          }}
          status="completed"
          durationMs={60}
        />
      </Block>

      <Block title="run_code（PTC）· 纯计算：无子调用时不写「这次执行」">
        <ToolCallDisplay
          toolName="run_code"
          input={{ code: 'return { count: 2 };' }}
          output={{ ok: true, result: { count: 2 }, calls: [], totalCalls: 0, logs: [] }}
          status="completed"
          durationMs={8}
        />
      </Block>

      <Block title="subagent（TaskToolInline）· 已完成">
        <TaskToolInline
          toolName="subagent"
          input={{
            description: '审查 tool-call 目录的测试覆盖',
            prompt: '检查 tool-call 目录下哪些工具缺专属渲染测试，给出清单。',
            subagent_type: 'explore',
          }}
          output={{
            sessionId: 'sess_child_01HQ2X8',
            state: 'completed',
            summary: '找到 3 处缺测试的分支，已逐条列出。',
          }}
          status="completed"
        />
      </Block>

      <Block title="generate_image · artifact 拉取失败的降级形态">
        <ToolCallDisplay
          toolName="generate_image"
          input={{ prompt: '一张 E·Nebula 色彩体系的工具卡片示意', count: 1 }}
          output={{ artifactId: 'art_missing_in_harness', count: 1 }}
          status="completed"
          durationMs={4200}
        />
      </Block>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Harness />);

/**
 * `?probe=1` 时把关键元素的实际计算样式 dump 进 DOM。
 *
 * 为什么需要：截图只能看到「长什么样」，而「这个色块到底是不是 danger 语义色」
 * 必须拿到 RGB 才能判断（本主题下 `--accent` 是亮蓝 `#00b4ff`、`--success` 是亮绿
 * `#00e676`，肉眼很容易把青蓝读成绿）。用 `--dump-dom` 把这段文本抓出来，
 * 比让视觉判断猜颜色可靠得多。
 */
if (new URLSearchParams(location.search).get('probe') === '1') {
  setTimeout(() => {
    const pick = (selector: string, props: readonly string[]) =>
      Array.from(document.querySelectorAll(selector)).map((el) => {
        const style = getComputedStyle(el);
        return {
          text: (el.textContent ?? '').trim().slice(0, 16),
          ...Object.fromEntries(props.map((prop) => [prop, style.getPropertyValue(prop)])),
        };
      });

    const report = {
      avatars: pick('.web-search-item-avatar', ['background-color', 'color']),
      // 管理类结果卡（ResultViewPreview）：验证与搜索卡共用 shared.css 的色板，
      // 6 档都必须是蓝紫家族，不能出现红（complement）/ 绿（success）/ 琥珀（contrast）。
      resultRows: pick('.result-row-avatar', ['background-color']),
      hosts: pick('.web-search-item-host', ['background-color', 'border-top-color', 'color']),
      queryChip: pick('.web-search-query', ['background-color', 'color']),
      count: pick('.web-search-count', ['color', 'font-size']),
      failure: pick('.web-search-failure', ['color', 'max-width']),
      stackBg: pick('.harness-stack', ['background-color']),
      blockBorder: pick('.tool-call-block', ['background-color', 'border-top-color']),
      emptyTitle: pick('.web-search-empty-title', ['color', 'font-size']),
      permEmpty: pick('.tool-call-permission-empty', ['background-color', 'padding']),
      // `--fg-subtle` 改成 color-mix 派生后，computed 的变量值仍是未解析的表达式，
      // 只有真正用到它的元素才会给出解析后的 RGB。这两处是它的典型消费点：
      // run_code 的 JSON 标点（`: ` / `{` / `}`）与搜索结果卡的「另有 N 条已省略」。
      subtleConsumers: pick('.tool-call-run-code-json-punct, .web-search-more', [
        'color',
        'font-size',
      ]),
      // diff 的实际渲染模式：`unified` 才是单栏。视觉判断在这件事上不可靠
      // （同一张图被读成「两栏」和「长行完整」两种相反结论），所以直接读
      // 组件自己写下的 `data-diff-view-mode` 属性——那是 `resolvedViewMode` 的原值，
      // 不经过任何布局推断。`rowCells` 再补一道：split 每行渲染 2 个单元格，
      // unified 只渲染 1 个。
      diffMode: Array.from(document.querySelectorAll('[data-diff-view-mode]')).map((el) => ({
        mode: el.getAttribute('data-diff-view-mode'),
        rowCells: el.querySelectorAll('[data-diff-row]').length,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      })),
      // 长行到底是被裁还是能滚：读 diff 行的 `<pre>` 自身 scrollWidth / clientWidth
      // 与两级 overflow。**不能看外层容器的 scrollWidth**——grid 列是 `minmax(0, 1fr)`，
      // 内容溢出到单元格之外、外层永远是 scrollWidth === clientWidth，看着「没溢出」
      // 其实已经裁掉了。
      diffRowOverflow: Array.from(document.querySelectorAll('[data-diff-row="change"]'))
        .slice(0, 2)
        .map((row) => {
          const pre = row.querySelector('pre');
          if (!pre) return null;
          return {
            textLen: (pre.textContent ?? '').length,
            preScrollW: pre.scrollWidth,
            preClientW: pre.clientWidth,
            preOverflowX: getComputedStyle(pre).overflowX,
            rowOverflowX: getComputedStyle(row).overflowX,
          };
        }),
    };
    const pre = document.createElement('pre');
    pre.id = 'probe-report';
    pre.textContent = JSON.stringify(report, null, 2);
    document.body.append(pre);
  }, 1200);
}
