import { describe, expect, it } from 'vitest';
import {
  hasGatewayAdvancedRound,
  haveAllToolResultsLanded,
  resolveNextRoundIndex,
  shouldStartNewRound,
} from './stream-round-boundary.js';

describe('hasGatewayAdvancedRound', () => {
  it('网关回报的轮次达到当前累积轮次时判定为已推进', () => {
    expect(hasGatewayAdvancedRound({ currentRoundIndex: 2, lastCompletedRound: 2 })).toBe(true);
    expect(hasGatewayAdvancedRound({ currentRoundIndex: 2, lastCompletedRound: 3 })).toBe(true);
  });

  it('usage 未知或落后于当前轮次时不算推进', () => {
    expect(hasGatewayAdvancedRound({ currentRoundIndex: 2, lastCompletedRound: null })).toBe(false);
    expect(hasGatewayAdvancedRound({ currentRoundIndex: 3, lastCompletedRound: 2 })).toBe(false);
  });
});

describe('haveAllToolResultsLanded', () => {
  it('没有工具调用时不构成边界证据', () => {
    expect(haveAllToolResultsLanded([])).toBe(false);
  });

  it('任一工具仍在流式输出（无 tool_result）就不算全落定', () => {
    expect(haveAllToolResultsLanded([{ status: 'streaming' }, { status: 'streaming' }])).toBe(
      false,
    );
    expect(haveAllToolResultsLanded([{ status: 'completed' }, { status: 'streaming' }])).toBe(
      false,
    );
  });

  it('暂停等待审批与执行失败都算已落定的工具结果', () => {
    expect(haveAllToolResultsLanded([{ status: 'paused' }])).toBe(true);
    expect(haveAllToolResultsLanded([{ status: 'error' }])).toBe(true);
    expect(haveAllToolResultsLanded([{ status: 'completed' }, { status: 'paused' }])).toBe(true);
  });

  it('缺少 status 的工具条目不算已落定', () => {
    expect(haveAllToolResultsLanded([{}])).toBe(false);
    expect(haveAllToolResultsLanded([{ status: 'completed' }, {}])).toBe(false);
  });
});

describe('shouldStartNewRound', () => {
  it('网关已回报当前轮完成时（即便没有任何工具）也要开新一轮', () => {
    expect(
      shouldStartNewRound({
        currentRoundIndex: 1,
        lastCompletedRound: 1,
        toolCalls: [],
      }),
    ).toBe(true);
  });

  it('网关回报的轮次落后于当前累积轮次时不切轮', () => {
    expect(
      shouldStartNewRound({
        currentRoundIndex: 3,
        lastCompletedRound: 2,
        toolCalls: [],
      }),
    ).toBe(false);
  });

  it('usage 不可用时回落到工具结果信号', () => {
    expect(
      shouldStartNewRound({
        currentRoundIndex: 1,
        lastCompletedRound: null,
        toolCalls: [{ status: 'streaming' }],
      }),
    ).toBe(false);
    expect(
      shouldStartNewRound({
        currentRoundIndex: 1,
        lastCompletedRound: null,
        toolCalls: [{ status: 'completed' }],
      }),
    ).toBe(true);
  });

  /**
   * 一轮里发多个 `tool_use`（PTC / 批量 bash 的常态）时，**只有第一个**工具落定的
   * 那一刻这一轮并没有结束 —— 剩下的工具还在跑。此时到达的正文仍属于**同一轮**
   * （模型在 `tool_use` 之外的轮内说明）。
   *
   * 按「任一工具落定」判定会把这一轮提前切开：本地多铸出 `req:assistant:2`、
   * `3`…，而网关那 10 个工具全属同一轮、只落 `req:assistant:1` + 终轮 base。
   * 轮次序列一旦错位，快照对账的方向性判据（`canAdoptSnapshotRound`）对整批都
   * 返回 false，本地那份被整组 append —— 现场就是「从当次提问开始整组消息重复
   * 一遍」，被切走那轮的工具结果匹配不到自己的 `tool_call`，卡片永久停在执行中。
   */
  it('一轮里有工具已落定但仍有工具在跑时不切轮', () => {
    expect(
      shouldStartNewRound({
        currentRoundIndex: 1,
        lastCompletedRound: null,
        toolCalls: [{ status: 'completed' }, { status: 'running' }],
      }),
    ).toBe(false);
    expect(
      shouldStartNewRound({
        currentRoundIndex: 1,
        lastCompletedRound: null,
        toolCalls: [{ status: 'completed' }, { status: 'streaming' }, { status: 'running' }],
      }),
    ).toBe(false);
  });

  it('本轮工具全部落定后才认兜底信号', () => {
    expect(
      shouldStartNewRound({
        currentRoundIndex: 2,
        lastCompletedRound: null,
        toolCalls: [{ status: 'completed' }, { status: 'error' }, { status: 'paused' }],
      }),
    ).toBe(true);
  });
});

describe('resolveNextRoundIndex', () => {
  it('按网关回报的轮次向前推进，跳过本地未观察到的轮次', () => {
    expect(resolveNextRoundIndex({ currentRoundIndex: 1, lastCompletedRound: 5 })).toBe(6);
  });

  it('没有 usage 信息时只推进一轮', () => {
    expect(resolveNextRoundIndex({ currentRoundIndex: 2, lastCompletedRound: null })).toBe(3);
    expect(resolveNextRoundIndex({ currentRoundIndex: 2, lastCompletedRound: 1 })).toBe(3);
  });
});
