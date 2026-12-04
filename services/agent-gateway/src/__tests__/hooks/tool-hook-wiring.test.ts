import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 源码扫描守卫：`PreToolUse` 必须挂在权限阶梯**之后**。
 *
 * 这是整块 hooks 功能里唯一「接错就是安全漏洞」的地方，而它的错法在运行时测试里很难被
 * 发现——把调用挪到 `ensurePermissionForTool` 之前，所有既有用例照样通过（hook 本身工作
 * 正常），只有「一次本该被拒的调用被 hook 放行了」才会暴露，而那个场景没有现成的用例。
 *
 * 因此用源码扫描把它钉死：本文件失败 = 有人把 hooks 变成了授权通道。
 */
const TOOL_SANDBOX_PATH = new URL('../../tools/tool-sandbox.ts', import.meta.url);
const TOOL_HOOKS_PATH = new URL('../../hooks/tool-hooks.ts', import.meta.url);
const DISPATCHER_PATH = new URL('../../hooks/dispatcher.ts', import.meta.url);

function readSource(url: URL): string {
  return readFileSync(url, 'utf8');
}

/** 在源码里定位某个片段的字符下标；找不到直接失败（而不是返回 -1 静默通过）。 */
function indexOfOrFail(source: string, needle: string, label: string): number {
  const index = source.indexOf(needle);
  expect(index, `源码里找不到「${label}」，守卫无法判断，请同步更新本测试`).toBeGreaterThan(-1);
  return index;
}

describe('工具 hooks 的接线位置', () => {
  it('PreToolUse 的调用必须晚于权限阶梯（denied / pending 两个出口之后）', () => {
    const source = readSource(TOOL_SANDBOX_PATH);

    const permissionCall = indexOfOrFail(
      source,
      'const permissionState = await ensurePermissionForTool(',
      'ensurePermissionForTool 调用',
    );
    const deniedBranch = indexOfOrFail(
      source,
      "if (permissionState.kind === 'denied')",
      'denied 分支',
    );
    const pendingBranch = indexOfOrFail(
      source,
      "if (permissionState.kind === 'pending')",
      'pending 分支',
    );
    const hookCall = indexOfOrFail(
      source,
      'const hookDenial = await runPreToolUseHook({',
      'runPreToolUseHook 调用',
    );

    // 顺序即语义：权限判定 → 两个拒绝出口 → hooks。
    expect(hookCall).toBeGreaterThan(permissionCall);
    expect(hookCall).toBeGreaterThan(deniedBranch);
    expect(hookCall).toBeGreaterThan(pendingBranch);
  });

  it('PreToolUse 的拒绝必须直接返回，不得继续执行工具', () => {
    const source = readSource(TOOL_SANDBOX_PATH);

    const hookCall = indexOfOrFail(
      source,
      'const hookDenial = await runPreToolUseHook({',
      'hook 调用',
    );
    const afterHook = source.slice(hookCall);

    // 拒绝分支里必须有 `return`，否则「拒绝」只是记了个日志。
    const denialGuard = afterHook.indexOf('if (hookDenial !== null) {');
    expect(denialGuard, 'hookDenial 的判定分支缺失').toBeGreaterThan(-1);

    const guardBody = afterHook.slice(denialGuard, denialGuard + 900);
    expect(guardBody, 'hookDenial 分支里没有 return，拒绝不会生效').toContain(
      'return { ...hookDenial',
    );
  });

  it('PostToolUse 挂在 execute 的返回值上（覆盖全部返回分支）', () => {
    const source = readSource(TOOL_SANDBOX_PATH);

    const executeStart = indexOfOrFail(source, '  async execute(', 'execute 方法');
    const executeToolCall = indexOfOrFail(
      source,
      'await this.executeToolCall(',
      'executeToolCall 调用',
    );
    const postHook = indexOfOrFail(source, 'await runPostToolUseHook({', 'runPostToolUseHook 调用');

    // 必须在 execute 内、且在 executeToolCall 拿到结果之后。
    expect(postHook).toBeGreaterThan(executeStart);
    expect(postHook).toBeGreaterThan(executeToolCall);

    // `run_code` 的子结果只给脚本消费，追加文字会污染脚本的 JSON 解析。
    const postHookBody = source.slice(postHook - 600, postHook + 200);
    expect(postHookBody, 'PostToolUse 缺少 scriptConsumedOutput 豁免').toContain(
      'scriptConsumedOutput !== true',
    );
  });

  it('hooks 只能追加拒绝，不得参与「放行」判定', () => {
    const source = readSource(TOOL_HOOKS_PATH);

    // 返回值契约：`null` = 放行（调用方继续走原本的执行路径），非 null = 拒绝。
    expect(source).toContain('Promise<ToolCallResult | null>');
    expect(source).toContain('if (outcome.allowed) {');
    expect(source).toContain('return null;');
  });

  it('PostToolUse 的失败不得改写 isError（否则模型会重试写入）', () => {
    const source = readSource(TOOL_HOOKS_PATH);

    // 唯一允许改写的字段是 output。
    expect(source).toContain('input.result.output =');
    expect(source).not.toContain('result.isError =');
  });

  it('dispatcher 只把 PreToolUse 的 exit 2 解释成拒绝', () => {
    const source = readSource(DISPATCHER_PATH);

    const denialCheck = indexOfOrFail(source, 'const isDenial =', 'isDenial 判定');
    const checkBody = source.slice(denialCheck, denialCheck + 200);

    expect(checkBody).toContain("input.event === 'PreToolUse'");
    expect(checkBody).toContain('result.exitCode === PRETOOLUSE_DENY_EXIT_CODE');
    // 除这一处外不应再有把 `allowed` 置为 false 的路径。
    const falseAssignments = source.match(/allowed:\s*false/g) ?? [];
    expect(falseAssignments).toHaveLength(1);
  });
});
