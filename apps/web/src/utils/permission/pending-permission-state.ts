import type { PendingPermissionRequest } from '@openAwork/web-client';
import { findFirstPendingPermission } from '@openAwork/web-client';

export interface SessionPendingPermissionState extends Pick<
  PendingPermissionRequest,
  | 'requestId'
  | 'toolName'
  | 'scope'
  | 'reason'
  | 'riskLevel'
  | 'previewAction'
  /** 待执行内容原文（仅 `run_code` / PTC）：弹窗渲染成代码块。 */
  | 'codePreview'
  | 'always'
  | 'alwaysGroups'
> {
  targetSessionId: string;
  /** Resolved session title — filled in asynchronously after the event arrives. */
  sessionTitle?: string;
}

export function toSessionPendingPermissionStateFromRequest(
  request: PendingPermissionRequest | null,
): SessionPendingPermissionState | null {
  if (!request) {
    return null;
  }

  return {
    previewAction: request.previewAction,
    // 代码原文必须跟着传递：`previewAction` 只有一句概括，审批人看不到要批准的代码。
    ...(request.codePreview ? { codePreview: request.codePreview } : {}),
    reason: request.reason,
    requestId: request.requestId,
    riskLevel: request.riskLevel,
    scope: request.scope,
    targetSessionId: request.sessionId,
    toolName: request.toolName,
    ...(request.always && request.always.length > 0 ? { always: request.always } : {}),
    // 逐段分组必须跟随传递：弹窗靠它把多语句命令的「同子命令 / 同类指令」两档
    // 渲染成「每段各放宽一步」的整组 pattern。丢了它就退回扇平候选，
    // 多语句命令会因此只能按完整命令授权（详见 categorizeAlwaysPatterns）。
    ...(request.alwaysGroups && request.alwaysGroups.length > 0
      ? { alwaysGroups: request.alwaysGroups }
      : {}),
  };
}

export function toSessionPendingPermissionState(
  pendingPermissions: PendingPermissionRequest[],
): SessionPendingPermissionState | null {
  return toSessionPendingPermissionStateFromRequest(findFirstPendingPermission(pendingPermissions));
}

/**
 * 把同一会话的**全部**待审批权限请求转成前端状态列表（按服务端返回顺序）。
 *
 * 批量工具（`batch` / `run_code`）或一轮里的多个工具调用会同时创建多条
 * pending 权限请求；只取第一条（`toSessionPendingPermissionState`）会让弹窗
 * 逐个出现——前一个批准后又弹出下一个，看起来像重复展示。浮窗消费完整列表，
 * 把同批请求合并到一个弹窗里处理。
 */
export function toSessionPendingPermissionStates(
  pendingPermissions: PendingPermissionRequest[],
): SessionPendingPermissionState[] {
  const states: SessionPendingPermissionState[] = [];
  for (const request of pendingPermissions) {
    if (request.status !== 'pending') {
      continue;
    }
    const state = toSessionPendingPermissionStateFromRequest(request);
    if (state) {
      states.push(state);
    }
  }
  return states;
}

/**
 * 「这条工具输出代表正在等待用户响应」的判定。
 *
 * 已知问题（收口待做，需逐条核验消费者用例后再动）：这份关键词表用 `includes` 全串匹配，
 * 有两个硬伤——① 真失败 `Failed to create permission request: invalid scope` 含
 * `permission request` 字样，会被误判成「正在等待审批」而不标红；② 分不出交互类型。
 * 正确方向是委托 `@openAwork/shared-ui` 的 `isPendingInteractionNoticeOutput`（按网关
 * 已知文案结构精确匹配），但该函数目前不覆盖本表里“等待权限/审批/回答/确认：…”这类
 * 本地化形态，直接替换会打破 `copied-tool-card` 与批次卡的历史会话判定。
 */
export const PENDING_PERMISSION_OUTPUT_MARKERS = [
  'waiting for approval',
  'requires approval',
  'permission request',
  'waiting for answer',
  'waiting for confirmation',
  '等待权限',
  '等待审批',
  '等待回答',
  '等待确认',
] as const;

export function looksLikePendingPermissionOutput(output: unknown): boolean {
  const serialized =
    typeof output === 'string'
      ? output
      : (() => {
          if (output === undefined || output === null) return '';
          try {
            return JSON.stringify(output) ?? '';
          } catch {
            return String(output);
          }
        })();
  const normalized = serialized.trim().toLowerCase();
  if (normalized.length === 0) return false;
  return PENDING_PERMISSION_OUTPUT_MARKERS.some((marker) => normalized.includes(marker));
}
