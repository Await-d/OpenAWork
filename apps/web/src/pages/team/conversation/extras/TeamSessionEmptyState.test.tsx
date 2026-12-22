// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TeamSessionEmptyState } from './TeamSessionEmptyState.js';
import { TEAM_CONVERSATION_COLUMN_MAX_WIDTH } from '../team-conversation-column.js';

afterEach(() => cleanup());

const SESSION_METADATA = {
  teamDefinition: {
    source: { kind: 'blank' },
    defaultProvider: 'anthropic',
    requiredRoleBindings: [
      { role: 'leader', agentLabel: 'zeus' },
      { role: 'planner', agentLabel: 'prometheus' },
    ],
    memberSlots: [
      {
        id: 'reception-intake',
        layer: 'reception',
        specialty: 'general',
        displayName: '接待',
        agentLabel: 'atlas',
        required: true,
      },
      {
        id: 'executor-frontend',
        layer: 'executor',
        specialty: 'frontend',
        displayName: '前端开发者',
        agentLabel: 'hephaestus',
        required: true,
      },
    ],
    optionalMembers: [{ agentLabel: 'metis', canonicalRole: 'planner' }],
  },
};

describe('TeamSessionEmptyState', () => {
  it('接待层空态卡片与 composer 共用 860px 内容轴', () => {
    render(<TeamSessionEmptyState roleLayer="reception" sessionMetadata={SESSION_METADATA} />);

    const card = screen.getByLabelText('团队会话已就位');
    expect(TEAM_CONVERSATION_COLUMN_MAX_WIDTH).toBe(860);
    expect(card.style.maxWidth).toBe('860px');
    expect(screen.getByText('向接待层提出你的第一条需求')).toBeTruthy();
    expect(screen.getByText('zeus')).toBeTruthy();
  });

  it('点击「查看成员」展开固定团队与额外成员', () => {
    render(<TeamSessionEmptyState roleLayer="reception" sessionMetadata={SESSION_METADATA} />);

    fireEvent.click(screen.getByRole('button', { name: /查看成员/ }));
    expect(screen.getByText('默认固定团队（2）')).toBeTruthy();
    expect(screen.getByText('额外成员（1）')).toBeTruthy();
    expect(screen.getByRole('button', { name: /收起详情/ })).toBeTruthy();
  });
});
