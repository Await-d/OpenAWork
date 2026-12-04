// @vitest-environment jsdom

/**
 * `HooksTrustSection` 的交互测试。
 *
 * 重点锁三条产品语义：
 *   1. **撤销是两步**——必须经过确认弹窗，且取消时一个请求都不发；
 *   2. **已信任 / 可信任两个列表互斥**——同一个路径不能同时出现在两边；
 *   3. **逃生门必须显式告警**——否则「撤销了还在跑」无法解释。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetConfirmActionResult,
  setConfirmActionResult,
} from '../../../test/mocks/shared-ui-dialogs.js';
import { HooksTrustSection } from './hooks-trust-section.js';

const hooksClientMocks = vi.hoisted(() => ({
  getTrust: vi.fn(),
  trust: vi.fn(),
  untrust: vi.fn(),
  list: vi.fn(),
}));

const workspaceClientMocks = vi.hoisted(() => ({
  listRoots: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  createHooksClient: () => ({
    getTrust: hooksClientMocks.getTrust,
    trust: hooksClientMocks.trust,
    untrust: hooksClientMocks.untrust,
    list: hooksClientMocks.list,
  }),
  createWorkspaceClient: () => ({
    listRoots: workspaceClientMocks.listRoots,
  }),
}));

vi.mock('../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (state: { gatewayUrl: string; accessToken: string }) => unknown) =>
    selector({ gatewayUrl: 'https://gateway.test', accessToken: 'test-token' }),
}));

function trustSnapshot(trusted: string[], bypassed = false) {
  return {
    bypassed,
    trustFilePath: '/data/hooks-trust.json',
    trustedWorkspaces: trusted,
  };
}

beforeEach(() => {
  hooksClientMocks.getTrust.mockResolvedValue(trustSnapshot([]));
  workspaceClientMocks.listRoots.mockResolvedValue(['/work/a', '/work/b']);
  hooksClientMocks.trust.mockImplementation(async (root: string) => trustSnapshot([root]));
  hooksClientMocks.untrust.mockImplementation(async () => trustSnapshot([]));
  setConfirmActionResult(true);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetConfirmActionResult();
});

describe('HooksTrustSection', () => {
  it('未信任任何工作区时给出空态而不是空白', async () => {
    render(<HooksTrustSection />);

    await waitFor(() => {
      expect(screen.getByText('已信任（0）')).toBeTruthy();
    });
    expect(screen.getByText('还没有信任任何工作区，项目级 hooks 全部不生效。')).toBeTruthy();
  });

  it('已信任与可信任两个列表互斥', async () => {
    hooksClientMocks.getTrust.mockResolvedValue(trustSnapshot(['/work/a']));
    render(<HooksTrustSection />);

    await waitFor(() => {
      expect(screen.getByText('已信任（1）')).toBeTruthy();
    });
    // `/work/a` 已被信任 → 只能出现在已信任区，不能再出现「信任此工作区」按钮。
    expect(screen.getAllByText('/work/a')).toHaveLength(1);
    expect(screen.getByText('撤销信任')).toBeTruthy();
    // `/work/b` 仍是候选。
    expect(screen.getByText('/work/b')).toBeTruthy();
    expect(screen.getByText('信任此工作区')).toBeTruthy();
  });

  it('点「信任此工作区」直接提交，不弹确认框', async () => {
    // 只留一个候选：本用例关心的是「点了就提交」，多候选会让按钮匹配变得含糊。
    workspaceClientMocks.listRoots.mockResolvedValue(['/work/a']);
    render(<HooksTrustSection />);

    const button = await screen.findByText('信任此工作区');
    fireEvent.click(button);

    await waitFor(() => {
      expect(hooksClientMocks.trust).toHaveBeenCalledWith('/work/a', 'test-token');
    });
  });

  it('撤销信任必须经过确认，确认后提交', async () => {
    hooksClientMocks.getTrust.mockResolvedValue(trustSnapshot(['/work/a']));
    render(<HooksTrustSection />);

    const button = await screen.findByText('撤销信任');
    fireEvent.click(button);

    await waitFor(() => {
      expect(hooksClientMocks.untrust).toHaveBeenCalledWith('/work/a', 'test-token');
    });
  });

  it('确认弹窗里选取消时一个请求都不发', async () => {
    setConfirmActionResult(false);
    hooksClientMocks.getTrust.mockResolvedValue(trustSnapshot(['/work/a']));
    render(<HooksTrustSection />);

    const button = await screen.findByText('撤销信任');
    fireEvent.click(button);

    // 给异步链路一个落点，再断言「没发生」。
    await waitFor(() => {
      expect(hooksClientMocks.untrust).not.toHaveBeenCalled();
    });
  });

  it('逃生门打开时显式告警，并说明信任列表不生效', async () => {
    hooksClientMocks.getTrust.mockResolvedValue(trustSnapshot([], true));
    render(<HooksTrustSection />);

    await waitFor(() => {
      expect(screen.getByText('逃生门已打开（OPENAWORK_TRUST_PROJECT_HOOKS）')).toBeTruthy();
    });
    expect(screen.getByText(/不参与判定/)).toBeTruthy();
  });

  it('加载失败时显示错误条并可重试', async () => {
    hooksClientMocks.getTrust.mockRejectedValueOnce(new Error('网关不可达'));
    render(<HooksTrustSection />);

    await waitFor(() => {
      expect(screen.getByText('操作失败')).toBeTruthy();
    });
    expect(screen.getByText('网关不可达')).toBeTruthy();

    hooksClientMocks.getTrust.mockResolvedValue(trustSnapshot([]));
    fireEvent.click(screen.getByText('重试'));

    await waitFor(() => {
      expect(screen.getByText('已信任（0）')).toBeTruthy();
    });
  });

  it('候选工作区加载失败不影响已信任列表', async () => {
    hooksClientMocks.getTrust.mockResolvedValue(trustSnapshot(['/work/a']));
    workspaceClientMocks.listRoots.mockRejectedValue(new Error('roots 不可用'));
    render(<HooksTrustSection />);

    await waitFor(() => {
      expect(screen.getByText('已信任（1）')).toBeTruthy();
    });
    // 撤销是这一节的主要动作，不能因为候选列表拉不到就整块报错。
    expect(screen.getByText('撤销信任')).toBeTruthy();
    expect(screen.queryByText('操作失败')).toBeNull();
  });
});
