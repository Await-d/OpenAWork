// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import { parseTeamRuntimeNotice } from './team-runtime-notice.js';
import { TeamRuntimeNoticeCard } from './TeamRuntimeNoticeCard.js';
import { getTeamMessagePreviewText, TeamMessageBody } from './team-message-content.js';
import { createAssistantTraceContent } from '../../../../components/conversation-runtime/messages/trace-codec.js';

vi.mock('../../../../components/chat/markdown/markdown-message-content.js', () => ({
  default: ({ content }: { content: string }) => <div data-testid="md">{content}</div>,
}));

afterEach(() => cleanup());

const PLANNING_FAILURE = [
  '⚠️ PM1 规划未能完成，已停止自动重试。',
  '',
  '**原因**：T005 任务标题不符合「[文件/模块路径] 动作 - 预期结果」格式',
  '**下一步**：请重新发送该需求；若仍失败，请检查团队工作目录内容与所选模型。',
  '',
  '_技术详情：planning-generation-failed: T005 …；需要用户介入_',
].join('\n');

const ESCALATION_WARNING = [
  '⚠️ 团队已尝试调整方案 3 轮，但仍有问题需要你确认。',
  '',
  '**最新情况**：',
  '## 检查反馈（第 3 轮）',
  '',
  '**需要调整的原因**：Spec Review 未通过：边界情况「失败路径」',
  '',
  '请根据以上反馈调整方案和任务清单。',
].join('\n');

describe('parseTeamRuntimeNotice', () => {
  it('解析 PM1 规划失败提示：标题 / 原因 / 下一步 / 技术详情', () => {
    const notice = parseTeamRuntimeNotice(PLANNING_FAILURE);
    expect(notice).not.toBeNull();
    expect(notice?.tone).toBe('warning');
    expect(notice?.title).toBe('PM1 规划未能完成，已停止自动重试。');
    expect(notice?.reason).toContain('T005 任务标题不符合');
    expect(notice?.nextStep).toContain('请重新发送该需求');
    expect(notice?.technicalDetail).toContain('planning-generation-failed: T005');
    expect(notice?.technicalDetail).not.toContain('_');
  });

  it('解析 ❌ 层任务执行失败单行提示：标题走层级名 + 原因 + 💡 提示', () => {
    const notice = parseTeamRuntimeNotice(
      '❌ 执行层任务执行失败：模型调用超时\n\n💡 请前往「任务」页查看失败任务并重试。',
    );
    expect(notice).not.toBeNull();
    expect(notice?.tone).toBe('danger');
    expect(notice?.title).toBe('执行层任务执行失败');
    expect(notice?.reason).toBe('模型调用超时');
    expect(notice?.hint).toContain('请前往「任务」页');
  });

  it('原因里的内部错误串会还原成面向用户的文案', () => {
    const notice = parseTeamRuntimeNotice(
      '❌ pm1 层任务执行失败：planning-generation-failed: 生成超时；需要用户介入',
    );
    expect(notice?.title).toBe('规划层任务执行失败');
    expect(notice?.reason).not.toContain('planning-generation-failed');
    expect(notice?.reason).toContain('生成超时');
  });

  it('解析无 emoji 的结构化提示（编排 LLM 失败 ack）', () => {
    const notice = parseTeamRuntimeNotice(
      [
        '收到，但团队暂时没能接管这条需求：意图改写调用失败。',
        '',
        '**原因**：上游返回 429',
        '**上游返回**：rate limited',
        '**建议**：稍后重试',
        '',
        '_涉及模型：gpt-4o · 重试是否有效：是_',
      ].join('\n'),
    );
    expect(notice).not.toBeNull();
    expect(notice?.title).toContain('团队暂时没能接管这条需求');
    expect(notice?.reason).toBe('上游返回 429');
    expect(notice?.hint).toContain('rate limited');
    expect(notice?.nextStep).toBe('稍后重试');
  });

  it('解析「已尝试调整方案 N 轮」警告：最新情况保留为 markdown 正文', () => {
    const notice = parseTeamRuntimeNotice(ESCALATION_WARNING);
    expect(notice).not.toBeNull();
    expect(notice?.tone).toBe('warning');
    expect(notice?.title).toBe('团队已尝试调整方案 3 轮，但仍有问题需要你确认。');
    expect(notice?.reason).toBeNull();
    expect(notice?.bodyMarkdown).toContain('## 检查反馈（第 3 轮）');
    expect(notice?.bodyMarkdown).toContain('请根据以上反馈调整方案和任务清单。');
  });

  it('解析路由 LLM 调用失败提示：不再渲染成「请补充信息」', () => {
    const notice = parseTeamRuntimeNotice(
      [
        '⚠️ 团队暂时没能接管这条需求：意图路由调用失败。',
        '',
        '**原因**：路由模型响应超时（8 秒）',
        '**下一步**：请稍后重试，或检查模型配置 / 网络 / 配额后重新发送。',
        '',
        '_技术详情：router LLM timeout (8s)_',
      ].join('\n'),
    );
    expect(notice).not.toBeNull();
    expect(notice?.title).toBe('团队暂时没能接管这条需求：意图路由调用失败。');
    expect(notice?.reason).toBe('路由模型响应超时（8 秒）');
    expect(notice?.nextStep).toContain('请稍后重试');
    expect(notice?.technicalDetail).toContain('router LLM timeout (8s)');
  });

  it('普通回复与普通 emoji 回复不命中', () => {
    expect(parseTeamRuntimeNotice('## 结果\n\n- 已完成')).toBeNull();
    expect(parseTeamRuntimeNotice('⚠️ 注意：这里有风险\n\n**原因**：只是普通说明')).not.toBeNull();
    expect(parseTeamRuntimeNotice('✅ 已完成所有任务')).toBeNull();
    expect(parseTeamRuntimeNotice('')).toBeNull();
  });
});

describe('TeamRuntimeNoticeCard', () => {
  it('默认折叠为一行摘要，点击展开显示原因 / 下一步 / 可折叠技术详情', () => {
    const notice = parseTeamRuntimeNotice(PLANNING_FAILURE);
    if (!notice) {
      throw new Error('expected notice');
    }
    const { container } = render(<TeamRuntimeNoticeCard notice={notice} />);

    const card = screen.getByTestId('team-runtime-notice-card');
    expect(card.getAttribute('data-expanded')).toBe('false');
    expect(screen.getByText('PM1 规划未能完成，已停止自动重试。')).toBeTruthy();
    expect(screen.getByText('需要注意')).toBeTruthy();
    expect(screen.getByText(/T005 任务标题不符合/)).toBeTruthy();
    expect(screen.queryByText('原因')).toBeNull();
    expect(screen.queryByText('下一步')).toBeNull();
    expect(container.querySelectorAll('details')).toHaveLength(0);

    const toggle = screen.getByRole('button', { name: /展开提示/ });
    expect(toggle.className).toBe('team-v2-control team-v2-control--transparent');
    expect(toggle.style.background).toBe('');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);

    expect(card.getAttribute('data-expanded')).toBe('true');
    expect(screen.getByText('原因')).toBeTruthy();
    expect(screen.getByText('下一步')).toBeTruthy();
    expect(screen.getByText('技术详情')).toBeTruthy();
    expect(screen.getByText(/planning-generation-failed: T005/)).toBeTruthy();
  });

  it('展开后原因与下一步在 details 外，只有技术详情折叠在 details 内', () => {
    const notice = parseTeamRuntimeNotice(PLANNING_FAILURE);
    if (!notice) {
      throw new Error('expected notice');
    }
    const { container } = render(<TeamRuntimeNoticeCard notice={notice} />);
    fireEvent.click(screen.getByRole('button', { name: /展开提示/ }));

    const details = container.querySelectorAll('details');
    expect(details).toHaveLength(1);
    expect(details[0]?.hasAttribute('open')).toBe(false);
    expect(details[0]?.textContent).toContain('技术详情');
    expect(details[0]?.textContent).toContain('planning-generation-failed');
    expect(details[0]?.textContent).not.toContain('T005 任务标题不符合');
    expect(details[0]?.textContent).not.toContain('请重新发送该需求');

    expect(screen.getByText('原因').closest('details')).toBeNull();
    expect(screen.getByText('下一步').closest('details')).toBeNull();
    expect(screen.getByText(/T005 任务标题不符合/).closest('details')).toBeNull();
    expect(screen.getByText(/请重新发送该需求/).closest('details')).toBeNull();

    const summary = details[0]?.querySelector('summary');
    expect(summary?.style.outline).toBe('');
    expect(summary?.className).toContain('team-v2-control');
    expect(summary?.className).toContain('team-v2-control--transparent');
  });

  it('展开后原因完整展示（不做二次截断）', () => {
    const notice = parseTeamRuntimeNotice(PLANNING_FAILURE);
    if (!notice) {
      throw new Error('expected notice');
    }
    const longReason = `${notice.reason ?? ''}；${'补充原因'.repeat(30)}`;
    render(<TeamRuntimeNoticeCard notice={{ ...notice, reason: longReason }} />);

    fireEvent.click(screen.getByRole('button', { name: /展开提示/ }));
    expect(screen.getByText(longReason)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '展开完整原因' })).toBeNull();
  });

  it('警告消息的「最新情况」在展开后按 markdown 渲染', () => {
    const notice = parseTeamRuntimeNotice(ESCALATION_WARNING);
    if (!notice) {
      throw new Error('expected notice');
    }
    render(<TeamRuntimeNoticeCard notice={notice} />);

    expect(screen.getByText('团队已尝试调整方案 3 轮，但仍有问题需要你确认。')).toBeTruthy();
    expect(screen.queryByTestId('md')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /展开提示/ }));
    expect(screen.getByTestId('md').textContent).toContain('## 检查反馈（第 3 轮）');
  });
});

describe('TeamMessageBody 接入运行时提示卡片', () => {
  it('提示消息渲染成卡片而不是 markdown', () => {
    const message: ChatMessage = {
      id: 'notice-1',
      role: 'assistant',
      content: PLANNING_FAILURE,
    };
    render(<TeamMessageBody message={message} />);
    expect(screen.getByTestId('team-runtime-notice-card')).toBeTruthy();
    expect(screen.queryByTestId('md')).toBeNull();
  });

  it('历史恢复后 content 已被规范化成 assistant_trace 的消息仍渲染成卡片', () => {
    const message: ChatMessage = {
      id: 'notice-restored',
      role: 'assistant',
      content: createAssistantTraceContent({ text: PLANNING_FAILURE, toolCalls: [] }),
    };
    render(<TeamMessageBody message={message} />);
    expect(screen.getByTestId('team-runtime-notice-card')).toBeTruthy();
    expect(screen.queryByTestId('md')).toBeNull();
  });

  it('折叠态预览取「标题 · 原因」', () => {
    const message: ChatMessage = {
      id: 'notice-2',
      role: 'assistant',
      content: PLANNING_FAILURE,
    };
    const preview = getTeamMessagePreviewText(message);
    expect(preview).toContain('PM1 规划未能完成，已停止自动重试。');
    expect(preview).toContain('T005 任务标题不符合');
  });
});
