/**
 * 逐工具权限派生注册表的回归锁定。
 *
 * 这些用例锁定「参数 → scope/reason/riskLevel/previewAction/always」的派生结果，
 * 是 `buildPermissionRequestContext` 从中心 switch 下沉到
 * `permission/tool-permission-derivers.ts` 之后的行为基线。
 *
 * 只 mock 外部 I/O 边界（db / MCP runtime / workspace 校验 / 重依赖工具模块），
 * bash-arity、mcp-tool-naming、mcp-tool-input、tool-path-aliases 走真实实现。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: { validateWorkspaceOk: true },
  getMcpServerFingerprint: vi.fn(() => 'fp-abc'),
  getConfiguredMcpServerForSession: vi.fn(() => ({
    id: 'github',
    name: 'GitHub',
    transport: 'sse',
    enabled: true,
  })),
}));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ROOT: '/workspace',
  WORKSPACE_ROOTS: ['/workspace'],
  WORKSPACE_ACCESS_RESTRICTED: true,
  sqliteGet: () => undefined,
  sqliteAll: () => [],
  sqliteRun: () => undefined,
}));

vi.mock('../../mcp/mcp-runtime.js', () => ({
  callMcpToolForSession: vi.fn(),
  listMcpToolsForSession: vi.fn(async () => []),
  getConfiguredMcpServerForSession: mocks.getConfiguredMcpServerForSession,
  getMcpServerFingerprint: mocks.getMcpServerFingerprint,
}));

vi.mock('../../workspace/workspace-safety.js', () => ({
  getSessionWorkingDirectory: () => '/workspace',
  getSessionWorkspaceRoot: () => '/workspace',
  requiresBoundSessionWorkspace: () => false,
  assertSessionWorkingDirectory: () => '/workspace',
  rewriteUnboundPlaceholderPath: (_sessionId: string, path: string) => path,
  validateSessionWorkspacePath: ({ path }: { path: string }) =>
    mocks.state.validateWorkspaceOk
      ? { ok: true, safePath: path, workingDirectory: '/workspace' }
      : { ok: false, reason: 'outside-session-workspace' },
  hasWorkspacePermanentPermission: () => false,
}));

vi.mock('../../tools/apply-patch-tools.js', () => ({
  applyPatchToolDefinition: { name: 'apply_patch' },
  buildApplyPatchPermissionScope: (patchText: string) => `patch:${patchText.length}`,
}));

// permission-approval-match 引入了 permission-contract，后者会值导入 routes/stream.js，
// 把整个 gateway 拉进本单测的模块图（tool-sandbox / whitelist / workspace-tools …）。
// 这里只保留 permission-approval-match 实际用到的 always 解析，切断重依赖链。
vi.mock('../../permission/permission-contract.js', () => ({
  parsePermissionAlwaysJson: (raw: string | null): string[] => {
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        );
      }
      if (parsed !== null && typeof parsed === 'object') {
        const flat: unknown = Reflect.get(parsed, 'flat');
        if (Array.isArray(flat)) {
          return flat.filter(
            (value): value is string => typeof value === 'string' && value.length > 0,
          );
        }
      }
    } catch {
      return [];
    }
    return [];
  },
}));

vi.mock('../../tools/workspace-tools.js', () => ({
  WORKSPACE_TOOL_NAMES: [],
  listTool: { name: 'list' },
  readTool: { name: 'read' },
  globTool: { name: 'glob' },
  grepTool: { name: 'grep' },
  resolveWorkspaceReviewFilePath: (_rootPath: string, filePath: string) => filePath,
}));

import {
  buildToolPermissionRequestContext,
  listToolPermissionDeriverNames,
  type ToolPermissionDerivationContext,
} from '../../permission/tool-permission-derivers.js';

function ctx(
  toolName: string,
  rawInput: Record<string, unknown> = {},
  sshManaged = false,
): ToolPermissionDerivationContext {
  return { sessionId: 'session-1', toolName, rawInput, sshManaged };
}

beforeEach(() => {
  mocks.state.validateWorkspaceOk = true;
  mocks.getMcpServerFingerprint.mockClear();
  mocks.getConfiguredMcpServerForSession.mockClear();
});

describe('tool permission derivers · 简单任务 / 渠道 / 桌面类', () => {
  const cases: Array<{
    tool: string;
    input: Record<string, unknown>;
    scope: string;
    risk: 'low' | 'medium' | 'high';
  }> = [
    { tool: 'task_create', input: { subject: '修复登录' }, scope: 'task:修复登录', risk: 'medium' },
    { tool: 'task_create', input: {}, scope: 'task:*', risk: 'medium' },
    { tool: 'task_update', input: { id: 't-1' }, scope: 'task:t-1', risk: 'low' },
    { tool: 'task_update', input: {}, scope: 'task:*', risk: 'low' },
    // NOTE（261102 T-21）：`call_omo_agent` 派生器已随入口收敛删除；`subagent`/`task`
    // 委派统一走 taskPermissionDeriver（riskLevel 'high'）。
    { tool: 'task', input: { description: '子任务' }, scope: 'task:子任务', risk: 'high' },
    // 规范名必须与历史别名派生一致（精确查表，漏登记会落到 defaultPermissionDeriver）。
    { tool: 'subagent', input: { description: '子任务' }, scope: 'task:子任务', risk: 'high' },
    {
      tool: 'PluginSendMessage',
      input: { plugin_id: 'telegram', chat_id: 'c-1' },
      scope: 'channel:telegram:c-1:send',
      risk: 'high',
    },
    { tool: 'PluginSendImage', input: {}, scope: 'channel:*:*:send', risk: 'high' },
    { tool: 'PluginSendFile', input: {}, scope: 'channel:*:*:send', risk: 'high' },
    {
      tool: 'PluginReplyMessage',
      input: { plugin_id: 'telegram', message_id: 'm-1' },
      scope: 'channel:telegram:reply:m-1',
      risk: 'high',
    },
    {
      tool: 'PluginGetGroupMessages',
      input: { plugin_id: 'telegram', chat_id: 'c-2' },
      scope: 'channel:telegram:c-2:read',
      risk: 'medium',
    },
    { tool: 'FeishuBitableGetRecords', input: {}, scope: 'channel:*:*:read', risk: 'medium' },
    {
      tool: 'desktop_automation',
      input: { action: 'OPEN', url: 'https://example.com' },
      scope: 'open:https://example.com',
      risk: 'high',
    },
    {
      tool: 'desktop_automation',
      input: { action: 'screenshot' },
      scope: 'screenshot',
      risk: 'high',
    },
    {
      tool: 'desktop_control',
      input: { action: 'Click', x: 10, y: 20 },
      scope: 'click:10,20',
      risk: 'high',
    },
    {
      tool: 'desktop_control',
      input: { action: 'key', key: 'Enter' },
      scope: 'key:Enter',
      risk: 'high',
    },
    { tool: 'bash_output', input: { terminal_id: 'term-1' }, scope: 'term-1', risk: 'low' },
    { tool: 'bash_output', input: {}, scope: 'terminal:*', risk: 'low' },
    { tool: 'bash_kill', input: { terminal_id: 'term-2' }, scope: 'term-2', risk: 'medium' },
  ];

  it.each(cases)('$tool → scope $scope', ({ tool, input, scope, risk }) => {
    const out = buildToolPermissionRequestContext(ctx(tool, input));
    expect(out).not.toBeNull();
    expect(out?.scope).toBe(scope);
    expect(out?.riskLevel).toBe(risk);
    expect(out?.always).toEqual(['*']);
    expect(out?.reason).toBeTruthy();
    expect(out?.previewAction).toBeTruthy();
  });
});

describe('tool permission derivers · skill / skill_mcp / mcp_call / flat MCP', () => {
  it('skill：带 name 时 scope=name 且 always=[name]', () => {
    const out = buildToolPermissionRequestContext(ctx('skill', { name: 'frontend' }));
    expect(out).toMatchObject({ scope: 'frontend', always: ['frontend'], riskLevel: 'medium' });
  });

  it('skill：缺 name 时返回 null（不派生上下文）', () => {
    expect(buildToolPermissionRequestContext(ctx('skill', {}))).toBeNull();
  });

  it('skill_mcp：mcp_name + tool_name → scope', () => {
    const out = buildToolPermissionRequestContext(
      ctx('skill_mcp', { mcp_name: 'playwright', tool_name: 'navigate' }),
    );
    expect(out).toMatchObject({ scope: 'playwright:navigate', riskLevel: 'high', always: ['*'] });
  });

  it('skill_mcp：缺字段时返回 null', () => {
    expect(
      buildToolPermissionRequestContext(ctx('skill_mcp', { mcp_name: 'playwright' })),
    ).toBeNull();
  });

  it('mcp_call：scope 带 server fingerprint，always 覆盖 tool 与 server', () => {
    const out = buildToolPermissionRequestContext(
      ctx('mcp_call', { serverId: 'github', toolName: 'create_issue', arguments: {} }),
    );
    expect(out).toMatchObject({
      scope: 'github:create_issue:fp-abc',
      riskLevel: 'high',
      always: ['github:create_issue:*', 'github:*'],
    });
  });

  it('mcp_call：参数非法时返回 null', () => {
    expect(buildToolPermissionRequestContext(ctx('mcp_call', { toolName: 'x' }))).toBeNull();
  });

  it('flat MCP：mcp__<server>__<tool> 与 legacy mcp_call 同 scope', () => {
    const out = buildToolPermissionRequestContext(ctx('mcp__github__create_issue', { title: 'x' }));
    expect(out).toMatchObject({
      scope: 'github:create_issue:fp-abc',
      riskLevel: 'high',
      always: ['github:create_issue:*', 'github:*'],
    });
  });

  it.each(['mcp__github__create_issue', 'mcp_call'])(
    '%s：配置解析失败产出安全警告并明确拒绝',
    (toolName) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.stubEnv('DEBUG_DERIVER', '');
      mocks.getConfiguredMcpServerForSession.mockImplementationOnce(() => {
        throw new Error('private-credential private-user-content');
      });
      try {
        expect(
          buildToolPermissionRequestContext(
            ctx(toolName, { serverId: 'github', toolName: 'create_issue', arguments: {} }),
          ),
        ).toMatchObject({ denialReason: expect.stringContaining('无法验证 MCP'), always: [] });
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          '[tool-permission-derivers] MCP permission derivation failed',
          {
            sessionId: 'session-1',
            serverId: 'github',
            entrypoint: toolName === 'mcp_call' ? 'legacy' : 'flat',
            errorType: 'error',
          },
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private-');
      } finally {
        warn.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );
});

describe('tool permission derivers · mcp_manage_servers', () => {
  it('list：只读列举免审批（返回 null）', () => {
    expect(
      buildToolPermissionRequestContext(ctx('mcp_manage_servers', { action: 'list' })),
    ).toBeNull();
  });

  it('add：scope=action:serverId，always 只覆盖同动作，sse 预览剥离 query', () => {
    const out = buildToolPermissionRequestContext(
      ctx('mcp_manage_servers', {
        action: 'add',
        server: {
          id: 'github',
          name: 'GitHub',
          transport: 'sse',
          url: 'https://mcp.example.com/sse?key=super-secret',
        },
      }),
    );
    expect(out).toMatchObject({ scope: 'add:github', riskLevel: 'high', always: ['add:*'] });
    expect(out?.previewAction).toContain('https://mcp.example.com/sse');
    expect(out?.previewAction).not.toContain('super-secret');
  });

  it('add：未提供 id 时 scope 使用 new', () => {
    const out = buildToolPermissionRequestContext(
      ctx('mcp_manage_servers', {
        action: 'add',
        server: { name: 'X', transport: 'sse', url: 'https://x.dev' },
      }),
    );
    expect(out).toMatchObject({ scope: 'add:new', always: ['add:*'] });
  });

  it('remove / disable：serverId 即 scope，always 按动作隔离', () => {
    expect(
      buildToolPermissionRequestContext(
        ctx('mcp_manage_servers', { action: 'remove', serverId: 'fs' }),
      ),
    ).toMatchObject({ scope: 'remove:fs', always: ['remove:*'] });
    expect(
      buildToolPermissionRequestContext(
        ctx('mcp_manage_servers', { action: 'disable', serverId: 'websearch' }),
      ),
    ).toMatchObject({ scope: 'disable:websearch', always: ['disable:*'] });
  });

  it('stdio：预览展示 command + args', () => {
    const out = buildToolPermissionRequestContext(
      ctx('mcp_manage_servers', {
        action: 'add',
        server: {
          id: 'fs',
          name: 'fs',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'server-fs'],
        },
      }),
    );
    expect(out?.previewAction).toContain('npx -y server-fs');
  });
});

describe('tool permission derivers · memory_manage', () => {
  it('list：只读检索免审批（返回 null）', () => {
    expect(buildToolPermissionRequestContext(ctx('memory_manage', { action: 'list' }))).toBeNull();
  });

  // 261101：工具已只读化 + 提议化——add/update/delete 只创建待确认提议，不再直接改
  // 数据；真正的写入门在确认路由。因此工具层对所有 action 一律免审批（返回 null）。
  it('add / update / delete 变更动作也免审批（返回 null）', () => {
    expect(
      buildToolPermissionRequestContext(
        ctx('memory_manage', {
          action: 'add',
          memory: { type: 'preference', key: 'editor', value: '偏好 Vim 键位' },
        }),
      ),
    ).toBeNull();
    expect(
      buildToolPermissionRequestContext(
        ctx('memory_manage', { action: 'update', memoryId: 'm-1', memory: { value: 'x' } }),
      ),
    ).toBeNull();
    expect(
      buildToolPermissionRequestContext(
        ctx('memory_manage', { action: 'delete', memoryId: 'm-2' }),
      ),
    ).toBeNull();
  });
});

describe('tool permission derivers · skill_manage', () => {
  it('list：只读列举免审批（返回 null）', () => {
    expect(buildToolPermissionRequestContext(ctx('skill_manage', { action: 'list' }))).toBeNull();
  });

  it('install：scope=install:skillId，always 按动作隔离，预览含来源', () => {
    const out = buildToolPermissionRequestContext(
      ctx('skill_manage', { action: 'install', skillId: 'demo', sourceId: 'src-a' }),
    );
    expect(out).toMatchObject({ scope: 'install:demo', riskLevel: 'high', always: ['install:*'] });
    expect(out?.previewAction).toContain('安装技能 demo');
    expect(out?.previewAction).toContain('src-a');
  });

  it('uninstall / enable / disable：scope 与预览动词正确', () => {
    expect(
      buildToolPermissionRequestContext(
        ctx('skill_manage', { action: 'uninstall', skillId: 'demo' }),
      ),
    ).toMatchObject({ scope: 'uninstall:demo', always: ['uninstall:*'] });
    expect(
      buildToolPermissionRequestContext(ctx('skill_manage', { action: 'enable', skillId: 'demo' }))
        ?.previewAction,
    ).toContain('启用技能');
    expect(
      buildToolPermissionRequestContext(ctx('skill_manage', { action: 'disable', skillId: 'demo' }))
        ?.previewAction,
    ).toContain('停用技能');
  });

  it('resync：默认 ask，scope 固定 resync:system，预览为系统目录扫描', () => {
    const out = buildToolPermissionRequestContext(ctx('skill_manage', { action: 'resync' }));
    expect(out).toMatchObject({
      scope: 'resync:system',
      riskLevel: 'medium',
      always: ['resync:*'],
    });
    expect(out?.previewAction).toContain('重新扫描本机系统技能目录');
  });
});

describe('tool permission derivers · plugin_manage', () => {
  it('list / search / source_list：只读免审批（返回 null）', () => {
    expect(buildToolPermissionRequestContext(ctx('plugin_manage', { action: 'list' }))).toBeNull();
    expect(
      buildToolPermissionRequestContext(ctx('plugin_manage', { action: 'search' })),
    ).toBeNull();
    expect(
      buildToolPermissionRequestContext(ctx('plugin_manage', { action: 'source_list' })),
    ).toBeNull();
  });

  it('install：scope=install:repo，always 按动作隔离，预览含来源与「无沙箱」提示', () => {
    const out = buildToolPermissionRequestContext(
      ctx('plugin_manage', {
        action: 'install',
        repo: 'acme/plugins',
        ref: 'v1',
        path: 'plugins/echo',
      }),
    );
    expect(out).toMatchObject({
      scope: 'install:acme/plugins',
      riskLevel: 'high',
      always: ['install:*'],
    });
    expect(out?.previewAction).toContain('安装插件');
    expect(out?.previewAction).toContain('acme/plugins@v1');
    expect(out?.previewAction).toContain('无沙箱');
  });

  it('install（市场条目）：scope 用 sourceId/name', () => {
    const out = buildToolPermissionRequestContext(
      ctx('plugin_manage', { action: 'install', sourceId: 'acme/plugins', name: 'echo' }),
    );
    expect(out?.scope).toBe('install:acme/plugins/echo');
    expect(out?.previewAction).toContain('echo');
    expect(out?.previewAction).toContain('acme/plugins');
  });

  it('uninstall / enable / disable / reload / source_*：scope 与预览动词正确', () => {
    const uninstall = buildToolPermissionRequestContext(
      ctx('plugin_manage', { action: 'uninstall', installId: 'demo' }),
    );
    expect(uninstall).toMatchObject({ scope: 'uninstall:demo', always: ['uninstall:*'] });
    expect(uninstall?.previewAction).toContain('目录与存储数据将删除');

    expect(
      buildToolPermissionRequestContext(
        ctx('plugin_manage', { action: 'disable', pluginId: 'demo.plugin' }),
      ),
    ).toMatchObject({ scope: 'disable:demo.plugin', always: ['disable:*'] });
    expect(
      buildToolPermissionRequestContext(
        ctx('plugin_manage', { action: 'enable', pluginId: 'demo.plugin' }),
      )?.previewAction,
    ).toContain('启用插件');
    expect(
      buildToolPermissionRequestContext(
        ctx('plugin_manage', { action: 'reload', installId: 'demo' }),
      )?.previewAction,
    ).toContain('重载插件');
    expect(
      buildToolPermissionRequestContext(
        ctx('plugin_manage', { action: 'source_add', repo: 'acme/plugins' }),
      )?.previewAction,
    ).toContain('添加插件市场来源');
    expect(
      buildToolPermissionRequestContext(
        ctx('plugin_manage', { action: 'source_remove', sourceId: 'acme/plugins' }),
      )?.previewAction,
    ).toContain('移除插件市场来源');
  });
});

describe('tool permission derivers · schedule_manage', () => {
  it('list / history：只读免审批（返回 null）', () => {
    expect(
      buildToolPermissionRequestContext(ctx('schedule_manage', { action: 'list' })),
    ).toBeNull();
    expect(
      buildToolPermissionRequestContext(
        ctx('schedule_manage', { action: 'history', jobId: 'j-1' }),
      ),
    ).toBeNull();
  });

  it('add：scope=add:new，always 按动作隔离，预览含调度表达式、时区与执行环境', () => {
    const out = buildToolPermissionRequestContext(
      ctx('schedule_manage', {
        action: 'add',
        job: {
          name: '巡检',
          schedule_kind: 'cron',
          schedule_expr: '0 9 * * *',
          schedule_tz: 'Asia/Shanghai',
          prompt: '检查服务状态',
          working_folder: '/workspace/project',
          agent_id: 'reviewer',
          model: 'gpt-4o',
          delivery_mode: 'session',
        },
      }),
    );
    expect(out).toMatchObject({ scope: 'add:new', riskLevel: 'high', always: ['add:*'] });
    expect(out?.previewAction).toContain('0 9 * * *');
    expect(out?.previewAction).toContain('Asia/Shanghai');
    expect(out?.previewAction).toContain('检查服务状态');
    // 执行环境必须可见（防被任务名掩护扩大工作区 / 换执行身份）。
    expect(out?.previewAction).toContain('/workspace/project');
    expect(out?.previewAction).toContain('reviewer');
    expect(out?.previewAction).toContain('gpt-4o');
  });

  it('remove / disable：scope 精确到 jobId', () => {
    expect(
      buildToolPermissionRequestContext(ctx('schedule_manage', { action: 'remove', jobId: 'j-9' })),
    ).toMatchObject({ scope: 'remove:j-9', always: ['remove:*'] });
    expect(
      buildToolPermissionRequestContext(ctx('schedule_manage', { action: 'disable', jobId: 'j-9' }))
        ?.previewAction,
    ).toContain('停用定时任务');
  });
});

describe('tool permission derivers · agent_manage', () => {
  it('list：只读列举免审批（返回 null）', () => {
    expect(buildToolPermissionRequestContext(ctx('agent_manage', { action: 'list' }))).toBeNull();
  });

  it('create：scope=create:new，预览含 label', () => {
    const out = buildToolPermissionRequestContext(
      ctx('agent_manage', {
        action: 'create',
        agent: { label: '代码审查员', systemPrompt: 'x' },
      }),
    );
    expect(out).toMatchObject({ scope: 'create:new', riskLevel: 'high', always: ['create:*'] });
    expect(out?.previewAction).toContain('代码审查员');
  });

  it('delete / reset：scope 精确到 agentId', () => {
    expect(
      buildToolPermissionRequestContext(ctx('agent_manage', { action: 'delete', agentId: 'a-1' })),
    ).toMatchObject({ scope: 'delete:a-1', always: ['delete:*'] });
    expect(
      buildToolPermissionRequestContext(ctx('agent_manage', { action: 'reset', agentId: 'a-1' }))
        ?.previewAction,
    ).toContain('恢复默认');
  });
});

describe('tool permission derivers · team_workspace_manage', () => {
  it('list：只读列举免审批（返回 null）', () => {
    expect(
      buildToolPermissionRequestContext(ctx('team_workspace_manage', { action: 'list' })),
    ).toBeNull();
  });

  it('create：scope=create:new，预览含名称 / 可见性 / 成员数 / 工作根', () => {
    const out = buildToolPermissionRequestContext(
      ctx('team_workspace_manage', {
        action: 'create',
        workspace: {
          name: '研发团队',
          visibility: 'closed',
          defaultWorkingRoot: '/workspace/team',
          defaultTeamRoster: [{ id: 'a' }, { id: 'b' }],
        },
      }),
    );
    expect(out).toMatchObject({ scope: 'create:new', riskLevel: 'high', always: ['create:*'] });
    expect(out?.previewAction).toContain('研发团队');
    expect(out?.previewAction).toContain('closed');
    expect(out?.previewAction).toContain('成员 2 个');
    expect(out?.previewAction).toContain('/workspace/team');
  });

  it('delete：scope 精确到 workspaceId', () => {
    expect(
      buildToolPermissionRequestContext(
        ctx('team_workspace_manage', { action: 'delete', workspaceId: 'w-9' }),
      ),
    ).toMatchObject({ scope: 'delete:w-9', always: ['delete:*'] });
  });
});

describe('tool permission derivers · 文件 / bash / patch 类', () => {
  it('write：workspace 内路径 → 相对 scope', () => {
    const out = buildToolPermissionRequestContext(
      ctx('write', { filePath: '/workspace/src/a.ts' }),
    );
    expect(out).toMatchObject({ scope: 'src/a.ts', riskLevel: 'medium', always: ['*'] });
  });

  it('edit / multi_edit：共用文件类派生，仅 reason/preview 不同', () => {
    const edit = buildToolPermissionRequestContext(
      ctx('edit', { filePath: '/workspace/src/a.ts' }),
    );
    const multi = buildToolPermissionRequestContext(
      ctx('multi_edit', { filePath: '/workspace/src/a.ts' }),
    );
    expect(edit?.scope).toBe('src/a.ts');
    expect(multi?.scope).toBe('src/a.ts');
    expect(edit?.reason).not.toBe(multi?.reason);
  });

  it('write：SSH 远端且本地校验失败 → 用远端路径原文', () => {
    mocks.state.validateWorkspaceOk = false;
    const out = buildToolPermissionRequestContext(ctx('write', { filePath: '/remote/a.ts' }, true));
    expect(out).toMatchObject({ scope: '/remote/a.ts', always: ['*'] });
    expect(out?.previewAction).toContain('SSH 远端');
  });

  it('write：校验失败且非 SSH → null', () => {
    mocks.state.validateWorkspaceOk = false;
    expect(
      buildToolPermissionRequestContext(ctx('write', { filePath: '/remote/a.ts' })),
    ).toBeNull();
  });

  it('bash：scope 为完整命令，always 为 arity 通配模式', () => {
    const out = buildToolPermissionRequestContext(ctx('bash', { command: 'git checkout main' }));
    expect(out?.scope).toBe('git checkout main');
    expect(out?.riskLevel).toBe('high');
    expect(out?.always).toContain('git checkout *');
    expect(out?.always).not.toContain('git checkout main');
  });

  it('interactive_bash：scope 为 tmux 命令', () => {
    const out = buildToolPermissionRequestContext(
      ctx('interactive_bash', { tmux_command: 'tmux new-session -d' }),
    );
    expect(out?.scope).toBe('tmux new-session -d');
    expect(out?.always.length).toBeGreaterThan(0);
  });

  it('run_bash_in_background：scope 为命令本身，不再是截断 JSON（缺陷2 回归）', () => {
    const out = buildToolPermissionRequestContext(
      ctx('run_bash_in_background', { command: 'pnpm test' }),
    );
    expect(out?.scope).toBe('pnpm test');
    expect(out?.scope.startsWith('run_bash_in_background:')).toBe(false);
    expect(out?.always).toContain('pnpm *');
    expect(out?.riskLevel).toBe('high');
  });

  it('run_bash_in_background：缺少 command 时返回 null', () => {
    expect(buildToolPermissionRequestContext(ctx('run_bash_in_background', {}))).toBeNull();
  });

  it('patch：scope 基于补丁内容摘要', () => {
    const out = buildToolPermissionRequestContext(ctx('patch', { patchText: 'abc' }));
    expect(out).toMatchObject({ scope: 'patch:3', riskLevel: 'high', always: ['*'] });
  });

  it('patch：空补丁返回 null', () => {
    expect(buildToolPermissionRequestContext(ctx('patch', { patchText: '   ' }))).toBeNull();
  });

  it('ast_grep_replace：scope 为 ast:lang:pattern', () => {
    const out = buildToolPermissionRequestContext(
      ctx('ast_grep_replace', { pattern: 'console.log', lang: 'ts' }),
    );
    expect(out).toMatchObject({ scope: 'ast:ts:console.log', riskLevel: 'high' });
  });

  it('lsp_rename：scope 为 相对路径:newName', () => {
    const out = buildToolPermissionRequestContext(
      ctx('lsp_rename', { path: '/workspace/src/a.ts', newName: 'bar' }),
    );
    expect(out).toMatchObject({ scope: 'src/a.ts:bar', riskLevel: 'high' });
  });

  it('workspace_create_directory：scope 为相对目录', () => {
    const out = buildToolPermissionRequestContext(
      ctx('workspace_create_directory', { path: '/workspace/src/newdir' }),
    );
    expect(out).toMatchObject({ scope: 'src/newdir', riskLevel: 'medium' });
  });

  it('workspace_review_revert：scope 为回滚目标的相对路径', () => {
    const out = buildToolPermissionRequestContext(
      ctx('workspace_review_revert', { path: '/workspace/proj', filePath: 'src/a.ts' }),
    );
    expect(out).toMatchObject({ scope: 'proj/src/a.ts', riskLevel: 'high' });
  });
});

describe('tool permission derivers · 兜底与注册表', () => {
  it('未登记工具走 default：scope 为 toolName + 截断 JSON，永远 ask（medium）', () => {
    const out = buildToolPermissionRequestContext(ctx('some_future_tool', { a: 1 }));
    expect(out).toMatchObject({
      scope: 'some_future_tool:{"a":1}',
      riskLevel: 'medium',
      always: ['*'],
    });
    expect(out?.reason).toContain('some_future_tool');
  });

  it('注册表包含缺陷2 修复的三个后台 bash 工具', () => {
    const names = listToolPermissionDeriverNames();
    expect(names).toContain('run_bash_in_background');
    expect(names).toContain('bash_output');
    expect(names).toContain('bash_kill');
  });

  it('注册表包含文件 / bash / 渠道 / MCP / 桌面核心工具', () => {
    const names = listToolPermissionDeriverNames();
    for (const name of [
      'write',
      'edit',
      'multi_edit',
      'bash',
      'mcp_call',
      'mcp_manage_servers',
      'memory_manage',
      'skill_manage',
      'schedule_manage',
      'agent_manage',
      'team_workspace_manage',
      'PluginSendMessage',
    ]) {
      expect(names).toContain(name);
    }
  });
});

describe('tool permission derivers · run_code（PTC）', () => {
  it('把代码原文放进 codePreview：审批人必须能读到要批准的脚本', () => {
    const code =
      'const files = await tools.glob({ pattern: "*.ts" });\n' +
      'await tools.write({ path: "a.ts", content: files });';
    const context = buildToolPermissionRequestContext(ctx('run_code', { code }));
    expect(context).not.toBeNull();
    // scope 仍是**权限匹配键**（整段代码指纹），不因展示需求被改写。
    expect(context?.scope.startsWith('run_code:')).toBe(true);
    // 代码原文原样下发（短脚本不截断）。
    expect(context?.codePreview).toBe(code);
    // 出现非只读子工具 → 高风险，概览句点明「有副作用」。
    expect(context?.riskLevel).toBe('high');
    expect(context?.previewAction).toContain('有副作用');
  });

  it('超长脚本截断并显式标注总长（不静默切掉）', () => {
    const code = `// ${'x'.repeat(5000)}`;
    const context = buildToolPermissionRequestContext(ctx('run_code', { code }));
    expect(context?.codePreview).toBeDefined();
    expect(context?.codePreview?.length).toBeLessThan(code.length);
    expect(context?.codePreview).toContain('代码已截断');
    expect(context?.codePreview).toContain(String(code.length));
  });

  it('没有代码时不下发 codePreview（弹窗不渲染空代码块）', () => {
    const context = buildToolPermissionRequestContext(ctx('run_code', { code: '' }));
    expect(context?.codePreview).toBeUndefined();
  });

  it('代码含破坏性命令时在 reason 里点名（且不改授权语义）', () => {
    const code = "await tools.bash({ command: 'rm -rf dist && git clean -fdx' });\nreturn 1;";
    const context = buildToolPermissionRequestContext(ctx('run_code', { code }));
    expect(context).not.toBeNull();
    // `bash` 在委派清单里，`rm -rf` **不会**再单独弹窗 —— 这一句是审批人在唯一
    // 那一屏里能看到的风险提示，必须点名而不是只写「有副作用」。
    expect(context?.reason).toContain('含破坏性操作');
    expect(context?.reason).toContain('删除文件（rm -r / -f）');
    // 只加文案：风险等级与 scope 不因此变化（不接进授权判定）。
    expect(context?.riskLevel).toBe('high');
    expect(context?.scope.startsWith('run_code:')).toBe(true);
    // run_code 下发专属放宽档：本次脚本扫描到的工具集中间档 + 最宽档 `run_code:*`。
    expect(context?.always).toEqual(['run_code:tools-bash', 'run_code:*']);
  });

  it('scope 用整段代码指纹：前缀相同的不同脚本不会共享授权', () => {
    const sharedPrefix = `const marker = "${'x'.repeat(140)}";\n`;
    const first = buildToolPermissionRequestContext(
      ctx('run_code', { code: `${sharedPrefix}return 'A';` }),
    );
    const second = buildToolPermissionRequestContext(
      ctx('run_code', { code: `${sharedPrefix}return 'B';` }),
    );
    expect(first?.scope.startsWith('run_code:')).toBe(true);
    expect(second?.scope.startsWith('run_code:')).toBe(true);
    // 旧的 `code.slice(0, 120)` 会让这两段脚本落到同一个 scope（批准 A 等于批准 B）。
    expect(first?.scope).not.toBe(second?.scope);
    // scope 是匹配键，不把源码原文塞进权限表 / 事件里。
    expect(first?.scope).not.toContain('const marker');
  });

  it('纯只读脚本不会被误报成破坏性操作', () => {
    const code = "const files = await tools.glob({ pattern: '**/*.ts' });\nreturn files.length;";
    const context = buildToolPermissionRequestContext(ctx('run_code', { code }));
    expect(context?.reason).not.toContain('含破坏性操作');
    // 无破坏性操作也拿不到「永久允许」：只下发工具集中间档 + `run_code:*`。
    expect(context?.always).toEqual(['run_code:tools-glob', 'run_code:*']);
  });
});
