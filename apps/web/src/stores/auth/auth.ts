import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { StateStorage } from 'zustand/middleware';
import { acquireRefresh } from '@openAwork/web-client';

/**
 * 根据当前运行形态动态计算默认 Gateway 地址。
 * - 开发态(Vite dev server)一律回落到 http://localhost:3000,与 vite.config.ts 中
 *   dev proxy 的 target 保持一致(端口漂移或端口转发域名下,同源推断会把默认地址
 *   解析成前端页面自身,详见 isAppSelfOriginUrl);
 * - 生产构建下 Gateway 与浏览器同源(网关自己托管前端);
 * - 非 browser 环境(SSR)回退到 http://localhost:3000。
 *
 * 使用 `window.location.host`(端口为默认值时自动省略端口)而非
 * `${hostname}:${port}` 拼接:HTTPS 默认端口(443)下 `port` 为空字符串,
 * 旧写法会产出 `https://example.com:` 这类尾随冒号的脆弱地址。
 */
function getDefaultGatewayUrl(): string {
  // 开发态(Vite dev server)一律用本机 3000,与 vite.config.ts 的 proxy target 对齐:
  // 页面由 dev server 托管时,任何同源推断都指向前端自身,请求会被 SPA 兜底成 index.html。
  if (import.meta.env.DEV) {
    return 'http://localhost:3000';
  }
  if (typeof window === 'undefined' || !window.location) {
    return 'http://localhost:3000';
  }
  const { protocol, host } = window.location;
  return `${protocol}//${host}`;
}

/** 去掉首尾空白与尾部斜杠。 */
function normalizeGatewayUrlInput(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

/**
 * 判断一个已持久化的网关地址是否就是「页面自身来源」——旧版 `getDefaultGatewayUrl`
 * 在端口非 5173 时的同源推断产物(端口漂移到 5180 之类),会被原样写进 localStorage。
 *
 * 开发态页面由 dev server 托管、网关固定在本机 3000,而 dev proxy 只转发
 * `/api`、`/auth`、`/sessions`,因此「网关地址 == 页面来源」必然让 `/usage`、
 * `/dev-logs`、`/settings` 这类请求落到 SPA 兜底上并拿回 `index.html`。仅在开发态
 * 做这个判定:生产构建下网关自己托管前端,同源本来就是合法的网关地址。
 */
function isAppSelfOriginUrl(value: string): boolean {
  if (!import.meta.env.DEV || typeof window === 'undefined' || !window.location) {
    return false;
  }
  return value === window.location.origin;
}

/**
 * 写入入口的归一化:空白值一律回落到默认地址。
 *
 * 空字符串会把所有 `${baseUrl}/xxx` 退化成相对路径,请求打到前端自身并被 SPA 兜底成
 * `index.html`(用量 / 开发日志 / Worker 等面板全部报 `Unexpected token '<'`),而
 * `/auth`、`/sessions` 因命中 dev proxy 仍能正常工作,极容易被误判成「后端接口坏了」。
 * 因此空地址绝不允许进入 store。
 */
function resolveGatewayUrl(value: string | null | undefined): string {
  const normalized = normalizeGatewayUrlInput(value);
  return normalized.length > 0 ? normalized : getDefaultGatewayUrl();
}

/**
 * rehydrate 入口的归一化:在写入归一化的基础上,额外修复旧版同源推断留下的脏值。
 *
 * 只在 rehydrate 阶段做这层修复,而不放进 `setGatewayUrl`:用户在设置面板里显式填写的
 * 地址应当被尊重(即便填得不对,也应看到可执行的错误提示,而不是被静默改写)。
 */
function healPersistedGatewayUrl(value: string | null | undefined): string {
  const normalized = normalizeGatewayUrlInput(value);
  if (normalized.length === 0 || isAppSelfOriginUrl(normalized)) {
    return getDefaultGatewayUrl();
  }
  return normalized;
}

interface AuthState {
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiresAt: number | null;
  email: string | null;
  gatewayUrl: string;
  webAccessEnabled: boolean;
  webPort: number;
  /**
   * 桌面端「Web 端访问」section 的局域网共享开关。
   * - false（默认）→ sidecar bind 127.0.0.1，仅本机可访问；
   * - true → sidecar bind 0.0.0.0，同局域网设备可通过本机 IP 访问。
   * 持久化到 localStorage，下次启动 Rust 端会按此值重新 spawn sidecar。
   */
  webExposeLan: boolean;
  /**
   * 自定义域名，用于生成分享链接等对外 URL。
   * 为空时分享链接功能不可用，需用户在设置中配置。
   */
  customBaseUrl: string;
  setAuth: (accessToken: string, email: string, refreshToken?: string, expiresIn?: string) => void;
  clearAuth: () => void;
  setGatewayUrl: (url: string) => void;
  setWebAccess: (enabled: boolean, port: number, exposeLan?: boolean) => void;
  setCustomBaseUrl: (url: string) => void;
  refreshAccessToken: () => Promise<void>;
}

function parseExpiresIn(expiresIn: string): number {
  const match = /^(\d+)(m|s|h)?$/.exec(expiresIn);
  if (!match) return 15 * 60 * 1000;
  const n = parseInt(match[1] ?? '15', 10);
  const unit = match[2] ?? 'm';
  if (unit === 's') return n * 1000;
  if (unit === 'h') return n * 3600 * 1000;
  return n * 60 * 1000;
}

/**
 * access token 剩余有效期低于该阈值时主动刷新。
 * 定时器巡检与冷启动 rehydrate 共用同一个阈值。
 */
const EARLY_REFRESH_WINDOW_MS = 2 * 60 * 1000;

/** zustand persist 的存储键（`persist({ name })` 同名），跨窗口同步靠它识别。 */
const AUTH_STORAGE_KEY = 'auth-store';

/**
 * 正在把「别的窗口写进来的登录态」应用到本窗口内存时置为 true。
 *
 * zustand persist 会在每次 `set` 后同步回写存储，若采纳远端令牌时也回写，就会让
 * 另一个窗口收到 storage 事件、再回写，形成跨窗口乒乓。采纳路径必须只改内存。
 */
let suppressPersistWrite = false;

/** 带写抑制开关的存储适配器：只拦 `setItem`，读取与删除保持原语义。 */
const authStoreStorage: StateStorage = {
  getItem: (name) => (typeof localStorage === 'undefined' ? null : localStorage.getItem(name)),
  setItem: (name, value) => {
    if (typeof localStorage === 'undefined' || suppressPersistWrite) return;
    localStorage.setItem(name, value);
  },
  removeItem: (name) => {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(name);
  },
};

interface PersistedAuthSnapshot {
  accessToken?: string | null;
  refreshToken?: string | null;
  tokenExpiresAt?: number | null;
}

/** 读取当前持久化的登录态快照；缺失或损坏时返回 null。 */
function readPersistedAuth(): PersistedAuthSnapshot | null {
  if (typeof localStorage === 'undefined') return null;
  const raw = localStorage.getItem(AUTH_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { state?: PersistedAuthSnapshot } | null;
    return parsed?.state ?? null;
  } catch {
    return null;
  }
}

/**
 * 采纳其它窗口（同源共享 localStorage）持有的登录态，返回是否真的换了令牌。
 *
 * 为什么需要：refresh token 是**单次轮换**的，而每个窗口的 JS 上下文各自持有一份
 * 内存状态（`token-refresh` 的「全局单飞」只在单个上下文内成立）。窗口 A 轮换成功
 * 后，窗口 B 手里那份旧令牌在网关侧已被删除，B 下一次刷新必然 401——旧实现会把
 * 它当凭证失效直接登出，并把共享的 localStorage 写成空令牌，连带把 A 一起踢下线。
 *
 * **只升级、不登出**：持久化里令牌为空（别的窗口登出 / 被清）时不向本窗口采纳。
 * 误采纳一次空的会把仍然有效的会话直接踢掉，而这正是要修的缺陷；真实登出由服务端
 * 吊销 refresh token 自然收敛（下次刷新必然被拒）。
 */
function adoptPersistedTokens(): boolean {
  const persisted = readPersistedAuth();
  const nextAccessToken = persisted?.accessToken ?? null;
  const nextRefreshToken = persisted?.refreshToken ?? null;
  if (!nextAccessToken || !nextRefreshToken) return false;

  const current = useAuthStore.getState();
  if (current.accessToken === nextAccessToken && current.refreshToken === nextRefreshToken) {
    return false;
  }

  suppressPersistWrite = true;
  try {
    useAuthStore.setState({
      accessToken: nextAccessToken,
      refreshToken: nextRefreshToken,
      tokenExpiresAt: persisted?.tokenExpiresAt ?? null,
    });
  } finally {
    suppressPersistWrite = false;
  }
  return true;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      accessToken: null,
      refreshToken: null,
      tokenExpiresAt: null,
      email: null,
      gatewayUrl: getDefaultGatewayUrl(),
      webAccessEnabled: false,
      webPort: 3000,
      webExposeLan: false,
      customBaseUrl: '',
      setAuth: (accessToken, email, refreshToken, expiresIn) => {
        const ms = expiresIn ? parseExpiresIn(expiresIn) : 15 * 60 * 1000;
        set({
          accessToken,
          email,
          refreshToken: refreshToken ?? null,
          tokenExpiresAt: Date.now() + ms,
        });
      },
      clearAuth: () =>
        set({ accessToken: null, email: null, refreshToken: null, tokenExpiresAt: null }),
      setGatewayUrl: (url) => set({ gatewayUrl: resolveGatewayUrl(url) }),
      setWebAccess: (enabled, port, exposeLan) =>
        set((state) => ({
          webAccessEnabled: enabled,
          webPort: port,
          // 未显式传 exposeLan 时保留原值，避免「连接与模型」面板的 toggleWebAccess
          // 在仅切换启停时把「桌面端」面板配置的 LAN 开关意外重置。
          webExposeLan: exposeLan ?? state.webExposeLan,
        })),
      setCustomBaseUrl: (url) => set({ customBaseUrl: url.replace(/\/+$/, '') }),
      refreshAccessToken: async () => {
        const { refreshToken, gatewayUrl } = get();
        if (!refreshToken) return;
        // 通过 acquireRefresh 全局单飞入口刷新，与 withTokenRefresh 的被动刷新共享
        // 同一个 in-flight promise，避免并发使用同一个 refresh token 导致轮换竞态。
        const tokenStore = {
          getAccessToken: () => get().accessToken,
          getRefreshToken: () => get().refreshToken,
          setTokens: (accessToken: string, newRefreshToken: string, expiresIn: string) => {
            const ms = parseExpiresIn(expiresIn);
            set({
              accessToken,
              refreshToken: newRefreshToken,
              tokenExpiresAt: Date.now() + ms,
            });
          },
          clearAuth: () => get().clearAuth(),
          // 401 时先回读持久化存储：同一个浏览器的另一个窗口很可能已经把令牌
          // 轮换过了，此时应该采用新令牌重试，而不是把两个窗口一起登出。
          syncFromPersistentStorage: adoptPersistedTokens,
          // 把到期时刻一起交出去：`acquireRefresh` 靠它判断「对端刚换出的那个
          // access token 还能不能直接用」。缺了它就只能多发一次刷新请求。
          getAccessTokenExpiresAt: () => get().tokenExpiresAt,
        };
        try {
          await acquireRefresh(gatewayUrl, tokenStore);
        } catch (error) {
          // 瞬态刷新失败（网络 / 墙钟超时 / 5xx）：acquireRefresh 会保留登录态并抛出，
          // 这里必须吞掉——定时器里的 `void` 调用否则会变成 unhandled rejection。
          // 下一次到期检查或任意 401 会自然重试；凭证被服务端拒绝（401/403）时
          // acquireRefresh 已代为 clearAuth 并返回 null。
          console.warn('[auth] 令牌刷新失败（保留登录态，等待下次重试）', error);
        }
      },
    }),
    {
      name: AUTH_STORAGE_KEY,
      storage: createJSONStorage(() => authStoreStorage),
      // 历史版本会往 localStorage 里写两类脏网关地址:空值(用户在登录页 / 连接面板
      // 清空输入框后未填回即离开),以及旧版同源推断把 dev server 端口(如 5180)当成
      // 网关地址。两者都会让 http 客户端把请求打到前端自身并被 SPA 兜底成 index.html,
      // 因此在 rehydrate 阶段就地修复(见 healPersistedGatewayUrl)。
      merge: (persistedState, currentState) => {
        const persisted = (persistedState ?? {}) as Partial<AuthState>;
        return {
          ...currentState,
          ...persisted,
          gatewayUrl: healPersistedGatewayUrl(persisted.gatewayUrl ?? currentState.gatewayUrl),
        };
      },
      partialize: (s) => ({
        accessToken: s.accessToken,
        refreshToken: s.refreshToken,
        tokenExpiresAt: s.tokenExpiresAt,
        email: s.email,
        gatewayUrl: s.gatewayUrl,
        webAccessEnabled: s.webAccessEnabled,
        webPort: s.webPort,
        webExposeLan: s.webExposeLan,
        customBaseUrl: s.customBaseUrl,
      }),
      onRehydrateStorage: () => (state, error) => {
        void error;
        // 冷启动时 rehydrate 出来的 access token 可能早已过期（页面关了一夜再打开）。
        // 旧实现要等首次请求吃回 401、或 60s 定时器到点才刷新，这中间首屏并发打出
        // 的十几条请求会全部 401。这里拿到登录态后立即补一次刷新；
        // acquireRefresh 是全局单飞，与随后的 401 被动刷新共享同一个 promise。
        if (!state) return;
        if (!state.refreshToken || state.tokenExpiresAt === null) return;
        if (state.tokenExpiresAt - Date.now() <= EARLY_REFRESH_WINDOW_MS) {
          void state.refreshAccessToken();
        }
      },
    },
  ),
);

/**
 * 定时巡检的基准间隔。
 *
 * 之前是一句裸 `setInterval(60_000)`：同一个浏览器的每个窗口都从**页面加载时刻**
 * 起算，几乎同相；而持久化下来的 `tokenExpiresAt` 本来就相同 —— 于是所有窗口会在
 * 同一秒进入「该刷新了」的分支，一起打出刷新请求（服务端只能靠宽限期缓存兜住，
 * 客户端还要多轮往返）。这里改成「递归 setTimeout + 抖动」，让各窗口的巡检相位
 * 逐渐散开；`acquireRefresh` 的跨窗口锁是第二道保险。
 */
const REFRESH_SWEEP_INTERVAL_MS = 60_000;

/**
 * 巡检间隔的抖动幅度（±15s）。
 *
 * 上限受 `EARLY_REFRESH_WINDOW_MS`（2 分钟）约束：提前量必须远小于提前刷新窗口，
 * 否则「抖动提前」+「网络慢」叠起来会吃掉全部余量。15s 对 120s 余量是安全的。
 */
const REFRESH_SWEEP_JITTER_MS = 15_000;

/**
 * 巡检一次：剩余有效期进窗就主动刷新。
 *
 * 用递归 `setTimeout` 而不是 `setInterval`，是为了让每次间隔都能带不同的抖动 ——
 * `setInterval` 的相位固定，抖动一次就永远是那个相位，多窗口仍会撞在一起。
 */
function runRefreshSweep(): void {
  const state = useAuthStore.getState();
  if (state.accessToken && state.refreshToken && state.tokenExpiresAt) {
    if (state.tokenExpiresAt - Date.now() < EARLY_REFRESH_WINDOW_MS) {
      void state.refreshAccessToken();
    }
  }
  scheduleRefreshSweep();
}

function scheduleRefreshSweep(): void {
  const jitter = Math.round((Math.random() * 2 - 1) * REFRESH_SWEEP_JITTER_MS);
  setTimeout(runRefreshSweep, REFRESH_SWEEP_INTERVAL_MS + jitter);
}

scheduleRefreshSweep();

/**
 * 跨窗口登录态同步：同一浏览器的其它窗口写入 `auth-store` 时，把新令牌采纳进
 * 本窗口内存。
 *
 * 这是多窗口共存的基础——各窗口内存互不相通，只有 localStorage 是共享的；不监听
 * 就意味着「A 刚刷的新令牌，B 完全不知道」，B 随后必然拿旧令牌吃 401。
 *
 * 只处理 `key` 命中的写入（`key === null` 是 `clear()`，不是登录态变更），
 * 且采纳路径不回写存储（见 `suppressPersistWrite`），因此不会在窗口之间来回触发。
 */
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== AUTH_STORAGE_KEY) return;
    adoptPersistedTokens();
  });
}
