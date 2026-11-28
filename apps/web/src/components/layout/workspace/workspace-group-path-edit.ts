/**
 * 工作区路径编辑（含其下会话迁移）的共享纯逻辑。
 *
 * 与 `workspace-group-deletion.ts` 同源设计：同一个「改工作区路径」语义要同时服务
 * 融合侧栏与经典侧栏，文案与「部分失败不改登记」的判定必须只有一份。
 *
 * 语义约定（改动前先想清楚）：
 *  - **先迁会话、后改登记**：任一会话迁移失败都**不**改 `savedWorkspaces`，否则登记
 *    指向新路径、旧会话仍绑在旧路径上，侧栏会分裂成「新路径空组 + 旧路径残留组」。
 *  - **逐条迁移而不是批量接口**：会话之间互不依赖，一次失败不该中断整批——用户要的
 *    是「尽量迁干净，并知道迁了几个」。
 *  - **「已经在新路径」算成功**：重复点击 / 两个标签页同时操作时，晚到的一方拿到
 *    「unchanged」响应，此时再算失败会让统计凭空多出失败项。
 *  - **别名跟着路径走**：别名是按「工作区身份」存的（localStorage），不搬的话用户
 *    给工作区起的名字会留在旧路径上、新路径回落到目录名。
 */

import { createSessionsClient } from '@openAwork/web-client';
import { readWorkspaceAlias, writeWorkspaceAlias } from '../../../utils/workspace-alias.js';

/** 一次工作区路径编辑的目标：分组身份 + 组内全部会话 id。 */
export interface WorkspaceGroupPathEditTarget {
  /** 工作区分组键（`getWorkspaceGroupKey` 的产物），用于渲染期去重与按钮禁用。 */
  groupKey: string;
  /** 当前工作区路径（编辑前）。 */
  workspacePath: string;
  /** 分组展示名（工作区末段名 / 别名），仅用于文案。 */
  workspaceLabel: string;
  /** 分组所属 SSH 连接 id；本地工作区为 `null`。 */
  sshConnectionId: string | null;
  /**
   * 组内**全部**会话 id（含子会话、跨搜索态的全量）。
   *
   * 与删除同一口径：搜索态下 `roots` 只剩命中项，拿它当迁移目标会「只迁了搜到的几条」，
   * 剩下的会话仍绑在旧路径，分组分裂。
   */
  sessionIds: readonly string[];
}

/** 一次路径编辑的执行结果。 */
export interface WorkspaceGroupPathEditOutcome {
  /** 成功迁移（含「本来就在新路径」）的会话数。 */
  successCount: number;
  /** 迁移失败的会话数。 */
  failedCount: number;
}

/** 迁移完成后展示给用户的提示。 */
export interface WorkspaceGroupPathEditNotice {
  message: string;
  tone: 'success' | 'warning';
  /** 警告类提示需要更长的阅读窗口；成功类用 toast 默认时长。 */
  durationMs?: number;
}

const PARTIAL_FAILURE_TOAST_DURATION_MS = 4200;

/**
 * 菜单里的编辑入口文案。
 *
 * 有会话时必须把数量写进文案：用户点下去之前要能预期「会有 N 个会话跟着迁移」，
 * 只写「编辑工作区路径」会让人以为只改个人登记、会话原地不动。
 */
export function formatWorkspaceGroupPathEditLabel(input: {
  workspacePath: string | null;
  sessionCount: number;
}): string {
  if (input.workspacePath === null || input.sessionCount === 0) {
    return '编辑工作区路径…';
  }
  return `编辑工作区路径（迁移 ${input.sessionCount} 个会话）…`;
}

/** 迁移完成后提示用户的一句话（成功 / 部分失败两种口径）。 */
export function formatWorkspaceGroupPathEditNotice(
  target: WorkspaceGroupPathEditTarget,
  nextPath: string,
  outcome: WorkspaceGroupPathEditOutcome,
): WorkspaceGroupPathEditNotice {
  const { successCount, failedCount } = outcome;
  const total = target.sessionIds.length;

  if (failedCount === 0) {
    if (total === 0) {
      return { message: `工作区路径已改为「${nextPath}」`, tone: 'success' };
    }
    return {
      message: `工作区路径已改为「${nextPath}」，已迁移 ${successCount} 个会话`,
      tone: 'success',
    };
  }

  return {
    message: `工作区「${target.workspaceLabel}」路径未改：已迁移 ${successCount} 个会话，${failedCount} 个失败。可再次编辑重试（已迁移的会话不会重复迁移）。`,
    tone: 'warning',
    durationMs: PARTIAL_FAILURE_TOAST_DURATION_MS,
  };
}

/**
 * 逐条迁移分组下的会话。
 *
 * 不并发：网关对同一会话的工作区改写带「首次绑定后不可变」校验与审计写入，多条并发
 * 只会让日志与失败判定互相缠绕，而这里本来就没有速度诉求（用户点一次「确认迁移」）。
 */
export async function editWorkspaceGroupSessions(
  target: Pick<WorkspaceGroupPathEditTarget, 'sessionIds'>,
  migrateSession: (sessionId: string) => Promise<boolean>,
): Promise<WorkspaceGroupPathEditOutcome> {
  let successCount = 0;
  let failedCount = 0;

  for (const sessionId of target.sessionIds) {
    const migrated = await migrateSession(sessionId);
    if (migrated) {
      successCount += 1;
    } else {
      failedCount += 1;
    }
  }

  return { successCount, failedCount };
}

/**
 * 把旧路径上的展示别名搬到新路径。
 *
 * 两条边界：
 *  - 旧路径没有别名 → 什么都不做（不要给新路径凭空写一个空串键）；
 *  - 新路径已有别名 → 保留它（用户可能已经为新目录起过名字，覆盖等于把那次命名吞掉）。
 */
export function moveWorkspaceAlias(input: {
  fromPath: string;
  fromConnectionId: string | null;
  toPath: string;
  toConnectionId: string | null;
}): void {
  const alias = readWorkspaceAlias(input.fromPath, input.fromConnectionId).trim();
  if (!alias) {
    return;
  }
  if (readWorkspaceAlias(input.toPath, input.toConnectionId).trim().length > 0) {
    return;
  }

  writeWorkspaceAlias(input.toPath, alias, input.toConnectionId);
  writeWorkspaceAlias(input.fromPath, '', input.fromConnectionId);
}

/**
 * 把单个会话迁移到新工作区路径。
 *
 * 两条分流不可合并：
 *  - **本地组**必须走 warp 接口且 `force=true` —— 服务端对已绑定工作区的会话默认
 *    返回 409（`isSessionWorkspaceRebindingAttempt`）；
 *  - **SSH 组**必须走 metadata PATCH —— 远端路径不受本地 roots 校验约束，且 warp
 *    接口会把 `sshConnectionId` 清掉、把会话退化成网关本机目录。
 *
 * 必须留在模块级：函数内含 try/catch，写进组件会让 React Compiler 放弃优化整个
 * 组件（与工作区删除同一手法）。失败只返回 false（由调用方汇总），不向上抛。
 */
export async function migrateSessionWorkspaceToPath(ctx: {
  gatewayUrl: string;
  token: string | null;
  sessionId: string;
  sshConnectionId: string | null;
  nextPath: string;
}): Promise<boolean> {
  if (!ctx.token) {
    return false;
  }
  try {
    const client = createSessionsClient(ctx.gatewayUrl);
    if (ctx.sshConnectionId) {
      await client.updateMetadata(ctx.token, ctx.sessionId, {
        workingDirectory: ctx.nextPath,
        sshConnectionId: ctx.sshConnectionId,
      });
    } else {
      await client.warpWorkspace(ctx.token, ctx.sessionId, {
        workingDirectory: ctx.nextPath,
        force: true,
      });
    }
    return true;
  } catch (error: unknown) {
    console.warn('迁移会话工作区失败', error);
    return false;
  }
}

/**
 * 「跑一次并保证收尾」的最小包装。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/finally`，写在组件 / hook 里会让
 * 整个函数（连同其依赖链）脱靶，与 `runWorkspaceDeletionOnce` 同一手法。
 */
export async function runWorkspacePathEditOnce<T>(ctx: {
  onFinally: () => void;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    return await ctx.run();
  } finally {
    ctx.onFinally();
  }
}
