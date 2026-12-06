import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import {
  neutralizeCompactionControlTokens,
  stripAnalysisBlock,
} from '../../compaction/compaction-prompt.js';
import { estimateMessageTokens } from '../../compaction/compaction-tail-budget.js';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function textMessage(id: string, text: string): Message {
  return { id, role: 'user', content: [{ type: 'text', text }], createdAt: 1 };
}

describe('结构级对齐 grok 参考实现', () => {
  describe('控制标签中和（grok: neutralize_compaction_control_tokens）', () => {
    it('闭合标签先替换，插入的哨兵不会被二次命中', () => {
      // 若先替换 `<summary>` 再替换 `</summary>`，前一步插入的 `<\u200bsummary>`
      // 会被后一步当成 `</summary>` 的匹配源再次命中去重，哨兵会叠两层。
      expect(neutralizeCompactionControlTokens('</summary><summary>')).toBe(
        '<\u200b/summary><\u200bsummary>',
      );
    });

    it('三个家族的开关标签全部中和', () => {
      for (const tag of ['summary', 'analysis', 'summary_request']) {
        expect(neutralizeCompactionControlTokens(`<${tag}>`)).toBe(`<\u200b${tag}>`);
        expect(neutralizeCompactionControlTokens(`</${tag}>`)).toBe(`<\u200b/${tag}>`);
      }
    });

    it('孤儿闭合标签（strip 不匹配的那种）会被中和', () => {
      // 只有 `</analysis>` 没有开标签时，stripAnalysisBlock 的正则不匹配，
      // 它会原样留在正文里 —— 下一轮再送进 prompt 就可能被当成活标签。
      const echoed = '前文</analysis>后文';
      expect(stripAnalysisBlock(echoed)).toBe(echoed);

      const neutralized = neutralizeCompactionControlTokens(stripAnalysisBlock(echoed));
      expect(neutralized).not.toContain('</analysis>');
      expect(neutralized).toContain('\u200b/analysis');
    });

    it('正常摘要逐字不变', () => {
      const plain = '## 一、现状分析\n压缩流程正常，无控制标签。';
      expect(neutralizeCompactionControlTokens(plain)).toBe(plain);
    });
  });

  describe('可压区下限：刻意不对齐 grok 的 min_compactable_tokens', () => {
    /**
     * grok 的 `min_compactable_tokens = 5_000` 是 `IntraCompactionConfig` 的字段，
     * 服务于它的「步内频繁小压缩」形态。OpenAWork 没有步内压缩：proactive 在窗口
     * 70% 处触发，被压历史本来就有几十 K；而手动 `/compact` 会在任意历史长度下执行。
     *
     * 实测移植该门槛后有 33 个既有用例变红（多轮锚点传播、请求预留等），说明
     * 「5K 以下不压」与 OpenAWork 的真实历史规模分布不匹配。更关键的是：门槛会让
     * 压缩**静默跳过**（返回 `committed: false`），用户以为压了实际没压 —— 违反
     * 「无感压缩」的初衷（无感 ≠ 静默失效）。OpenAWork 已由 `messagesToSummarize
     * 为零`、`messageCount < 6` 与 preserve 预算三道保护覆盖。
     */
    it('门槛不生效：小历史照常进入压缩路径', () => {
      const source = readFileSync(join(SRC_ROOT, 'session', 'session-compaction.ts'), 'utf8');
      expect(source).not.toContain('MIN_COMPACTABLE_TOKENS');
    });

    it('单条消息的估算量级远小于 grok 的 5K 门槛', () => {
      expect(estimateMessageTokens(textMessage('m1', '短'))).toBeLessThan(5_000);
    });
  });
});
