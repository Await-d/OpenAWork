// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerEntry } from '@openAwork/shared-ui';
import { McpWorkspaceDefaultsSection } from './mcp-workspace-defaults-section.js';

/**
 * 「本工作区默认启用」区块。
 *
 * 断言四件事，都是这块 UI 存在的理由：
 *   1. 没有选中工作区时不渲染列表（发请求只会拿到默认根的配置，展示会误导）；
 *   2. **只列已启用**的服务器（列出已关闭的等于给用户一个「选了也看不到」的陷阱）；
 *   3. 无改动时保存按钮禁用，勾选后按勾选结果调用 save；
 *   4. 保存失败**保留草稿**（一次网络抖动不该把用户的勾选清掉）。
 */

const hookState = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('./use-mcp-workspace-defaults.js', () => ({
  useMcpWorkspaceDefaults: () => hookState.current,
}));

const save = vi.fn(async () => undefined);

function setHookState(overrides: Record<string, unknown> = {}): void {
  hookState.current = {
    error: null,
    loading: false,
    save,
    saving: false,
    serverIds: [],
    workspaceRootFallback: false,
    ...overrides,
  };
}

const servers = [
  { id: 'grep_app', name: 'Grep App', enabled: true },
  { id: 'lsp', name: 'LSP', enabled: true },
  { id: 'disabled-one', name: 'Disabled One', enabled: false },
] as unknown as MCPServerEntry[];

function renderSection(workspaceRoot: string | null = '/repo/alpha') {
  return render(
    <McpWorkspaceDefaultsSection
      active
      gatewayUrl="http://gateway.test"
      servers={servers}
      token="token-1"
      workspaceRoot={workspaceRoot}
    />,
  );
}

beforeEach(() => {
  save.mockClear();
  setHookState();
});

afterEach(() => {
  cleanup();
});

describe('McpWorkspaceDefaultsSection', () => {
  it('没有选中工作区时只给提示，不渲染列表', () => {
    renderSection(null);

    expect(screen.getByText(/当前没有选中工作区/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('只列已启用的服务器', () => {
    renderSection();

    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    expect(screen.queryByText('Disabled One')).toBeNull();
  });

  it('无改动时保存禁用，勾选后按勾选结果调用 save', () => {
    renderSection();

    const button = screen.getByRole('button', { name: '保存本工作区默认' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    fireEvent.click(screen.getByLabelText(/LSP/));
    expect(button.disabled).toBe(false);

    fireEvent.click(button);
    expect(save).toHaveBeenCalledWith(['lsp']);
  });

  it('保存失败时保留草稿（勾选不被重置）', async () => {
    save.mockRejectedValueOnce(new Error('boom'));
    renderSection();

    fireEvent.click(screen.getByLabelText(/LSP/));
    fireEvent.click(screen.getByRole('button', { name: '保存本工作区默认' }));
    // 让 save 的 rejection 走完 catch
    await Promise.resolve();
    await Promise.resolve();

    expect((screen.getByLabelText(/LSP/) as HTMLInputElement).checked).toBe(true);
  });

  it('服务端回退工作区时给出说明', () => {
    setHookState({ workspaceRootFallback: true });
    renderSection();

    expect(screen.getByText(/不在网关允许列表内/)).toBeTruthy();
  });

  it('错误以 alert 呈现', () => {
    setHookState({ error: '加载工作区 MCP 默认配置失败' });
    renderSection();

    expect(screen.getByRole('alert').textContent).toContain('加载工作区 MCP 默认配置失败');
  });
});
