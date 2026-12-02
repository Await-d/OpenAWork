import type {
  FileBackupRef,
  FileChangeGuaranteeLevel,
  FileChangeSourceKind,
  FileDiffContent,
  ModifiedFilesSummaryContent,
  ToolCallObservabilityAnnotation,
} from '@openAwork/shared';
import { SLIM_DIFF_TEXT_MAX_CHARS, truncateToSlimBudget } from '@openAwork/shared';
import { countLineChanges } from '../workspace/line-change-stats.js';

/**
 * 把工具输出里的 diff 归一成可持久化的 `FileDiffContent`。
 *
 * ## 为什么要在这里裁 `before` / `after`
 *
 * `before` / `after` 是**整个文件的全文**：一次 `workspace_reconcile` 能带 401 个
 * 文件、单条 part 到 15 MB（实测库里 `fileDiffs` 合计 900 MiB、
 * `modified_files_summary` 合计 232 MiB）。
 *
 * 但全文**永远传不到客户端**：`/recovery` 出口的 `slimMessagesForRecovery` 会把每个
 * 字符串叶子裁到 `SLIM_STRING_MAX_CHARS`（8000）并追加截断标记，而 `part_v2` 是它唯一
 * 的数据源。也就是说超出 8000 的部分是**只进不出**的死重量——它同时被
 * `rawContent`（对象）与 `content`（`JSON.stringify` 后的 UTF-16 字符串）各背一份，
 * 而 `ModifiedFilesSummaryCard` 只渲染文件名和 `+N / -N`，一个字节都不读。
 *
 * 完整内容另有通道：`GET /sessions/:id/file-changes?includeText=true` 从
 * `session_file_diffs` + 备份文件（`file-backups/`）读取，与本函数无关。
 * 备份在工具执行时（`workspace-tools.ts` 的 `beforeWriteBackup`）就已创建，
 * 早于这里，因此裁剪不会丢数据。
 *
 * 裁到与出口同一个预算，是为了让「库里的内容」与「客户端能拿到的内容」一致——
 * 否则库里的超长前缀只会让每次快照序列化都白跑一遍。
 */
export function traceFileDiffs(input: {
  clientRequestId: string;
  diffs: FileDiffContent[];
  guaranteeLevel?: FileChangeGuaranteeLevel;
  observability?: ToolCallObservabilityAnnotation;
  requestId: string;
  sourceKind?: FileChangeSourceKind;
  toolCallId: string;
  toolName: string;
}): FileDiffContent[] {
  return input.diffs.map((diff) => ({
    ...diff,
    before: truncateToSlimBudget(diff.before, SLIM_DIFF_TEXT_MAX_CHARS),
    after: truncateToSlimBudget(diff.after, SLIM_DIFF_TEXT_MAX_CHARS),
    clientRequestId: diff.clientRequestId ?? input.clientRequestId,
    requestId: diff.requestId ?? input.requestId,
    toolName: diff.toolName ?? input.toolName,
    toolCallId: diff.toolCallId ?? input.toolCallId,
    sourceKind: diff.sourceKind ?? input.sourceKind ?? 'structured_tool_diff',
    guaranteeLevel: diff.guaranteeLevel ?? input.guaranteeLevel ?? 'medium',
    observability: diff.observability ?? input.observability,
  }));
}

export function collectFileDiffsFromToolOutput(output: unknown): FileDiffContent[] {
  if (!output || typeof output !== 'object') {
    return [];
  }

  const record = output as Record<string, unknown>;
  const sources = [
    record['filediff'],
    ...(Array.isArray(record['diffs']) ? record['diffs'] : []),
    ...(Array.isArray(record['files']) ? record['files'] : []),
  ];

  return sources.flatMap((item) => toFileDiff(item));
}

export function mergeFileDiffs(
  current: Map<string, FileDiffContent>,
  nextDiffs: FileDiffContent[],
): void {
  nextDiffs.forEach((diff) => {
    current.set(diff.file, diff);
  });
}

/**
 * 构造「本轮修改了 N 个文件」的汇总卡片数据。
 *
 * ## 为什么 `files` 要剥掉 `before` / `after`
 *
 * 这里的 `files` 是**变更清单**，不是 diff 数据源。所有消费方都只读元数据：
 * - `ModifiedFilesSummaryCard` 只渲染文件名 / 状态 / `+N / -N`，且最多显示 6 条
 *   （`MAX_VISIBLE_FILES`），其余折叠成「另外还有 N 个文件变更未展开」；
 * - `affected-changes.ts` 只用 `file.file` 与 `file.clientRequestId` 反查请求键；
 * - 模型侧（`session-message-store` / `message-text-utils`）只读 `title` + `summary`。
 *
 * 而真实规模是「401 个文件 × 每个文件的完整前后文」= 单条 15 MB。即使按
 * `SLIM_STRING_MAX_CHARS` 裁过，401 × 8000 × 2 仍有 5 MiB —— 这些字节既传不出去
 * （`/recovery` 出口只发 8000/字段），也没人读。真正的 diff 渲染走的是
 * `tool_result.fileDiffs`（另有一条完整的按需通道 `/file-changes?includeText=true`）。
 *
 * ## 必须新建对象，不能就地改
 *
 * `mergeFileDiffs` 把 `traceFileDiffs` 的产物同时放进 `turnFileDiffs` 与
 * `tool_result.fileDiffs`，两者**共享同一批对象引用**。就地置空会把工具卡的
 * diff 一起清掉，因此这里逐项浅拷贝再剥离。
 */
export function buildModifiedFilesSummaryContent(
  fileDiffs: Map<string, FileDiffContent>,
): ModifiedFilesSummaryContent | null {
  if (fileDiffs.size === 0) {
    return null;
  }

  const files = Array.from(fileDiffs.values()).map((file) => ({
    ...file,
    // 清单只保留元数据：全文按需从 `/file-changes?includeText=true` 取。
    before: '',
    after: '',
  }));
  const sample = files
    .slice(0, 3)
    .map((file) => `${trimFilePath(file.file)} · +${file.additions} / -${file.deletions}`);

  return {
    type: 'modified_files_summary',
    title: `本轮修改了 ${files.length} 个文件`,
    summary: sample.join(' · '),
    files,
  };
}

function toFileDiff(value: unknown): FileDiffContent[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [];
  }

  const record = value as Record<string, unknown>;
  const file =
    readString(record['file']) ??
    readString(record['relativePath']) ??
    readString(record['movePath']) ??
    readString(record['filePath']) ??
    readString(record['path']);
  const before = typeof record['before'] === 'string' ? record['before'] : '';
  const after = typeof record['after'] === 'string' ? record['after'] : '';
  if (!file || (before.length === 0 && after.length === 0)) {
    return [];
  }

  // 缺任一数字时才算一次（多重集口径，见 `workspace/line-change-stats`）。
  const countedChanges =
    typeof record['additions'] === 'number' && typeof record['deletions'] === 'number'
      ? null
      : countLineChanges(before, after);
  const additions =
    typeof record['additions'] === 'number'
      ? record['additions']
      : (countedChanges?.additions ?? 0);
  const deletions =
    typeof record['deletions'] === 'number'
      ? record['deletions']
      : (countedChanges?.deletions ?? 0);
  const action = readString(record['action']);
  const status =
    record['status'] === 'added' ||
    record['status'] === 'deleted' ||
    record['status'] === 'modified'
      ? record['status']
      : action === 'add'
        ? 'added'
        : action === 'delete'
          ? 'deleted'
          : action === 'update' || action === 'move'
            ? 'modified'
            : undefined;

  return [
    {
      file,
      before,
      after,
      additions,
      deletions,
      status,
      clientRequestId: readString(record['clientRequestId']),
      requestId: readString(record['requestId']),
      toolName: readString(record['toolName']),
      toolCallId: readString(record['toolCallId']),
      sourceKind: isFileChangeSourceKind(record['sourceKind']) ? record['sourceKind'] : undefined,
      guaranteeLevel: isFileChangeGuaranteeLevel(record['guaranteeLevel'])
        ? record['guaranteeLevel']
        : undefined,
      backupBeforeRef: parseFileBackupRef(record['backupBeforeRef']),
      backupAfterRef: parseFileBackupRef(record['backupAfterRef']),
      observability: parseToolCallObservability(record['observability']),
    },
  ];
}

function parseToolCallObservability(value: unknown): ToolCallObservabilityAnnotation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const parsed: ToolCallObservabilityAnnotation = {};
  if (typeof record['presentedToolName'] === 'string') {
    parsed.presentedToolName = record['presentedToolName'];
  }
  if (typeof record['canonicalToolName'] === 'string') {
    parsed.canonicalToolName = record['canonicalToolName'];
  }
  if (typeof record['adapterVersion'] === 'string') {
    parsed.adapterVersion = record['adapterVersion'];
  }

  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseFileBackupRef(value: unknown): FileBackupRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  if (typeof record['backupId'] !== 'string') {
    return undefined;
  }
  if (
    record['kind'] !== 'before_write' &&
    record['kind'] !== 'after_write' &&
    record['kind'] !== 'snapshot_base'
  ) {
    return undefined;
  }

  return {
    backupId: record['backupId'],
    kind: record['kind'],
    storagePath: readString(record['storagePath']),
    artifactId: readString(record['artifactId']),
    contentHash: readString(record['contentHash']),
  };
}

function isFileChangeSourceKind(value: unknown): value is FileChangeSourceKind {
  return (
    value === 'structured_tool_diff' ||
    value === 'session_snapshot' ||
    value === 'restore_replay' ||
    value === 'workspace_reconcile' ||
    value === 'manual_revert'
  );
}

function isFileChangeGuaranteeLevel(value: unknown): value is FileChangeGuaranteeLevel {
  return value === 'strong' || value === 'medium' || value === 'weak';
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function trimFilePath(value: string): string {
  const parts = value.split('/').filter(Boolean);
  return parts.slice(-2).join('/') || value;
}
