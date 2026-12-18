import { useSyncExternalStore } from 'react';

export type BrowserOpenMode = 'newTab' | 'currentTab';
interface BrowserOpenRequest {
  readonly url: string;
  readonly mode: BrowserOpenMode;
}

// 仅在本次运行中保留动作；URL 持久化不能表达重复打开或新标签语义。
// key 是浏览器预览的**会话作用域**（resolveBrowserPreviewScopeKey），不同会话
// 互不消费对方的打开请求。
const pending = new Map<string, BrowserOpenRequest>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestBrowserOpen(scopeKey: string, url: string, mode: BrowserOpenMode): void {
  pending.set(scopeKey, { url, mode });
  for (const listener of listeners) listener();
}

export function useBrowserOpenRequest(scopeKey: string | null | undefined) {
  return useSyncExternalStore(subscribe, () => (scopeKey ? pending.get(scopeKey) : undefined));
}

/** 同步认领，StrictMode effect 重放 / 其他实例不能再次执行。 */
export function consumeBrowserOpenRequest(scopeKey: string, request: BrowserOpenRequest): boolean {
  if (pending.get(scopeKey) !== request) return false;
  pending.delete(scopeKey);
  return true;
}
