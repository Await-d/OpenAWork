/**
 * 动态求值命令（`$()` / 反引号）的审批策略与执行守卫。
 *
 * 锁住三条不变量：
 *   1. 判据唯一——权限层与执行层都走 `containsCommandSubstitution`；
 *   2. 分档——能弹审批的会话 `defer-to-approval`，没有人工通道的（yolo / team
 *      后台 / 渠道 / 定时任务 / 无会话上下文）继续 `reject`；
 *   3. 放行不等于放开——`defer-to-approval` 只让出命令替换这一条规则，
 *      `sudo` / 环境劫持 / 多行仍然在执行前拒绝。
 */

import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface SessionRoleContextFixture {
  role_layer: string | null;
  team_parent_session_id: string | null;
  handoff_state: string | null;
}

const fixtures = vi.hoisted(() => ({
  metadataById: new Map<string, Record<string, unknown>>(),
  roleContextById: new Map<string, SessionRoleContextFixture>(),
}));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ROOT: tmpdir(),
  WORKSPACE_ROOTS: [tmpdir()],
  WORKSPACE_ACCESS_MODE: 'unrestricted' as const,
  WORKSPACE_ACCESS_RESTRICTED: false,
  WORKSPACE_BROWSER_ROOT: '/',
  sqliteAll: vi.fn(() => []),
  sqliteGet: vi.fn((query: string, params?: unknown[]) => {
    const sessionId = params?.[0];
    if (typeof sessionId !== 'string') return undefined;
    if (query.includes('role_layer') && query.includes('team_parent_session_id')) {
      const roleContext = fixtures.roleContextById.get(sessionId);
      return roleContext ? { ...roleContext, metadata_json: '{}', user_id: 'user-1' } : undefined;
    }
    // 会话存在性：`getSessionOwnerUserId` 与 `getSessionMetadata` 都是 `FROM sessions`，
    // 只能靠列的差异区分（前者比后者先被调用）。
    if (query.includes('user_id') && query.includes('FROM sessions')) {
      return fixtures.metadataById.has(sessionId) ? { user_id: 'user-1' } : undefined;
    }
    if (query.includes('SELECT metadata_json FROM sessions')) {
      const metadata = fixtures.metadataById.get(sessionId);
      return metadata ? { metadata_json: JSON.stringify(metadata) } : undefined;
    }
    return undefined;
  }),
  sqliteRun: vi.fn(),
  sqliteTransaction: vi.fn((fn: () => unknown) => fn()),
}));

const { assertSafeShellCommand } = await import('../../tools/bash-tools.js');
const { containsCommandSubstitution } = await import('../../tools/bash-arity.js');
const { requestNeedsFreshHumanApproval, resolveBashDynamicEvaluationPolicy } =
  await import('../../tools/bash-dynamic-evaluation-policy.js');

beforeEach(() => {
  fixtures.metadataById.clear();
  fixtures.roleContextById.clear();
});

describe('containsCommandSubstitution', () => {
  it.each([
    'echo $(whoami)',
    'echo `whoami`',
    'git diff $(git merge-base main HEAD)',
    'docker run --rm $(cat image.txt)',
  ])('识别命令替换：%s', (command) => {
    expect(containsCommandSubstitution(command)).toBe(true);
  });

  it.each([
    'echo hi',
    'printf "%s" ok',
    'bun run build',
    // `$(` 才是命令替换；`${...}` 展开变量、纯括号不算。
    'node -e "console.log(1 + 1)"',
  ])('不把普通命令当成命令替换：%s', (command) => {
    expect(containsCommandSubstitution(command)).toBe(false);
  });

  it('判据与引号无关：单引号里的反引号也算（权限层有意偏保守）', () => {
    // 执行层会用 `maskShellSingleQuotedText` 把单引号内容屏蔽掉再判，因此下面这条
    // 命令能真正执行；但权限层用的是粗判据——多要求一次审批不会放宽权限，
    // 反之（权限层放过、执行层拒绝）才会让用户拿到一个没有任何弹窗的错误。
    expect(containsCommandSubstitution("bun -e 'console.log(`tick`)'")).toBe(true);
  });
});

describe('requestNeedsFreshHumanApproval', () => {
  it('bash 的 $() 必须逐次审批', () => {
    expect(requestNeedsFreshHumanApproval('bash', { command: 'echo $(whoami)' })).toBe(true);
  });

  it('run_bash_in_background 的反引号必须逐次审批', () => {
    expect(requestNeedsFreshHumanApproval('run_bash_in_background', { command: 'echo `id`' })).toBe(
      true,
    );
  });

  it('普通 bash 命令不需要额外审批', () => {
    expect(requestNeedsFreshHumanApproval('bash', { command: 'git status' })).toBe(false);
  });

  it('interactive_bash 不在名单内：tmux 命令不经过 shell，$() 不会展开', () => {
    expect(
      requestNeedsFreshHumanApproval('interactive_bash', { tmux_command: 'list-sessions' }),
    ).toBe(false);
    expect(requestNeedsFreshHumanApproval('interactive_bash', { command: 'echo $(whoami)' })).toBe(
      false,
    );
  });

  it.each([undefined, null, 'echo $(whoami)', 42, { command: 123 }])(
    '入参畸形时不误判：%s',
    (rawInput) => {
      expect(requestNeedsFreshHumanApproval('bash', rawInput)).toBe(false);
    },
  );

  it('非 bash 类别工具不参与该判定', () => {
    expect(requestNeedsFreshHumanApproval('read', { command: 'echo $(whoami)' })).toBe(false);
  });
});

describe('resolveBashDynamicEvaluationPolicy', () => {
  it('无会话上下文一律拒绝（内部执行没有审批通道）', () => {
    expect(resolveBashDynamicEvaluationPolicy(undefined)).toBe('reject');
  });

  it('会话不存在时拒绝：那是一个并不存在的审批通道', () => {
    // `getSessionMetadata` 对不存在的会话也返回 `{}`，而空 metadata 会被解成
    // `ask` 档——如果仅凭档位判定，内部脚本 / 测试直调就会被当成「可以弹审批」。
    expect(resolveBashDynamicEvaluationPolicy('missing-session')).toBe('reject');
  });

  it('ask 档交给审批流程', () => {
    fixtures.metadataById.set('session-ask', { permissionMode: 'ask' });
    expect(resolveBashDynamicEvaluationPolicy('session-ask')).toBe('defer-to-approval');
  });

  it('未显式写档位时按 ask 档处理', () => {
    fixtures.metadataById.set('session-default', {});
    expect(resolveBashDynamicEvaluationPolicy('session-default')).toBe('defer-to-approval');
  });

  it('auto-edit 档交给审批流程（bash 不在自动放行类别内）', () => {
    fixtures.metadataById.set('session-auto-edit', { permissionMode: 'auto-edit' });
    expect(resolveBashDynamicEvaluationPolicy('session-auto-edit')).toBe('defer-to-approval');
  });

  it('yolo 档仍然拒绝（== 没有任何人看这条命令）', () => {
    fixtures.metadataById.set('session-yolo', { permissionMode: 'yolo' });
    expect(resolveBashDynamicEvaluationPolicy('session-yolo')).toBe('reject');
  });

  it('历史布尔 yoloMode 同样拒绝', () => {
    fixtures.metadataById.set('session-yolo-legacy', { yoloMode: true });
    expect(resolveBashDynamicEvaluationPolicy('session-yolo-legacy')).toBe('reject');
  });

  it('渠道会话拒绝（没有人工审批入口）', () => {
    fixtures.metadataById.set('session-channel', { source: 'channel', permissionMode: 'ask' });
    expect(resolveBashDynamicEvaluationPolicy('session-channel')).toBe('reject');
  });

  it('定时任务会话拒绝（无人值守）', () => {
    fixtures.metadataById.set('session-cron', { source: 'cron', permissionMode: 'ask' });
    expect(resolveBashDynamicEvaluationPolicy('session-cron')).toBe('reject');
  });

  it('team 后台成员拒绝（无法交互审批）', () => {
    fixtures.metadataById.set('session-team-bg', { permissionMode: 'ask' });
    fixtures.roleContextById.set('session-team-bg', {
      role_layer: 'executor',
      team_parent_session_id: 'team-parent',
      handoff_state: 'running',
    });
    expect(resolveBashDynamicEvaluationPolicy('session-team-bg')).toBe('reject');
  });

  it('只有 role 没有后台上下文时仍交给审批流程', () => {
    fixtures.metadataById.set('session-team-fg', { permissionMode: 'ask' });
    fixtures.roleContextById.set('session-team-fg', {
      role_layer: 'executor',
      team_parent_session_id: 'team-parent',
      handoff_state: null,
    });
    expect(resolveBashDynamicEvaluationPolicy('session-team-fg')).toBe('defer-to-approval');
  });
});

describe('assertSafeShellCommand 的命令替换策略', () => {
  it('默认档仍拒绝 $()（无审批通道的调用点）', () => {
    expect(() => assertSafeShellCommand('echo $(whoami)', { isPowerShell: false })).toThrow(
      /[Cc]ommand substitution/,
    );
  });

  it('默认档仍拒绝反引号', () => {
    expect(() => assertSafeShellCommand('echo `whoami`', { isPowerShell: false })).toThrow(
      /Backtick/,
    );
  });

  it.each(['echo $(whoami)', 'echo `whoami`', 'git diff $(git merge-base main HEAD)'])(
    'defer-to-approval 放行命令替换：%s',
    (command) => {
      expect(() =>
        assertSafeShellCommand(command, {
          isPowerShell: false,
          dynamicEvaluation: 'defer-to-approval',
        }),
      ).not.toThrow();
    },
  );

  it.each([
    ['sudo ls', /sudo is not allowed/],
    ['echo hi && sudo rm -rf /', /sudo is not allowed/],
    ['PATH=/tmp echo hi', /Environment variable overrides/],
    ['echo a\necho b', /Multi-line commands/],
  ])('defer-to-approval 不影响其它守卫：%s', (command, pattern) => {
    expect(() =>
      assertSafeShellCommand(command, {
        isPowerShell: false,
        dynamicEvaluation: 'defer-to-approval',
      }),
    ).toThrow(pattern);
  });

  it('defer-to-approval 下单引号内的字面量仍不被当成执行', () => {
    expect(() =>
      assertSafeShellCommand("printf '%s' 'sudo rm -rf /' 'echo $(whoami)'", {
        isPowerShell: false,
        dynamicEvaluation: 'defer-to-approval',
      }),
    ).not.toThrow();
  });

  it('PowerShell 的反引号是转义符，两档都放行', () => {
    const command = 'Write-Output ("{0}`t{1}MB" -f $_.Name, $sz)';
    expect(() => assertSafeShellCommand(command, { isPowerShell: true })).not.toThrow();
    expect(() =>
      assertSafeShellCommand(command, {
        isPowerShell: true,
        dynamicEvaluation: 'defer-to-approval',
      }),
    ).not.toThrow();
  });
});
