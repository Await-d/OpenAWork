import { isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createPlatformAdapter } from '@openAwork/platform-adapter';
import { readBootstrapConfigCached } from './gateway-bootstrap-config.js';

const DEFAULT_GATEWAY_DATA_SUBDIR = 'agent-gateway';
const ALLOW_DEFAULT_TEST_DATABASE_ENV = 'OPENAWORK_ALLOW_DEFAULT_TEST_DATABASE';

function normalizeConfiguredPath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return resolve(trimmed);
}

function normalizeConfiguredDatabasePath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed === ':memory:') {
    return trimmed;
  }
  return resolve(trimmed);
}

export class UnsafeGatewayDatabasePathError extends Error {
  override name = 'UnsafeGatewayDatabasePathError';
}

/**
 * 路径来源标记。UI 需要区分「谁在决定这个路径」：
 * - `bootstrap`：设置页写入的引导配置（重启后生效，优先级最高）
 * - `env`：部署方显式配置（容器 env / systemd Environment=）
 * - `legacy`：历史变量名（`DATABASE_URL`）
 * - `default`：进程按平台约定推出来的
 */
export type GatewayStoragePathSource = 'bootstrap' | 'env' | 'legacy' | 'default';

export interface GatewayStoragePathDescription {
  readonly path: string;
  readonly source: GatewayStoragePathSource;
}

/**
 * 数据目录的来源描述。
 *
 * 优先级：bootstrap（设置页写入的引导配置）> `OPENAWORK_DATA_DIR` > 平台默认。
 *
 * `resolveGatewayDataDir` 必须走这里，**不要**另写一份判定——两份实现一旦漂移，
 * 就会出现「设置页说来自默认、进程实际读的是环境变量」这种无法自证的矛盾。
 */
export function describeGatewayDataDir(): GatewayStoragePathDescription {
  const bootstrapDir = readBootstrapConfigCached()?.dataDir;
  if (bootstrapDir) {
    return { path: bootstrapDir, source: 'bootstrap' };
  }

  const configuredDir = normalizeConfiguredPath(process.env['OPENAWORK_DATA_DIR']);
  if (configuredDir) {
    return { path: configuredDir, source: 'env' };
  }

  return { path: resolveDefaultGatewayDataDir(), source: 'default' };
}

/**
 * 数据库文件的来源描述。
 *
 * 优先级与 `resolveGatewayDatabasePath` 逐条对应：`OPENAWORK_DATABASE_PATH` >
 * 遗留 `DATABASE_URL`（历史名，语义是 SQLite 路径，不是 Postgres 连接串）>
 * 数据目录下的 `openAwork.db`。
 */
export function describeGatewayDatabasePath(): GatewayStoragePathDescription {
  const explicitDatabasePath = normalizeConfiguredDatabasePath(
    process.env['OPENAWORK_DATABASE_PATH'],
  );
  if (explicitDatabasePath) {
    return { path: explicitDatabasePath, source: 'env' };
  }

  const legacyDatabasePath = process.env['DATABASE_URL']?.trim();
  if (legacyDatabasePath) {
    return { path: legacyDatabasePath, source: 'legacy' };
  }

  return { path: join(resolveGatewayDataDir(), 'openAwork.db'), source: 'default' };
}

export function resolveGatewayDataDir(): string {
  return describeGatewayDataDir().path;
}

/**
 * 本进程**启动时**实际生效的数据目录。
 *
 * 模块首次求值时固定下来，之后不再变化——它是「正在跑的网关用的是哪个目录」的唯一
 * 真相。设置页写入 bootstrap 之后，`describeGatewayDataDir()` 会立刻返回新值（用户
 * 要看的就是这个），而 `getBootedGatewayDataDir()` 仍是旧值，两者不等即「待重启」。
 */
const BOOTED_DATA_DIR = describeGatewayDataDir().path;

export function getBootedGatewayDataDir(): string {
  return BOOTED_DATA_DIR;
}

export function resolveDefaultGatewayDataDir(): string {
  const adapter = createPlatformAdapter();
  return join(adapter.getDataDir(), DEFAULT_GATEWAY_DATA_SUBDIR);
}

export function resolveDefaultGatewayDatabasePath(): string {
  return join(resolveDefaultGatewayDataDir(), 'openAwork.db');
}

export function resolveGatewayDatabasePath(): string {
  return describeGatewayDatabasePath().path;
}

export function isDefaultGatewayDatabasePath(databasePath: string): boolean {
  if (databasePath === ':memory:') {
    return false;
  }

  return resolve(databasePath) === resolve(resolveDefaultGatewayDatabasePath());
}

export function isGatewayTestRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['VITEST'] === 'true' || env['NODE_ENV'] === 'test';
}

function isPathInsideDirectory(directory: string, target: string): boolean {
  const rel = relative(resolve(directory), resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isGatewayTestInvocation(argv: readonly string[] = process.argv): boolean {
  return argv.some(
    (arg) =>
      arg === 'test' ||
      /(?:^|[\\/])(?:vitest|jest|mocha)(?:[\\/]|$)/.test(arg) ||
      /(?:^|[\\/])(?:__tests__|src[\\/]verification)[\\/]/.test(arg) ||
      /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg),
  );
}

export function assertSafeGatewayDatabasePath(
  databasePath: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const testLikeRuntime = isGatewayTestRuntime(env) || isGatewayTestInvocation();
  if (testLikeRuntime && env[ALLOW_DEFAULT_TEST_DATABASE_ENV] !== '1') {
    if (isDefaultGatewayDatabasePath(databasePath)) {
      throw new UnsafeGatewayDatabasePathError(
        `Refusing to open the default gateway database in test runtime: ${databasePath}. ` +
          `Set DATABASE_URL=:memory: or OPENAWORK_DATABASE_PATH to an isolated test database.`,
      );
    }
    // Custom data dirs (e.g. a deployed gateway env inherited by a test shell) are just as
    // dangerous as the platform default: `beforeEach` fixtures routinely DELETE FROM sessions/users.
    // In test/verification runtime only in-memory or temp-dir databases may be opened.
    if (databasePath !== ':memory:' && !isPathInsideDirectory(tmpdir(), databasePath)) {
      throw new UnsafeGatewayDatabasePathError(
        `Refusing to open non-temporary gateway database in test runtime: ${databasePath}. ` +
          `Set DATABASE_URL=:memory: or OPENAWORK_DATABASE_PATH to a temp-dir database.`,
      );
    }
  }
}

export function resolveGatewayArtifactsDir(): string {
  return join(resolveGatewayDataDir(), 'artifacts');
}

export function resolveGatewayArtifactsIndexPath(): string {
  return join(resolveGatewayDataDir(), 'artifacts-index.json');
}

export function resolveGatewayFileBackupsDir(): string {
  return join(resolveGatewayDataDir(), 'file-backups');
}

/**
 * 工具输出全文落盘目录（超限工具结果的 spill；`read_tool_output` 由此取回全文）。
 * 对齐参考库 `tool-output.ts` 的「full content saved to file」语义。
 */
export function resolveGatewayToolOutputsDir(): string {
  return join(resolveGatewayDataDir(), 'tool-outputs');
}

/**
 * Cache root for the `repo_clone` / `repo_overview` tools (P1-SCOUT).
 *
 * Children paths are organised as `<host>/<owner>/<repo>` so the same
 * GitHub project always resolves to a stable absolute path across
 * sessions and processes. Mirrors opencode's `Global.Path.repos`.
 */
export function resolveGatewayReposDir(): string {
  return join(resolveGatewayDataDir(), 'repos');
}

export function resolveGatewayCodegraphCacheDir(): string {
  return join(resolveGatewayDataDir(), 'codegraph');
}

export function resolveGatewayCodegraphDatabasePath(): string {
  return join(resolveGatewayCodegraphCacheDir(), 'codegraph.sqlite');
}
