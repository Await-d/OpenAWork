// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewPanelTab } from './ReviewPanelTab.js';
import {
  CHAT_REVIEW_PANEL_CAPABILITIES,
  resolveSharedReviewCapabilities,
} from './review-panel-capabilities.js';
import {
  makeReviewPanelDiffEntry,
  makeReviewPanelProjection,
} from './review-panel-test-fixtures.js';

const reviewFileChangeMock = vi.fn();
const reviewCommentsListMock = vi.fn(async () => [] as unknown[]);
const artifactsListForSessionMock = vi.fn(async () => ({ contentArtifacts: [] }));

function makeComment() {
  return {
    anchorHash: 'a'.repeat(16),
    anchorStatus: 'ok',
    anchorText: 'const a = 1;',
    authorUserId: 'u-1',
    body: '这里应该判空。',
    createdAt: '2026-12-14 10:00:00',
    filePath: 'src/a.ts',
    id: 'c-1',
    lineEnd: 3,
    lineStart: 3,
    requestId: 'request:src/a.ts',
    resolvedAt: null,
    resolvedBy: null,
    sentAt: null,
    sessionId: 'session-1',
    side: 'new',
    status: 'open',
    updatedAt: '2026-12-14 10:00:00',
    userId: 'u-1',
  };
}

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createSessionsClient: () => ({
      reviewFileChange: reviewFileChangeMock,
      revertFileContent: vi.fn(),
    }),
    createArtifactsClient: () => ({
      listForSession: artifactsListForSessionMock,
      get: vi.fn(),
    }),
    createReviewCommentsClient: () => ({
      list: reviewCommentsListMock,
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      markSent: vi.fn(),
    }),
    createComposerQueueClient: () => ({ enqueue: vi.fn() }),
  };
});

vi.mock('@openAwork/shared-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/shared-ui')>();
  return {
    ...actual,
    SPLIT_MIN_CONTAINER_WIDTH: actual.SPLIT_MIN_CONTAINER_WIDTH ?? 520,
    UnifiedCodeDiff: (props: { readonly afterText?: string }) => <pre>{props.afterText ?? ''}</pre>,
  };
});

vi.mock('../../../components/common/feedback/ToastNotification.js', () => ({
  toast: vi.fn(),
}));

const READY_STATE = {
  kind: 'ready' as const,
  projection: makeReviewPanelProjection([makeReviewPanelDiffEntry('src/a.ts')]),
};

function renderTab(
  overrides: Partial<Parameters<typeof ReviewPanelTab>[0]> = {},
): ReturnType<typeof render> {
  return render(
    <ReviewPanelTab
      changeScope="all"
      diffViewMode="unified"
      gatewayUrl="http://gateway.test"
      onChangeScope={vi.fn()}
      onChangeViewMode={vi.fn()}
      onReviewMutated={vi.fn()}
      revision={0}
      sessionId="session-1"
      state={READY_STATE}
      token="token-1"
      {...overrides}
    />,
  );
}

beforeEach(() => {
  reviewFileChangeMock.mockReset();
  reviewCommentsListMock.mockReset();
  reviewCommentsListMock.mockResolvedValue([makeComment()]);
  artifactsListForSessionMock.mockReset();
  artifactsListForSessionMock.mockResolvedValue({ contentArtifacts: [] });
});

afterEach(() => {
  cleanup();
});

describe('ReviewPanelTab 能力裁剪', () => {
  it('缺省能力 = Chat 全量：有分区切换、批量审查、审查评论与收起按钮', async () => {
    renderTab({ onClose: vi.fn() });

    expect(screen.getByRole('group', { name: '审查分区' })).toBeTruthy();
    expect(screen.getByRole('group', { name: '批量审查' })).toBeTruthy();
    expect(await screen.findByRole('region', { name: '审查评论' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '收起审查面板' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '接受 src/a.ts' })).toBeTruthy();
  });

  it('共享只读能力：隐藏评论/产物分区/收起按钮，批量与行内审查按钮全部禁用', () => {
    renderTab({
      capabilities: resolveSharedReviewCapabilities('view'),
      onClose: vi.fn(),
    });

    // 分区切换只在有产物能力时渲染（仅剩「文件变更」一项 → 整个切换器隐藏）
    expect(screen.queryByRole('group', { name: '审查分区' })).toBeNull();
    expect(screen.queryByRole('region', { name: '审查评论' })).toBeNull();
    expect(screen.queryByRole('button', { name: '收起审查面板' })).toBeNull();

    const acceptAll = screen.getByRole('button', { name: /全部接受/ }) as HTMLButtonElement;
    const rejectAll = screen.getByRole('button', { name: /全部拒绝/ }) as HTMLButtonElement;
    expect(acceptAll.disabled).toBe(true);
    expect(rejectAll.disabled).toBe(true);

    const acceptRow = screen.getByRole('button', { name: '接受 src/a.ts' }) as HTMLButtonElement;
    const rejectRow = screen.getByRole('button', { name: '拒绝 src/a.ts' }) as HTMLButtonElement;
    expect(acceptRow.disabled).toBe(true);
    expect(rejectRow.disabled).toBe(true);
    expect(acceptRow.getAttribute('title')).toBe('只读');

    // 只读下点击禁用按钮不会触发审查请求
    fireEvent.click(acceptAll);
    fireEvent.click(acceptRow);
    expect(reviewFileChangeMock).not.toHaveBeenCalled();
  });

  it('Chat 能力下未传 onClose 也不渲染收起按钮（可选 prop 契约）', () => {
    renderTab({ capabilities: CHAT_REVIEW_PANEL_CAPABILITIES });

    expect(screen.queryByRole('button', { name: '收起审查面板' })).toBeNull();
  });

  it('审查布局类定义在共享层并被 ReviewPanelTab 引入（team 不加载 chat 的 FusionSessionSidePanel.css）', () => {
    const tabSource = readFileSync(
      resolve(process.cwd(), 'src/components/session-review/review/ReviewPanelTab.tsx'),
      'utf8',
    );
    const layoutCss = readFileSync(
      resolve(process.cwd(), 'src/components/session-review/review/ReviewPanelLayout.css'),
      'utf8',
    );

    expect(tabSource).toContain("import './ReviewPanelLayout.css'");
    expect(layoutCss).toContain('.fusion-side-panel__review-body');
    expect(layoutCss).toContain('.fusion-side-panel__review-split');
  });
});
