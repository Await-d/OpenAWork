/**
 * 移动端会话当前 Host 的只读展示（HOST）。
 *
 * 移动端本轮只做展示、不做切换：从会话 metadata 判断是否有 sshConnectionId，
 * 有则显示 `SSH`，否则显示 `本机`。解析失败一律回退 `本机`。
 */

export type MobileSessionHostBadge = '本机' | 'SSH';

export function readSessionHostBadge(metadataJson?: string | null): MobileSessionHostBadge {
  if (!metadataJson) return '本机';
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return '本机';
    const sshConnectionId = (parsed as Record<string, unknown>)['sshConnectionId'];
    return typeof sshConnectionId === 'string' && sshConnectionId.trim().length > 0
      ? 'SSH'
      : '本机';
  } catch {
    return '本机';
  }
}
