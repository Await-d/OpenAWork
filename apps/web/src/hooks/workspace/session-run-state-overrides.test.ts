/**
 * 本地运行态覆盖的过期剪除：锁死「活跃会话不得被陈旧的 idle 覆盖压成已停止」。
 *
 * 这条回归对应一个真实缺陷：本端跑完一轮 publish 了 `idle`，而会话已被**网关侧**
 * 接手继续跑（待发队列 auto-run / 定时任务 / 渠道消息 / 子代理唤醒都在网关侧起轮，
 * 客户端收不到任何通知）。旧实现只剪除「服务端 idle」这一个方向，反方向
 * （服务端 running、本地 idle）不删 —— 于是本地那条 idle 把 running 永久压成
 * 「已停止」，用户只有切进该会话（attach 后重新 publish running）才看得到真实状态。
 *
 * 剪除与应用的关系（为什么「map 里没有 key」就等价于「显示服务端值」）：
 * `applyRunStateOverrides` / `applyRunStateOverrideToSession` 只读这份 map ——
 * `overrides.get(id)` 返回 `undefined` 时原样返回该会话。所以断言「key 已被剪掉」
 * 即可断言「侧栏会显示服务端状态」。
 */

import { describe, expect, it } from 'vitest';
import {
  applyRunStateOverrides,
  applyRunStateOverrideToSession,
  pruneStaleRunStateOverrides,
  type SessionRunStateRow,
} from './session-run-state-overrides.js';
import type { SessionRunState } from '../../utils/session/session-list-events.js';

function row(id: string, state_status?: SessionRunState): SessionRunStateRow {
  return state_status === undefined ? { id } : { id, state_status };
}

function overridesOf(entries: Record<string, SessionRunState>): Map<string, SessionRunState> {
  return new Map(Object.entries(entries));
}

describe('pruneStaleRunStateOverrides', () => {
  it('服务端已停、本地记着在跑、且不是活跃流 ⇒ 剪掉（运行线程已不存在）', () => {
    const overrides = overridesOf({ s1: 'running' });

    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'idle')],
      overrides,
      activeStreamSessionId: null,
    });

    expect(overrides.has('s1')).toBe(false);
  });

  it('服务端在跑、本地记着已停、且不是活跃流 ⇒ 剪掉（会话被网关侧接手继续跑）', () => {
    // 缺陷现场：本端流结束时 publish 了 idle，网关的待发队列 auto-run 紧接着
    // 起了下一轮。旧的剪除逻辑不处理这个方向，running 被永久压成 idle。
    const overrides = overridesOf({ s1: 'idle' });

    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'running')],
      overrides,
      activeStreamSessionId: null,
    });

    expect(overrides.has('s1')).toBe(false);
  });

  it('服务端已暂停、本地记着已停 ⇒ 同样剪掉（不止 running 一个方向）', () => {
    const overrides = overridesOf({ s1: 'idle' });

    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'paused')],
      overrides,
      activeStreamSessionId: null,
    });

    expect(overrides.has('s1')).toBe(false);
  });

  it('两侧一致 ⇒ 剪掉（覆盖没有存在意义）', () => {
    const overrides = overridesOf({ s1: 'running', s2: 'idle', s3: 'paused' });

    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'running'), row('s2', 'idle'), row('s3', 'paused')],
      overrides,
      activeStreamSessionId: null,
    });

    expect(overrides.size).toBe(0);
  });

  it('本端正在跑这个会话 ⇒ 本地 running 被保留（服务端快照落后一拍）', () => {
    // 起流瞬间本地已 publish running，而服务端快照还是 idle；此处若删掉覆盖，
    // 列表会先闪一下「已停止」再跳回「活跃」。
    const atStart = overridesOf({ s1: 'running' });
    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'idle')],
      overrides: atStart,
      activeStreamSessionId: 's1',
    });
    expect(atStart.get('s1')).toBe('running');
  });

  it('活跃流 + 本地 idle + 服务端 running ⇒ 剪掉（快照残留不得把会话钉成已停止）', () => {
    // 缺陷现场：跨工作区切换会话后，另一个工作区里仍在跑的会话长期显示「已停止」，
    // 且不会自愈。成因是「本端正在跑」曾是无条件豁免——而 `activeStreamSessionId`
    // 来自 sessionStorage 快照、**没有 TTL**，切换 / 异常退出都可能残留，于是本地那条
    // idle 永远剪不掉（第 ③ 条根本走不到），服务端的 running 被永久压住。
    const overrides = overridesOf({ s1: 'idle' });
    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'running')],
      overrides,
      activeStreamSessionId: 's1',
    });

    expect(overrides.has('s1')).toBe(false);
  });

  it('活跃流 + 本地 paused + 服务端 running ⇒ 仍保留（存活态之间不剪）', () => {
    const overrides = overridesOf({ s1: 'paused' });
    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'running')],
      overrides,
      activeStreamSessionId: 's1',
    });

    expect(overrides.get('s1')).toBe('paused');
  });

  it('活跃流的保护只覆盖该会话本身，别的会话照常剪除', () => {
    const overrides = overridesOf({ active: 'running', other: 'idle' });

    pruneStaleRunStateOverrides({
      sessions: [row('active', 'idle'), row('other', 'running')],
      overrides,
      activeStreamSessionId: 'active',
    });

    expect(overrides.get('active')).toBe('running');
    expect(overrides.has('other')).toBe(false);
  });

  it('服务端缺 state_status 按 idle 处理', () => {
    const sameAsIdle = overridesOf({ s1: 'idle' });
    pruneStaleRunStateOverrides({
      sessions: [{ id: 's1' }],
      overrides: sameAsIdle,
      activeStreamSessionId: null,
    });
    expect(sameAsIdle.has('s1')).toBe(false);

    const localRunning = overridesOf({ s1: 'running' });
    pruneStaleRunStateOverrides({
      sessions: [{ id: 's1' }],
      overrides: localRunning,
      activeStreamSessionId: null,
    });
    expect(localRunning.has('s1')).toBe(false);
  });

  it('本地已暂停、服务端还在跑、且不是活跃流 ⇒ 保留（审批刚弹出，服务端尚未落库 paused）', () => {
    // 这条是**刻意保留**的例外，不是遗漏：若此时按「服务端为准」剪掉本地 paused，
    // 侧栏会从「待处理」跳回「活跃」，用户就找不到那张等着他批准的卡片了。
    const overrides = overridesOf({ s1: 'paused' });

    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'running')],
      overrides,
      activeStreamSessionId: null,
    });

    expect(overrides.get('s1')).toBe('paused');
  });

  it('本地在跑、服务端报已暂停、且不是活跃流 ⇒ 保留（本端刚起流，服务端是上一轮的值）', () => {
    const overrides = overridesOf({ s1: 'running' });

    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'paused')],
      overrides,
      activeStreamSessionId: null,
    });

    expect(overrides.get('s1')).toBe('running');
  });

  it('不在本次列表里的会话保持不动（「没出现」不等于「已结束」）', () => {
    // 路径过滤 / 分页时列表可能残缺，不能凭缺席推断状态。
    const overrides = overridesOf({ missing: 'running' });

    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'idle')],
      overrides,
      activeStreamSessionId: null,
    });

    expect(overrides.get('missing')).toBe('running');
  });

  it('空 map 直接返回（热路径不做无谓遍历）', () => {
    const overrides = new Map<string, SessionRunState>();
    pruneStaleRunStateOverrides({
      sessions: [row('s1', 'running')],
      overrides,
      activeStreamSessionId: null,
    });
    expect(overrides.size).toBe(0);
  });
});

describe('applyRunStateOverrides / applyRunStateOverrideToSession', () => {
  it('快照路径：按整份覆盖改写，无变化时返回原数组引用', () => {
    const sessions = [row('s1', 'idle'), row('s2', 'idle')];

    const unchanged = applyRunStateOverrides(sessions, overridesOf({ s1: 'idle' }));
    expect(unchanged).toBe(sessions);

    const changed = applyRunStateOverrides(sessions, overridesOf({ s1: 'running' }));
    expect(changed).toEqual([row('s1', 'running'), row('s2', 'idle')]);
    // 未被覆盖的会话必须复用原对象（侧栏行是 memo 的）。
    expect(changed[1]).toBe(sessions[1]);
  });

  it('事件路径只改目标会话：别的会话即便在 map 里有覆盖也不被重放', () => {
    // 这条锁的是「陈旧覆盖不许借别人的事件复活」——整 map 重放会让 s2 的
    // 陈旧 running 在每次任何会话的事件里被重新压一遍。
    const sessions = [row('s1', 'idle'), row('s2', 'idle')];
    const overrides = overridesOf({ s1: 'running', s2: 'running' });

    const next = applyRunStateOverrideToSession(sessions, 's1', 'running');

    expect(next).toEqual([row('s1', 'running'), row('s2', 'idle')]);
    // 地图本身没被动过：剪除是快照路径的职责。
    expect(overrides.size).toBe(2);
  });

  it('事件路径：状态没变或目标缺席时返回原数组引用', () => {
    const sessions = [row('s1', 'running')];

    expect(applyRunStateOverrideToSession(sessions, 's1', 'running')).toBe(sessions);
    expect(applyRunStateOverrideToSession(sessions, 'missing', 'paused')).toBe(sessions);
  });
});
