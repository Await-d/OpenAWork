import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStudioController, getActiveStudioCount } from './studio-controller.js';
import { buildStudioAgents } from './studio-data.js';
import type { StudioAgent, StudioSceneTextures } from './types.js';
import type { AgentTeamsOfficeAgent } from '../../../data/team-runtime-types.js';

const textures: StudioSceneTextures = {
  metrics: [],
  bubbleTitle: '方案对齐中',
  bubbleSub: '1 工作 · 1 讨论',
  zzzTitle: 'RESTING · 充电中',
  core: {
    title: 'TEAM',
    runtimeLabel: '运行中',
    online: 1,
    total: 2,
    working: 1,
    discussing: 1,
    resting: 0,
    departments: [],
    tasks: { total: 0, todo: 0, doing: 0, review: 0, lanes: [], focus: null, active: [] },
  },
  whiteboard: {
    title: 'TEAM',
    badge: '运行中',
    notes: [],
    checks: [],
    chartLabel: 'ACTIVITY',
    chartValues: [],
  },
};

function agentsFixture(): StudioAgent[] {
  const source: AgentTeamsOfficeAgent[] = [
    {
      id: 'a1',
      label: '[L] 负责人',
      status: 'discussing',
      accent: 'var(--warning)',
      crown: true,
      note: '待处理 1 个审批',
      x: 0,
      y: 0,
    },
    {
      id: 'a2',
      label: '研究员A',
      status: 'working',
      accent: 'var(--accent)',
      note: '推进 2 个任务',
      x: 0,
      y: 0,
    },
  ];
  return buildStudioAgents({ officeAgents: source, runtimeStatus: 'running' });
}

function mountDom(): { root: HTMLDivElement; viewport: HTMLDivElement; tags: HTMLDivElement } {
  const root = document.createElement('div');
  const viewport = document.createElement('div');
  const tags = document.createElement('div');
  root.append(viewport, tags);
  document.body.appendChild(root);
  return { root, viewport, tags };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('createStudioController · 无 WebGL 回退', () => {
  it('没有 WebGL 上下文时进入回退卡片，参数 / 对比 / 选中接口仍可用', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const { root, viewport, tags } = mountDom();
    const onSelectAgent = vi.fn();
    const onFallback = vi.fn();
    const onParamsChange = vi.fn();
    const onComparingChange = vi.fn();
    const onCameraPresetChange = vi.fn();

    const controller = createStudioController({
      root,
      viewport,
      tagsRoot: tags,
      agents: agentsFixture(),
      textures,
      selectedAgentId: 'a1',
      params: { autoOrbit: false },
      callbacks: {
        onSelectAgent,
        onCameraPresetChange,
        onParamsChange,
        onComparingChange,
        onPerf: vi.fn(),
        onFallback,
        onToast: vi.fn(),
      },
    });

    expect(onFallback).toHaveBeenCalledWith(
      expect.objectContaining({ title: '无法初始化 WebGL 1', loading: false }),
    );
    expect(controller.getCapabilities()).toBeNull();
    expect(getActiveStudioCount()).toBe(0);
    expect(viewport.querySelector('canvas.team-studio__canvas')).not.toBeNull();
    // 场景主题已解析并写入画布容器兜底背景变量（浅色兜底 / 深色夜间工作室）。
    expect(root.style.getPropertyValue('--ts-scene-bg')).not.toBe('');
    expect(tags.querySelectorAll('.team-studio__tag')).toHaveLength(2);
    // 工作态标签带 is-working 与显式「工作中」徽标；非工作态不显示。
    const workingTag = tags.querySelector('.team-studio__tag[data-agent="a2"]');
    expect(workingTag?.classList.contains('is-working')).toBe(true);
    expect(workingTag?.querySelector('.team-studio__tag-status')?.textContent).toBe('工作中');
    expect(
      tags.querySelector('.team-studio__tag[data-agent="a1"]')?.classList.contains('is-working'),
    ).toBe(false);

    const next = controller.setParams({ exposure: 99, fxaa: false });
    expect(next.exposure).toBe(1.8);
    expect(next.fxaa).toBe(false);
    expect(onParamsChange).toHaveBeenLastCalledWith(expect.objectContaining({ exposure: 1.8 }), {
      reason: 'api',
      keys: ['exposure', 'fxaa'],
    });

    expect(controller.setComparing(true)).toBe(true);
    expect(onComparingChange).toHaveBeenLastCalledWith(true);

    controller.setSelected('a2', { focus: true });
    expect(onSelectAgent).toHaveBeenLastCalledWith('a2');

    controller.setAgents(agentsFixture());
    expect(tags.querySelectorAll('.team-studio__tag')).toHaveLength(2);

    const reset = controller.resetParams();
    expect(onParamsChange).toHaveBeenLastCalledWith(expect.objectContaining({ exposure: 1 }), {
      reason: 'reset',
      keys: expect.arrayContaining(['exposure', 'fxaa']),
    });
    expect(reset.exposure).toBe(1);
    expect(reset.fxaa).toBe(true);
    expect(reset.quality).toBe('balanced');

    expect(controller.getPasses()).toHaveLength(9);
    expect(controller.getState().agents).toHaveLength(2);

    controller.destroy();
    expect(viewport.querySelector('canvas')).toBeNull();
    expect(tags.querySelectorAll('.team-studio__tag')).toHaveLength(0);
  });
});

describe('createStudioController · 标签抗闪动', () => {
  it('内容未变或仅实时动作 / 最新对话变化时不重建标签 DOM，仅原地更新文本；改名才重建', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const { root, viewport, tags } = mountDom();
    const initial = agentsFixture();
    const controller = createStudioController({
      root,
      viewport,
      tagsRoot: tags,
      agents: initial,
      textures,
      selectedAgentId: null,
      params: { autoOrbit: false },
      callbacks: {
        onSelectAgent: vi.fn(),
        onCameraPresetChange: vi.fn(),
        onParamsChange: vi.fn(),
        onComparingChange: vi.fn(),
        onPerf: vi.fn(),
        onFallback: vi.fn(),
        onToast: vi.fn(),
      },
    });
    const tagBefore = tags.querySelector('.team-studio__tag[data-agent="a1"]') as HTMLButtonElement;
    const deptBefore = tags.querySelector('.team-studio__dept-tag[data-department="pm1"]');
    expect(tagBefore).not.toBeNull();

    // 1) 轮询返回相同内容的新数组：不重建标签（保持同一 DOM 节点）。
    controller.setAgents(agentsFixture());
    expect(tags.querySelector('.team-studio__tag[data-agent="a1"]')).toBe(tagBefore);

    // 2) 仅实时动作 / 最新对话变化：不重建标签与部门标签，只原地更新文本与流式态。
    controller.setAgents(
      initial.map((agent) =>
        agent.id === 'a1'
          ? {
              ...agent,
              action: '草拟计划',
              latestMessage: '正在梳理需求',
              latestMessageStreaming: true,
            }
          : agent,
      ),
    );
    const tagAfter = tags.querySelector('.team-studio__tag[data-agent="a1"]') as HTMLButtonElement;
    expect(tagAfter).toBe(tagBefore);
    expect(tagAfter.querySelector('.team-studio__tag-action')?.textContent).toBe('草拟计划');
    expect(tagAfter.querySelector('.team-studio__tag-msg')?.textContent).toBe(
      '正在输入 · 正在梳理需求',
    );
    expect(tagAfter.classList.contains('is-streaming')).toBe(true);
    expect(tags.querySelector('.team-studio__dept-tag[data-department="pm1"]')).toBe(deptBefore);

    // 3) 成员改名（结构变化）：重建标签并展示新名称。
    controller.setAgents(
      initial.map((agent) => (agent.id === 'a1' ? { ...agent, name: '新负责人' } : agent)),
    );
    const renamed = tags.querySelector('.team-studio__tag[data-agent="a1"]') as HTMLButtonElement;
    expect(renamed).not.toBe(tagBefore);
    expect(renamed.querySelector('.team-studio__tag-name')?.textContent).toBe('新负责人');
    controller.destroy();
  });

  it('triggerHandoff：来源与目标部门标签脉冲；reception 无部门标签时不报错', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const { root, viewport, tags } = mountDom();
    const controller = createStudioController({
      root,
      viewport,
      tagsRoot: tags,
      agents: agentsFixture(),
      textures,
      selectedAgentId: null,
      params: { autoOrbit: false },
      callbacks: {
        onSelectAgent: vi.fn(),
        onCameraPresetChange: vi.fn(),
        onParamsChange: vi.fn(),
        onComparingChange: vi.fn(),
        onPerf: vi.fn(),
        onFallback: vi.fn(),
        onToast: vi.fn(),
      },
    });
    controller.triggerHandoff({ fromLayer: 'pm1', toLayer: 'pm2', kind: 'dispatch' });
    expect(
      tags
        .querySelector('.team-studio__dept-tag[data-department="pm1"]')
        ?.classList.contains('is-pulse'),
    ).toBe(true);
    expect(
      tags
        .querySelector('.team-studio__dept-tag[data-department="pm2"]')
        ?.classList.contains('is-pulse'),
    ).toBe(true);
    expect(
      tags
        .querySelector('.team-studio__dept-tag[data-department="executor"]')
        ?.classList.contains('is-pulse'),
    ).toBe(false);

    controller.triggerHandoff({ fromLayer: 'reception', toLayer: 'pm1', kind: 'return' });
    expect(
      tags
        .querySelector('.team-studio__dept-tag[data-department="pm1"]')
        ?.classList.contains('is-pulse'),
    ).toBe(true);
    controller.destroy();
  });
});
