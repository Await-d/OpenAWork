import { describe, expect, it } from 'vitest';
import type { RunEvent } from '@openAwork/shared';
import { buildAssistantEventMessageContent } from '../../session/assistant-event-message.js';

function readPayloadSummary(event: RunEvent): string {
  const content = buildAssistantEventMessageContent(event);
  expect(content).not.toBeNull();
  expect(content).toHaveLength(1);
  const first = content?.[0];
  expect(first?.type).toBe('text');
  if (!first || first.type !== 'text') {
    throw new Error('expected text assistant event content');
  }

  return (JSON.parse(first.text) as { payload: { summary: string } }).payload.summary;
}

function readPayloadTitle(event: RunEvent): string {
  const content = buildAssistantEventMessageContent(event);
  expect(content).not.toBeNull();
  const first = content?.[0];
  expect(first?.type).toBe('text');
  if (!first || first.type !== 'text') {
    throw new Error('expected text assistant event content');
  }

  return (JSON.parse(first.text) as { payload: { title: string } }).payload.title;
}

describe('assistant event message', () => {
  it('uses compact as the user-facing compaction title', () => {
    const title = readPayloadTitle({
      type: 'compaction',
      summary: '已预防性压缩较早消息。',
      trigger: 'automatic',
      phase: 'completed',
      cause: 'proactive_near_overflow',
      strategy: 'runtime_replace',
    });

    expect(title).toBe('compact');
  });

  it('renders compaction summary without exposing internal strategy aliases', () => {
    const summary = readPayloadSummary({
      type: 'compaction',
      summary: '已预防性压缩较早消息。',
      trigger: 'automatic',
      phase: 'completed',
      cause: 'proactive_near_overflow',
      strategy: 'runtime_replace',
      compactedMessages: 12,
      representedMessages: 64,
    });

    expect(summary).toContain('已预防性压缩较早消息。');
    expect(summary).toContain('新增压缩：12 条');
    expect(summary).toContain('累计覆盖：64 条');
    expect(summary).not.toContain('恢复策略：');
  });

  it('keeps fallback compaction summary free of alias explanations', () => {
    const summary = readPayloadSummary({
      type: 'compaction',
      summary: '压缩 LLM 失败，已回退到结构化摘要。',
      trigger: 'manual',
      phase: 'failed',
      cause: 'manual',
      strategy: 'summary_only',
    });

    expect(summary).toContain('压缩 LLM 失败，已回退到结构化摘要。');
    expect(summary).not.toContain('恢复策略：');
  });

  // 不变量：用户轮不得被镜像成 `role='assistant'` 消息。
  //
  // 网关会把「可展示的 run event」镜像成一条 assistant 消息（`session-run-events.ts`
  // 的 `mirrorDisplayableRunEventAsMessage`）。一旦 `user_message` 走到那里，历史里就
  // 会多出一条「助手重复了用户刚说的话」——而真正的用户消息已经在 `message_v2` 里
  // 有一份，刷新后两条并存、且删不掉。此前它只是靠「没有对应分支」偶然为 null，
  // 这里用断言把显式分支锁住。
  it('never mirrors a user_message run event as an assistant message', () => {
    const content = buildAssistantEventMessageContent({
      type: 'user_message',
      messageId: 'msg-user-1',
      text: '顺便把这个也改掉',
    });

    expect(content).toBeNull();
  });

  it('keeps mirroring null for permission interactions', () => {
    expect(
      buildAssistantEventMessageContent({
        type: 'permission_asked',
        requestId: 'req-perm-1',
        toolName: 'bash',
        scope: 'bash: ls -la',
        reason: '需要批准',
        riskLevel: 'low',
      }),
    ).toBeNull();
  });

  it('does not invent a replacement strategy label for intermediate compaction passes', () => {
    const summary = readPayloadSummary({
      type: 'compaction',
      summary: '上下文超限，已截断 3 个大型工具输出。',
      trigger: 'automatic',
      phase: 'completed',
      cause: 'usage_overflow',
      compactedMessages: 3,
    });

    expect(summary).toContain('上下文超限，已截断 3 个大型工具输出。');
    expect(summary).not.toContain('恢复策略：');
  });
});
