/**
 * team-conversation-view-multi-layer · `<TeamConversationView/>` 的多层汇总派生
 *
 * 按「角色实例」把主会话 + 子 session 装配成 `LayerMessages[]`（右侧群聊汇总 /
 * 卡片墙的数据源），以及它的两个布尔/默认层派生。全部为纯函数，不持有状态。
 */

import type {
  ChatMessage,
  ChatMessagePart,
} from '../../../components/conversation-runtime/messages/support.js';
import type { HandoffEntry, LayerNode } from '../../../stores/team/team-events.js';
import {
  buildLatestHandoffBySession,
  resolveInstanceLifecycle,
  type LayerMessages,
} from './extras/team-layer-messages.js';
import { readRoleInstanceDisplayName } from './team-conversation-view-helpers.js';
import { resolveDisplayRoleLayer } from '../../../stores/team/team-layer-display.js';
import type { TeamConversationState } from './use-team-conversation-state.js';

/**
 * 把生命周期快照摊成 `LayerMessages` 的三个字段。
 *
 * ⚠️ 这段接线是终态卡片（已完成 / 已失败 / 已取消）的**唯一**数据入口。
 * 判定逻辑（handoff 优先、归属只看 `toSessionId`、只有最近一条终态才算结束）
 * 全在 `team-layer-messages.ts` 的纯函数里；这里只负责把结果挂到条目上。
 * 漏挂等于终态功能整段失效：卡片永远显示「已就绪」，`endedInstanceCount` 恒为 0。
 */
function lifecycleFields(snapshot: {
  lifecycle: LayerMessages['lifecycle'];
  endedAt: number | null;
  failureReason: string | null;
}): Pick<LayerMessages, 'lifecycle' | 'endedAt' | 'failureReason'> {
  return {
    lifecycle: snapshot.lifecycle,
    endedAt: snapshot.endedAt,
    failureReason: snapshot.failureReason,
  };
}

export function buildTeamConversationMultiLayerMessages(input: {
  childSessions: TeamConversationState['childSessions'];
  handoffs: Iterable<HandoffEntry>;
  layerNodes: ReadonlyMap<string, LayerNode>;
  messages: ChatMessage[];
  roleLayer: string | null;
  sessionId: string;
  sessionMetadata: Record<string, unknown> | null;
  soloMode: boolean;
  streamBuffer: string;
  streamingSegments: ChatMessagePart[];
  visibleStreaming: boolean;
  /** 当前主会话活跃流的请求 id：写入流式占位消息，供历史消息按请求判定 turnActive。 */
  activeStreamClientRequestId?: string | null;
}): LayerMessages[] {
  const entries: LayerMessages[] = [];

  // 判定规则与两个坑的成因都写在 team-layer-messages.ts 的纯函数里（可单测）：
  //   - 权威来源是 handoff 记录，不是 sessions.state_status（后者表达不了「结束」）；
  //   - 归属只能用 toSessionId，不能回落 sessionId（否则排队中取消的 handoff
  //     会把上游接待层根会话误标成已取消）；
  //   - 一个实例可能有多条 handoff（回收重试），只有最近一条是终态才算结束。
  const latestHandoffBySession = buildLatestHandoffBySession(input.handoffs);

  const readLifecycle = (ownerSessionId: string) =>
    resolveInstanceLifecycle({
      ownerSessionId,
      latestHandoffBySession,
      layerNodes: input.layerNodes,
    });

  // 当前 session 自身作为一个条目
  const currentNode = input.layerNodes.get(input.sessionId);
  const currentLayer = resolveDisplayRoleLayer({
    roleLayer: currentNode?.roleLayer ?? input.roleLayer,
    personaKey: currentNode?.personaKey ?? null,
  });
  const currentDisplayName =
    currentNode?.displayName ?? readRoleInstanceDisplayName(input.sessionMetadata);
  const currentParentNode = currentNode?.parentSessionId
    ? input.layerNodes.get(currentNode.parentSessionId)
    : undefined;
  const currentSourceDisplayName = currentParentNode?.displayName ?? null;
  const currentSourceLayer = currentParentNode?.roleLayer ?? null;

  // 当主对话处于流式状态时，构建一条流式占位消息注入汇总面板，
  // 让用户在群聊汇总中也能实时看到"正在输入"的流式回复。
  let streamingMessage: ChatMessage | null = null;
  if (input.visibleStreaming) {
    streamingMessage = {
      id: 'team-layer-streaming-assistant',
      role: 'assistant',
      content: input.streamBuffer.trim().length > 0 ? input.streamBuffer : '团队正在处理中…',
      ...(input.activeStreamClientRequestId
        ? { clientRequestId: input.activeStreamClientRequestId }
        : {}),
      ...(input.streamingSegments.length > 0 ? { parts: input.streamingSegments } : {}),
      ...(input.roleLayer ? { agentId: input.roleLayer } : {}),
      createdAt: Date.now(),
      status: 'streaming',
    };
  }

  entries.push({
    layer: currentLayer,
    messages: [...input.messages],
    sessionIds: [input.sessionId],
    isActive: true,
    displayName: currentDisplayName,
    sourceLayer: currentSourceLayer,
    sourceDisplayName: currentSourceDisplayName,
    streamingMessage,
    ...lifecycleFields(readLifecycle(input.sessionId)),
  });

  // soloMode 下不包含子 session，只展示当前角色自身的消息
  if (!input.soloMode && Array.isArray(input.childSessions)) {
    for (const child of input.childSessions) {
      const childNode = input.layerNodes.get(child.id);
      const childLayer = resolveDisplayRoleLayer({
        roleLayer: childNode?.roleLayer ?? child.role_layer,
        personaKey: childNode?.personaKey ?? null,
      });
      const parentNode = childNode?.parentSessionId
        ? input.layerNodes.get(childNode.parentSessionId)
        : currentNode;
      // 子会话的实时输出以 `streaming:<childId>` 占位消息落在 messages 末尾；
      // 拆到 LayerMessages.streamingMessage，原因有三：
      //   1. 卡片墙 / feed 的「正在生成」状态与流式渲染分流只认 streamingMessage；
      //   2. 占位消息不能计入正式消息计数，也不该被当作历史消息重放；
      //   3. 流式结束后占位消息由 handler 摘除，正式消息才从快照补上。
      const streamingMsgId = `streaming:${child.id}`;
      const streamingChildMessage =
        child.messages.findLast((message) => message.id === streamingMsgId) ?? null;
      const finalizedChildMessages = streamingChildMessage
        ? child.messages.filter((message) => message.id !== streamingMsgId)
        : [...child.messages];
      const childStreamingMessage: ChatMessage | null = streamingChildMessage
        ? {
            ...streamingChildMessage,
            status: 'streaming',
            ...(streamingChildMessage.agentId ? {} : { agentId: childLayer }),
          }
        : null;
      entries.push({
        layer: childLayer,
        messages: finalizedChildMessages,
        sessionIds: [child.id],
        isActive: false,
        displayName: child.displayName ?? childNode?.displayName ?? null,
        sourceLayer: parentNode?.roleLayer ?? currentLayer,
        sourceDisplayName: parentNode?.displayName ?? currentDisplayName,
        streamingMessage: childStreamingMessage,
        ...lifecycleFields(readLifecycle(child.id)),
      });
    }
  }

  return entries;
}

/** 是否有任何消息（包括当前层级自身）—— 有消息就自动展开左侧群聊汇总面板。 */
export function hasTeamConversationLayerMessages(layers: LayerMessages[]): boolean {
  return layers.some((layer) => layer.messages.length > 0);
}

export function resolveTeamDefaultDetailLayer(layers: LayerMessages[]): string | null {
  return layers.find((layer) => !layer.isActive && layer.messages.length > 0)?.layer ?? null;
}

/**
 * 层级消息的轻量签名：只编码会影响画布展示的结构与流式进度（消息条数、末条消息、
 * 流式文本长度、生命周期），避免每次渲染因数组/对象新引用触发回调，同时保证
 * 流式内容增长时下游（工作流画布层级卡片）能收到更新。
 *
 * 注意：不能把 `streamingMessage.createdAt` 编进来 —— 它在每次渲染时重新取
 * `Date.now()`，会制造无意义的签名变化并形成渲染循环。
 */
export function buildLayerMessagesSignature(layers: readonly LayerMessages[]): string {
  return layers
    .map((layer) => {
      const last = layer.messages[layer.messages.length - 1];
      const streaming = layer.streamingMessage;
      const lastKey = last ? `${last.id}:${last.status ?? ''}:${last.content.length}` : '-';
      const streamingKey = streaming
        ? `${streaming.id}:${streaming.clientRequestId ?? ''}:${streaming.status ?? ''}:${streaming.content.length}:${streaming.parts?.length ?? 0}`
        : '0';
      return `${layer.layer}:${layer.sessionIds.join(',')}:${layer.messages.length}:${lastKey}:${streamingKey}:${layer.lifecycle ?? ''}`;
    })
    .join('|');
}
