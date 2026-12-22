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

const REQUIRED_SECTIONS = ['目标', '需求', '决策', '工作状态', '下一步', '相关文件', '重要上下文'];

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

  it('pins every concise opencode-style section and the template instruction', () => {
    const prompt = buildCompactionUserPrompt();
    for (const section of REQUIRED_SECTIONS) {
      expect(prompt).toContain(`## ${section}`);
    }
    expect(prompt).toContain('<template>');
    expect(prompt).toContain('</template>');
    expect(prompt).toContain('不要在你的回复中包含 <template> 标签');
  });
});
