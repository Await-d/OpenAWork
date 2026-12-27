// @vitest-environment jsdom
/**
 * TeamInitModal · 内联展示 + 收起/重开入口 smoke 测试
 *
 * 覆盖：
 *   1. 有未完成清单时直接在会话内联展示（不自动弹全屏遮罩 / dialog）
 *   2. 收起后保留轻量重开入口横幅，点击「查看 / 继续」可重新展开内联清单
 *   3. 切换会话后恢复展开态
 *   4. phase=skipped 时不展示内联清单、也不显示重开入口
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TeamInitState } from '@openAwork/shared';

vi.mock('../../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (s: { accessToken: string; gatewayUrl: string }) => unknown) =>
    selector({ accessToken: 'tok', gatewayUrl: 'http://localhost:3000' }),
}));

vi.mock('@openAwork/web-client', () => ({
  createTeamClient: () => ({
    confirmSessionInitStep: vi.fn(async () => ({ ok: true, teamInit: null })),
    skipSessionInitStep: vi.fn(async () => ({ ok: true, teamInit: null })),
    skipSessionInit: vi.fn(async () => ({ ok: true, teamInit: null })),
    runSessionInit: vi.fn(async () => ({ ok: true, teamInit: null, results: [] })),
  }),
}));

vi.mock('../../../../components/chat/markdown/markdown-message-content.js', () => ({
  default: ({ content }: { content: string }) => <div data-testid="md">{content}</div>,
}));

import { TeamInitModal } from './TeamInitModal.js';

const STATE: TeamInitState = {
  version: 1,
  phase: 'proposed',
  projectKind: 'existing',
  detectedAt: '2026-05-31T00:00:00.000Z',
  steps: [
    {
      key: 'read-project-level1',
      title: '了解项目一级结构',
      description: '读取顶层目录与文件。',
      status: 'done',
      requiresConfirm: true,
      usesLlm: false,
    },
    {
      key: 'bind-tools-per-layer',
      title: '为各层绑定工具能力',
      description: '绑定 skill 与 MCP。',
      status: 'proposed',
      requiresConfirm: true,
      usesLlm: true,
    },
  ],
  bindings: { perLayer: {} },
};

beforeEach(() => {
  vi.resetModules();
  try {
    sessionStorage.clear();
  } catch {
    /* noop */
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TeamInitModal', () => {
  it('有未完成清单时直接内联展示，不自动弹出全屏遮罩 dialog', () => {
    render(<TeamInitModal sessionId="s1" sessionMetadata={{ teamInit: STATE }} />);

    expect(screen.queryByRole('dialog')).toBeNull();
    const inlineCard = screen.getByRole('region', { name: '团队初始化准备' });
    expect(inlineCard.getAttribute('aria-modal')).toBeNull();
    expect(screen.getByText('了解项目一级结构')).toBeTruthy();
    expect(screen.getByText('一键执行全部')).toBeTruthy();
  });

  it('收起后显示轻量重开入口横幅，点击可重新展开内联清单', () => {
    render(<TeamInitModal sessionId="s2" sessionMetadata={{ teamInit: STATE }} />);
    fireEvent.click(screen.getByLabelText('收起初始化清单'));

    expect(screen.queryByRole('region', { name: '团队初始化准备' })).toBeNull();
    expect(screen.getByText('团队初始化准备未完成')).toBeTruthy();
    const reopen = screen.getByText('查看 / 继续');
    expect(reopen).toBeTruthy();
    fireEvent.click(reopen);
    expect(screen.getByRole('region', { name: '团队初始化准备' })).toBeTruthy();
    expect(screen.getByText('了解项目一级结构')).toBeTruthy();
  });

  it('切换会话后恢复展开态', () => {
    const { rerender } = render(
      <TeamInitModal sessionId="s3" sessionMetadata={{ teamInit: STATE }} />,
    );
    fireEvent.click(screen.getByLabelText('收起初始化清单'));
    expect(screen.getByText('团队初始化准备未完成')).toBeTruthy();

    rerender(<TeamInitModal sessionId="s4" sessionMetadata={{ teamInit: STATE }} />);
    expect(screen.getByRole('region', { name: '团队初始化准备' })).toBeTruthy();
    expect(screen.queryByText('团队初始化准备未完成')).toBeNull();
  });

  it('phase=skipped 时不展示内联清单也不显示入口', () => {
    const { container } = render(
      <TeamInitModal
        sessionId="s5"
        sessionMetadata={{ teamInit: { ...STATE, phase: 'skipped' } }}
      />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('region', { name: '团队初始化准备' })).toBeNull();
    expect(container.textContent).not.toContain('团队初始化准备未完成');
  });
});
