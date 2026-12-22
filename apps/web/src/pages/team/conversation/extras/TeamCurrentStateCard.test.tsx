// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TEAM_CONVERSATION_COLUMN_MAX_WIDTH } from '../team-conversation-column.js';
import type { TeamCurrentState } from './team-current-state.js';
import { TeamCurrentStateCard } from './TeamCurrentStateCard.js';

afterEach(() => cleanup());

function makeState(overrides: Partial<TeamCurrentState> = {}): TeamCurrentState {
  return {
    tone: 'failed',
    headline: '规划层任务执行失败',
    note: '已重试 2 次',
    reason: '生成超时',
    nextStep: '请前往「任务」页查看失败详情并重试。',
    stageIndex: 2,
    stageCount: 5,
    stages: [
      { layer: 'reception', label: '接待层', short: '接待', status: 'done' },
      { layer: 'pm1', label: '规划层', short: '规划', status: 'failed' },
      { layer: 'pm2', label: '管控层', short: '管控', status: 'pending' },
      { layer: 'executor', label: '执行层', short: '执行', status: 'pending' },
      { layer: 'reviewer', label: '评审层', short: '评审', status: 'pending' },
    ],
    pendingClarificationCount: 0,
    ...overrides,
  };
}

describe('TeamCurrentStateCard', () => {
  it('失败态渲染标题 / 原因 / 下一步 / 阶段进度与阶段状态', () => {
    render(<TeamCurrentStateCard state={makeState()} />);

    const card = screen.getByTestId('team-current-state-card');
    expect(card.getAttribute('data-tone')).toBe('failed');
    expect(screen.getByText('当前卡点')).toBeTruthy();
    expect(screen.getByText('规划层任务执行失败')).toBeTruthy();
    expect(screen.getByText('已重试 2 次')).toBeTruthy();
    expect(screen.getByText('生成超时')).toBeTruthy();
    expect(screen.getByText(/下一步：请前往「任务」页查看失败详情并重试。/)).toBeTruthy();
    expect(screen.getByText('2 / 5')).toBeTruthy();
    expect(card.querySelectorAll('[data-stage-status="failed"]').length).toBeGreaterThan(0);
  });

  it('等待澄清时显示「回答澄清 N」按钮并触发聚焦回调', () => {
    const onFocus = vi.fn();
    render(
      <TeamCurrentStateCard
        state={makeState({
          tone: 'waiting',
          headline: '等待你回答澄清',
          note: null,
          reason: '团队已提出问题，回答后会自动继续推进。',
          nextStep: '在对话区回答澄清问题后，团队会自动继续。',
          pendingClarificationCount: 2,
        })}
        onFocusPendingInteraction={onFocus}
      />,
    );

    expect(screen.getByText('等待你的回复')).toBeTruthy();
    const button = screen.getByRole('button', { name: '回答澄清 2' });
    fireEvent.click(button);
    expect(onFocus).toHaveBeenCalledTimes(1);
  });

  it('等待权限审批（无待澄清）时不显示澄清按钮，kicker 回落为当前状态', () => {
    render(
      <TeamCurrentStateCard
        state={makeState({
          tone: 'waiting',
          headline: '等待你处理权限审批',
          pendingClarificationCount: 0,
        })}
      />,
    );

    expect(screen.getByText('当前状态')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('超长失败原因默认折叠为两行，可展开 / 收起查看完整原因', () => {
    const longReason =
      'T005 任务标题不符合「文件/模块路径」动作 · 预期结果"格式：[apps/web/src/app/articles/[slug]/page.tsx, apps/web/src/test/reading-pages.test.tsx] 新增独立文章阅读页 - 读者可通过文章地址阅读对应文章并查看基础页面信息';
    render(<TeamCurrentStateCard state={makeState({ reason: longReason })} />);

    const toggle = screen.getByRole('button', { name: '展开完整原因' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText(longReason).style.webkitLineClamp).toBe('2');

    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: '收起完整原因' }).getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(screen.getByText(longReason).style.webkitLineClamp).toBe('');
  });

  it('卡片刻度与对话内容列同轴：限制在 860px 并由外层居中', () => {
    render(<TeamCurrentStateCard state={makeState()} />);

    const card = screen.getByTestId('team-current-state-card');
    expect(card.style.maxWidth).toBe(`${TEAM_CONVERSATION_COLUMN_MAX_WIDTH}px`);
    expect(card.style.borderRadius).toBe('12px');
    expect(card.parentElement?.style.justifyContent).toBe('center');
  });
});
