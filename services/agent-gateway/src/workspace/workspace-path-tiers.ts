/**
 * 会话工作区**之外**的路径分级放行（沙盒式）。
 *
 * 引入理由：原先唯一可写区域就是会话工作区，于是「把脚本落到 /tmp 再执行」这类
 * 最常见的副产品会被硬拒绝（`目标路径超出当前工作区范围：/tmp/x.mjs`）。而 `/tmp`
 * 是典型的低风险位置——放行它既不需要用户切工作区，也不增加凭据泄漏面。
 *
 * 分档（**顺序即优先级，不可调换**）：
 *
 * | 档位 | 内容 | 默认 |
 * | --- | --- | --- |
 * | `sensitive` | `~/.ssh` `~/.aws` `~/.gnupg` `~/.kube` … 与系统目录 | **恒拒绝** |
 * | `scratch` | `os.tmpdir()` 及其子路径 | 读写放行（`OPENAWORK_SCRATCH_ACCESS`） |
 * | `user-output` | `~/Downloads` `~/Desktop` `~/Documents` | 读写放行（`OPENAWORK_USER_OUTPUT_ACCESS`） |
 * | `configurable` | `OPENAWORK_WRITABLE_PATH_PREFIXES` 显式配置的前缀 | 配了才放行 |
 * | `other` | 其余 | 拒绝（现状） |
 *
 * 三条硬约束：
 *
 * 1. **`sensitive` 必须先判**。放行面一扩大，任何「先判放行再判敏感」的顺序都会
 *    留下绕过点（`/tmp/../root` 之类的相对段已被 `resolve` 归一，但符号链接没有）。
 * 2. **判定一律走 realpath**。`/tmp/link -> ~/.ssh/id_rsa` 在纯字符串比较下完全
 *    合法，写它就是写私钥。真实路径解不出（EACCES / 循环链接）时保守拒绝。
 * 3. **放行是路径边界，不是免审批**。写 `/tmp/x` 仍然要过权限阶梯与
 *    `defaultIgnoreManager.shouldProtect`（`.env` / `*.pem` / `.git` 照旧拦截）。
 *
 * 本模块零状态、只读 `process.env`（**调用时读**，不是模块加载时快照，与
 * `isCodeRunDisabled` 同口径），因此可以在权限判定路径上高频调用。
 */

import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { WORKSPACE_ACCESS_RESTRICTED } from '../infra/db.js';
import { resolveGatewayDataDir } from '../infra/storage-paths.js';
import { isPathWithinRoot } from './workspace-paths.js';

/** 单次 realpath 回溯的最大深度：够覆盖「/tmp/a/b/c/d」这种刚创建的新目录。 */
const MAX_REALPATH_WALK_DEPTH = 8;

/** 放行档位的访问级别。`read` 只放读语义，`write` 读写都放。 */
export type PathAccessLevel = 'off' | 'read' | 'write';

/** 工作区之外的路径档位。`other` 表示「不属于任何可放行档」。 */
export type OutsidePathTier = 'sensitive' | 'scratch' | 'user-output' | 'configurable' | 'other';

/**
 * 放行判定的结果。
 *
 * 拒绝分支允许带**任何**档位：某一档被开关关掉时（`OPENAWORK_SCRATCH_ACCESS=off`），
 * 拒绝原因必须说清「是哪个档被关了」，而不是笼统归成 `other` —— 否则文案只能给
 * 「该路径不在任何可写位置内」，用户看不出是自己关的开关。
 */
export type OutsidePathAccessDecision =
  | { allowed: true; tier: Exclude<OutsidePathTier, 'sensitive' | 'other'>; resolvedPath: string }
  | { allowed: false; tier: OutsidePathTier; resolvedPath: string | null; reason: string };

function readAccessLevel(rawValue: string | undefined, fallback: PathAccessLevel): PathAccessLevel {
  const normalized = rawValue?.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'read' || normalized === 'write') {
    return normalized;
  }
  return fallback;
}

/**
 * 档位开关。默认 `write`：本功能的存在意义就是「不要为了落一个临时文件而报错」，
 * 默认只读会让 `/tmp/x` 依旧写不进去。生产环境要收紧时显式设成 `read` / `off`。
 */
export function resolveScratchAccessLevel(): PathAccessLevel {
  return readAccessLevel(process.env['OPENAWORK_SCRATCH_ACCESS'], 'write');
}

export function resolveUserOutputAccessLevel(): PathAccessLevel {
  return readAccessLevel(process.env['OPENAWORK_USER_OUTPUT_ACCESS'], 'write');
}

/**
 * 用户显式配置的额外可写前缀。
 *
 * 分隔符同时接受 `,` 与 `;`（Windows 上习惯用 `;`），空项丢弃；相对路径一律忽略
 * ——配置项的语义是绝对路径前缀，把相对写法按 cwd 解析会让同一个配置在不同启动
 * 目录下指向不同位置。
 */
export function resolveConfiguredWritablePrefixes(): string[] {
  const rawValue = process.env['OPENAWORK_WRITABLE_PATH_PREFIXES'];
  if (!rawValue) return [];
  return rawValue
    .split(/[,;]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => resolve(entry));
}

function safeHomedir(): string | null {
  try {
    const home = homedir();
    return home && home.length > 0 ? resolve(home) : null;
  } catch {
    // 容器里偶尔拿不到 passwd 条目：此时「用户目录」这一档整体缺席，
    // 让它返回 null 而不是抛错——路径校验不应该因为环境缺信息就整段失败。
    return null;
  }
}

/**
 * 恒拒绝的路径根。**必须覆盖凭据与系统目录**：这一档是「放行面扩大」的代价控制，
 * 漏一个就等于把该目录的写权限交给了模型。
 *
 * 平台差异：POSIX 上系统目录是固定清单；Windows 上目录名随盘符与语言变化，
 * 因此优先取环境变量（`SystemRoot` / `ProgramFiles` …），拿不到才退回固定名。
 */
let sensitiveRootsCache: string[] | null = null;

function resolveSensitiveRoots(): string[] {
  if (sensitiveRootsCache) return sensitiveRootsCache;

  const roots: string[] = [];
  const home = safeHomedir();
  if (home) {
    // 凭据与云厂商配置：这些都是「一写就可能泄露」的位置，读写一并拒绝。
    const homeSecrets = [
      '.ssh',
      '.aws',
      '.gnupg',
      '.kube',
      '.docker',
      '.azure',
      '.netrc',
      '.npmrc',
      '.pypirc',
      '.git-credentials',
      join('.config', 'gcloud'),
      join('.config', 'gh'),
      join('.config', 'openawork'),
      join('AppData', 'Roaming', 'OpenAWork'),
    ];
    for (const entry of homeSecrets) {
      roots.push(join(home, entry));
    }
  }

  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
      const value = process.env[key];
      if (value && value.trim().length > 0) {
        roots.push(resolve(value));
      }
    }
    // Windows 目录缺环境变量时（极简容器）至少要拦住这两个固定位置。
    roots.push('C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)');
  } else {
    roots.push(
      '/etc',
      '/usr',
      '/bin',
      '/sbin',
      '/lib',
      '/lib64',
      '/boot',
      '/sys',
      '/proc',
      '/dev',
      '/root',
      '/var/lib',
      '/System',
      '/Library',
    );
  }

  sensitiveRootsCache = roots;
  return roots;
}

/**
 * 真实路径（clamped realpath）。
 *
 * `realpathSync` 对不存在的路径直接抛 `ENOENT`，而写新文件恰恰是主场景
 * （`/tmp/analyze.mjs` 还没创建）。这里回溯到**最深的已存在祖先**取真实路径，
 * 再把剩下的尾部拼回去——新建文件因此也能得到「它将会落在哪里」的真实地址。
 *
 * 解不出（EACCES / 循环链接 / 超过回溯深度）返回 `null`，由调用方按拒绝处理：
 * 安全判定拿不到确定答案时必须往严格方向倒。
 */
export function resolveRealPathClamped(target: string): string | null {
  let current = resolve(target);
  const tail: string[] = [];

  for (let depth = 0; depth < MAX_REALPATH_WALK_DEPTH; depth += 1) {
    try {
      const real = realpathSync.native(current);
      return tail.length === 0 ? real : join(real, ...tail.slice().reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return null;
      }
      const parent = dirname(current);
      if (parent === current) {
        return null;
      }
      tail.push(basename(current));
      current = parent;
    }
  }

  return null;
}

/** 用户输出目录（`~/Downloads` `~/Desktop` `~/Documents`）。 */
export function resolveUserOutputRoots(): string[] {
  const home = safeHomedir();
  if (!home) return [];
  return ['Downloads', 'Desktop', 'Documents'].map((entry) => join(home, entry));
}

/**
 * scratch 档的根（去重）。
 *
 * **必须同时包含 `os.tmpdir()` 与系统公共临时目录**，不能只认前者：
 * macOS 上 `os.tmpdir()` 返回的是**每用户私有**的 `$TMPDIR`
 * （`/var/folders/xx/…/T`），而 `/tmp` 是完全另一条路径（`/private/tmp` 的符号链接）。
 * 只认 `tmpdir()` 时，「往 `/tmp` 写脚本」在 macOS 上依旧报越界 —— 而这恰恰是
 * 模型与用户最习惯写的位置，等于这个功能在 macOS 上整体失效。
 *
 * Windows 不加额外根：`os.tmpdir()` 已是 `%TEMP%`，而 `C:\Windows\Temp` 属于
 * 系统目录，不该被这一档放行。
 */
export function resolveScratchRoots(): string[] {
  const roots = [resolve(tmpdir())];
  if (process.platform !== 'win32') {
    roots.push('/tmp');
  }
  // `tmpdir()` 在 Linux 上就是 `/tmp`，去重避免文案里出现两遍。
  return Array.from(new Set(roots));
}

/**
 * 根的 realpath（进程级缓存）。
 *
 * **为什么必须有**：`os.tmpdir()` 在 macOS 上返回 `/var/folders/...`，而它是符号链接
 * （真实位置 `/private/var/folders/...`）。判定入参却是 realpath 后的路径 —— 直接用
 * 字符串比较会让 `scratch` 档在 macOS 上整档失效（每个 `/tmp` 写入仍报越界）。
 * 其它根同理（`/etc -> /private/etc`、用户自定义前缀也可能是链接）。
 *
 * 缓存安全：`tmpdir()` 与 home 在进程生命期内不变；`OPENAWORK_WRITABLE_PATH_PREFIXES`
 * 改了需要重启网关，与其它 env 同口径。测试用 `resetPathTierCachesForTesting` 清缓存。
 */
const realRootCache = new Map<string, string>();

function toRealRoot(root: string): string {
  const cached = realRootCache.get(root);
  if (cached !== undefined) return cached;
  let real: string;
  try {
    real = realpathSync.native(root);
  } catch {
    // 根不存在（例如用户配了一个还没建的目录）：退回按字符串比较，保持原行为。
    real = resolve(root);
  }
  realRootCache.set(root, real);
  return real;
}

/** 字符串比较时同时接受「配置形态」与「真实形态」，两种写法都算命中。 */
function isWithinRootOrItsReal(path: string, root: string): boolean {
  return isPathWithinRoot(path, root) || isPathWithinRoot(path, toRealRoot(root));
}

/**
 * 判定一个**工作区之外**的路径属于哪一档（纯字符串，不含 realpath）。
 *
 * `resolvedPath` 应当是 `resolveRealPathClamped` 的结果；调用方若只想做快速预判，
 * 也可以传原路径——但**放行判定必须用真实路径**，否则符号链接可以穿过 sensitive。
 */
export function classifyOutsidePath(resolvedPath: string): OutsidePathTier {
  if (resolveSensitiveRoots().some((root) => isWithinRootOrItsReal(resolvedPath, root))) {
    return 'sensitive';
  }
  if (resolveScratchRoots().some((root) => isWithinRootOrItsReal(resolvedPath, root))) {
    return 'scratch';
  }
  if (resolveUserOutputRoots().some((root) => isWithinRootOrItsReal(resolvedPath, root))) {
    return 'user-output';
  }
  if (
    resolveConfiguredWritablePrefixes().some((prefix) =>
      isWithinRootOrItsReal(resolvedPath, prefix),
    )
  ) {
    return 'configurable';
  }
  return 'other';
}

function isAccessGranted(level: PathAccessLevel, access: 'read' | 'write'): boolean {
  if (level === 'off') return false;
  if (level === 'read') return access === 'read';
  return true;
}

/**
 * 判定一个工作区之外的路径是否可以放行。
 *
 * **调用前提**：`safePath` 已经过 `validateWorkspacePath`（主机级）校验，且已确认
 * 不在会话工作区内。本函数只回答「工作区之外这一层要不要放宽」。
 */
export function evaluateOutsidePathAccess(input: {
  safePath: string;
  access: 'read' | 'write';
}): OutsidePathAccessDecision {
  const realPath = resolveRealPathClamped(input.safePath);
  if (!realPath) {
    return {
      allowed: false,
      tier: 'other',
      resolvedPath: null,
      reason: '无法解析该路径的真实位置（可能是权限不足或符号链接循环）',
    };
  }

  const tier = classifyOutsidePath(realPath);

  // sensitive 先判：无论哪一档开关是 write，命中凭据 / 系统目录一律拒绝。
  if (tier === 'sensitive') {
    return {
      allowed: false,
      tier,
      resolvedPath: realPath,
      reason: '该路径属于凭据或系统目录，始终不允许访问',
    };
  }

  switch (tier) {
    case 'scratch':
      return isAccessGranted(resolveScratchAccessLevel(), input.access)
        ? { allowed: true, tier, resolvedPath: realPath }
        : {
            allowed: false,
            tier,
            resolvedPath: realPath,
            reason:
              resolveScratchAccessLevel() === 'off'
                ? '系统临时目录的访问已被关闭（OPENAWORK_SCRATCH_ACCESS=off）'
                : '系统临时目录当前只允许读取（OPENAWORK_SCRATCH_ACCESS=read）',
          };
    case 'user-output':
      return isAccessGranted(resolveUserOutputAccessLevel(), input.access)
        ? { allowed: true, tier, resolvedPath: realPath }
        : {
            allowed: false,
            tier,
            resolvedPath: realPath,
            reason:
              resolveUserOutputAccessLevel() === 'off'
                ? '用户输出目录的访问已被关闭（OPENAWORK_USER_OUTPUT_ACCESS=off）'
                : '用户输出目录当前只允许读取（OPENAWORK_USER_OUTPUT_ACCESS=read）',
          };
    case 'configurable':
      // 显式配置的前缀读写都放行：「可写」在语义上蕴含「可读」，
      // 把它拆成两个变量只会让用户在两个地方维护同一份清单。
      return { allowed: true, tier, resolvedPath: realPath };
    default:
      return {
        allowed: false,
        tier: 'other',
        resolvedPath: realPath,
        reason: '该路径不在任何可写位置内',
      };
  }
}

/**
 * 被拒文案里的「可写位置」清单（给模型与用户看）。
 *
 * 必须与实际放行逻辑同源：这里列出的每个位置都真的能写，没列出的就别提——
 * 文案里写一个实际会被拒的路径，模型会陷入「照着建议重试仍然失败」的循环。
 *
 * `includeTiered` 由调用方按会话类型给：渠道（IM）会话不享受分级放宽
 * （见 `validateSessionWorkspacePath` 的说明），文案也必须同步排除，
 * 否则渠道里的模型会被指向一个必然失败的目录。
 */
export function describeWritableLocations(options?: { includeTiered?: boolean }): string[] {
  const locations: string[] = ['会话工作区内（推荐，可用 `temp/` 这类已 gitignore 的目录）'];
  // restricted 模式下闸1（`WORKSPACE_ROOT_PATHS` 白名单）先于本档生效：
  // `WORKSPACE_ROOTS` 之外的路径无论分级如何都会被 `forbidden-path` 拒掉，
  // 因此这里不得列出它们 —— 文案给出一个必然失败的建议，比不给建议更糟。
  if (WORKSPACE_ACCESS_RESTRICTED || options?.includeTiered === false) {
    return locations;
  }
  if (resolveScratchAccessLevel() !== 'off') {
    // 必须用与放行判定**同一份**根（`resolveScratchRoots`）：macOS 上它们不止一个，
    // 只列 `tmpdir()` 会漏掉 `/tmp`，用户照着文案改还是会失败。
    locations.push(`系统临时目录：${resolveScratchRoots().join('、')}`);
  }
  if (resolveUserOutputAccessLevel() !== 'off') {
    const outputs = resolveUserOutputRoots();
    if (outputs.length > 0) {
      locations.push(`用户输出目录：${outputs.join('、')}`);
    }
  }
  for (const prefix of resolveConfiguredWritablePrefixes()) {
    locations.push(`已配置的可写前缀：${prefix}`);
  }
  return locations;
}

/**
 * 路径落在网关数据目录里时的专用说明（拒绝文案用）。
 *
 * 这一档本来就会被 `other` 拒掉，但「可写入位置」清单回答不了模型的真实疑问：
 * 它手里的路径是工具结果里看到的 `file-backups/...`，看着像普通文件，于是会
 * 反复尝试 `read`（诊断里就是这样连着产生两条「工具守卫拒绝」）。这里直接说清
 * 它是什么、以及正确的回滚入口，避免模型照着清单换目录重试。
 *
 * 返回 `null` 表示该路径不在数据目录内，调用方不要追加任何说明。
 */
export function describeGatewayInternalPathNote(targetPath: string): string | null {
  const dataDir = resolveGatewayDataDir();
  const resolved = resolveRealPathClamped(targetPath) ?? resolve(targetPath);
  if (!isPathWithinRoot(resolved, dataDir)) {
    return null;
  }
  return (
    '该路径位于 OpenAWork 的内部数据目录（会话库 / 文件备份 / 产物），不是工作区，' +
    '模型不能直接读写。要回滚文件请用 workspace_review_revert 或 git；' +
    '要查看某次改动的备份，请让用户在会话面板里使用恢复入口。'
  );
}

/** 仅供测试：清掉进程级缓存，让下一次调用重新读环境变量 / 重算 realpath。 */
export function resetPathTierCachesForTesting(): void {
  sensitiveRootsCache = null;
  realRootCache.clear();
}
