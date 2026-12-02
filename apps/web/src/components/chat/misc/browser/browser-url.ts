/**
 * 内置浏览器地址工具：用户手输规范化 + 实时引擎可导航地址判定。
 *
 * 这里有**两种**输入语境，规范化策略不同，不能合并：
 *
 * - 预览宿主空态的地址输入（`normalizeBrowserPreviewInput`）：语义是「打开这个预览
 *   地址」，没有搜索这回事，无 scheme 一律补 `http://`；
 * - 浏览器地址栏（`resolveBrowserAddressInput`）：语义是「浏览器地址栏」，既要能打开
 *   地址，也要能搜索。**判定顺序必须是「先地址、后搜索」**——地址栏最常见的输入是
 *   本地 dev server（`localhost:5173` / `127.0.0.1:3000` / `192.168.1.10:8080`），
 *   把它们当搜索词会直接把用户送去搜索引擎，现场表现就是「输入什么都被重定向」。
 */

import { DEFAULT_URL } from './browser-storage.js';

/**
 * 可交给网关侧实时引擎导航的地址：只接受显式 http(s)。
 *
 * 占位页（`about:blank`）不需要「主动导航」；但从真实页面回落到占位页时（关掉
 * 最后一个标签 / 清空预览），调用方仍要显式下发一次空白页导航，让远端卸载旧页面
 * ——否则 Chromium 会留在旧页面持续产帧。引擎画面与 Tauri 采集导航同步
 * （`useBrowserLiveNavigation`）共用这一份判定，避免两处漂移。
 */
export const NAVIGABLE_URL_PATTERN = /^https?:\/\//i;

/** 显式 scheme（`http://` / `https://` / `file://` / `chrome://` …）。 */
const EXPLICIT_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

/** IPv6 字面量（`[::1]` / `[fe80::1]`），可带端口。 */
const IPV6_HOST_PORT_PATTERN = /^\[[0-9a-f:.]+\](?::\d+)?$/i;
/** IPv4 字面量，可带端口。 */
const IPV4_HOST_PORT_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/;
/** `localhost`，可带端口。 */
const LOCALHOST_HOST_PORT_PATTERN = /^localhost(?::\d+)?$/i;
/** 域名（至少一个点），可带端口。 */
const DOMAIN_HOST_PORT_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?$/i;
/** 裸主机名 + 端口：`web:3000` / `my-service:8080`（compose / k8s 服务名常见形态）。 */
const BARE_HOST_PORT_PATTERN = /^[a-z0-9-]+:\d+$/i;

/** 搜索出口：与改动前一致，避免用户既有习惯被改掉。 */
const SEARCH_URL_PREFIX = 'https://www.bing.com/search?q=';

/** 取 `host[:port]`：路径 / 查询 / 片段之前的部分。 */
function hostPortOf(value: string): string {
  const end = value.search(/[/?#]/);
  return end < 0 ? value : value.slice(0, end);
}

/**
 * 输入是否「像地址」而不是搜索词。
 *
 * 判据刻意保守：只有主机段可识别（localhost / IP / 域名 / 裸主机+端口）且**不含
 * 空白**时才算地址。搜索短语几乎总带空格（`react hooks`、`how to deploy`），而合法
 * 地址不带空格——用这一条把两类输入干净地分开，不必维护关键词黑名单。
 */
export function looksLikeBrowserAddress(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (EXPLICIT_SCHEME_PATTERN.test(trimmed)) return true;
  if (/\s/.test(trimmed)) return false;
  const hostPort = hostPortOf(trimmed);
  if (hostPort.length === 0) return false;
  return (
    IPV6_HOST_PORT_PATTERN.test(hostPort) ||
    IPV4_HOST_PORT_PATTERN.test(hostPort) ||
    LOCALHOST_HOST_PORT_PATTERN.test(hostPort) ||
    DOMAIN_HOST_PORT_PATTERN.test(hostPort) ||
    BARE_HOST_PORT_PATTERN.test(hostPort)
  );
}

/**
 * 无 scheme 地址该补哪个 scheme。
 *
 * 带显式端口的、本机的、内网 IP 的一律 `http`：预览的典型目标是 dev server / 自建
 * 服务，这些端口上通常没有 TLS，补 `https` 会直接连不上（且自签证书在预览里更麻烦）。
 * 只有「公开域名 + 无端口」按 `https` 处理，与改动前保持一致。
 */
function inferScheme(value: string): 'http' | 'https' {
  const hostPort = hostPortOf(value);
  const host = hostPort.replace(/:\d+$/, '').toLowerCase();
  if (/:\d+$/.test(hostPort)) return 'http';
  if (host === 'localhost' || host === '0.0.0.0' || host === '[::1]' || host === '::1') {
    return 'http';
  }
  if (IPV4_HOST_PORT_PATTERN.test(host) || IPV6_HOST_PORT_PATTERN.test(host)) return 'http';
  return 'https';
}

export type BrowserAddressInput =
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'search'; readonly url: string };

/**
 * 浏览器地址栏的输入解析：先按地址判定，不像地址才当搜索词。
 *
 * 返回 `kind` 让调用方能区分「用户想打开一个地址」还是「用户想搜索」——目前地址栏
 * 两者都直接导航，但把语义留出来，后续要给搜索做特殊展示时不必再改函数签名。
 */
export function resolveBrowserAddressInput(raw: string): BrowserAddressInput {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: 'url', url: DEFAULT_URL };
  }
  if (EXPLICIT_SCHEME_PATTERN.test(trimmed)) {
    return { kind: 'url', url: trimmed };
  }
  if (!looksLikeBrowserAddress(trimmed)) {
    return { kind: 'search', url: `${SEARCH_URL_PREFIX}${encodeURIComponent(trimmed)}` };
  }
  return { kind: 'url', url: `${inferScheme(trimmed)}://${trimmed}` };
}

/**
 * 用户手输地址的规范化：无 scheme 时补 `http://`，空输入返回 null（调用方不写
 * store）。内置浏览器面板与工作区预览空态共用同一份实现，避免两处漂移。
 *
 * 这里**不做**搜索回落：预览空态的语义就是「打开这个预览地址」。
 */
export function normalizeBrowserPreviewInput(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}
