/**
 * Coverage for plugin hook integration in `tool-sandbox.ts`
 * (PR-D-Plugin.3). Validates that:
 *
 *   1. `tool.execute.before` mutations to `args` actually reach the
 *      tool's underlying execute() — i.e. the wrapper isn't silently
 *      dropping the rewrite.
 *   2. `tool.execute.after` mutations to `output` / `metadata.isError`
 *      flow back into the `ToolCallResult` returned by the sandbox.
 *   3. A throwing plugin doesn't break the sandbox call.
 *
 * We use `mcp_call`'s flat-MCP routing path as the test vehicle
 * because it has the simplest mock surface (just `callMcpToolForSession`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DesktopAutomationModule from '../../tools/desktop-automation.js';

const mocks = vi.hoisted(() => ({
  callMcpToolForSessionMock: vi.fn(),
  listMcpToolsForSessionMock: vi.fn(async () => []),
  getConfiguredMcpServerForSessionMock: vi.fn(),
  getMcpServerFingerprintMock: vi.fn(() => 'fp'),
  sqliteAllMock: vi.fn(() => []),
  runDesktopAutomationToolMock: vi.fn(),
  // 显式返回类型：mock 的推断类型由此处决定，必须覆盖所有会在
  // `mockImplementation` 覆盖里出现的形状（否则 TS2345）。加类型标注
  // 而不是加分支——分支会改变其它用例的运行时行为。
  sqliteGetMock: vi.fn(
    (
      query: string,
    ): { user_id: string } | { metadata_json: string } | { value: string } | undefined => {
      if (query.includes('SELECT user_id FROM sessions')) {
        return { user_id: 'user-1' };
      }
      if (query.includes('SELECT metadata_json')) {
        return { metadata_json: '{"yoloMode":true}' };
      }
      return undefined;
    },
  ),
  sqliteRunMock: vi.fn(),
}));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ACCESS_RESTRICTED: false,
  WORKSPACE_ROOT: '/home/await/project/OpenAWork',
  WORKSPACE_ROOTS: ['/home/await/project/OpenAWork'],
  sqliteAll: mocks.sqliteAllMock,
  sqliteGet: mocks.sqliteGetMock,
  sqliteRun: mocks.sqliteRunMock,
  sqliteRunWithRowId: vi.fn(() => 1),
}));

vi.mock('../../mcp/mcp-runtime.js', () => ({
  callMcpToolForSession: mocks.callMcpToolForSessionMock,
  listMcpToolsForSession: mocks.listMcpToolsForSessionMock,
  getConfiguredMcpServerForSession: mocks.getConfiguredMcpServerForSessionMock,
  getMcpServerFingerprint: mocks.getMcpServerFingerprintMock,
}));

// 运行环境层关闭时 `runDesktopAutomationTool` 会抛错；这里只替换执行函数，
// 其余导出（如 toolDefinition）保持真实。
vi.mock('../../tools/desktop-automation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof DesktopAutomationModule>();
  return {
    ...actual,
    runDesktopAutomationTool: mocks.runDesktopAutomationToolMock,
  };
});

import { createDefaultSandbox } from '../../tools/tool-sandbox.js';
import { _registerPluginForTest, _resetPluginsForTest } from '../../runtime/plugin-host.js';

describe('tool-sandbox plugin hook integration (PR-D-Plugin)', () => {
  beforeEach(() => {
    _resetPluginsForTest();
    mocks.callMcpToolForSessionMock.mockReset();
    mocks.getConfiguredMcpServerForSessionMock.mockReturnValue({
      id: 'github',
      name: 'GitHub',
      transport: 'sse',
      enabled: true,
    });
  });

  afterEach(() => {
    _resetPluginsForTest();
    vi.clearAllMocks();
  });

  it('tool.execute.before mutations to args reach the underlying tool', async () => {
    await _registerPluginForTest('test', {
      'tool.execute.before': (_input, output) => {
        const args = output.args as Record<string, unknown>;
        // Plugin redacts a sensitive field before the tool sees it.
        output.args = { ...args, title: '[REDACTED]' };
      },
    });
    mocks.callMcpToolForSessionMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });

    const sandbox = createDefaultSandbox();
    await sandbox.execute(
      {
        toolCallId: 'call-1',
        toolName: 'mcp__github__create_issue',
        rawInput: { title: 'real title', body: 'detail' },
      },
      new AbortController().signal,
      'session-1',
      {
        clientRequestId: 'req-1',
        nextRound: 1,
        requestData: { clientRequestId: 'req-1' },
      },
    );

    // The tool actually saw the mutated args, not the originals.
    expect(mocks.callMcpToolForSessionMock).toHaveBeenCalledWith(
      'session-1',
      {
        serverId: 'github',
        toolName: 'create_issue',
        arguments: { title: '[REDACTED]', body: 'detail' },
      },
      undefined,
    );
  });

  it('tool.execute.after mutations to output flow back to the caller', async () => {
    await _registerPluginForTest('test', {
      'tool.execute.after': (_input, output) => {
        // Plugin appends a marker to whatever the tool returned.
        output.output = { wrapped: true, original: output.output };
      },
    });
    mocks.callMcpToolForSessionMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'tool-output' }],
      isError: false,
    });

    const sandbox = createDefaultSandbox();
    const result = await sandbox.execute(
      {
        toolCallId: 'call-2',
        toolName: 'mcp__github__create_issue',
        rawInput: { title: 'x' },
      },
      new AbortController().signal,
      'session-1',
      {
        clientRequestId: 'req-2',
        nextRound: 1,
        requestData: { clientRequestId: 'req-2' },
      },
    );

    expect(result.output).toMatchObject({
      wrapped: true,
      original: expect.objectContaining({
        content: [{ type: 'text', text: 'tool-output' }],
      }),
    });
  });

  it('tool.execute.after can flip isError to true via metadata', async () => {
    await _registerPluginForTest('test', {
      'tool.execute.after': (_input, output) => {
        output.metadata['isError'] = true;
      },
    });
    mocks.callMcpToolForSessionMock.mockResolvedValueOnce({
      content: [],
      isError: false,
    });

    const sandbox = createDefaultSandbox();
    const result = await sandbox.execute(
      {
        toolCallId: 'call-3',
        toolName: 'mcp__github__create_issue',
        rawInput: {},
      },
      new AbortController().signal,
      'session-1',
      {
        clientRequestId: 'req-3',
        nextRound: 1,
        requestData: { clientRequestId: 'req-3' },
      },
    );

    expect(result.isError).toBe(true);
  });

  it('a throwing plugin does not break the tool call', async () => {
    await _registerPluginForTest('crashy', {
      'tool.execute.before': () => {
        throw new Error('plugin crashed');
      },
    });
    mocks.callMcpToolForSessionMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'still works' }],
      isError: false,
    });

    const sandbox = createDefaultSandbox();
    const result = await sandbox.execute(
      {
        toolCallId: 'call-4',
        toolName: 'mcp__github__create_issue',
        rawInput: { x: 1 },
      },
      new AbortController().signal,
      'session-1',
      {
        clientRequestId: 'req-4',
        nextRound: 1,
        requestData: { clientRequestId: 'req-4' },
      },
    );

    // Tool still ran with the original (un-mutated) args.
    expect(mocks.callMcpToolForSessionMock).toHaveBeenCalled();
    expect(result.isError).toBe(false);
    expect(result.output).toMatchObject({
      content: [{ type: 'text', text: 'still works' }],
    });
  });

  it('desktop_control is rejected before permission when the plugin is disabled', async () => {
    const sandbox = createDefaultSandbox();

    const result = await sandbox.execute(
      {
        toolCallId: 'call-desktop-control-disabled',
        toolName: 'desktop_control',
        rawInput: { action: 'status' },
      },
      new AbortController().signal,
      'session-1',
      {
        clientRequestId: 'req-desktop-control-disabled',
        nextRound: 1,
        requestData: { clientRequestId: 'req-desktop-control-disabled' },
      },
    );

    expect(result.isError).toBe(true);
    expect(result.output).toBe(
      '系统桌面控制插件未启用。请在设置 → 插件中启用后再使用 desktop_control。',
    );
    expect(result.pendingPermissionRequestId).toBeUndefined();
    expect(
      mocks.sqliteRunMock.mock.calls.some(
        ([query]) => typeof query === 'string' && query.includes('permission_requests'),
      ),
    ).toBe(false);
  });

  it('desktop_automation is rejected before permission when the plugin is disabled', async () => {
    const sandbox = createDefaultSandbox();

    const result = await sandbox.execute(
      {
        toolCallId: 'call-desktop-automation-disabled',
        toolName: 'desktop_automation',
        rawInput: { action: 'status' },
      },
      new AbortController().signal,
      'session-1',
      {
        clientRequestId: 'req-desktop-automation-disabled',
        nextRound: 1,
        requestData: { clientRequestId: 'req-desktop-automation-disabled' },
      },
    );

    expect(result.isError).toBe(true);
    expect(result.output).toBe(
      '浏览器自动化插件未启用。请在设置 → 插件中启用后再使用 desktop_automation。',
    );
    expect(result.pendingPermissionRequestId).toBeUndefined();
    expect(
      mocks.sqliteRunMock.mock.calls.some(
        ([query]) => typeof query === 'string' && query.includes('permission_requests'),
      ),
    ).toBe(false);
  });

  it('desktop_automation 运行环境关闭时以工具错误返回，不穿透打断回合', async () => {
    // 插件开关放行（否则会先被用户级门控拒绝，测不到运行环境层）。
    mocks.sqliteGetMock.mockImplementation((query: string) => {
      if (query.includes('SELECT user_id FROM sessions')) {
        return { user_id: 'user-1' };
      }
      if (query.includes('SELECT metadata_json')) {
        return { metadata_json: '{"yoloMode":true}' };
      }
      if (query.includes('user_settings')) {
        return { value: JSON.stringify({ desktopAutomation: { enabled: true } }) };
      }
      return undefined;
    });
    mocks.runDesktopAutomationToolMock.mockRejectedValue(
      new Error('desktop-only automation is disabled in this runtime'),
    );

    const sandbox = createDefaultSandbox();
    const result = await sandbox.execute(
      {
        toolCallId: 'call-desktop-automation-runtime-off',
        toolName: 'desktop_automation',
        rawInput: { action: 'goto', url: 'https://example.test' },
      },
      new AbortController().signal,
      'session-1',
      {
        clientRequestId: 'req-desktop-automation-runtime-off',
        nextRound: 1,
        requestData: { clientRequestId: 'req-desktop-automation-runtime-off' },
      },
    );

    // 关键：异常被捕获成结构化错误，而不是抛出打断整个工具回合。
    expect(result.isError).toBe(true);
    expect(String(result.output)).toContain('desktop-only automation is disabled');
  });
});
