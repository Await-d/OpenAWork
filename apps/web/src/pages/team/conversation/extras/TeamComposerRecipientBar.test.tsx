// @vitest-environment jsdom
/**
 * TeamComposerRecipientBar：从 `TeamConversationLayout.tsx` 抽出的「发送目标」栏。
 *
 * 两层都测：
 * 1. `resolveTeamComposerRecipientView` 的回落链 —— 抽离前由 Layout 的
 *    `it.each` 表格守卫，抽离后必须在新位置继续守（否则回落链漂移了没人发现）。
 * 2. 组件本身的渲染 / 点击 / 缺省不渲染 —— 证明它是纯 props 驱动的可独立渲染单元。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  TeamComposerRecipientBar,
  resolveTeamComposerRecipientView,
} from './TeamComposerRecipientBar.js';

afterEach(() => cleanup());

const SESSION_ID = 'team-session-1';

describe('resolveTeamComposerRecipientView', () => {
  it('无接收身份时返回 null（对应原 `recipient ? … : undefined`）', () => {
    expect(resolveTeamComposerRecipientView(undefined, SESSION_ID)).toBeNull();
  });

  // 回落链与抽离前逐字一致：reception 固定「接待」；否则
  // displayName → sessionMetadata.teamRoleInstance.displayName → 角色层 label。
  it.each([
    ['reception', '接待别名', { teamRoleInstance: { displayName: '其他名字' } }, '接待'],
    ['executor', '  ', { teamRoleInstance: { displayName: '元数据成员' } }, '元数据成员'],
    ['executor', null, null, '执行层'],
    ['pm1', null, null, 'PM1 规划层'],
    ['pm2', null, null, 'PM2 管控层'],
    ['reviewer', null, null, '评审层'],
    ['tester', null, null, '测试层'],
    ['unknown', null, null, '未指定'],
    [null, null, null, '未指定'],
  ])('接收身份 %s / %s / %s 回落为「%s」', (roleLayer, displayName, sessionMetadata, expected) => {
    const view = resolveTeamComposerRecipientView(
      { roleLayer, displayName, sessionMetadata },
      SESSION_ID,
    );
    expect(view?.label).toBe(expected);
  });

  it('displayName 优先于 sessionMetadata 里的展示名', () => {
    const view = resolveTeamComposerRecipientView(
      {
        roleLayer: 'executor',
        displayName: '前端执行成员',
        sessionMetadata: { teamRoleInstance: { displayName: '元数据成员' } },
      },
      SESSION_ID,
    );
    expect(view?.label).toBe('前端执行成员');
  });

  it('receptionSessionId 会去掉首尾空白', () => {
    const view = resolveTeamComposerRecipientView(
      {
        roleLayer: 'executor',
        displayName: '执行',
        sessionMetadata: null,
        receptionSessionId: '  r-1 ',
      },
      SESSION_ID,
    );
    expect(view?.receptionSessionId).toBe('r-1');
  });

  it('纯空白 receptionSessionId 归一为 null', () => {
    const view = resolveTeamComposerRecipientView(
      {
        roleLayer: 'executor',
        displayName: '执行',
        sessionMetadata: null,
        receptionSessionId: '   ',
      },
      SESSION_ID,
    );
    expect(view?.receptionSessionId).toBeNull();
  });

  it('可安全切换接待目标时允许返回', () => {
    const view = resolveTeamComposerRecipientView(
      {
        roleLayer: 'executor',
        displayName: '执行',
        sessionMetadata: null,
        receptionSessionId: 'my-reception',
        onOpenSession: vi.fn(),
      },
      SESSION_ID,
    );
    expect(view?.canReturnToReception).toBe(true);
  });

  it.each([
    [
      '当前已是接待层',
      { roleLayer: 'reception', receptionSessionId: 'my-reception', onOpenSession: vi.fn() },
    ],
    [
      '接待目标就是当前会话（自我回环）',
      { roleLayer: 'executor', receptionSessionId: SESSION_ID, onOpenSession: vi.fn() },
    ],
    ['缺少 onOpenSession 回调', { roleLayer: 'executor', receptionSessionId: 'my-reception' }],
    [
      'receptionSessionId 为空白',
      { roleLayer: 'executor', receptionSessionId: '  ', onOpenSession: vi.fn() },
    ],
    [
      'roleLayer 为 null',
      { roleLayer: null, receptionSessionId: 'my-reception', onOpenSession: vi.fn() },
    ],
  ])('不可安全切换接待目标时隐藏返回入口（%s）', (_case, recipient) => {
    const view = resolveTeamComposerRecipientView(
      { ...recipient, sessionMetadata: null },
      SESSION_ID,
    );
    expect(view?.canReturnToReception).toBe(false);
  });
});

describe('TeamComposerRecipientBar', () => {
  it('无接收身份时不渲染任何节点', () => {
    const { container } = render(
      <TeamComposerRecipientBar recipient={undefined} sessionId={SESSION_ID} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('渲染「发送给：<展示名>」且 title 与文案一致', () => {
    render(
      <TeamComposerRecipientBar
        recipient={{ roleLayer: 'executor', displayName: '前端执行成员', sessionMetadata: null }}
        sessionId={SESSION_ID}
      />,
    );
    const label = screen.getByText('发送给：前端执行成员');
    expect(label.getAttribute('title')).toBe('发送给：前端执行成员');
  });

  it('点击「回到接待」回调 receptionSessionId 且不触发其它动作', () => {
    const onOpenSession = vi.fn();
    render(
      <TeamComposerRecipientBar
        recipient={{
          roleLayer: 'executor',
          displayName: '前端执行成员',
          sessionMetadata: null,
          receptionSessionId: ' my-reception ',
          onOpenSession,
        }}
        sessionId={SESSION_ID}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '回到接待' }));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith('my-reception');
  });

  it('无可切换目标时不渲染「回到接待」按钮', () => {
    render(
      <TeamComposerRecipientBar
        recipient={{ roleLayer: 'executor', displayName: '前端执行成员', sessionMetadata: null }}
        sessionId={SESSION_ID}
      />,
    );
    expect(screen.queryByRole('button', { name: '回到接待' })).toBeNull();
  });

  it('「回到接待」按钮走 team-v2-control 类而非内联 background（保住 hover/focus 态）', () => {
    render(
      <TeamComposerRecipientBar
        recipient={{
          roleLayer: 'executor',
          displayName: '前端执行成员',
          sessionMetadata: null,
          receptionSessionId: 'my-reception',
          onOpenSession: vi.fn(),
        }}
        sessionId={SESSION_ID}
      />,
    );

    const button = screen.getByRole('button', { name: '回到接待' });
    expect(button.className).toBe('team-v2-control team-v2-control--surface');
    expect(button.style.background).toBe('');
    expect(button.getAttribute('type')).toBe('button');
  });

  it('标签单行省略：overflow hidden + text-overflow ellipsis + nowrap', () => {
    render(
      <TeamComposerRecipientBar
        recipient={{ roleLayer: 'executor', displayName: '前端执行成员', sessionMetadata: null }}
        sessionId={SESSION_ID}
      />,
    );

    const label = screen.getByText('发送给：前端执行成员');
    // jsdom 不做布局，只能断言样式声明本身在位（真实三视口判定归 harness）。
    expect(label.style.overflow).toBe('hidden');
    expect(label.style.textOverflow).toBe('ellipsis');
    expect(label.style.whiteSpace).toBe('nowrap');
    expect(label.style.minWidth).toBe('0px');
  });
});
