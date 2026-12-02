// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  INTENTIONALLY_PLAIN,
  MODEL_VISIBLE_TOOL_NAMES,
  TOOL_VISUAL_ROUTES,
  type ToolVisualRoute,
} from './gateway-tool-catalog.js';

/**
 * 可视化覆盖守卫。
 *
 * 这道守卫要挡的是「新工具接上折叠行文案、却没接渲染路径」这一档——它在界面上
 * **不报错**，只是把结构化结果铺成一张字段表，看起来像一坨 JSON。这种缺陷没人会
 * 当成 bug 报，只会觉得界面有点糙，于是长期没人修。
 *
 * 三条判据：
 * 1. **清单里的每个工具都必须登记路由**（漏登记 = 红灯）；
 * 2. **`intentionally-plain` 必须给出理由**（没有理由的白名单等于把守卫关掉）；
 * 3. **声明了「有专属渲染」的工具，其名字必须真的出现在渲染层源码里**——
 *    这一条挡的是「台账写得很漂亮、代码里其实没接」。
 *
 * 第 3 条用源码扫描而不是渲染探针：探针需要为 100+ 个工具各准备一份样例输出，
 * 成本高且很快过期；而「名字出现在分发链里」是不可伪造的最低证据。
 */
const ROUTES_NEEDING_SOURCE_EVIDENCE: ReadonlySet<ToolVisualRoute> = new Set<ToolVisualRoute>([
  'dedicated-card',
  'desktop-card',
  'search-card',
  'inline-preview',
  'block-preview',
]);

/**
 * 按**前缀**而非逐个名字判定的家族。
 *
 * `codegraph_*` 在 `tool-output-preview.tsx` 里是 `normalized.startsWith('codegraph_')`，
 * 六个工具名一个都没写字面量——这不是漏接，是刻意的家族式分派。
 */
const PREFIX_FAMILIES: Readonly<Record<string, string>> = {
  codegraph_: 'tool-output-preview.tsx 用 startsWith(codegraph_) 分派六个工具',
};

/**
 * 由 `shared-ui` 的通用解析器接管、卡片在 `block-tool-call.tsx` 里就已渲染的工具。
 *
 * 它们的输出形状（`{ path, filePath, diff }` / `{ before, after, … }` /
 * `{ success, files[] }`）会命中 `resolveDiffView` / `buildFileSnapshotChangeResult` /
 * `parseFileChangeResult`，于是 `block-tool-call.tsx` 的 `hasDiff` 为真，
 * `ToolOutputPreview` **根本不会被调到**。在它里面给这些工具写分支就是死代码。
 *
 * 这不是假设：`workspace_review_diff` 曾真实踩过——写完预览组件、加完单测、
 * 截图才发现那条分支从未执行（DOM 里的 `data-diff-view-mode` 仍是 `split`，
 * 而专属预览传的是 `unified`）。第 3 条判据挡的正是这一档。
 */
const SHARED_UI_SHAPE_TOOLS: readonly string[] = [
  'write',
  'edit',
  'multi_edit',
  'workspace_review_diff',
];

/**
 * 渲染层源码根目录。
 *
 * 用 `process.cwd()` 而不是 `import.meta.url`：web 测试跑在 jsdom 环境里，
 * `import.meta.url` 会被改写成 `http://localhost/…`，拿它拼 `fs` 路径得到的是
 * 一个既不是 `file:` 也不是真实目录的地址（实测 `ENOENT .../undefined`）。
 * `vitest` 的 cwd 固定是 `apps/web`。
 */
const RENDER_ROOT = join(process.cwd(), 'src/components/chat/tool-call');
const RENDER_SOURCES = [
  'display/tool-call-display.tsx',
  'display/block-tool-call.tsx',
  'io/tool-output-preview.tsx',
  'shared/desktop-tool-view.ts',
  'shared/web-helpers.ts',
  'shared/inline-tool-set.ts',
  'shared/tool-call-image-source.ts',
  'shared/mcp-builtin-alias.ts',
].map((relative) => readFileSync(join(RENDER_ROOT, relative), 'utf8'));

/**
 * 判定逻辑落在 `@openAwork/shared-ui` 里的那几个：`subagent` 的专属卡片由
 * `tool-call-display.tsx` 用 `isSubagentToolName()` 分流，工具名本身不在 web 侧的
 * 源码里。把定义处一并纳入，否则守卫会把「已经接好」误报成「没接」。
 */
const SHARED_RENDER_ROOT = join(process.cwd(), '..', '..');
const SHARED_RENDER_SOURCES = ['packages/shared-ui/src/tools/subagent-tool-names.ts'].map(
  (relative) => readFileSync(join(SHARED_RENDER_ROOT, relative), 'utf8'),
);

const RENDER_SOURCE = [...RENDER_SOURCES, ...SHARED_RENDER_SOURCES].join('\n');

function matchesPrefixFamily(toolName: string): boolean {
  return Object.keys(PREFIX_FAMILIES).some((prefix) => toolName.startsWith(prefix));
}

describe('工具可视化台账', () => {
  it('清单里的每个工具都登记了路由', () => {
    const missing = MODEL_VISIBLE_TOOL_NAMES.filter(
      (toolName) => TOOL_VISUAL_ROUTES[toolName] === undefined,
    );

    expect(missing).toEqual([]);
  });

  it('台账里没有清单之外的多余条目（避免名字改了台账没跟着改）', () => {
    const known = new Set(MODEL_VISIBLE_TOOL_NAMES);
    const extra = Object.keys(TOOL_VISUAL_ROUTES).filter((toolName) => !known.has(toolName));

    expect(extra).toEqual([]);
  });

  it('`intentionally-plain` 必须写进白名单并给出理由', () => {
    const unjustified = Object.entries(TOOL_VISUAL_ROUTES)
      .filter(([, route]) => route === 'intentionally-plain')
      .map(([toolName]) => toolName)
      .filter((toolName) => {
        const reason = INTENTIONALLY_PLAIN[toolName];
        return typeof reason !== 'string' || reason.trim().length === 0;
      });

    expect(unjustified).toEqual([]);
  });

  it('声明有专属渲染的工具，名字必须真的出现在渲染层源码里', () => {
    const unevidenced = MODEL_VISIBLE_TOOL_NAMES.filter((toolName) => {
      const route = TOOL_VISUAL_ROUTES[toolName];
      if (route === undefined || !ROUTES_NEEDING_SOURCE_EVIDENCE.has(route)) return false;
      if (matchesPrefixFamily(toolName)) return false;
      return !RENDER_SOURCE.includes(toolName);
    });

    expect(unevidenced).toEqual([]);
  });

  it('被 shared-ui 通用解析器接管的工具，台账必须是 shape-based', () => {
    const wrong = SHARED_UI_SHAPE_TOOLS.filter(
      (toolName) => TOOL_VISUAL_ROUTES[toolName] !== 'shape-based',
    );

    expect(wrong).toEqual([]);
  });

  it('被 shared-ui 通用解析器接管的工具，不得在 ToolOutputPreview 里写分支（写了也是死代码）', () => {
    const previewSource = readFileSync(join(RENDER_ROOT, 'io/tool-output-preview.tsx'), 'utf8');
    const offenders = SHARED_UI_SHAPE_TOOLS.filter((toolName) =>
      new RegExp(`normalized === ['"]${toolName}['"]`).test(previewSource),
    );

    expect(offenders).toEqual([]);
  });

  it('前缀家族的说明必须写清楚（防止有人为了过关随手加前缀）', () => {
    for (const [prefix, reason] of Object.entries(PREFIX_FAMILIES)) {
      expect(prefix.endsWith('_'), `前缀「${prefix}」必须以 _ 结尾`).toBe(true);
      expect(reason.trim().length, `前缀「${prefix}」缺少说明`).toBeGreaterThan(0);
    }
  });
});
