/**
 * 规划层进度展示文案（纯函数）。
 *
 * 进度来自 PM1 / PM2 非流式 LLM 调用的 `planning.progress` 事件 / runtime 快照：
 * 阶段名、第几次尝试、累计阶段耗时、最近心跳、重试倒计时与原因。这里只负责把
 * 这些数值转成用户可读的单行摘要，不猜测模型是否卡住（那由心跳是否继续推进
 * 与后端单次调用超时负责）。
 */

import type { TeamPlanningProgressEntry } from '../../../../stores/team/team-events.js';

export function formatPlanningProgressDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0 ? `${totalMinutes} 分 ${seconds} 秒` : `${totalMinutes} 分钟`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
}

export function formatPlanningProgressHeartbeat(heartbeatAt: number, now: number): string {
  const agoMs = Math.max(0, now - heartbeatAt);
  const seconds = Math.floor(agoMs / 1000);
  if (seconds < 2) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时前`;
}

export function formatPlanningProgressSummary(
  progress: TeamPlanningProgressEntry,
  now: number,
): string {
  const stageElapsed = formatPlanningProgressDuration(Math.max(0, now - progress.stageStartedAt));
  const heartbeat = formatPlanningProgressHeartbeat(progress.heartbeatAt, now);
  if (progress.status === 'retrying') {
    const remainingMs = Math.max(0, (progress.retryAt ?? now) - now);
    const countdown = remainingMs <= 0 ? '即将' : `${Math.ceil(remainingMs / 1000)} 秒后`;
    const rawReason = progress.reason?.trim() ?? '';
    const reasonPreview = rawReason.length > 60 ? `${rawReason.slice(0, 59)}…` : rawReason;
    const reason = reasonPreview ? ` · 原因：${reasonPreview}` : '';
    return [
      `模型重试等待中（${countdown}开始第 ${progress.attempt + 1} 次模型调用）`,
      `「${progress.stageLabel}」阶段耗时 ${stageElapsed}${reason}`,
      `最近心跳 ${heartbeat}`,
    ].join(' · ');
  }
  return [
    `正在调用规划模型「${progress.stageLabel}」`,
    '模型请求中',
    `第 ${progress.attempt} 次模型调用`,
    `阶段耗时 ${stageElapsed}`,
    `最近心跳 ${heartbeat}`,
  ].join(' · ');
}
