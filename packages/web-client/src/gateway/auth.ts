import {
  extractJsonErrorMessage,
  isGenericFetchErrorMessage,
  jsonAuthHeaders,
  type JsonErrorData,
  fetchWithTimeout,
} from './http.js';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
}

/**
 * `/auth/*` 服务端明确拒绝（非 2xx）时抛出，携带 HTTP 状态码。
 *
 * 与「瞬态失败」（网络中断、墙钟超时、5xx）严格区分：只有 401/403 这类明确的
 * 凭证拒绝才代表 refresh token 真的失效。调用方（`token-refresh`）据此决定是否
 * 清除登录态——若对瞬态失败也清 token，网关一次 10s 卡顿就会把用户登出，且此后
 * 所有请求在发出前直接 401，只能靠刷新页面 / 重新登录恢复。
 */
export class AuthRequestRejectedError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'AuthRequestRejectedError';
  }
}

const LOGIN_TIMEOUT_MS = 15_000;

/**
 * 密码校验通过，但该账号已启用两步验证——调用方需要拿到动态码后调用
 * `verifyLoginTotp` 完成登录。
 *
 * 用异常而不是「返回联合类型」表达这个中间态，是为了让**已有调用方零改动**：
 * `login()` 的返回类型保持 `Promise<TokenPair>`，所有既有调用点（移动端引导、
 * Web 引导、设置页远程连接）继续按「要么拿到令牌、要么抛错」处理。不处理本异常的
 * 调用方会把它当成一次普通登录失败并显示 message——对没有验证码输入界面的端
 * （如移动端）来说，这正是期望的降级：提示用户去 Web 端完成登录。
 *
 * `challengeToken` 只能用于 `/auth/login/totp`，它不是 access token。
 */
export class TwoFactorRequiredError extends Error {
  constructor(
    public readonly challengeToken: string,
    public readonly expiresInSeconds: number,
  ) {
    // message 是给**没有验证码输入界面**的端（移动端引导、Web 引导弹窗、设置页
    // 远程连接）看的降级文案——它们不处理这个异常，会直接把它当登录失败展示。
    // 所以文案必须带可操作的指引，而不是「请输入验证码」这种它们做不到的事。
    super('该账号已启用两步验证，请在 Web 端登录页完成验证后重试。');
    this.name = 'TwoFactorRequiredError';
  }
}

/**
 * 当前访问来源被策略要求先绑定两步验证（默认策略：非本机访问且尚未绑定）。
 *
 * `setupToken` 只能用于 `/auth/login/totp-setup/*` 两个绑定接口。
 */
export class TwoFactorSetupRequiredError extends Error {
  constructor(
    public readonly setupToken: string,
    public readonly expiresInSeconds: number,
  ) {
    super('当前访问来源要求先绑定两步验证，请在 Web 端登录页完成绑定后重试。');
    this.name = 'TwoFactorSetupRequiredError';
  }
}

/** 从登录响应里判别是否处于两步验证中间态。 */
function readLoginResponseShape(
  data: unknown,
):
  | { kind: 'tokens' }
  | { kind: 'two-factor-required'; challengeToken: string; expiresInSeconds: number }
  | { kind: 'two-factor-setup-required'; setupToken: string; expiresInSeconds: number } {
  if (!data || typeof data !== 'object') return { kind: 'tokens' };
  const record = data as Record<string, unknown>;
  const expiresInSeconds =
    typeof record['expiresInSeconds'] === 'number' ? record['expiresInSeconds'] : 0;

  if (record['twoFactorRequired'] === true) {
    const token = record['challengeToken'];
    if (typeof token === 'string' && token.length > 0) {
      return { kind: 'two-factor-required', challengeToken: token, expiresInSeconds };
    }
  }
  if (record['twoFactorSetupRequired'] === true) {
    const token = record['setupToken'];
    if (typeof token === 'string' && token.length > 0) {
      return { kind: 'two-factor-setup-required', setupToken: token, expiresInSeconds };
    }
  }
  return { kind: 'tokens' };
}

function isGenericAuthNetworkErrorMessage(message: string): boolean {
  return isGenericFetchErrorMessage(message);
}

function normalizeAuthError(actionLabel: string, error: unknown): Error {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0 && !isGenericAuthNetworkErrorMessage(message)) {
      return error;
    }
  }
  return new Error(`网络异常，${actionLabel}失败。`);
}

async function readAuthError(response: Response): Promise<JsonErrorData | undefined> {
  const data = (await response.json().catch(() => null)) as JsonErrorData | null;
  return data ?? undefined;
}

export async function login(
  gatewayUrl: string,
  email: string,
  password: string,
  timeoutMs = LOGIN_TIMEOUT_MS,
): Promise<TokenPair> {
  try {
    // 用 fetchWithTimeout 的 timeoutMs，不要 AbortSignal.timeout：
    // RN AbortSignal polyfill 无 .timeout，会直接 TypeError。
    const res = await fetchWithTimeout(`${gatewayUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      timeoutMs,
    });
    if (!res.ok) {
      const err = await readAuthError(res);
      throw new Error(extractJsonErrorMessage(err) ?? '登录失败。');
    }
    // 必须先读成 `unknown` 再判别形状：`res.json()` 是一次性的，若先 `as TokenPair`
    // 再回头看字段，就得把 body 读两遍（第二遍抛 Body already used）。
    const data: unknown = await res.json();
    const shape = readLoginResponseShape(data);
    if (shape.kind === 'two-factor-required') {
      throw new TwoFactorRequiredError(shape.challengeToken, shape.expiresInSeconds);
    }
    if (shape.kind === 'two-factor-setup-required') {
      throw new TwoFactorSetupRequiredError(shape.setupToken, shape.expiresInSeconds);
    }
    return data as TokenPair;
  } catch (error) {
    throw normalizeAuthError('登录', error);
  }
}

const REFRESH_TIMEOUT_MS = 10_000;

const LOGOUT_TIMEOUT_MS = 10_000;

export async function refreshAccessToken(
  gatewayUrl: string,
  refreshToken: string,
  timeoutMs = REFRESH_TIMEOUT_MS,
): Promise<TokenPair> {
  try {
    const res = await fetchWithTimeout(`${gatewayUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
      timeoutMs,
    });
    if (!res.ok) {
      const err = await readAuthError(res);
      throw new AuthRequestRejectedError(
        extractJsonErrorMessage(err) ?? '刷新凭证失败。',
        res.status,
      );
    }
    return res.json() as Promise<TokenPair>;
  } catch (error) {
    throw normalizeAuthError('刷新凭证', error);
  }
}

const CHANGE_PASSWORD_TIMEOUT_MS = 20_000;

/**
 * 修改当前登录账号的密码（Web / 桌面端共用同一份凭据 —— 服务端写的是同一行
 * `users.password_hash`）。
 *
 * 服务端要求提供旧密码；旧密码错误（400）与失败过多（429）都以中文说明返回，直接
 * 透出给用户即可。**成功时必须用返回的新令牌对覆盖本地登录态**：服务端改密后作废了
 * 该账号的全部 refresh token，不覆盖则当前会话在 access token 过期后无法刷新，表现
 * 为「改完密码就被登出」。
 */
export async function changePassword(
  gatewayUrl: string,
  accessToken: string,
  currentPassword: string,
  newPassword: string,
  timeoutMs = CHANGE_PASSWORD_TIMEOUT_MS,
): Promise<TokenPair> {
  try {
    const res = await fetchWithTimeout(`${gatewayUrl}/auth/change-password`, {
      method: 'POST',
      headers: jsonAuthHeaders(accessToken),
      body: JSON.stringify({ currentPassword, newPassword }),
      timeoutMs,
    });
    if (!res.ok) {
      const err = await readAuthError(res);
      throw new Error(extractJsonErrorMessage(err) ?? '修改密码失败。');
    }
    return res.json() as Promise<TokenPair>;
  } catch (error) {
    throw normalizeAuthError('修改密码', error);
  }
}

const CHANGE_ACCOUNT_TIMEOUT_MS = 20_000;

export interface AccountChangeResult extends TokenPair {
  /** 服务端规范化（trim + lowercase）后的当前账号。 */
  email: string;
}

/**
 * 修改当前登录账号（服务端 `users.email` 列，同时接受邮箱与用户名）。
 *
 * 与改密相同：需要当前密码，成功后服务端作废该账号全部 refresh token 并补发一对
 * 新令牌。调用方**必须**用返回值覆盖本地登录态（`accessToken` / `refreshToken` /
 * `email`），否则界面上的账号仍是旧值，access token 过期后也无法刷新。
 */
export async function changeAccount(
  gatewayUrl: string,
  accessToken: string,
  currentPassword: string,
  newAccount: string,
  timeoutMs = CHANGE_ACCOUNT_TIMEOUT_MS,
): Promise<AccountChangeResult> {
  try {
    const res = await fetchWithTimeout(`${gatewayUrl}/auth/change-account`, {
      method: 'POST',
      headers: jsonAuthHeaders(accessToken),
      body: JSON.stringify({ currentPassword, newAccount }),
      timeoutMs,
    });
    if (!res.ok) {
      const err = await readAuthError(res);
      throw new Error(extractJsonErrorMessage(err) ?? '修改账号失败。');
    }
    return res.json() as Promise<AccountChangeResult>;
  } catch (error) {
    throw normalizeAuthError('修改账号', error);
  }
}

/**
 * Best-effort server-side token revocation. Unlike `login` / `refreshAccessToken`
 * this NEVER throws and NEVER hangs: sign-out must always proceed locally (the
 * caller clears persisted tokens regardless of the server's reply). Without the
 * wall-clock deadline a hung `/auth/logout` (half-open socket, stalled proxy)
 * would leave this promise pending forever and wedge any sign-out flow that
 * awaits it; without the catch, a transient network error would reject straight
 * into the caller and could abort the local clear. We bound the call and swallow
 * every failure (timeout, network, non-2xx) — the access token expires on its
 * own, so a missed revocation is a minor, self-healing degradation.
 */
export async function logout(
  gatewayUrl: string,
  accessToken: string,
  timeoutMs = LOGOUT_TIMEOUT_MS,
): Promise<void> {
  try {
    await fetchWithTimeout(`${gatewayUrl}/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs,
    });
  } catch {
    // Swallow — local sign-out proceeds regardless of server reachability.
  }
}

/* ───────────────────────── 两步验证（TOTP） ───────────────────────── */

const TWO_FACTOR_TIMEOUT_MS = 20_000;

/** 绑定二维码与密钥（仅绑定流程中短暂持有，不落本地存储）。 */
export interface TotpSetupBundle {
  /** base32 密钥，供用户手工输入到验证器 App。 */
  secret: string;
  /** `otpauth://` URI。 */
  otpauthUri: string;
  /** 二维码 PNG 的 data URL，可直接作为 `<img src>`。 */
  qrDataUrl: string;
}

/** 当前账号的两步验证状态。 */
export interface TwoFactorStatus {
  enabled: boolean;
  confirmedAt: string | null;
  recoveryCodesRemaining: number;
  requireForRemote: boolean;
  /** 是否存在「已生成密钥但未确认」的残留绑定。 */
  pendingSetup: boolean;
  /** 本次请求是否来自纯回环地址（真本机）。 */
  isLocal: boolean;
  /**
   * 本次请求是否来自本机**或**网关可信来源白名单里的地址。
   *
   * 这是「远程策略是否生效」的**判定口径**：登录与关闭两步验证都按它判断，
   * 因此 UI 也必须用它，否则会出现「页面不要求验证码、后端却拒绝」的死锁。
   * 白名单本身在设置页维护（落库，仅主管理员可写），不走环境变量。
   */
  isTrustedSource: boolean;
}

/** 绑定确认后返回：令牌对 + 一次性恢复码明文。 */
export interface TotpConfirmResult extends TokenPair {
  recoveryCodes: string[];
}

/**
 * 统一的 `/auth/*` 请求封装。
 *
 * `accessToken` 为空表示这是一条**未登录**路径（登录第二步与强制绑定），
 * 否则带上 Bearer 头。
 *
 * ⚠ **`Content-Type` 只在真的带 body 时才设**，不能复用 `jsonAuthHeaders`
 * （它无条件带 `application/json`）。浏览器 `fetch` 的 `body: null` 等价于
 * 「不发送请求体」，于是「声明 JSON 却没有 body」会撞上 Fastify 的
 * `FST_ERR_CTP_EMPTY_JSON_BODY`（400）——`POST /auth/2fa/setup` 就是这样整条
 * 不可用的（现场只看到被错误处理器统一改写过的「请求参数无效。」，毫无指向性）。
 */
async function requestAuthJson<T>(options: {
  actionLabel: string;
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  accessToken?: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<T> {
  const timeoutMs = options.timeoutMs ?? TWO_FACTOR_TIMEOUT_MS;
  try {
    const headers: Record<string, string> = {};
    if (options.accessToken) {
      headers['Authorization'] = `Bearer ${options.accessToken}`;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetchWithTimeout(options.url, {
      method: options.method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      timeoutMs,
    });
    if (!res.ok) {
      const err = await readAuthError(res);
      throw new Error(extractJsonErrorMessage(err) ?? `${options.actionLabel}失败。`);
    }
    return (await res.json()) as T;
  } catch (error) {
    throw normalizeAuthError(options.actionLabel, error);
  }
}

/**
 * 登录第二步：提交动态码（或恢复码）换取正式令牌。
 *
 * `useRecoveryCode` 为真时 `code` 按恢复码解释——服务端两条校验路径互斥，
 * 前端不需要猜「这串字符是 6 位码还是恢复码」。
 */
export async function verifyLoginTotp(
  gatewayUrl: string,
  challengeToken: string,
  code: string,
  options: { useRecoveryCode?: boolean; timeoutMs?: number } = {},
): Promise<TokenPair> {
  return requestAuthJson<TokenPair>({
    actionLabel: '验证动态码',
    url: `${gatewayUrl}/auth/login/totp`,
    method: 'POST',
    body: {
      challengeToken,
      code,
      ...(options.useRecoveryCode === true ? { useRecoveryCode: true } : {}),
    },
    timeoutMs: options.timeoutMs,
  });
}

/** 强制绑定第一步：用 `setupToken` 换取二维码。 */
export async function beginLoginTotpSetup(
  gatewayUrl: string,
  setupToken: string,
  timeoutMs?: number,
): Promise<TotpSetupBundle> {
  return requestAuthJson<TotpSetupBundle>({
    actionLabel: '获取绑定二维码',
    url: `${gatewayUrl}/auth/login/totp-setup/begin`,
    method: 'POST',
    body: { setupToken },
    timeoutMs,
  });
}

/**
 * 强制绑定第二步：提交动态码完成绑定并直接登录。
 *
 * 返回的 `recoveryCodes` 是**唯一一次**能看到明文的时机，调用方必须展示给用户
 * 抄写；服务端只存哈希，之后无法取回。
 */
export async function confirmLoginTotpSetup(
  gatewayUrl: string,
  setupToken: string,
  code: string,
  timeoutMs?: number,
): Promise<TotpConfirmResult> {
  return requestAuthJson<TotpConfirmResult>({
    actionLabel: '完成绑定',
    url: `${gatewayUrl}/auth/login/totp-setup/confirm`,
    method: 'POST',
    body: { setupToken, code },
    timeoutMs,
  });
}

/** 读取当前账号的两步验证状态。 */
export async function getTwoFactorStatus(
  gatewayUrl: string,
  accessToken: string,
  timeoutMs?: number,
): Promise<TwoFactorStatus> {
  return requestAuthJson<TwoFactorStatus>({
    actionLabel: '读取两步验证状态',
    url: `${gatewayUrl}/auth/2fa/status`,
    method: 'GET',
    accessToken,
    timeoutMs,
  });
}

/** 开始绑定（已登录路径）：生成新密钥并返回二维码。 */
export async function beginTwoFactorSetup(
  gatewayUrl: string,
  accessToken: string,
  timeoutMs?: number,
): Promise<TotpSetupBundle> {
  return requestAuthJson<TotpSetupBundle>({
    actionLabel: '获取绑定二维码',
    url: `${gatewayUrl}/auth/2fa/setup`,
    method: 'POST',
    accessToken,
    timeoutMs,
  });
}

/** 确认绑定（已登录路径）：提交动态码，成功后返回一次性恢复码。 */
export async function enableTwoFactor(
  gatewayUrl: string,
  accessToken: string,
  code: string,
  timeoutMs?: number,
): Promise<{ recoveryCodes: string[] }> {
  return requestAuthJson<{ recoveryCodes: string[] }>({
    actionLabel: '启用两步验证',
    url: `${gatewayUrl}/auth/2fa/enable`,
    method: 'POST',
    accessToken,
    body: { code },
    timeoutMs,
  });
}

/**
 * 关闭两步验证。
 *
 * 服务端要求密码；已启用且**非本机**访问时还要求第二因子（动态码或恢复码）。
 * 是否本机由服务端判定（它才看得到真实来源地址），前端只需在拿不到结果时
 * 按返回文案引导用户补一个验证码即可。
 *
 * **返回值里的 `requireForRemote` 恒为 `false`**：服务端在关闭两步验证时会把
 * 「远程访问强制绑定」一并关掉（否则用户刚关掉验证器，下一次远程登录立刻又被
 * 要求重新绑定，形成死锁）。调用方据此把这件事告诉用户，而不是让用户以为
 * 还需要再去关一个开关。
 */
export async function disableTwoFactor(
  gatewayUrl: string,
  accessToken: string,
  password: string,
  code?: string,
  timeoutMs?: number,
): Promise<{ requireForRemote: boolean }> {
  const result = await requestAuthJson<{ ok: boolean; requireForRemote: boolean }>({
    actionLabel: '关闭两步验证',
    url: `${gatewayUrl}/auth/2fa/disable`,
    method: 'POST',
    accessToken,
    body: {
      password,
      ...(code && code.trim().length > 0 ? { code: code.trim() } : {}),
    },
    timeoutMs,
  });
  return { requireForRemote: result.requireForRemote === true };
}

/** 重新生成恢复码（旧的立即作废）。需要密码。 */
export async function regenerateTwoFactorRecoveryCodes(
  gatewayUrl: string,
  accessToken: string,
  password: string,
  timeoutMs?: number,
): Promise<string[]> {
  const result = await requestAuthJson<{ recoveryCodes: string[] }>({
    actionLabel: '重新生成恢复码',
    url: `${gatewayUrl}/auth/2fa/recovery-codes`,
    method: 'POST',
    accessToken,
    body: { password },
    timeoutMs,
  });
  return result.recoveryCodes;
}

/** 设置「远程访问是否强制两步验证」。 */
export async function setRemoteTwoFactorPolicy(
  gatewayUrl: string,
  accessToken: string,
  requireForRemote: boolean,
  timeoutMs?: number,
): Promise<boolean> {
  const result = await requestAuthJson<{ requireForRemote: boolean }>({
    actionLabel: '保存远程访问策略',
    url: `${gatewayUrl}/auth/2fa/remote-policy`,
    method: 'PATCH',
    accessToken,
    body: { requireForRemote },
    timeoutMs,
  });
  return result.requireForRemote;
}

/**
 * 可信来源白名单（网关级配置，仅主管理员可读写）。
 *
 * 命中白名单的来源被**视同本机**：登录不再要求动态验证码（已启用两步验证时也一样），
 * 关闭两步验证也不要求第二因子。因此这条配置只该包含自己控制的内网网段。
 *
 * `invalid` 是服务端剔除的非法条目（只在手工改库后可能非空）；正常保存路径
 * 会把非法条目当成 400 报回来，不会落库。
 */
export interface TwoFactorTrustedSources {
  entries: string[];
  invalid: string[];
}

/** 读取可信来源白名单。 */
export async function getTwoFactorTrustedSources(
  gatewayUrl: string,
  accessToken: string,
  timeoutMs?: number,
): Promise<TwoFactorTrustedSources> {
  return requestAuthJson<TwoFactorTrustedSources>({
    actionLabel: '读取可信来源白名单',
    url: `${gatewayUrl}/auth/2fa/trusted-sources`,
    method: 'GET',
    accessToken,
    timeoutMs,
  });
}

/**
 * 覆盖整份可信来源白名单。
 *
 * 传空数组 = 清空（只信任回环），因此不需要单独的删除接口。
 * 有非法条目时服务端返回 400，错误文案会直接点名哪几条不合法。
 */
export async function setTwoFactorTrustedSources(
  gatewayUrl: string,
  accessToken: string,
  entries: string[],
  timeoutMs?: number,
): Promise<TwoFactorTrustedSources> {
  return requestAuthJson<TwoFactorTrustedSources>({
    actionLabel: '保存可信来源白名单',
    url: `${gatewayUrl}/auth/2fa/trusted-sources`,
    method: 'PUT',
    accessToken,
    body: { entries },
    timeoutMs,
  });
}
