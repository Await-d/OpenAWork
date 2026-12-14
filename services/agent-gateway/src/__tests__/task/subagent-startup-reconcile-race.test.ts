/**
 * 回归（子代理启动竞态）：派发写 `running` 与「执行体尚未起来」之间必须由对账侧的
 * 派发宽限期兜底。
 *
 * 现场（2026-12-08 00:21:05）：同批派发两个后台子代理，其中一个 0 条消息、创建后
 * 214ms 被 `reconcileSessionStateStatusBatch` 判成「无活跃信号 + 非 idle」的异常残留，
 * 重置为 idle 并写入任务摘要「子代理续跑失败。」。
 *
 * **为什么不能改成「派发不写 running」**：`task/subagent-limits.ts` 的
 * `isActiveTaskChildSession` 用 `running | paused` 统计活跃子代理，`idle` 被当作终态、
 * 不占名额。派发不写 running 会让「已派发、流还没起来」的子代理完全不计入配额——
 * 同批派发时前一个尚未计数，`maxActivePerRoot` 直接失守。这比原 bug 更严重，所以
 * 修复落点必须在对账侧。
 *
 * 这里用源码扫描钉住不变量（同 `tool-sandbox-allow-by-default-guard.test.ts` 的手法）：
 * 这类竞态的行为测试很难稳定复现，只能靠断言把门。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_SRC = path.resolve(HERE, '../..');

const DELEGATION_SRC = path.join(GATEWAY_SRC, 'tools/sandbox/handlers/delegation.ts');
const TASK_BACKGROUND_SRC = path.join(GATEWAY_SRC, 'tools/sandbox/task-background.ts');
const RECONCILER_SRC = path.join(GATEWAY_SRC, 'session/session-runtime-reconciler.ts');
const RUNTIME_STATE_SRC = path.join(GATEWAY_SRC, 'session/session-runtime-state.ts');
const STOP_CHILD_SESSIONS_SRC = path.join(GATEWAY_SRC, 'session/stop-child-sessions.ts');

function readSource(filePath: string): string {
  return readFileSync(filePath, 'utf8');
}

describe('派发必须写 running（子代理配额依赖它）', () => {
  it('resume 与新建两条派发路径都带 `canExecuteImmediately ? running : idle`', () => {
    const source = readSource(DELEGATION_SRC);
    const writes = source.match(/canExecuteImmediately \? 'running' : 'idle'/g) ?? [];

    // 少一处就意味着有一条派发路径不占配额（见文件头的说明）。
    expect(writes).toHaveLength(2);
  });

  it('新建子会话的 INSERT 不得携带 state_status 列（默认 idle，随后由 UPDATE 置位）', () => {
    const source = readSource(DELEGATION_SRC);
    const insertMatch = /INSERT INTO sessions \(([^)]*)\)/.exec(source);

    expect(insertMatch).not.toBeNull();
    expect(insertMatch?.[1] ?? '').not.toMatch(/state_status/i);
  });
});

describe('对账侧必须为「刚派发」保留宽限期', () => {
  it('宽限期常量已导出且被单会话 / 批量两条判定真正使用', () => {
    const source = readSource(RUNTIME_STATE_SRC);

    expect(source).toMatch(/export const SESSION_DISPATCH_GRACE_SECONDS = 60;/);

    // 两条判定都以 `updated_at > datetime('now', ?)` 实现（单会话 + 批量）。
    const probes = source.match(/updated_at > datetime\('now', \?\)/g) ?? [];
    expect(probes).toHaveLength(2);
  });

  it('启动对账与停止路径必须跳过宽限期（否则崩溃残留会锁死子代理名额）', () => {
    const reconciler = readSource(RECONCILER_SRC);
    const calls = reconciler.match(/reconcileSessionRuntime\(\{/g) ?? [];
    const skipped = reconciler.match(/skipDispatchGrace: true/g) ?? [];

    // reconcileAllSessionRuntimes 的循环是唯一调用点，必须逐个跳过宽限期。
    expect(calls.length).toBeGreaterThan(0);
    expect(skipped).toHaveLength(calls.length);

    // 停止是用户明确意图，同样不能等宽限期。
    expect(readSource(STOP_CHILD_SESSIONS_SRC)).toMatch(/skipDispatchGrace: true/);
  });

  it('宽限期探测不得用 `SELECT 1 AS id` 形状（会与僵尸 deciding 的存在性探测混淆）', () => {
    const source = readSource(RUNTIME_STATE_SRC);

    // 僵尸 deciding 的探测用 `SELECT 1 AS id`；宽限期探测必须换一种形状，
    // 否则按 SQL 模式匹配的测试夹具（以及将来任何复用该模式的地方）会串味。
    const graceProbe = /`SELECT id FROM sessions[\s\S]*?updated_at > datetime\('now', \?\)/.exec(
      source,
    );
    expect(graceProbe).not.toBeNull();
  });
});

describe('子任务失败摘要按来源分档', () => {
  it('「对账重置」不得复用「续跑失败」文案', () => {
    const source = readSource(TASK_BACKGROUND_SRC);

    expect(source).toContain("'resume-request': '子代理续跑失败。'");
    expect(source).toContain("'stale-runtime-reset': '子代理未能启动");
    expect(source).toMatch(/input\.failureKind \?\? 'resume-request'/);
  });

  it('对账路径的每一处 reconcileResumedTaskChildSession 都必须声明 failureKind', () => {
    const source = readSource(RECONCILER_SRC);
    const calls = source.match(/reconcileResumedTaskChildSession\(\{/g) ?? [];
    const declared = source.match(/failureKind: 'stale-runtime-reset'/g) ?? [];

    expect(calls.length).toBeGreaterThan(0);
    expect(declared.length).toBe(calls.length);
  });
});
