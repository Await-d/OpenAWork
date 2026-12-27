import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 守卫：`pages/team/**` 的内联样式不得再用 `outline: 'none'` 抹掉全局 focus ring。
 *
 * `apps/web/src/index.css` 已为 input / select / textarea / button 提供全局
 * `:focus-visible` outline；内联 `outline: 'none'` 优先级更高，会让表单控件
 * 在键盘聚焦时完全无可见反馈（违反「所有可交互元素必须有 focus ring」）。
 * 若确实需要自定义 focus 样式，请改为可见的替代样式而不是清除 outline。
 */

const TEAM_DIR = resolve(process.cwd(), 'src/pages/team');

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (
      (fullPath.endsWith('.ts') || fullPath.endsWith('.tsx')) &&
      !/\.test\.(?:ts|tsx)$/.test(fullPath)
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('team 内联样式 focus ring 守卫', () => {
  it('源码中不再出现内联 outline none', () => {
    const offenders: string[] = [];
    for (const file of collectSourceFiles(TEAM_DIR)) {
      const source = readFileSync(file, 'utf8');
      if (/outline\s*:\s*['"]none['"]/.test(source)) {
        offenders.push(relative(TEAM_DIR, file).split('\\').join('/'));
      }
    }

    expect(offenders).toEqual([]);
  });
});
