import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import type { HandoffEntry, LayerNode } from '../../../stores/team/team-events.js';
import {
  buildLayerMessagesSignature,
  buildTeamConversationMultiLayerMessages,
} from './team-conversation-view-multi-layer.js';
import type { LayerMessages } from './extras/team-layer-messages.js';

/**
 * 多层汇总装配。
 *
 * 重点守住 lifecycle 接线：`LayerMessages.lifecycle` 是终态卡片（已完成 / 已失败 /
 * 已取消）的**唯一**数据入口，装配层漏挂就等于整段功能失效（卡片永远「已就绪」，
 * `endedInstanceCount` 恒为 0）。
 */

function message(id: string, content: string, createdAt: number): ChatMessage {
  return { id, role: 'assistant', content, createdAt };
}

function baseInput(overrides: {
  childSessions?: Array<{ id: string; role_layer?: string | null; messages: ChatMessage[] }>;
  handoffs?: HandoffEntry[];
  layerNodes?: Map<string, LayerNode>;
}) {
  return {
    childSessions: overrides.childSessions ?? [],
    handoffs: overrides.handoffs ?? [],
    layerNodes: overrides.layerNodes ?? new Map<string, LayerNode>(),
    messages: [message('m-1', '接待层回复', 1_000)],
    roleLayer: 'reception',
    sessionId: 'session-root',
    sessionMetadata: null,
    soloMode: false,
    streamBuffer: '',
    streamingSegments: [],
    visibleStreaming: false,
  };
}

function handoff(overrides: Partial<HandoffEntry>): HandoffEntry {
  return {
    id: 'handoff-1',
    state: 'running',
    fromRoleLayer: 'reception',
    toRoleLayer: 'executor',
    toSessionId: 'session-child',
    updatedAt: 1_000,
    ...overrides,
  };
}

describe('buildTeamConversationMultiLayerMessages · lifecycle 接线', () => {
  it('子实例的终态（含结束时间与失败原因）必须挂到条目上', () => {
    const layers = buildTeamConversationMultiLayerMessages(
      baseInput({
        childSessions: [
          {
            id: 'session-child',
            role_layer: 'executor',
            messages: [message('c-1', '做完了', 2_000)],
          },
        ],
        handoffs: [
          handoff({
            state: 'failed',
            endedAt: 1_700_000_000_000,
            failureReason: '依赖安装超时',
            updatedAt: 2_000,
          }),
        ],
      }),
    );

    const child = layers.find((layer) => layer.sessionIds[0] === 'session-child');
    expect(child).toBeDefined();
    expect(child?.lifecycle).toBe('failed');
    expect(child?.endedAt).toBe(1_700_000_000_000);
    expect(child?.failureReason).toBe('依赖安装超时');
  });

  it('多条 handoff 时只有最近一条终态才算结束（回收重试不能被误判）', () => {
    // 真实场景里 layerStore 持有该实例的实时状态（running）：非终态的最近一条
    // handoff 会**回落**到 layer node 状态，而不是沿用更早那条终态。
    const layerNodes = new Map<string, LayerNode>([
      [
        'session-child',
        {
          sessionId: 'session-child',
          roleLayer: 'executor',
          parentSessionId: 'session-root',
          state: 'running',
        },
      ],
    ]);
    const layers = buildTeamConversationMultiLayerMessages(
      baseInput({
        childSessions: [
          {
            id: 'session-child',
            role_layer: 'executor',
            messages: [message('c-1', '重试中', 3_000)],
          },
        ],
        handoffs: [
          handoff({ id: 'h-1', state: 'completed', endedAt: 1_000, updatedAt: 1_000 }),
          handoff({ id: 'h-2', state: 'running', updatedAt: 5_000 }),
        ],
        layerNodes,
      }),
    );

    const child = layers.find((layer) => layer.sessionIds[0] === 'session-child');
    expect(child?.lifecycle).toBe('running');
    expect(child?.endedAt).toBeNull();
  });

  it('主会话自身也带 lifecycle（没有 handoff 时回落到 layer node 状态）', () => {
    const layerNodes = new Map<string, LayerNode>([
      [
        'session-root',
        { sessionId: 'session-root', roleLayer: 'reception', parentSessionId: null, state: 'idle' },
      ],
    ]);
    const layers = buildTeamConversationMultiLayerMessages(baseInput({ layerNodes }));
    const root = layers.find((layer) => layer.isActive);
    expect(root?.lifecycle).toBe('idle');
    expect(root?.endedAt).toBeNull();
  });

  it('handoff 归属只看 toSessionId：排队中取消的 handoff 不得把上游标成已取消', () => {
    const layers = buildTeamConversationMultiLayerMessages(
      baseInput({
        handoffs: [
          handoff({ id: 'h-cancel', state: 'cancelled', toSessionId: null, updatedAt: 9_000 }),
        ],
      }),
    );
    const root = layers.find((layer) => layer.isActive);
    // 没有 layer node 记录 ⇒ idle，而不是被那条 cancelled 的 handoff 污染。
    expect(root?.lifecycle).toBe('idle');
  });
});

describe('buildTeamConversationMultiLayerMessages · 基本装配', () => {
  it('主会话在首位，子会话按 childSessions 顺序追加', () => {
    const layers = buildTeamConversationMultiLayerMessages(
      baseInput({
        childSessions: [
          { id: 'child-a', role_layer: 'pm1', messages: [] },
          { id: 'child-b', role_layer: 'executor', messages: [] },
        ],
      }),
    );
    expect(layers.map((layer) => layer.sessionIds[0])).toEqual([
      'session-root',
      'child-a',
      'child-b',
    ]);
  });

  it('子会话的 streaming:<id> 占位消息进入 streamingMessage，不混入历史消息', () => {
    const layers = buildTeamConversationMultiLayerMessages(
      baseInput({
        childSessions: [
          {
            id: 'session-child',
            role_layer: 'executor',
            messages: [
              message('c-1', '已完成第一步', 1_000),
              {
                ...message('streaming:session-child', '正在输出第二步', 2_000),
                status: 'streaming',
              },
            ],
          },
        ],
      }),
    );

    const child = layers.find((layer) => layer.sessionIds[0] === 'session-child');
    expect(child?.messages.map((item) => item.id)).toEqual(['c-1']);
    expect(child?.streamingMessage?.id).toBe('streaming:session-child');
    expect(child?.streamingMessage?.content).toBe('正在输出第二步');
    expect(child?.streamingMessage?.status).toBe('streaming');
    expect(child?.streamingMessage?.agentId).toBe('executor');
  });

  it('soloMode 下不展开子会话', () => {
    const input = baseInput({
      childSessions: [{ id: 'child-a', role_layer: 'pm1', messages: [] }],
    });
    const layers = buildTeamConversationMultiLayerMessages({ ...input, soloMode: true });
    expect(layers).toHaveLength(1);
  });
});

describe('buildLayerMessagesSignature · 下游刷新粒度', () => {
  function layer(overrides: Partial<LayerMessages> = {}): LayerMessages {
    return {
      isActive: false,
      layer: 'pm1',
      messages: [message('m-1', '已完成', 1_000)],
      sessionIds: ['session-a'],
      ...overrides,
    };
  }

  it('内容未变时签名稳定（数组/对象新引用不触发刷新）', () => {
    expect(buildLayerMessagesSignature([layer()])).toBe(buildLayerMessagesSignature([layer()]));
  });

  it('流式文本增长会改变签名，但 createdAt 抖动不会', () => {
    const first = layer({
      streamingMessage: {
        id: 'live',
        role: 'assistant',
        content: '正在',
        createdAt: 1,
        status: 'streaming',
      },
    });
    const grown = layer({
      streamingMessage: {
        id: 'live',
        role: 'assistant',
        content: '正在生成中',
        createdAt: 2,
        status: 'streaming',
      },
    });
    const sameContentNewClock = layer({
      streamingMessage: {
        id: 'live',
        role: 'assistant',
        content: '正在',
        createdAt: 999,
        status: 'streaming',
      },
    });
    expect(buildLayerMessagesSignature([grown])).not.toBe(buildLayerMessagesSignature([first]));
    expect(buildLayerMessagesSignature([sameContentNewClock])).toBe(
      buildLayerMessagesSignature([first]),
    );
  });

  it('流式占位出现/结束、消息追加与生命周期变化都会改变签名', () => {
    const baseSig = buildLayerMessagesSignature([layer()]);
    const withStreaming = layer({
      streamingMessage: {
        id: 'live',
        role: 'assistant',
        content: '正在生成',
        createdAt: 1,
        status: 'streaming',
      },
    });
    const appended = layer({
      messages: [message('m-1', '已完成', 1_000), message('m-2', '补充', 2_000)],
    });
    const ended = layer({ lifecycle: 'completed' });
    expect(buildLayerMessagesSignature([withStreaming])).not.toBe(baseSig);
    expect(buildLayerMessagesSignature([appended])).not.toBe(baseSig);
    expect(buildLayerMessagesSignature([ended])).not.toBe(baseSig);
  });

  it('末条消息原地流式增长（status=streaming）也会改变签名', () => {
    const partial = layer({
      messages: [{ ...message('m-1', '正在', 1_000), status: 'streaming' }],
    });
    const grown = layer({
      messages: [{ ...message('m-1', '正在输出内容', 1_000), status: 'streaming' }],
    });
    expect(buildLayerMessagesSignature([grown])).not.toBe(buildLayerMessagesSignature([partial]));
  });
});
