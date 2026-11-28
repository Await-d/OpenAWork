// @vitest-environment jsdom
/**
 * 会话内联记忆提议确认卡的展示回归。
 *
 * 覆盖面（与任务需求一一对应）：
 * - 渲染 key / value / 来源标签 + 「记住」「不要」两个真 `<button>`；
 * - 两个动作各自回调，收起按钮不触发任何裁决；
 * - 长内容收起态 4 行钳制并给「展开」，展开后解除钳制；
 * - 提交中禁用按钮、失败就地显示错误；
 * - 卡组最多 3 张，超出折叠成一行指引。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MemoryProposal } from '@openAwork/web-client';
import {
  MAX_VISIBLE_MEMORY_PROPOSAL_CARDS,
  MemoryProposalCard,
  MemoryProposalCardStack,
} from './memory-proposal-card.js';

afterEach(cleanup);

function makeProposal(overrides: Partial<MemoryProposal> = {}): MemoryProposal {
  return {
    id: 'proposal-1',
    userId: 'user-1',
    action: 'create',
    scope: { type: 'user', id: 'user-1' },
    targetMemoryId: null,
    expectedRevision: null,
    payload: { type: 'preference', key: '代码风格', value: '偏好中文注释' },
    payloadDigest: 'digest-1',
    reason: '',
    origin: 'auto_extract',
    confidence: 0.9,
    status: 'pending',
    createdAt: '2026-05-31T00:00:00.000Z',
    expiresAt: null,
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    resultMemoryId: null,
    revision: 1,
    ...overrides,
  };
}

describe('MemoryProposalCard', () => {
  it('渲染内容、来源标签与两个动作按钮', () => {
    render(
      <MemoryProposalCard
        proposal={makeProposal()}
        pending={false}
        onApprove={vi.fn()}
        onDismiss={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getByText('代码风格')).toBeTruthy();
    expect(screen.getByText('偏好中文注释')).toBeTruthy();
    expect(screen.getByText('来自自动抽取')).toBeTruthy();
    expect(screen.getByText('preference')).toBeTruthy();
    expect(screen.getByRole('button', { name: '记住' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '不要' })).toBeTruthy();
  });

  it('记住 / 不要 / 收起分别触发对应回调', () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const onDismiss = vi.fn();
    render(
      <MemoryProposalCard
        proposal={makeProposal()}
        pending={false}
        onApprove={onApprove}
        onDismiss={onDismiss}
        onReject={onReject}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '记住' }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '不要' }));
    expect(onReject).toHaveBeenCalledTimes(1);

    // 收起是「先不看」，绝不能顺手把提议拒掉。
    fireEvent.click(screen.getByRole('button', { name: '暂时收起这条记忆建议（不做处理）' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it('长内容默认钳制 4 行，点「展开」后解除', () => {
    render(
      <MemoryProposalCard
        proposal={makeProposal({
          payload: { type: 'fact', key: '长内容', value: '这是一段很长的记忆内容。'.repeat(20) },
        })}
        pending={false}
        onApprove={vi.fn()}
        onDismiss={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getByTestId('memory-proposal-value').getAttribute('data-clamped')).toBe('true');

    const expand = screen.getByRole('button', { name: '展开' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(expand);

    expect(screen.getByTestId('memory-proposal-value').getAttribute('data-clamped')).toBe('false');
    expect(screen.getByRole('button', { name: '收起' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('短内容不出现展开按钮', () => {
    render(
      <MemoryProposalCard
        proposal={makeProposal()}
        pending={false}
        onApprove={vi.fn()}
        onDismiss={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: '展开' })).toBeNull();
  });

  it('提交中禁用动作并显示等待文案', () => {
    render(
      <MemoryProposalCard
        proposal={makeProposal()}
        pending
        onApprove={vi.fn()}
        onDismiss={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    const approve = screen.getByRole('button', { name: '提交中…' }) as HTMLButtonElement;
    const reject = screen.getByRole('button', { name: '不要' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
  });

  it('失败时就地显示错误文案', () => {
    render(
      <MemoryProposalCard
        proposal={makeProposal()}
        error="确认失败，请重试"
        pending={false}
        onApprove={vi.fn()}
        onDismiss={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert').textContent).toBe('确认失败，请重试');
  });

  it('rule 类提议用 name / body 兜底渲染', () => {
    render(
      <MemoryProposalCard
        proposal={makeProposal({
          action: 'rule',
          payload: { name: '提交信息规范', body: 'type(scope): 中文描述', ruleId: 'rule-1' },
        })}
        pending={false}
        onApprove={vi.fn()}
        onDismiss={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getByText('提交信息规范')).toBeTruthy();
    expect(screen.getByText('type(scope): 中文描述')).toBeTruthy();
  });
});

describe('MemoryProposalCardStack', () => {
  it('无待确认提议时不渲染任何内容', () => {
    const { container } = render(
      <MemoryProposalCardStack
        proposals={[]}
        onApprove={vi.fn()}
        onDismiss={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(container.firstChild).toBeNull();
  });

  it(`最多渲染 ${String(MAX_VISIBLE_MEMORY_PROPOSAL_CARDS)} 张，其余折叠成指引`, () => {
    const proposals = ['1', '2', '3', '4', '5'].map((id) => makeProposal({ id }));
    render(
      <MemoryProposalCardStack
        proposals={proposals}
        onApprove={vi.fn()}
        onDismiss={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getAllByTestId('memory-proposal-card')).toHaveLength(
      MAX_VISIBLE_MEMORY_PROPOSAL_CARDS,
    );
    expect(screen.getByText(/还有 2 条待确认/)).toBeTruthy();
  });

  it('把决策目标 id 透给回调，错误只落在命中的卡片上', () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    render(
      <MemoryProposalCardStack
        decidingProposalId="proposal-2"
        error="确认失败，请重试"
        errorProposalId="proposal-2"
        proposals={[makeProposal({ id: 'proposal-2' }), makeProposal({ id: 'proposal-3' })]}
        onApprove={onApprove}
        onDismiss={vi.fn()}
        onReject={onReject}
      />,
    );

    // 只有一条 alert（命中的那条），另一张卡不受影响。
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    // 命中「提交中」的卡片按钮处于禁用态。
    const approveButtons = screen.getAllByRole('button', { name: /记住|提交中/ });
    expect((approveButtons[0] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getAllByRole('button', { name: '不要' })[1] as HTMLButtonElement);
    expect(onReject).toHaveBeenCalledWith('proposal-3');
  });
});
