/**
 * 工作区文件索引：为聊天输入框的 `@` 文件提及提供**递归展开**的扁平文件列表。
 *
 * 与 `/workspace/tree` 不同，这里不做层数限制（tree 的 MAX_DEPTH=4 /
 * MAX_ENTRIES=500 导致深层嵌套文件永远拿不到），只受总条目数上限约束，
 * 并按 BFS 顺序返回，让浅层文件优先出现。
 *
 * 全程 best-effort：任何目录读取失败都跳过，绝不向调用方抛错。忽略规则按
 * 根目录隔离：`getWorkspaceFileIndex` 从 `getWorkspaceIgnoreManager` 取该根的
 * 独立管理器，`collectWorkspaceFileIndex` 也可显式接收忽略断言。
 */

import { promises as fsp, type Dirent } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createAgentIgnoreManager, defaultIgnoreManager } from '@openAwork/agent-core';
import type { AgentIgnoreManager } from '@openAwork/agent-core';
import { WORKSPACE_SEARCH_IGNORED_DIRS } from './workspace-ignored-dirs.js';

export const WORKSPACE_FILE_INDEX_DEFAULT_MAX_ENTRIES = 20000;
const WORKSPACE_FILE_INDEX_MAX_ENTRIES = 50000;
const WORKSPACE_FILE_INDEX_MIN_MAX_ENTRIES = 1000;

/**
 * 缓存条目的**新鲜期**：窗口内的重复查询不会再走文件系统。
 *
 * 超过窗口**不会**让调用方等重建——过期条目照旧返回，重建排进后台
 * （见 `getWorkspaceFileIndex`）。因此这个值只影响「后台多久可能重建一次」，
 * 不再是用户可感知的延迟来源。
 */
export const WORKSPACE_FILE_INDEX_CACHE_TTL_MS = 15_000;
/** 进程内最多缓存的根目录数量，超出后按 `builtAt` 淘汰最旧的一个。 */
export const WORKSPACE_FILE_INDEX_CACHE_MAX_ENTRIES = 16;

/** 后台重建的合并窗口：写盘风暴期间只重建一次。 */
export const WORKSPACE_FILE_INDEX_REBUILD_DEBOUNCE_MS = 300;
/**
 * 同一根目录两次后台重建之间的最小间隔。
 *
 * agent 长时间写盘时失效会被高频触发，而这个最小间隔把「每轮一次重建」压到
 * 「最多每秒一次」，避免后台重建本身变成 CPU 噪声。
 */
export const WORKSPACE_FILE_INDEX_BACKGROUND_BUILD_MIN_INTERVAL_MS = 1_000;
/**
 * 「有人正在用这个根目录」的时间窗：只有窗口内被检索过（或显式预热过）的根目录
 * 才值得后台重建。
 *
 * 没有它，一个只跑 agent、从不打开 `@` 面板的会话会让索引在每次写盘后被重扫一遍，
 * 纯属白烧 CPU；而缓存条目本身在 TTL / 容量淘汰后自然消失，不会越积越多。
 */
export const WORKSPACE_FILE_INDEX_REBUILD_INTEREST_MS = 5 * 60_000;
/**
 * 辅助状态表（兴趣时刻 / 节流时刻 / 失效序号）的根目录数量上限。
 *
 * `fileIndexCache` 自己有 16 个根的上限，但会话可以在成百上千个临时工作区之间
 * 切换，那三张表若只增不减就会一路涨上去。超出上限按 LRU 淘汰最旧的根——被淘汰
 * 只是失去「最近有人用」的记忆，下一次检索 / 预热会重新登记，不丢数据。
 */
export const WORKSPACE_FILE_INDEX_AUX_STATE_MAX_ENTRIES = 256;

export interface CollectWorkspaceFileIndexInput {
  rootPath: string;
  maxEntries?: number;
  shouldIgnore?: (absolutePath: string) => boolean;
}

export interface WorkspaceFileIndexResult {
  files: string[];
  truncated: boolean;
  visited: number;
}

/** 按根目录隔离的忽略管理器缓存，与文件索引缓存同上限。 */
const ignoreManagerCache = new Map<string, Promise<AgentIgnoreManager>>();

/**
 * 返回 `workspaceRoot` 专属的忽略管理器，加载过程按根去重并缓存。
 *
 * 每个管理器持有自己的 `projectRoot`，因此多个工作区根交替服务时互不污染。
 * 加载失败不永久缓存：删除条目后允许下一次重试。
 */
export async function getWorkspaceIgnoreManager(
  workspaceRoot: string,
): Promise<AgentIgnoreManager> {
  const cached = ignoreManagerCache.get(workspaceRoot);
  if (cached) {
    return cached;
  }

  const manager = createAgentIgnoreManager();
  const loadPromise = manager.loadRules(workspaceRoot).then(() => manager);
  ignoreManagerCache.set(workspaceRoot, loadPromise);
  while (ignoreManagerCache.size > WORKSPACE_FILE_INDEX_CACHE_MAX_ENTRIES) {
    const oldestKey = ignoreManagerCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    ignoreManagerCache.delete(oldestKey);
  }

  try {
    return await loadPromise;
  } catch (error) {
    // `Map` 插入顺序即缓存顺序；失败条目必须删除，否则重试永远命中拒绝态。
    ignoreManagerCache.delete(workspaceRoot);
    throw error;
  }
}

function clampMaxEntries(maxEntries: number | undefined): number {
  if (maxEntries === undefined) {
    return WORKSPACE_FILE_INDEX_DEFAULT_MAX_ENTRIES;
  }
  return Math.min(
    WORKSPACE_FILE_INDEX_MAX_ENTRIES,
    Math.max(WORKSPACE_FILE_INDEX_MIN_MAX_ENTRIES, maxEntries),
  );
}

/**
 * 广度优先遍历 `rootPath`，返回相对根目录、`/` 分隔的扁平文件路径列表。
 *
 * - 根层文件在前，随后逐层下降；同一目录内按 `name` 的 `localeCompare` 排序；
 * - 目录、符号链接、忽略集合命中项、`shouldIgnore` 断言命中项都不返回；
 * - `files.length === maxEntries` 后不再收集，若仍能发现下一个文件则
 *   `truncated: true`。
 *
 * 默认的 `shouldIgnore` 只认**内置敏感模式**（`shouldProtectForRead`），**不看
 * `.gitignore`**，也**不应用 `.agentignore` / 全局 / runtime 排除策略**——前者只表达
 * 「不进版本库」，后者只约束写入，均不决定工作台里的读取 / 展示可见性。
 */
export async function collectWorkspaceFileIndex(
  input: CollectWorkspaceFileIndexInput,
): Promise<WorkspaceFileIndexResult> {
  const { rootPath } = input;
  const maxEntries = clampMaxEntries(input.maxEntries);
  const shouldIgnore =
    input.shouldIgnore ?? ((path: string) => defaultIgnoreManager.shouldProtectForRead(path));
  const files: string[] = [];
  let visited = 0;

  // BFS：队列用 head 游标推进，避免大目录树下的 O(n²) shift 开销。
  const queue: string[] = [rootPath];
  let head = 0;

  while (head < queue.length) {
    const dirPath = queue[head]!;
    head += 1;

    let entries: Dirent[];
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      // 不可读目录：跳过，遍历继续。
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      visited += 1;
      if (WORKSPACE_SEARCH_IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;

      const entryPath = join(dirPath, entry.name);
      if (shouldIgnore(entryPath)) continue;

      if (entry.isDirectory()) {
        queue.push(entryPath);
        continue;
      }
      if (!entry.isFile()) continue;

      if (files.length >= maxEntries) {
        return { files, truncated: true, visited };
      }
      files.push(relative(rootPath, entryPath).replaceAll('\\', '/'));
    }
  }

  return { files, truncated: false, visited };
}

export interface WorkspaceFileIndexEntry {
  relativePath: string;
  label: string;
  lowerLabel: string;
  lowerPath: string;
  depth: number;
}

export interface CachedWorkspaceFileIndex {
  rootPath: string;
  files: readonly WorkspaceFileIndexEntry[];
  directories: readonly string[];
  truncated: boolean;
  builtAt: number;
}

export interface GetWorkspaceFileIndexInput {
  rootPath: string;
  /** 忽略规则所属的工作区根；缺省时回退到 `rootPath`。 */
  ignoreRoot?: string;
  now?: number;
  /** 用户手动刷新索引：丢弃缓存并重建，确保返回刷新时刻之后的最新文件清单。 */
  forceRefresh?: boolean;
}

const fileIndexCache = new Map<string, CachedWorkspaceFileIndex>();

/** 最近一次「有人使用该根目录」（检索 / 预热）的单调时刻，决定是否值得后台重建。 */
const indexInterestAt = new Map<string, number>();

/** 进行中的构建，按根目录单飞：并发检索与后台重建共享同一次遍历。 */
const inFlightIndexBuilds = new Map<string, Promise<CachedWorkspaceFileIndex>>();

/** 排队中的后台重建（防抖后的待办）及其入参。 */
const pendingRebuildTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingRebuildInputs = new Map<string, GetWorkspaceFileIndexInput>();

/** 上次后台重建的单调时刻，用于把重建频率压到「最多每秒一次」。 */
const lastBackgroundBuildAt = new Map<string, number>();

/**
 * 每个根目录的「失效序号」：只用来判断一次构建有没有跨越写盘。
 *
 * 竞态是这样的：写盘 → 失效（删条目 + 排队重建）→ 后台重建开始遍历 → 用户又写
 * 盘 → 第二次失效因「已有构建在跑」被早退 → 第一次构建带着**可能漏掉新文件**
 * 的结果写回缓存，还被标成新鲜。表现就是「刚写的文件搜不到」，而且要等 15s
 * 过期后才自愈。
 *
 * 因此构建开始时记下序号、写回前再读一次：变了就把 `builtAt` 归零（等于「立刻
 * 过期」），下一次检索走 SWR 先返回它、同时再排一次重建。代价是一次检索看到稍旧
 * 的列表，而不是十几秒看不到新文件。
 */
const invalidationEpoch = new Map<string, number>();

function bumpInvalidationEpoch(cacheKey: string): void {
  invalidationEpoch.set(cacheKey, (invalidationEpoch.get(cacheKey) ?? 0) + 1);
}

function normalizeCachePath(path: string): string {
  const normalized = resolve(path).replaceAll('\\', '/').replace(/\/+$/, '');
  return normalized === '' ? '/' : normalized;
}

function isSamePathOrAncestor(candidatePath: string, targetPath: string): boolean {
  if (candidatePath === targetPath) {
    return true;
  }
  return targetPath.startsWith(candidatePath === '/' ? '/' : `${candidatePath}/`);
}

/**
 * 索引「版本」——供前端轮询工作区是否变化，与缓存条目**解耦**。
 *
 * 缓存条目（`fileIndexCache`）会被 TTL 过期或容量淘汰删除，`builtAt` 又是墙钟
 * 时间、既不单调也会随条目一起消失。预览刷新需要的是一个**只增不减的进程内序号**：
 * 某根目录的索引一旦被（重）建或失效，它的版本就前进一次，即便缓存条目随后被
 * 淘汰，这个前进仍然可被观察到。
 *
 * 版本按 `normalizeCachePath(root)` 分根记录；某路径首次被读取时惰性登记为当前
 * 全局值。这样「从未建过索引的根」也不会被其他根目录的构建 / 失效波及——它只在
 * 自己真正变化时才前进，避免无关工作区触发预览刷新。
 */
let globalIndexVersion = 0;
const indexVersionByRoot = new Map<string, number>();

/** 单调推进全局序号，并把给定根目录的版本钉到新值。 */
function bumpIndexVersions(keys: Iterable<string>): void {
  globalIndexVersion += 1;
  for (const key of keys) {
    indexVersionByRoot.set(key, globalIndexVersion);
  }
}

/**
 * 返回索引版本：无参数给全局序号；给 `rootPath` 时给该根目录的版本。
 *
 * 未见过的根目录首次读取会被惰性登记为当前全局值，之后无关根目录的变化不会
 * 改变它——调用方据此判断「自己关心的根」是否真的变了。
 */
export function getWorkspaceFileIndexVersion(rootPath?: string): number {
  if (rootPath === undefined) {
    return globalIndexVersion;
  }
  const key = normalizeCachePath(rootPath);
  const known = indexVersionByRoot.get(key);
  if (known !== undefined) {
    return known;
  }
  indexVersionByRoot.set(key, globalIndexVersion);
  return globalIndexVersion;
}

/**
 * 把扁平相对路径列表构建成检索条目：文件条目 + 去重排序后的目录集合。
 *
 * 同时被本地索引与 SSH 远端索引复用，保证两端 `@` 检索的条目结构与排序一致。
 */
export function buildWorkspaceFileIndexEntries(relativePaths: readonly string[]): {
  files: WorkspaceFileIndexEntry[];
  directories: string[];
} {
  const files: WorkspaceFileIndexEntry[] = [];
  const directories = new Set<string>();

  for (const relativePath of relativePaths) {
    const segments = relativePath.split('/').filter((segment) => segment.length > 0);
    const label = segments[segments.length - 1];
    if (label === undefined) {
      continue;
    }

    files.push({
      relativePath,
      label,
      lowerLabel: label.toLowerCase(),
      lowerPath: relativePath.toLowerCase(),
      depth: segments.length,
    });

    for (let depth = 1; depth < segments.length; depth += 1) {
      directories.add(segments.slice(0, depth).join('/'));
    }
  }

  return {
    files,
    directories: Array.from(directories).sort((left, right) => left.localeCompare(right)),
  };
}

function evictOldestCachedIndexes(): void {
  while (fileIndexCache.size > WORKSPACE_FILE_INDEX_CACHE_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestBuiltAt = Number.POSITIVE_INFINITY;
    for (const [key, cached] of fileIndexCache) {
      if (cached.builtAt < oldestBuiltAt) {
        oldestBuiltAt = cached.builtAt;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) {
      return;
    }
    fileIndexCache.delete(oldestKey);
  }
}

/**
 * 剪掉辅助状态表里已经没人在用的根目录（跟着缓存淘汰一起跑）。
 *
 * 保留条件只有一条：它还在缓存里，或者 5 分钟兴趣窗内还有人用。两者都不满足
 * 时，这条记录再也产生不了任何行为（不会触发重建、也不会有构建读它的序号）。
 */
function pruneAuxiliaryIndexState(now: number): void {
  for (const key of [...indexInterestAt.keys()]) {
    if (fileIndexCache.has(key) || hasRecentIndexInterest(key, now)) continue;
    indexInterestAt.delete(key);
    lastBackgroundBuildAt.delete(key);
    invalidationEpoch.delete(key);
  }
  for (const key of [...lastBackgroundBuildAt.keys()]) {
    if (fileIndexCache.has(key) || indexInterestAt.has(key)) continue;
    lastBackgroundBuildAt.delete(key);
  }
  for (const key of [...invalidationEpoch.keys()]) {
    if (fileIndexCache.has(key) || indexInterestAt.has(key)) continue;
    invalidationEpoch.delete(key);
  }
}

function markIndexInterest(cacheKey: string): void {
  // 先删再插：Map 的枚举顺序即 recency（末尾最新），淘汰从头部取最旧的。
  indexInterestAt.delete(cacheKey);
  indexInterestAt.set(cacheKey, performance.now());
  while (indexInterestAt.size > WORKSPACE_FILE_INDEX_AUX_STATE_MAX_ENTRIES) {
    const oldestKey = indexInterestAt.keys().next().value;
    if (oldestKey === undefined) break;
    indexInterestAt.delete(oldestKey);
    // 兴趣条目被淘汰后，为它保留的重建节流状态一并丢弃；失效序号不动
    //（可能仍有构建在跑，删掉会让那轮构建误判成「没失效过」）。
    lastBackgroundBuildAt.delete(oldestKey);
  }
}

function hasRecentIndexInterest(cacheKey: string, now: number): boolean {
  const lastAt = indexInterestAt.get(cacheKey);
  return lastAt !== undefined && now - lastAt < WORKSPACE_FILE_INDEX_REBUILD_INTEREST_MS;
}

/**
 * 新索引与缓存里的旧条目是否「文件清单完全一致」。
 *
 * 一致就不推进版本：前端预览按版本号决定是否重新拉取，纯 TTL 触发的重建
 * 不该让预览一遍遍刷新。首建（无旧条目）一律算变化。
 */
function hasSameFileList(
  previous: CachedWorkspaceFileIndex | undefined,
  next: CachedWorkspaceFileIndex,
): boolean {
  if (previous === undefined) return false;
  if (previous.truncated !== next.truncated) return false;
  if (previous.files.length !== next.files.length) return false;
  for (let index = 0; index < next.files.length; index += 1) {
    if (previous.files[index]!.relativePath !== next.files[index]!.relativePath) return false;
  }
  return true;
}

/** 真正遍历一次并写回缓存；不做单飞，调用方必须经 `startWorkspaceFileIndexBuild`。 */
async function buildWorkspaceFileIndex(
  input: GetWorkspaceFileIndexInput,
  builtAt: number,
): Promise<CachedWorkspaceFileIndex> {
  const { rootPath } = input;
  const cacheKey = normalizeCachePath(rootPath);
  const epochAtStart = invalidationEpoch.get(cacheKey) ?? 0;
  const ignoreManager = await getWorkspaceIgnoreManager(input.ignoreRoot ?? rootPath);
  const collected = await collectWorkspaceFileIndex({
    rootPath,
    shouldIgnore: (absolutePath) => ignoreManager.shouldProtectForRead(absolutePath),
  });
  const { files, directories } = buildWorkspaceFileIndexEntries(collected.files);
  const previous = fileIndexCache.get(cacheKey);
  // 遍历期间发生过写盘失效：这次结果可能漏文件，不许当成新鲜条目挂 15 秒。
  const invalidatedDuringBuild = (invalidationEpoch.get(cacheKey) ?? 0) !== epochAtStart;
  const built: CachedWorkspaceFileIndex = {
    rootPath,
    files,
    directories,
    truncated: collected.truncated,
    builtAt: invalidatedDuringBuild ? 0 : builtAt,
  };
  fileIndexCache.set(cacheKey, built);
  if (!hasSameFileList(previous, built)) {
    // 首次构建 / 文件清单真的变了才推进版本（预览刷新依据）。
    bumpIndexVersions([cacheKey]);
  }
  evictOldestCachedIndexes();
  pruneAuxiliaryIndexState(performance.now());
  return built;
}

/**
 * 按根目录单飞的构建入口。
 *
 * 没有它，`@` 面板每敲一个字符就会各自触发一次整树遍历（客户端的 120ms 防抖
 * 只能缓解、不能消除），而后台重建与请求路径同时到达时还会各扫一遍。
 */
function startWorkspaceFileIndexBuild(
  input: GetWorkspaceFileIndexInput,
  builtAt: number,
): Promise<CachedWorkspaceFileIndex> {
  const cacheKey = normalizeCachePath(input.rootPath);
  const running = inFlightIndexBuilds.get(cacheKey);
  if (running !== undefined) {
    return running;
  }

  const build = buildWorkspaceFileIndex(input, builtAt);
  inFlightIndexBuilds.set(cacheKey, build);
  const settle = (): void => {
    if (inFlightIndexBuilds.get(cacheKey) === build) {
      inFlightIndexBuilds.delete(cacheKey);
    }
  };
  build.then(settle, settle);
  return build;
}

/**
 * 排队一次后台重建：防抖 + 最小间隔 + 单飞 + 「有人用才建」。
 *
 * 这是「后台创建缓存」的唯一入口——调用方永不等待它，失败只记 warn：索引是
 * 检索的加速层，重建失败时旧索引（或空结果）照常服务，绝不让检索报错。
 */
function scheduleBackgroundWorkspaceFileIndexBuild(input: GetWorkspaceFileIndexInput): void {
  const cacheKey = normalizeCachePath(input.rootPath);
  if (inFlightIndexBuilds.has(cacheKey)) {
    // 已有构建在跑，它结束时缓存就是新的，无需再排一次。
    return;
  }
  if (!hasRecentIndexInterest(cacheKey, performance.now())) {
    // 没人用这个根目录（只有 agent 在写盘）：不为它烧 CPU。
    return;
  }

  pendingRebuildInputs.set(cacheKey, input);
  if (pendingRebuildTimers.has(cacheKey)) {
    return;
  }

  const lastAt = lastBackgroundBuildAt.get(cacheKey);
  const sinceLast = lastAt === undefined ? Number.POSITIVE_INFINITY : performance.now() - lastAt;
  const wait = Math.max(
    WORKSPACE_FILE_INDEX_REBUILD_DEBOUNCE_MS,
    WORKSPACE_FILE_INDEX_BACKGROUND_BUILD_MIN_INTERVAL_MS - sinceLast,
  );
  const timer = setTimeout(() => {
    pendingRebuildTimers.delete(cacheKey);
    const pending = pendingRebuildInputs.get(cacheKey);
    pendingRebuildInputs.delete(cacheKey);
    if (pending === undefined) return;
    lastBackgroundBuildAt.set(cacheKey, performance.now());
    void startWorkspaceFileIndexBuild(pending, Date.now()).catch((error: unknown) => {
      console.warn('[workspace-file-index] 后台重建文件索引失败，检索将继续使用旧索引', error);
    });
  }, wait);
  // 后台任务不持有事件循环：网关要退出时不必等它。
  timer.unref?.();
  pendingRebuildTimers.set(cacheKey, timer);
}

/**
 * 返回 `rootPath` 的缓存索引：新鲜期内直接复用，过期后**先返回旧索引**再后台重建。
 *
 * 这是本模块的核心语义（stale-while-revalidate）：
 *
 * - 命中新鲜条目 → 直接返回；
 * - 命中过期条目 → 立刻返回旧条目，同时排一次后台重建。用户感觉不到重建；
 * - 完全没有条目 → 单飞阻塞构建（只在「从没检索过这个根」时发生，通常已被
 *   `warmWorkspaceFileIndex` 提前建好）。
 *
 * 为什么必须这样：整树遍历要按「每条路径 × 每条规则」跑 ignore 判定（本仓库实测
 * 2 万条目约 400ms，工作区越大越慢），把它放在请求路径上意味着空闲超过 TTL 后
 * 的第一次 `@` 必然卡住这么久。
 *
 * `now` 可注入，测试据此验证命中 / 过期。缓存只在进程内存里，超过
 * `WORKSPACE_FILE_INDEX_CACHE_MAX_ENTRIES` 时淘汰 `builtAt` 最小的根目录。
 */
/**
 * 强制重建 `rootPath` 的索引（用户手动刷新）。
 *
 * 不能只调用 `invalidateWorkspaceFileIndex` 再检索：失效会把后台重建排进防抖队列，
 * 与随后的检索重复扫描；而若当时已有构建在跑，检索会直接拿到那份旧构建的结果。
 * 这里先推进失效序号并等待在途构建结束，再单飞启动新一轮构建，保证返回值反映
 * 刷新时刻之后的目录状态。
 */
async function refreshWorkspaceFileIndex(
  input: GetWorkspaceFileIndexInput,
  cacheKey: string,
  now: number,
): Promise<CachedWorkspaceFileIndex> {
  fileIndexCache.delete(cacheKey);
  bumpInvalidationEpoch(cacheKey);
  while (inFlightIndexBuilds.has(cacheKey)) {
    const running = inFlightIndexBuilds.get(cacheKey);
    if (running === undefined) break;
    await running.catch(() => undefined);
  }
  fileIndexCache.delete(cacheKey);
  return startWorkspaceFileIndexBuild(input, now);
}

export async function getWorkspaceFileIndex(
  input: GetWorkspaceFileIndexInput,
): Promise<CachedWorkspaceFileIndex> {
  const { rootPath, forceRefresh = false } = input;
  const now = input.now ?? Date.now();
  const cacheKey = normalizeCachePath(rootPath);
  markIndexInterest(cacheKey);

  if (forceRefresh) {
    return refreshWorkspaceFileIndex(input, cacheKey, now);
  }

  const cached = fileIndexCache.get(cacheKey);
  if (cached !== undefined) {
    if (now - cached.builtAt < WORKSPACE_FILE_INDEX_CACHE_TTL_MS) {
      return cached;
    }
    scheduleBackgroundWorkspaceFileIndexBuild(input);
    return cached;
  }

  return startWorkspaceFileIndexBuild(input, now);
}

export interface WarmWorkspaceFileIndexInput {
  rootPath: string;
  /** 忽略规则所属的工作区根；缺省时回退到 `rootPath`。 */
  ignoreRoot?: string;
}

/**
 * 后台预热某个工作区的索引：fire-and-forget，永不抛错、永不阻塞调用方。
 *
 * 触发点是「会话打开」（`GET /sessions/:id`），不是用户敲 `@` 的那一刻——那时
 * 再建就已经来不及了。预热自身也走防抖 + 单飞 + 最小间隔，因此重复调用只会做
 * 一次 Map 查询。
 */
export function warmWorkspaceFileIndex(input: WarmWorkspaceFileIndexInput): void {
  // fire-and-forget 不等于「不用管 rejection」：预热失败必须被消费并留痕，
  // 否则就是一条 unhandled rejection（而且它的失败本来只该降级为「检索时再建」）。
  void runWorkspaceFileIndexWarmup(input).catch((error: unknown) => {
    console.warn(`[workspace-file-index] 预热文件索引失败，改为检索时构建`, error);
  });
}

async function runWorkspaceFileIndexWarmup(input: WarmWorkspaceFileIndexInput): Promise<void> {
  const cacheKey = normalizeCachePath(input.rootPath);
  const cached = fileIndexCache.get(cacheKey);
  if (cached !== undefined && Date.now() - cached.builtAt < WORKSPACE_FILE_INDEX_CACHE_TTL_MS) {
    // 已经是新的：只登记「有人在用」，让后续写盘失效值得后台重建。
    markIndexInterest(cacheKey);
    return;
  }

  // 目录不存在 / 是文件时不预热：否则会把一份「空索引」写进缓存，
  // 而检索路由自己会先 stat 并回 404。
  const stat = await fsp.stat(input.rootPath).catch(() => null);
  if (stat === null || !stat.isDirectory()) {
    return;
  }

  markIndexInterest(cacheKey);
  scheduleBackgroundWorkspaceFileIndexBuild(input);
}

/**
 * 失效 `targetPath` 命中（自身 / 祖先 / 子孙）的缓存根目录；无参数时清空全部。
 *
 * 先 `resolve` 再按“分隔符结尾”做前缀比较，避免 `/foo` 误伤 `/foobar`。
 */
export function invalidateWorkspaceFileIndex(targetPath?: string): void {
  if (targetPath === undefined) {
    // 先记下被清掉的根目录，清空后再为它们排后台重建：
    // 条目一旦删除，下一次检索就只能阻塞着重建，那正是本模块要消除的停顿。
    const clearedEntries = [...fileIndexCache.entries()].map(([key, entry]) => ({
      key,
      rootPath: entry.rootPath,
    }));
    fileIndexCache.clear();
    // 全清：所有已知根目录版本整体前进，未登记者继续用全局序号兜底。
    bumpIndexVersions([...indexVersionByRoot.keys()]);
    // 正在构建中的根（可能还没有缓存条目）同样要标记「这轮结果不可信」。
    for (const key of inFlightIndexBuilds.keys()) {
      bumpInvalidationEpoch(key);
    }
    for (const { key, rootPath } of clearedEntries) {
      bumpInvalidationEpoch(key);
      scheduleBackgroundWorkspaceFileIndexBuild({ rootPath });
    }
    return;
  }

  const normalizedTarget = normalizeCachePath(targetPath);
  const affectedRoots = new Set<string>([normalizedTarget]);
  const invalidatedRoots: string[] = [];
  for (const [key, cached] of fileIndexCache) {
    const normalizedKey = normalizeCachePath(key);
    if (
      isSamePathOrAncestor(normalizedKey, normalizedTarget) ||
      isSamePathOrAncestor(normalizedTarget, normalizedKey)
    ) {
      fileIndexCache.delete(key);
      // 删条目 = 这轮若正有构建在跑，它的结果已经不可信。
      bumpInvalidationEpoch(key);
      invalidatedRoots.push(cached.rootPath);
      affectedRoots.add(normalizedKey);
    }
  }
  // 首次构建（缓存里还没有条目）期间同样可能撞上写盘：构建键在 in-flight 表里，
  // 必须一并标记，否则那轮结果会被当成新鲜条目挂满整个 TTL。
  for (const key of inFlightIndexBuilds.keys()) {
    if (
      isSamePathOrAncestor(key, normalizedTarget) ||
      isSamePathOrAncestor(normalizedTarget, key)
    ) {
      bumpInvalidationEpoch(key);
    }
  }
  // 失效目标常常是文件 / 子目录，而前端轮询的是工作区根：把所有「目标的祖先」
  // 版本一并推进，保证根路径的版本能反映子路径的变化（即使根的缓存已淘汰）。
  for (const key of indexVersionByRoot.keys()) {
    if (isSamePathOrAncestor(key, normalizedTarget)) {
      affectedRoots.add(key);
    }
  }
  bumpIndexVersions(affectedRoots);
  // 写盘之后立刻排一次后台重建（防抖 + 最小间隔），让用户下一次 `@` 直接命中新索引。
  for (const rootPath of invalidatedRoots) {
    scheduleBackgroundWorkspaceFileIndexBuild({ rootPath });
  }
}

/**
 * 对 `targetPath` 命中的根目录做「保留基线的重新校验」：不删除缓存条目、
 * **不立刻推进版本**，只把缓存标为过期并排后台重建；重建后由 `hasSameFileList`
 * 判定文件清单是否真的变化，只有变了才推进版本。
 *
 * 为什么需要它：`bash` / `interactive_bash` / `run_bash_in_background` 这类工具
 * 可能写盘也可能只是 `ls` / `sed -n` / `grep` / `python -c` 等只读查询，无法
 * 静态区分。若像写文件工具那样直接 `invalidateWorkspaceFileIndex`（删缓存 +
 * 立即 bump 版本），Agent 每跑一条只读命令都会让 `/workspace/files/index-version`
 * 前进一次，前端浏览器预览跟着整页 reload——表现为「每隔几秒闪一下」。
 *
 * 代价：shell 命令真正修改文件内容但未改变文件清单时不会推进预览版本（预览
 * 需要手动刷新或等下一次显式写工具触发）；对只读命令占绝大多数的 Agent 会话，
 * 这个取舍换来预览不再被误触发。
 */
export function revalidateWorkspaceFileIndex(targetPath?: string): void {
  const markStaleAndSchedule = (key: string, rootPath: string): void => {
    const cached = fileIndexCache.get(key);
    if (cached !== undefined) {
      fileIndexCache.set(key, { ...cached, builtAt: 0 });
    }
    scheduleBackgroundWorkspaceFileIndexBuild({ rootPath });
  };

  if (targetPath === undefined) {
    for (const [key, cached] of [...fileIndexCache.entries()]) {
      markStaleAndSchedule(key, cached.rootPath);
    }
    for (const key of inFlightIndexBuilds.keys()) {
      bumpInvalidationEpoch(key);
    }
    return;
  }

  const normalizedTarget = normalizeCachePath(targetPath);
  const affectedRoots = new Map<string, string>();
  for (const [key, cached] of fileIndexCache) {
    const normalizedKey = normalizeCachePath(key);
    if (
      isSamePathOrAncestor(normalizedKey, normalizedTarget) ||
      isSamePathOrAncestor(normalizedTarget, normalizedKey)
    ) {
      affectedRoots.set(key, cached.rootPath);
    }
  }
  for (const [key, rootPath] of affectedRoots) {
    markStaleAndSchedule(key, rootPath);
  }
  // 正在构建中的目录结果可能漏掉刚刚的写盘，标成不可信（builtAt=0），等它结束
  // 后下一次读取会再排一轮重建；不在这里提前推进版本。
  for (const key of inFlightIndexBuilds.keys()) {
    if (
      isSamePathOrAncestor(key, normalizedTarget) ||
      isSamePathOrAncestor(normalizedTarget, key)
    ) {
      bumpInvalidationEpoch(key);
    }
  }
}

/**
 * 测试用：立即执行排队中的后台重建并等待全部结束。
 *
 * 生产路径靠真实定时器，测试里等真实 300ms 既慢又不稳定，所以给一个显式的
 * 「把后台队列跑干净」的钩子。
 */
export async function __flushWorkspaceFileIndexBackgroundBuildsForTest(): Promise<void> {
  const queuedKeys = [...pendingRebuildTimers.keys()];
  for (const [key, timer] of pendingRebuildTimers) {
    clearTimeout(timer);
    pendingRebuildTimers.delete(key);
  }
  for (const key of queuedKeys) {
    const pending = pendingRebuildInputs.get(key);
    pendingRebuildInputs.delete(key);
    if (pending === undefined) continue;
    lastBackgroundBuildAt.set(key, performance.now());
    void startWorkspaceFileIndexBuild(pending, Date.now()).catch(() => undefined);
  }
  while (inFlightIndexBuilds.size > 0) {
    await Promise.allSettled([...inFlightIndexBuilds.values()]);
  }
}

/** 测试用：辅助状态表当前条目数（断言它们不会按访问过的根目录无限增长）。 */
export function __getWorkspaceFileIndexAuxStateSizeForTest(): {
  interest: number;
  lastBackgroundBuild: number;
  invalidationEpoch: number;
} {
  return {
    interest: indexInterestAt.size,
    lastBackgroundBuild: lastBackgroundBuildAt.size,
    invalidationEpoch: invalidationEpoch.size,
  };
}

export function __resetWorkspaceFileIndexCacheForTest(): void {
  for (const timer of pendingRebuildTimers.values()) {
    clearTimeout(timer);
  }
  pendingRebuildTimers.clear();
  pendingRebuildInputs.clear();
  indexInterestAt.clear();
  lastBackgroundBuildAt.clear();
  invalidationEpoch.clear();
  inFlightIndexBuilds.clear();
  fileIndexCache.clear();
  ignoreManagerCache.clear();
  indexVersionByRoot.clear();
  globalIndexVersion = 0;
}
