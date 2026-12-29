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
  resolveRoleLayerFromAgentId,
} from '../runtime/data/role-layer-identity.js';
import { isMessageInActiveTurn } from '../../../components/conversation-runtime/messages/request-id.js';
import { TeamRuntimeNoticeCard } from './extras/TeamRuntimeNoticeCard.js';
import { parseTeamRuntimeNoticeFromMessage } from './extras/team-runtime-notice.js';
import type { ResolveInlinePermissionActionsFn } from '../../../components/chat/session/ChatPageSections.js';

export const TEAM_STREAMING_MESSAGE_ID = 'team-streaming-assistant';

/**
 * 消息分组身份 key。
 *
 * 历史消息的 `agentId` 可能是具体 agent（如 `hephaestus` / `atlas`），也可能是
 * 层级名或缺失；流式占位消息则固定用 `roleLayer`。必须先反解到所属层级再比较，
 * 否则同一层的「执行层」历史消息与实时流式消息会被拆成上下两个分组（与 chat
 * 相邻同角色消息合并成一组的行为不一致，底部实时消息会另起一个头像/标题头）。
 */
function resolveTeamGroupIdentityKey(
  agentId: string | undefined,
  roleLayer: string | null,
): string {
  const normalizedAgentId = agentId?.trim();
  if (normalizedAgentId) {
    return resolveRoleLayerFromAgentId(normalizedAgentId) ?? normalizedAgentId;
  }
  return roleLayer?.trim() || 'layer:fallback';
}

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
  /**
   * 当前活跃流的请求 id。历史消息是否展开执行过程必须按「消息所属请求 === 当前
   * 活跃请求」判定；拿全局 `visibleStreaming` 近似会在发送瞬间把所有历史回合的
   * 过程段一起展开（旧方案 / 历史工具输出整屏铺开），刷新回快照后又全部折回。
   */
  activeStreamClientRequestId?: string | null;
}

/**
 * 历史消息 → 渲染 entry（不含流式占位消息）。
 *
 * 与 `buildTeamStreamingMessageEntry` 拆开是为了让本结果在流式期间保持**引用
 * 稳定**：token 帧只重建流式 entry，历史 entry / 分组前缀才能整段复用
 * （见 `useTeamRenderGroups`）。依赖里不要引入 streamBuffer / streamingSegments。
 */
export function buildTeamMessageEntries(input: BuildTeamMessageEntriesInput): ChatRenderEntry[] {
  const activeStreamClientRequestId = input.activeStreamClientRequestId ?? null;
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
           * 过程段是否展开按**请求归属**判定：只有属于当前活跃流的回合（含其
           * 中间轮 `:assistant:N`）保持展开。不能拿「本视图是否在流式」或
           * `message.status` 代替：前者会在发送瞬间把全部历史回合的过程段一起
           * 展开（旧工具卡 / 历史方案整屏铺出，刷新后又折回），后者会把网关按轮
           * 落库、下一轮开始即标记 completed 的中间轮提前折叠。
           */
          turnActive: isMessageInActiveTurn(message.clientRequestId, activeStreamClientRequestId),
        });
      },
      ...(message.role === 'assistant'
        ? {
            groupIdentityKey: resolveTeamGroupIdentityKey(message.agentId, input.roleLayer),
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
    groupIdentityKey: resolveTeamGroupIdentityKey(streamingMessage.agentId, input.roleLayer),
    identityOverride: {
      color: streamingIdentity.color,
      displayName: streamingIdentity.label,
      icon: streamingIdentity.icon,
      initials: streamingIdentity.initials,
    },
    actions: [],
  };
}
