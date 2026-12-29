/**
 * team-handoff-event-groups · handoff → 消息流「交接事件行」叠加层群组
 *
 * 把当前会话子树作用域内的 handoff 转成 `ChatRenderHandoffEventGroup[]`，
 * 由 `useTeamRenderGroups` 与通知行 / 派工卡共用同一套按 `createdAt` 插入算法。
 */

import { cleanUserFacingTaskTitle, formatTeamHandoffSummary } from '@openAwork/shared';
import type { ChatRenderHandoffEventGroup } from '../../../components/chat/message/chat-message-group-list.js';
import type { HandoffEntry, LayerNode } from '../../../stores/team/team-events.js';
import { getRoleLayerIdentity } from '../runtime/data/role-layer-identity.js';
import {
  collectTeamScopedHandoffs,
  humanizeTeamFailureReason,
} from './extras/team-current-state.js';

export const DEFAULT_HANDOFF_EVENT_LIMIT = 40;

export interface BuildTeamHandoffEventGroupsInput {
  handoffs: readonly HandoffEntry[];
  layerNodes: ReadonlyMap<string, LayerNode>;
  sessionId: string;
  /** 默认最多保留最近 40 条。 */
  limit?: number;
}

export function buildTeamHandoffEventGroups(
  input: BuildTeamHandoffEventGroupsInput,
): ChatRenderHandoffEventGroup[] {
  const scoped = collectTeamScopedHandoffs({
    handoffs: input.handoffs,
    layerNodes: input.layerNodes,
    sessionId: input.sessionId,
  });
  const limit = Math.max(1, input.limit ?? DEFAULT_HANDOFF_EVENT_LIMIT);

  return scoped
    .map((handoff): ChatRenderHandoffEventGroup => {
      const createdAt = handoff.startedAt ?? handoff.updatedAt;
      const readableSummary = handoff.summary ? cleanUserFacingTaskTitle(handoff.summary, 80) : '';
      const friendlySummary =
        readableSummary ||
        formatTeamHandoffSummary({
          fromRoleLayer: handoff.fromRoleLayer,
          toRoleLayer: handoff.toRoleLayer,
          payload: {},
        });
      const targetSessionId =
        handoff.toSessionId ??
        (handoff.sessionId && handoff.sessionId !== handoff.fromSessionId
          ? handoff.sessionId
          : null);
      const claimedByLabel =
        (targetSessionId ? input.layerNodes.get(targetSessionId)?.displayName?.trim() : '') || null;
      const terminal =
        handoff.state === 'completed' ||
        handoff.state === 'failed' ||
        handoff.state === 'cancelled';
      return {
        kind: 'handoff-event',
        key: `handoff-event:${handoff.id}`,
        createdAt,
        event: {
          id: handoff.id,
          fromLabel: getRoleLayerIdentity(handoff.fromRoleLayer).label,
          toLabel: getRoleLayerIdentity(handoff.toRoleLayer).label,
          toLayerColor: getRoleLayerIdentity(handoff.toRoleLayer).color,
          state: handoff.state,
          summary: friendlySummary,
          failureReason:
            handoff.state === 'failed' ? humanizeTeamFailureReason(handoff.failureReason) : null,
          startedAt: handoff.startedAt ?? handoff.createdAt ?? null,
          endedAt: handoff.endedAt ?? (terminal ? handoff.updatedAt : null),
          claimedByLabel,
        },
      };
    })
    .sort((left, right) => {
      if (left.createdAt !== right.createdAt) {
        return left.createdAt - right.createdAt;
      }
      return left.key.localeCompare(right.key);
    })
    .slice(-limit);
}
