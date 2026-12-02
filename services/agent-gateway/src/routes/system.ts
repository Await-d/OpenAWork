import { existsSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import {
  clearBootstrapConfig,
  readBootstrapConfigCached,
  resolveBootstrapConfigPath,
  writeBootstrapConfig,
  type GatewayBootstrapConfig,
} from '../infra/gateway-bootstrap-config.js';
import {
  describeGatewayDataDir,
  describeGatewayDatabasePath,
  getBootedGatewayDataDir,
  type GatewayStoragePathSource,
} from '../infra/storage-paths.js';
import {
  executeStorageMigration,
  executeStorageRollback,
  getStorageCleanupState,
  StorageMigrationError,
  type StorageMigrationResult,
  type StorageRollbackResult,
} from '../system/storage-migration.js';

/**
 * 系统级配置路由。
 *
 * 路径挂在 `/sessions/` 下而不是裸 `/system/...`：`apps/web/nginx.conf` 只把
 * `/api/`、`/auth/`、`/sessions/` 转发给网关，其余落 `location /` 的 SPA 回退。
 * 裸 `/system/...` 在 Docker 部署下会被 index.html 吃掉（与 `routes/ports.ts` 同一取舍）。
 */

export interface GatewayStorageInfoView {
  dataDir: string;
  dataDirSource: GatewayStoragePathSource;
  databasePath: string;
  databasePathSource: GatewayStoragePathSource;
  containerized: boolean;
  platform: NodeJS.Platform;
  /** 本进程启动时实际使用的数据目录（`dataDir` 是「下次启动会用哪个」）。 */
  bootedDataDir: string;
  /** `bootedDataDir !== dataDir` 即为「已写入配置、等待重启」。 */
  pendingRestart: boolean;
  bootstrapPath: string;
  /**
   * bootstrap 能否跨容器重建存活。
   *
   * 容器内平台配置目录通常在镜像层而非卷上，重建即丢——UI 必须据此提示「还要同步改
   * compose 的 env / 卷」，不能只说「已保存」。
   */
  bootstrapPersistent: boolean;
  /**
   * 上一次迁移旧目录清理的状态（仅在 `bootstrap.pendingCleanupDataDir` 有值时非 `none`）。
   *
   * - `none`：没有登记，无需清理。
   * - `in-progress`：已登记、本次启动的清理还没跑完。**不能当成失败**——19GB 的
   *   `rm -rf` 要几十秒，此期间登记本来就还在。
   * - `failed`：清理跑完但失败了（登记保留，下次启动重试）。这才是需要用户介入的状态。
   * - `done`：本次启动已处理完（删除成功或有意跳过），登记已清。
   *
   * 缺了 `in-progress` 这一档，UI 只能靠「登记还在 + 已重启」推断，于是每次重启后的
   * 那几十秒都会误报「本该删除但还没删掉」。
   */
  pendingCleanupState: 'none' | 'in-progress' | 'failed' | 'done';
}

export interface GatewayRuntimeConfigView {
  /** 引导配置原文（`null` = 没有配置文件，一切走 env / 默认）。 */
  bootstrap: GatewayBootstrapConfig | null;
  bootstrapPath: string;
  bootstrapPersistent: boolean;
  /** 本次启动真正生效的值。 */
  effective: {
    port: number;
    dataDir: string;
    dataDirSource: GatewayStoragePathSource;
  };
  /** 写入但尚未生效的字段名。 */
  pendingKeys: string[];
}

function detectContainerized(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv');
}

function resolveEffectivePort(): number {
  const raw = process.env['GATEWAY_PORT']?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 3000;
}

export function buildGatewayStorageInfo(): GatewayStorageInfoView {
  const dataDir = describeGatewayDataDir();
  const databasePath = describeGatewayDatabasePath();
  const containerized = detectContainerized();
  const cleanupState = resolvePendingCleanupState();
  return {
    dataDir: dataDir.path,
    dataDirSource: dataDir.source,
    databasePath: databasePath.path,
    databasePathSource: databasePath.source,
    containerized,
    platform: process.platform,
    bootedDataDir: getBootedGatewayDataDir(),
    pendingRestart: dataDir.path !== getBootedGatewayDataDir(),
    bootstrapPath: resolveBootstrapConfigPath(),
    bootstrapPersistent: !containerized,
    pendingCleanupState: cleanupState,
  };
}

/**
 * 把「登记 + 内存状态」合成一个可供 UI 直接判定的枚举。
 *
 * 判定顺序不可换：先看有没有登记（没登记就 `none`，此时内存里可能有上一次的结果但
 * 与当前无关），再看本次清理跑完没有（没跑完一律 `in-progress`），最后才看错误。
 */
function resolvePendingCleanupState(): GatewayStorageInfoView['pendingCleanupState'] {
  const pending = readBootstrapConfigCached()?.pendingCleanupDataDir;
  if (!pending) return 'none';
  const state = getStorageCleanupState();
  if (!state.completed) return 'in-progress';
  if (state.result?.error) return 'failed';
  return 'done';
}

export function buildGatewayRuntimeConfig(): GatewayRuntimeConfigView {
  const bootstrap = readBootstrapConfigCached();
  const dataDir = describeGatewayDataDir();
  const pendingKeys: string[] = [];
  if (bootstrap?.dataDir !== undefined && dataDir.path !== getBootedGatewayDataDir()) {
    pendingKeys.push('dataDir');
  }
  if (bootstrap?.port !== undefined && bootstrap.port !== resolveEffectivePort()) {
    pendingKeys.push('port');
  }
  return {
    bootstrap,
    bootstrapPath: resolveBootstrapConfigPath(),
    bootstrapPersistent: !detectContainerized(),
    effective: {
      port: resolveEffectivePort(),
      dataDir: getBootedGatewayDataDir(),
      dataDirSource: describeGatewayDataDir().source,
    },
    pendingKeys,
  };
}

interface UpdateConfigBody {
  port?: number | null;
}

function readUserId(request: FastifyRequest): string | null {
  const user = request.user as JwtPayload | undefined;
  return user?.sub ?? null;
}

function sendUnauthorized(reply: FastifyReply): FastifyReply {
  return reply.code(401).send({ error: 'unauthorized', message: '未授权或登录已失效。' });
}

export async function systemRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/system/storage',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!readUserId(request)) {
        return sendUnauthorized(reply);
      }
      return reply.send(buildGatewayStorageInfo());
    },
  );

  app.get(
    '/sessions/system/config',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!readUserId(request)) {
        return sendUnauthorized(reply);
      }
      return reply.send(buildGatewayRuntimeConfig());
    },
  );

  app.put(
    '/sessions/system/config',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!readUserId(request)) {
        return sendUnauthorized(reply);
      }
      const body = (request.body ?? {}) as UpdateConfigBody;
      const port = body.port;

      if (port !== undefined && port !== null) {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return reply.code(400).send({
            error: 'invalid_port',
            message: '端口必须是 1–65535 之间的整数。',
          });
        }
      }

      writeBootstrapConfig({ port: port === null ? null : port });
      return reply.send(buildGatewayRuntimeConfig());
    },
  );

  app.delete(
    '/sessions/system/config',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!readUserId(request)) {
        return sendUnauthorized(reply);
      }
      clearBootstrapConfig();
      return reply.send(buildGatewayRuntimeConfig());
    },
  );

  app.post(
    '/sessions/system/storage/migrate',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!readUserId(request)) {
        return sendUnauthorized(reply);
      }
      const body = (request.body ?? {}) as { targetDir?: unknown };
      const targetDir = typeof body.targetDir === 'string' ? body.targetDir.trim() : '';
      if (!targetDir) {
        return reply.code(400).send({
          error: 'invalid_target',
          message: '请提供目标目录（绝对路径）。',
        });
      }

      try {
        const result: StorageMigrationResult = await executeStorageMigration(targetDir);
        return reply.send({ ...result, storage: buildGatewayStorageInfo() });
      } catch (error) {
        if (error instanceof StorageMigrationError) {
          // 409 表达「当前状态不允许」，400 表达「请求本身有问题」——两者对客户端
          // 的处理方式不同（前者让用户改环境 / 换目录，后者是参数写错）。
          const status = error.code === 'invalid-target' || error.code === 'same-path' ? 400 : 409;
          return reply.code(status).send({ error: error.code, message: error.message });
        }
        const message = error instanceof Error ? error.message : String(error);
        request.log.error({ err: error }, 'storage migration failed');
        return reply.code(500).send({ error: 'migration_failed', message });
      }
    },
  );

  /**
   * 回滚到上一次迁移前的目录。
   *
   * 目标**由服务端决定**（`bootstrap.previousDataDir`），不接受 body——回滚的语义是
   * 「撤销上一次迁移」，让调用方自由指定目录就变成了「再迁移一次」，与「恢复」混淆。
   * 没有可回滚目标时回 409（当前状态不允许），不是 400（请求没错）。
   */
  app.post(
    '/sessions/system/storage/rollback',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!readUserId(request)) {
        return sendUnauthorized(reply);
      }

      try {
        const result: StorageRollbackResult = await executeStorageRollback();
        return reply.send({ ...result, storage: buildGatewayStorageInfo() });
      } catch (error) {
        if (error instanceof StorageMigrationError) {
          // 回滚的失败理由全是「当前状态不允许」（没有可回滚目标 / 旧目录已不在 /
          // 路径关系不合法），请求本身没有写错，因此统一 409。
          return reply.code(409).send({ error: error.code, message: error.message });
        }
        const message = error instanceof Error ? error.message : String(error);
        request.log.error({ err: error }, 'storage rollback failed');
        return reply.code(500).send({ error: 'rollback_failed', message });
      }
    },
  );
}
