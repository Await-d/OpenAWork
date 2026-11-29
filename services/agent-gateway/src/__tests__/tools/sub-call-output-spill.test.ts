import { describe, expect, it, vi } from 'vitest';

/**
 * 落盘模块的契约。
 *
 * 重点不在「写进去能读出来」（那是平凡用例），而在三件事：
 *   1. **类型必须原样还原** —— `read` 返回对象、`grep` 返回裸字符串，把对象读成字符串
 *      会让脚本里 `.content` 静默变成 undefined（不报错，比报错难查得多）；
 *   2. **落盘键必须合法** —— `SAFE_ID_PATTERN` 不允许 `:`，键不合法时 spill 会**静默**
 *      写入失败，表现为「功能上线了但永远没有全文」；
 *   3. **失败必须吞掉** —— 这是加速层，写不进去只能让重放退化成预览，绝不能让工具执行失败。
 */

/** `vi.mock` 会被提升到 import 之前，因此共享状态必须用 `vi.hoisted` 建。 */
const { files } = vi.hoisted(() => ({ files: new Map<string, string>() }));

vi.mock('../../tools/tool-output-spill.js', () => ({
  spillToolOutput: (input: { sessionId: string; toolCallId: string; content: string }) => {
    files.set(`${input.sessionId}/${input.toolCallId}`, input.content);
    return `${input.sessionId}/${input.toolCallId}`;
  },
  readSpilledToolOutput: (sessionId: string, toolCallId: string) =>
    files.get(`${sessionId}/${toolCallId}`) ?? null,
}));

import {
  readSubCallOutput,
  spillSubCallOutput,
  subCallSpillKey,
} from '../../tools/sandbox/sub-call-output-spill.js';

const SESSION = 'session-spill';
const TOOL_CALL = 'call-abc123';

describe('子调用全文落盘', () => {
  it('字符串输出原样还原（grep / glob 是裸字符串）', () => {
    const output = 'a.ts:12:TODO\nb.ts:3:TODO';
    spillSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 0, output });

    const record = readSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 0 });

    expect(record?.kind).toBe('string');
    expect(record?.value).toBe(output);
  });

  it('对象输出还原成对象，字段不丢（read 的正文在 .content）', () => {
    const output = { path: 'a.ts', content: 'export const x = 1;', truncated: false };
    spillSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 1, output });

    const record = readSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 1 });

    expect(record?.kind).toBe('json');
    // 关键：不是字符串，`(await tools.read(p)).content` 才不会变成 undefined。
    expect(record?.value).toEqual(output);
    expect((record?.value as { content?: unknown }).content).toBe('export const x = 1;');
  });

  it('不同 index 互不覆盖', () => {
    spillSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 2, output: 'first' });
    spillSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 3, output: 'second' });

    expect(readSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 2 })?.value).toBe(
      'first',
    );
    expect(readSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 3 })?.value).toBe(
      'second',
    );
  });

  it('没有落盘时返回 null（调用方回退 preview）', () => {
    expect(
      readSubCallOutput({ sessionId: SESSION, toolCallId: 'never-written', index: 0 }),
    ).toBeNull();
  });

  it('含非法字符的 toolCallId 走 hash，且仍能读回', () => {
    // 真实场景：历史/第三方客户端的 id 可能带 `:` 或 `#`，而 spill 的正则不允许。
    const unsafe = 'call:with:colons';
    const key = subCallSpillKey(unsafe, 0);

    expect(key).not.toContain(':');
    expect(key.endsWith('__c0')).toBe(true);

    spillSubCallOutput({ sessionId: SESSION, toolCallId: unsafe, index: 0, output: 'ok' });
    expect(readSubCallOutput({ sessionId: SESSION, toolCallId: unsafe, index: 0 })?.value).toBe(
      'ok',
    );
  });

  it('超长 toolCallId 也产出合法键（不与 128 字符上限冲突）', () => {
    const long = 'a'.repeat(300);
    const key = subCallSpillKey(long, 12);

    expect(key.length).toBeLessThanOrEqual(128);
    expect(key.endsWith('__c12')).toBe(true);
  });

  it('不可序列化的输出不抛错，读回为 null', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(() =>
      spillSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 9, output: circular }),
    ).not.toThrow();
    expect(readSubCallOutput({ sessionId: SESSION, toolCallId: TOOL_CALL, index: 9 })).toBeNull();
  });
});
