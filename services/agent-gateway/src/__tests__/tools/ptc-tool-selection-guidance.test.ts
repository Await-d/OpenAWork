import { describe, expect, it } from 'vitest';
import { codeRunToolDefinition } from '../../tools/code-tools.js';
import { batchToolDefinition } from '../../tools/batch-tools.js';

/**
 * PTC 触发引导的守卫。
 *
 * 背景：`run_code` 的触发率长期偏低，根因不是「工具不可用」也不是「权限太严」，
 * 而是模型在**挑选工具的那一刻**读的是该工具自己的 `description`，不会回头翻
 * 系统提示里的规则段。把分流条件写进系统提示收效甚微；真正起作用的是把它放到
 * 两个决策点上：
 *
 *   1. `run_code` 描述**首行**——模型扫工具列表时第一眼看到「什么时候该用它」；
 *   2. `batch` 描述——模型想并行调用时必然读到「结果要筛选就改用 run_code」。
 *
 * 这两句一旦被无意删掉（措辞润色、描述瘦身），触发率会静默回落到改动前的水平，
 * 而所有功能测试仍然全绿。因此在这里锁住**关键触发语义**，不锁全文——文案可以
 * 继续打磨，但这些语义不能消失。
 *
 * 断言刻意只匹配稳定的短语片段，避免把整段描述复制进测试（那会让每次文案微调
 * 都必须改测试，最终被当成噪声删掉）。
 */
describe('PTC 触发引导 · 工具描述守卫', () => {
  it('run_code 描述首行就给出触发条件（模型扫工具列表时的第一眼）', () => {
    const description = codeRunToolDefinition.description ?? '';
    const firstLine = description.split('\n')[0] ?? '';

    expect(firstLine).toContain('多步');
    expect(firstLine).toContain('首选');
    // 必须点明「不要用 batch」——否则 batch 会继续作为更省事的替代路径被选中。
    expect(firstLine).toContain('batch');
  });

  it('run_code 描述保留「结论 vs 全文」的分流说明与典型场景', () => {
    const description = codeRunToolDefinition.description ?? '';

    // 典型必须用的场景（依赖式多步 / 筛选汇总）。
    expect(description).toContain('筛选');
    // 证据契约：只回传最小充分证据，不必回传全文。
    expect(description).toContain('最小充分证据');
    // 返回值契约里「无匹配返回 No files found」这类哨兵说明不能被删——
    // 删了模型会把哨兵当文件名，写出 `for...of` 报错或假命中。
    expect(description).toContain('No files found');
  });

  it('run_code 描述写明子调用失败会抛错（避免模型把编排当成不会中断）', () => {
    const description = codeRunToolDefinition.description ?? '';

    // 失败语义必须显式写出：子调用 `isError` 会抛错并中断整段脚本，
    // 已完成的子调用结果不会回到上下文。漏掉这段，模型会在信息收集阶段
    // 被一个 `wc` / `grep` 的非零退出打断整段编排（2026-12-02 排障现场）。
    expect(description).toContain('抛错');
    expect(description).toContain('中断');
    expect(description).toContain('try/catch');
  });

  it('batch 描述把「结果要处理」的场景分流给 run_code', () => {
    const description = batchToolDefinition.description ?? '';

    // 必须指明 batch 的适用面是「彼此独立且要逐条看结果」。
    expect(description).toContain('彼此独立');
    // 必须给出反向指引：结果要筛选 / 汇总就改用 run_code。
    expect(description).toContain('run_code');
    // 必须说明成本差异（batch 全量回传 vs run_code 只回结论），
    // 这是模型据此做取舍的依据。
    expect(description).toContain('上下文');
  });
});
