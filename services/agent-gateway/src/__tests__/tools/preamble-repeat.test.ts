/**
 * 「跨轮 preamble 重复率」埋点的契约（T-08）。
 *
 * 这是**给决策供数据**的埋点，不是功能：它唯一要保证的是「别把不重复的算成重复、
 * 别把重复的漏掉」。因此测试集中在提取口径与三种不打日志的情形上。
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  extractReadOnlyPreamble,
  forgetCodeRunPreamble,
  recordCodeRunPreamble,
  resetCodeRunPreambleForTest,
} from '../../tools/sandbox/code-runtime/preamble-repeat.js';

beforeEach(() => {
  resetCodeRunPreambleForTest();
});

describe('extractReadOnlyPreamble：只取开头连续的只读调用', () => {
  it('遇到第一个副作用工具就停止', () => {
    const code = `
      const files = await tools.glob({ pattern: '**/*.ts' });
      const body = await tools.read({ path: files[0] });
      await tools.write({ path: 'x.md', content: body });
      await tools.read({ path: 'y.md' });
    `;
    // 末尾那次 read 不算 preamble —— 它已经在写入之后了。
    expect(extractReadOnlyPreamble(code)).toEqual(['glob', 'read']);
  });

  it('开头就是副作用工具时返回空序列', () => {
    expect(extractReadOnlyPreamble(`await tools.bash({ command: 'ls' });`)).toEqual([]);
  });

  it('保留调用顺序，不去重排序', () => {
    const code = `await tools.read({}); await tools.glob({}); await tools.read({});`;
    expect(extractReadOnlyPreamble(code)).toEqual(['read', 'glob', 'read']);
  });

  it('支持 tools.call 的字面量形态', () => {
    expect(extractReadOnlyPreamble(`await tools.call('read', { path: 'a' });`)).toEqual(['read']);
  });

  it('没有子调用时返回空序列', () => {
    expect(extractReadOnlyPreamble('return { ok: true };')).toEqual([]);
  });
});

describe('recordCodeRunPreamble：三种情形不打日志', () => {
  it('该会话第一轮（无可比数据）返回 undefined', () => {
    const result = recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-1',
      code: `await tools.glob({});`,
    });
    expect(result).toBeUndefined();
  });

  it('同一 toolCallId 的重放不算新的一轮', () => {
    recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-1',
      code: `await tools.glob({}); await tools.read({});`,
    });
    const replay = recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-1',
      code: `await tools.glob({}); await tools.read({});`,
    });
    expect(replay).toBeUndefined();
  });

  it('没有公共前缀时返回 undefined', () => {
    recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-1',
      code: `await tools.glob({});`,
    });
    const next = recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-2',
      code: `await tools.read({});`,
    });
    expect(next).toBeUndefined();
  });
});

describe('recordCodeRunPreamble：有重复时回报前缀长度', () => {
  it('连续两轮同样的 glob → read 前导', () => {
    recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-1',
      code: `await tools.glob({}); await tools.read({}); await tools.write({});`,
    });
    const next = recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-2',
      code: `await tools.glob({}); await tools.read({}); await tools.bash({});`,
    });
    expect(next).toEqual({ prefixLen: 2, previousLen: 2, currentLen: 2 });
  });

  it('部分重合只报公共前缀', () => {
    recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-1',
      code: `await tools.glob({}); await tools.read({}); await tools.grep({});`,
    });
    const next = recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-2',
      code: `await tools.glob({}); await tools.grep({});`,
    });
    expect(next?.prefixLen).toBe(1);
  });

  it('会话之间互不串号', () => {
    recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-1',
      code: `await tools.glob({});`,
    });
    const otherSession = recordCodeRunPreamble({
      sessionId: 's2',
      toolCallId: 'call-2',
      code: `await tools.glob({});`,
    });
    expect(otherSession).toBeUndefined();
  });
});

describe('forgetCodeRunPreamble', () => {
  it('清理后下一轮重新变成「无可比数据」', () => {
    recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-1',
      code: `await tools.glob({});`,
    });
    forgetCodeRunPreamble('s1');
    const next = recordCodeRunPreamble({
      sessionId: 's1',
      toolCallId: 'call-2',
      code: `await tools.glob({});`,
    });
    expect(next).toBeUndefined();
  });
});
