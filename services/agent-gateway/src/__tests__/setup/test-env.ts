import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

if (!process.env['DATABASE_URL'] && !process.env['OPENAWORK_DATABASE_PATH']) {
  process.env['DATABASE_URL'] = ':memory:';
}

if (!process.env['OPENAWORK_APP_VERSION']) {
  process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
}

/**
 * 工作区之外的**分级放行**默认关闭。
 *
 * `workspace/workspace-path-tiers.ts` 的产品默认是「系统临时目录与用户输出目录可读写」
 * （`OPENAWORK_SCRATCH_ACCESS` / `OPENAWORK_USER_OUTPUT_ACCESS` 默认 `write`）。而大量
 * 测试的「工作区外」fixture 恰好落在 `/tmp` 下（`mkdtempSync(join(tmpdir(), ...))`），
 * 于是越界路径被判定为「可放行」而转成一条待审批请求 —— 这些用例测的是**边界本身**，
 * 期望的是拒绝，会因此全部失败，且失败形态是「收到了审批提示」而不是「被拒绝」，
 * 看上去像是安全回归。
 *
 * 这里统一关掉，让测试默认跑在**严格边界**语义下。分档本身的契约（含每一档的默认值）
 * 由 `__tests__/workspace/workspace-path-tiers.test.ts` 覆盖 —— 它在 `beforeEach` 里
 * `delete` 这些变量回到产品默认，因此不受这里影响。
 *
 * 需要验证「工作区外低风险位置可写」的用例，应显式设置对应的 env，而不是依赖本默认值。
 *
 * **必须无条件覆盖，不能用 `if (!process.env[...])` 守卫**：`.env.example` 正是用
 * `# OPENAWORK_SCRATCH_ACCESS=write` 介绍这两个开关的，开发者照抄进 `.env` 后 bun 会
 * 自动加载它 —— 守卫一旦失效，十几个「工作区外应被拒绝」的用例会以「收到了审批提示」
 * 的形态集体变红，而失败信息里一个字都不会提到 `.env`。
 */
process.env['OPENAWORK_SCRATCH_ACCESS'] = 'off';
process.env['OPENAWORK_USER_OUTPUT_ACCESS'] = 'off';

/**
 * 未绑定工作区会话的产品回退目录 = 平台「文档目录」下的 OpenAWork
 * （`workspace-safety.ts` 的 `resolveUnboundSessionWorkspaceFallback`）。单测里
 * `WORKSPACE_ROOT` 常被替换成 `/tmp/openawork-tool-sandbox-*` 这类**不像仓库**的
 * 临时目录，于是这条回退被真实触发，任务图会写进开发者本机的
 * `~/Documents/OpenAWork/.agentdocs/tasks/`。
 *
 * 这里把文档目录指向一次性临时目录（显式设置 XDG_DOCUMENTS_DIR 时尊重调用方），
 * 回退路径仍被真实执行，只是落点被沙箱化，且按测试文件清理，避免跨用例残留
 * （固定 sessionId 的用例会读到上一次的任务图）。
 * CI 为 ubuntu-latest；Linux 之外（macOS/Windows）平台适配器不读该变量。
 */
const pendingSandboxDocumentsDir = process.env['XDG_DOCUMENTS_DIR']
  ? null
  : mkdtempSync(join(tmpdir(), 'openawork-test-documents-'));

if (pendingSandboxDocumentsDir) {
  process.env['XDG_DOCUMENTS_DIR'] = pendingSandboxDocumentsDir;
}

afterAll(() => {
  if (pendingSandboxDocumentsDir) {
    rmSync(pendingSandboxDocumentsDir, { recursive: true, force: true });
  }
});
