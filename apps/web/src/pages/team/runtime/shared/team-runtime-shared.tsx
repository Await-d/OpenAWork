/**
 * team 运行时共享的样式 / 元信息常量。
 *
 * 导出面由 `team-runtime-shared-dead-modules.test.ts` 的 `EXPORT_CONVERGENCE` 锁住：
 * 每个导出都必须在 `pages/team/**` 内有真实消费者，新增导出要先确认真实使用者再改登记表。
 * （`CONV_TYPE_META` 已于 2026-12-09 按台账 TB-016 删除 —— 全仓零具名引用，
 *  会话卡片类型元信息实际由下面的 `MSG_TYPE_META` 承担，别再“补全”回来。）
 */
import type { CSSProperties } from 'react';
import type {
  AgentTeamsMessageCard,
  AgentTeamsReviewCard,
  AgentTeamsTaskCard,
} from '../data/team-runtime-types.js';
import type { IconKey } from './TeamIcons.js';

export const SHELL_BACKGROUND = 'var(--bg-base)';

/** 只供本文件 `PANEL_STYLE` 展开；外部零引用，故不再导出（TB-016，2026-12-09）。 */
const SURFACE_STYLE: CSSProperties = {
  border: '1px solid var(--border-default)',
  background: 'var(--bg-overlay)',
  boxShadow: 'var(--shadow-sm)',
};

export const PANEL_STYLE: CSSProperties = {
  ...SURFACE_STYLE,
  borderRadius: 10,
};

export const PRIORITY_META: Record<
  AgentTeamsTaskCard['priority'],
  { color: string; bg: string; label: string }
> = {
  high: {
    color: 'var(--danger)',
    bg: 'color-mix(in oklch, var(--danger) 14%, transparent)',
    label: '高',
  },
  medium: {
    color: 'var(--warning)',
    bg: 'color-mix(in oklch, var(--warning) 14%, transparent)',
    label: '中',
  },
  low: {
    color: 'var(--fg-muted)',
    bg: 'color-mix(in oklch, var(--fg-muted) 14%, transparent)',
    label: '低',
  },
};

export const MSG_TYPE_META: Record<
  AgentTeamsMessageCard['type'],
  { color: string; icon: IconKey; label: string }
> = {
  update: { color: 'var(--accent)', icon: 'sync', label: '同步' },
  question: { color: 'var(--warning)', icon: 'question', label: '提问' },
  result: { color: 'var(--success)', icon: 'check', label: '结果' },
  error: { color: 'var(--danger)', icon: 'x', label: '阻塞' },
};

export const REVIEW_STATUS_META: Record<
  AgentTeamsReviewCard['status'],
  { color: string; bg: string; label: string }
> = {
  pending: {
    color: 'var(--warning)',
    bg: 'color-mix(in oklch, var(--warning) 14%, transparent)',
    label: '待审',
  },
  approved: {
    color: 'var(--success)',
    bg: 'color-mix(in oklch, var(--success) 14%, transparent)',
    label: '已通过',
  },
  rejected: {
    color: 'var(--danger)',
    bg: 'color-mix(in oklch, var(--danger) 14%, transparent)',
    label: '已驳回',
  },
};

export const REVIEW_TYPE_META: Record<
  AgentTeamsReviewCard['type'],
  { color: string; icon: IconKey; label: string }
> = {
  code: { color: 'var(--accent)', icon: 'code', label: '代码' },
  design: { color: 'var(--accent)', icon: 'design', label: '设计' },
  content: { color: 'var(--warning)', icon: 'content', label: '内容' },
  security: { color: 'var(--danger)', icon: 'security', label: '安全' },
};

export const TREND_META: Record<string, { color: string; icon: IconKey }> = {
  up: { color: 'var(--success)', icon: 'trend-up' },
  down: { color: 'var(--danger)', icon: 'trend-down' },
  stable: { color: 'var(--fg-muted)', icon: 'trend-stable' },
};
