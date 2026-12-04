/**
 * 项目级 hooks 的信任判定。
 *
 * ## 为什么需要这一层
 *
 * hook 命令是**以网关进程的权限**执行的（同一个用户、同一个 cwd、同样的环境变量）。因此
 * 「仓库里有一个 `.openawork/hooks.json`」等价于「这个仓库可以要求网关跑任意 shell 命令」。
 * 克隆一个别人的仓库、`git pull` 到一条新增了 hook 的分支，都会让代码在没有任何交互的情况下
 * 获得执行权。这与「用户自己在家目录里配 hook」是完全不同的信任级别。
 *
 * 所以：**用户级 hook 默认可信**（是用户自己写的），**项目级 hook 默认不可信**（可能来自别人）。
 * 用户必须显式信任某个工作区，之后该工作区下的 `.openawork/hooks.json` 与 `.cursor/hooks.json`
 * 才会被加载。
 *
 * ## 存储
 *
 * `<dataDir>/hooks-trust.json`，形状 `{ "trustedWorkspaces": ["/abs/path"] }`。写入走
 * `writeFileSync(tmp)` + `renameSync` 原子替换——半写坏的文件会让所有已信任工作区一起失效，
 * 而用户不会想到「是我上次信任时崩了」。
 *
 * ## 逃生门
 *
 * `OPENAWORK_TRUST_PROJECT_HOOKS=1` 让所有项目级 hook 都被信任。**危险**：容器 / CI 里
 * 图省事打开它，等于把这个仓库的 hook 执行权交给了任何能改这个仓库的人。它存在的唯一理由是
 * 「无头环境里没有 UI 可以点信任」。
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { resolveGatewayDataDir } from '../infra/storage-paths.js';

/** 信任文件落盘名（位于网关数据目录下）。 */
export const HOOKS_TRUST_FILE_NAME = 'hooks-trust.json';
/** 信任全部项目级 hook 的逃生门（危险，见文件头）。 */
export const TRUST_PROJECT_HOOKS_ENV = 'OPENAWORK_TRUST_PROJECT_HOOKS';

interface TrustFileContent {
  trustedWorkspaces: string[];
}

export interface HooksTrustOptions {
  /** 覆盖数据目录（测试用）。默认 `resolveGatewayDataDir()`。 */
  readonly dataDir?: string;
  /** 覆盖环境变量来源（测试用）。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface TrustCacheEntry {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly roots: ReadonlySet<string>;
}

let trustCache: TrustCacheEntry | null = null;

/**
 * 信任变更的订阅者。
 *
 * 存在的理由：`discovery.ts` 会把解析结果按工作区缓存若干秒，而「用户点了信任」之后如果
 * 还要等缓存过期才生效，现场就是「点了没反应」——用户会再点几次，然后去怀疑按钮坏了。
 * 让 trust 反向通知 discovery 清缓存，比让 discovery 每拍都重读信任文件便宜得多。
 * 方向是 `discovery → trust`（单向），不构成循环依赖。
 */
type HooksTrustChangeListener = () => void;

const trustChangeListeners = new Set<HooksTrustChangeListener>();

/** 订阅信任变更，返回取消订阅函数。 */
export function onHooksTrustChanged(listener: HooksTrustChangeListener): () => void {
  trustChangeListeners.add(listener);
  return () => {
    trustChangeListeners.delete(listener);
  };
}

function notifyHooksTrustChanged(): void {
  for (const listener of trustChangeListeners) {
    try {
      listener();
    } catch (error) {
      logGatewayWarn('[hooks] 信任变更通知的订阅者抛错，已忽略', {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** 归一化工作区键：绝对路径 + 去掉末尾分隔符。 */
function normalizeWorkspaceKey(workspaceRoot: string): string {
  const absolute = resolve(workspaceRoot);
  if (absolute.length > 1 && (absolute.endsWith('/') || absolute.endsWith('\\'))) {
    return absolute.slice(0, -1);
  }
  return absolute;
}

/** 信任文件路径。 */
export function resolveHooksTrustFilePath(options?: HooksTrustOptions): string {
  const dataDir = options?.dataDir ?? resolveGatewayDataDir();
  return join(dataDir, HOOKS_TRUST_FILE_NAME);
}

/**
 * 逃生门判定。
 *
 * 只认 `1` / `true` / `yes`（大小写不敏感）——写成 `OPENAWORK_TRUST_PROJECT_HOOKS=0` 的用户
 * 期待的是「关闭」，把任何非空字符串都当真是最糟的失败方向。
 */
export function isProjectHooksTrustBypassed(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[TRUST_PROJECT_HOOKS_ENV];
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function readTrustFile(filePath: string): { mtimeMs: number; roots: Set<string> } {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    // 文件不存在（从未信任过任何工作区）是最常见的正常状态，不记日志。
    return { mtimeMs: 0, roots: new Set() };
  }

  if (trustCache && trustCache.filePath === filePath && trustCache.mtimeMs === mtimeMs) {
    return { mtimeMs, roots: new Set(trustCache.roots) };
  }

  let roots = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    const list =
      typeof parsed === 'object' &&
      parsed !== null &&
      Array.isArray((parsed as TrustFileContent).trustedWorkspaces)
        ? (parsed as TrustFileContent).trustedWorkspaces
        : [];
    roots = new Set(
      list
        .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .map(normalizeWorkspaceKey),
    );
  } catch (error) {
    // 坏文件：按「没有任何工作区被信任」处理（fail closed），但留下日志。
    logGatewayWarn('[hooks] 信任文件解析失败，本次按「未信任任何工作区」处理', {
      filePath,
      errorName: error instanceof Error ? error.name : 'unknown',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }

  trustCache = { filePath, mtimeMs, roots };
  return { mtimeMs, roots };
}

/** 列出当前被信任的工作区根（排障 / 将来的设置页用）。 */
export function listTrustedWorkspacesForHooks(options?: HooksTrustOptions): string[] {
  const filePath = resolveHooksTrustFilePath(options);
  return [...readTrustFile(filePath).roots].sort();
}

/**
 * 该工作区的项目级 hook 是否可信。
 *
 * 三层判定，顺序固定：逃生门 → 工作区为空（不可信）→ 信任集命中。
 */
export function isWorkspaceTrustedForHooks(
  workspaceRoot: string | null | undefined,
  options?: HooksTrustOptions,
): boolean {
  if (isProjectHooksTrustBypassed(options?.env ?? process.env)) return true;
  if (!workspaceRoot || workspaceRoot.trim() === '') return false;
  const filePath = resolveHooksTrustFilePath(options);
  return readTrustFile(filePath).roots.has(normalizeWorkspaceKey(workspaceRoot));
}

/**
 * 信任一个工作区（幂等）。
 *
 * 写入失败**只告警不抛错**：调用方是「用户点了信任」的请求路径，抛错会变成一个 500，
 * 而用户看到的文案会是「服务器错误」——他完全无法从中知道是信任文件写不进去。
 */
export function trustWorkspaceForHooks(
  workspaceRoot: string,
  options?: HooksTrustOptions,
): { ok: boolean; error?: string } {
  if (!workspaceRoot || workspaceRoot.trim() === '') {
    return { ok: false, error: '工作区路径为空' };
  }
  const filePath = resolveHooksTrustFilePath(options);
  const key = normalizeWorkspaceKey(workspaceRoot);

  try {
    const existing = readTrustFile(filePath).roots;
    existing.add(key);
    const content: TrustFileContent = { trustedWorkspaces: [...existing].sort() };
    const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, `${JSON.stringify(content, null, 2)}\n`, 'utf8');
    renameSync(tempPath, filePath);
    // 主动刷新缓存：刚写完就重新 stat 可能拿到旧的 mtime（同毫秒内多次写入），
    // 那会让「点了信任但 hook 还是没跑」成为一次性的诡异现象。
    const mtimeMs = statSync(filePath).mtimeMs;
    trustCache = { filePath, mtimeMs, roots: new Set(content.trustedWorkspaces) };
    notifyHooksTrustChanged();
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logGatewayWarn('[hooks] 写入工作区信任失败', {
      filePath,
      workspaceRoot: key,
      errorMessage: message,
    });
    return { ok: false, error: message };
  }
}

/**
 * 取消对某个工作区的信任（幂等：本来就没信任时也算成功）。
 *
 * **必须提供这条路径**：只有「信任」没有「撤销」，用户一旦点错（或者信任了一个后来
 * 发现不可信的仓库），唯一出路就是手动改 `hooks-trust.json` —— 而那个文件在数据目录里，
 * 用户既不知道它在哪、也不会想到去改它。安全开关如果没有关闭方式，用户就只会绕过它。
 *
 * 失败策略与 `trustWorkspaceForHooks` 一致：只告警不抛错。
 */
export function untrustWorkspaceForHooks(
  workspaceRoot: string,
  options?: HooksTrustOptions,
): { ok: boolean; error?: string } {
  if (!workspaceRoot || workspaceRoot.trim() === '') {
    return { ok: false, error: '工作区路径为空' };
  }
  const filePath = resolveHooksTrustFilePath(options);
  const key = normalizeWorkspaceKey(workspaceRoot);

  try {
    const existing = readTrustFile(filePath).roots;
    // 本来就不在集合里：幂等返回成功，但**不**重写文件——避免「取消一个不存在的工作区」
    // 把一个原本不存在的信任文件凭空创建出来。
    if (!existing.has(key)) {
      return { ok: true };
    }
    existing.delete(key);
    const content: TrustFileContent = { trustedWorkspaces: [...existing].sort() };
    const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, `${JSON.stringify(content, null, 2)}\n`, 'utf8');
    renameSync(tempPath, filePath);
    const mtimeMs = statSync(filePath).mtimeMs;
    trustCache = { filePath, mtimeMs, roots: new Set(content.trustedWorkspaces) };
    notifyHooksTrustChanged();
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logGatewayWarn('[hooks] 撤销工作区信任失败', {
      filePath,
      workspaceRoot: key,
      errorMessage: message,
    });
    return { ok: false, error: message };
  }
}

/** 测试用：清空进程内缓存（改环境变量或换临时目录后必须调用）。 */
export function resetHooksTrustCacheForTesting(): void {
  trustCache = null;
}
