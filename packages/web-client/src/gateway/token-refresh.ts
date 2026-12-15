import { AuthRequestRejectedError, refreshAccessToken } from './auth.js';
import { withCrossWindowLock } from './cross-window-lock.js';
import { HttpError } from '../session/sessions.js';

export interface TokenStore {
  getAccessToken: () => string | null;
  getRefreshToken: () => string | null;
  setTokens: (accessToken: string, refreshToken: string, expiresIn: string) => void;
  clearAuth: () => void;
  /**
   * 可选钩子：从持久化存储重读登录态，返回「是否采纳到了不同的 refresh token」。
   *
   * 存在的唯一理由是**同一个浏览器的多个窗口/标签页**：refresh token 是单次轮换的
   * （服务端 `/auth/refresh` 会删掉旧行再发新行），而各窗口的内存状态互不相通。
   * 窗口 A 轮换成功后，窗口 B 手里那份旧令牌在网关侧已经不存在——下一次刷新必然
   * 401。没有这个钩子时 B 会把它当「凭证真的失效」直接 clearAuth，连带把共享的
   * localStorage 写成空令牌，把仍然正常的 A 也一起踢下线。
   *
   * 有它之后，401 只是「先别急着登出」的信号：先回读持久化存储，如果别的窗口已经
   * 换过令牌就直接采用并重试一次，只有确认无处可借时才清登录态。
   */
  syncFromPersistentStorage?: () => boolean;
  /**
   * 可选钩子：当前 access token 的到期时刻（epoch ms），无法判断时返回 `null`。
   *
   * 只服务于「从别的窗口采纳令牌」这一条优化路径——采纳来的 access token 可能已经是
   * 几小时前由对端换出、如今早已过期的那一份。拿不到这个值就无法判断，此时宁可多发
   * 一次刷新请求（服务端幂等），也不要让调用方带着过期令牌再吃一个 401。
   */
  getAccessTokenExpiresAt?: () => number | null;
}

let refreshPromise: Promise<string | null> | null = null;

/**
 * 跨窗口刷新的锁名。同一浏览器的所有窗口共用这一个名字，`navigator.locks` 与
 * localStorage 租约都按它互斥。
 */
const AUTH_REFRESH_LOCK_NAME = 'openawork-auth-refresh';

/**
 * 采纳对端 access token 时要求的最低剩余有效期。
 *
 * 30s 是「够本窗口把在途请求发出去」的量级：采纳后紧接着就是若干条请求，留一点余量
 * 避免刚采纳就过期。剩余不足时退回正常刷新路径——正好过期边缘的那份令牌刷新一次
 * 更省事，也让两侧状态立刻收敛。
 */
const ADOPTED_ACCESS_MIN_TTL_MS = 30_000;

/**
 * `/auth/refresh` 的失败必须分两类处理，混为一谈是「一次超时 = 全体登出」的根因：
 *
 * - 服务端明确拒绝（401/403：token 已过期 / 被轮换竞态吃掉 / 用户被删）：登录态
 *   真的没了，清除 token 并让调用方走重新登录。
 * - 瞬态失败（网络中断、10s 墙钟超时、5xx）：登录态仍然有效，必须保留 token 并
 *   把错误抛给调用方按可重试失败处理。清掉 token 的话，此后所有请求都会在发出
 *   网络请求之前直接 401（`withTokenRefresh` 的无 token 分支），只能靠刷新页面
 *   （桌面端自动重登）/ 重新登录恢复。
 */
function isRefreshTokenRejected(error: unknown): boolean {
  return (
    error instanceof AuthRequestRejectedError && (error.status === 401 || error.status === 403)
  );
}

/**
 * 「先看看别的窗口有没有刚换好的令牌」，能省掉一次刷新时直接返回它的 access token。
 *
 * 返回 `null` 有两层含义，两者都由调用方按「照常刷新」处理：
 * - 持久化里没有更新的令牌（本窗口就是最新持有者）；
 * - 采纳到了更新的 refresh token，但**无法确认**它的 access token 仍可用
 *   （没有 `getAccessTokenExpiresAt` 钩子，或剩余有效期不足
 *   `ADOPTED_ACCESS_MIN_TTL_MS`）——此时代采后的令牌已写进内存，随后的正常刷新
 *   用的就是它，请求次数不会增加。
 *
 * `syncFromPersistentStorage` 抛错必须吞掉：读持久化的失败不该让整轮刷新失败，
 * 回落到正常路径即可。
 */
function adoptPeerAccessToken(store: TokenStore, knownRefreshToken: string): string | null {
  const sync = store.syncFromPersistentStorage;
  if (!sync) return null;

  let adopted = false;
  try {
    adopted = sync() === true;
  } catch {
    return null;
  }
  if (!adopted) return null;

  const nextRefreshToken = store.getRefreshToken();
  if (!nextRefreshToken || nextRefreshToken === knownRefreshToken) return null;

  const accessToken = store.getAccessToken();
  if (!accessToken) return null;

  // 拿不到到期时刻就不敢直接用：对端可能是几小时前换出的那一份，早已过期。
  const expiresAt = store.getAccessTokenExpiresAt?.() ?? null;
  if (expiresAt === null) return null;
  if (expiresAt - Date.now() <= ADOPTED_ACCESS_MIN_TTL_MS) return null;

  return accessToken;
}

/**
 * 真正发一次 `/auth/refresh`，并把结果写回 store。
 *
 * 内部**现读** store 的 refresh token，而不是接收参数：前置采纳可能已经把内存换成
 * 对端刚轮换出的那一份，沿用调用方手里的旧值会拿一枚服务端已删除的令牌去换 401。
 */
async function refreshWithCurrentToken(
  gatewayUrl: string,
  store: TokenStore,
): Promise<string | null> {
  const refreshToken = store.getRefreshToken();
  if (!refreshToken) {
    store.clearAuth();
    return null;
  }
  try {
    const data = await refreshAccessToken(gatewayUrl, refreshToken);
    store.setTokens(data.accessToken, data.refreshToken, data.expiresIn);
    return data.accessToken;
  } catch (error) {
    if (!isRefreshTokenRejected(error)) {
      // 瞬态失败：保留登录态，抛出可重试错误，交由调用方展示 / 重试。
      throw error;
    }

    // 服务端明确拒绝。登出之前必须先排除「本窗口手里的 refresh token 已被同一个
    // 浏览器的另一个窗口轮换掉」这一情形——那是并发写入，不是凭证失效。
    const adopted = store.syncFromPersistentStorage?.() === true;
    const latestRefreshToken = store.getRefreshToken();
    if (adopted && latestRefreshToken && latestRefreshToken !== refreshToken) {
      try {
        const data = await refreshAccessToken(gatewayUrl, latestRefreshToken);
        store.setTokens(data.accessToken, data.refreshToken, data.expiresIn);
        return data.accessToken;
      } catch (retryError) {
        if (!isRefreshTokenRejected(retryError)) {
          // 采纳来的令牌本身可用，只是这轮网络 / 服务端出了问题：登录态有效，交给
          // 调用方按可重试失败处理，不要因为一次瞬态失败把刚接上的会话丢掉。
          throw retryError;
        }
        // 采纳来的令牌同样被拒：真的失效了，落到下面的登出。
      }
    }

    store.clearAuth();
    return null;
  }
}

/**
 * 一轮刷新的完整编排：先看对端是否已换好，再进跨窗口锁串行刷新。
 *
 * 分三段，顺序不可调换：
 *
 * ① **锁外快路径**。多窗口时最常见的情形是「对端刚刷完、持久化里已经是新令牌」，
 *    这时连锁都不用拿，直接采用即可。
 * ② **进锁**。窗口 B 与 A 同时到点时，B 排在 A 后面；拿到锁时 A 大概率已经写完，
 *    于是锁内的二次检查就能命中并跳过刷新请求。锁拿不到（超时 / 环境不支持）也继续
 *    往下走，绝不因此失败——服务端宽限期缓存是并发安全的最终保证。
 * ③ **真正刷新**。用**当前** store 里的 refresh token（可能已被 ①② 换成新的）。
 */
async function doRefresh(gatewayUrl: string, store: TokenStore): Promise<string | null> {
  const initialRefreshToken = store.getRefreshToken();
  if (!initialRefreshToken) {
    store.clearAuth();
    return null;
  }

  const immediate = adoptPeerAccessToken(store, initialRefreshToken);
  if (immediate) return immediate;

  return withCrossWindowLock(AUTH_REFRESH_LOCK_NAME, async () => {
    // 进锁后重新读：等锁期间本窗口的令牌可能已被 storage 事件换成对端那一份。
    const lockedRefreshToken = store.getRefreshToken();
    if (!lockedRefreshToken) {
      store.clearAuth();
      return null;
    }
    const adopted = adoptPeerAccessToken(store, lockedRefreshToken);
    if (adopted) return adopted;
    return refreshWithCurrentToken(gatewayUrl, store);
  });
}

/**
 * 全局单飞刷新入口。无论定时主动刷新还是 401 被动刷新，都通过此函数共享同一个
 * in-flight promise，避免并发使用同一个 refresh token 导致轮换竞态。
 *
 * - 如果已有刷新请求在进行中，直接 await 同一个 promise
 * - 如果没有，则启动新刷新请求
 * - 刷新成功返回新 access token
 * - refresh token 被服务端拒绝（401/403）时清除登录态并返回 null
 * - 瞬态失败（网络 / 超时 / 5xx）保留登录态并**抛出**该错误，按可重试失败处理
 */
export async function acquireRefresh(
  gatewayUrl: string,
  store: TokenStore,
): Promise<string | null> {
  if (!refreshPromise) {
    refreshPromise = doRefresh(gatewayUrl, store).finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

/**
 * 发一次请求；遇到 401 时共享单飞刷新后重试一次。
 *
 * 刻意保持为独立函数：`withTokenRefresh` 的同步快路径要能在第一个 `await` 之前
 * 就把 `fn(token)` 调用出去（见下），把重试逻辑拆出来才不至于引入额外的 await。
 */
async function dispatchWithRetry<T>(
  gatewayUrl: string,
  store: TokenStore,
  token: string,
  fn: (token: string) => Promise<T>,
): Promise<T> {
  try {
    return await fn(token);
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 401) throw err;
    const newToken = await acquireRefresh(gatewayUrl, store);
    if (!newToken) throw new HttpError('登录态已过期，请重新登录。', 401);
    return await fn(newToken);
  }
}

/**
 * 带 token 刷新兜底的请求包装。
 *
 * **同步派发是硬契约**：函数体在第一个 `await` 之前必须把 `fn(token)` 调用出去。
 * `useSessions` 的「同参在途请求合并」依赖它——两个实例在同一次提交里挂载时，
 * 先挂载的那个必须在 `renderUseSessions()` 返回之前就完成 in-flight 登记，否则
 * 第二个实例会另发一条请求，合并失效。因此这里不能写成「先 await 取 token 再发」。
 *
 * 唯一的前置等待发生在**已经有一轮刷新在飞**时：页面刚加载（access token 已过期、
 * rehydrate 刚触发刷新）会并发打出十几条请求，旧实现让它们全部带着过期 token
 * 上线、各自吃一个 401 再回头共享同一次刷新。这里等同一个单飞 promise，只发一次
 * 刷新请求，其余请求直接用刷新后的 token 发出。
 *
 * 刷新瞬态失败（网络 / 超时 / 5xx）时既不阻断请求也不清登录态：回落到当前 token
 * 照常发出，交给下面的 401 被动刷新分支处理（与改动前行为一致）。
 */
export async function withTokenRefresh<T>(
  gatewayUrl: string,
  store: TokenStore,
  fn: (token: string) => Promise<T>,
): Promise<T> {
  if (refreshPromise) {
    // 有刷新在飞：先等它。`.catch(() => null)` 既吞掉瞬态失败（回落到当前 token），
    // 也顺手消费掉这次 rejection，避免留下 unhandled rejection。
    const refreshed = await refreshPromise.catch(() => null);
    const pendingToken = refreshed ?? store.getAccessToken();
    if (!pendingToken) {
      store.clearAuth();
      throw new HttpError('当前未登录或访问令牌已失效。', 401);
    }
    return dispatchWithRetry(gatewayUrl, store, pendingToken, fn);
  }

  // 同步快路径：无在飞刷新时行为与改动前完全一致（`fn` 在 await 之前被调用）。
  const token = store.getAccessToken();
  if (!token) {
    store.clearAuth();
    throw new HttpError('当前未登录或访问令牌已失效。', 401);
  }
  return dispatchWithRetry(gatewayUrl, store, token, fn);
}
