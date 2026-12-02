/**
 * 「模态对话必须走应用内弹窗」的接线守卫。
 *
 * 原生 `confirm()` / `alert()` / `prompt()` 会阻塞主线程（流式输出 / 终端心跳一起
 * 停住）、脱离应用主题、无法承载校验与危险态，桌面端 webview 里外观也不受控。
 * 因此 web / desktop / shared-ui 三处源码里**不得再出现**这三个调用，唯一允许的实现是
 * `packages/shared-ui/src/feedback/app-dialogs.tsx`（它内部的降级兜底）。
 *
 * 为什么用源码扫描而不是渲染测试：要守住的是「全仓不再新增原生对话框」这条规则，
 * 逐个组件渲染验证既覆盖不全、也会随实现漂移；一条目录级字符串断言即可挡住
 * 「顺手写个 window.confirm 更快」这类回退。与 `sidebar-recency-parity.test.ts`
 * 的守卫同源。
 *
 * 同时锁住宿主接线：`<AppDialogHost />` 必须挂在 web / desktop 两个 App 根上，
 * 否则 `confirmAction()` / `promptAction()` 只能退化为原生对话框（功能不坏但体验回退）。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 仓库根：向上找到含 `workspaces` 字段的 `package.json`。
 *
 * 不用 `import.meta.url`：web 的 vitest 跑在 jsdom 下，模块 URL 不是 file scheme
 * （`fileURLToPath` 会抛 “The URL must be of scheme file”）。
 */
function findRepoRoot(start: string): string {
  let current = start;
  for (let depth = 0; depth < 8; depth += 1) {
    const manifestPath = path.join(current, 'package.json');
    if (existsSync(manifestPath) && readFileSync(manifestPath, 'utf8').includes('"workspaces"')) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return start;
}

const REPO_ROOT = findRepoRoot(process.cwd());

const SCAN_ROOTS = ['apps/web/src', 'apps/desktop/src', 'packages/shared-ui/src'];

/** 唯一允许调用原生对话框的文件（宿主未挂载时的降级实现）。 */
const NATIVE_DIALOG_ALLOWLIST = new Set(['packages/shared-ui/src/feedback/app-dialogs.tsx']);

/** 原生对话框的三个入口：全仓禁用。 */
const NATIVE_DIALOG_CALL = /\bwindow\.(?:confirm|alert|prompt)\s*\(/;

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);

function collectSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/\.(ts|tsx)$/.test(entry.name)) continue;
    if (/\.test\.(ts|tsx)$/.test(entry.name)) continue;
    if (/\.d\.ts$/.test(entry.name)) continue;
    out.push(full);
  }
}

function toRepoRelative(absolutePath: string): string {
  return path.relative(REPO_ROOT, absolutePath).split(path.sep).join('/');
}

describe('二次确认弹窗接线', () => {
  it('web / desktop / shared-ui 源码里不再使用原生 confirm / alert / prompt', () => {
    const offenders: string[] = [];

    for (const root of SCAN_ROOTS) {
      const absoluteRoot = path.join(REPO_ROOT, root);
      if (!statSync(absoluteRoot).isDirectory()) continue;

      const files: string[] = [];
      collectSourceFiles(absoluteRoot, files);

      for (const file of files) {
        const relative = toRepoRelative(file);
        if (NATIVE_DIALOG_ALLOWLIST.has(relative)) continue;
        if (NATIVE_DIALOG_CALL.test(readFileSync(file, 'utf8'))) {
          offenders.push(relative);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it.each([
    ['web', 'apps/web/src/App.tsx'],
    ['desktop', 'apps/desktop/src/App.tsx'],
  ])('%s 的应用根挂载了 <AppDialogHost />', (_label, relativePath) => {
    const source = readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');

    expect(source).toContain('AppDialogHost');
    expect(source).toContain('<AppDialogHost />');
  });
});
