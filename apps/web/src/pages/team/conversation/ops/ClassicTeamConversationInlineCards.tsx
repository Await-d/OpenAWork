/**
 * classic Team 对话内嵌运营卡
 *
 * 把失败 handoff / 进行中 handoff 映射为 InlineOpsCard，挂在对话流 afterMessages。
 * 澄清不再逐条渲染（避免同一个确认在对话里和任务台重复出现）：只保留 1 张聚合卡，
 * 指向输入框上方的内联「需要你回答」面板（任务与产物 → 待澄清 保留同一份）。仅 classic 路径使用。
 */

import { useMemo, type CSSProperties } from 'react';
import type { ClarificationItem, HandoffEntry } from '../../../../stores/team/team-events.js';
import { isHandoffDismissable } from '../../runtime/data/team-handoff-dismissability.js';
import { getRoleLayerIdentity } from '../../runtime/data/role-layer-identity.js';
import { TeamInlineOpsCard, type InlineOpsAction } from './TeamInlineOpsCard.js';
import { TEAM_CONVERSATION_COLUMN_MAX_WIDTH } from '../team-conversation-column.js';
import './classic-team-conversation-inline-cards.css';

export interface ClassicTeamConversationInlineCardsProps {
  /** 是否有权限处置运行树失败项（决定「关闭」入口是否可出现）。 */
  readonly canActOnRuntimeFailures?: boolean;
  readonly dismissingHandoffIds?: readonly string[];
  readonly failedHandoffs?: readonly HandoffEntry[];
  readonly pendingClarifications?: readonly ClarificationItem[];
  readonly runningHandoffs?: readonly HandoffEntry[];
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly onRetryFailed?: () => void;
  readonly onFocusWorkbench?: () => void;
}

const LIST_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '4px 0 8px',
  // 渲染在对话流尾部（内容列内）：与 composer / 空态卡片 / 引导条共用同一条
  // 860px 居中内容轴。classic 对话区在宽屏下远宽于卡片，只给 width 不给
  // alignSelf 会让卡片贴着内容列左侧、右侧空一大片。
  width: '100%',
  maxWidth: TEAM_CONVERSATION_COLUMN_MAX_WIDTH,
  alignSelf: 'center',
};

function formatTime(ts?: number): string | undefined {
  if (!ts || !Number.isFinite(ts)) return undefined;
  return new Date(ts).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ClassicTeamConversationInlineCards({
  canActOnRuntimeFailures = false,
  dismissingHandoffIds = [],
  failedHandoffs = [],
  pendingClarifications = [],
  runningHandoffs = [],
  onDismissFailed,
  onRetryFailed,
  onFocusWorkbench,
}: ClassicTeamConversationInlineCardsProps) {
  const cards = useMemo(() => {
    const items: Array<{
      id: string;
      tone: 'progress' | 'block' | 'fail' | 'done';
      title: string;
      body?: string;
      timeLabel?: string;
      code?: string;
      actions?: InlineOpsAction[];
    }> = [];

    if (pendingClarifications.length > 0) {
      items.push({
        id: 'clarify-aggregate',
        tone: 'block',
        title: `还有 ${pendingClarifications.length} 项澄清需要你确认`,
        body: '已在输入框上方展开，可直接选择或填写回答；也可到「任务与产物 → 待澄清」查看全部。',
        actions: [
          {
            id: 'open-workbench',
            label: '打开任务台',
            variant: 'primary',
            onClick: onFocusWorkbench,
          },
        ],
      });
    }

    for (const handoff of failedHandoffs.slice(0, 4)) {
      const from = getRoleLayerIdentity(handoff.fromRoleLayer).short;
      const to = getRoleLayerIdentity(handoff.toRoleLayer).short;
      const title = handoff.summary?.trim() || `${from} → ${to} 失败`;
      const dismissing = dismissingHandoffIds.includes(handoff.id);
      const dismissAction: InlineOpsAction | null =
        canActOnRuntimeFailures && onDismissFailed && isHandoffDismissable(handoff)
          ? {
              id: 'dismiss',
              label: dismissing ? '关闭中…' : '关闭',
              variant: 'ghost',
              className: 'team-classic-inline-cards__dismiss',
              ariaLabel: `关闭失败项 ${handoff.id}`,
              disabled: dismissing,
              onClick: () => onDismissFailed([handoff.id]),
            }
          : null;
      items.push({
        id: `fail-${handoff.id}`,
        tone: 'fail',
        title,
        body:
          handoff.failureReason?.trim() ||
          (handoff.recoverableFailure ? '可重试失败' : '任务失败，请查看详情'),
        timeLabel: formatTime(handoff.endedAt ?? handoff.updatedAt),
        actions: [
          ...(onRetryFailed
            ? [
                {
                  id: 'retry',
                  label: '重试失败',
                  variant: 'danger' as const,
                  onClick: onRetryFailed,
                },
              ]
            : []),
          {
            id: 'workbench',
            label: '查看任务台',
            onClick: onFocusWorkbench,
          },
          ...(dismissAction ? [dismissAction] : []),
        ],
      });
    }

    // 进行中 handoff：最多 2 条进度卡，避免刷屏
    for (const handoff of runningHandoffs.slice(0, 2)) {
      const to = getRoleLayerIdentity(handoff.toRoleLayer).short;
      items.push({
        id: `run-${handoff.id}`,
        tone: 'progress',
        title: handoff.summary?.trim() || `${to} 运行中`,
        body: `${getRoleLayerIdentity(handoff.fromRoleLayer).short} → ${to}`,
        timeLabel: formatTime(handoff.startedAt ?? handoff.updatedAt),
        actions: onFocusWorkbench
          ? [
              {
                id: 'workbench',
                label: '定位任务',
                onClick: onFocusWorkbench,
              },
            ]
          : undefined,
      });
    }

    return items;
  }, [
    canActOnRuntimeFailures,
    dismissingHandoffIds,
    failedHandoffs,
    onDismissFailed,
    onFocusWorkbench,
    onRetryFailed,
    pendingClarifications,
    runningHandoffs,
  ]);

  if (cards.length === 0) return null;

  return (
    <div style={LIST_STYLE} data-team-classic-inline-cards="true">
      {cards.map((card) => (
        <div
          key={card.id}
          data-team-ops-card-id={card.id}
          data-team-attention-anchor={
            card.tone === 'fail' || card.tone === 'block' ? 'true' : undefined
          }
        >
          <TeamInlineOpsCard
            tone={card.tone}
            title={card.title}
            body={card.body}
            timeLabel={card.timeLabel}
            code={card.code}
            actions={card.actions}
          />
        </div>
      ))}
    </div>
  );
}
