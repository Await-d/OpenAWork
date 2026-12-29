/**
 * 工作区 MCP 策略在执行路径的同源守卫。
 *
 * 工具声明阶段由 `stream-round-context.ts` 负责组装，现按要求不再套工作区 MCP 白名单；
 * `task-reference.ts` 的 legacy 执行路径仍必须调用 `resolveSessionMcpPolicyForSession`，
 * 以保持 MCP 工具执行作用域与配置策略一致。
 *
 * 断言的是**结构**（谁调了谁）而不是行为——行为由 `workspace-mcp-defaults.test.ts`
 * 的纯函数用例覆盖，两者分工不同。
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = new URL('../../', import.meta.url);

function readSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, SRC_ROOT), 'utf8');
}

const EXECUTION_SCOPE_FILES = ['tools/sandbox/task-reference.ts'] as const;

/**
 * 流式两条入口（正常轮 / 审批续跑）**不再各自实现** flat MCP 展开：它们把工具面
 * 组装整体委托给 `routes/stream-round-context.ts`。各自写一遍已经漂移过一次——
 * 普通 chat 会话审批续跑后工具面回退成 `mcp_list_tools` / `mcp_call`，同时
 * `flatMcpToolsEnabled` 翻成 false，stable system 里的 websearch 路由段跟着变，
 * 整个 prompt-cache 前缀在「点一次批准」之后失效。因此这里锁的是「必须委托」。
 */
const TOOL_SURFACE_CALLERS = ['routes/stream.ts', 'routes/stream-runtime.ts'] as const;

describe('工作区 MCP 策略的执行范围同源', () => {
  for (const file of EXECUTION_SCOPE_FILES) {
    it(`${file} 走 resolveSessionMcpPolicyForSession`, () => {
      expect(readSource(file)).toMatch(/resolveSessionMcpPolicyForSession/);
    });
  }

  for (const file of TOOL_SURFACE_CALLERS) {
    it(`${file} 委托 assembleStreamToolSurface 组装工具面`, () => {
      const source = readSource(file);
      expect(source).toMatch(/assembleStreamToolSurface\s*\(/);
      // 自己再算一遍白名单 = 又出现第二个实现，漂移会从这里重新长出来。
      expect(source).not.toMatch(/resolveSessionMcpPolicyForSession/);
    });
  }

  it('stream.ts / stream-runtime.ts 不直接调用纯函数 resolveSessionMcpAllowlist(', () => {
    // 直接调纯函数意味着调用方要自己算 workspaceDefaults —— 那就等于把
    // 「显式声明时短路工作区解析」的优化漏掉，执行作用域上每次工具调用都会
    // 多跑一次递归的 workspace 解析。
    for (const file of ['routes/stream.ts', 'routes/stream-runtime.ts']) {
      expect(readSource(file)).not.toMatch(/\bresolveSessionMcpAllowlist\s*\(/);
    }
  });

  it('Team 执行作用域不再叠加 workspace / requested MCP 白名单', () => {
    const source = readSource('tools/sandbox/task-reference.ts');
    const body = source.slice(source.indexOf('export function buildSessionMcpExecutionScope('));
    expect(body).toMatch(/mcpScope\.isTeamSession\s*\?\s*undefined/);
  });
});
