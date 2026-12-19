import type { CronExecutionRecord } from '@openAwork/web-client';

export type ScheduleExecutionStatusTone = 'success' | 'danger' | 'running' | 'muted';

export interface ScheduleExecutionStatusDescriptor {
  label: string;
  tone: ScheduleExecutionStatusTone;
}

const EXECUTION_STATUS: Readonly<
  Record<CronExecutionRecord['status'], ScheduleExecutionStatusDescriptor>
> = {
  completed: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  running: { label: '运行中', tone: 'running' },
  skipped: { label: '跳过', tone: 'muted' },
  expired: { label: '已过期', tone: 'muted' },
};

export function describeCronExecutionStatus(
  status: CronExecutionRecord['status'],
): ScheduleExecutionStatusDescriptor {
  return EXECUTION_STATUS[status];
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

/** 本地时间 `YYYY-MM-DD HH:mm:ss`；缺失或非法时间显示 `—`。 */
export function formatScheduleTimestamp(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())} ${padTwo(
    date.getHours(),
  )}:${padTwo(date.getMinutes())}:${padTwo(date.getSeconds())}`;
}

/** 单次执行耗时；`finished_at` 缺失（在途 / 网关未记录）或倒挂时显示 `—`。 */
export function formatExecutionDuration(
  startedAt: number,
  finishedAt: number | null | undefined,
): string {
  if (
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt) ||
    typeof finishedAt !== 'number' ||
    !Number.isFinite(finishedAt) ||
    finishedAt < startedAt
  ) {
    return '—';
  }
  const elapsed = finishedAt - startedAt;
  if (elapsed < 1000) return `${elapsed} ms`;
  if (elapsed < 60_000) return `${(elapsed / 1000).toFixed(1)} s`;
  return `${Math.round(elapsed / 60_000)} 分 ${Math.round((elapsed % 60_000) / 1000)} 秒`;
}
