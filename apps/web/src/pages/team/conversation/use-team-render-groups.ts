import { useMemo } from 'react';
import type { SubagentNotice } from '@openAwork/shared';
import type {
  ChatRenderAction,
  ChatRenderDispatchGroup,
  ChatRenderGroup,
  ChatRenderHandoffEventGroup,
} from '../../../components/chat/message/chat-message-group-list.js';
import type { ResolveInlinePermissionActionsFn } from '../../../components/chat/session/ChatPageSections.js';
import type {
  ChatMessage,
  ChatMessagePart,
} from '../../../components/conversation-runtime/messages/support.js';
import {
  appendRenderEntryToMessageGroups,
  groupChatRenderEntries,
} from '../../../components/conversation-runtime/messages/group-render-entries.js';
import {
  buildSubagentNoticeGroups,
  mergeNoticeGroupsIntoRenderGroups,
} from '../../../components/conversation-runtime/messages/subagent-notice-groups.js';
import {
  buildTeamMessageEntries,
  buildTeamStreamingMessageEntry,
} from './build-team-message-entries.js';

export interface UseTeamRenderGroupsInput {
  buildEntryActions: (message: ChatMessage) => ChatRenderAction[];
  messages: ChatMessage[];
  roleLayer: string | null;
  resolveInlinePermissionActions?: ResolveInlinePermissionActionsFn;
  streamBuffer: string;
  streamingSegments: ChatMessagePart[];
  subagentNotices?: SubagentNotice[];
  /** 派工锚点卡（与 chat 侧同口径，从原始消息行派生）。 */
  dispatchAnchors?: ChatRenderDispatchGroup[];
  /** 团队交接事件行（demo `.handoff-event`，按时间插入消息流）。 */
  handoffEventGroups?: ChatRenderHandoffEventGroup[];
  /** 该层消息所属会话 id：附件是磁盘型产物、按会话取流。 */
  sessionId?: string;
  visibleStreaming: boolean;
  /** 当前活跃流的请求 id：只让「同请求」的历史回合展开过程段。 */
  activeStreamClientRequestId?: string | null;
}

/**
 * team 对话消息组装配（流式友好）。
 *
 * 关键不变量：历史 entry / 分组在流式期间保持**引用稳定**（依赖里没有
 * streamBuffer / streamingSegments），token 帧只重建流式占位 entry 并把尾部组
 * 复制一份 —— 消息列表仅尾部组重渲染，`ChatGroupBlock` / `MessageRow` 的
 * React.memo 才能对其余组命中。
 *
 * 通知组的并入（`mergeNoticeGroupsIntoRenderGroups`）仍在每帧执行：通知数量
 * 很少，仅「通知落在组条目跨度内」的组会被拆出新的分段对象。
 */
export function useTeamRenderGroups(input: UseTeamRenderGroupsInput): ChatRenderGroup[] {
  const {
    buildEntryActions,
    messages,
    roleLayer,
    resolveInlinePermissionActions,
    streamBuffer,
    streamingSegments,
    subagentNotices,
    dispatchAnchors,
    handoffEventGroups,
    sessionId,
    visibleStreaming,
    activeStreamClientRequestId,
  } = input;

  const historicalEntries = useMemo(
    () =>
      buildTeamMessageEntries({
        messages,
        roleLayer,
        resolveInlinePermissionActions,
        buildEntryActions,
        sessionId,
        visibleStreaming,
        activeStreamClientRequestId: activeStreamClientRequestId ?? null,
      }),
    [
      activeStreamClientRequestId,
      buildEntryActions,
      messages,
      resolveInlinePermissionActions,
      roleLayer,
      sessionId,
      visibleStreaming,
    ],
  );

  const historicalGroups = useMemo(
    () => groupChatRenderEntries(historicalEntries),
    [historicalEntries],
  );

  const streamingEntry = useMemo(
    () =>
      visibleStreaming
        ? buildTeamStreamingMessageEntry({
            streamBuffer,
            streamingSegments,
            roleLayer,
            resolveInlinePermissionActions,
          })
        : null,
    [resolveInlinePermissionActions, roleLayer, streamBuffer, streamingSegments, visibleStreaming],
  );

  const historicalGroupsWithNotices = useMemo(
    () =>
      mergeNoticeGroupsIntoRenderGroups({
        messageGroups: historicalGroups,
        // 叠加层按时间混排：通知行与派工锚点段共用同一套插入算法。
        noticeGroups: [
          ...buildSubagentNoticeGroups(subagentNotices ?? []),
          ...(dispatchAnchors ?? []),
          ...(handoffEventGroups ?? []),
        ],
      }),
    [dispatchAnchors, handoffEventGroups, historicalGroups, subagentNotices],
  );

  return useMemo(() => {
    if (streamingEntry === null) {
      return historicalGroupsWithNotices;
    }
    // 流式占位（底部的「运行中 / 生成中」状态）必须始终压在对话流最末尾：
    // 先合并通知 / 交接事件 / 派工锚点，再追加流式 entry。若反过来先追加流式
    // entry 再合并，时间戳晚于末条历史消息的叠加层群组会被插到流式状态下方。
    return appendRenderEntryToMessageGroups(historicalGroupsWithNotices, streamingEntry);
  }, [historicalGroupsWithNotices, streamingEntry]);
}
