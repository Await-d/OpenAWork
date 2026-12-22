import type { SessionFileDiffEntry, SessionFileReviewDecision } from '@openAwork/web-client';

export interface SessionReviewTarget {
  filePath: string;
  requestId: string;
}

export interface SessionReviewGroup {
  file: string;
  /** 按时间升序（最早在前）的原始记录。 */
  entries: readonly SessionFileDiffEntry[];
  /** 可提交审查决定的记录（排除 manual_revert 与缺少 requestId 的行），按时间升序。 */
  reviewableEntries: readonly SessionFileDiffEntry[];
  /** 接受该文件时要提交的记录（跳过已接受）。 */
  acceptTargets: readonly SessionReviewTarget[];
  /** 拒绝该文件时要逐条回滚的记录：按时间倒序，跳过已拒绝。 */
  rejectTargets: readonly SessionReviewTarget[];
  /** 可审查记录中尚未提交决定的数量。 */
  pendingCount: number;
  /** 真实修改次数（不含用户手动回滚记录）。 */
  editCount: number;
  /** 最早一条记录的 before 内容（includeText:true 时可用；缺失为 ''）。 */
  before: string;
  /** 最新一条记录的 after 内容（includeText:true 时可用；缺失为 ''）。 */
  after: string;
  /** 记录是否至少携带一个字符串型的 before / after（区分空文件与未下发文本）。 */
  hasText: boolean;
  status?: SessionFileDiffEntry['status'];
  /** 最近一条变更的增删行数（用于列表摘要，不做跨记录累计以免重复计数）。 */
  additions: number;
  deletions: number;
  /** 所有可审查记录决定一致时给出；存在待审查或混合决定时为 undefined。 */
  reviewStatus?: SessionFileReviewDecision;
  /** 可审查记录同时出现已接受与已拒绝（且没有待审查）。 */
  mixedReviewStatus: boolean;
}

export interface SessionReviewSummary {
  files: number;
  edits: number;
  additions: number;
  deletions: number;
  pendingFiles: number;
  acceptedFiles: number;
  rejectedFiles: number;
  actionableFiles: number;
}

export interface SessionReviewActionClient {
  reviewFileChange(
    token: string,
    sessionId: string,
    input: {
      requestId: string;
      filePath: string;
      decision: SessionFileReviewDecision;
      forceConflicts?: boolean;
    },
  ): Promise<unknown>;
}

export interface SessionReviewExecutionInput {
  token: string;
  sessionId: string;
  client: SessionReviewActionClient;
  groups: readonly SessionReviewGroup[];
  selectedFiles: ReadonlySet<string>;
  decision: SessionFileReviewDecision;
  forceConflicts?: boolean;
}

export interface SessionReviewExecutionResult {
  applied: SessionReviewTarget[];
  failed?: {
    target: SessionReviewTarget;
    error: unknown;
  };
}

function isReviewableEntry(entry: SessionFileDiffEntry): boolean {
  return Boolean(entry.requestId) && entry.sourceKind !== 'manual_revert';
}

function toTarget(entry: SessionFileDiffEntry): SessionReviewTarget | null {
  if (!entry.requestId) return null;
  return { filePath: entry.file, requestId: entry.requestId };
}

function resolveUniformReviewStatus(
  entries: readonly SessionFileDiffEntry[],
): SessionFileReviewDecision | undefined {
  if (entries.length === 0) return undefined;
  const statuses = new Set<SessionFileReviewDecision>();
  for (const entry of entries) {
    if (!entry.reviewStatus) return undefined;
    statuses.add(entry.reviewStatus);
  }
  if (statuses.size !== 1) return undefined;
  return [...statuses][0];
}

/**
 * 把同一文件的多次修改折叠为一条审阅项。
 *
 * 网关按创建时间倒序返回记录；这里反转成时间升序再计算审查状态。接受按时间
 * 升序提交；拒绝必须按时间倒序逐条回滚（磁盘内容需逐条匹配上一行的 after），
 * 否则第二条起必然冲突。manual_revert 是用户自己的回滚，不参与再次审查。
 */
export function groupSessionReviewFiles(
  files: readonly SessionFileDiffEntry[],
): SessionReviewGroup[] {
  const order: string[] = [];
  const buckets = new Map<string, SessionFileDiffEntry[]>();
  for (const entry of files ?? []) {
    if (!entry || typeof entry.file !== 'string' || entry.file.trim().length === 0) continue;
    const bucket = buckets.get(entry.file);
    if (bucket) {
      bucket.push(entry);
      continue;
    }
    buckets.set(entry.file, [entry]);
    order.push(entry.file);
  }

  return order.map((file) => {
    const newestFirst = buckets.get(file) ?? [];
    const entries = [...newestFirst].reverse();
    const reviewableEntries = entries.filter(isReviewableEntry);
    const earliest = entries[0];
    const latest = entries.at(-1) ?? newestFirst[0];
    const before = typeof earliest?.before === 'string' ? earliest.before : '';
    const after = typeof latest?.after === 'string' ? latest.after : '';
    const hasText = entries.some(
      (entry) => typeof entry.before === 'string' || typeof entry.after === 'string',
    );
    const reviewStatus = resolveUniformReviewStatus(reviewableEntries);
    const pendingCount = reviewableEntries.filter((entry) => !entry.reviewStatus).length;
    const mixedReviewStatus =
      reviewableEntries.length > 0 &&
      reviewStatus === undefined &&
      pendingCount === 0 &&
      reviewableEntries.some((entry) => entry.reviewStatus === 'accepted') &&
      reviewableEntries.some((entry) => entry.reviewStatus === 'rejected');

    return {
      file,
      entries,
      reviewableEntries,
      acceptTargets: reviewableEntries
        .filter((entry) => entry.reviewStatus !== 'accepted')
        .map(toTarget)
        .filter((target): target is SessionReviewTarget => target !== null),
      rejectTargets: [...reviewableEntries]
        .reverse()
        .filter((entry) => entry.reviewStatus !== 'rejected')
        .map(toTarget)
        .filter((target): target is SessionReviewTarget => target !== null),
      pendingCount,
      editCount: entries.filter((entry) => entry.sourceKind !== 'manual_revert').length,
      before,
      after,
      hasText,
      ...(latest?.status ? { status: latest.status } : {}),
      additions: latest?.additions ?? 0,
      deletions: latest?.deletions ?? 0,
      ...(reviewStatus ? { reviewStatus } : {}),
      mixedReviewStatus,
    };
  });
}

export function summarizeSessionReviewGroups(
  groups: readonly SessionReviewGroup[],
): SessionReviewSummary {
  let edits = 0;
  let additions = 0;
  let deletions = 0;
  let pendingFiles = 0;
  let acceptedFiles = 0;
  let rejectedFiles = 0;
  let actionableFiles = 0;
  for (const group of groups) {
    edits += group.editCount;
    additions += group.additions;
    deletions += group.deletions;
    if (group.pendingCount > 0 || group.mixedReviewStatus) pendingFiles += 1;
    if (group.reviewStatus === 'accepted') acceptedFiles += 1;
    if (group.reviewStatus === 'rejected') rejectedFiles += 1;
    if (group.acceptTargets.length > 0 || group.rejectTargets.length > 0) actionableFiles += 1;
  }
  return {
    files: groups.length,
    edits,
    additions,
    deletions,
    pendingFiles,
    acceptedFiles,
    rejectedFiles,
    actionableFiles,
  };
}

/** 按所选文件与决定生成有序提交目标。 */
export function collectSessionReviewTargets(
  groups: readonly SessionReviewGroup[],
  selectedFiles: ReadonlySet<string>,
  decision: SessionFileReviewDecision,
): SessionReviewTarget[] {
  const targets: SessionReviewTarget[] = [];
  for (const group of groups) {
    if (!selectedFiles.has(group.file)) continue;
    const groupTargets = decision === 'accepted' ? group.acceptTargets : group.rejectTargets;
    targets.push(...groupTargets);
  }
  return targets;
}

/**
 * 顺序提交审阅决定；遇到第一处失败立刻停止并返回已成功项，避免拒绝回滚顺序
 * 在失败后继续推进制造更多冲突。调用方应重新加载会话变更以与网关对齐。
 */
export async function executeSessionReviewDecision(
  input: SessionReviewExecutionInput,
): Promise<SessionReviewExecutionResult> {
  const targets = collectSessionReviewTargets(input.groups, input.selectedFiles, input.decision);
  const applied: SessionReviewTarget[] = [];
  for (const target of targets) {
    try {
      await input.client.reviewFileChange(input.token, input.sessionId, {
        requestId: target.requestId,
        filePath: target.filePath,
        decision: input.decision,
        ...(input.forceConflicts ? { forceConflicts: true } : {}),
      });
      applied.push(target);
    } catch (error) {
      return { applied, failed: { target, error } };
    }
  }
  return { applied };
}
