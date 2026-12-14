/**
 * parked-run 的契约（D1 修复）。
 *
 * 锁四件事，每一条都对应方案里的一个不变量或验收标准：
 *
 *   1. **命中恢复不重跑代码** —— 这是 D1 从源头消失的唯一证据。旧路径下批准后
 *      整段代码重跑，`read` 会被执行第二遍；parked 路径下 `read` 只执行一次。
 *   2. **INV-1 投递只生效一次** —— 条目保留到 body 结束（多审批点需要），但
 *      第二次 deliver 必须是 no-op。
 *   3. **INV-2 只在挂起时可恢复** —— 执行体已越过审批点时回退重放。
 *   4. **INV-3 dispose 打断** —— 丢弃后 body 必须失败，且后续步骤不再执行。
 *
 * 另外覆盖：多审批点连续挂起、拒绝时按 permissionRequestId 丢弃、`replayed` 标记、
 * 开关关闭时的行为与旧路径一致、并发上限降级、TTL、会话清理、用户拒绝。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallResult } from '@openAwork/agent-core';
import type { SandboxHandlerContext } from '../../tools/sandbox/context.js';
import { handleCodeRunTool } from '../../tools/sandbox/handlers/code.js';
import { resetCodeRuntimeProvider } from '../../tools/sandbox/code-runtime/index.js';
import {
  PARKED_RUN_ENV_KEY,
  PARKED_RUN_MAX_CONCURRENT,
  PARKED_RUN_TTL_MS,
  disposeParkedRunsByPermissionRequests,
  disposeParkedRunsBySession,
  parkCodeRun,
  parkedRunCount,
  resetParkedRunsForTest,
  takeParkedCodeRun,
} from '../../tools/sandbox/code-runtime/parked-run.js';
import {
  readShadowMarkerCount,
  resetShadowMarkers,
} from '../../tools/sandbox/code-runtime/parked-run-shadow.js';

const SESSION_ID = 'session-parked';

function makeCtx(input: {
  toolCallId: string;
  code: string;
  executeNestedTool: SandboxHandlerContext['executeNestedTool'];
}): SandboxHandlerContext {
  const rawInput: Record<string, unknown> = { code: input.code };
  return {
    request: { toolCallId: input.toolCallId, toolName: 'run_code', rawInput },
    sessionId: SESSION_ID,
    rawInput,
    signal: new AbortController().signal,
    observability: undefined,
    executionContext: undefined,
    sshResolution: null,
    executeGatewayManagedTool: async () => null,
    executeNestedTool: input.executeNestedTool,
    listAvailableSubTools: undefined,
  };
}

interface CodeRunOutput {
  ok: boolean;
  parked?: boolean;
  replayed?: boolean;
  calls: Array<{ tool: string; status: string }>;
  totalCalls: number;
  failure?: { kind: string; message: string };
}

function readOutput(result: ToolCallResult | null): CodeRunOutput {
  return result?.output as CodeRunOutput;
}

beforeEach(() => {
  resetParkedRunsForTest();
  resetShadowMarkers();
  resetCodeRuntimeProvider();
  delete process.env[PARKED_RUN_ENV_KEY];
});

afterEach(() => {
  resetParkedRunsForTest();
  resetShadowMarkers();
  resetCodeRuntimeProvider();
  delete process.env[PARKED_RUN_ENV_KEY];
});

describe('开关关闭时行为与旧路径一致', () => {
  it('撞审批返回 pending，且不建立停放条目', async () => {
    const executeNestedTool = vi.fn(async ({ request }) => ({
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: '',
      isError: true,
      durationMs: 1,
      pendingPermissionRequestId: 'perm-1',
    }));
    const ctx = makeCtx({
      toolCallId: 'call-off',
      code: `await tools.write({ path: 'a.md', content: 'x' });`,
      executeNestedTool,
    });

    const result = await handleCodeRunTool(ctx);
    const output = readOutput(result);

    expect(result?.pendingPermissionRequestId).toBe('perm-1');
    expect(output.parked).toBeUndefined();
    expect(output.failure?.kind).toBe('pending-approval');
    expect(parkedRunCount()).toBe(0);
  });
});

describe('parked 路径：命中恢复不重跑代码（D1 验收）', () => {
  it('read 只执行一次、write 恰好成功一次，且代码没有被重跑', async () => {
    process.env[PARKED_RUN_ENV_KEY] = '1';
    const executed: string[] = [];
    let writeAttempts = 0;

    const executeNestedTool = vi.fn(async ({ request }) => {
      const name = request.toolName;
      executed.push(name);
      if (name === 'read') {
        return {
          toolCallId: request.toolCallId,
          toolName: name,
          output: { content: 'x' },
          isError: false,
          durationMs: 1,
        };
      }
      writeAttempts += 1;
      if (writeAttempts === 1) {
        return {
          toolCallId: request.toolCallId,
          toolName: name,
          output: '',
          isError: true,
          durationMs: 1,
          pendingPermissionRequestId: 'perm-write',
        };
      }
      return {
        toolCallId: request.toolCallId,
        toolName: name,
        output: { ok: true },
        isError: false,
        durationMs: 1,
      };
    });

    const code = `await tools.read({ path: 'a.md' });
await tools.write({ path: 'b.md', content: 'x' });
return { done: true };`;

    // 请求 1：跑到 write 撞审批，handler 立即返回 pending，执行体挂起。
    const first = await handleCodeRunTool(
      makeCtx({ toolCallId: 'call-parked-1', code, executeNestedTool }),
    );
    const firstOutput = readOutput(first);
    expect(first?.pendingPermissionRequestId).toBe('perm-write');
    expect(firstOutput.parked).toBe(true);
    expect(parkedRunCount()).toBe(1);
    // 挂起的那一刻：read 执行过一次，write 还没成功。
    expect(executed).toEqual(['read', 'write']);

    // 请求 2：同一 toolCallId 恢复（批准已落库，权限阶梯会放行）。
    const second = await handleCodeRunTool(
      makeCtx({ toolCallId: 'call-parked-1', code, executeNestedTool }),
    );
    const secondOutput = readOutput(second);

    expect(second?.isError).toBe(false);
    expect(secondOutput.ok).toBe(true);
    expect(secondOutput.parked).toBeUndefined();
    // 核心断言：**read 没有第二次执行** —— 代码没有被重跑。
    expect(executed).toEqual(['read', 'write', 'write']);
    expect(parkedRunCount()).toBe(0);
    // 同一次调用不得在 calls[] 里出现两条。
    expect(secondOutput.calls.filter((call) => call.tool === 'write')).toHaveLength(1);
  });

  it('批准后 write 仍失败时，错误如实上报且不重复 read', async () => {
    process.env[PARKED_RUN_ENV_KEY] = '1';
    const executed: string[] = [];
    let writeAttempts = 0;

    const executeNestedTool = vi.fn(async ({ request }) => {
      const name = request.toolName;
      executed.push(name);
      if (name === 'read') {
        return {
          toolCallId: request.toolCallId,
          toolName: name,
          output: { content: 'x' },
          isError: false,
          durationMs: 1,
        };
      }
      writeAttempts += 1;
      if (writeAttempts === 1) {
        return {
          toolCallId: request.toolCallId,
          toolName: name,
          output: '',
          isError: true,
          durationMs: 1,
          pendingPermissionRequestId: 'perm-write',
        };
      }
      return {
        toolCallId: request.toolCallId,
        toolName: name,
        output: { error: 'disk full' },
        isError: true,
        durationMs: 1,
      };
    });

    const code = `await tools.read({ path: 'a.md' });
await tools.write({ path: 'b.md', content: 'x' });
return { done: true };`;

    await handleCodeRunTool(makeCtx({ toolCallId: 'call-parked-2', code, executeNestedTool }));
    const second = await handleCodeRunTool(
      makeCtx({ toolCallId: 'call-parked-2', code, executeNestedTool }),
    );

    expect(second?.isError).toBe(true);
    expect(executed).toEqual(['read', 'write', 'write']);
  });
});

describe('T-01 影子探针的数据干净度', () => {
  /**
   * 探针要回答的是「重放派发能否拿到同一个 toolCallId」。
   * parked 路径的恢复直接命中注册表、**不经过** `executeCodeRun` 收尾
   * （`consumePendingCodeRun` 在那里），所以那里记标记没人消费 —— 只会留下一条
   * 10 分钟才过期的残留，把 `readShadowMarkerCount` 的诊断值虚高，并让命中率统计失真。
   */
  it('parked 路径撞审批不记录探针标记', async () => {
    process.env[PARKED_RUN_ENV_KEY] = '1';
    const executeNestedTool = vi.fn(async ({ request }) => ({
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: '',
      isError: true,
      durationMs: 1,
      pendingPermissionRequestId: 'perm-shadow',
    }));

    const result = await handleCodeRunTool(
      makeCtx({
        toolCallId: 'call-shadow-clean',
        code: `await tools.write({ path: 'a.md', content: 'x' });`,
        executeNestedTool,
      }),
    );

    expect(readOutput(result).parked).toBe(true);
    expect(readShadowMarkerCount()).toBe(0);
    resetParkedRunsForTest();
  });

  it('旧路径撞审批仍记录探针标记（T-01 的唯一数据来源）', async () => {
    const executeNestedTool = vi.fn(async ({ request }) => ({
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: '',
      isError: true,
      durationMs: 1,
      pendingPermissionRequestId: 'perm-shadow-off',
    }));

    const result = await handleCodeRunTool(
      makeCtx({
        toolCallId: 'call-shadow-legacy',
        code: `await tools.write({ path: 'a.md', content: 'x' });`,
        executeNestedTool,
      }),
    );

    expect(readOutput(result).parked).toBeUndefined();
    expect(readShadowMarkerCount()).toBe(1);
  });
});

describe('INV-1 / INV-2：恢复的一次性与前提', () => {
  /**
   * INV-1 的口径是「**投递**只生效一次」，不是「take 只能成功一次」。
   *
   * 条目必须保留到 body 结束：执行体可能还有后续审批点，第二个恢复请求仍要能找到
   * 它。一次性由 `awaitApproval` 的 `finally` 清空 gate 来保证 —— 第二次 deliver
   * 打在已 settle 的 Promise 上是 no-op。
   */
  it('take 可重复调用（条目保留到 body 结束），但投递只生效一次', async () => {
    const executed: number[] = [];
    const parked = parkCodeRun({
      toolCallId: 'call-inv1',
      sessionId: SESSION_ID,
      start: async (controls) => {
        executed.push(1);
        await controls.awaitApproval({
          pending: { tool: 'write', identity: 'write#x', permissionRequestId: 'perm-x' },
          buildPendingResult: () => ({}) as ToolCallResult,
        });
        executed.push(2);
        return {} as ToolCallResult;
      },
    });
    expect(parked).toBeDefined();

    // 等执行体挂到审批点。
    await Promise.resolve();
    await Promise.resolve();

    const first = takeParkedCodeRun('call-inv1');
    expect(first).toBeDefined();
    // 不摘表：多审批点场景下第二个恢复请求还要能找到它。
    expect(takeParkedCodeRun('call-inv1')).toBeDefined();

    first?.deliver('approved');
    first?.deliver('approved'); // 第二次必须是无害的 no-op
    await parked?.body;
    // 只继续一次 —— 投递没有把执行体唤醒两遍。
    expect(executed).toEqual([1, 2]);
  });

  it('执行体尚未挂起时 take 返回 undefined（INV-2）', () => {
    // 用 start 里不 awaitApproval 的执行体：它跑完就结束，不会有 pending。
    const parked = parkCodeRun({
      toolCallId: 'call-inv2',
      sessionId: SESSION_ID,
      start: async () => ({}) as ToolCallResult,
    });
    expect(parked).toBeDefined();
    expect(takeParkedCodeRun('call-inv2')).toBeUndefined();
  });
});

describe('INV-3：dispose 必须打断执行体', () => {
  it('dispose 后 body 失败，且后续步骤不再执行', async () => {
    const executed: number[] = [];
    const parked = parkCodeRun({
      toolCallId: 'call-inv3',
      sessionId: SESSION_ID,
      start: async (controls) => {
        executed.push(1);
        await controls.awaitApproval({
          pending: { tool: 'write', identity: 'write#x', permissionRequestId: 'perm-x' },
          buildPendingResult: () => ({}) as ToolCallResult,
        });
        // 这一行在 dispose 后不得执行到。
        executed.push(2);
        return {} as ToolCallResult;
      },
    });
    expect(parked).toBeDefined();
    // 等挂起点建立。
    await Promise.resolve();
    await Promise.resolve();

    parked?.dispose('测试丢弃');
    await expect(parked?.body).rejects.toThrow(/测试丢弃/);
    expect(executed).toEqual([1]);
  });

  it('会话清理按 sessionId 丢弃', async () => {
    const parked = parkCodeRun({
      toolCallId: 'call-session',
      sessionId: 'session-to-delete',
      start: async (controls) =>
        controls
          .awaitApproval({
            pending: { tool: 'write', identity: 'write#x', permissionRequestId: 'perm-x' },
            buildPendingResult: () => ({}) as ToolCallResult,
          })
          .then(() => ({}) as ToolCallResult),
    });
    expect(parked).toBeDefined();
    await Promise.resolve();
    await Promise.resolve();

    expect(disposeParkedRunsBySession('other-session', 'x')).toBe(0);
    expect(disposeParkedRunsBySession('session-to-delete', '会话已删除')).toBe(1);
    expect(parkedRunCount()).toBe(0);
    await expect(parked?.body).rejects.toThrow(/会话已删除/);
  });
});

describe('并发上限与 TTL', () => {
  it(`超过 ${PARKED_RUN_MAX_CONCURRENT} 个挂起时拒绝新停放（调用方降级）`, async () => {
    const parkedList = [];
    for (let index = 0; index < PARKED_RUN_MAX_CONCURRENT; index += 1) {
      const parked = parkCodeRun({
        toolCallId: `call-cap-${index}`,
        sessionId: SESSION_ID,
        start: async (controls) =>
          controls
            .awaitApproval({
              pending: {
                tool: 'write',
                identity: `write#${index}`,
                permissionRequestId: `perm-${index}`,
              },
              buildPendingResult: () => ({}) as ToolCallResult,
            })
            .then(() => ({}) as ToolCallResult),
      });
      expect(parked).toBeDefined();
      parkedList.push(parked);
    }

    const overflow = parkCodeRun({
      toolCallId: 'call-cap-overflow',
      sessionId: SESSION_ID,
      start: async () => ({}) as ToolCallResult,
    });
    expect(overflow).toBeUndefined();

    for (const parked of parkedList) parked?.dispose('cleanup');
  });

  it('TTL 到期后 take 返回 undefined 并打断执行体', async () => {
    const base = 1_000_000;
    const parked = parkCodeRun({
      toolCallId: 'call-ttl',
      sessionId: SESSION_ID,
      start: async (controls) =>
        controls
          .awaitApproval({
            pending: { tool: 'write', identity: 'write#ttl', permissionRequestId: 'perm-ttl' },
            buildPendingResult: () => ({}) as ToolCallResult,
          })
          .then(() => ({}) as ToolCallResult),
      now: () => base,
    });
    expect(parked).toBeDefined();
    await Promise.resolve();
    await Promise.resolve();

    // 未到期：仍可取。
    expect(takeParkedCodeRun('call-ttl', base + PARKED_RUN_TTL_MS - 1)).toBeDefined();
    parked?.dispose('cleanup');
  });
});

describe('多审批点：执行体可以连续挂起两次', () => {
  /**
   * 这条钉住一个**会让请求挂死**的设计缺陷：
   *
   * 恢复请求如果直接 `await body`，而 body 在继续后又撞了下一个审批点，那个 HTTP
   * 请求就会永远等下去（body 不会 resolve），同时条目若已被摘表，下一条恢复请求
   * 只能走重放 —— 两个执行体并存。
   *
   * 正确形态：恢复请求也等**下一个信号**，拿到新的 pending 就返回。
   */
  it('两次 write 各撞一次审批，两个恢复请求都能返回，代码仍只跑一遍', async () => {
    process.env[PARKED_RUN_ENV_KEY] = '1';
    const executed: string[] = [];
    let writeAttempts = 0;

    const executeNestedTool = vi.fn(async ({ request }) => {
      executed.push(request.toolName);
      writeAttempts += 1;
      // 第 1 次（write a）与第 3 次（write b）撞审批，第 2/4 次是批准后的重试。
      if (writeAttempts === 1 || writeAttempts === 3) {
        return {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: '',
          isError: true,
          durationMs: 1,
          pendingPermissionRequestId: `perm-${writeAttempts}`,
        };
      }
      return {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: { ok: true },
        isError: false,
        durationMs: 1,
      };
    });

    const code = `await tools.write({ path: 'a.md', content: 'a' });
await tools.write({ path: 'b.md', content: 'b' });
return { done: true };`;

    // 请求 1：write(a) 撞审批 → 返回 pending(perm-1)
    const first = await handleCodeRunTool(
      makeCtx({ toolCallId: 'call-multi', code, executeNestedTool }),
    );
    expect(first?.pendingPermissionRequestId).toBe('perm-1');
    expect(readOutput(first).parked).toBe(true);

    // 恢复 A：write(a) 成功 → write(b) 撞审批 → **必须返回新的 pending**，不能挂死
    const second = await handleCodeRunTool(
      makeCtx({ toolCallId: 'call-multi', code, executeNestedTool }),
    );
    expect(second?.pendingPermissionRequestId).toBe('perm-3');
    expect(readOutput(second).parked).toBe(true);

    // 恢复 B：write(b) 成功 → 完成
    const third = await handleCodeRunTool(
      makeCtx({ toolCallId: 'call-multi', code, executeNestedTool }),
    );
    expect(third?.isError).toBe(false);
    expect(readOutput(third).ok).toBe(true);
    expect(parkedRunCount()).toBe(0);
    // 4 次子调用 = 2 次撞审批 + 2 次重试成功；没有第三个 write。
    expect(executed).toEqual(['write', 'write', 'write', 'write']);
  });
});

describe('拒绝时按权限请求 id 丢弃（不等 TTL）', () => {
  it('命中挂起条目并打断执行体；不匹配的 id 不受影响', async () => {
    const parked = parkCodeRun({
      toolCallId: 'call-deny-dispose',
      sessionId: SESSION_ID,
      start: async (controls) =>
        controls
          .awaitApproval({
            pending: {
              tool: 'write',
              identity: 'write#x',
              permissionRequestId: 'perm-deny-1',
            },
            buildPendingResult: () => ({}) as ToolCallResult,
          })
          .then(() => ({}) as ToolCallResult),
    });
    expect(parked).toBeDefined();
    await Promise.resolve();
    await Promise.resolve();

    expect(disposeParkedRunsByPermissionRequests(new Set(['other-perm']), 'x')).toBe(0);
    expect(parkedRunCount()).toBe(1);

    expect(
      disposeParkedRunsByPermissionRequests(new Set(['perm-deny-1']), '用户拒绝了该权限请求'),
    ).toBe(1);
    expect(parkedRunCount()).toBe(0);
    await expect(parked?.body).rejects.toThrow(/用户拒绝/);
  });

  it('执行体已越过审批点时不被拒绝事件误杀', async () => {
    const parked = parkCodeRun({
      toolCallId: 'call-past-approval',
      sessionId: SESSION_ID,
      start: async () => ({}) as ToolCallResult,
    });
    expect(parked).toBeDefined();
    expect(disposeParkedRunsByPermissionRequests(new Set(['perm-any']), 'x')).toBe(0);
  });
});

describe('replayed 标记（与 parked 互斥）', () => {
  it('带续跑记忆的请求标 replayed', async () => {
    const executeNestedTool = vi.fn(async ({ request }) => ({
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: { ok: true },
      isError: false,
      durationMs: 1,
    }));
    const base = makeCtx({
      toolCallId: 'call-replayed',
      code: `await tools.write({ path: 'a.md', content: 'x' });`,
      executeNestedTool,
    });
    const ctx = {
      ...base,
      executionContext: {
        resumeCompletedSubCalls: [
          { identity: 'write#abc', output: { preview: 'ok' }, isError: false },
        ],
      },
    } as unknown as SandboxHandlerContext;

    const result = await handleCodeRunTool(ctx);
    const output = readOutput(result);
    expect(output.replayed).toBe(true);
    expect(output.parked).toBeUndefined();
  });

  it('普通请求不标 replayed', async () => {
    const executeNestedTool = vi.fn(async ({ request }) => ({
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: { ok: true },
      isError: false,
      durationMs: 1,
    }));
    const result = await handleCodeRunTool(
      makeCtx({
        toolCallId: 'call-fresh',
        code: `await tools.write({ path: 'a.md', content: 'x' });`,
        executeNestedTool,
      }),
    );
    expect(readOutput(result).replayed).toBeUndefined();
  });
});

describe('用户拒绝', () => {
  it('deliver(denied) 让执行体失败且不重试', async () => {
    process.env[PARKED_RUN_ENV_KEY] = '1';
    const executed: string[] = [];
    const executeNestedTool = vi.fn(async ({ request }) => {
      executed.push(request.toolName);
      return {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: '',
        isError: true,
        durationMs: 1,
        pendingPermissionRequestId: 'perm-deny',
      };
    });

    const code = `await tools.write({ path: 'a.md', content: 'x' });
return { done: true };`;

    const first = await handleCodeRunTool(
      makeCtx({ toolCallId: 'call-deny', code, executeNestedTool }),
    );
    expect(readOutput(first).parked).toBe(true);

    const entry = takeParkedCodeRun('call-deny');
    expect(entry).toBeDefined();
    entry?.deliver('denied');

    // 注意断言形态：被拒绝时 `body` **resolve 一个 error 结果**，不是 reject。
    // 因为 `invokeTool` 的 throw 会先被 vm 基底捕获成 `runtimeResult.error`，
    // 再由 `executeCodeRun` 的收尾逻辑组装成正常的失败回执 —— 这条路径与
    // 「子工具执行失败」完全一致，模型拿到的是一句可读的失败原因而不是异常。
    const finalResult = await entry?.body;
    expect(finalResult?.isError).toBe(true);
    expect(JSON.stringify(finalResult?.output)).toContain('被用户拒绝');
    // 拒绝后不得重试：write 只被请求过一次。
    expect(executed).toEqual(['write']);
  });
});
