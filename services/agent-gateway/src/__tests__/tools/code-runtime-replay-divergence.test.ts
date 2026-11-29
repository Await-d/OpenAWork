import { describe, expect, it } from 'vitest';

import {
  buildReplayDivergenceNotice,
  detectReplayDivergence,
  toolNameOfIdentity,
} from '../../tools/sandbox/code-runtime/replay-divergence.js';

/**
 * 重放不一致判定。
 *
 * 这套判据的价值完全取决于**误报率**：误报会让正常脚本被标成失败，
 * 漏报则回到「静默重复副作用」。所以每个用例都在钉一条边界，而不是只测 happy path。
 */
describe('重放不一致判定', () => {
  it('没有残留时永远不报', () => {
    expect(
      detectReplayDivergence({
        leftovers: [],
        executedSideEffectTools: new Set(['write']),
      }),
    ).toEqual([]);
  });

  it('有残留但这轮没执行同名副作用时不报（脚本在更早处又停下了）', () => {
    // 场景：上次 write 完成 → 这次又撞审批，根本没走到 write。
    // 没有重复执行，报出来就是纯噪音。
    expect(
      detectReplayDivergence({
        leftovers: ['write#abc'],
        executedSideEffectTools: new Set(),
      }),
    ).toEqual([]);
  });

  it('残留 + 本轮执行过同名副作用 → 判定为重复', () => {
    expect(
      detectReplayDivergence({
        leftovers: ['write#abc'],
        executedSideEffectTools: new Set(['write']),
      }),
    ).toEqual([{ identity: 'write#abc', tool: 'write' }]);
  });

  it('残留的是别的工具时不报（不同工具的调用互不相干）', () => {
    expect(
      detectReplayDivergence({
        leftovers: ['write#abc'],
        executedSideEffectTools: new Set(['bash']),
      }),
    ).toEqual([]);
  });

  it('同一身份多条残留只报一次（多重集不放大信息量）', () => {
    const diverged = detectReplayDivergence({
      leftovers: ['write#abc', 'write#abc', 'write#abc'],
      executedSideEffectTools: new Set(['write']),
    });
    expect(diverged).toHaveLength(1);
  });

  it('多个不同身份同时漂移时逐条报出', () => {
    const diverged = detectReplayDivergence({
      leftovers: ['write#a1', 'edit#b2', 'write#c3'],
      executedSideEffectTools: new Set(['write', 'edit']),
    });
    expect(diverged.map((item) => item.identity)).toEqual(['write#a1', 'edit#b2', 'write#c3']);
  });

  it('从身份指纹里取工具名，兼容工具名本身不含井号', () => {
    expect(toolNameOfIdentity('write#abc')).toBe('write');
    expect(toolNameOfIdentity('mcp_call#abc')).toBe('mcp_call');
    // 没有井号时原样返回，不抛错 —— 历史数据可能不是我们生成的那一版格式。
    expect(toolNameOfIdentity('write')).toBe('write');
  });

  it('提示文案必须点名工具、说清根因、给出可执行的下一步', () => {
    const notice = buildReplayDivergenceNotice([
      { identity: 'write#a1', tool: 'write' },
      { identity: 'bash#b2', tool: 'bash' },
    ]);
    expect(notice).toContain('write');
    expect(notice).toContain('bash');
    // 根因：参数不确定。只说「出错了」模型无法自纠。
    expect(notice).toContain('Date.now()');
    // 出路：移出 run_code 或让参数确定。
    expect(notice).toContain('移出');
  });
});
