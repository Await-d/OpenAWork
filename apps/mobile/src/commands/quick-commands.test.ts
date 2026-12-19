import { describe, expect, it } from 'vitest';
import type { CommandAction, CommandExecutionResult } from '@openAwork/shared';
import { formatCommandExecutionResult, resolveClientCommandRoute } from './quick-commands';

describe('formatCommandExecutionResult', () => {
  it('优先展示 status 卡片标题与消息', () => {
    const result: CommandExecutionResult = {
      events: [],
      card: { type: 'status', title: '已压缩', message: '上下文已压缩', tone: 'success' },
    };
    expect(formatCommandExecutionResult(result)).toBe('已压缩\n上下文已压缩');
  });

  it('压缩卡片展示标题与摘要', () => {
    const result: CommandExecutionResult = {
      events: [],
      card: { type: 'compaction', title: '压缩完成', summary: '摘要内容', trigger: 'manual' },
    };
    expect(formatCommandExecutionResult(result)).toBe('压缩完成\n摘要内容');
  });

  it('无卡片时按事件数兜底', () => {
    expect(formatCommandExecutionResult({ events: [] })).toBe('命令已执行');
    expect(
      formatCommandExecutionResult({ events: [{ type: 'text_delta', delta: 'hi' } as never] }),
    ).toBe('命令已执行（1 个事件）');
  });
});

describe('resolveClientCommandRoute', () => {
  it('映射导航与创建会话动作', () => {
    expect(resolveClientCommandRoute({ kind: 'navigate', to: '/chat' })).toBe('/sessions/new');
    expect(resolveClientCommandRoute({ kind: 'navigate', to: '/sessions' })).toBe('/sessions');
    expect(resolveClientCommandRoute({ kind: 'navigate', to: '/settings' })).toBe('/settings');
    expect(resolveClientCommandRoute({ kind: 'create_session' })).toBe('/sessions/new');
    expect(resolveClientCommandRoute({ kind: 'open_companion_panel' })).toBe('/settings/companion');
  });

  it('需要会话上下文的客户端动作返回 null', () => {
    const action: CommandAction = { kind: 'toggle_theme' };
    expect(resolveClientCommandRoute(action)).toBeNull();
  });
});
