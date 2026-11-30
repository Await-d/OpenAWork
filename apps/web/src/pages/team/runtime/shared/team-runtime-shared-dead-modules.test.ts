import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 守卫：`runtime/shared/**` 不允许攒死代码。
 *
 * 为什么需要这个测试：`runtime/shared/` 是「跨 tab 共享组件」目录，删掉最后一个使用者时
 * 没有任何机制会提醒你，于是它悄悄攒了一批零引用模块 —— 2026-11-30 实测清出四个：
 * `WorkflowPackageSelector.tsx`（116 行）/ `BuddyCard.tsx`（81 行）/
 * `WorkflowTemplateEditor.tsx`（148 行）/ `AdapterConfigPanel.tsx`（78 行）。
 *
 * 危害不是多占几 KB，而是**读代码的人会把死文件当成活的入口**，两个真实案例：
 * - `WorkflowPackageSelector` 的空格键未 `preventDefault()` 被当成「待修的 a11y 缺陷」
 *   登记进了台账，实际它从未被任何组件渲染，正确处置是删除；
 * - `AdapterConfigPanel.tsx` 与 `WorkflowEditor.tsx` 里的同名导出是**两份重复实现**，
 *   真正被 `tabs/governance/team-runtime-settings-panel.tsx` 用的是后者；只靠 grep 组件名
 *   会数出「3 处引用、看着挺活」，改的人极可能改到死的那一份。
 * 本守卫按 **import 说明符**判定，天然能区分「同名但不同文件」。
 *
 * 判据（两条，缺一不可）：
 * 1. 存活：`runtime/shared/` 下每个非测试模块，必须被 `pages/team/**` 内**至少一个其它文件**
 *    import（测试文件也算引用者，否则「只有测试没有实现入口」的模块会被误判）。
 * 2. 登记：**只**被 `*.test.*` 引用的模块，必须出现在 `TEST_ONLY_MODULES` 里，双向比对
 *    （多登记一条 / 少登记一条都红），且登记项文件必须仍然存在 —— 将来接线或删除它时，
 *    本守卫会强制同步这份技术债清单，不允许静默漂移。
 *
 * 判定口径是「import 语句」而不是「字符串出现在文件里」：注释里提到某个组件不算引用，
 * 这与 `conversation/team-chat-page-cross-imports.test.ts` 的扫描口径保持一致。
 */

const WEB_SRC = resolve(process.cwd(), 'src');
const TEAM_DIR = join(WEB_SRC, 'pages', 'team');
const SHARED_DIR = join(TEAM_DIR, 'runtime', 'shared');

/**
 * 允许「只被测试引用」的模块（相对 `TEAM_DIR`，正斜杠）。**当前为空，这是有意为之。**
 *
 * 曾怀疑 `RolePromptPreviewPanel.tsx` 属于此类（981 行、2026-11-23 才被 a97aa809 动过），
 * 实测是**活代码**：`tabs/conversation/CrossLayerConversationView.tsx:23`、
 * `tabs/conversation/LayeredConversationView.tsx:22`、`views/TeamTemplatesPage.tsx:43` 三处真实引用。
 * 误判来源就是「按组件名 grep + 截断输出」—— 这正是不该用它替代 import 判定的理由。
 *
 * 将来若真的出现只在测试里用的模块，请先确认为什么不接线；确属「保留待接线」的，
 * 在这份清单里登记并写明去向与决定人。
 */
const TEST_ONLY_MODULES: string[] = [];

/** NodeNext 口径下 import 说明符带 `.js`，候选扩展名要同时覆盖 `.ts` / `.tsx`。 */
const MODULE_EXTENSIONS = ['.ts', '.tsx'];

/** 匹配 `from '…'` / `import '…'` / `import('…')`；注释里的路径不带这些前缀。 */
const SPECIFIER_PATTERN = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

const TEST_FILE_PATTERN = /\.test\.(?:ts|tsx)$/;

function isTestFile(file: string): boolean {
  return TEST_FILE_PATTERN.test(file);
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (fullPath.endsWith('.ts') || fullPath.endsWith('.tsx')) {
      files.push(fullPath);
    }
  }
  return files;
}

function extractSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(SPECIFIER_PATTERN)) {
    const specifier = match[1];
    if (specifier) specifiers.push(specifier);
  }
  return specifiers;
}

/** 匹配 `export function X` / `export const X` / `export interface X` / `export type X` / `export class X`。 */
const EXPORT_DECLARATION_PATTERN =
  /^\s*export\s+(?:async\s+)?(?:function|const|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;

function extractExportNames(source: string): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(EXPORT_DECLARATION_PATTERN)) {
    const name = match[1];
    if (name) names.push(name);
  }
  return names.sort();
}

/** 把相对说明符解析成磁盘上可能存在的模块路径（不检查存在性，由读取侧决定）。 */
function resolveModuleCandidates(fromFile: string, specifier: string): string[] {
  if (!specifier.startsWith('.')) return [];
  const resolved = resolve(dirname(fromFile), specifier);
  const stem = resolved.endsWith('.js') ? resolved.slice(0, -'.js'.length) : resolved;
  return [stem, join(stem, 'index')].flatMap((base) =>
    MODULE_EXTENSIONS.map((extension) => `${base}${extension}`),
  );
}

/** 模块绝对路径 → 引用它的文件集合。 */
function buildReferenceMap(files: string[]): Map<string, Set<string>> {
  const referencedBy = new Map<string, Set<string>>();
  for (const file of files) {
    for (const specifier of extractSpecifiers(readFileSync(file, 'utf8'))) {
      for (const candidate of resolveModuleCandidates(file, specifier)) {
        const referrers = referencedBy.get(candidate) ?? new Set<string>();
        referrers.add(file);
        referencedBy.set(candidate, referrers);
      }
    }
  }
  return referencedBy;
}

function toTeamRelative(file: string): string {
  return relative(TEAM_DIR, file).split('\\').join('/');
}

function collectSharedModules(referencedBy: Map<string, Set<string>>) {
  return collectSourceFiles(SHARED_DIR)
    .filter((file) => !isTestFile(file))
    .map((file) => ({ file, referrers: referencedBy.get(file) ?? new Set<string>() }));
}

describe('runtime/shared 模块存活守卫', () => {
  const referencedBy = buildReferenceMap(collectSourceFiles(TEAM_DIR));
  const modules = collectSharedModules(referencedBy);

  it('runtime/shared 下不存在零引用模块', () => {
    const orphans = modules
      .filter(({ referrers }) => referrers.size === 0)
      .map(({ file }) => toTeamRelative(file));

    expect(orphans).toEqual([]);
  });

  it('仅被测试引用（没有生产引用者）的模块必须显式登记', () => {
    const testOnly = modules
      .filter(({ referrers }) => referrers.size > 0)
      .filter(({ referrers }) => Array.from(referrers).every(isTestFile))
      .map(({ file }) => toTeamRelative(file))
      .sort();

    expect(testOnly).toEqual([...TEST_ONLY_MODULES].sort());

    for (const entry of TEST_ONLY_MODULES) {
      expect(existsSync(join(TEAM_DIR, entry)), `登记项已不存在：${entry}`).toBe(true);
    }
  });
});

/**
 * 守卫：单文件内的**导出级**收敛。
 *
 * 文件级守卫（上面两条）有个盲区：只要文件里**任意一个**导出被 import，整个文件就算「活」，
 * 里面剩下的零引用导出可以无限期躺着。`WorkflowEditor.tsx` 就是这样 —— 三个导出里
 * `WorkflowSelector`（T-07）与 `WorkflowEditor`（T-06）零引用，只有 `AdapterConfigPanel` 是活的，
 * 而文件级守卫一直判它「存活」，于是 TB-012 被误登记成「给编辑器补三态」的 UI 缺陷。
 *
 * 判据：`WorkflowEditor.tsx` 的导出集合必须**恰为** `['AdapterConfigPanel']`。
 * 想往这里加导出，请先确认有真实使用者，再改本条断言 —— 断言就是变更审阅点。
 *
 * 为什么不推广到整个 `runtime/shared/`：2026-12-01 实测会冒出 40+ 条，其中
 * `TeamIcons.tsx` 的 40 个图标是「待接线」而非死代码，`*Props` 类型导出也属正常
 * （props 类型由组件签名内联推导，不需要具名引用）。要推广必须先设计白名单 +
 * 精确解析具名绑定 —— 纯词匹配会被 import **路径字符串**骗过（`'…/WorkflowEditor.js'`
 * 会让 `WorkflowEditor` 看起来有引用），这正是本条只盯单文件的原因。见台账 TB-013。
 */
describe('WorkflowEditor.tsx 导出收敛守卫', () => {
  it('只允许导出 AdapterConfigPanel', () => {
    const source = readFileSync(join(SHARED_DIR, 'WorkflowEditor.tsx'), 'utf8');

    expect(extractExportNames(source)).toEqual(['AdapterConfigPanel']);
  });
});
