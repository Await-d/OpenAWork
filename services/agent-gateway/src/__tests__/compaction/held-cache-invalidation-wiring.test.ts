import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * held 摘要缓存的**接线守卫**。
 *
 * `HeldSummaryCache` 自身的失效语义由 `held-summary-cache.test.ts` 覆盖，但「谁在什么时候
 * 调它」是另一回事：缓存按 `history / tail / model / config` 四个签名字段判定，停止与删除
 * 都不会改这四个字段里的任何一个——会话被停止后历史没变、被删除后缓存仍留着一条指向已
 * 不存在会话的摘要。
 *
 * 漏调不会报错、不会让任何既有用例失败，只会在下一次压缩时静默接管一份**来自上一个回合
 * 边界**的摘要。因此这里用源码扫描把三条收口路径钉住。
 */

function readSource(relativePath: string): string {
  return fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

describe('held 摘要缓存的失效接线', () => {
  it('停止会话时作废该会话的 held 摘要', () => {
    const source = readSource('../../routes/stream-routes-plugin.ts');
    expect(source).toContain('heldSessionCompactionCache.invalidate(sessionId)');
  });

  it('删除会话（含整树删除）时作废 held 摘要', () => {
    const source = readSource('../../session/session-tree-delete.ts');
    expect(source).toContain('heldSessionCompactionCache.invalidate(id)');
  });

  it('正式压缩提交后作废，避免同一份 held 摘要被第二次消费', () => {
    const source = readSource('../../session/session-compaction.ts');
    expect(source).toContain('heldSessionCompactionCache.invalidate(input.sessionId)');
  });
});
