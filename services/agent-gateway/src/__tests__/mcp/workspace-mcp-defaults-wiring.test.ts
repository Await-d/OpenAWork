/**
 * 工作区 MCP 白名单的**入口同源守卫**。
 *
 * 同一个会话有三条路径会算 MCP 可见面：
 *   1. `routes/stream.ts`          —— flat 模式（chat / team 的扁平工具注入）
 *   2. `routes/stream-runtime.ts`  —— flat 模式（审批续跑 / 后台派遣）
 *   3. `tools/sandbox/task-reference.ts` 的 `buildSessionMcpExecutionScope`
 *      —— legacy 模式（`mcp_list_tools` / `mcp_call` / 扁平工具的执行作用域）
 *
 * 只改其中一部分时，工作区默认白名单会在另一部分**静默失效**：现场形态就是
 * 「flat 模式生效、legacy 部署完全看不到效果」，而两条路径都不会报错。这条测试
 * 用源码级断言钉住「三个入口必须共用 `resolveSessionMcpAllowlistForSession`」，
 * 将来新增第四条路径时它会失败，提醒改的人一起接上。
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

const ENTRY_FILES = ['routes/stream-round-context.ts', 'tools/sandbox/task-reference.ts'] as const;

/**
 * 流式两条入口（正常轮 / 审批续跑）**不再各自实现** flat MCP 展开：它们把工具面
 * 组装整体委托给 `routes/stream-round-context.ts`。各自写一遍已经漂移过一次——
 * 普通 chat 会话审批续跑后工具面回退成 `mcp_list_tools` / `mcp_call`，同时
 * `flatMcpToolsEnabled` 翻成 false，stable system 里的 websearch 路由段跟着变，
 * 整个 prompt-cache 前缀在「点一次批准」之后失效。因此这里锁的是「必须委托」。
 */
const TOOL_SURFACE_CALLERS = ['routes/stream.ts', 'routes/stream-runtime.ts'] as const;

describe('工作区 MCP 白名单的入口同源', () => {
  for (const file of ENTRY_FILES) {
    it(`${file} 走 resolveSessionMcpAllowlistForSession`, () => {
      expect(readSource(file)).toMatch(/resolveSessionMcpAllowlistForSession/);
    });
  }

  for (const file of TOOL_SURFACE_CALLERS) {
    it(`${file} 委托 assembleStreamToolSurface 组装工具面`, () => {
      const source = readSource(file);
      expect(source).toMatch(/assembleStreamToolSurface\s*\(/);
      // 自己再算一遍白名单 = 又出现第二个实现，漂移会从这里重新长出来。
      expect(source).not.toMatch(/resolveSessionMcpAllowlistForSession/);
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

  it('task-reference.ts 不再自行拼装 allowedServerIds', () => {
    // 历史实现：`if (requested.length > 0 || isTeamSession) return { allowedServerIds: [...] }`。
    // 这段一旦回归，legacy 路径就会绕过工作区默认。
    const source = readSource('tools/sandbox/task-reference.ts');
    expect(source).not.toMatch(/allowedServerIds:\s*\[\.\.\.mcpScope\.requestedMcpServers\]/);
    expect(source).not.toMatch(/requestedMcpServers\.length\s*>\s*0\s*\|\|/);
  });
});
