/**
 * 共享工作区文件判定（多代理并行时用于「共享文件收口」提示）。
 *
 * 多个 executor 并行时，项目级配置 / 依赖清单 / 公共入口是跨任务共享写入点：
 * 并行代理各自只应修改自己负责的模块文件，共享文件必须由显式依赖它们的收口
 * 任务统一修改。本模块只做纯字符串判定，不读磁盘、不依赖数据库，便于派发层与
 * 写工具守卫复用同一口径。
 */

/** 项目级依赖清单 / 锁文件：无论位于哪一层都按共享文件处理。 */
const GLOBAL_SHARED_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.toml',
  'cargo.lock',
]);

/** 项目级构建 / 检查配置：始终属于共享文件。 */
const GLOBAL_SHARED_BASENAME_PATTERNS: readonly RegExp[] = [
  /^tsconfig(?:\..+)?\.json$/,
  /^jsconfig(?:\..+)?\.json$/,
  /^(?:vite|vitest|next|eslint|prettier|webpack|rollup|jest|playwright|tailwind|postcss)\.config\.[cm]?[jt]s$/,
  /^\.eslintrc(?:\..+)?$/,
  /^\.prettierrc(?:\..+)?$/,
  /^biome\.json$/,
];

/** 路由 / 服务入口文件名：basename 本身就表达「应用级入口」，始终共享。 */
const GLOBAL_SHARED_ENTRY_BASENAMES = new Set([
  'router.ts',
  'router.tsx',
  'router.js',
  'router.rs',
  'routes.ts',
  'routes.tsx',
  'routes.js',
  'routes.rs',
  'app.ts',
  'app.tsx',
  'app.js',
  'server.ts',
  'server.tsx',
  'server.js',
]);

/**
 * Rust crate 入口：`crates/x/src/lib.rs` / `src/main.rs` 是 crate 级共享入口；
 * 模块级 `mod.rs` 属于局部模块注册表（由该模块任务独占），不参与收口判定。
 */
const GLOBAL_SHARED_RUST_ENTRY_BASENAMES = new Set(['lib.rs', 'main.rs']);

const SHARED_INDEX_BASENAME = /^index\.(?:ts|tsx|js|jsx|mjs|cjs|rs)$/;

/**
 * 包级 / 注册表级 `index.*` 路径：
 *   - 仓库根 `index.ts`
 *   - 任意包根的 `src/index.ts`（`apps/web/src/index.ts`、`packages/x/src/index.ts`）
 *   - 路由 / 路由器的注册表 `routes/index.ts`、`router/index.ts`
 *
 * 更深层的模块本地 barrel（如 `apps/web/src/pages/team/index.ts`）由所属模块任务
 * 独占，不计入全局共享文件——否则几乎每个带本地 `index.ts` 的独立模块都会被
 * 强制串行，并行批次被无谓抹平。
 */
const GLOBAL_SHARED_INDEX_PATH_PATTERNS: readonly RegExp[] = [
  /^index\.(?:ts|tsx|js|jsx|mjs|cjs|rs)$/,
  /(?:^|\/)src\/index\.(?:ts|tsx|js|jsx|mjs|cjs|rs)$/,
  /(?:^|\/)(?:routes?|router)\/index\.(?:ts|tsx|js|jsx|mjs|cjs|rs)$/,
];

export function normalizeSharedFilePath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/^[`"']+|[`"']+$/g, '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export function isSharedWorkspacePath(rawPath: string): boolean {
  const normalized = normalizeSharedFilePath(rawPath);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  if (GLOBAL_SHARED_BASENAMES.has(base)) return true;
  if (GLOBAL_SHARED_BASENAME_PATTERNS.some((pattern) => pattern.test(base))) return true;
  if (GLOBAL_SHARED_ENTRY_BASENAMES.has(base)) return true;
  if (GLOBAL_SHARED_RUST_ENTRY_BASENAMES.has(base)) return true;
  // 模块级 Rust 注册表（`crates/server/src/auth/mod.rs`）仍属于共享提示范围，
  // 但下面 isGlobalSharedWorkspacePath 会把它归为局部入口。
  if (base === 'mod.rs') return true;
  if (SHARED_INDEX_BASENAME.test(base)) return true;
  return false;
}

/**
 * 是否为「必须由集成收口任务统一修改」的全局共享文件。
 *
 * 与 isSharedWorkspacePath 的区别：后者只要 basename 像入口就命中（用于写范围
 * 提示文案）；本函数进一步区分全局入口与模块局部入口——模块自己的 `index.ts`
 * 等 barrel 由该模块任务独占修改是安全的，不应把并行任务强制串到收口任务上。
 * 规划校验（共享文件收口）与并行协作提示都应以本函数为准。
 */
export function isGlobalSharedWorkspacePath(rawPath: string): boolean {
  const normalized = normalizeSharedFilePath(rawPath);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  const base = lower.split('/').pop() ?? lower;

  if (GLOBAL_SHARED_BASENAMES.has(base)) return true;
  if (GLOBAL_SHARED_BASENAME_PATTERNS.some((pattern) => pattern.test(base))) return true;
  if (GLOBAL_SHARED_ENTRY_BASENAMES.has(base)) return true;
  if (base === 'mod.rs') return false;
  if (GLOBAL_SHARED_RUST_ENTRY_BASENAMES.has(base)) {
    return /(?:^|\/)src\/(?:lib|main)\.rs$/.test(lower) || /^(?:lib|main)\.rs$/.test(lower);
  }
  if (SHARED_INDEX_BASENAME.test(base)) {
    return GLOBAL_SHARED_INDEX_PATH_PATTERNS.some((pattern) => pattern.test(lower));
  }
  return false;
}

export function findSharedWorkspacePaths(paths: readonly string[]): string[] {
  return filterSharedWorkspacePaths(paths, isSharedWorkspacePath);
}

export function findGlobalSharedWorkspacePaths(paths: readonly string[]): string[] {
  return filterSharedWorkspacePaths(paths, isGlobalSharedWorkspacePath);
}

function filterSharedWorkspacePaths(
  paths: readonly string[],
  predicate: (rawPath: string) => boolean,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of paths) {
    if (!predicate(raw)) continue;
    const normalized = normalizeSharedFilePath(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(raw.trim());
  }
  return result;
}
