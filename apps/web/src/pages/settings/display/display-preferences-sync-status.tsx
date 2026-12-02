import type { CSSProperties, ReactElement } from 'react';
import { formatServerDateTime } from '@openAwork/shared';
import { BS_GHOST } from '../shared/settings-section-styles.js';
import {
  useDisplayPreferencesSyncStore,
  type DisplayPreferencesSyncStatus,
} from '../../../stores/settings/display-preferences-sync.js';

const ROW: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  // 窄屏（375）下「状态 + 错误摘要 + 重试」必然放不下，允许换行而不是把错误摘要压成省略号。
  flexWrap: 'wrap',
  gap: 8,
  padding: '8px 12px',
  marginBottom: 12,
  borderRadius: 6,
  border: '1px solid var(--border-subtle)',
  background: 'var(--bg-overlay)',
  fontSize: 12,
  color: 'var(--fg-muted)',
};

const DOT: CSSProperties = {
  width: 8,
  height: 8,
  borderRadius: '50%',
  flexShrink: 0,
};

/**
 * 状态点颜色按语义取值（DESIGN-TOKENS 要求 success/warning/danger 必须用对应语义色）：
 * - `pending` 用 warning 而不是 accent —— 它是「有改动还没落地」，与「进行中的正常流程」
 *   （loading 用 accent）不是一件事，混用同一色会让两者在视觉上不可区分。
 */
const DOT_COLORS: Record<DisplayPreferencesSyncStatus, string> = {
  local: 'var(--fg-muted)',
  pending: 'var(--warning)',
  loading: 'var(--accent)',
  synced: 'var(--success)',
  error: 'var(--danger)',
};

const STATUS_TEXT: Record<DisplayPreferencesSyncStatus, string> = {
  // 旧文案是「显示偏好仅保存在本地」，读起来像「这个产品不做同步」，实际语义只是
  // 「本次同步通道没启用」（未登录 / 桌面端本地网关还没就绪 / 首次水合前的一帧）。
  local: '同步通道未启用 — 偏好仅保存于本机',
  pending: '正在保存到账号…',
  loading: '正在读取云端偏好…',
  synced: '已同步到账号',
  error: '同步失败 — 偏好仅在本机生效',
};

const SYNCED_AT_TEXT: CSSProperties = {
  color: 'var(--fg-subtle)',
};

const ERROR_TEXT: CSSProperties = {
  flex: '1 1 120px',
  minWidth: 0,
  color: 'var(--fg-subtle)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

/**
 * `lastSyncedAt` 来自服务端 `updatedAt`（ISO 带 Z）或本地 `toISOString()`，
 * 一律按 UTC 解析后转本地展示——项目内禁止直接 `new Date(str).toLocaleString()`
 * 去格式化服务端时间（详见 AGENTS.md「时间与时区」）。
 */
function formatSyncedAt(value: string | null): string {
  if (!value) {
    return '';
  }
  return formatServerDateTime(value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    fallback: '',
  });
}

/**
 * 显示设置页顶部的同步状态行：让用户明确区分「已同步到账号」和「仅本机」。
 *
 * 五个状态各自回答一个不同的问题，文案不可互换：
 * - `local`：同步没启用（不是「不支持同步」）
 * - `pending`：刚改完，还在防抖窗口里 → 此刻关页面会走 pendingPush 兜底
 * - `loading`：正在拉云端值（首次进入 / 手动重试）
 * - `synced`：已落地，附最近一次同步的本地时间
 * - `error`：失败，给出原因与重试入口
 */
export function DisplayPreferencesSyncStatusRow(): ReactElement {
  const status = useDisplayPreferencesSyncStore((state) => state.status);
  const errorMessage = useDisplayPreferencesSyncStore((state) => state.errorMessage);
  const lastSyncedAt = useDisplayPreferencesSyncStore((state) => state.lastSyncedAt);
  const retry = useDisplayPreferencesSyncStore((state) => state.retry);

  const syncedAtLabel = status === 'synced' ? formatSyncedAt(lastSyncedAt) : '';

  return (
    <div style={ROW}>
      <span style={{ ...DOT, background: DOT_COLORS[status] }} aria-hidden="true" />
      <span role="status" aria-live="polite" style={{ minWidth: 0 }}>
        {STATUS_TEXT[status]}
        {syncedAtLabel ? <span style={SYNCED_AT_TEXT}> · {syncedAtLabel}</span> : null}
      </span>
      {status === 'error' && errorMessage ? <span style={ERROR_TEXT}>{errorMessage}</span> : null}
      {status === 'error' ? (
        <button
          type="button"
          onClick={retry}
          style={{ ...BS_GHOST, marginLeft: 'auto', flexShrink: 0 }}
        >
          重试
        </button>
      ) : null}
    </div>
  );
}
