import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 契约守卫：`pages/team/**` 对 `pages/chat-page/**` 的跨页 import 必须与
 * `conversation/AGENTS.md`「依赖约束（关键）」段的例外清单**逐条一致**。
 *
 * 为什么需要这个测试：那份清单是「禁止跨引」这条硬约束的唯一例外依据，
 * 但它长期靠人眼维护，已经漂移过两次 —— 一次把已删除的
 * `image-edit-reference-artifacts` type 跨引继续登记成「现存」，
 * 一次漏登记 `prepare-standard-chat-send-input` / `resolve-chat-thinking-request` /
 * `dialogue-mode` 三条真实跨引（2026-11-28 实测：登记 3 条，实际 5 条）。
 * 漏登记的直接后果不是「文档不好看」：`prepare-standard-chat-send-input` 位于
 * team 提交主路径上，被当成「chat 遗留物」清理掉会直接打断 team 的发送。
 *
 * 判据（两向都查，缺一不可）：
 * 1. 代码侧：`pages/team/**` 实际 import 的 chat-page 目标集合 === `REGISTERED_CROSS_IMPORTS`；
 * 2. 文档侧：上面每个目标路径都仍出现在 `conversation/AGENTS.md` 里。
 *
 * 新增合法跨引 → 同时改本文件与 `AGENTS.md`；不想要跨引 → 先消除代码引用。
 */

const WEB_SRC = resolve(process.cwd(), 'src');
const TEAM_DIR = join(WEB_SRC, 'pages', 'team');
const CONTRACT_DOC = join(TEAM_DIR, 'conversation', 'AGENTS.md');

/**
 * 已登记并获准的跨引目标（正斜杠、相对 `src/pages/team/<子目录>` 无关的规范化后缀）。
 * 与 `conversation/AGENTS.md` 的例外表一一对应，顺序无关（比较前会排序）。
 */
const REGISTERED_CROSS_IMPORTS = [
  'pages/chat-page/conversation/composer/prepare-standard-chat-send-input',
  'pages/chat-page/conversation/settings/resolve-chat-thinking-request',
  'pages/chat-page/conversation/views/history-edit-dialog',
  'pages/chat-page/conversation/views/retry-mode-dialog',
  'pages/chat-page/mode/dialogue-mode',
];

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
  it('代码里的跨引目标集合与 AGENTS.md 登记的例外清单完全一致', () => {
    const actual = [...new Set(collectCrossImports().map((hit) => hit.target))].sort();
    const registered = [...REGISTERED_CROSS_IMPORTS].sort();

    expect(actual).toEqual(registered);
  });

  it('AGENTS.md 仍逐条登记了每个获准的跨引目标', () => {
    const doc = readFileSync(CONTRACT_DOC, 'utf8');
    const undocumented = REGISTERED_CROSS_IMPORTS.filter((target) => !doc.includes(target));

    expect(undocumented).toEqual([]);
  });

  it('AGENTS.md 不再断言这两个对话框「team 端不会渲染」', () => {
    // 状态由 `useState` 持有、用户点动作即置非空，旧断言的结论是反的。
    const doc = readFileSync(CONTRACT_DOC, 'utf8');
    const staleClaims = ['永远传 null', '不会渲染内容'].filter((claim) => doc.includes(claim));

    expect(staleClaims).toEqual([]);
  });
});
