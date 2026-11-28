/**
 * 工作区分组删除的共享纯逻辑：删除目标、串行删除流程、结果文案。
 *
 * 为什么单独成模块：同一个「删除工作区（含其下会话）」语义要同时服务三个入口——
 * 融合侧栏右键菜单、经典侧栏右键菜单、会话管理页。文案与「部分失败不回滚工作区」
 * 的判定必须只有一份：三处各写一遍，迟早会出现「同一个失败在两处给不同结论」。
 *
 * 语义约定（三条入口共用，改动前先确认想清楚了）：
 *  - **先删会话、后摘工作区**：任一会话删除失败都**不**摘除工作区，否则侧栏里会剩下
 *    一个「什么都没删掉、但工作区消失了」的孤儿分组（会话还在，只能靠路径重新聚出来）。
 *  - **逐条删除而不是批量接口**：网关的 `DELETE /sessions/:id` 会级联删除子会话，
 *    一次失败不该中断整批——用户要的是「尽量删干净，并知道删了几个」。
 *  - **「已经不存在」算成功**：父会话级联删除后，列表里排在后面的子会话会拿到
 *    「已删除」响应，此时再算失败会让统计凭空多出失败项。
 */

import { UNBOUND_WORKSPACE_LABEL } from '../../../utils/session/session-grouping.js';

/** 一次工作区删除操作的目标：分组身份 + 组内全部会话 id。 */
export interface WorkspaceGroupDeletionTarget {
  /** 工作区分组键（`getWorkspaceGroupKey` 的产物），用于渲染期去重与按钮禁用。 */
  groupKey: string;
  /** 分组关联的工作区路径；`null` 表示未绑定工作区的「会话」分组。 */
  workspacePath: string | null;
  /** 分组展示名（工作区末段名 / 别名），仅用于文案。 */
  workspaceLabel: string;
  /**
   * 组内**全部**会话 id（含子会话、跨搜索态的全量）。
   *
   * 必须取未过滤集合：搜索态下 `roots` 只剩命中项，拿它当删除目标会被理解成
   * 「删除工作区只删搜到的几条」——剩下的会话仍在，工作区分组也就删不掉。
   */
  sessionIds: readonly string[];
  /** 分组所属 SSH 连接 id；本地工作区为 `null`。摘除工作区时必须带上。 */
  sshConnectionId: string | null;
}

/** 一次工作区删除的执行结果。 */
export interface WorkspaceGroupDeletionOutcome {
  /** 成功删除（含「本来就不存在」）的会话数。 */
  successCount: number;
  /** 删除失败的会话数。 */
  failedCount: number;
}

/** 删除完成后展示给用户的提示。 */
export interface WorkspaceGroupDeletionNotice {
  message: string;
  tone: 'success' | 'warning';
  /** 警告类提示需要更长的阅读窗口；成功类用 toast 默认时长。 */
  durationMs?: number;
}

const PARTIAL_FAILURE_TOAST_DURATION_MS = 4200;

export function isUnboundWorkspaceGroup(
  target: Pick<WorkspaceGroupDeletionTarget, 'workspacePath'>,
): boolean {
  return target.workspacePath === null;
}

/**
 * 右键菜单里的删除入口文案。
 *
 * 三种形态必须区分开：有会话的工作区是「连同会话一起删」，没有会话的工作区只是
 * 「从列表里移除」，未绑定分组没有工作区可摘、只有会话可删。把三者写成同一句
 * 「移除工作区」，用户点下去之前根本不知道会话会不会跟着没。
 */
export function formatWorkspaceGroupDeleteLabel(input: {
  workspacePath: string | null;
  workspaceLabel: string;
  sessionCount: number;
}): string {
  const { workspacePath, workspaceLabel, sessionCount } = input;
  if (workspacePath === null) {
    return `删除${UNBOUND_WORKSPACE_LABEL}分组（${sessionCount} 个）`;
  }
  if (sessionCount > 0) {
    return `删除工作区及 ${sessionCount} 个会话`;
  }
  return `移除工作区「${workspaceLabel}」`;
}

/** 删除完成后提示用户的一句话（成功 / 部分失败两种口径）。 */
export function formatWorkspaceGroupDeletionNotice(
  target: WorkspaceGroupDeletionTarget,
  outcome: WorkspaceGroupDeletionOutcome,
): WorkspaceGroupDeletionNotice {
  const { successCount, failedCount } = outcome;
  const total = target.sessionIds.length;
  const unbound = isUnboundWorkspaceGroup(target);
  const groupLabel = unbound ? UNBOUND_WORKSPACE_LABEL : `工作区「${target.workspaceLabel}」`;

  if (failedCount === 0) {
    if (total === 0) {
      return { message: `已移除工作区「${target.workspaceLabel}」`, tone: 'success' };
    }
    return {
      message: unbound
        ? `已删除${UNBOUND_WORKSPACE_LABEL}分组中的 ${successCount} 个会话`
        : `已删除工作区「${target.workspaceLabel}」及 ${successCount} 个会话`,
      tone: 'success',
    };
  }

  return {
    message: `${groupLabel}删除未完成：已删除 ${successCount} 个会话，${failedCount} 个失败${
      unbound ? '。' : '，工作区未移除。'
    }`,
    tone: 'warning',
    durationMs: PARTIAL_FAILURE_TOAST_DURATION_MS,
  };
}

/**
 * 逐条删除分组下的会话。
 *
 * 不并发：网关对同一会话树有级联删除与后台磁盘清理，多条并发只会让「已删除」与
 * 「清理中」的判定互相打架，而这里本来就没有速度诉求（用户点一次「删除」）。
 */
export async function deleteWorkspaceGroupSessions(
  target: Pick<WorkspaceGroupDeletionTarget, 'sessionIds'>,
  deleteSession: (sessionId: string) => Promise<boolean>,
): Promise<WorkspaceGroupDeletionOutcome> {
  let successCount = 0;
  let failedCount = 0;

  for (const sessionId of target.sessionIds) {
    const deleted = await deleteSession(sessionId);
    if (deleted) {
      successCount += 1;
    } else {
      failedCount += 1;
    }
  }

  return { successCount, failedCount };
}

/**
 * 「跑一次并保证收尾」的最小包装。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/finally`，写在组件 / hook 里会让
 * 整个函数（连同其依赖链）脱靶，这里刻意照搬仓库既有的 `runSessionsActionOnce` 手法。
 */
export async function runWorkspaceDeletionOnce<T>(ctx: {
  onFinally: () => void;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    return await ctx.run();
  } finally {
    ctx.onFinally();
  }
}
