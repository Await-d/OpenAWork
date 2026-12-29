import { describe, expect, it } from 'vitest';
import type { LayerNode } from '../../../../../stores/team/team-events.js';
import {
  buildLayerDrawerItems,
  groupLayerDrawerItems,
  resolveSelectedLayerDrawerSessionId,
} from './layer-conversation-drawer-model.js';

function makeNode(overrides: Partial<LayerNode> & { sessionId: string }): LayerNode {
  return {
    roleLayer: 'executor',
    parentSessionId: null,
    state: 'idle',
    ...overrides,
  };
}

describe('buildLayerDrawerItems', () => {
  it('只保留作用域子树内的节点，并按层级顺序排序', () => {
    const items = buildLayerDrawerItems({
      nodes: [
        makeNode({ sessionId: 'exec', roleLayer: 'executor', parentSessionId: 'root' }),
        makeNode({ sessionId: 'other', roleLayer: 'pm1', parentSessionId: 'other-root' }),
        makeNode({ sessionId: 'root', roleLayer: 'reception', parentSessionId: null }),
        makeNode({ sessionId: 'pm', roleLayer: 'pm1', parentSessionId: 'root' }),
      ],
      scopeSessionId: 'root',
    });

    expect(items.map((item) => item.sessionId)).toEqual(['root', 'pm', 'exec']);
    expect(items.map((item) => item.roleLayer)).toEqual(['reception', 'pm1', 'executor']);
  });

  it('target 不在节点表里时补一个占位条目', () => {
    const items = buildLayerDrawerItems({
      nodes: [makeNode({ sessionId: 's-1' })],
      targetSessionId: 's-missing',
    });

    expect(items.map((item) => item.sessionId)).toEqual(['s-1', 's-missing']);
    const fallback = items[1];
    expect(fallback?.isFallback).toBe(true);
    expect(fallback?.layerKey).toBe('unknown');
    expect(fallback?.stateLabel).toBe('正在读取');
  });

  it('target 不在当前作用域但存在于节点表时仍保留它', () => {
    const items = buildLayerDrawerItems({
      nodes: [
        makeNode({ sessionId: 'root', roleLayer: 'reception' }),
        makeNode({ sessionId: 'other-child', roleLayer: 'pm2', parentSessionId: 'other-root' }),
      ],
      scopeSessionId: 'root',
      targetSessionId: 'other-child',
    });

    expect(items.map((item) => item.sessionId)).toContain('other-child');
  });

  it('状态与子状态转成中文文案，不再暴露原始英文值', () => {
    const items = buildLayerDrawerItems({
      nodes: [
        makeNode({
          sessionId: 's-1',
          roleLayer: 'pm1',
          state: 'running',
          substate: 'drafting_spec',
          displayName: '规划师·小周',
        }),
      ],
    });

    expect(items[0]?.state).toBe('running');
    expect(items[0]?.stateLabel).toBe('执行中');
    expect(items[0]?.stateTone).toBe('active');
    expect(items[0]?.substateLabel).toBeTruthy();
    expect(items[0]?.substateLabel).not.toBe('drafting_spec');
    expect(items[0]?.label).toBe('规划师·小周');
  });

  it('同层多个无名实例自动带序号，避免导航里重名', () => {
    const items = buildLayerDrawerItems({
      nodes: [
        makeNode({ sessionId: 'e-1', roleLayer: 'executor', state: 'running' }),
        makeNode({ sessionId: 'e-2', roleLayer: 'executor', state: 'completed' }),
      ],
    });

    expect(items.map((item) => item.label)).toEqual(['执行 1', '执行 2']);
    expect(items[0]?.layerLabel).toBe('执行层');
  });

  it('同层重名角色追加序号，不同层的同名角色互不影响', () => {
    const items = buildLayerDrawerItems({
      nodes: [
        makeNode({ sessionId: 't-1', roleLayer: 'tester', displayName: '测试验证工程师' }),
        makeNode({ sessionId: 't-2', roleLayer: 'tester', displayName: '测试验证工程师' }),
        makeNode({ sessionId: 't-3', roleLayer: 'tester', displayName: '测试验证工程师' }),
        makeNode({ sessionId: 'e-1', roleLayer: 'executor', displayName: '测试验证工程师' }),
      ],
    });

    expect(items.filter((item) => item.layerKey === 'tester').map((item) => item.label)).toEqual([
      '测试验证工程师 #1',
      '测试验证工程师 #2',
      '测试验证工程师 #3',
    ]);
    expect(items.find((item) => item.sessionId === 'e-1')?.label).toBe('测试验证工程师');
  });
});

describe('groupLayerDrawerItems', () => {
  it('按层级分组并保持层级顺序', () => {
    const items = buildLayerDrawerItems({
      nodes: [
        makeNode({ sessionId: 'exec', roleLayer: 'executor' }),
        makeNode({ sessionId: 'pm', roleLayer: 'pm1' }),
        makeNode({ sessionId: 'exec-2', roleLayer: 'executor' }),
      ],
    });
    const groups = groupLayerDrawerItems(items);

    expect(groups.map((group) => group.key)).toEqual(['pm1', 'executor']);
    expect(groups[1]?.items.map((item) => item.sessionId)).toEqual(['exec', 'exec-2']);
  });
});

describe('resolveSelectedLayerDrawerSessionId', () => {
  it('当前选中项仍存在时保留，否则回落到第一项', () => {
    const items = buildLayerDrawerItems({
      nodes: [
        makeNode({ sessionId: 's-1', roleLayer: 'reception' }),
        makeNode({ sessionId: 's-2', roleLayer: 'executor' }),
      ],
    });

    expect(resolveSelectedLayerDrawerSessionId(items, 's-2')).toBe('s-2');
    expect(resolveSelectedLayerDrawerSessionId(items, 'gone')).toBe('s-1');
    expect(resolveSelectedLayerDrawerSessionId([], 's-1')).toBeNull();
  });
});
