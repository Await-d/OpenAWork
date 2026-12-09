import { AuthRequestRejectedError, refreshAccessToken } from './auth.js';
import { HttpError } from '../session/sessions.js';

export interface TokenStore {
  getAccessToken: () => string | null;
  getRefreshToken: () => string | null;
  setTokens: (accessToken: string, refreshToken: string, expiresIn: string) => void;
  clearAuth: () => void;
}

let refreshPromise: Promise<string | null> | null = null;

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

async function doRefresh(gatewayUrl: string, store: TokenStore): Promise<string | null> {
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
    if (isRefreshTokenRejected(error)) {
      store.clearAuth();
      return null;
    }
    // 瞬态失败：保留登录态，抛出可重试错误，交由调用方展示 / 重试。
    throw error;
  }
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
