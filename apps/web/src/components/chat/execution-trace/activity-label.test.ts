/**
 * 「简洁」档组头的**活动标签**（活动分组）与它的两段拆句。
 *
 * 拆句是给「动词暗 / 内容亮」的两段配色用的（参考实现的 verb + detail）：拆错一个
 * 字符，整行的 `textContent` 就会少掉 verb 与 detail 之间的空格（`运行了1 次命令`），
 * 折叠头的 `title` 与用户复制出来的文本都会跟着错。
 */

import { describe, expect, it } from 'vitest';
import { splitActivityLabelParts, summarizeActivityLabel } from './activity-label.js';
import type { ExecutionProcessItem } from './group-execution-segments.js';

function toolSingle(
  toolName: string,
  kind?: 'agent' | 'mcp' | 'skill' | 'tool',
): ExecutionProcessItem {
  return {
    type: 'tool-single',
    part: {
      id: `${toolName}-1`,
      type: 'tool',
      toolCallId: `${toolName}-call-1`,
      toolName,
      input: {},
      ...(kind ? { kind } : {}),
    },
  };
}

describe('summarizeActivityLabel', () => {
  it('按主活动排序（edit > run > tool > explore），不是一个桶一个桶按出现顺序', () => {
    const label = summarizeActivityLabel([
      toolSingle('read'),
      toolSingle('bash'),
      toolSingle('edit'),
    ]);

    // 「编辑了」排第一：折叠头只有一行，顺序决定用户看得到什么
    expect(label.startsWith('编辑了')).toBe(true);
    expect(label).toContain('运行了 1 次命令');
    expect(label).toContain('读取了 1 个文件');
  });

  it('**不含思考**（思考时长在展开体的「思考」行里）', () => {
    const label = summarizeActivityLabel([
      { type: 'reasoning', part: { id: 'r1', type: 'reasoning', text: '想想' } },
      toolSingle('bash'),
    ]);

    expect(label).toContain('运行了 1 次命令');
    expect(label).not.toContain('思考');
  });

  it('未登记工具按名字点名（不再全部并进「调用了 N 次工具」）', () => {
    // 现场：12 轮 run_code 每轮一条消息，合并后组头只说「调用了 12 次工具」，
    // 用户看不出这一轮干了什么。
    const label = summarizeActivityLabel(Array.from({ length: 12 }, () => toolSingle('run_code')));

    expect(label).toBe('执行了 12 次代码');
    expect(label).not.toContain('工具');
  });

  it('未登记工具按**工具名**分桶：不同工具不会被并成同一个「其他」', () => {
    const label = summarizeActivityLabel([
      toolSingle('run_code'),
      toolSingle('memory_manage'),
      toolSingle('run_code'),
    ]);

    expect(label).toContain('执行了 2 次代码');
    expect(label).toContain('管理了 1 次记忆');
    expect(label).not.toContain('调用了');
  });

  it('未登记且词表里没有的工具仍回退到通用文案（不摊英文标识符）', () => {
    const label = summarizeActivityLabel([toolSingle('mystery_tool'), toolSingle('mystery_tool')]);
    expect(label).toBe('调用了 2 次工具');
    expect(label).not.toContain('mystery_tool');
  });

  it('词表外的两个不同工具并回同一个「其他」桶（不会出现「调用了 1 次工具 · 调用了 1 次工具」）', () => {
    const label = summarizeActivityLabel([
      toolSingle('mystery_a'),
      toolSingle('mystery_b'),
      toolSingle('mystery_a'),
    ]);
    expect(label).toBe('调用了 3 次工具');
  });

  it('run_code 与 bash 同属 run 档，按首次出现排序', () => {
    const label = summarizeActivityLabel([toolSingle('run_code'), toolSingle('bash')]);
    expect(label.startsWith('执行了 1 次代码')).toBe(true);
    expect(label).toContain('运行了 1 次命令');
  });

  it('没有任何工具时回退到「N 条记录」/「执行过程」（折叠头不许是空行）', () => {
    expect(
      summarizeActivityLabel([
        { type: 'event', part: { id: 'e1', type: 'event', payload: { kind: 'compaction' } } },
      ]),
    ).toBe('1 条记录');
    expect(summarizeActivityLabel([])).toBe('执行过程');
  });
});

describe('splitActivityLabelParts', () => {
  it('把整串标签切成「动词 / 内容」两段', () => {
    expect(splitActivityLabelParts('编辑了 2 个文件 · 运行了 3 次命令')).toEqual([
      { verb: '编辑了', detail: '2 个文件' },
      { verb: '运行了', detail: '3 次命令' },
    ]);
  });

  it('认不出句式的段原样作为 detail（不猜一个不存在的动词）', () => {
    expect(splitActivityLabelParts('2 条记录')).toEqual([{ verb: '', detail: '2 条记录' }]);
    expect(splitActivityLabelParts('执行过程')).toEqual([{ verb: '', detail: '执行过程' }]);
  });

  it('空串返回空数组（调用方据此决定走纯文本回退）', () => {
    expect(splitActivityLabelParts('')).toEqual([]);
  });

  it('未登记工具的点名文案同样能切成两段', () => {
    expect(splitActivityLabelParts('执行了 12 次代码')).toEqual([
      { verb: '执行了', detail: '12 次代码' },
    ]);
  });

  it('verb 与 detail 之间不吞空格（两段拼回去等于原串）', () => {
    for (const label of [
      '编辑了 2 个文件',
      '运行了 3 次命令',
      '读取了 1 个文件',
      '执行了 12 次代码',
      '管理了 2 次记忆',
    ]) {
      const parts = splitActivityLabelParts(label);
      const rebuilt = parts
        .map((part) => [part.verb, part.detail].filter(Boolean).join(' '))
        .join(' · ');
      expect(rebuilt).toBe(label);
    }
  });
});
