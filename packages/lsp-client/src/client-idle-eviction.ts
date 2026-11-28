/**
 * 语言服务进程缓存的淘汰判据（纯函数，零副作用、零 DOM、零 I/O）。
 *
 * 为什么需要它：`LSPManager.clients` 的键是 `serverId::root`，每出现一个新的项目根
 * （另一个仓库，或同一 monorepo 的不同子包）就会新起一组
 * `typescript-language-server` + `tsserver`，**且从不退出**。实测单组 tsserver 在
 * 大仓库上可涨到 2GB 以上，三组并存就吃掉 4GB——网关主进程自身只有约 300MB，
 * cgroup 却被撑到 7GB，排查时极易被误判成「网关本身内存泄漏」。
 *
 * 判据只有两条，任一满足即淘汰：
 *   1. **数量上限**：按最后使用时间降序排列，排名超过 `maxLive` 的淘汰；
 *   2. **空闲超时**：距最后使用超过 `idleTtlMs` 的淘汰。
 *
 * 传 `maxLive <= 0` 或 `idleTtlMs <= 0` 表示关闭该条判据（用于排障时回到旧行为）。
 * 调用方应在**刚 spawn 出新 client 之后**调用本函数：新 client 的
 * `lastUsedAt === now`，排名稳定靠前，因此不会被自己刚触发的那一轮淘汰掉。
 */
export interface SelectIdleClientsToEvictInput<TClient> {
  clients: readonly TClient[];
  lastUsedAt: ReadonlyMap<TClient, number>;
  now: number;
  /** 空闲多久算「可以关掉」，单位毫秒；`<= 0` 关闭该判据。 */
  idleTtlMs: number;
  /** 最多保留多少个运行中的语言服务；`<= 0` 关闭该判据。 */
  maxLive: number;
}

export function selectIdleClientsToEvict<TClient>(
  input: SelectIdleClientsToEvictInput<TClient>,
): TClient[] {
  const { clients, lastUsedAt, now, idleTtlMs, maxLive } = input;
  if (clients.length === 0) {
    return [];
  }

  // 降序：最久未使用的排在最后，先被淘汰。
  const ranked = [...clients].sort((a, b) => (lastUsedAt.get(b) ?? 0) - (lastUsedAt.get(a) ?? 0));

  const victims: TClient[] = [];
  for (let index = 0; index < ranked.length; index += 1) {
    const client = ranked[index];
    if (client === undefined) {
      continue;
    }
    const overLimit = maxLive > 0 && index >= maxLive;
    const lastUsed = lastUsedAt.get(client) ?? 0;
    const idleTooLong = idleTtlMs > 0 && now - lastUsed > idleTtlMs;
    if (overLimit || idleTooLong) {
      victims.push(client);
    }
  }

  return victims;
}
