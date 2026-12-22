// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TeamFusionSuperbarSummary,
  resolveFusionSummaryDescription,
} from './TeamFusionSuperbarSummary.js';

afterEach(() => {
  cleanup();
});

describe('TeamFusionSuperbarSummary', () => {
  it('保留完整团队摘要并暴露紧凑布局需要的核心文案', () => {
    render(
      <TeamFusionSuperbarSummary
        description="团队运行中"
        footerLead="子树 5 / 层级 5"
        footerStats={[
          { label: '总', value: '5' },
          { label: '运行', value: '1' },
        ]}
      />,
    );

    const summary = screen.getByLabelText('团队运行摘要');
    const lead = screen.getByLabelText('子树 5 / 层级 5');
    const summaryText = summary.textContent?.replace(/\s+/g, ' ').trim();

    expect(lead.getAttribute('title')).toBe('子树 5 / 层级 5');
    expect(lead.textContent).toContain('层级 5');
    expect(summaryText).toContain('子树 5 / 层级 5');
    expect(screen.getByTitle('总 5')).toBeTruthy();
    expect(screen.getByTitle('运行 1')).toBeTruthy();
    expect(screen.getByTitle('团队运行中')).toBeTruthy();
  });

  it('隐藏值为 0 的统计项，待命态不再堆一排「运行 0 / 等待 0」', () => {
    render(
      <TeamFusionSuperbarSummary
        description=""
        footerLead="子树 1 / 层级 1"
        footerStats={[
          { label: '总', value: '1' },
          { label: '运行', value: '0' },
          { label: '等待', value: '0' },
          { label: '异常', value: '0' },
        ]}
      />,
    );

    expect(screen.getByTitle('总 1')).toBeTruthy();
    expect(screen.queryByTitle('运行 0')).toBeNull();
    expect(screen.queryByTitle('等待 0')).toBeNull();
    expect(screen.queryByTitle('异常 0')).toBeNull();
  });

  it('resolveFusionSummaryDescription 过滤与 leading 重复的会话描述', () => {
    expect(resolveFusionSummaryDescription('当前会话：团队会话 A · 已空闲')).toBe('');
    expect(resolveFusionSummaryDescription('团队运行中')).toBe('团队运行中');
  });
});
