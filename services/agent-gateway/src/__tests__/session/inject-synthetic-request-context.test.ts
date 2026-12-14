import { describe, expect, it } from 'vitest';

import { injectSyntheticRequestContextUnified } from '../../routes/stream-model-round.js';
import type { UnifiedMessage } from '../../message/message-to-model-messages.js';

describe('injectSyntheticRequestContextUnified', () => {
  const ctx = {
    injectedPrompt: null,
    capabilityContext: 'CAPS',
    companionPrompt: null,
  };

  it('prepends a <system-reminder> envelope to the latest user message when none is present', () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'do thing' },
    ];

    const result = injectSyntheticRequestContextUnified(messages, ctx);

    expect(result[0]!.content).toBe('hello');
    expect(result[1]!.content).toBe('hi');
    expect(result[2]!.content).toBe('<system-reminder>\nCAPS\n</system-reminder>\n\ndo thing');
  });

  // Regression for the websearch low-cache-hit bug. When the latest user
  // message already carries a persisted `<system-reminder>` envelope (post-
  // fix sessions write it as a `synthetic: true` text part in DB), the
  // legacy in-memory injector must not double-prepend — otherwise the
  // upstream Anthropic / OpenAI prompt-cache prefix mutates between rounds
  // and we re-encounter the bug we are trying to fix.
  it('skips injection when the latest user message already starts with <system-reminder>', () => {
    const persisted = '<system-reminder>\nCAPS\n</system-reminder>\nactual user text';
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'old turn' },
      { role: 'assistant', content: 'old reply' },
      { role: 'user', content: persisted },
    ];

    const result = injectSyntheticRequestContextUnified(messages, ctx);

    expect(result[2]!.content).toBe(persisted);
    // Earlier user messages must never be touched either — the bug was
    // specifically that the legacy injector mutated *whichever* message
    // happened to be the latest user turn, breaking byte identity for
    // earlier user messages across turns.
    expect(result[0]!.content).toBe('old turn');
  });

  it('returns messages untouched when the synthetic block is empty', () => {
    const messages: UnifiedMessage[] = [{ role: 'user', content: 'hello' }];
    const result = injectSyntheticRequestContextUnified(messages, {
      injectedPrompt: null,
      capabilityContext: null,
      companionPrompt: null,
    });
    expect(result[0]!.content).toBe('hello');
  });

  it('用户记忆块随用户消息注入（不挂 system 尾段，记忆更新不打断历史缓存）', () => {
    const messages: UnifiedMessage[] = [{ role: 'user', content: 'remember this' }];
    const result = injectSyntheticRequestContextUnified(messages, {
      injectedPrompt: null,
      capabilityContext: null,
      companionPrompt: null,
      memoryBlock: '<user-memory>\n- 用户偏好：中文\n</user-memory>',
    });

    expect(result[0]!.content).toContain('<user-memory>');
    expect(result[0]!.content).toContain('用户偏好：中文');
    expect(result[0]!.content).toContain('remember this');
  });

  it('only modifies the latest user message even when several user messages exist', () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'third' },
    ];

    const result = injectSyntheticRequestContextUnified(messages, ctx);

    expect(result[0]!.content).toBe('first');
    expect(result[2]!.content).toBe('second');
    expect(result[4]!.content).toBe('<system-reminder>\nCAPS\n</system-reminder>\n\nthird');
  });

  // 唤醒轮（`continueFromHistory`）没有本轮用户消息：最后一条 user 消息属于**上一轮**。
  // 就地注入等于改写历史字节，那条消息之后的 prompt-cache 前缀失效；下一轮用户再发言时
  // 注入的前缀又消失。`appendAsMessage` 让注入变成「末尾追加一条新消息」，只动尾部。
  it('appendAsMessage 时历史原样保留，只在末尾追加一条合成消息', () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '上一轮提问' },
      { role: 'assistant', content: '上一轮回复' },
    ];

    const result = injectSyntheticRequestContextUnified(messages, ctx, { appendAsMessage: true });

    expect(result).toHaveLength(3);
    expect(result[0]!.content).toBe('上一轮提问');
    expect(result[1]!.content).toBe('上一轮回复');
    expect(result[2]!.role).toBe('user');
    expect(result[2]!.content).toBe('<system-reminder>\nCAPS\n</system-reminder>');
  });
});
