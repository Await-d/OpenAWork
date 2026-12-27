// @vitest-environment jsdom

import type { AgentTeamsWorkflowTemplateCard } from '../../data/team-runtime-types.js';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewTeamSessionTemplatePicker } from './new-team-session-template-picker.js';

const STORAGE_KEY = 'team.templatePrefs.v1';

function makeTemplate(
  overrides: Partial<AgentTeamsWorkflowTemplateCard> & { id: string; name: string },
): AgentTeamsWorkflowTemplateCard {
  return {
    description: '',
    category: 'team-playbook',
    nodes: [],
    edges: [],
    groupId: 'user-templates',
    groupTitle: '我的模板',
    groupPriority: 3,
    ...overrides,
  };
}

const researchTemplate = makeTemplate({
  id: 'tpl-research',
  name: '研究模板',
  description: '深度调研与资料整理',
  metaLine: '重点：调研 · 增援：Atlas',
  groupId: 'recommended-templates',
  groupTitle: '推荐模板',
  groupPriority: 1,
  metadata: {
    teamTemplate: {
      defaultProvider: 'anthropic',
      defaultBindings: {
        planner: 'agent-planner',
        reviewer: { agentId: 'agent-reviewer' },
      },
      optionalAgentIds: ['atlas'],
      memberSlots: [
        {
          id: 'pm1-product-planner',
          layer: 'pm1',
          specialty: 'product-planning',
          displayName: '产品规划师',
          personaKey: 'pm1:product-planning',
          toolsets: ['read'],
          required: true,
        },
        {
          id: 'executor-frontend',
          layer: 'executor',
          specialty: 'frontend',
          displayName: '前端开发者',
          personaKey: 'executor:frontend',
          toolsets: ['read', 'write'],
          required: true,
        },
        {
          id: 'executor-backend',
          layer: 'executor',
          specialty: 'backend',
          displayName: '后端开发者',
          personaKey: 'executor:backend',
          toolsets: ['read', 'write'],
          required: true,
        },
      ],
    },
  },
});

const devTemplate = makeTemplate({
  id: 'tpl-dev',
  name: '开发模板',
  description: '代码交付闭环',
  metaLine: '适用：日常迭代',
});

const gptTemplate = makeTemplate({
  id: 'tpl-gpt',
  name: 'GPT Team',
  description: 'OpenAI 协作团队',
  metaLine: '适用：国际化',
});

const plainTemplate = makeTemplate({
  id: 'tpl-plain',
  name: '空白模板',
  description: '无偏好记录',
});

const extraTemplate = makeTemplate({
  id: 'tpl-extra',
  name: '高频模板',
  description: '使用次数较多',
});

const templates = [researchTemplate, devTemplate, gptTemplate, plainTemplate, extraTemplate];

function renderPicker(overrides: Partial<Parameters<typeof NewTeamSessionTemplatePicker>[0]> = {}) {
  const onSelectTemplate = vi.fn();
  const onQuickCreate = vi.fn();
  render(
    <NewTeamSessionTemplatePicker
      templates={templates}
      refreshing={false}
      selectedTemplateId={null}
      agentLabelById={new Map([['agent-reviewer', 'Reviewer']])}
      onSelectTemplate={onSelectTemplate}
      onQuickCreate={onQuickCreate}
      {...overrides}
    />,
  );
  return { onSelectTemplate, onQuickCreate };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('NewTeamSessionTemplatePicker · 搜索', () => {
  it('按名称过滤且不区分大小写', () => {
    renderPicker();

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索模板' }), {
      target: { value: 'gpt team' },
    });

    expect(document.querySelector('[data-template-id="tpl-gpt"]')).not.toBeNull();
    expect(document.querySelector('[data-template-id="tpl-research"]')).toBeNull();
    expect(document.querySelector('[data-template-id="tpl-dev"]')).toBeNull();
  });

  it('按描述与 metaLine 过滤', () => {
    renderPicker();
    const input = screen.getByRole('searchbox', { name: '搜索模板' });

    fireEvent.change(input, { target: { value: '代码交付' } });
    expect(document.querySelector('[data-template-id="tpl-dev"]')).not.toBeNull();
    expect(document.querySelector('[data-template-id="tpl-gpt"]')).toBeNull();

    fireEvent.change(input, { target: { value: '重点：调研' } });
    expect(document.querySelector('[data-template-id="tpl-research"]')).not.toBeNull();
    expect(document.querySelector('[data-template-id="tpl-dev"]')).toBeNull();
  });

  it('无匹配时展示空态并可清除搜索', () => {
    renderPicker();
    const input = screen.getByRole('searchbox', { name: '搜索模板' });

    fireEvent.change(input, { target: { value: '不存在的模板' } });
    expect(screen.getByText(/没有匹配「不存在的模板」的模板/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(document.querySelector('[data-template-id="tpl-research"]')).not.toBeNull();
  });
});

describe('NewTeamSessionTemplatePicker · 模板偏好', () => {
  it('收藏置顶、常用模板次之，并展示偏好标记与使用次数', () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        favorites: ['tpl-dev'],
        recent: { 'tpl-research': 2000, 'tpl-gpt': 1000 },
        usage: { 'tpl-research': 4, 'tpl-gpt': 2, 'tpl-dev': 1, 'tpl-extra': 7 },
      }),
    );

    renderPicker();

    // 分组标题：收藏 → 常用模板 → 我的模板
    expect(screen.getByText('收藏')).toBeTruthy();
    expect(screen.getByText('常用模板')).toBeTruthy();
    expect(screen.getByText('我的模板')).toBeTruthy();

    const text = document.body.textContent ?? '';
    expect(text.indexOf('开发模板')).toBeLessThan(text.indexOf('研究模板'));
    // 常用模板组内按使用次数排序：高频模板（7 次）先于研究（4 次）与 GPT（2 次）。
    expect(text.indexOf('高频模板')).toBeLessThan(text.indexOf('研究模板'));
    expect(text.indexOf('研究模板')).toBeLessThan(text.indexOf('GPT Team'));
    expect(text.indexOf('GPT Team')).toBeLessThan(text.indexOf('空白模板'));

    // 使用次数多的模板（7 次）即使不在最近使用里，也排在最近用过的模板之前。
    const extraCard = document.querySelector('[data-template-id="tpl-extra"]') as HTMLElement;
    const researchCard = document.querySelector('[data-template-id="tpl-research"]') as HTMLElement;
    expect(
      extraCard.compareDocumentPosition(researchCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const devCard = document.querySelector('[data-template-id="tpl-dev"]') as HTMLElement;
    expect(within(devCard).getByText('★ 收藏')).toBeTruthy();
    expect(within(devCard).getByText('使用 1 次')).toBeTruthy();

    expect(within(researchCard).getByText('最近使用')).toBeTruthy();
    expect(within(researchCard).getByText('使用 4 次')).toBeTruthy();

    const plainCard = document.querySelector('[data-template-id="tpl-plain"]') as HTMLElement;
    expect(within(plainCard).queryByText(/使用 \d+ 次/)).toBeNull();
  });
});

describe('NewTeamSessionTemplatePicker · 花名册预览', () => {
  it('展开卡片可查看按 layer 分组的花名册、成员数与 defaultBindings 映射', () => {
    renderPicker();

    const card = document.querySelector('[data-template-id="tpl-research"]') as HTMLElement;
    expect(within(card).queryByText(/花名册（3 人/)).toBeNull();

    fireEvent.click(within(card).getByRole('button', { name: '查看花名册与绑定' }));

    expect(within(card).getByText(/花名册（3 人/)).toBeTruthy();
    expect(within(card).getByText('规划层 · 1 人')).toBeTruthy();
    expect(within(card).getByText('执行层 · 2 人')).toBeTruthy();
    expect(within(card).getByText('产品规划师')).toBeTruthy();
    expect(within(card).getByText('前端开发者')).toBeTruthy();
    expect(within(card).getByText('后端开发者')).toBeTruthy();
    expect(within(card).getByText(/planner → agent-planner/)).toBeTruthy();
    expect(within(card).getByText(/reviewer → agent-reviewer/)).toBeTruthy();
    expect(within(card).getByText(/额外增援：atlas/)).toBeTruthy();

    fireEvent.click(within(card).getByRole('button', { name: '收起花名册与绑定' }));
    expect(within(card).queryByText(/花名册（3 人/)).toBeNull();
  });

  it('模板未提供 memberSlots 时预览默认花名册', () => {
    renderPicker();

    const card = document.querySelector('[data-template-id="tpl-dev"]') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '查看花名册与绑定' }));

    expect(within(card).getByText(/模板未指定，使用默认花名册/)).toBeTruthy();
    expect(within(card).getByText('未覆盖默认绑定，沿用系统固定核心角色。')).toBeTruthy();
  });
});

describe('NewTeamSessionTemplatePicker · 快捷操作', () => {
  it('点击卡片主体触发模板选中，点击「用此模板创建」触发快捷创建', () => {
    const { onSelectTemplate, onQuickCreate } = renderPicker();

    const devCard = document.querySelector('[data-template-id="tpl-dev"]') as HTMLElement;
    fireEvent.click(within(devCard).getByRole('button', { name: /开发模板/ }));
    expect(onSelectTemplate).toHaveBeenCalledWith(expect.objectContaining({ id: 'tpl-dev' }));

    fireEvent.click(within(devCard).getByRole('button', { name: '用此模板创建' }));
    expect(onQuickCreate).toHaveBeenCalledWith(expect.objectContaining({ id: 'tpl-dev' }));
  });
});
