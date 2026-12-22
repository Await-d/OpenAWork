/**
 * 数据目录的跨进程互斥锁。
 *
 * **要解决的问题**：网关把全部状态写进同一个 SQLite 文件，但此前没有任何跨进程互斥。
 * 两个实例指向同一个数据目录时（桌面端 sidecar 与远端网关同时开着、用户手工起了第二个
 * 实例、systemd 与手工启动并存），它们会各自跑迁移、各自写 WAL、互相把对方的
 * `-wal` 当成需要恢复的现场——SQLite 的文件锁能挡住「同时写」，挡不住「两个进程都以为
 * 自己是唯一的主人」。`tools/repo-clone-tools.ts` 的注释里长期挂着这条已知缺口。
 *
 * **为什么是锁文件而不是 `flock`**：Node 没有暴露 `flock`，而引第三方依赖（
 * `proper-lockfile`）会引入新的供应链面。`fs.open(path, 'wx')` 的「原子创建」在所有
 * 本地与网络文件系统上都有定义，足够表达「目录已被占用」。
 *
 * **三条硬约束**（都来自「网络盘会卡住」这个前提）：
 * 1. **有界等待**：总预算默认 5s、重试间隔 200ms，绝不无限等。一个卡住的 NFS 挂载
 *    不能把启动挂死——起不来至少是可见的，挂死只会表现为「网关没反应」。
 * 2. **只删自己的锁**：`release()` 前必须核对文件内容里的 pid + host，不一致就放弃。
 *    否则一个刚被接管（判定为陈旧）的旧持有者退出时，会把新持有者的锁删掉。
 * 3. **陈旧判定分两种**：同机看 pid 是否还活着（`kill(pid, 0)`），跨机只能看文件年龄
 *    （对端进程无法探活，而 NFS 上 pid 完全不可比）。
 *
 * **已知边界**：预算约束的是「重试循环」，不是单次系统调用——`openSync` 本身在卡死的
 * 网络挂载上仍可能阻塞很久（参考实现用「机器本地 acquire slot」绕开这一点，代价是
 * 一整套 slot 目录协议）。这里选择不做：网关的锁只在启动路径上取一次，而启动路径
 * 本来就要打开数据目录里的 SQLite 文件，卡在同一个挂载上是同一件事。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { hostname as readOsHostname } from 'node:os';
import { join } from 'node:path';

/** 锁文件名。放在数据目录里，与库文件同级，运维一眼能对上。 */
const LOCK_FILE_NAME = 'gateway.lock';

/** 默认总等待预算。够覆盖「上一个实例正在退出」，又不至于让启动看起来像挂死。 */
const DEFAULT_WAIT_MS = 5_000;

/** 默认重试间隔。200ms × 25 次 = 5s，与预算配套。 */
const DEFAULT_RETRY_INTERVAL_MS = 200;

/**
 * 跨主机陈旧锁的判定阈值。
 *
 * 只能按文件年龄判：对端主机上的 pid 与本机无关，`kill(pid, 0)` 探活毫无意义。10 分钟
 * 足以覆盖「网关重启 + 磁盘慢」的正常退出窗口，又短到不会让一台掉电的主机永久占住锁。
 */
const DEFAULT_STALE_LOCK_MS = 10 * 60 * 1_000;

/** 锁文件里记录的持有者信息。 */
export interface DataDirLockRecord {
  readonly pid: number;
  readonly host: string;
  /** ISO 时间戳，仅供人看（陈旧判定用文件 mtime，不用它）。 */
  readonly startedAt: string;
  /**
   * 写入该锁的模块实例标识。
   *
   * 存在的理由：`bun --watch` 热重载在同一进程内重跑入口，pid 不变、模块级状态全部重置，
   * 旧锁的 `pid` 与 `host` 看起来和当前进程完全一样。没有它就无法区分「旧模块实例残留
   * 的锁」与「同进程另一个真正的持有者」。旧版本写出的锁文件没有该字段，读取时按缺省
   * 处理。
   */
  readonly instanceId?: string;
}

/** 已持有的锁句柄。`release()` 幂等，且只会删掉自己的锁。 */
export interface DataDirLock {
  readonly path: string;
  release(): Promise<void>;
}

export interface AcquireDataDirLockOptions {
  /** 总等待预算（毫秒）。默认 5000。 */
  readonly waitMs?: number;
  /** 重试间隔（毫秒）。默认 200。 */
  readonly retryIntervalMs?: number;
  /** 跨主机陈旧阈值（毫秒）。默认 10 分钟。 */
  readonly staleMs?: number;
  /** 本机标识，默认 `os.hostname()`。单测注入以取得确定性。 */
  readonly host?: string;
  /** 本进程 pid，默认 `process.pid`。单测注入以取得确定性。 */
  readonly pid?: number;
  /** 本模块实例标识，默认本模块加载时生成的随机值。单测注入以模拟热重载前后两代实例。 */
  readonly instanceId?: string;
  /** pid 探活，默认 `kill(pid, 0)`。单测注入以构造「已死 / 还活着」两种现场。 */
  readonly isProcessAlive?: (pid: number) => boolean;
  /** 时钟，默认 `Date.now`。 */
  readonly now?: () => number;
  /** 每次发现锁被占用时回调一次（用于打「正在等待」的日志）。 */
  readonly onWait?: (info: {
    readonly path: string;
    readonly holder: DataDirLockRecord | null;
    readonly waitedMs: number;
  }) => void;
}

/** 拿不到锁时抛出。消息里必须带持有者，否则用户只能看到一个「启动失败」。 */
export class DataDirLockError extends Error {
  override name = 'DataDirLockError';
  readonly lockPath: string;
  readonly holder: DataDirLockRecord | null;

  constructor(message: string, lockPath: string, holder: DataDirLockRecord | null) {
    super(message);
    this.lockPath = lockPath;
    this.holder = holder;
  }
}

/**
 * 本进程已持有的锁路径。
 *
 * 存在的理由只有一个：同进程内重复取锁时 `wx` 会失败、读到的持有者**就是自己**，
 * 按通用路径会一直重试到超时并报「被 pid=<自己> 占用」——那条消息会把人引向「是不是
 * 有另一个进程」，而真相是调用方写错了。这里直接给出准确原因。
 */
const heldLockPaths = new Set<string>();

/**
 * 本模块实例的标识。
 *
 * 每次模块求值生成一次：同一次运行（含并发/重复调用）共享同一个值；`bun --watch`
 * 清模块缓存重跑入口后会得到新值，于是能从锁文件里认出「这是上一代模块实例留下的锁」。
 */
const MODULE_INSTANCE_ID = randomUUID();

/** 单测复位进程内的持有登记（每个用例从干净状态开始）。 */
export function __resetFileLockForTesting(): void {
  heldLockPaths.clear();
}

function readHostnameOrFallback(): string {
  try {
    const value = readOsHostname();
    return value.length > 0 ? value : 'unknown-host';
  } catch {
    return 'unknown-host';
  }
}

/** 默认探活：ESRCH = 进程不存在；EPERM = 存在但属于别的用户，仍算活着。 */
function probeProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : undefined;
}

interface LockFileSnapshot {
  readonly exists: boolean;
  readonly record: DataDirLockRecord | null;
  /** 文件年龄（毫秒）。文件不存在时为 0。 */
  readonly ageMs: number;
}

function parseLockRecord(raw: string): DataDirLockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const candidate = parsed as Record<string, unknown>;
  const pid = candidate['pid'];
  const host = candidate['host'];
  const startedAt = candidate['startedAt'];
  const instanceId = candidate['instanceId'];
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (typeof host !== 'string' || host.length === 0) {
    return null;
  }
  return {
    pid,
    host,
    startedAt: typeof startedAt === 'string' ? startedAt : '',
    ...(typeof instanceId === 'string' && instanceId.length > 0 ? { instanceId } : {}),
  };
}

function readLockFile(lockPath: string, nowMs: number): LockFileSnapshot {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = readFileSync(lockPath, 'utf8');
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    // 文件不存在（最常见：对端刚好释放）或不可读。两种都按「不存在」处理：下一轮
    // `wx` 会给出真正的答案（不存在则创建成功，不可读则抛 EACCES）。
    return { exists: false, record: null, ageMs: 0 };
  }
  return { exists: true, record: parseLockRecord(raw), ageMs: Math.max(0, nowMs - mtimeMs) };
}

/**
 * 尝试原子创建锁文件并写入自己的记录。
 *
 * 返回 `true` 表示拿到了锁；`false` 表示已被占用（EEXIST）。其余错误（权限、只读挂载）
 * 直接抛出——它们不会因为重试而好转，静默重试只会把真正的错误埋进超时里。
 */
function tryCreateLockFile(lockPath: string, record: DataDirLockRecord): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx');
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      return false;
    }
    throw error;
  }
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`);
  } catch (error) {
    // 写失败就撤掉半成品：留一个空文件会让下一个进程误以为「有持有者」。
    closeSync(fd);
    try {
      unlinkSync(lockPath);
    } catch {
      // 撤不掉也只能继续抛原始错误——真正的故障是写入失败，不是清理失败。
    }
    throw error;
  }
  closeSync(fd);
  return true;
}

function isLockStale(
  snapshot: LockFileSnapshot,
  ownHost: string,
  staleMs: number,
  isProcessAlive: (pid: number) => boolean,
  ownPid: number,
  ownInstanceId: string,
): boolean {
  const record = snapshot.record;
  if (record === null) {
    // 内容不可解析（空文件 / 半截写入 / 手工占位）：只能按文件年龄判，否则一次崩溃留下
    // 的空锁会永久挡住启动。
    return snapshot.ageMs > staleMs;
  }
  if (record.host === ownHost) {
    // 同机同 pid 但不是本模块实例写的：`bun --watch` 热重载会在同一进程内重跑入口，
    // pid 探活永远为真，但上一代模块实例已随重载被替换，其锁应视为陈旧并可接管。
    // 旧版本写出的锁没有 instanceId，同样落在这一分支（同 pid 且本实例未登记持有）。
    if (record.pid === ownPid && record.instanceId !== ownInstanceId) {
      return true;
    }
    // 同机：pid 死了就是崩溃残留。pid 还活着则一律不清除——即使文件很旧，那也是
    // 一个真在运行的进程（比如刚被 SIGSTOP 或正在做长迁移）。
    return !isProcessAlive(record.pid);
  }
  // 跨机：无法探活，只能靠年龄。
  return snapshot.ageMs > staleMs;
}

function formatHolder(record: DataDirLockRecord | null): string {
  if (record === null) {
    return '未知持有者（锁文件内容不可解析）';
  }
  const started = record.startedAt.length > 0 ? `，启动于 ${record.startedAt}` : '';
  return `pid=${record.pid} @ ${record.host}${started}`;
}

async function sleep(ms: number): Promise<void> {
  // **不能 `unref()`**：这个定时器是当前唯一的等待依据，一旦被 unref 且事件循环里
  // 没有别的句柄，进程会在 `await` 处直接退出（或永远不醒来）。最多 200ms 的退出
  // 延迟远比「等待静默失效」便宜。
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 取得数据目录的独占锁。
 *
 * 成功时返回的 `release()` **必须**由调用方在关闭路径上调用——这里刻意不注册
 * `process.on('exit')`：退出钩子里做同步 unlink 既不可靠（异步清理不会执行），又会给
 * 整个进程加一条隐式全局副作用。锁文件里的 pid 已经足以让下一个实例识别「上一个进程
 * 已经死了」并接管。
 */
export async function acquireDataDirLock(
  dataDir: string,
  options: AcquireDataDirLockOptions = {},
): Promise<DataDirLock> {
  const lockPath = join(dataDir, LOCK_FILE_NAME);
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const retryIntervalMs = Math.max(1, options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS);
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const host = options.host ?? readHostnameOrFallback();
  const pid = options.pid ?? process.pid;
  const instanceId = options.instanceId ?? MODULE_INSTANCE_ID;
  const isProcessAlive = options.isProcessAlive ?? probeProcessAlive;
  const now = options.now ?? Date.now;

  const ownRecord: DataDirLockRecord = {
    pid,
    host,
    startedAt: new Date(now()).toISOString(),
    instanceId,
  };

  if (heldLockPaths.has(lockPath)) {
    throw new DataDirLockError(
      `本进程已持有数据目录锁（${formatHolder(ownRecord)}）：${lockPath}`,
      lockPath,
      ownRecord,
    );
  }

  // 锁文件要落在数据目录里，而数据目录可能还没建（首次启动 / 刚改过配置）。
  mkdirSync(dataDir, { recursive: true });

  const startedAt = now();
  const deadline = startedAt + waitMs;
  let lastHolder: DataDirLockRecord | null = null;

  for (;;) {
    if (tryCreateLockFile(lockPath, ownRecord)) {
      heldLockPaths.add(lockPath);
      return buildLockHandle(lockPath, ownRecord);
    }

    const snapshot = readLockFile(lockPath, now());
    lastHolder = snapshot.record;

    if (snapshot.exists && isLockStale(snapshot, host, staleMs, isProcessAlive, pid, instanceId)) {
      // 接管：先删掉陈旧锁，下一轮 `wx` 会重新竞争。删失败（对端刚好也删了、或权限
      // 不足）不算错误——下一轮读到的现场会重新判定，超时也会如实报出。
      try {
        unlinkSync(lockPath);
      } catch {
        // 见上：留给下一轮判定。
      }
    } else if (snapshot.exists) {
      options.onWait?.({
        path: lockPath,
        holder: snapshot.record,
        waitedMs: now() - startedAt,
      });
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new DataDirLockError(
        `无法在 ${waitMs}ms 内取得数据目录锁：${lockPath} 被 ${formatHolder(lastHolder)} 占用。` +
          '同一数据目录只能有一个网关实例；请先停掉另一个实例，或确认它是崩溃残留后手动删除该锁文件。',
        lockPath,
        lastHolder,
      );
    }
    await sleep(Math.min(retryIntervalMs, remaining));
  }
}

function buildLockHandle(lockPath: string, ownRecord: DataDirLockRecord): DataDirLock {
  let released = false;
  return {
    path: lockPath,
    async release(): Promise<void> {
      if (released) {
        return;
      }
      released = true;
      heldLockPaths.delete(lockPath);
      const snapshot = readLockFile(lockPath, Date.now());
      if (!snapshot.exists) {
        return;
      }
      const current = snapshot.record;
      // 只删自己的锁：内容与自己的 pid+host 不一致，说明锁已经被别人接管（我们的记录
      // 被判成陈旧后删掉并重建过），此时删掉会毁掉新持有者的锁。同 pid+host 还要核对
      // instanceId：热重载后新旧两代模块实例 pid 相同，旧实例的异步关闭不能删掉新实例
      // 刚接管的锁。旧格式记录没有 instanceId，回退到 pid+host 比较。
      if (
        current === null ||
        current.pid !== ownRecord.pid ||
        current.host !== ownRecord.host ||
        (current.instanceId !== undefined && current.instanceId !== ownRecord.instanceId)
      ) {
        return;
      }
      try {
        unlinkSync(lockPath);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
          throw error;
        }
      }
    },
  };
}
