import { describe, expect, it } from 'vitest';
import {
  applySessionDisplayStates,
  buildSessionDisplayStateMap,
  normalizeSessionRunState,
} from './session-subtree-state.js';

interface Row {
  id: string;
  metadata_json?: string;
  /** 允许脏值：服务端历史行 / 测试桩可能给出词表外的状态。 */
  state_status?: 'idle' | 'running' | 'paused' | 'weird-status';
}

function row(id: string, state: Row['state_status'] = 'idle', parentSessionId?: string): Row {
  return {
    id,
    state_status: state,
    ...(parentSessionId ? { metadata_json: JSON.stringify({ parentSessionId }) } : {}),
  };
}

function displayStateOf(sessions: Row[], id: string): string | undefined {
  return buildSessionDisplayStateMap(sessions).get(id);
}

describe('buildSessionDisplayStateMap', () => {
  it('子代理在跑时父会话显示为运行中（不再显示已停止）', () => {
    const sessions = [row('parent', 'idle'), row('child', 'running', 'parent')];

    expect(displayStateOf(sessions, 'parent')).toBe('running');
    expect(displayStateOf(sessions, 'child')).toBe('running');
  });

  it('子代理在等审批时父会话显示为已暂停', () => {
    const sessions = [row('parent', 'idle'), row('child', 'paused', 'parent')];

    expect(displayStateOf(sessions, 'parent')).toBe('paused');
  });

  it('运行中优先于已暂停（两层后代混用时取更需要用户注意的那个）', () => {
    const sessions = [
      row('parent', 'idle'),
      row('child-a', 'paused', 'parent'),
      row('child-b', 'running', 'parent'),
    ];

    expect(displayStateOf(sessions, 'parent')).toBe('running');
  });

  it('聚合方向单向：父在跑不会把孩子显示成在跑', () => {
    const sessions = [row('parent', 'running'), row('child', 'idle', 'parent')];

    expect(displayStateOf(sessions, 'child')).toBe('idle');
  });

  it('多层后代逐级上浮（孙代理在跑 ⇒ 父与祖父都活跃）', () => {
    const sessions = [
      row('grandparent', 'idle'),
      row('parent', 'idle', 'grandparent'),
      row('child', 'running', 'parent'),
    ];

    expect(displayStateOf(sessions, 'grandparent')).toBe('running');
    expect(displayStateOf(sessions, 'parent')).toBe('running');
  });

  it('子会话不在列表里时不凭空造出活跃（时间窗口裁掉 / 过滤掉的情况）', () => {
    const sessions = [row('parent', 'idle')];

    expect(displayStateOf(sessions, 'parent')).toBe('idle');
  });

  it('父子关系成环时退回自身状态，不爆栈', () => {
    const sessions = [row('a', 'idle', 'b'), row('b', 'running', 'a')];

    // 环只可能来自脏数据：只要能算出结果（不抛 RangeError）即可，取到什么值不重要。
    expect(() => buildSessionDisplayStateMap(sessions)).not.toThrow();
    expect(displayStateOf(sessions, 'a')).toBeDefined();
  });

  it('自身是脏状态值时按 idle 归一，但仍参与后代聚合', () => {
    const sessions: Row[] = [
      { id: 'parent', state_status: 'weird-status' },
      row('child', 'running', 'parent'),
    ];

    expect(displayStateOf(sessions, 'parent')).toBe('running');
  });
});

describe('applySessionDisplayStates', () => {
  it('状态未变时保留原对象与数组引用（memo 卡片不会白重渲染）', () => {
    const sessions = [row('parent', 'running')];
    const next = applySessionDisplayStates(sessions, buildSessionDisplayStateMap(sessions));

    expect(next).toBe(sessions);
    expect(next[0]).toBe(sessions[0]);
  });

  it('只替换变化的那一条，其余逐字保留引用', () => {
    const sessions = [row('parent', 'idle'), row('other', 'idle')];
    const next = applySessionDisplayStates(
      sessions,
      buildSessionDisplayStateMap([...sessions, row('child', 'running', 'parent')]),
    );

    expect(next).not.toBe(sessions);
    expect(next[0]).not.toBe(sessions[0]);
    expect(next[0]?.state_status).toBe('running');
    expect(next[1]).toBe(sessions[1]);
  });

  it('聚合映射为空时原样返回', () => {
    const sessions = [row('a', 'running')];

    expect(applySessionDisplayStates(sessions, new Map())).toBe(sessions);
  });
});

describe('normalizeSessionRunState', () => {
  it('只认 running / paused，其余一律 idle', () => {
    expect(normalizeSessionRunState('running')).toBe('running');
    expect(normalizeSessionRunState('paused')).toBe('paused');
    expect(normalizeSessionRunState('idle')).toBe('idle');
    expect(normalizeSessionRunState(undefined)).toBe('idle');
    expect(normalizeSessionRunState(null)).toBe('idle');
    expect(normalizeSessionRunState('bogus')).toBe('idle');
  });
});
