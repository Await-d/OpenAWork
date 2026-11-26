/**
 * 压缩输出模板不再要求 `<analysis>` 草稿段。
 *
 * `<analysis>` 是「先写一遍分析再写摘要」：草稿在落库前被 `stripAnalysisBlock`
 * 整段丢弃，也就是说这部分输出**完全是白烧的 token 与延迟**。压缩调用本身已经
 * 有 120s 总时限，慢 relay 上这段草稿正是超时的直接推手。
 *
 * 九段结构化信息必须全部保留（下游依赖这些标题），只去掉草稿环节。
 */
import { describe, expect, it } from 'vitest';

import { buildCompactionUserPrompt } from '../../compaction/compaction-prompt.js';

const REQUIRED_SECTIONS = [
  '主要请求与意图',
  '关键技术概念',
  '文件与代码片段',
  '错误与修复',
  '问题解决',
  '所有用户消息',
  '待办任务',
  '当前工作',
  '下一步',
];

describe('压缩输出模板不再包含 analysis 草稿', () => {
  it('never asks the model to emit an <analysis> scratchpad', () => {
    for (const variant of [
      buildCompactionUserPrompt(),
      buildCompactionUserPrompt({ previousSummary: 'anchor' }),
    ]) {
      expect(variant).not.toContain('<analysis>');
      expect(variant).not.toContain('</analysis>');
    }
  });

  it('still pins every structured section and the <summary> output contract', () => {
    const prompt = buildCompactionUserPrompt();
    for (const section of REQUIRED_SECTIONS) {
      expect(prompt).toContain(section);
    }
    expect(prompt).toContain('<summary>');
    expect(prompt).toContain('</summary>');
  });
});
