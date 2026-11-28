import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkspacePickerSources } from './use-workspace-picker-sources.js';

const gatewayUrl = 'http://localhost:3000';

vi.mock('@openAwork/web-client', () => ({
  createWorkspaceClient: vi.fn(() => ({})),
  createSshClient: vi.fn(() => ({
    list: vi.fn(async () => []),
    listFiles: vi.fn(async () => []),
    mkdir: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    create: vi.fn(),
    update: vi.fn(),
  })),
}));

describe('useWorkspacePickerSources', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('默认打开本地来源，切到 SSH 后本地弹窗关闭、SSH 弹窗打开', () => {
    const { result } = renderHook(() =>
      useWorkspacePickerSources({
        gatewayUrl,
        token: 'token-1',
        onSelectLocal: vi.fn(),
        onSelectSsh: vi.fn(),
      }),
    );

    act(() => result.current.openLocal());
    expect(result.current.localPickerProps.isOpen).toBe(true);
    expect(result.current.sshPickerProps.isOpen).toBe(false);

    act(() => result.current.localPickerProps.onSwitchToSshSource?.());

    expect(result.current.sshPickerProps.isOpen).toBe(true);
    expect(result.current.localPickerProps.isOpen).toBe(false);
  });

  it('切到 SSH 来源时懒加载连接列表，关闭时来源复位', () => {
    const { result } = renderHook(() =>
      useWorkspacePickerSources({
        gatewayUrl,
        token: 'token-1',
        onSelectLocal: vi.fn(),
        onSelectSsh: vi.fn(),
      }),
    );

    act(() => result.current.openLocal('create'));
    expect(result.current.localPickerProps.initialCreateMode).toBe(true);

    act(() => result.current.switchToSsh());
    expect(result.current.sshPickerProps.isOpen).toBe(true);
    expect(result.current.localPickerProps.isOpen).toBe(false);

    act(() => result.current.close());

    expect(result.current.isOpen).toBe(false);
    expect(result.current.source).toBe('local');
    expect(result.current.localPickerProps.initialCreateMode).toBe(false);
  });

  it('无token 时不请求 SSH 连接列表', () => {
    const { result } = renderHook(() =>
      useWorkspacePickerSources({
        gatewayUrl,
        token: null,
        onSelectLocal: vi.fn(),
        onSelectSsh: vi.fn(),
      }),
    );

    act(() => result.current.openSsh());

    expect(result.current.sshPickerProps.isOpen).toBe(true);
    expect(result.current.sshPickerProps.connections).toEqual([]);
  });

  it('把选中结果交给调用方的落地收口', async () => {
    const onSelectLocal = vi.fn();
    const onSelectSsh = vi.fn();
    const { result } = renderHook(() =>
      useWorkspacePickerSources({
        gatewayUrl,
        token: 'token-1',
        onSelectLocal,
        onSelectSsh,
      }),
    );

    act(() => result.current.openLocal());
    await act(async () => {
      await result.current.localPickerProps.onSelect('/home/await/project/OpenAWork');
    });
    expect(onSelectLocal).toHaveBeenCalledWith('/home/await/project/OpenAWork');

    act(() => result.current.openSsh());
    await act(async () => {
      await result.current.sshPickerProps.onSelect({ connectionId: 'ssh-1', path: '/srv/app' });
    });
    expect(onSelectSsh).toHaveBeenCalledWith({ connectionId: 'ssh-1', path: '/srv/app' });
  });

  it('新建工作空间入口走独立的创建收口，不得复用「选择工作区」的会话绑定落地点', async () => {
    const onSelectLocal = vi.fn();
    const onSelectSsh = vi.fn();
    const onCreateLocal = vi.fn();
    const onCreateSsh = vi.fn();
    const { result } = renderHook(() =>
      useWorkspacePickerSources({
        gatewayUrl,
        token: 'token-1',
        onSelectLocal,
        onSelectSsh,
        onCreateLocal,
        onCreateSsh,
      }),
    );

    // 创建模式（头部 ＋ / 输入框「新建工作空间」）→ 只走 onCreate*，不得改会话绑定。
    act(() => result.current.openLocal('create'));
    await act(async () => {
      await result.current.localPickerProps.onSelect('/home/await/project/OpenAWork/new-project');
    });
    expect(onCreateLocal).toHaveBeenCalledWith('/home/await/project/OpenAWork/new-project');
    expect(onSelectLocal).not.toHaveBeenCalled();

    // 从创建入口切到 SSH 来源后，确认动作同样只走 onCreateSsh。
    act(() => result.current.openLocal('create'));
    act(() => result.current.switchToSsh());
    await act(async () => {
      await result.current.sshPickerProps.onSelect({ connectionId: 'ssh-1', path: '/srv/new-app' });
    });
    expect(onCreateSsh).toHaveBeenCalledWith({ connectionId: 'ssh-1', path: '/srv/new-app' });
    expect(onSelectSsh).not.toHaveBeenCalled();
  });

  it('未提供创建收口时回退到选择收口（侧栏等调用方行为不变）', async () => {
    const onSelectLocal = vi.fn();
    const onSelectSsh = vi.fn();
    const { result } = renderHook(() =>
      useWorkspacePickerSources({
        gatewayUrl,
        token: 'token-1',
        onSelectLocal,
        onSelectSsh,
      }),
    );

    act(() => result.current.openLocal('create'));
    await act(async () => {
      await result.current.localPickerProps.onSelect('/workspace/fallback');
    });
    expect(onSelectLocal).toHaveBeenCalledWith('/workspace/fallback');
  });
});
