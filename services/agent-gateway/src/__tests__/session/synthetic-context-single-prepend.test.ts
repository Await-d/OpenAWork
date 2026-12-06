import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** legacy `{role, content}` 重载的定义处。 */
const LEGACY_DEFINITION = join('routes', 'stream-system-prompts.ts');
/** 生产入口 `injectSyntheticRequestContextUnified` 的定义处。 */
const UNIFIED_DEFINITION = join('routes', 'stream-model-round.ts');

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

/**
 * 合成上下文注入的**单入口**守卫。
 *
 * 为什么需要：`injectSyntheticRequestContextUnified` 的幂等判据是
 * `content.startsWith('<system-reminder>\n')` —— 一旦某条 user 消息已带 envelope，
 * 它**直接跳过**。这意味着若出现第二个 prepend 点、且更早执行，后来者会静默丢失，
 * 而现有测试一条都不会失败。
 *
 * 当前状态：legacy 重载 `injectSyntheticRequestContext`（`stream-system-prompts.ts`）
 * 已是纯死代码（零调用点），生产只走 Unified 版本、只在一个编排点调用。本测试把
 * 这两条事实钉住。
 */
describe('合成上下文注入只有一条生产路径', () => {
  it('legacy injectSyntheticRequestContext 不得被任何生产代码调用', () => {
    const offenders: string[] = [];
    for (const file of listProductionSources(SRC_ROOT)) {
      if (file.endsWith(LEGACY_DEFINITION)) continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      for (const [index, line] of lines.entries()) {
        if (isCommentLine(line)) continue;
        // 匹配「调用」；Unified 变体的名字里也含这段前缀，用词边界排除它。
        if (!/\binjectSyntheticRequestContext\s*\(/.test(line)) continue;
        offenders.push(`${file.slice(SRC_ROOT.length + 1)}:${index + 1}`);
      }
    }

    // 一旦被调用就会与 Unified 版本争夺同一条 user 消息：
    // 先执行的那个占据 envelope，后执行的被 `startsWith` 跳过 —— 静默丢一份上下文。
    expect(offenders).toEqual([]);
  });

  it('生产注入点恰好一处（在 stream-model-round 的组装处）', () => {
    const callSites: string[] = [];
    for (const file of listProductionSources(SRC_ROOT)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      for (const [index, line] of lines.entries()) {
        if (isCommentLine(line)) continue;
        if (!line.includes('injectSyntheticRequestContextUnified')) continue;
        // 定义行本身不算调用点。
        if (/\bexport function\b/.test(line)) continue;
        callSites.push(`${file.slice(SRC_ROOT.length + 1)}:${index + 1}`);
      }
    }

    expect(callSites).toHaveLength(1);
    expect(callSites[0]?.startsWith(UNIFIED_DEFINITION)).toBe(true);
  });
});
