import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createPlatformAdapter } from '@openAwork/platform-adapter';

/**
 * 网关「引导配置」（bootstrap）。
 *
 * ## 为什么需要独立于环境变量的一层
 *
 * `OPENAWORK_DATA_DIR` / `GATEWAY_PORT` 都是**进程启动期**读的环境变量，运行中改不了。
 * 想让设置页真的能改它们，就必须把目标值落在一个「下次启动时会被读到」的地方。这个
 * 地方不能是数据目录自己——数据目录正是要迁移的对象，写进去等于搬完就找不到了。
 *
 * ## 位置
 *
 * `OPENAWORK_BOOTSTRAP_PATH`（部署方可指定）→ 平台配置目录下的
 * `gateway-bootstrap.json`（Linux: `~/.config/OpenAWork/gateway-bootstrap.json`）。
 *
 * **已知边界（必须在 UI 上说清，不能假装不存在）**：容器部署时平台配置目录通常在
 * 镜像层而非卷上，容器重建后这个文件会消失，网关随即回落到 `OPENAWORK_DATA_DIR`。
 * 因此 bootstrap 只能表达「这台机器上这次改动的意图」，要让改动跨容器重建存活，
 * 仍必须同步更新 compose 的 env / 卷映射。接口返回的 `bootstrapPersistent` 就是给
 * UI 用来提示这一点的。
 */
export interface GatewayBootstrapConfig {
  /** 数据目录覆盖值。迁移成功后写入。 */
  readonly dataDir?: string;
  /**
   * 迁移**之前**的目录（回滚目标）。
   *
   * 只记 `dataDir` 的话「回滚」只能靠猜（去翻 env / 平台默认），而 env 在迁移后
   * 往往被部署方改掉了，猜错就会把数据反向同步到一个陌生目录。记下来路，回滚才有
   * 确定的目标。
   */
  readonly previousDataDir?: string;
  /**
   * 待清理的旧目录（迁移成功后写入，**网关重启并确认新目录可用后**才真正删除）。
   *
   * ## 为什么删除必须等到下次启动
   *
   * 迁移是「两步走」的第一步：写完配置后，**当前进程仍在旧目录上跑**（SQLite 已按
   * 旧路径打开、产物索引与文件备份都缓存了旧路径）。此刻 `rm -rf` 旧目录会立刻让
   * 运行中的网关坏掉：`infra/db.ts` 的 `createDatabase` 带 `mkdirSync(dbDir, { recursive: true })`，
   * 任何按路径重新打开都会**重建一个空库**（数据「看起来全丢了」），而产物 / 备份
   * 目录被删则是直接的 404。
   *
   * 所以「迁移后清除旧版本」被实现成「迁移时登记，重启时删除」：用户不需要额外
   * 操作，但删除实际发生在新目录已被真实使用验证过之后（`index.ts` 的 listen 成功）。
   *
   * 与 `previousDataDir` 的关系：重启前两者同时存在（旧目录还在，可回滚）；重启后
   * 本键被消费、旧目录被删，`previousDataDir` 一并清空（回滚入口随之消失——这正是
   * 「自动清理」的代价，UI 必须说明）。
   */
  readonly pendingCleanupDataDir?: string;
  /** 监听端口覆盖值。 */
  readonly port?: number;
  /** 会话自动清理空闲天数（`0` 表示显式关闭）。 */
  readonly sessionAutoDeleteIdleDays?: number;
  /** 定时任务全局并发上限。 */
  readonly cronMaxConcurrent?: number;
  /** 最后一次写入时间（ISO，仅用于展示与排障）。 */
  readonly updatedAt?: string;
}

const BOOTSTRAP_FILE_NAME = 'gateway-bootstrap.json';
const BOOTSTRAP_PATH_ENV = 'OPENAWORK_BOOTSTRAP_PATH';

/** `undefined` = 尚未读过；`null` = 读过但不存在 / 不可解析。 */
let cached: GatewayBootstrapConfig | null | undefined;

export function resolveBootstrapConfigPath(): string {
  const configured = process.env[BOOTSTRAP_PATH_ENV]?.trim();
  if (configured) {
    return resolve(configured);
  }
  return join(createPlatformAdapter().getConfigDir(), BOOTSTRAP_FILE_NAME);
}

function parseBootstrap(raw: unknown): GatewayBootstrapConfig | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const source = raw as Record<string, unknown>;
  const config: {
    dataDir?: string;
    previousDataDir?: string;
    pendingCleanupDataDir?: string;
    port?: number;
    sessionAutoDeleteIdleDays?: number;
    cronMaxConcurrent?: number;
    updatedAt?: string;
  } = {};

  const dataDir = source['dataDir'];
  if (typeof dataDir === 'string' && dataDir.trim()) {
    config.dataDir = resolve(dataDir.trim());
  }
  const previousDataDir = source['previousDataDir'];
  if (typeof previousDataDir === 'string' && previousDataDir.trim()) {
    config.previousDataDir = resolve(previousDataDir.trim());
  }
  const pendingCleanupDataDir = source['pendingCleanupDataDir'];
  if (typeof pendingCleanupDataDir === 'string' && pendingCleanupDataDir.trim()) {
    config.pendingCleanupDataDir = resolve(pendingCleanupDataDir.trim());
  }
  const port = source['port'];
  if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535) {
    config.port = port;
  }
  const idleDays = source['sessionAutoDeleteIdleDays'];
  if (typeof idleDays === 'number' && Number.isInteger(idleDays) && idleDays >= 0) {
    config.sessionAutoDeleteIdleDays = idleDays;
  }
  const cronMax = source['cronMaxConcurrent'];
  if (typeof cronMax === 'number' && Number.isInteger(cronMax) && cronMax >= 1) {
    config.cronMaxConcurrent = cronMax;
  }
  const updatedAt = source['updatedAt'];
  if (typeof updatedAt === 'string' && updatedAt.trim()) {
    config.updatedAt = updatedAt;
  }

  return Object.keys(config).length > 0 ? config : null;
}

/**
 * 读 bootstrap 配置。
 *
 * 坏文件**不得抛错**：它决定进程启动路径，一个手改坏的 JSON 不该让网关起不来。
 * 解析失败按「没有 bootstrap」处理，进程回落到环境变量 / 平台默认。
 */
export function readBootstrapConfig(): GatewayBootstrapConfig | null {
  const path = resolveBootstrapConfigPath();
  if (!existsSync(path)) {
    return null;
  }
  try {
    return parseBootstrap(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  } catch {
    return null;
  }
}

/** 带缓存的读。进程内只读盘一次；写入时同步刷新缓存。 */
export function readBootstrapConfigCached(): GatewayBootstrapConfig | null {
  if (cached === undefined) {
    cached = readBootstrapConfig();
  }
  return cached;
}

/**
 * 合并写入 bootstrap。`null` 值表示**删除该键**（回落到环境变量 / 默认）。
 *
 * 原子写：先写 `.tmp` 再 `rename`。半截文件会让下次启动读到坏 JSON（虽然读侧容错，
 * 但那等于静默丢掉用户刚做的改动）。
 */
export function writeBootstrapConfig(
  patch: Record<string, string | number | null | undefined>,
): GatewayBootstrapConfig {
  const current = readBootstrapConfigCached() ?? {};
  const next: Record<string, string | number> = {};
  const assign = (key: string, value: string | number | undefined): void => {
    if (value !== undefined) {
      next[key] = value;
    }
  };

  assign('dataDir', current.dataDir);
  assign('previousDataDir', current.previousDataDir);
  assign('pendingCleanupDataDir', current.pendingCleanupDataDir);
  assign('port', current.port);
  assign('sessionAutoDeleteIdleDays', current.sessionAutoDeleteIdleDays);
  assign('cronMaxConcurrent', current.cronMaxConcurrent);

  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined) {
      delete next[key];
      continue;
    }
    next[key] =
      key === 'dataDir' || key === 'previousDataDir' || key === 'pendingCleanupDataDir'
        ? resolve(String(value))
        : value;
  }
  next['updatedAt'] = new Date().toISOString();

  const path = resolveBootstrapConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  renameSync(tempPath, path);

  cached = parseBootstrap(next);
  return cached ?? {};
}

/** 删除整个 bootstrap 文件（回落到环境变量 / 平台默认）。 */
export function clearBootstrapConfig(): void {
  const path = resolveBootstrapConfigPath();
  if (existsSync(path)) {
    unlinkSync(path);
  }
  cached = null;
}

/** 仅测试用：丢弃缓存，强制下次读盘。 */
export function resetBootstrapConfigCacheForTesting(): void {
  cached = undefined;
}
