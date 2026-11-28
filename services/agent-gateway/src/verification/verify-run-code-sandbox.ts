/**
 * 验收：`run_code`（PTC）在**真实沙箱**里的两条安全不变量。
 *
 * handler 级单测（`__tests__/tools/code-run.test.ts`）手工构造 ctx，绕过了
 * `ToolSandbox` 的静态白名单、会话启用判定与权限阶梯。那三段各有一处漏注册
 * 就会让这个工具「看起来能用、实际不可用」或「静默免审批」，而单测全都发现不了。
 *
 * 因此这里只钉两条：
 *
 *   1. **分派可达**：`run_code` 必须走到 handler，而不是以
 *      `Tool "run_code" is not allowed` / `not enabled for this session` 结束
 *      （`TOOL_WHITELIST` 与 `tool-definitions.ts` 任一处漏登记都会这样）。
 *   2. **默认 ask**：`run_code` 能跑任意 JS，绝不能静默放行。它刻意不映射到
 *      `bash` 类别、也不进 `ALLOW_BY_DEFAULT_TOOL_NAMES`，因此
 *      `resolvePermissionCategory` 走 fail-closed 的 `custom`（默认 ask），
 *      首次调用必然返回 `pendingPermissionRequestId`。
 *
 * 批准后真正执行的那条路径由 handler 单测覆盖（那里能直接断言 `result`），
 * 不在这里重复搭一套授权夹具 —— 那需要伪造 `permission_requests` 的 approved
 * 状态与 grant 记录，成本远高于收益。
 */

import { randomUUID } from 'node:crypto';
import { closeDb, connectDb, migrate, sqliteRun } from '../infra/db.js';
import { createDefaultSandbox } from '../tools/sandbox/create-default-sandbox.js';
import { assert, withTempEnv } from './task-verification-helpers.js';

const userId = `u-ptc-${randomUUID()}`;
const sessionId = `s-ptc-${randomUUID()}`;

async function main(): Promise<void> {
  await withTempEnv(
    {
      // 与其它验收脚本同口径：关掉 flat MCP，避免工具面受宿主 `.env` 影响。
      OPENAWORK_DISABLE_MCP_FLAT_TOOLS: '1',
    },
    async () => {
      process.env['DATABASE_URL'] = ':memory:';
      process.env['OPENAWORK_APP_VERSION'] = '0.0.0-verify';
      await connectDb();
      await migrate();
      try {
        sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
          userId,
          `${userId}@example.test`,
        ]);
        sqliteRun(
          `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
           VALUES (?, ?, 'ptc', '{}', 'idle')`,
          [sessionId, userId],
        );

        const sandbox = createDefaultSandbox([], { userId });
        const signal = new AbortController().signal;
        const request = {
          toolCallId: 'call-run-code-1',
          toolName: 'run_code',
          rawInput: { code: 'const a = 2; const b = 3; return { sum: a + b };' },
        };

        const result = await sandbox.execute(request, signal, sessionId);
        const outputText = typeof result.output === 'string' ? result.output : '';

        assert(
          !outputText.includes('is not allowed'),
          `run_code 被静态白名单拦下（检查 TOOL_WHITELIST）：${outputText}`,
        );
        assert(
          !outputText.includes('is not enabled for this session'),
          `run_code 被会话可见性拦下（检查 tool-definitions 注册）：${outputText}`,
        );
        assert(
          typeof result.pendingPermissionRequestId === 'string' &&
            result.pendingPermissionRequestId.length > 0,
          `run_code 必须默认走审批（不得静默放行）；实际 output=${JSON.stringify(result.output)}`,
        );

        console.log('verify-run-code-sandbox: ok（分派可达 + 默认 ask）');
      } finally {
        await closeDb();
      }
    },
  );
}

void main().catch((error) => {
  console.error('verify-run-code-sandbox: failed');
  console.error(error);
  process.exitCode = 1;
});
