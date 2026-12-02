import { describe, expect, it } from 'vitest';
import {
  batchToolDefinition,
  buildBatchEntryShapeError,
  resolveBatchEntryToolName,
} from '../../tools/batch-tools.js';

/**
 * 回归背景（2026-11-30 排障）：模型连续两次把 batch 子调用写成 OpenAI legacy
 * function-calling 的 `{ recipient_name, parameters }` 形态。旧文案只有
 * `requires tool and object-shaped parameters` 一句，既没说实际收到了什么，也没说
 * 正确形状是什么，于是第一次 5/5 全废、第二次只把第 1 条改对（5/6 仍废）。
 *
 * 修法分两层，缺一不可：
 *   1. **归一化**（`resolveBatchEntryToolName`）：`recipient_name` 不是随机幻觉，
 *      而是 legacy 载荷的字段名 —— 它的另一半（`functions.` 前缀）早已被
 *      `legacy-tool-name-rewrite.ts` 兼容。只兼容一半会让同一份载荷半通半废。
 *   2. **可行动的文案**（`buildBatchEntryShapeError`）：真正无法归一化的形态，
 *      必须把「实际收到什么」和「正确形状」一起交代。
 */
describe('batch 子调用工具名的 legacy 归一化', () => {
  it('规范键 tool 原样返回，不标记别名', () => {
    expect(resolveBatchEntryToolName({ tool: 'grep', parameters: {} })).toEqual({ tool: 'grep' });
  });

  it('recipient_name 形态归一化为 tool 并记录命中的键', () => {
    expect(
      resolveBatchEntryToolName({ recipient_name: 'functions.grep', parameters: { pattern: 'x' } }),
    ).toEqual({ tool: 'functions.grep', aliasedKey: 'recipient_name' });
  });

  it('其余有界别名同样归一化', () => {
    for (const key of ['tool_name', 'toolName', 'name'] as const) {
      expect(resolveBatchEntryToolName({ [key]: 'read', parameters: {} })).toEqual({
        tool: 'read',
        aliasedKey: key,
      });
    }
  });

  it('tool 为空串时继续找别名（空串不算有效工具名）', () => {
    expect(resolveBatchEntryToolName({ tool: '', recipient_name: 'read' })).toEqual({
      tool: 'read',
      aliasedKey: 'recipient_name',
    });
  });

  it('没有任何可用键时返回空串，交给形态错误文案', () => {
    expect(resolveBatchEntryToolName({ fn: 'grep', args: {} })).toEqual({ tool: '' });
  });

  it('别名值不是字符串时不采信（避免把对象误当工具名）', () => {
    expect(resolveBatchEntryToolName({ recipient_name: { name: 'grep' } })).toEqual({ tool: '' });
  });
});

describe('batch 子调用字段契约的错误文案', () => {
  it('无法归一化的形态要指出实际键名与正确形状', () => {
    const message = buildBatchEntryShapeError({
      index: 1,
      entry: { fn: 'grep', args: { pattern: 'x' } },
    });

    expect(message).toContain('Batch entry 1');
    // 实际收到的键必须出现，模型才能对上号。
    expect(message).toContain('fn');
    expect(message).toContain('args');
    // 正确形状要给出可直接照抄的示例。
    expect(message).toContain('"tool":"grep"');
  });

  it('空对象也要说明「实际收到什么」，不能留一个空方括号', () => {
    const message = buildBatchEntryShapeError({ index: 2, entry: {} });

    expect(message).toContain('空对象');
  });

  it('tool 正确但 parameters 不是对象时单独指出 parameters', () => {
    const message = buildBatchEntryShapeError({
      index: 3,
      entry: { tool: 'read', parameters: '/a.ts' },
    });

    expect(message).toContain('parameters 必须是对象');
    expect(message).toContain('string');
    // 这条分支不该再重复「字段不合契约」的泛化说明。
    expect(message).not.toContain('实际收到');
  });

  it('工具描述必须写明子调用用 tool 字段', () => {
    // 描述是模型侧的第一道提示：只有一句话时，模型没有任何形状可参考。
    // 锁住这条，避免后续精简描述又退回「一句话」。
    const description = batchToolDefinition.description ?? '';

    expect(description).toContain('"tool"');
    expect(description).toContain('recipient_name');
  });
});
