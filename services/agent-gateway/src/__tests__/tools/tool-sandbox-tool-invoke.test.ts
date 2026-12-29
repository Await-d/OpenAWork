/**
 * `tool_invoke` 沙箱接线回归：
 *   1. allowlist 内的折叠工具被解包并按真实工具执行；
 *   2. allowlist 之外的工具直接拒绝（不降级放行）；
 *   3. 会话内已禁用的内层工具（clarify 模式下的 bash）拒绝；
 *   4. 嵌套 tool_invoke / tool_search 拒绝；
 *   5. 审计行记的是内层工具名（而不是呈报名 tool_invoke）且与内层参数配对。
 *
 * 权限语义靠「解包早于权限阶梯」结构性保证：解包后请求以内层工具名走
 * `ensurePermissionForTool`，deny/ask/审批与直接调用完全一致。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MessageStoreV2 from '../../message/message-store-v2.js';

vi.mock('../../infra/db.js', async () => {
  const { TEST_WORKSPACE, mocks } = await import('./tool-sandbox-test-support.js');
  return {
    WORKSPACE_ACCESS_RESTRICTED: false,
    WORKSPACE_ROOT: TEST_WORKSPACE,
    WORKSPACE_ROOTS: [TEST_WORKSPACE],
    sqliteAll: mocks.sqliteAllMock,
    sqliteGet: mocks.sqliteGetMock,
    sqliteRun: mocks.sqliteRunMock,
    sqliteRunWithRowId: vi.fn(() => 1),
  };
});

vi.mock('../../message/message-store-v2.js', async () => {
  const { mocks } = await import('./tool-sandbox-test-support.js');
  const actual = await vi.importActual<typeof MessageStoreV2>('../../message/message-store-v2.js');
  return {
    ...actual,
    transitionToolToRunning: mocks.transitionToolToRunningMock,
  };
});

vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: vi.fn(),
}));

import { TEST_WORKSPACE, mocks } from './tool-sandbox-test-support.js';
import { createDefaultSandbox } from '../../tools/tool-sandbox.js';

async function executeTool(toolName: string, rawInput: Record<string, unknown>, sessionId: string) {
  const sandbox = createDefaultSandbox();
  return sandbox.execute(
    {
      toolCallId: `call-${sessionId}-${toolName}`,
      toolName,
      rawInput,
    },
    new AbortController().signal,
    sessionId,
    {
      clientRequestId: `req-${sessionId}`,
      nextRound: 1,
      requestData: { clientRequestId: `req-${sessionId}` },
    },
  );
}

describe('tool-sandbox · tool_invoke 解包与门控', () => {
  beforeEach(() => {
    rmSync(TEST_WORKSPACE, { recursive: true, force: true });
    mkdirSync(TEST_WORKSPACE, { recursive: true });
    mocks.sqliteAllMock.mockReset();
    mocks.sqliteAllMock.mockImplementation(() => []);
    mocks.sqliteGetMock.mockClear();
    mocks.sqliteRunMock.mockReset();
    mocks.transitionToolToRunningMock.mockReset();
    mocks.roleLayer = null;
    mocks.teamParentSessionId = null;
    mocks.handoffState = null;
    mocks.requireBoundWorkspace = false;
    mocks.metadataJson = JSON.stringify({
      workingDirectory: TEST_WORKSPACE,
      toolInvokeAllowlist: ['session_list'],
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    rmSync(TEST_WORKSPACE, { recursive: true, force: true });
  });

  it('allowlist 内的折叠工具被解包并按真实工具执行', async () => {
    const result = await executeTool('tool_invoke', { tool: 'session_list' }, 'invoke-ok');

    expect(result.isError).toBe(false);
    expect(String(result.output)).toContain('No sessions found.');
    expect(String(result.output)).not.toContain('not available');
  });

  it('allowlist 之外的工具直接拒绝', async () => {
    const result = await executeTool(
      'tool_invoke',
      { tool: 'bash', arguments: { command: 'echo hi' } },
      'invoke-reject',
    );

    expect(result.isError).toBe(true);
    expect(String(result.output)).toContain('not available in this session');
  });

  it('会话内已禁用的内层工具拒绝（clarify 模式的 bash）', async () => {
    mocks.metadataJson = JSON.stringify({
      workingDirectory: TEST_WORKSPACE,
      dialogueMode: 'clarify',
      toolInvokeAllowlist: ['bash'],
    });

    const result = await executeTool('tool_invoke', { tool: 'bash' }, 'invoke-clarify');

    expect(result.isError).toBe(true);
    expect(String(result.output)).toContain('disabled for this session');
  });

  it('拒绝嵌套 tool_invoke / tool_search', async () => {
    for (const inner of ['tool_invoke', 'tool_search']) {
      const result = await executeTool(
        'tool_invoke',
        { tool: inner, arguments: {} },
        'invoke-nested',
      );
      expect(result.isError).toBe(true);
      expect(String(result.output)).toContain('不能嵌套');
    }
  });

  it('tool_search 返回精简候选，完整 schema 仅按 allowlist 精确查询', async () => {
    mocks.metadataJson = JSON.stringify({
      workingDirectory: TEST_WORKSPACE,
      toolInvokeAllowlist: ['lsp_symbols', 'repo_overview'],
    });

    const candidates = await executeTool(
      'tool_search',
      { query: 'lsp_symbols' },
      'search-candidates',
    );
    const candidatePayload = JSON.parse(String(candidates.output)) as {
      tools: Array<Record<string, unknown>>;
    };
    expect(candidatePayload.tools.map((tool) => tool.name)).toEqual(['lsp_symbols']);
    expect(candidatePayload.tools[0]).toHaveProperty('signature');
    expect(candidatePayload.tools[0]).not.toHaveProperty('parameters');

    const details = await executeTool('tool_search', { tool: 'lsp_symbols' }, 'search-details');
    const detailPayload = JSON.parse(String(details.output)) as {
      tools: Array<Record<string, unknown>>;
    };
    expect(detailPayload.tools).toHaveLength(1);
    expect(detailPayload.tools[0]).toHaveProperty('parameters');

    const hiddenTool = await executeTool('tool_search', { tool: 'bash' }, 'search-hidden');
    expect(String(hiddenTool.output)).toContain('not available in this session');
  });

  it('内层工具的参数校验失败按内层工具名记账', async () => {
    // 修复前审计写成「呈报名 tool_invoke + 内层参数 {}」，排障面板因此显示
    // 「工具 tool_invoke / 输入 {} / 输出 工具 "look_at" 参数校验失败」。
    mocks.metadataJson = JSON.stringify({
      workingDirectory: TEST_WORKSPACE,
      toolInvokeAllowlist: ['look_at'],
    });

    const result = await executeTool(
      'tool_invoke',
      { tool: 'look_at', arguments: {} },
      'invoke-look-at',
    );

    expect(result.isError).toBe(true);
    expect(String(result.output)).toContain('参数校验失败');

    const auditInsert = mocks.sqliteRunMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO audit_logs'),
    );
    expect(auditInsert, '应当写入一条审计行').toBeDefined();
    // 参数顺序：session_id, tool_name, request_id, input_json, output_json, ...
    expect(auditInsert?.[1]?.[1]).toBe('look_at');
  });

  it('read 工具不受 .agentignore 排除策略拦截，但内置敏感模式仍拒绝', async () => {
    const { __resetWorkspaceIgnoreRulesCacheForTest } =
      await import('../../workspace/workspace-safety.js');
    __resetWorkspaceIgnoreRulesCacheForTest();

    const docDir = join(TEST_WORKSPACE, '.agentdocs', 'workflow');
    mkdirSync(docDir, { recursive: true });
    const docPath = join(docDir, 'old-plan.md');
    writeFileSync(docPath, '# old plan\n', 'utf8');
    writeFileSync(
      join(TEST_WORKSPACE, '.agentignore'),
      '.agentdocs/workflow/old-plan.md\n',
      'utf8',
    );
    const envPath = join(TEST_WORKSPACE, '.env');
    writeFileSync(envPath, 'TOKEN=1\n', 'utf8');

    const doc = await executeTool('read', { path: docPath }, 'read-agentignored-doc');
    expect(doc.isError).toBe(false);

    const listed = await executeTool('list', { path: docDir, depth: 1 }, 'list-agentignored-doc');
    expect(listed.isError).toBe(false);
    expect(JSON.stringify(listed.output)).toContain('old-plan.md');

    const grepped = await executeTool(
      'grep',
      { pattern: 'old plan', path: docDir },
      'grep-agentignored-doc',
    );
    expect(grepped.isError).toBe(false);
    expect(JSON.stringify(grepped.output)).toContain('old-plan.md');

    const env = await executeTool('read', { path: envPath }, 'read-env');
    expect(env.isError).toBe(true);
    expect(String(env.output)).toContain('protected by agentignore rules');
  });
});
