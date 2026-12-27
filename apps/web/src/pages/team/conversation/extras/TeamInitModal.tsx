/**
 * TeamInitModal · 团队会话「初始化阶段」内联卡片
 *
 * 进入接待（reception）会话时，如果该会话还有未完成的初始化清单（teamInit.phase
 * 为 proposed / in_progress），直接在对话区内联展示清单卡片——**不再自动弹出
 * 全屏遮罩弹窗**，不打断用户的输入与浏览。
 *
 * 交互：
 *   - 默认展开内联卡片，复用 TeamInitChecklistBody 的同一份状态与渲染
 *   - 「一键执行全部」一次批量执行全部待确认步骤（失败项汇总原因）
 *   - 仍可逐项确认 / 跳过 / 跳过初始化 / 查看预览
 *   - 点「收起」后收成一条轻量横幅，随时可点「查看 / 继续」手动重新展开
 *   - phase 变为 completed / skipped 后不再渲染
 */

import { useState, type CSSProperties } from 'react';
import { useTeamInitChecklist } from './use-team-init-checklist.js';
import { TeamInitChecklistBody } from './TeamInitChecklist.js';
import { TEAM_CONVERSATION_COLUMN_MAX_WIDTH } from '../team-conversation-column.js';

export interface TeamInitModalProps {
  sessionId: string;
  sessionMetadata?: Record<string, unknown> | null;
}

const INLINE_CARD_STYLE: CSSProperties = {
  width: 'calc(100% - 24px)',
  maxWidth: TEAM_CONVERSATION_COLUMN_MAX_WIDTH,
  margin: '8px auto 0',
  flexShrink: 0,
  maxHeight: '48vh',
  overflow: 'auto',
  borderRadius: 14,
  border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
  background: 'var(--bg-base)',
  boxShadow: 'var(--shadow-sm)',
  padding: '12px 14px',
  display: 'grid',
  gap: 10,
};

const INLINE_HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 12,
};

const INLINE_TITLE_STYLE: CSSProperties = {
  fontSize: 14,
  fontWeight: 800,
  color: 'var(--fg-strong)',
};

const INLINE_DESC_STYLE: CSSProperties = {
  fontSize: 11,
  color: 'var(--fg-muted)',
  lineHeight: 1.5,
  marginTop: 4,
};

const COLLAPSE_BTN_STYLE: CSSProperties = {
  flexShrink: 0,
  padding: '4px 10px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--border-default) 50%, transparent)',
  background: 'var(--bg-overlay)',
  color: 'var(--fg-muted)',
  fontSize: 11,
  fontWeight: 700,
  cursor: 'pointer',
};

const REOPEN_BANNER_STYLE: CSSProperties = {
  width: 'calc(100% - 24px)',
  maxWidth: TEAM_CONVERSATION_COLUMN_MAX_WIDTH,
  margin: '8px auto 0',
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  padding: '8px 12px',
  borderRadius: 12,
  border: '1px solid var(--border-default)',
  background: 'var(--bg-raised)',
  boxShadow: 'var(--shadow-sm)',
};

const REOPEN_BANNER_TITLE_STYLE: CSSProperties = {
  fontSize: 12,
  fontWeight: 800,
  color: 'var(--fg-strong)',
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
};

const REOPEN_BANNER_SUB_STYLE: CSSProperties = {
  fontSize: 11,
  color: 'var(--fg-muted)',
  marginTop: 2,
};

const REOPEN_BANNER_BTN_STYLE: CSSProperties = {
  flexShrink: 0,
  padding: '6px 16px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--accent) 50%, transparent)',
  background: 'var(--accent)',
  color: 'var(--bg-base)',
  fontSize: 12,
  fontWeight: 800,
  cursor: 'pointer',
};

const REOPEN_PROGRESS_PILL_STYLE: CSSProperties = {
  flexShrink: 0,
  fontSize: 10,
  fontWeight: 700,
  padding: '2px 8px',
  borderRadius: 999,
  background: 'color-mix(in srgb, var(--accent) 16%, transparent)',
  color: 'var(--accent)',
};

export function TeamInitModal({ sessionId, sessionMetadata }: TeamInitModalProps) {
  const checklist = useTeamInitChecklist({ sessionId, sessionMetadata });
  const { teamInit, finished } = checklist;
  const hasPlan = Boolean(teamInit) && !finished;

  /** 内联卡片是否被用户收起（默认展开，不依赖空态卡片是否渲染）。 */
  const [collapsed, setCollapsed] = useState(false);

  /**
   * 「记住上一次 props」用 React 官方 render-phase 调整 state 的写法：
   * 渲染期直接 setState，React 会用新值把本次渲染立刻重跑一遍（中间态不提交），
   * 所以既不需要在渲染期读写 ref（React Compiler 会因此让整个组件脱靶）。
   * setState 必须放在条件分支里（相等时完全不调用）。
   */
  const [lastSessionId, setLastSessionId] = useState(sessionId);
  if (lastSessionId !== sessionId) {
    setLastSessionId(sessionId);
    // 切换会话时恢复展开态，避免上一条会话的「收起」带到新会话。
    setCollapsed(false);
  }

  if (!hasPlan || !teamInit) {
    // 没有未完成清单 → 既不显示内联卡片，也不显示重开入口。
    return null;
  }

  const actionableSteps = teamInit.steps.filter((step) => step.status !== 'not_applicable');
  const doneCount = actionableSteps.filter(
    (step) => step.status === 'done' || step.status === 'skipped',
  ).length;
  const total = actionableSteps.length;
  const failedCount = actionableSteps.filter((step) => step.status === 'failed').length;

  if (collapsed) {
    return (
      <div style={REOPEN_BANNER_STYLE} role="status">
        <span aria-hidden style={{ fontSize: 16 }}>
          🧭
        </span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={REOPEN_BANNER_TITLE_STYLE}>
            团队初始化准备未完成
            <span style={REOPEN_PROGRESS_PILL_STYLE}>
              {doneCount}/{total}
            </span>
            {failedCount > 0 ? (
              <span
                style={{
                  ...REOPEN_PROGRESS_PILL_STYLE,
                  background: 'color-mix(in srgb, var(--danger) 16%, transparent)',
                  color: 'var(--danger)',
                }}
              >
                {failedCount} 项失败
              </span>
            ) : null}
          </div>
          <div style={REOPEN_BANNER_SUB_STYLE}>
            可展开一次批量执行全部待确认步骤；失败项会汇总原因，也可直接提需求跳过。
          </div>
        </div>
        <button type="button" style={REOPEN_BANNER_BTN_STYLE} onClick={() => setCollapsed(false)}>
          查看 / 继续
        </button>
      </div>
    );
  }

  return (
    <section style={INLINE_CARD_STYLE} aria-label="团队初始化准备">
      <div style={INLINE_HEADER_STYLE}>
        <div>
          <div style={INLINE_TITLE_STYLE}>开始前的初始化准备</div>
          <div style={INLINE_DESC_STYLE}>
            只读分析会自动后台执行；工具绑定等写操作步骤可由你一次批量执行、逐项确认或稍后处理。
          </div>
        </div>
        <button
          type="button"
          aria-label="收起初始化清单"
          style={COLLAPSE_BTN_STYLE}
          onClick={() => setCollapsed(true)}
        >
          收起
        </button>
      </div>

      <TeamInitChecklistBody checklist={checklist} />
    </section>
  );
}
