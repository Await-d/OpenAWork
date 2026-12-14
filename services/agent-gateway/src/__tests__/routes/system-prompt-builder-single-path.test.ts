import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const DEFINITION_MODULE = join('routes', 'stream-system-prompts.ts');

/**
 * 两个把动态内容混进 stable 段的历史构造器。
 *
 * 它们仍在 `stream-system-prompts.ts` 里导出（既有单测作为槽位顺序快照在用），
 * 但生产路径只允许 `buildTwoPartSystemPrompts`：接错会让每轮变化的动态内容进入
 * 缓存前缀，**每轮前缀哈希都失效**，而且不会有任何测试失败——所以用源码级扫描
 * 把「误接」变成红灯。
 */
const DEPRECATED_BUILDERS = ['buildSystemPromptChain', 'buildRoundSystemMessages'] as const;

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

describe('system prompt 构造器只有一条生产路径', () => {
  it.each(DEPRECATED_BUILDERS)('%s 不得在生产代码中被引用', (builder) => {
    const offenders: string[] = [];
    for (const file of listProductionSources(SRC_ROOT)) {
      if (file.endsWith(DEFINITION_MODULE)) continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      for (const [index, line] of lines.entries()) {
        if (!line.includes(builder) || isCommentLine(line)) continue;
        offenders.push(`${file.slice(SRC_ROOT.length + 1)}:${index + 1}`);
      }
    }

    // 命中即说明有人把动态内容接回了缓存前缀。改用 `buildTwoPartSystemPrompts`。
    expect(offenders).toEqual([]);
  });

  it('生产流式路径仍使用 buildTwoPartSystemPrompts', () => {
    const source = readFileSync(join(SRC_ROOT, 'routes', 'stream-model-round.ts'), 'utf8');
    expect(source).toContain('buildTwoPartSystemPrompts(');
  });
});
