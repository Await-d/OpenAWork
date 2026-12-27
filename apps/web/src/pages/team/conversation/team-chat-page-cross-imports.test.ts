import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 契约守卫：`pages/team/**` 对 `pages/chat-page/**` 的跨页 import 必须保持为零。
 *
 * TB-007 已把历史 5 条跨引（history-edit / retry-mode 对话框、标准发送入参装配、
 * thinking 请求归一、dialogue-mode 类型与选项）全部下沉到
 * `components/conversation-runtime/**` 与 `utils/chat/**` 共享层。
 *
 * 为什么仍需要这个测试：历史上那份「历史例外清单」长期靠人眼维护并漂移过两次 ——
 * 一次把已删除的目标继续登记成「现存」，一次漏登记三条真实跨引（登记 3 条、实际 5 条）。
 * 其中标准发送入参装配位于 team 提交主路径上，被误当 chat 遗留物清理会直接打断 team 发送。
 * 现在不再允许新的合法例外：需要共享的实现下沉到共享层。
 *
 * 判据（三向都查，缺一不可）：
 * 1. 代码侧：`pages/team/**` 实际 import 的 chat-page 目标集合 === `REGISTERED_CROSS_IMPORTS`
 *    （恒为空数组）；
 * 2. 文档侧：`conversation/AGENTS.md` 不再声称存在跨引例外或旧错误断言；
 * 3. 共享落点：历史编辑 / 重试对话框由 `components/conversation-runtime/views/**` 导出，
 *    team 侧经共享路径引用。
 */

const WEB_SRC = resolve(process.cwd(), 'src');
const TEAM_DIR = join(WEB_SRC, 'pages', 'team');
const CONTRACT_DOC = join(TEAM_DIR, 'conversation', 'AGENTS.md');

/**
 * 已登记并获准的跨引目标。TB-007 收口后恒为空：任何新跨引都应先下沉共享层。
 */
const REGISTERED_CROSS_IMPORTS: string[] = [];

/** 只收 `.ts` / `.tsx` 源码；测试文件也算（它们同样不该跨引）。 */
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

/**
 * 匹配 `from '…'` / `require('…')` / `import('…')` 后的字面量。
 * 刻意不匹配注释里的路径：注释里的 `pages/chat-page/**` 不带 `from '` 前缀，
 * 而真实 import 语句必然带（type-only import 也一样）。
 */
const IMPORT_TARGET_PATTERN = /(?:from|require|import)\s*\(?\s*'([^']+)'/g;

/**
 * 把相对 import 说明符解析成 `pages/chat-page/...` 形态的规范化目标。
 * 非 chat-page 的 import、以及裸包名返回 null。
 */
function normalizeChatPageTarget(importerFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const absolute = resolve(importerFile, '..', specifier);
  const normalized = relative(WEB_SRC, absolute).split('\\').join('/');
  const withoutExtension = normalized.replace(/\.(?:js|ts|tsx|jsx)$/, '');
  return withoutExtension.startsWith('pages/chat-page/') ? withoutExtension : null;
}

function collectCrossImports(): Array<{ file: string; target: string }> {
  const hits: Array<{ file: string; target: string }> = [];
  for (const file of collectSourceFiles(TEAM_DIR)) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(IMPORT_TARGET_PATTERN)) {
      const target = normalizeChatPageTarget(file, match[1] ?? '');
      if (target) {
        hits.push({ file: relative(WEB_SRC, file).split('\\').join('/'), target });
      }
    }
  }
  return hits;
}

describe('team → chat-page 跨页依赖契约', () => {
  it('代码里的跨引目标集合与登记集合完全一致（TB-007 收口后为 0 条）', () => {
    const actual = [...new Set(collectCrossImports().map((hit) => hit.target))].sort();
    const registered = [...REGISTERED_CROSS_IMPORTS].sort();

    expect(registered).toEqual([]);
    expect(actual).toEqual(registered);
  });

  it('AGENTS.md 不再出现旧错误断言或「现存 5 条跨引」的过期表述', () => {
    // 状态由 `useState` 持有、用户点动作即置非空，旧断言的结论是反的。
    const doc = readFileSync(CONTRACT_DOC, 'utf8');
    const staleClaims = [
      '永远传 null',
      '不会渲染内容',
      '现存 5 条',
      '上表 5 条',
      '跨引 5 条',
    ].filter((claim) => doc.includes(claim));

    expect(staleClaims).toEqual([]);
  });

  it('历史编辑 / 重试对话框从共享视图层导出且 team 经共享路径引用', () => {
    const sharedViewsDir = join(WEB_SRC, 'components', 'conversation-runtime', 'views');
    const cases = [
      {
        file: 'history-edit-dialog.tsx',
        exportMarker: 'export default function HistoryEditInlineEditor',
        teamSpecifier: '../../../components/conversation-runtime/views/history-edit-dialog.js',
      },
      {
        file: 'retry-mode-dialog.tsx',
        exportMarker: 'export default function RetryModeDialog',
        teamSpecifier: '../../../components/conversation-runtime/views/retry-mode-dialog.js',
      },
    ] as const;
    const teamLayout = readFileSync(
      join(TEAM_DIR, 'conversation', 'TeamConversationLayout.tsx'),
      'utf8',
    );

    for (const item of cases) {
      const sharedPath = join(sharedViewsDir, item.file);
      expect(existsSync(sharedPath)).toBe(true);
      expect(readFileSync(sharedPath, 'utf8')).toContain(item.exportMarker);
      expect(teamLayout).toContain(item.teamSpecifier);
    }
  });

  it('共享视图层的对话框不反向依赖 pages/chat-page', () => {
    const sharedViews = [
      'history-edit-dialog.tsx',
      'history-edit-attachments.tsx',
      'retry-mode-dialog.tsx',
    ];
    for (const file of sharedViews) {
      const source = readFileSync(
        join(WEB_SRC, 'components', 'conversation-runtime', 'views', file),
        'utf8',
      );
      expect(source).not.toMatch(/from\s+['"][^'"]*pages\/chat-page/);
    }
  });
});
