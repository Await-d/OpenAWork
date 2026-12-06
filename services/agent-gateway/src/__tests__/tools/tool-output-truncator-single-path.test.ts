import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 动态缩放的三个符号都定义在这里。 */
const DEFINITION_MODULE = join('tools', 'tool-output-truncator.ts');

/**
 * 已废弃的动态缩放入口。
 *
 * 它们以 1M 窗口为分母缩放静态上限：200K 模型的工具输出上限会从 50 KiB 掉到
 * 10 KiB。所以生产路径一直走静态 `truncateToolOutput`，这三个符号全仓零调用方。
 * 本测试把「不得误接」变成红灯 —— 否则接线后模型会突然看不到本该看到的输出，
 * 而现有测试一条都不会失败。
 */
const DEPRECATED_DYNAMIC_ENTRIES = [
  'truncateToolOutputDynamic',
  'truncateToolOutputDynamicUniversal',
] as const;

function listProductionSources(dir: string): string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      collected.push(...listProductionSources(full));
      continue;
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
    collected.push(full);
  }
  return collected;
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

describe('工具输出截断只有一条生产路径', () => {
  it.each(DEPRECATED_DYNAMIC_ENTRIES)('%s 不得在生产代码中被引用', (symbol) => {
    const offenders: string[] = [];
    for (const file of listProductionSources(SRC_ROOT)) {
      if (file.endsWith(DEFINITION_MODULE)) continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      for (const [index, line] of lines.entries()) {
        if (!line.includes(symbol) || isCommentLine(line)) continue;
        offenders.push(`${file.slice(SRC_ROOT.length + 1)}:${index + 1}`);
      }
    }

    // 命中即说明有人把「按 1M 缩放的动态上限」接进了模型视图。改用静态
    // `truncateToolOutput`；确需按窗口缩放请以本会话有效窗口为基准。
    expect(offenders).toEqual([]);
  });

  it('模型视图仍使用静态 truncateToolOutput', () => {
    const source = readFileSync(join(SRC_ROOT, 'message', 'message-to-model-messages.ts'), 'utf8');
    // 正向断言：防止有人把这里的静态调用「顺手升级」成动态版。
    expect(source).toContain('truncateToolOutput(part.tool');
    expect(source).not.toContain('truncateToolOutputDynamic');
  });
});
