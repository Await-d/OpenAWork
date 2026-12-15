/**
 * 同源多窗口 / 多标签页之间的「尽力而为」互斥锁。
 *
 * 存在理由只有一个：refresh token 是**单次轮换**的（服务端 `/auth/refresh` 删旧行
 * 再插新行），而每个窗口的 JS 上下文各有一份内存登录态、各有一个到点刷新定时器。
 * 同一个浏览器多开窗口时，它们会在几乎同一时刻拿**同一枚** refresh token 去刷新：
 * 服务端串行处理，后到一个必然查不到刚被删的行。
 *
 * 网关侧已经用「轮换宽限期缓存」把这种并发收敛成 200（见
 * `services/agent-gateway/src/infra/auth.ts` 的 `recentlyRotatedRefreshes`），
 * 所以这里的锁**不是正确性依赖、只是效率优化**：让第二个窗口在锁里先采纳对端刚
 * 换出来的令牌，从而**根本不发**那次注定命中的刷新请求，也让两个窗口在时间上串行、
 * 不会互相覆盖持久化存储。
 *
 * 三条设计口径：
 *
 * ① **必须能降级到「无锁执行」**。`navigator.locks` 需要安全上下文（HTTPS /
 *    localhost），而本仓明确支持内网 HTTP 访问；`localStorage` 在 RN / SSR 下也不
 *    存在。任何一种环境缺失都直接执行，绝不因为拿不到锁就失败或阻塞。
 * ② **等锁有硬上限**。窗口 A 的刷新最坏要吃 10s 墙上时钟超时；让窗口 B 陪等 10s，
 *    用户感知就是「打开第二个窗口后整页卡住十秒」。超时即放弃加锁、照常刷新——服务
 *    端宽限期已经保证那次并发的结局是 200。
 * ③ **锁是尽力而为的**。`localStorage` 没有原子 CAS，"读到空闲 → 写入"之间存在窗口，
 *    冲突会退化成两个窗口同时刷新（回到宽限期兜底）。不要在注释里把它当强互斥。
 */

/** 等锁上限默认值：跨窗口刷新本身只需要一次往返，2s 足够；等不到就直接上。 */
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;

/** localStorage 租约的有效期；持有期间用心跳续约，进程被杀也能自然过期。 */
const LEASE_TTL_MS = 5_000;

/** 租约轮询的基础间隔（叠加随机抖动，避免两个等待者永远同相撞车）。 */
const LEASE_RETRY_MS = 40;

/** 一条已持有的锁；`release` 必须幂等。 */
export interface CrossWindowLockHandle {
  release: () => void;
}

/** 锁后端的最小接口。抽象出来只为可注入测试替身。 */
export interface CrossWindowLockBackend {
  /**
   * 尝试取锁。返回 handle 表示持有；返回 `null` 表示超时 / 无法持有，
   * 调用方应在**无锁**状态下执行。
   */
  acquire: (name: string, timeoutMs: number) => Promise<CrossWindowLockHandle | null>;
}

/**
 * `navigator.locks` 的结构化窄接口。
 *
 * 不直接用 TS 的 `LockManager` 类型：`navigator.locks` 在 lib.dom 的旧版本里没有
 * 声明，用窄接口可以让这个包在 DOM lib 版本漂移时照常编译。
 */
interface LockManagerLike {
  request: <T>(name: string, callback: () => Promise<T>) => Promise<T>;
}

/** `localStorage` 的结构化窄接口（同样的理由：RN / SSR 下不存在）。 */
interface KeyValueStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

interface LockLease {
  owner: string;
  expiresAt: number;
}

function randomOwnerId(): string {
  // `crypto.randomUUID` 在非安全上下文下不可用（内网 HTTP 正是目标场景之一），
  // 而这里只需要「同源窗口之间不撞」，随机串足够。
  const random = Math.random().toString(36).slice(2);
  return `${Date.now().toString(36)}-${random}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Web Locks 后端：浏览器原生、origin 级、跨标签页有效。
 *
 * 超时后必须显式 `release()`：`navigator.locks.request` 的回调一旦被调度就会一直
 * 等到回调返回，我们放弃等待却不释放的话，这把锁会被一个「已经不想用」的窗口
 * 长期占住，后面所有窗口都要等它超时。
 */
export function createWebLocksBackend(locks: LockManagerLike): CrossWindowLockBackend {
  return {
    acquire: (name, timeoutMs) =>
      new Promise<CrossWindowLockHandle | null>((resolve) => {
        let released = false;
        // 用对象字段而不是裸变量持有 resolve：闭包里的赋值不会参与 TS 的控制流收窄，
        // 裸变量会被推断成恒为初始值。
        const holderRef: { release: (() => void) | null } = { release: null };
        const holder = new Promise<void>((resolveHolder) => {
          holderRef.release = resolveHolder;
        });
        const release = (): void => {
          if (released) return;
          released = true;
          holderRef.release?.();
        };

        /** 只 resolve 一次：原生 request 成功与失败两条路都可能走到这里。 */
        let settled = false;
        const settle = (handle: CrossWindowLockHandle | null): void => {
          if (settled) return;
          settled = true;
          resolve(handle);
        };

        const timer = setTimeout(() => {
          settle(null);
          // 超时放弃：把已排到的锁立刻还回去，避免占着不用。
          release();
        }, timeoutMs);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
          (timer as { unref?: () => void }).unref?.();
        }

        void locks
          .request(name, async () => {
            clearTimeout(timer);
            settle({ release });
            await holder;
          })
          .catch(() => {
            // 请求本身失败（页面正在卸载 / 浏览器拒绝）：视为未持有，无锁执行。
            clearTimeout(timer);
            release();
            settle(null);
          });
      }),
  };
}

/**
 * `localStorage` 租约后端：给没有 Web Locks 的环境（内网 HTTP 访问）兜底。
 *
 * 协议：key 里放 `{ owner, expiresAt }`。抢占时写入自己的租约并**回读校验 owner**
 * ——localStorage 没有原子 CAS，这一步把「两个窗口同时写入、后写者赢」的碰撞窗口
 * 压到两次同步调用之间，仍非强互斥（见文件头口径 ③）。持有期间心跳续约，进程被
 * 杀死时租约自然过期，不会留下永久死锁。
 */
export function createLocalStorageLeaseBackend(
  storage: KeyValueStorageLike,
  options: { leaseTtlMs?: number; retryMs?: number } = {},
): CrossWindowLockBackend {
  const leaseTtlMs = options.leaseTtlMs ?? LEASE_TTL_MS;
  const retryMs = options.retryMs ?? LEASE_RETRY_MS;

  const readLease = (key: string): LockLease | null => {
    const raw = storage.getItem(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<LockLease> | null;
      if (!parsed || typeof parsed.owner !== 'string') return null;
      if (typeof parsed.expiresAt !== 'number') return null;
      return { owner: parsed.owner, expiresAt: parsed.expiresAt };
    } catch {
      // 损坏的行当成空闲：让下一个窗口直接接管，而不是永远卡住。
      return null;
    }
  };

  return {
    acquire: async (name, timeoutMs) => {
      const key = `openawork:lock:${name}`;
      const owner = randomOwnerId();
      const deadline = Date.now() + timeoutMs;

      for (;;) {
        const now = Date.now();
        const current = readLease(key);
        if (!current || current.expiresAt <= now) {
          storage.setItem(key, JSON.stringify({ owner, expiresAt: now + leaseTtlMs }));
          if (readLease(key)?.owner === owner) {
            const heartbeat = setInterval(
              () => {
                const held = readLease(key);
                // 被判定过期后别人已接管：停止续约，让出所有权（绝不去覆盖别人）。
                if (held && held.owner !== owner) {
                  clearInterval(heartbeat);
                  return;
                }
                storage.setItem(key, JSON.stringify({ owner, expiresAt: Date.now() + leaseTtlMs }));
              },
              Math.max(50, Math.floor(leaseTtlMs / 3)),
            );
            if (typeof heartbeat === 'object' && 'unref' in heartbeat) {
              (heartbeat as { unref?: () => void }).unref?.();
            }

            let released = false;
            return {
              release: () => {
                if (released) return;
                released = true;
                clearInterval(heartbeat);
                // 只删自己的：别人已接管时删掉会把它的锁一起清掉。
                if (readLease(key)?.owner === owner) storage.removeItem(key);
              },
            };
          }
        }

        if (Date.now() >= deadline) return null;
        await sleep(retryMs + Math.floor(Math.random() * retryMs));
      }
    },
  };
}

/**
 * 按当前运行环境挑后端：Web Locks 优先（原生、无碰撞窗口），其次是 localStorage
 * 租约，两者都不存在时返回 `null`（调用方无锁直通）。
 */
function resolveDefaultBackend(): CrossWindowLockBackend | null {
  const locks =
    typeof navigator === 'undefined'
      ? undefined
      : (navigator as Navigator & { locks?: LockManagerLike }).locks;
  if (locks && typeof locks.request === 'function') {
    return createWebLocksBackend(locks);
  }
  if (typeof localStorage !== 'undefined') {
    return createLocalStorageLeaseBackend(localStorage);
  }
  return null;
}

export interface CrossWindowLockOptions {
  /** 等锁上限（ms）；超时后放弃加锁、无锁执行。 */
  timeoutMs?: number;
  /**
   * 覆盖后端，仅供测试。
   *
   * 显式传 `null` 表示「强制无锁」——比传入一个假后端更能表达测试意图。
   */
  backend?: CrossWindowLockBackend | null;
}

/**
 * 在跨窗口锁内执行 `fn`。
 *
 * **永远不会因为锁失败而拒绝**：拿不到锁时直接在无锁状态下执行 `fn`（服务端宽限期
 * 是并发安全的最终保证），`fn` 抛错时锁照常释放。
 */
export async function withCrossWindowLock<T>(
  name: string,
  fn: () => Promise<T>,
  options: CrossWindowLockOptions = {},
): Promise<T> {
  const backend = options.backend === undefined ? resolveDefaultBackend() : options.backend;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (!backend) return fn();

  const handle = await backend.acquire(name, timeoutMs);
  if (!handle) return fn();

  try {
    return await fn();
  } finally {
    handle.release();
  }
}
