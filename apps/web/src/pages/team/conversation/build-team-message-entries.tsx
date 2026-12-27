import type {
  ChatRenderAction,
  ChatRenderEntry,
} from '../../../components/chat/message/chat-message-group-list.js';
import {
  renderChatMessageContentWithOptions,
  renderStreamingChatMessageContentWithOptions,
} from '../../../components/chat/session/ChatPageSections.js';
import type {
  ChatMessage,
  ChatMessagePart,
} from '../../../components/conversation-runtime/messages/support.js';
import {
  getRoleLayerIdentity,
  getRoleLayerIdentityFromAgentId,
} from '../runtime/data/role-layer-identity.js';
import { TeamRuntimeNoticeCard } from './extras/TeamRuntimeNoticeCard.js';
import { parseTeamRuntimeNoticeFromMessage } from './extras/team-runtime-notice.js';
import type { ResolveInlinePermissionActionsFn } from '../../../components/chat/session/ChatPageSections.js';

export const TEAM_STREAMING_MESSAGE_ID = 'team-streaming-assistant';

export interface BuildTeamMessageEntriesInput {
  buildEntryActions: (message: ChatMessage) => ChatRenderAction[];
  messages: ChatMessage[];
  roleLayer: string | null;
  resolveInlinePermissionActions?: ResolveInlinePermissionActionsFn;
  /**
   * 该层消息所属会话 id。附件是磁盘型产物、按会话取流，缺省会让文件卡片下载失败、
   * 音视频引用降级为文件卡片。
   */
  sessionId?: string;
  visibleStreaming: boolean;
}

/**
 * 历史消息 → 渲染 entry（不含流式占位消息）。
 *
 * 与 `buildTeamStreamingMessageEntry` 拆开是为了让本结果在流式期间保持**引用
 * 稳定**：token 帧只重建流式 entry，历史 entry / 分组前缀才能整段复用
 * （见 `useTeamRenderGroups`）。依赖里不要引入 streamBuffer / streamingSegments。
 */
export function buildTeamMessageEntries(input: BuildTeamMessageEntriesInput): ChatRenderEntry[] {
  const seenMessageIds = new Set<string>();
  const messages = input.messages.filter((message) => {
    if (seenMessageIds.has(message.id)) {
      return false;
    }
    if (input.visibleStreaming && message.id === TEAM_STREAMING_MESSAGE_ID) {
      return false;
    }
    seenMessageIds.add(message.id);
    return true;
  });

  return messages.map((message) => {
    const messageIdentity =
      message.role === 'assistant'
        ? message.agentId
          ? getRoleLayerIdentityFromAgentId(message.agentId)
          : getRoleLayerIdentity(input.roleLayer)
        : null;

    return {
      message,
      renderContent: (m) => {
        // 团队运行时提示消息（⚠️ PM1 规划未能完成 / ❌ 层任务执行失败 …）渲染成
        // 结构化卡片（标题 + 原因 + 下一步 + 可折叠技术详情），不再铺成文字墙。
        if (m.role === 'assistant') {
          const notice = parseTeamRuntimeNoticeFromMessage(m);
          if (notice) {
            return <TeamRuntimeNoticeCard notice={notice} />;
          }
        }
        return renderChatMessageContentWithOptions(m, {
          presentationMode: 'team',
          resolveInlinePermissionActions: input.resolveInlinePermissionActions,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          /**
           * team 没有「单条活跃请求 id」可用：多层级各自跑、各自有 requestId，
           * 而主会话的 startStream 也没把 requestId 落进 state，因此拿不到
           * chat 那边的 `activeStreamClientRequestId`。这里用**本视图是否在流式**
           * 做近似：跑的时候整段过程保留展开，跑完再折。
           *
           * 取舍：流式期间更早的历史轮次也会保持展开（多显示过程，不丢信息）；
           * 反过来用 `message.status` 判定则会把**正在跑**的那一轮提前折叠，
           * 那才是用户会立刻察觉的错误方向。
           */
          turnActive: input.visibleStreaming,
        });
      },
      ...(message.role === 'assistant'
        ? {
            groupIdentityKey:
              message.agentId?.trim() ||
              (input.roleLayer ? `layer:${input.roleLayer}` : 'layer:fallback'),
            identityOverride: {
              color: messageIdentity?.color,
              displayName: messageIdentity?.label ?? '团队',
              icon: messageIdentity?.icon,
              initials: messageIdentity?.initials,
            },
          }
        : {}),
      actions: input.buildEntryActions(message),
    };
  });
}

export interface BuildTeamStreamingMessageEntryInput {
  roleLayer: string | null;
  resolveInlinePermissionActions?: ResolveInlinePermissionActionsFn;
  streamBuffer: string;
  streamingSegments: ChatMessagePart[];
}

/**
 * 流式占位消息 → 渲染 entry。每个流式帧重建属预期行为（内容在变），
 * 该 entry 不得被任何跨帧缓存复用。
 */
export function buildTeamStreamingMessageEntry(
  input: BuildTeamStreamingMessageEntryInput,
): ChatRenderEntry {
  const streamingMessage: ChatMessage = {
    id: TEAM_STREAMING_MESSAGE_ID,
    role: 'assistant',
    content: input.streamBuffer.trim().length > 0 ? input.streamBuffer : '团队正在处理中…',
    ...(input.streamingSegments.length > 0 ? { parts: input.streamingSegments } : {}),
    ...(input.roleLayer ? { agentId: input.roleLayer } : {}),
    status: 'streaming',
  };
  const streamingIdentity = streamingMessage.agentId
    ? getRoleLayerIdentityFromAgentId(streamingMessage.agentId)
    : getRoleLayerIdentity(input.roleLayer);
  return {
    message: streamingMessage,
    renderContent: (m) =>
      renderStreamingChatMessageContentWithOptions(m, {
        presentationMode: 'team',
        resolveInlinePermissionActions: input.resolveInlinePermissionActions,
        // 流式占位消息本身就是「回合进行中」。
        turnActive: true,
      }),
    groupIdentityKey:
      streamingMessage.agentId?.trim() ||
      (input.roleLayer ? `layer:${input.roleLayer}` : 'layer:fallback'),
    identityOverride: {
      color: streamingIdentity.color,
      displayName: streamingIdentity.label,
      icon: streamingIdentity.icon,
      initials: streamingIdentity.initials,
    },
    actions: [],
  };
}
