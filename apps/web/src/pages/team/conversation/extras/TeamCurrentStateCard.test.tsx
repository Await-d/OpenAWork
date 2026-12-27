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
    stageCount: 6,
    stages: [
      { layer: 'reception', label: '接待层', short: '接待', status: 'done' },
      { layer: 'pm1', label: '规划层', short: '规划', status: 'failed' },
      { layer: 'pm2', label: '管控层', short: '管控', status: 'pending' },
      { layer: 'executor', label: '执行层', short: '执行', status: 'pending' },
      { layer: 'tester', label: '测试层', short: '测试', status: 'pending' },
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
    expect(screen.getByText('2 / 6')).toBeTruthy();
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
    expect(button.className).toBe('team-v2-control team-v2-control--transparent');
    expect(button.style.background).toBe('');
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

  it('确认轮等待态：kicker 与按钮切换为确认语义，并显示问题预览', () => {
    render(
      <TeamCurrentStateCard
        state={makeState({
          tone: 'waiting',
          headline: '等待你确认共识',
          note: '规划层需要你的确认',
          reason: '「以上共识是否确认？确认后才进入执行。」',
          nextStep: '在输入框上方「需要你确认」面板点击「确认」或「需修改」。',
          pendingClarificationCount: 1,
          pendingClarification: {
            question: '以上共识是否确认？确认后才进入执行。',
            sourceLayer: 'pm1',
            awaitingConfirmation: true,
          },
        })}
        onFocusPendingInteraction={vi.fn()}
      />,
    );

    expect(screen.getByText('等待你的确认')).toBeTruthy();
    expect(screen.getByRole('button', { name: '确认共识 1' })).toBeTruthy();
    expect(screen.getByText('「以上共识是否确认？确认后才进入执行。」')).toBeTruthy();
  });

  it('失败态的超长原因默认最多折两行，可展开查看全文', () => {
    const longReason =
      'T005 任务标题不符合「文件/模块路径」动作 · 预期结果"格式：[apps/web/src/app/articles/[slug]/page.tsx, apps/web/src/test/reading-pages.test.tsx] 新增独立文章阅读页 - 读者可通过文章地址阅读对应文章并查看基础页面信息';
    render(<TeamCurrentStateCard state={makeState({ reason: longReason })} />);

    const toggle = screen.getByRole('button', { name: '展开完整原因' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.className).toBe('team-v2-control team-v2-control--transparent');
    expect(toggle.style.background).toBe('');
    expect(screen.getByText(longReason).style.webkitLineClamp).toBe('2');

    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: '收起完整原因' }).getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(screen.getByText(longReason).style.webkitLineClamp).toBe('');
  });

  it('等待澄清态没有对话流提示卡兜底，超长原因仍折两行', () => {
    const longReason = '团队已提出问题，回答后会自动继续推进。'.repeat(4);
    render(<TeamCurrentStateCard state={makeState({ tone: 'waiting', reason: longReason })} />);

    expect(screen.getByText(longReason).style.webkitLineClamp).toBe('2');
  });

  it('卡片刻度与对话内容列同轴：扣除消息头像列宽后与正文列对齐', () => {
    render(<TeamCurrentStateCard state={makeState()} />);

    const card = screen.getByTestId('team-current-state-card');
    expect(card.style.maxWidth).toBe(`${TEAM_CONVERSATION_COLUMN_MAX_WIDTH - 40}px`);
    expect(card.style.borderRadius).toBe('12px');
    expect(card.parentElement?.style.justifyContent).toBe('center');
    expect(card.parentElement?.style.paddingLeft).toContain('40px');
  });

  it('compact 模式只保留单行状态，隐藏原因 / 下一步 / 阶段进度', () => {
    render(
      <TeamCurrentStateCard
        state={makeState()}
        compact
        rightSlot={<button type="button">右侧操作</button>}
      />,
    );

    const card = screen.getByTestId('team-current-state-card');
    expect(card.getAttribute('data-compact')).toBe('true');
    expect(screen.getByText('当前卡点')).toBeTruthy();
    expect(screen.getByText('规划层任务执行失败')).toBeTruthy();
    expect(screen.getByText('已重试 2 次')).toBeTruthy();
    expect(screen.getByRole('button', { name: '右侧操作' })).toBeTruthy();
    expect(screen.queryByText('生成超时')).toBeNull();
    expect(screen.queryByText(/下一步：/)).toBeNull();
    expect(screen.queryByText('2 / 5')).toBeNull();
    expect(card.querySelectorAll('[data-stage-status]')).toHaveLength(0);
  });

  it('composerFooter 位置去掉顶部卡的外层居中内边距并靠右', () => {
    render(<TeamCurrentStateCard state={makeState()} compact placement="composerFooter" />);

    const card = screen.getByTestId('team-current-state-card');
    expect(card.parentElement?.style.justifyContent).toBe('flex-end');
    expect(card.parentElement?.style.padding).toBe('0px');
    expect(card.style.borderRadius).toBe('10px');
    expect(card.style.borderColor).toBe('transparent');
    expect(card.style.background).toBe('transparent');
  });

  it('composerFooter 内的状态胶囊与回答按钮不再重复描边 / 铺底色', () => {
    render(
      <TeamCurrentStateCard
        state={makeState({
          tone: 'waiting',
          headline: '等待你回答澄清',
          pendingClarificationCount: 1,
        })}
        compact
        placement="composerFooter"
        onFocusPendingInteraction={vi.fn()}
      />,
    );

    const kicker = screen.getByText('等待你的回复');
    expect(kicker.style.background).toBe('transparent');
    expect(kicker.style.borderStyle).toBe('none');
    expect(kicker.style.padding).toBe('0px');
    const button = screen.getByRole('button', { name: '回答澄清 1' });
    expect(button.style.borderStyle).toBe('none');
    expect(button.style.background).toBe('');
  });

  it('rightSlot 在窄屏下允许内部折行（避免与 chip / 视图切换组成 375px 溢出）', () => {
    render(
      <TeamCurrentStateCard
        state={makeState()}
        rightSlot={<button type="button">右侧操作</button>}
      />,
    );

    const wrapper = screen.getByRole('button', { name: '右侧操作' }).parentElement;
    expect(wrapper?.style.flexWrap).toBe('wrap');
    expect(wrapper?.style.maxWidth).toBe('100%');
    expect(wrapper?.style.minWidth).toBe('0px');
  });
});
