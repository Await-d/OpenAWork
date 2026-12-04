import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * 接线守卫：目录级 AGENTS.md 的注入**跳过「结果给脚本消费」的子调用**。
 *
 * 现场（2026-12）：`run_code` 脚本执行 `const res = await tools.read({ path }); JSON.parse(res.content)`
 * 抛 `JSON Parse error` —— `read` 的 `content` 被追加了
 * `\n\nInstructions from: <dir>/AGENTS.md` 加全文，不再是文件原文；而
 * `calls[].preview` 只取 300 字符头部，看起来完全正常。
 *
 * 两个放大因素：
 * 1. 注入按「会话 + AGENTS.md 路径」去重 → **只有第一次**读该目录时中招，之后复现不出来；
 * 2. 注入点在 `executeToolCall` 里，而 `executeNestedTool` 走的正是这条链 → 子调用同样被污染。
 *
 * **判据是「结果给谁看」，不是「是不是嵌套」**：`batch` 的子结果会原样回到模型上下文，
 * 注入对它同样有用；只有 `run_code` 的输出不进上下文、只被代码按字段读取。第一版
 * 实现按「嵌套」一刀切，把 `batch` 也误伤了 —— 因此这里同时钉住「batch 不得标记」。
 *
 * 注入逻辑本身是纯函数（不认识「谁消费」），这条约束只能靠接线保证。任何一处被删，
 * 这个文件都会失败 —— 而不会等到某个 PTC 脚本在线上莫名 JSON 解析失败。
 */
describe('AGENTS.md 注入跳过脚本消费的子调用（接线守卫）', () => {
  const readSource = (relativePath: string): string =>
    readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

  const sandboxSource = readSource('../../tools/tool-sandbox.ts');
  const codeRunSource = readSource('../../tools/sandbox/handlers/code.ts');
  const batchSource = readSource('../../tools/sandbox/handlers/batch.ts');

  it('run_code 的子调用标记 scriptConsumedOutput', () => {
    expect(codeRunSource).toContain('scriptConsumedOutput: true');
  });

  it('batch 的子调用不标记（结果回到模型上下文，注入仍应生效）', () => {
    expect(batchSource).not.toContain('scriptConsumedOutput');
  });

  it('executeNestedTool 透传调用方的标记，而不是自己决定', () => {
    expect(sandboxSource).toContain('scriptConsumedOutput: input.scriptConsumedOutput === true');
  });

  it('注入点以 scriptConsumedOutput 为门禁', () => {
    expect(sandboxSource).toContain('options?.scriptConsumedOutput !== true');
  });

  it('三处「改写 / 追加 output」的入口都受同一门禁保护', () => {
    // 三处污染源同一形状：都会改写脚本要按字段消费的数据。
    //   1. 目录级 AGENTS.md 注入（追加 `\n\nInstructions from: …` 加全文）
    //   2. 用户级 `PostToolUse` 钩子（追加 `[hooks] PostToolUse 未通过…`）
    //   3. 插件 `tool.execute.after` 钩子（`applyToolExecuteAfterHook` 原地回填 output）
    // 只守其中一两处，剩下那处被删时不会有任何测试失败。
    const gate = sandboxSource.match(/options\?\.scriptConsumedOutput !== true/g) ?? [];
    expect(gate).toHaveLength(3);
  });

  it('executeToolCall 把 options 透传给 executeGatewayManagedTool（否则第三处门禁拿不到标记）', () => {
    // 后置钩子在 `executeGatewayManagedTool` 里，而标记是 `executeToolCall` 收到的。
    // 少了这一跳，钩子门禁恒为「不跳过」，插件照样能改写 run_code 的子结果。
    expect(sandboxSource).toContain('sshResolution,\n      options,');
  });
});
