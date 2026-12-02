/**
 * 网关自身的存储与运行配置客户端。
 *
 * 两个接口，语义不同但同源：
 * - `GET /sessions/system/storage`：进程**实际**用的数据目录 / SQLite 路径，
 *   以及「已写入配置、等待重启」的状态。
 * - `GET|PUT|DELETE /sessions/system/config` + `POST .../storage/migrate`：
 *   引导配置（bootstrap）的读写与数据目录迁移。
 *
 * 路径挂在 `/sessions/` 前缀下与 `ports.ts` 同一取舍：`apps/web/nginx.conf` 只把
 * `/api/`、`/auth/`、`/sessions/` 转发给网关，裸 `/system/...` 会被 SPA 回退吃掉。
 *
 * **生效模型是「两步走」**：写入只落引导配置 + 拷数据，真正的切换发生在网关下次
 * 启动。客户端拿到的 `pendingRestart` / `pendingKeys` 就是「已保存但还没生效」的
 * 唯一判据——不要自己拿本地 state 猜。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  fetchWithTimeout,
  HttpError,
  isGenericFetchErrorMessage,
  readJsonErrorData,
} from '../gateway/http.js';

export type GatewayStoragePathSource = 'bootstrap' | 'env' | 'legacy' | 'default';

export interface GatewayStorageInfo {
  /** 下次启动会使用的数据根目录（绝对路径）。 */
  dataDir: string;
  dataDirSource: GatewayStoragePathSource;
  /** 下次启动会使用的 SQLite 文件路径；`:memory:` 原样返回。 */
  databasePath: string;
  databasePathSource: GatewayStoragePathSource;
  /** 是否检测到容器运行时。只影响文案，不要拿它做行为判定。 */
  containerized: boolean;
  platform: string;
  /** 本进程启动时实际使用的数据目录。 */
  bootedDataDir: string;
  /** `bootedDataDir !== dataDir` 即为「已保存、等待重启」。 */
  pendingRestart: boolean;
  bootstrapPath: string;
  /**
   * 引导配置能否跨容器重建存活。
   *
   * 为 `false` 时界面**必须**提示「还要同步改 compose 的 env / 卷」——容器重建后
   * 引导配置文件消失，网关会静默回落到 `OPENAWORK_DATA_DIR`。
   */
  bootstrapPersistent: boolean;
  /**
   * 上一次迁移旧目录清理的状态。
   *
   * **不要**用「`bootstrap.pendingCleanupDataDir` 有值 + 已重启」自己推断：清理是
   * fire-and-forget 的（19GB 要几十秒），那几十秒里登记本来就还在，推断结果会是
   * 「失败」，而真实情况只是「还没删完」。只有 `failed` 才需要告警。
   */
  pendingCleanupState: 'none' | 'in-progress' | 'failed' | 'done';
}

export interface GatewayBootstrapConfig {
  dataDir?: string;
  /**
   * 迁移**之前**的目录（回滚目标）。
   *
   * 由迁移成功时写入。UI 据此判断「能不能回滚」并展示会回到哪个目录——
   * 没有它就只能靠猜 env，而迁移后 env 往往已被部署方改成新目录。
   */
  previousDataDir?: string;
  /**
   * 待清理的旧目录（迁移成功后写入，**网关重启并确认新目录可用后**自动删除）。
   *
   * 迁移那一刻不能删：当前进程仍在旧目录上跑（SQLite fd、产物索引、文件备份全
   * 指向它），当场 `rm -rf` 会让运行中的网关立刻坏掉。所以删除被推到下次启动，
   * 用户不需要额外操作。
   *
   * 重启后这个键会被消费掉，`previousDataDir` 一并清空（旧目录没了，回滚入口
   * 跟着消失）——这就是「自动清理」的代价，UI 必须说明。
   */
  pendingCleanupDataDir?: string;
  port?: number;
  sessionAutoDeleteIdleDays?: number;
  cronMaxConcurrent?: number;
  updatedAt?: string;
}

export interface GatewayRuntimeConfig {
  bootstrap: GatewayBootstrapConfig | null;
  bootstrapPath: string;
  bootstrapPersistent: boolean;
  effective: {
    port: number;
    dataDir: string;
    dataDirSource: GatewayStoragePathSource;
  };
  /** 写入但尚未生效的字段名（`dataDir` / `port`）。 */
  pendingKeys: string[];
}

export interface StorageMigrationResult {
  from: string;
  to: string;
  filesCopied: number;
  bytesCopied: number;
  databaseSnapshotBytes: number;
  /**
   * 旧目录已保留（**仅限重启前**）。重启后它会被自动清理。
   *
   * 保留字段而不是改名，是为了不让既有调用方一次性全改；语义看
   * `pendingCleanupDir`——那个才是「接下来会发生什么」。
   */
  previousDirRetained: boolean;
  /** 待清理的旧目录（重启后自动删除）；回滚结果为 `null`。 */
  pendingCleanupDir?: string | null;
  restartRequired: boolean;
  storage: GatewayStorageInfo;
}

export interface StorageRollbackResult extends StorageMigrationResult {
  /** 回滚后引导配置指向的目录（下次启动生效）。 */
  rolledBackTo: string;
}

export interface GatewayStorageClient {
  read(token: string, options?: { signal?: AbortSignal }): Promise<GatewayStorageInfo>;
  readConfig(token: string, options?: { signal?: AbortSignal }): Promise<GatewayRuntimeConfig>;
  /** 传 `null` 删除该键（回落到 env / 默认）；省略则不改。 */
  updateConfig(
    token: string,
    patch: { port?: number | null },
    options?: { signal?: AbortSignal },
  ): Promise<GatewayRuntimeConfig>;
  clearConfig(token: string, options?: { signal?: AbortSignal }): Promise<GatewayRuntimeConfig>;
  migrate(
    token: string,
    targetDir: string,
    options?: { signal?: AbortSignal },
  ): Promise<StorageMigrationResult>;
  /**
   * 回滚到上一次迁移前的目录。
   *
   * 目标由服务端决定（`bootstrap.previousDataDir`），因此**不传参数**——回滚是
   * 「撤销上一次迁移」，让客户端指定目录就变成了「再迁移一次」。
   */
  rollback(token: string, options?: { signal?: AbortSignal }): Promise<StorageRollbackResult>;
}

interface GatewayStorageErrorData {
  error?: string;
  message?: string;
}

/**
 * 迁移 / 回滚的 HTTP 超时。
 *
 * 这两个接口会**同步**拷完整个数据目录（实测真实目录 19GB / 84728 个文件）再逐个
 * 校验字节数，耗时是分钟级，而 `fetchWithTimeout` 默认只有 20s（`DEFAULT_FETCH_TIMEOUT_MS`）。
 * 用默认值会得到一个非常坏的失败形态：浏览器先 abort 报「网络异常」，**而网关侧仍在
 * 继续拷**；用户重试时目标目录已经非空，于是撞上 409「目标目录必须为空」——数据其实
 * 已经拷好了，但用户看到的是连续两次失败。
 *
 * 30 分钟与 `OPENAWORK_CRON_JOB_TIMEOUT_MS` 的默认值同级：足够慢盘 / 网络卷，又不至于
 * 让真实断网时永远挂着（`timeoutMs <= 0` 会禁用上限，不要这么用）。
 */
export const STORAGE_MIGRATION_TIMEOUT_MS = 30 * 60 * 1000;

function buildReadErrorMessage(status: number, data: GatewayStorageErrorData | undefined): string {
  if (status === 401 || status === 403 || data?.error === 'unauthorized') {
    return '认证失效或当前账号无权读取网关存储信息。';
  }
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 404) {
    return '目标网关不支持存储信息接口，请升级网关后重试。';
  }
  return `读取网关存储信息失败（HTTP ${status}）。`;
}

function buildWriteErrorMessage(status: number, data: GatewayStorageErrorData | undefined): string {
  if (status === 401 || status === 403 || data?.error === 'unauthorized') {
    return '认证失效或当前账号无权修改网关配置。';
  }
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 404) {
    return '目标网关不支持配置接口，请升级网关后重试。';
  }
  return `修改网关配置失败（HTTP ${status}）。`;
}

function normalizeError(error: unknown, fallback: string): Error {
  if (error instanceof HttpError) {
    return error;
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0 && !isGenericFetchErrorMessage(message)) {
      return error;
    }
  }
  return new Error(fallback);
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  buildMessage: (status: number, data: GatewayStorageErrorData | undefined) => string,
  networkFallback: string,
  timeoutMs?: number,
): Promise<T> {
  try {
    const response = await fetchWithTimeout(url, { ...init, timeoutMs });
    if (!response.ok) {
      const data = await readJsonErrorData<GatewayStorageErrorData>(response);
      throw new HttpError(buildMessage(response.status, data), response.status, data);
    }
    return (await response.json()) as T;
  } catch (error) {
    throw normalizeError(error, networkFallback);
  }
}

export function createGatewayStorageClient(baseUrl: string): GatewayStorageClient {
  const storageUrl = `${baseUrl}/sessions/system/storage`;
  const configUrl = `${baseUrl}/sessions/system/config`;

  const withSignal = (init: RequestInit, signal: AbortSignal | undefined): RequestInit => {
    if (signal) {
      init.signal = signal;
    }
    return init;
  };

  return {
    async read(token, options) {
      return requestJson<GatewayStorageInfo>(
        storageUrl,
        withSignal({ headers: authHeader(token) }, options?.signal),
        buildReadErrorMessage,
        '网络异常，读取网关存储信息失败。',
      );
    },

    async readConfig(token, options) {
      return requestJson<GatewayRuntimeConfig>(
        configUrl,
        withSignal({ headers: authHeader(token) }, options?.signal),
        buildReadErrorMessage,
        '网络异常，读取网关配置失败。',
      );
    },

    async updateConfig(token, patch, options) {
      const init: RequestInit = {
        method: 'PUT',
        headers: { ...authHeader(token), 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      };
      return requestJson<GatewayRuntimeConfig>(
        configUrl,
        withSignal(init, options?.signal),
        buildWriteErrorMessage,
        '网络异常，修改网关配置失败。',
      );
    },

    async clearConfig(token, options) {
      return requestJson<GatewayRuntimeConfig>(
        configUrl,
        withSignal({ method: 'DELETE', headers: authHeader(token) }, options?.signal),
        buildWriteErrorMessage,
        '网络异常，重置网关配置失败。',
      );
    },

    async migrate(token, targetDir, options) {
      const init: RequestInit = {
        method: 'POST',
        headers: { ...authHeader(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDir }),
      };
      return requestJson<StorageMigrationResult>(
        `${storageUrl}/migrate`,
        withSignal(init, options?.signal),
        buildWriteErrorMessage,
        '网络异常，迁移数据目录失败。',
        STORAGE_MIGRATION_TIMEOUT_MS,
      );
    },

    async rollback(token, options) {
      const init: RequestInit = {
        method: 'POST',
        headers: authHeader(token),
      };
      return requestJson<StorageRollbackResult>(
        `${storageUrl}/rollback`,
        withSignal(init, options?.signal),
        buildWriteErrorMessage,
        '网络异常，回滚数据目录失败。',
        STORAGE_MIGRATION_TIMEOUT_MS,
      );
    },
  };
}
