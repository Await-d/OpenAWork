// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { DEFAULT_FIXED_TEAM_MEMBER_SLOTS, FIXED_TEAM_CORE_ROLE_BINDINGS } from '@openAwork/shared';
import type { FixedTeamMemberSlot } from '@openAwork/shared';
import type { WorkflowTemplateRecord } from '@openAwork/web-client';
import { afterEach, describe, expect, it } from 'vitest';
import { useTeamSessionCreation } from './use-team-session-creation.js';

function makeSlot(overrides: Partial<FixedTeamMemberSlot> & { id: string }): FixedTeamMemberSlot {
  return {
    layer: 'executor',
    specialty: 'frontend',
    displayName: overrides.id,
    personaKey: `persona:${overrides.id}`,
    toolsets: ['read'],
    required: false,
    ...overrides,
  };
}

function makeTemplate(
  overrides: Partial<WorkflowTemplateRecord> & { id: string; name: string },
): WorkflowTemplateRecord {
  return {
    description: null,
    category: 'team-playbook',
    nodes: [],
    edges: [],
    ...overrides,
  };
}

const templateA = makeTemplate({
  id: 'tpl-a',
  name: '模板 A',
  metadata: {
    teamTemplate: {
      defaultProvider: 'anthropic',
      defaultBindings: {
        planner: 'agent-a-planner',
        researcher: { agentId: 'agent-a-researcher' },
      },
      memberSlots: [
        makeSlot({ id: 'a-pm1', layer: 'pm1', displayName: 'A 规划师' }),
        makeSlot({ id: 'a-executor', layer: 'executor', displayName: 'A 执行者' }),
      ],
      optionalAgentIds: ['opt-a-1', 'opt-a-2'],
    },
  },
});

const templateB = makeTemplate({
  id: 'tpl-b',
  name: '模板 B（无花名册）',
  metadata: {
    teamTemplate: {
      defaultBindings: {
        executor: { agentId: 'agent-b-executor' },
      },
      optionalAgentIds: ['opt-b-1'],
    },
  },
});

afterEach(() => {
  cleanup();
});

describe('useTeamSessionCreation · 来源切换重置', () => {
  it('初始空白草稿使用默认花名册与固定核心角色绑定', () => {
    const { result } = renderHook(() => useTeamSessionCreation({ teamWorkspaceId: 'tw-1' }));

    expect(result.current.draft.source).toEqual({ kind: 'blank' });
    expect(result.current.draft.memberSlots.map((slot) => slot.id)).toEqual(
      DEFAULT_FIXED_TEAM_MEMBER_SLOTS.map((slot) => slot.id),
    );
    expect(result.current.draft.optionalAgentIds).toEqual([]);
    expect(result.current.draft.requiredRoleBindings).toEqual(FIXED_TEAM_CORE_ROLE_BINDINGS);
    expect(result.current.draft.defaultProvider).toBeNull();
  });

  it('工作区默认花名册优先于系统默认花名册，并用于空白来源', () => {
    const workspaceRoster = [
      makeSlot({ id: 'ws-slot', layer: 'reviewer', displayName: '工作区默认' }),
    ];
    const { result } = renderHook(() =>
      useTeamSessionCreation({
        defaultMemberSlots: workspaceRoster,
        teamWorkspaceId: 'tw-1',
      }),
    );

    expect(result.current.draft.memberSlots.map((slot) => slot.id)).toEqual(['ws-slot']);

    act(() => result.current.applyTemplate(templateA));
    expect(result.current.draft.memberSlots.map((slot) => slot.id)).toEqual([
      'a-pm1',
      'a-executor',
    ]);

    act(() => result.current.setSource({ kind: 'blank' }));
    expect(result.current.draft.memberSlots.map((slot) => slot.id)).toEqual(['ws-slot']);
  });

  it('模板 A → 模板 B 以新模板为基线重建，不残留 A 的花名册 / 增援 / 绑定 / provider', () => {
    const { result } = renderHook(() =>
      useTeamSessionCreation({
        initialWorkingDirectory: '/repo',
        teamWorkspaceId: 'tw-1',
      }),
    );

    act(() => result.current.setTitle('我的会话'));
    act(() => result.current.applyTemplate(templateA));

    expect(result.current.draft.source).toEqual({ kind: 'saved-template', templateId: 'tpl-a' });
    expect(result.current.draft.memberSlots.map((slot) => slot.id)).toEqual([
      'a-pm1',
      'a-executor',
    ]);
    expect(result.current.draft.optionalAgentIds).toEqual(['opt-a-1', 'opt-a-2']);
    expect(result.current.draft.requiredRoleBindings).toEqual({
      ...FIXED_TEAM_CORE_ROLE_BINDINGS,
      planner: 'agent-a-planner',
      researcher: 'agent-a-researcher',
    });
    expect(result.current.draft.defaultProvider).toBe('anthropic');

    act(() => result.current.applyTemplate(templateB));

    expect(result.current.draft.source).toEqual({ kind: 'saved-template', templateId: 'tpl-b' });
    // 模板 B 未提供 memberSlots → 回退默认花名册，而不是保留模板 A 的花名册。
    expect(result.current.draft.memberSlots.map((slot) => slot.id)).toEqual(
      DEFAULT_FIXED_TEAM_MEMBER_SLOTS.map((slot) => slot.id),
    );
    expect(result.current.draft.optionalAgentIds).toEqual(['opt-b-1']);
    expect(result.current.draft.requiredRoleBindings).toEqual({
      ...FIXED_TEAM_CORE_ROLE_BINDINGS,
      executor: 'agent-b-executor',
    });
    expect(result.current.draft.defaultProvider).toBeNull();
    // 用户已填的标题 / 工作目录不被模板覆盖。
    expect(result.current.draft.title).toBe('我的会话');
    expect(result.current.draft.workingDirectory).toBe('/repo');
  });

  it('模板切回空白会重置模板字段，但保留标题 / 工作目录 / 工作区', () => {
    const { result } = renderHook(() =>
      useTeamSessionCreation({
        initialWorkingDirectory: '/repo',
        teamWorkspaceId: 'tw-1',
      }),
    );

    act(() => result.current.setTitle('保留标题'));
    act(() => result.current.applyTemplate(templateA));
    act(() => result.current.toggleOptionalAgent('extra-agent'));

    act(() => result.current.setSource({ kind: 'blank' }));

    expect(result.current.draft.source).toEqual({ kind: 'blank' });
    expect(result.current.draft.memberSlots.map((slot) => slot.id)).toEqual(
      DEFAULT_FIXED_TEAM_MEMBER_SLOTS.map((slot) => slot.id),
    );
    expect(result.current.draft.optionalAgentIds).toEqual([]);
    expect(result.current.draft.requiredRoleBindings).toEqual(FIXED_TEAM_CORE_ROLE_BINDINGS);
    expect(result.current.draft.defaultProvider).toBeNull();
    expect(result.current.draft.title).toBe('保留标题');
    expect(result.current.draft.workingDirectory).toBe('/repo');
    expect(result.current.draft.teamWorkspaceId).toBe('tw-1');
  });

  it('空白 → 模板 → 空白 再回到模板不会残留上一次的增援选择', () => {
    const { result } = renderHook(() => useTeamSessionCreation({ teamWorkspaceId: 'tw-1' }));

    act(() => result.current.applyTemplate(templateA));
    act(() => result.current.toggleOptionalAgent('extra-agent'));
    act(() => result.current.setSource({ kind: 'blank' }));
    act(() => result.current.applyTemplate(templateA));

    expect(result.current.draft.optionalAgentIds).toEqual(['opt-a-1', 'opt-a-2']);
    expect(result.current.draft.source).toEqual({ kind: 'saved-template', templateId: 'tpl-a' });
  });
});

describe('useTeamSessionCreation · 步骤跳转', () => {
  it('goToStep 可向前跳转并更新最大到达步骤，reset 回到起点', () => {
    const { result } = renderHook(() => useTeamSessionCreation({ teamWorkspaceId: 'tw-1' }));

    expect(result.current.step).toBe('source');
    expect(result.current.maxVisitedStepIndex).toBe(0);

    let moved = false;
    act(() => {
      moved = result.current.goToStep('review');
    });

    expect(moved).toBe(true);
    expect(result.current.step).toBe('review');
    expect(result.current.maxVisitedStepIndex).toBe(3);
    expect(result.current.canSubmit).toBe(true);

    act(() => result.current.reset());

    expect(result.current.step).toBe('source');
    expect(result.current.maxVisitedStepIndex).toBe(0);
  });

  it('nextStep 推进步骤并记录最大到达步骤，prevStep 可回退', () => {
    const { result } = renderHook(() => useTeamSessionCreation({ teamWorkspaceId: 'tw-1' }));

    act(() => {
      result.current.nextStep();
    });
    expect(result.current.step).toBe('required-roles');
    expect(result.current.maxVisitedStepIndex).toBe(1);

    act(() => {
      result.current.nextStep();
    });
    act(() => {
      result.current.nextStep();
    });
    act(() => {
      result.current.nextStep();
    });
    expect(result.current.step).toBe('review');
    expect(result.current.maxVisitedStepIndex).toBe(3);

    act(() => result.current.prevStep());
    expect(result.current.step).toBe('optional-members');
    expect(result.current.maxVisitedStepIndex).toBe(3);
  });
});
