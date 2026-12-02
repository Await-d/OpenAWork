import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '../../message/message-to-model-messages.js';
import { boundSubagentNotices } from '../../message/subagent-notice-budget.js';
import {
  buildBudgetedModelRequest,
  estimateProviderRequestTokens,
  estimateProviderRequestTokensForBudget,
} from '../../routes/stream-model-request.js';
import { extractNativeSystemFromUnifiedMessages } from '../../v2-runtime/upstream/native-message-bridge.js';

function notice(id: string, text: string, state = 'completed'): UnifiedMessage {
  return {
    role: 'synthetic',
    syntheticKind: 'subagent-notice',
    content: `<subagent sessionID="${id}" state="${state}" description="Review">\n${text}\n</subagent>`,
  };
}

describe('subagent notice request budget', () => {
  it('preserves messages and references when all notices fit', () => {
    const messages = [
      { role: 'user', content: 'Continue' },
      notice('child', 'Done'),
    ] satisfies UnifiedMessage[];
    expect(boundSubagentNotices(messages, () => 1_000)).toBe(messages);
  });

  it('replaces long notices with status and a child-session reference without mutating the history', () => {
    const user = { role: 'user', content: 'Continue the original task' } as const;
    const cron = {
      role: 'synthetic',
      content: 'Scheduled run completed',
      syntheticKind: 'subagent-notice',
    } as const;
    const old = notice('child-1', '输出'.repeat(2_000), 'error');
    const recent = notice('child-2', 'Done');
    const messages = [old, cron, user, recent];
    const bounded = boundSubagentNotices(messages, () => 300);

    expect(bounded[0]?.content).toContain('sessionID="child-1" state="error"');
    expect(bounded[0]?.content).toContain('session_read');
    expect(bounded[0]?.content).not.toContain('输出');
    expect(bounded.slice(1)).toEqual([cron, user, recent]);
    expect(old.content).toContain('输出'.repeat(2_000));
  });

  it('bounds a burst of long completions and keeps the newest references first', () => {
    const messages = Array.from({ length: 30 }, (_, i) => notice(`child-${i}`, 'x'.repeat(4_000)));
    const bounded = boundSubagentNotices(messages, () => 220);

    expect(bounded.length).toBeLessThan(messages.length);
    expect(bounded.at(-1)?.content).toContain('sessionID="child-29"');
    expect(bounded.some((message) => message.content === messages[29]?.content)).toBe(false);
  });

  it('leaves no notice payload when ordinary messages already use the request budget', () => {
    const user = { role: 'user', content: 'Continue' } as const;
    expect(boundSubagentNotices([user, notice('child', 'Done')], () => 0)).toEqual([user]);
  });

  it('bounds cron results that share the same synthetic kind', () => {
    const cronNotice: UnifiedMessage = {
      role: 'synthetic',
      syntheticKind: 'subagent-notice',
      content: `<cron sessionID="exec-1" job="nightly">\n${'输出'.repeat(2_000)}\n</cron>`,
    };
    const user = { role: 'user', content: 'Continue' } as const;
    const bounded = boundSubagentNotices([cronNotice, user], () => 200);

    expect(bounded).toHaveLength(2);
    expect(bounded[0]?.content).toContain('<cron sessionID="exec-1" job="nightly">');
    expect(bounded[0]?.content).toContain('session_read');
    expect(bounded[0]?.content).not.toContain('输出');
    expect(cronNotice.content).toContain('输出');
  });
});

describe('request budget estimate for CJK history', () => {
  it('weighs CJK characters as whole tokens so Chinese history is not underestimated', () => {
    const cjk = '中'.repeat(8_000);
    const latin = 'a'.repeat(8_000);
    const build = (text: string) => ({ system: [], messages: [{ content: text }], tools: [] });

    // `/4` 会把 8000 个中文字符读成 ~2000 token（低估约 4 倍）。压缩阈值与子代理
    // 预算现在共用 CJK 加权口径，两个入口都必须落在 8000 以上。
    expect(estimateProviderRequestTokens(build(cjk))).toBeGreaterThan(8_000);
    expect(estimateProviderRequestTokensForBudget(build(cjk))).toBeGreaterThan(8_000);
    // Latin 文本保持 `/4` 的既有比例：修 CJK 不能顺带把英文也放大。
    expect(estimateProviderRequestTokensForBudget(build(latin))).toBe(
      estimateProviderRequestTokens(build(latin)),
    );
    expect(estimateProviderRequestTokens(build(latin))).toBeLessThan(2_100);
  });

  it('reclaims notice budget when the history itself is Chinese-heavy', () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '中'.repeat(10_000) },
      notice('child-a', '输出'.repeat(400)),
    ];
    const route = {
      model: 'test-model',
      contextWindow: 12_000,
      maxOutputTokens: 512,
      maxTokens: 1_000,
    };

    const bounded = buildBudgetedModelRequest({ messages, tools: [], userId: 'test-user', route });
    const serialized = JSON.stringify(bounded.messages);

    expect(serialized).toContain('child-a');
    expect(serialized).not.toContain('输出');
  });
});

describe('model request with subagent completions', () => {
  it('fits a burst of completions into the configured window without changing the system or user messages', () => {
    const ordinaryMessages: UnifiedMessage[] = [
      { role: 'system', content: 's'.repeat(4_000) },
      { role: 'user', content: 'u'.repeat(20_000) },
      { role: 'user', content: 'Can we continue?' },
    ];
    const notifications = Array.from({ length: 12 }, (_, i) =>
      notice(`child-${i}`, '输出'.repeat(2_000)),
    );
    const messages = [...ordinaryMessages.slice(0, -1), ...notifications, ordinaryMessages.at(-1)!];
    const tools = [{ name: 'session_read', description: 't'.repeat(3_000) }];
    const route = {
      model: 'test-model',
      contextWindow: 128_000,
      contextWindowOverride: 9_000,
      maxOutputTokens: 512,
      maxTokens: 1_500,
    };

    const original = extractNativeSystemFromUnifiedMessages(messages);
    expect(estimateProviderRequestTokens({ ...original, tools })).toBeGreaterThan(9_000);

    const bounded = buildBudgetedModelRequest({ messages, tools, userId: 'test-user', route });
    const expected = extractNativeSystemFromUnifiedMessages(ordinaryMessages);
    expect(estimateProviderRequestTokens({ ...bounded, tools })).toBeLessThan(7_500);
    expect(bounded.system).toEqual(expected.system);
    expect(bounded.messages[0]).toEqual(expected.messages[0]);
    expect(bounded.messages.at(-1)).toEqual(expected.messages.at(-1));
    expect(JSON.stringify(bounded.messages)).toContain('child-11');
    expect(JSON.stringify(bounded.messages)).not.toContain('输出');
    expect(notifications[0]?.content).toContain('输出');
  });
});
