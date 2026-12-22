import { normalizeMobileGatewayUrl } from '../store/mobile-gateway-defaults';

/** 未登录时允许停留的首次连接 / 登录路由（含其子路由）。 */
const PUBLIC_AUTH_ROUTE_PREFIXES = ['/login', '/connection', '/onboarding'] as const;

export interface AuthGuardState {
  accessToken: string | null;
  authLoading: boolean;
  hasCheckedOnboarding: boolean;
  pathname: string;
}

/** 判断当前路由是否为无需 token 的首次连接 / 登录路由。 */
export function isPublicAuthRoute(pathname: string): boolean {
  const normalized = pathname.trim();
  if (!normalized.startsWith('/')) return false;
  return PUBLIC_AUTH_ROUTE_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/**
 * 全局认证守卫是否应跳转到登录页。
 *
 * 必须等待 SecureStore 恢复完成（`authLoading === false`），否则冷启动时
 * 短暂的 `accessToken === null` 会把已登录用户误送到登录页。
 */
export function shouldRedirectToLogin(state: AuthGuardState): boolean {
  if (!state.hasCheckedOnboarding || state.authLoading) return false;
  if (state.accessToken) return false;
  return !isPublicAuthRoute(state.pathname);
}

/**
 * 解析登录页使用的 Gateway 地址：优先已保存地址，缺失或非法时回退默认值。
 * 保证自定义网关退出登录后，登录页不会退回默认 localhost。
 */
export function resolveLoginGatewayUrl(gatewayUrl: string, fallbackUrl: string): string {
  try {
    return normalizeMobileGatewayUrl(gatewayUrl);
  } catch {
    try {
      return normalizeMobileGatewayUrl(fallbackUrl);
    } catch {
      return fallbackUrl.trim();
    }
  }
}
