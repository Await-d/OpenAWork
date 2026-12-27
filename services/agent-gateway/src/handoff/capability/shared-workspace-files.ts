/**
 * 共享工作区文件判定（多代理并行时用于「共享文件收口」提示）。
 *
 * 多个 executor 并行时，项目级配置 / 依赖清单 / 公共入口是跨任务共享写入点：
 * 并行代理各自只应修改自己负责的模块文件，共享文件必须由显式依赖它们的收口
 * 任务统一修改。本模块只做纯字符串判定，不读磁盘、不依赖数据库，便于派发层与
 * 写工具守卫复用同一口径。
 */

const SHARED_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.toml',
  'cargo.lock',
]);

const SHARED_BASENAME_PATTERNS: readonly RegExp[] = [
  /^tsconfig(?:\..+)?\.json$/,
  /^jsconfig(?:\..+)?\.json$/,
  /^(?:vite|vitest|next|eslint|prettier|webpack|rollup|jest|playwright|tailwind|postcss)\.config\.[cm]?[jt]s$/,
  /^\.eslintrc(?:\..+)?$/,
  /^\.prettierrc(?:\..+)?$/,
  /^biome\.json$/,
];

const SHARED_ENTRY_BASENAMES = new Set([
  'mod.rs',
  'lib.rs',
  'main.rs',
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

const SHARED_INDEX_BASENAME = /^index\.(?:ts|tsx|js|jsx|mjs|cjs|rs)$/;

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
  if (SHARED_BASENAMES.has(base)) return true;
  if (SHARED_BASENAME_PATTERNS.some((pattern) => pattern.test(base))) return true;
  if (SHARED_ENTRY_BASENAMES.has(base)) return true;
  if (SHARED_INDEX_BASENAME.test(base)) return true;
  return false;
}

export function findSharedWorkspacePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of paths) {
    if (!isSharedWorkspacePath(raw)) continue;
    const normalized = normalizeSharedFilePath(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(raw.trim());
  }
  return result;
}
