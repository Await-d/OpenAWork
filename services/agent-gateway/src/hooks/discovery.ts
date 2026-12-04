/**
 * hooks 配置文件的发现与缓存。
 *
 * ## 三层来源
 *
 * | 层 | 路径 | 是否需要信任 |
 * | --- | --- | --- |
 * | `user` | `<configDir>/hooks.json` | 否（用户自己的机器） |
 * | `project` | `<workspaceRoot>/.openawork/hooks.json` | **是** |
 * | `cursor` | `<workspaceRoot>/.cursor/hooks.json` | **是** |
 *
 * **项目级为什么必须显式信任**：仓库里有一个 `.openawork/hooks.json` 等价于「这个仓库可以
 * 要求网关跑任意 shell 命令」。克隆一个陌生仓库、`git checkout` 一个分支、甚至只是打开一个
 * 别人给的压缩包，都可能凭空获得在本机执行命令的能力——这是典型的「克隆即执行」供应链攻击
 * 面。因此项目级文件只在用户显式信任该工作区（`trust.ts` 的 `hooks-trust.json`，或
 * `OPENAWORK_TRUST_PROJECT_HOOKS=1` 逃生门）之后才生效。
 *
 * **`cursor` 层与 `project` 层同级**：`.cursor/hooks.json` 同样是仓库内容，同样随 clone 而来。
 * 把它当「用户级」会让 Cursor 用户在自己机器上配的 hooks 变成所有仓库共享，既不安全也不符合
 * 直觉（Cursor 的语义也是「这个项目里的 hook」）。
 *
 * ## 缓存
 *
 * 每个文件按 `(mtimeMs, size)` 做缓存键：文件没变就不重复解析。**不做 TTL**——hooks 文件
 * 是用户手改的小文件，改完下一次事件就该生效；TTL 会让「刚加的 hook 不跑」变成一个需要
 * 等待几十秒才自愈的怪现象。解析成本本身很低（一个 JSON.parse + zod 校验）。
 *
 * 缓存键里带 `sourcePath`：不同工作区可能各有自己的 `.openawork/hooks.json`，用路径作键
 * 天然隔离，不需要在切工作区时手动清缓存。
 */

import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createPlatformAdapter } from '@openAwork/platform-adapter';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { parseHookConfigContent } from './config.js';
import { matchesToolPattern } from './matcher.js';
import { isWorkspaceTrustedForHooks } from './trust.js';
import type { HookSourceLayer, HookSpec } from './types.js';

/** 用户级 hooks 文件名（放在配置目录下）。 */
export const USER_HOOKS_FILE_NAME = 'hooks.json';

/** 项目级 hooks 相对路径（相对工作区根）。 */
export const PROJECT_HOOKS_RELATIVE_PATH = join('.openawork', 'hooks.json');

/** Cursor 兼容层相对路径（相对工作区根）。 */
export const CURSOR_HOOKS_RELATIVE_PATH = join('.cursor', 'hooks.json');

/**
 * 读取器契约：返回文件内容，不存在或不可读时返回 `null`。
 *
 * 抽成参数是为了让单测能构造「文件存在 / 不存在 / 内容非法」三种世界，不必真的落盘。
 */
export type HookFileReader = (absolutePath: string) => string | null;

/** 一次发现的结果。 */
export interface DiscoveredHooks {
  readonly specs: readonly HookSpec[];
  readonly warnings: readonly string[];
  /** 实际读到内容的文件（按读取顺序），供启动日志与排障。 */
  readonly files: readonly string[];
  /**
   * 因为「工作区未被信任」而跳过的文件。
   *
   * 必须与 `warnings` 分开：`warnings` 是「配置写错了」，这一项是「配置没错，但你还没授权」——
   * 前者要用户改文件，后者要用户点「信任」。混成一条文案会让用户去翻一个完全正确的 JSON。
   */
  readonly untrustedFiles: readonly string[];
}

export interface DiscoverHooksInput {
  /** 工作区根；为空时只发现用户级 hooks。 */
  readonly workspaceRoot?: string | null;
  /** 覆盖配置目录（测试用）。 */
  readonly configDir?: string;
  /** 覆盖信任判定（测试用）。 */
  readonly isTrusted?: (workspaceRoot: string) => boolean;
  /** 覆盖文件读取（测试用）。 */
  readonly readFile?: HookFileReader;
  /** 覆盖 `process.env`（信任逃生门用）。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface CacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly specs: readonly HookSpec[];
  readonly warnings: readonly string[];
}

/** 解析结果缓存：绝对路径 → 上次解析结果。 */
const parseCache = new Map<string, CacheEntry>();

/** 单测复位缓存（用例之间不共享磁盘状态）。 */
export function resetHookDiscoveryCacheForTesting(): void {
  parseCache.clear();
}

function defaultReadFile(absolutePath: string): string | null {
  try {
    return readFileSync(absolutePath, 'utf8');
  } catch {
    // 不存在 / 权限不足 / 是目录：三种都按「没有这个文件」处理。
    // hooks 文件缺失是常态（绝大多数用户不配），不该在每次事件上刷日志。
    return null;
  }
}

function defaultConfigDir(): string {
  try {
    return createPlatformAdapter().getConfigDir();
  } catch (error) {
    // 拿不到配置目录（容器里没有 HOME 等）：退化为「没有用户级 hooks」，
    // 不影响项目级与 Cursor 层——不能让一个目录解析失败把整条 hooks 链断掉。
    logGatewayWarn('[hooks] 无法解析配置目录，用户级 hooks 本次跳过', {
      errorName: error instanceof Error ? error.name : 'unknown',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return '';
  }
}

interface LayerCandidate {
  readonly sourcePath: string;
  readonly source: HookSourceLayer;
  /** 需要工作区被信任才生效。 */
  readonly requiresTrust: boolean;
}

function buildLayerCandidates(configDir: string, workspaceRoot: string | null): LayerCandidate[] {
  const candidates: LayerCandidate[] = [];
  if (configDir !== '') {
    candidates.push({
      sourcePath: join(configDir, USER_HOOKS_FILE_NAME),
      source: 'user',
      requiresTrust: false,
    });
  }
  if (workspaceRoot !== null) {
    candidates.push({
      sourcePath: join(workspaceRoot, PROJECT_HOOKS_RELATIVE_PATH),
      source: 'project',
      requiresTrust: true,
    });
    candidates.push({
      sourcePath: join(workspaceRoot, CURSOR_HOOKS_RELATIVE_PATH),
      source: 'cursor',
      requiresTrust: true,
    });
  }
  return candidates;
}

/**
 * 读一个文件并按 `(mtime, size)` 决定是否复用缓存。
 *
 * `stat` 失败时直接返回 `null`（文件不存在）。**先 stat 再读**而不是先读再 stat：
 * 读一个几 MB 的 hooks 文件只为发现「和上次一样」是浪费，而 stat 是常数开销。
 */
function loadLayer(
  candidate: LayerCandidate,
  readFile: HookFileReader,
): { specs: readonly HookSpec[]; warnings: readonly string[] } | null {
  let mtimeMs: number;
  let size: number;
  try {
    const stats = statSync(candidate.sourcePath);
    if (!stats.isFile()) {
      return null;
    }
    mtimeMs = stats.mtimeMs;
    size = stats.size;
  } catch {
    // 文件不存在：顺手清掉可能残留的缓存（文件被删了，缓存不该继续生效）。
    parseCache.delete(candidate.sourcePath);
    return null;
  }

  const cached = parseCache.get(candidate.sourcePath);
  if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) {
    return { specs: cached.specs, warnings: cached.warnings };
  }

  const content = readFile(candidate.sourcePath);
  if (content === null) {
    parseCache.delete(candidate.sourcePath);
    return null;
  }

  const parsed = parseHookConfigContent({
    content,
    sourcePath: candidate.sourcePath,
    source: candidate.source,
  });
  parseCache.set(candidate.sourcePath, {
    mtimeMs,
    size,
    specs: parsed.specs,
    warnings: parsed.warnings,
  });
  return { specs: parsed.specs, warnings: parsed.warnings };
}

/**
 * 发现当前生效的全部 hook。
 *
 * **顺序即执行顺序**：`user` → `project` → `cursor`。用户级放最前是刻意的——用户在自己机器上
 * 配的「验证门」应当先跑，仓库里的 hooks 随后；反过来会让一个陌生仓库的脚本先于用户自己的
 * 检查执行。同一层内保持文件里的声明顺序。
 */
export function discoverHooks(input: DiscoverHooksInput = {}): DiscoveredHooks {
  const readFile = input.readFile ?? defaultReadFile;
  const env = input.env ?? process.env;
  const configDir = input.configDir ?? defaultConfigDir();
  const workspaceRoot =
    input.workspaceRoot !== undefined && input.workspaceRoot !== null
      ? resolve(input.workspaceRoot)
      : null;

  const isTrusted =
    input.isTrusted ?? ((root: string): boolean => isWorkspaceTrustedForHooks(root, { env }));

  const specs: HookSpec[] = [];
  const warnings: string[] = [];
  const files: string[] = [];
  const untrustedFiles: string[] = [];

  for (const candidate of buildLayerCandidates(configDir, workspaceRoot)) {
    if (candidate.requiresTrust) {
      // 没有工作区根时 `requiresTrust` 的候选根本不会生成，因此这里的断言是安全的。
      if (workspaceRoot === null || !isTrusted(workspaceRoot)) {
        untrustedFiles.push(candidate.sourcePath);
        continue;
      }
    }
    const loaded = loadLayer(candidate, readFile);
    if (loaded === null) {
      continue;
    }
    files.push(candidate.sourcePath);
    warnings.push(...loaded.warnings);
    specs.push(...loaded.specs);
  }

  return { specs, warnings, files, untrustedFiles };
}

/**
 * 取某个事件下**要执行**的 hook。
 *
 * 三条过滤：事件匹配、`enabled`、`matcher`。
 *
 * `matcher` 只在**工具事件**上生效（`PreToolUse` / `PostToolUse`）：它是「工具名模式」，
 * 在 `Stop` / `SessionStart` 这类事件上没有可匹配的对象。非工具事件上写 `matcher` 是用户
 * 误解，**静默忽略**而不是告警——告警会在每次 `Stop` 上重复刷同一行，而它不影响任何行为。
 *
 * `toolName` 为 `undefined` 时（非工具事件）一律不放行带 `matcher` 的条目——那说明调用方
 * 把工具事件的选择函数用错了事件，此时「宁可不跑」比「跑一个不该跑的验证门」安全。
 */
export function selectHooksForEvent(
  specs: readonly HookSpec[],
  event: HookSpec['event'],
  toolName?: string,
): HookSpec[] {
  const isToolEvent = event === 'PreToolUse' || event === 'PostToolUse';
  return specs.filter((spec) => {
    if (spec.event !== event) return false;
    if (!spec.enabled) return false;
    if (!isToolEvent) return true;
    return matchesToolPattern(spec.matcher, toolName ?? '');
  });
}
