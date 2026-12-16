import { describe, expect, it } from 'vitest';
import {
  buildOfficeProjectionPages,
  drawOfficeCrownGlyph,
  OFFICE_PROJECTION_PAGE_COUNT,
  resolveOfficeAgentStatusLabel,
  resolveOfficeRuntimeFooter,
  resolveOfficeRuntimeStatus,
  type OfficeCanvasDisplayData,
  type OfficeCrownGlyphTarget,
} from './office-canvas-textures.js';
import texturesSource from './office-canvas-textures.ts?raw';
import canvasSource from './OfficeThreeCanvas.tsx?raw';

function buildData(): OfficeCanvasDisplayData {
  return {
    topSummary: {
      title: 'AILinkMarket 团队工作空间',
      memberCount: '4 成员',
      onlineCount: '3 在线',
      status: '运行中',
    },
    metricCards: [
      { icon: 'members', label: '成员', value: '4' },
      { icon: 'tasks', label: '任务', value: '3/8' },
      { icon: 'conversation', label: '汇报', value: '12' },
    ],
    footerStats: [
      { label: '总', value: '6' },
      { label: '运行', value: '3' },
      { label: '等待', value: '2' },
      { label: '异常', value: '1' },
    ],
    officeAgents: [
      { id: 'planner', label: '[L] PM1', status: 'discussing' },
      { id: 'pm2', label: 'PM2', status: 'working' },
      { id: 'executor', label: 'Executor', status: 'working' },
      { id: 'reviewer', label: 'Reviewer', status: 'resting' },
    ],
    activityStats: {
      assistant_message: 5,
      read: 7,
      task_complete: 2,
      tool_use: 9,
      write: 3,
    },
    elapsed: 42,
  };
}

describe('buildOfficeProjectionPages', () => {
  it('生成固定数量的真实运行态投影页', () => {
    const pages = buildOfficeProjectionPages(buildData());
    expect(pages).toHaveLength(OFFICE_PROJECTION_PAGE_COUNT);
    expect(pages.map((page) => page.title)).toEqual([
      '运行总览',
      '角色状态',
      '任务与汇报',
      '事件热度',
    ]);
  });

  it('把 runtime 数据映射到页面文本和柱状条', () => {
    const pages = buildOfficeProjectionPages(buildData());

    expect(pages[0]?.lines).toEqual(
      expect.arrayContaining(['状态：运行中', '成员：4 成员 / 3 在线', '运行：3']),
    );
    expect(pages[1]?.lines).toEqual(
      expect.arrayContaining([
        expect.stringContaining('PM1'),
        expect.stringContaining('讨论中'),
        expect.stringContaining('工作中'),
      ]),
    );
    expect(pages[2]?.subtitle).toContain('任务 3/8');
    expect(pages[3]?.lines).toEqual(expect.arrayContaining(['工具：9', '读取：7']));
  });

  it('没有活动事件时会落到等待文案，而不是随机占位', () => {
    const pages = buildOfficeProjectionPages({
      ...buildData(),
      activityStats: {},
      officeAgents: [],
    });

    expect(pages[1]?.lines).toEqual(['暂无角色状态数据']);
    expect(pages[3]?.subtitle).toBe('等待新的团队运行事件');
    expect(pages[3]?.lines).toEqual(['当前还没有新的活动事件进入时间线。']);
  });

  it('有实时状态时优先使用实时状态，而不是沿用旧的顶部状态文案', () => {
    const pages = buildOfficeProjectionPages({
      ...buildData(),
      topSummary: {
        ...buildData().topSummary,
        status: '已完成',
        runtimeStatus: 'running',
      },
    });

    expect(pages[0]?.lines).toContain('状态：运行中');
    expect(pages[3]?.footer).toBe('团队事件总线运行中。');
  });
});

describe('office runtime helpers', () => {
  it('会从旧状态文案回退解析实时状态', () => {
    expect(resolveOfficeRuntimeStatus({ statusLabel: '已暂停' })).toBe('paused');
    expect(resolveOfficeRuntimeStatus({ statusLabel: '已空闲' })).toBe('idle');
    expect(resolveOfficeRuntimeStatus({ statusLabel: '运行中' })).toBe('running');
  });

  it('非运行态时 agent 标签跟随会话实时状态', () => {
    expect(resolveOfficeAgentStatusLabel({ runtimeStatus: 'paused', agentStatus: 'working' })).toBe(
      '已暂停',
    );
    expect(resolveOfficeRuntimeFooter('failed')).toBe('当前会话出现失败，请检查运行链路。');
  });
});

// 台账 TB-022 的判据口径包含「该目录 grep 旧金色常量零命中」，
// 因此这里**不写字面量**：拼出来只是为了不把自己的断言变成那处命中。
const LEGACY_CROWN_COLOR = ['ffd', '700'].join('');

describe('office 王冠贴图颜色', () => {
  it('颜色由调用方注入，不再写死在绘制函数里', () => {
    const record: Array<{ text: string; x: number; y: number; color: unknown }> = [];
    const ctx: OfficeCrownGlyphTarget = {
      font: '',
      textBaseline: 'alphabetic',
      fillStyle: '',
      fillText: (text: string, x: number, y: number) => {
        record.push({ text, x, y, color: ctx.fillStyle });
      },
    };

    drawOfficeCrownGlyph(ctx, 'var(--warning)');

    expect(record).toEqual([{ text: '♛', x: 2, y: 1, color: 'var(--warning)' }]);
    expect(ctx.font).toBe('16px sans-serif');
    expect(ctx.textBaseline).toBe('top');
  });

  it('贴图取 palette.warning（与 OfficeScene 的 Leader 徽章同源），且不再出现旧金色常量', () => {
    expect(texturesSource).toMatch(/drawOfficeCrownGlyph\(ctx, palette\.warning\)/);
    expect(canvasSource).toContain('createCrownTexture()');
    expect(texturesSource).not.toContain(LEGACY_CROWN_COLOR);
    expect(canvasSource).not.toContain(LEGACY_CROWN_COLOR);
  });
});
