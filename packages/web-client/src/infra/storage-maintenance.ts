import { authHeader, expectJson, fetchWithTimeout, jsonAuthHeaders } from '../gateway/http.js';

/** 表级占用。`dbstat` 全库扫描，网关侧带 10 分钟缓存。 */
export interface StorageTableUsage {
  name: string;
  bytes: number;
}

export interface StorageDirectoryUsage {
  name: string;
  bytes: number;
  files: number;
}

export interface StorageOverview {
  /** SQLite 逻辑大小（`page_count * page_size`），不含 WAL。 */
  databaseBytes: number;
  walBytes: number;
  /** 空闲页字节：只有 `VACUUM`（或紧凑副本）能收回。 */
  freeBytes: number;
  pageCount: number;
  freelistCount: number;
  tableUsage: StorageTableUsage[] | null;
  tableUsageComputedAt: number | null;
  directories: StorageDirectoryUsage[];
}

export interface StoragePruneCounts {
  sessionRunEvents: number;
  sessionEntries: number;
  sessionSnapshots: number;
}

export interface StoragePrunePreview extends StoragePruneCounts {
  olderThanDays: number;
  cutoff: string;
  /** 为 true 时真实待删行数 ≥ 返回值（计数被扫描上限截断）。 */
  truncated: boolean;
}

export interface StoragePruneResult extends StoragePruneCounts {
  olderThanDays: number;
  cutoff: string;
  /** 为 true 时本轮触到单次上限，还有剩余需要再执行一次。 */
  exhausted: boolean;
}

export interface StorageMaintenanceClient {
  readOverview(
    token: string,
    options?: { analyzeTables?: boolean; signal?: AbortSignal },
  ): Promise<StorageOverview>;
  previewPrune(
    token: string,
    olderThanDays: number,
    options?: { signal?: AbortSignal },
  ): Promise<StoragePrunePreview>;
  runPrune(
    token: string,
    olderThanDays: number,
    options?: { signal?: AbortSignal },
  ): Promise<StoragePruneResult>;
}

export function createStorageMaintenanceClient(gatewayUrl: string): StorageMaintenanceClient {
  const base = `${gatewayUrl.replace(/\/$/, '')}/settings/storage`;
  return {
    async readOverview(token, options) {
      const query = options?.analyzeTables === true ? '?analyze=1' : '';
      const response = await fetchWithTimeout(`${base}/overview${query}`, {
        headers: authHeader(token),
        signal: options?.signal,
        // 表级分析要扫全库（10 GB 量级约一分钟），默认超时撑不住。
        timeoutMs: options?.analyzeTables === true ? 180_000 : 20_000,
      });
      return expectJson<StorageOverview>(response, '读取存储占用');
    },
    async previewPrune(token, olderThanDays, options) {
      const response = await fetchWithTimeout(`${base}/prune/preview`, {
        method: 'POST',
        headers: jsonAuthHeaders(token),
        body: JSON.stringify({ olderThanDays }),
        signal: options?.signal,
      });
      return expectJson<StoragePrunePreview>(response, '预览历史明细清理');
    },
    async runPrune(token, olderThanDays, options) {
      const response = await fetchWithTimeout(`${base}/prune/run`, {
        method: 'POST',
        headers: jsonAuthHeaders(token),
        body: JSON.stringify({ olderThanDays }),
        signal: options?.signal,
        // 单次上限 20 万行、分批删除：给它足够长的时间而不是让前端先放弃。
        timeoutMs: 300_000,
      });
      return expectJson<StoragePruneResult>(response, '执行历史明细清理');
    },
  };
}
