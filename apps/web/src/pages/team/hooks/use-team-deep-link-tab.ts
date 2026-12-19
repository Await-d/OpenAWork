import { useEffect } from 'react';
import type { MiddleTabKey } from '../runtime/tabs/MiddleTabRouter.js';
import { parseMiddleTabKey } from '../runtime/tabs/team-page-v2-tabs.js';

/** 深链 `tab` 参数的处理结果：是否应用到当前会话、是否从 URL 清理。 */
export interface TeamDeepLinkTabResolution {
  readonly tab: MiddleTabKey | null;
  readonly clearParam: boolean;
}

export interface ResolveTeamDeepLinkTabInput {
  readonly requestedTab: string | null;
  readonly requestedSessionId: string | null;
  readonly selectedTeamId: string;
}

/**
 * 解析团队页 URL 上的 `tab` 深链。
 *
 * - 会话尚未选中或 URL 指向的是另一个会话时只等待，不碰当前会话的 tab 记忆；
 * - 等到 `selectedTeamId` 与 URL 中的 `sessionId` 对齐后才应用并清理参数；
 * - 非法 tab 值同样清理，避免陈旧参数在后续导航中反复出现。
 */
export function resolveTeamDeepLinkTab(
  input: ResolveTeamDeepLinkTabInput,
): TeamDeepLinkTabResolution {
  if (!input.selectedTeamId || !input.requestedTab?.trim()) {
    return { tab: null, clearParam: false };
  }
  if (input.requestedSessionId && input.requestedSessionId !== input.selectedTeamId) {
    return { tab: null, clearParam: false };
  }
  return {
    tab: parseMiddleTabKey(input.requestedTab),
    clearParam: true,
  };
}

export interface UseTeamDeepLinkTabInput {
  readonly searchParams: URLSearchParams;
  readonly setSearchParams: (
    nextInit: URLSearchParams,
    navigateOptions?: { readonly replace?: boolean },
  ) => void;
  readonly selectedTeamId: string;
  readonly setMiddleTab: (next: MiddleTabKey) => void;
}

/** 把首页卡片的 `?tab=` 深链落到会话视图记忆；应用一次后从 URL 移除。 */
export function useTeamDeepLinkTab({
  searchParams,
  setSearchParams,
  selectedTeamId,
  setMiddleTab,
}: UseTeamDeepLinkTabInput): void {
  const requestedTab = searchParams.get('tab');
  const requestedSessionId = searchParams.get('sessionId');

  useEffect(() => {
    const resolution = resolveTeamDeepLinkTab({
      requestedTab,
      requestedSessionId,
      selectedTeamId,
    });
    if (!resolution.clearParam) {
      return;
    }
    if (resolution.tab) {
      setMiddleTab(resolution.tab);
    }
    const nextSearchParams = new URLSearchParams(searchParams);
    nextSearchParams.delete('tab');
    setSearchParams(nextSearchParams, { replace: true });
  }, [
    requestedSessionId,
    requestedTab,
    searchParams,
    selectedTeamId,
    setMiddleTab,
    setSearchParams,
  ]);
}
