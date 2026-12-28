import { describe, expect, it } from 'vitest';

import {
  A11yRefStore,
  buildCompactA11ySnapshot,
  parseA11yRef,
  UNIQUE_SELECTOR_FUNCTION,
  type CdpA11yNodeInput,
} from './a11y-refs.js';

function node(input: Partial<CdpA11yNodeInput> & { nodeId: string }): CdpA11yNodeInput {
  return input;
}

describe('buildCompactA11ySnapshot', () => {
  it('输出紧凑树并给可交互节点分配 @eN 引用', () => {
    const snapshot = buildCompactA11ySnapshot([
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Demo' } }),
      node({
        nodeId: 'b1',
        parentId: 'root',
        childIds: ['b1'],
        role: { value: 'button' },
        name: { value: 'Sign In' },
        backendDOMNodeId: 101,
        properties: [{ name: 'focused', value: { value: true } }],
      }),
      node({
        nodeId: 't1',
        parentId: 'root',
        role: { value: 'StaticText' },
        name: { value: 'Welcome' },
        backendDOMNodeId: 102,
      }),
      node({
        nodeId: 'i1',
        parentId: 'root',
        role: { value: 'textbox' },
        name: { value: 'Email' },
        backendDOMNodeId: 103,
        properties: [{ name: 'disabled', value: { value: true } }],
      }),
    ]);

    expect(snapshot.refs).toEqual([
      { ref: '@e1', role: 'button', name: 'Sign In', backendDOMNodeId: 101 },
      { ref: '@e2', role: 'textbox', name: 'Email', backendDOMNodeId: 103 },
    ]);
    expect(snapshot.text).toContain('@e1 [button] (focused) "Sign In"');
    expect(snapshot.text).toContain('@e2 [textbox] (disabled) "Email"');
    expect(snapshot.text).toContain('[StaticText] "Welcome"');
    expect(snapshot.text).not.toContain('@e3');
    expect(snapshot.truncated).toBe(false);
  });

  it('ignored 节点本身不输出，但其子节点被提升', () => {
    const snapshot = buildCompactA11ySnapshot([
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['ignored'] }),
      node({ nodeId: 'ignored', parentId: 'root', ignored: true, childIds: ['btn'] }),
      node({
        nodeId: 'btn',
        parentId: 'ignored',
        role: { value: 'button' },
        name: { value: 'Go' },
        backendDOMNodeId: 7,
      }),
    ]);

    expect(snapshot.refs).toHaveLength(1);
    expect(snapshot.text).not.toContain('ignored');
    expect(snapshot.text).toContain('@e1 [button] "Go"');
  });

  it('超出节点上限时截断并标记 truncated', () => {
    const nodes: CdpA11yNodeInput[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['c1', 'c2', 'c3'] }),
    ];
    for (let i = 1; i <= 3; i += 1) {
      nodes.push(
        node({
          nodeId: `c${i}`,
          parentId: 'root',
          role: { value: 'button' },
          name: { value: `Btn ${i}` },
          backendDOMNodeId: i,
        }),
      );
    }

    const snapshot = buildCompactA11ySnapshot(nodes, { maxNodes: 2 });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.nodeCount).toBe(2);
    expect(snapshot.refs).toHaveLength(1);
  });

  it('没有 backendDOMNodeId 的节点不分配引用', () => {
    const snapshot = buildCompactA11ySnapshot([
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['btn'] }),
      node({ nodeId: 'btn', parentId: 'root', role: { value: 'button' }, name: { value: 'X' } }),
    ]);
    expect(snapshot.refs).toEqual([]);
    expect(snapshot.text).toContain('[button] "X"');
  });
});

describe('parseA11yRef', () => {
  it('接受 @e1/@e12 形式并拒绝其他格式', () => {
    expect(parseA11yRef('@e1')).toBe(1);
    expect(parseA11yRef('@e12')).toBe(12);
    expect(() => parseA11yRef('#submit')).toThrow(/无效的元素引用/);
    expect(() => parseA11yRef('@e0')).toThrow(/无效的元素引用/);
  });
});

describe('A11yRefStore', () => {
  it('每次 replace/invalidate 递增 generation 并使旧引用失效', () => {
    const store = new A11yRefStore();
    const first = store.replace([
      { ref: '@e1', role: 'button', name: 'Sign In', backendDOMNodeId: 101 },
    ]);
    expect(store.get('@e1')).toEqual({ generation: first, backendDOMNodeId: 101 });

    store.get('@e1')!.selector = '#sign-in';
    expect(store.get('@e1')?.selector).toBe('#sign-in');

    store.invalidate();
    expect(store.get('@e1')).toBeUndefined();
    expect(store.currentGeneration).toBe(first + 1);

    const second = store.replace([
      { ref: '@e1', role: 'button', name: 'Next', backendDOMNodeId: 202 },
    ]);
    expect(second).toBe(first + 2);
    expect(store.get('@e1')).toEqual({ generation: second, backendDOMNodeId: 202 });
  });

  it('拒绝非法引用格式', () => {
    const store = new A11yRefStore();
    expect(() => store.get('#submit')).toThrow(/无效的元素引用/);
  });
});

describe('UNIQUE_SELECTOR_FUNCTION', () => {
  it('是供 Runtime.callFunctionOn 使用的自包含函数声明', () => {
    expect(UNIQUE_SELECTOR_FUNCTION.startsWith('function () {')).toBe(true);
    expect(UNIQUE_SELECTOR_FUNCTION).toContain('CSS.escape');
  });
});
