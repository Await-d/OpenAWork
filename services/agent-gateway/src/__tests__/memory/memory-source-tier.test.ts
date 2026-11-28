/**
 * 记忆候选来源分层判定（`isNonInteractiveMemorySource`）的纯函数回归。
 *
 * 该判定决定一条候选是进「待确认」（用户此刻就在看这个会话）还是进「候选池」
 * （渠道 / 定时任务 / 子会话，不打扰用户）。这里不碰 DB，只验证判定方向与保守性。
 */
import { describe, expect, it } from 'vitest';
import { isNonInteractiveMemorySource } from '../../memory/memory-source-tier.js';

describe('isNonInteractiveMemorySource', () => {
  it('作用域已是 channel_chat → 非交互', () => {
    expect(
      isNonInteractiveMemorySource({
        metadataJson: '{}',
        scope: { type: 'channel_chat' },
      }),
    ).toBe(true);
  });

  it('metadata.source = channel → 非交互', () => {
    expect(
      isNonInteractiveMemorySource({
        metadataJson: JSON.stringify({ source: 'channel', channelChatId: 'c-1' }),
        scope: { type: 'user' },
      }),
    ).toBe(true);
  });

  it('metadata.source = cron（定时任务会话）→ 非交互', () => {
    expect(
      isNonInteractiveMemorySource({
        metadataJson: JSON.stringify({ source: 'cron' }),
        scope: { type: 'user' },
      }),
    ).toBe(true);
  });

  it('带 parentSessionId（task / 交接子会话）→ 非交互', () => {
    expect(
      isNonInteractiveMemorySource({
        metadataJson: JSON.stringify({ parentSessionId: 's-parent', createdByTool: 'task' }),
        scope: { type: 'workspace' },
      }),
    ).toBe(true);
  });

  it('普通 chat metadata 与 workspace 作用域 → 交互（保持待确认）', () => {
    expect(
      isNonInteractiveMemorySource({
        metadataJson: '{}',
        scope: { type: 'workspace' },
      }),
    ).toBe(false);
  });

  it('metadata 不是合法 JSON → 保守按交互处理且不抛错', () => {
    expect(
      isNonInteractiveMemorySource({
        metadataJson: '{not-json',
        scope: { type: 'user' },
      }),
    ).toBe(false);
  });

  it('空串 parentSessionId 不算子会话', () => {
    expect(
      isNonInteractiveMemorySource({
        metadataJson: JSON.stringify({ parentSessionId: '   ' }),
        scope: { type: 'user' },
      }),
    ).toBe(false);
  });
});
