/**
 * 本端已确认处理完毕的权限请求登记表。
 *
 * 审批成功 / 404 / 409 / 收到 `permission_replied` 事件后登记。
 * 快照轮询（`/status`、`/recovery`）与 attach 事件重放在审批写库前后可能交错返回旧数据，
 * 若不过滤，会把刚关闭的权限卡片重新弹回界面；用户再点一次就会得到服务端的幂等 409。
 *
 * requestId 是服务端生成的 UUID，不会复用，因此登记后永久视为已处理是安全的；
 * 用 FIFO 上限兜底，防止长会话无限增长。
 */
const MAX_TRACKED_RESOLVED_PERMISSION_REQUEST_IDS = 500;
const resolvedPermissionRequestIds = new Set<string>();

export function markPermissionRequestResolved(requestId: string): void {
  if (requestId.length === 0 || resolvedPermissionRequestIds.has(requestId)) {
    return;
  }
  resolvedPermissionRequestIds.add(requestId);
  if (resolvedPermissionRequestIds.size > MAX_TRACKED_RESOLVED_PERMISSION_REQUEST_IDS) {
    const oldest = resolvedPermissionRequestIds.values().next().value;
    if (typeof oldest === 'string') {
      resolvedPermissionRequestIds.delete(oldest);
    }
  }
}

export function isPermissionRequestLocallyResolved(requestId: string): boolean {
  return resolvedPermissionRequestIds.has(requestId);
}

/**
 * 过滤掉本端已处理的权限请求。无命中时原样返回入参，保持调用方的引用稳定
 * （快照合并依赖 `preserveEqualList` / React state 的 Object.is 短路）。
 */
export function filterLocallyResolvedPermissionRequests<T extends { requestId: string }>(
  requests: readonly T[],
): T[] {
  if (resolvedPermissionRequestIds.size === 0) {
    return requests as T[];
  }
  let filtered: T[] | null = null;
  for (let index = 0; index < requests.length; index += 1) {
    const request = requests[index]!;
    if (resolvedPermissionRequestIds.has(request.requestId)) {
      if (filtered === null) {
        filtered = requests.slice(0, index);
      }
      continue;
    }
    if (filtered !== null) {
      filtered.push(request);
    }
  }
  return filtered ?? (requests as T[]);
}

export function resetLocallyResolvedPermissionRequestsForTesting(): void {
  resolvedPermissionRequestIds.clear();
}
