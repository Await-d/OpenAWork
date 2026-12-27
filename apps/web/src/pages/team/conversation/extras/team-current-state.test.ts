import { describe, expect, it } from 'vitest';
import type { HandoffEntry, LayerNode } from '../../../../stores/team/team-events.js';
import {
  buildTeamCurrentState,
  collectTeamScopedHandoffs,
  humanizeTeamFailureReason,
  isTeamCurrentStateBlocked,
  TEAM_CURRENT_STATE_STALL_THRESHOLD_MS,
  type BuildTeamCurrentStateInput,
  type TeamCurrentState,
  type TeamCurrentStateHandoffSnapshot,
} from './team-current-state.js';

function snapshot(
  overrides: Partial<TeamCurrentStateHandoffSnapshot> = {},
): TeamCurrentStateHandoffSnapshot {
  return { toRoleLayer: 'pm1', state: 'running', updatedAt: 1_000, ...overrides };
}

function baseInput(
  overrides: Partial<BuildTeamCurrentStateInput> = {},
): BuildTeamCurrentStateInput {
  return {
    activeLayer: null,
    currentLayer: 'reception',
    handoffs: [],
    lastActivityAgoMs: 1_000,
    pendingClarificationCount: 0,
    pendingPermissionCount: 0,
    phase: 'idle',
    waitingAllowed: false,
    ...overrides,
  };
}

function state(overrides: Partial<TeamCurrentState> = {}): TeamCurrentState {
  return {
    tone: 'failed',
    headline: '失败',
    stageCount: 6,
    stages: [],
    pendingClarificationCount: 0,
    ...overrides,
  };
}

function node(
  sessionId: string,
  parentSessionId: string | null,
): Pick<LayerNode, 'sessionId' | 'parentSessionId'> {
  return { sessionId, parentSessionId };
}

describe('humanizeTeamFailureReason', () => {
  it('去掉内部错误码前缀与「需要用户介入」标记', () => {
    expect(humanizeTeamFailureReason('planning-generation-failed: 生成超时；需要用户介入')).toBe(
      '生成超时',
    );
  });

  it('普通原因原样保留；空白与 null 返回 null', () => {
    expect(humanizeTeamFailureReason('模型调用超时')).toBe('模型调用超时');
    expect(humanizeTeamFailureReason('T005 任务标题不符合格式')).toBe('T005 任务标题不符合格式');
    expect(humanizeTeamFailureReason('   ')).toBeNull();
    expect(humanizeTeamFailureReason(null)).toBeNull();
  });
});

describe('isTeamCurrentStateBlocked', () => {
  it('只有失败 / 等待用户 / 停滞算卡点', () => {
    expect(isTeamCurrentStateBlocked(state({ tone: 'failed' }))).toBe(true);
    expect(isTeamCurrentStateBlocked(state({ tone: 'waiting' }))).toBe(true);
    expect(isTeamCurrentStateBlocked(state({ tone: 'stalled' }))).toBe(true);
    expect(isTeamCurrentStateBlocked(state({ tone: 'running' }))).toBe(false);
    expect(isTeamCurrentStateBlocked(state({ tone: 'completed' }))).toBe(false);
    expect(isTeamCurrentStateBlocked(state({ tone: 'idle' }))).toBe(false);
    expect(isTeamCurrentStateBlocked(null)).toBe(false);
    expect(isTeamCurrentStateBlocked(undefined)).toBe(false);
  });
});

describe('collectTeamScopedHandoffs', () => {
  it('按 layerNodes 父子关系收集当前会话子树内的 handoff', () => {
    const layerNodes = new Map<string, Pick<LayerNode, 'sessionId' | 'parentSessionId'>>([
      ['root', node('root', null)],
      ['c1', node('c1', 'root')],
      ['c2', node('c2', 'c1')],
    ]);
    const handoffs: Array<Pick<HandoffEntry, 'fromSessionId' | 'sessionId' | 'toSessionId'>> = [
      { fromSessionId: 'root', toSessionId: 'c1', sessionId: 'root' },
      { fromSessionId: 'c1', toSessionId: 'c2', sessionId: 'c1' },
      { fromSessionId: 'x', toSessionId: 'y', sessionId: 'x' },
    ];

    const scoped = collectTeamScopedHandoffs({ handoffs, layerNodes, sessionId: 'root' });
    expect(scoped).toHaveLength(2);
    expect(scoped[0]).toBe(handoffs[0]);
    expect(scoped[1]).toBe(handoffs[1]);
  });

  it('层级节点尚未 hydrate 时用 handoff 端点做传递闭包扩展', () => {
    const handoffs: Array<Pick<HandoffEntry, 'fromSessionId' | 'sessionId' | 'toSessionId'>> = [
      { fromSessionId: 'root', toSessionId: 'c1' },
      { fromSessionId: 'c1', toSessionId: 'c2' },
      { fromSessionId: 'x', toSessionId: 'y' },
    ];

    const scoped = collectTeamScopedHandoffs({
      handoffs,
      layerNodes: new Map(),
      sessionId: 'root',
    });
    expect(scoped).toHaveLength(2);
    expect(scoped).toContain(handoffs[0]);
    expect(scoped).toContain(handoffs[1]);
  });

  it('缺少 sessionId 时不做作用域过滤', () => {
    const handoffs = [{ fromSessionId: 'x', toSessionId: 'y' }];
    expect(collectTeamScopedHandoffs({ handoffs, layerNodes: new Map(), sessionId: null })).toEqual(
      handoffs,
    );
  });
});

describe('buildTeamCurrentState', () => {
  it('运行正常 / 已完成 / 空闲时返回 null（顶部继续用运行横幅）', () => {
    expect(
      buildTeamCurrentState(
        baseInput({
          phase: 'working',
          activeLayer: 'pm1',
          handoffs: [snapshot({ toRoleLayer: 'pm1', state: 'running' })],
        }),
      ),
    ).toBeNull();
    expect(buildTeamCurrentState(baseInput({ phase: 'completed' }))).toBeNull();
    expect(buildTeamCurrentState(baseInput({ phase: 'idle' }))).toBeNull();
  });

  it('存在未处置失败 handoff 时给出失败卡：层级 / 人性化原因 / 重试次数 / 阶段进度', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'working',
        activeLayer: 'pm1',
        handoffs: [
          snapshot({
            toRoleLayer: 'pm1',
            state: 'failed',
            failureReason: 'planning-generation-failed: 生成超时；需要用户介入',
            retryCount: 2,
            updatedAt: 2_000,
          }),
        ],
      }),
    );

    expect(state?.tone).toBe('failed');
    expect(state?.headline).toBe('规划层任务执行失败');
    expect(state?.reason).toBe('生成超时');
    expect(state?.note).toBe('已重试 2 次');
    expect(state?.stageIndex).toBe(2);
    expect(state?.stageCount).toBe(6);
    expect(state?.stages.find((stage) => stage.layer === 'pm1')?.status).toBe('failed');
  });

  it('reviewDispositionHandled 的失败不计入卡点', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'working',
        activeLayer: 'pm1',
        handoffs: [
          snapshot({
            toRoleLayer: 'pm1',
            state: 'failed',
            failureReason: '已处理',
            reviewDispositionHandled: true,
          }),
        ],
      }),
    );
    expect(state).toBeNull();
  });

  it('仅存在已确认处置的失败 handoff 时，即使 phase=failed 也不显示卡点', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'failed',
        activeLayer: 'pm1',
        handoffs: [
          snapshot({
            toRoleLayer: 'pm1',
            state: 'failed',
            failureReason: '已处理',
            reviewDispositionHandled: true,
          }),
        ],
      }),
    );
    expect(state).toBeNull();
  });

  it('新一轮活跃 handoff 开始后，上一轮遗留的失败不再算当前卡点', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'working',
        activeLayer: 'pm1',
        handoffs: [
          snapshot({
            toRoleLayer: 'pm1',
            state: 'failed',
            failureReason: 'planning-generation-failed: 生成超时；需要用户介入',
            updatedAt: 1_000,
          }),
          snapshot({ toRoleLayer: 'pm1', state: 'pending', updatedAt: 2_000 }),
        ],
      }),
    );
    expect(state).toBeNull();
  });

  it('活跃 handoff 之后发生的新失败仍然显示失败卡', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'working',
        activeLayer: 'pm1',
        handoffs: [
          snapshot({ toRoleLayer: 'pm1', state: 'running', updatedAt: 1_000 }),
          snapshot({
            toRoleLayer: 'pm1',
            state: 'failed',
            failureReason: 'planning-generation-failed: 生成超时；需要用户介入',
            updatedAt: 2_000,
          }),
        ],
      }),
    );
    expect(state?.tone).toBe('failed');
  });

  it('全局 phase=failed 但当前会话已有活跃 handoff 时不误报失败', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'failed',
        activeLayer: 'pm1',
        handoffs: [snapshot({ toRoleLayer: 'pm1', state: 'pending', updatedAt: 2_000 })],
      }),
    );
    expect(state).toBeNull();
  });

  it('等待澄清时给出等待卡并标记当前阶段为 waiting', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'working',
        activeLayer: 'pm2',
        pendingClarificationCount: 2,
        handoffs: [
          snapshot({ toRoleLayer: 'pm1', state: 'completed', updatedAt: 1_000 }),
          snapshot({ toRoleLayer: 'pm2', state: 'running', updatedAt: 2_000 }),
        ],
      }),
    );

    expect(state?.tone).toBe('waiting');
    expect(state?.headline).toBe('等待你回答澄清');
    expect(state?.pendingClarificationCount).toBe(2);
    expect(state?.stageIndex).toBe(3);
    expect(state?.stages.find((stage) => stage.layer === 'pm1')?.status).toBe('done');
    expect(state?.stages.find((stage) => stage.layer === 'pm2')?.status).toBe('waiting');
  });

  it('等待权限审批时也给出等待卡', () => {
    const state = buildTeamCurrentState(
      baseInput({ phase: 'working', activeLayer: 'executor', pendingPermissionCount: 1 }),
    );
    expect(state?.tone).toBe('waiting');
    expect(state?.headline).toBe('等待你处理权限审批');
  });

  it('等待澄清时展示问题预览 / 来源层 / 内联面板指引，并把等待阶段落到发起层', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'working',
        currentLayer: 'reception',
        pendingClarificationCount: 2,
        pendingClarification: {
          question: '导出格式选哪个？',
          sourceLayer: 'pm1',
          awaitingConfirmation: false,
        },
      }),
    );

    expect(state?.tone).toBe('waiting');
    expect(state?.headline).toBe('等待你回答澄清');
    expect(state?.note).toBe('规划层需要你的补充信息');
    expect(state?.reason).toBe('「导出格式选哪个？」等 2 项待回答');
    expect(state?.nextStep).toBe(
      '在输入框上方「需要你回答」面板选择答案即可，提交后团队会自动继续。',
    );
    expect(state?.stageIndex).toBe(2);
    expect(state?.stages.find((stage) => stage.layer === 'pm1')?.status).toBe('waiting');
    expect(state?.stages.find((stage) => stage.layer === 'reception')?.status).toBe('pending');
  });

  it('确认轮等待卡切换为确认语义：标题 / 提示 / 下一步都指向确认面板', () => {
    const state = buildTeamCurrentState(
      baseInput({
        phase: 'working',
        pendingClarificationCount: 1,
        pendingClarification: {
          question: '以上共识是否确认？确认后才进入执行。',
          sourceLayer: 'pm1',
          awaitingConfirmation: true,
        },
      }),
    );

    expect(state?.headline).toBe('等待你确认共识');
    expect(state?.note).toBe('规划层需要你的确认');
    expect(state?.reason).toBe('「以上共识是否确认？确认后才进入执行。」');
    expect(state?.nextStep).toBe('在输入框上方「需要你确认」面板点击「确认」或「需修改」。');
    expect(state?.pendingClarification?.awaitingConfirmation).toBe(true);
  });

  it('运行中长时间无活动判为停滞；低于阈值或允许等待时不判停滞', () => {
    const stalled = buildTeamCurrentState(
      baseInput({
        phase: 'working',
        activeLayer: 'executor',
        lastActivityAgoMs: TEAM_CURRENT_STATE_STALL_THRESHOLD_MS,
      }),
    );
    expect(stalled?.tone).toBe('stalled');
    expect(stalled?.headline).toBe('执行层长时间没有新进展');
    expect(stalled?.reason).toContain('5 分钟');

    expect(
      buildTeamCurrentState(
        baseInput({
          phase: 'working',
          activeLayer: 'executor',
          lastActivityAgoMs: TEAM_CURRENT_STATE_STALL_THRESHOLD_MS - 1,
        }),
      ),
    ).toBeNull();
    expect(
      buildTeamCurrentState(
        baseInput({
          phase: 'working',
          activeLayer: 'executor',
          lastActivityAgoMs: TEAM_CURRENT_STATE_STALL_THRESHOLD_MS,
          waitingAllowed: true,
        }),
      ),
    ).toBeNull();
  });

  it('整体 phase=failed 但没有 handoff 时仍给出失败卡', () => {
    const state = buildTeamCurrentState(baseInput({ phase: 'failed', currentLayer: null }));
    expect(state?.tone).toBe('failed');
    expect(state?.headline).toBe('接待层任务执行失败');
    expect(state?.reason).toBe('任务执行未能完成，请查看任务与评审详情。');
  });
});
