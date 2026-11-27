/**
 * team composer 底部「发送目标」栏。
 *
 * 从 `TeamConversationLayout.tsx` 抽出的 team-only chrome：原实现是哑视图层里的
 * 内联 JSX（4 层嵌套）+ 与它配对的 16 行派生，职责完整但散落在两端，见
 * `.agentdocs/workflow/team-20261127-发送目标栏抽离.md`。
 *
 * 设计约束（与抽离前逐字一致，勿擅自"优化"）：
 * - 样式全部内联，值不得改动：`gap: 8` / `fontSize: 12` / `color: var(--fg-muted)`
 *   与省略号四件套（`minWidth: 0` + `overflow: hidden` + `textOverflow: ellipsis`
 *   + `whiteSpace: nowrap`）。改任一值都会改变三视口下的布局表现。
 * - 「回到接待」按钮**不得**写内联 `background`：内联样式优先于 CSS，会压掉
 *   `.team-v2-control` 的 hover / active / focus-visible 规则，按钮退化成静态色块。
 * - `canReturnToReception` 的自我回环保护（`receptionSessionId !== sessionId`）不可去掉：
 *   当前会话本身就是接待层时再提供「回到接待」等于给一个点了没反应的按钮。
 */

import { getRoleLayerIdentity } from '../../runtime/data/role-layer-identity.js';
import { readRoleInstanceDisplayName } from '../team-conversation-view-helpers.js';
import type { CSSProperties } from 'react';

/** 当前 session 的接收身份；与多层历史面板的选中层无关。 */
export interface TeamComposerRecipient {
  roleLayer: string | null;
  displayName?: string | null;
  sessionMetadata: Record<string, unknown> | null;
  receptionSessionId?: string | null;
  onOpenSession?: (sessionId: string) => void;
}

export interface TeamComposerRecipientView {
  /** 已做回落链的展示名，例如「接待」「前端执行成员」「执行层」「未指定」。 */
  label: string;
  /** 去除首尾空白后的接待层 sessionId；无值时为 `null`。 */
  receptionSessionId: string | null;
  /** 是否渲染「回到接待」入口。 */
  canReturnToReception: boolean;
}

/**
 * 把 `composerRecipient` 归一成可直接渲染的视图模型。
 *
 * 回落链（顺序不可调换，既有测试按此顺序断言）：
 * `reception` → `'接待'`；否则 `displayName.trim()` →
 * `sessionMetadata.teamRoleInstance.displayName` →
 * 角色身份 `label`（`'团队'` 视为未指定 → `'未指定'`）。
 */
export function resolveTeamComposerRecipientView(
  recipient: TeamComposerRecipient | undefined,
  sessionId: string | null,
): TeamComposerRecipientView | null {
  if (!recipient) return null;

  const roleIdentity = getRoleLayerIdentity(recipient.roleLayer);
  const label =
    recipient.roleLayer === 'reception'
      ? '接待'
      : recipient.displayName?.trim() ||
        readRoleInstanceDisplayName(recipient.sessionMetadata ?? null) ||
        (roleIdentity.label === '团队' ? '未指定' : roleIdentity.label);
  const receptionSessionId = recipient.receptionSessionId?.trim() || null;
  const canReturnToReception = Boolean(
    recipient.roleLayer &&
    recipient.roleLayer !== 'reception' &&
    receptionSessionId &&
    receptionSessionId !== sessionId &&
    recipient.onOpenSession,
  );

  return { label, receptionSessionId, canReturnToReception };
}

const BAR_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  minWidth: 0,
  fontSize: 12,
  color: 'var(--fg-muted)',
};

const LABEL_STYLE: CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const RETURN_BUTTON_STYLE: CSSProperties = { flexShrink: 0, fontSize: 12 };

export function TeamComposerRecipientBar({
  recipient,
  sessionId,
}: {
  recipient?: TeamComposerRecipient;
  sessionId: string | null;
}) {
  const view = resolveTeamComposerRecipientView(recipient, sessionId);
  if (!view || !recipient) return null;

  const text = `发送给：${view.label}`;
  const { receptionSessionId } = view;

  return (
    <div style={BAR_STYLE}>
      <span title={text} style={LABEL_STYLE}>
        {text}
      </span>
      {view.canReturnToReception ? (
        <button
          type="button"
          className="team-v2-control team-v2-control--surface"
          style={RETURN_BUTTON_STYLE}
          onClick={() => {
            if (receptionSessionId) recipient.onOpenSession?.(receptionSessionId);
          }}
        >
          回到接待
        </button>
      ) : null}
    </div>
  );
}
