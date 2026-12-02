import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BREAKPOINT_VALUES, LEGACY_BREAKPOINT_VALUES } from './breakpoints.js';

/**
 * 断点守卫。
 *
 * 收敛前 `apps/web` 里散落着 22 个不同的断点值，同一视口宽度在不同模块得出互相矛盾
 * 的结论（详见 `breakpoints.ts` 文件头）。收敛本身只是把值统一了一次 —— 没有守卫的话
 * 下一批新增代码会原样把同样的发散重新长回来，而且不会有任何报错。
 *
 * 三道检查：
 *  ① **CSS 文件**：`@media` 里的宽度值必须在 `BREAKPOINTS` 或 `LEGACY_BREAKPOINT_VALUES`
 *     中登记。CSS 无法使用变量（`@media (max-width: var(--bp))` 不合法，项目未接
 *     PostCSS 自定义媒体），所以这条白名单就是它唯一的约束手段。
 *  ② **TS/TSX**：不得出现媒体查询宽度字面量，必须走 `MEDIA` / `BREAKPOINTS` +
 *     `useMediaQuery`。**这一条不是多余**：有若干组件把 CSS 内嵌在 `.tsx` 的模板字符串
 *     里（`InlineQuestionPanel`、`welcome-screen`、`channel-subscription-settings.styles`），
 *     它们绕过了第 ① 条，正是 768 / 900 / 980 这些值藏得最深的地方。
 *  ③ 权威断点值单调递增且不重复（防止手改 token 时写出自相矛盾的定义）。
 *
 * 新增档位时只需改 `breakpoints.ts`：本文件的白名单直接读它的导出，无需同步。
 */

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-diagnostics', 'dist-ssr']);

function collectFiles(dir: string, extensions: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full, extensions));
      continue;
    }
    if (extensions.some((ext) => entry.endsWith(ext))) out.push(full);
  }
  return out;
}

/** 允许出现的断点值 = 权威定义 ∪ 已登记的存量值。 */
const ALLOWED_WIDTHS = new Set<number>([
  ...BREAKPOINT_VALUES,
  ...Object.keys(LEGACY_BREAKPOINT_VALUES).map(Number),
]);

/** CSS 文件的媒体查询宽度。 */
const CSS_WIDTH_QUERY = /@media[^{]*?\((?:min|max)-width:\s*(\d+)px\)/g;

/**
 * TS/TSX 里的媒体查询字面量。
 *
 * 刻意要求**左括号**（`(max-width: 768px)`）而不是裸露的 `max-width: Npx`：
 * 后者会把 `min-width: 0`、`max-width: 380px` 这类**元素尺寸**一并误判成断点。
 */
const LITERAL_MEDIA_QUERY = /['"`][^'"`\n]*?\((?:min|max)-width:\s*(\d+)px\)[^'"`\n]*?['"`]/g;

/**
 * 逐行去掉注释后再匹配。
 *
 * 注释里会正当地出现断点值（例如 `breakpoints.ts` 文件头就在讲 760/768 的收敛历史），
 * 把它们算成违规只会逼人删掉有价值的说明。只处理行级注释与块注释的续行
 * （`*` 开头 / `/*` 开头），不做完整的词法分析 —— 这里的目标是「挡住新增硬编码」，
 * 不是写一个 TS parser。
 */
function stripCommentLines(source: string): string {
  return source
    .split('\n')
    .map((line) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
        return '';
      }
      const lineCommentAt = line.indexOf('//');
      return lineCommentAt === -1 ? line : line.slice(0, lineCommentAt);
    })
    .join('\n');
}

describe('断点守卫', () => {
  it('CSS 里的宽度断点必须在 breakpoints.ts 登记', () => {
    const offenders: string[] = [];

    for (const file of collectFiles(SRC_ROOT, ['.css'])) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(CSS_WIDTH_QUERY)) {
        const value = Number(match[1]);
        if (!ALLOWED_WIDTHS.has(value)) {
          offenders.push(`${relative(SRC_ROOT, file)} → ${String(value)}px`);
        }
      }
    }

    expect(
      offenders,
      '出现未登记的断点值。请先在 apps/web/src/styles/breakpoints.ts 里定义（或在 LEGACY_BREAKPOINT_VALUES 登记），不要在 CSS 里新造宽度。',
    ).toEqual([]);
  });

  it('TS/TSX 不得硬编码媒体查询宽度（含内嵌 CSS 模板串）', () => {
    const offenders: string[] = [];
    // 测试文件里的假查询串不算实现，不纳入守卫。
    const isTestFile = (path: string): boolean => /\.test\.tsx?$/.test(path);

    for (const file of collectFiles(SRC_ROOT, ['.ts', '.tsx'])) {
      if (isTestFile(file)) continue;
      const source = stripCommentLines(readFileSync(file, 'utf8'));
      for (const match of source.matchAll(LITERAL_MEDIA_QUERY)) {
        offenders.push(`${relative(SRC_ROOT, file)} → ${String(match[1])}px`);
      }
    }

    expect(
      offenders,
      '硬编码的宽度查询串。改用 `MEDIA.*` / `BREAKPOINTS.*` 常量 + `useMediaQuery`（apps/web/src/styles/），否则断点会重新发散。',
    ).toEqual([]);
  });

  it('权威断点值彼此不重叠且单调递增', () => {
    const ordered = [...BREAKPOINT_VALUES];
    expect(ordered).toEqual([...ordered].sort((a, b) => a - b));
    expect(new Set(ordered).size).toBe(ordered.length);
  });
});
