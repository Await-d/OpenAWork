/**
 * 团队「文件变更 / 源代码管理」tab 的访问作用域解析。
 *
 * 团队页同时承载「本地会话（owner）」与「共享会话（shared）」两种上下文，
 * 两者的文件变更读取端点与能力集不同：
 *   - owner：走会话自有 file-changes 端点，拥有完整审查能力（TEAM_OWNER_REVIEW_CAPABILITIES）。
 *   - shared：走共享只读端点，能力由共享权限（view / comment / operate）推导。
 *
 * 本模块只做纯派生，不依赖 React / 网络，方便在视图层与测试中复用。
 */

import type { SharedSessionPermission } from '@openAwork/web-client';

export type TeamChangeAccess =
  | { readonly kind: 'owner' }
  | { readonly kind: 'shared'; readonly permission: SharedSessionPermission };

export interface TeamChangeScope {
  readonly sessionId: string | null;
  readonly workspacePath: string | null;
  readonly access: TeamChangeAccess;
}

export interface ResolveTeamChangeScopeInput {
  readonly selectedTeamId: string;
  readonly isSharedSession: boolean;
  readonly sharedPermission: SharedSessionPermission | null;
  readonly sharedWorkspacePath: string | null;
  readonly sessionWorkspacePath: string | null;
  readonly fallbackWorkspacePath: string | null;
}

export function resolveTeamChangeScope(input: ResolveTeamChangeScopeInput): TeamChangeScope {
  const selectedTeamId = input.selectedTeamId.trim();
  if (selectedTeamId.length === 0) {
    return { sessionId: null, workspacePath: null, access: { kind: 'owner' } };
  }

  if (input.isSharedSession) {
    return {
      sessionId: selectedTeamId,
      workspacePath: input.sharedWorkspacePath ?? input.fallbackWorkspacePath,
      access: { kind: 'shared', permission: input.sharedPermission ?? 'view' },
    };
  }

  return {
    sessionId: selectedTeamId,
    workspacePath: input.sessionWorkspacePath ?? input.fallbackWorkspacePath,
    access: { kind: 'owner' },
  };
}
