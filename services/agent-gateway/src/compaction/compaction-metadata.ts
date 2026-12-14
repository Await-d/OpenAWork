export type CompactionTrigger = 'automatic' | 'manual';

/**
 * 被折叠（未进入摘要正文）的消息指针。
 *
 * 为什么必须有：零 LLM 回退路径按字段硬截断（userGoals 3 条 / assistantProgress 4 条），
 * 丢弃的内容此前**没有任何指针**——`coveredUntilMessageId` 只给区间，无法定点取回。
 * 这违反「不得引入不可回溯的信息丢失」，所以把被折叠项的 messageId 一并落库。
 */
export interface CompactionDroppedRef {
  readonly field: 'userGoals' | 'assistantProgress';
  readonly messageIds: string[];
}

export interface CompactionSummaryFields {
  assistantProgress: string[];
  /** 被折叠项的可回溯指针；无折叠时省略。 */
  droppedRefs?: CompactionDroppedRef[];
  filesReferenced: string[];
  latestUserRequest?: string;
  toolActivity: string[];
  userGoals: string[];
}

export interface PersistedCompactionMemory {
  assistantProgress: string[];
  compactionCount: number;
  coveredUntilMessageId: string;
  /** 跨轮累积的被折叠指针（去重、有界），供定点回溯。 */
  droppedRefs?: CompactionDroppedRef[];
  filesReferenced: string[];
  lastCompactionSignature?: string;
  lastTrigger: CompactionTrigger;
  latestUserRequest?: string;
  schemaVersion: 1;
  summarizedMessages: number;
  toolActivity: string[];
  updatedAt: number;
  userGoals: string[];
}

export interface CompactionMetadataInput {
  omittedMessages?: number;
  persistedMemory?: PersistedCompactionMemory;
  recentMessagesKept?: number;
  signature?: string;
  summary: string;
  trigger: CompactionTrigger;
}

export interface PersistedCompactionMemoryMergeInput {
  coveredUntilMessageId: string;
  fields: CompactionSummaryFields;
  newlySummarizedMessages: number;
  signature?: string;
  trigger: CompactionTrigger;
}

export function mergeCompactionMetadata(
  metadataJson: string,
  input: CompactionMetadataInput,
): Record<string, unknown> {
  const base = parseMetadata(metadataJson);
  return {
    ...base,
    lastCompactionAt: Date.now(),
    lastCompactionSummary: input.summary,
    lastCompactionTrigger: input.trigger,
    ...(typeof input.omittedMessages === 'number'
      ? { lastCompactionOmittedMessages: input.omittedMessages }
      : {}),
    ...(typeof input.recentMessagesKept === 'number'
      ? { lastCompactionRecentMessages: input.recentMessagesKept }
      : {}),
    ...(typeof input.signature === 'string' && input.signature.length > 0
      ? { lastCompactionSignature: input.signature }
      : {}),
    ...(input.persistedMemory ? { compactionMemory: input.persistedMemory } : {}),
  };
}

export function readPersistedCompactionMemory(
  metadataJson: string,
): PersistedCompactionMemory | null {
  const metadata = parseMetadata(metadataJson);
  return parsePersistedCompactionMemory(metadata['compactionMemory']);
}

export function readLastCompactionLlmSummary(metadataJson: string): string | undefined {
  const metadata = parseMetadata(metadataJson);
  const summary = metadata['lastCompactionLlmSummary'];
  return typeof summary === 'string' && summary.trim().length > 0 ? summary : undefined;
}

/**
 * 最近一次**成功**压缩的落库时间（epoch ms）。
 *
 * 由 `mergeCompactionMetadata` 在提交成功时写入，失败路径不写 —— 失败后的等待
 * 归 `nextAutoCompactionAt` 的退避策略管，两者语义不同、不可混用：
 *
 * - `lastCompactionAt`：**成功之后**的冷却锚点，用于压制「压完两轮又压」。
 * - `nextAutoCompactionAt`：**失败之后**的退避终点，用于避开重复失败。
 *
 * 零 LLM 投影路径（`compaction-projection.ts` / `session-memory-compact.ts`）也会写它，
 * 这是有意的：它们同样释放了窗口空间，同样应当计入冷却。
 */
export function readLastCompactionAt(metadataJson: string): number | undefined {
  const metadata = parseMetadata(metadataJson);
  const lastAt = metadata['lastCompactionAt'];
  return typeof lastAt === 'number' && Number.isFinite(lastAt) && lastAt > 0 ? lastAt : undefined;
}

/** 每个字段最多保留多少条被折叠指针（跨轮累积的有界上限）。 */
const MAX_DROPPED_REFS_PER_FIELD = 12;

/**
 * 合并被折叠指针：按字段去重、保序、有界。
 *
 * 只保留最近 `MAX_DROPPED_REFS_PER_FIELD` 条：越早的折叠项越可能已经不再相关，
 * 而指针本身会占用上下文预算。
 */
function mergeDroppedRefs(
  existing: CompactionDroppedRef[] | undefined,
  incoming: CompactionDroppedRef[] | undefined,
): CompactionDroppedRef[] {
  const byField = new Map<'userGoals' | 'assistantProgress', string[]>();
  for (const ref of [...(existing ?? []), ...(incoming ?? [])]) {
    const ids = byField.get(ref.field) ?? [];
    for (const id of ref.messageIds) {
      if (!ids.includes(id)) ids.push(id);
    }
    byField.set(ref.field, ids);
  }
  return [...byField.entries()]
    .filter(([, ids]) => ids.length > 0)
    .map(([field, ids]) => ({ field, messageIds: ids.slice(-MAX_DROPPED_REFS_PER_FIELD) }));
}

function readDroppedRefs(value: unknown): CompactionDroppedRef[] {
  if (!Array.isArray(value)) return [];
  const refs: CompactionDroppedRef[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const field = record['field'];
    if (field !== 'userGoals' && field !== 'assistantProgress') continue;
    const messageIds = readStringArray(record['messageIds'], MAX_DROPPED_REFS_PER_FIELD);
    if (messageIds.length > 0) refs.push({ field, messageIds });
  }
  return refs;
}

function renderDroppedRefs(refs: readonly CompactionDroppedRef[] | undefined): string[] {
  if (!refs || refs.length === 0) return [];
  return [
    '',
    'Folded items (retrievable by message id):',
    ...refs.map((ref) => `- ${ref.field}: ${ref.messageIds.join(', ')}`),
  ];
}

export function mergePersistedCompactionMemory(
  existing: PersistedCompactionMemory | null,
  input: PersistedCompactionMemoryMergeInput,
): PersistedCompactionMemory {
  const newlySummarizedMessages = Math.max(0, input.newlySummarizedMessages);

  return {
    schemaVersion: 1,
    coveredUntilMessageId: input.coveredUntilMessageId,
    updatedAt: Date.now(),
    compactionCount:
      (existing?.compactionCount ?? 0) + (newlySummarizedMessages > 0 || !existing ? 1 : 0),
    summarizedMessages: (existing?.summarizedMessages ?? 0) + newlySummarizedMessages,
    lastTrigger: input.trigger,
    ...(typeof input.signature === 'string' && input.signature.length > 0
      ? { lastCompactionSignature: input.signature }
      : existing?.lastCompactionSignature
        ? { lastCompactionSignature: existing.lastCompactionSignature }
        : {}),
    userGoals: mergeUniqueStrings(existing?.userGoals, input.fields.userGoals, 4),
    assistantProgress: mergeUniqueStrings(
      existing?.assistantProgress,
      input.fields.assistantProgress,
      6,
    ),
    toolActivity: mergeUniqueStrings(existing?.toolActivity, input.fields.toolActivity, 6),
    filesReferenced: mergeUniqueStrings(existing?.filesReferenced, input.fields.filesReferenced, 8),
    latestUserRequest: input.fields.latestUserRequest ?? existing?.latestUserRequest,
    ...(mergeDroppedRefs(existing?.droppedRefs, input.fields.droppedRefs).length > 0
      ? { droppedRefs: mergeDroppedRefs(existing?.droppedRefs, input.fields.droppedRefs) }
      : {}),
  };
}

export function renderPersistedCompactionMemory(input: {
  memory: PersistedCompactionMemory;
  omittedMessages: number;
  recentMessagesKept: number;
  trigger: CompactionTrigger;
}): string {
  return [
    `Durable session compaction memory (${input.trigger} compaction).`,
    `- Current omitted messages represented: ${input.omittedMessages}`,
    `- Recent verbatim messages kept: ${input.recentMessagesKept}`,
    `- Total compaction passes: ${input.memory.compactionCount}`,
    `- Cumulative summarized messages: ${input.memory.summarizedMessages}`,
    `- Covered until message id: ${input.memory.coveredUntilMessageId}`,
    '',
    formatSummarySection('User goals', input.memory.userGoals),
    '',
    formatSummarySection('Assistant progress and decisions', input.memory.assistantProgress),
    '',
    formatSummarySection('Tool activity', input.memory.toolActivity),
    '',
    formatSummarySection('Files referenced', input.memory.filesReferenced),
    ...renderDroppedRefs(input.memory.droppedRefs),
    '',
    formatSummarySection(
      'Latest summarized user request',
      input.memory.latestUserRequest ? [input.memory.latestUserRequest] : [],
    ),
  ]
    .join('\n')
    .trim();
}

function parseMetadata(metadataJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return {};
  }

  return {};
}

export function parsePersistedCompactionMemory(value: unknown): PersistedCompactionMemory | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const coveredUntilMessageId =
    typeof record['coveredUntilMessageId'] === 'string' ? record['coveredUntilMessageId'] : null;
  if (!coveredUntilMessageId) {
    return null;
  }

  return {
    schemaVersion: 1,
    coveredUntilMessageId,
    updatedAt: typeof record['updatedAt'] === 'number' ? record['updatedAt'] : Date.now(),
    compactionCount: typeof record['compactionCount'] === 'number' ? record['compactionCount'] : 0,
    summarizedMessages:
      typeof record['summarizedMessages'] === 'number' ? record['summarizedMessages'] : 0,
    lastTrigger: record['lastTrigger'] === 'manual' ? 'manual' : 'automatic',
    lastCompactionSignature:
      typeof record['lastCompactionSignature'] === 'string'
        ? record['lastCompactionSignature']
        : undefined,
    userGoals: readStringArray(record['userGoals'], 4),
    assistantProgress: readStringArray(record['assistantProgress'], 6),
    toolActivity: readStringArray(record['toolActivity'], 6),
    filesReferenced: readStringArray(record['filesReferenced'], 8),
    droppedRefs: readDroppedRefs(record['droppedRefs']),
    latestUserRequest:
      typeof record['latestUserRequest'] === 'string' ? record['latestUserRequest'] : undefined,
  };
}

function readStringArray(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return mergeUniqueStrings(
    undefined,
    value.filter((item): item is string => typeof item === 'string'),
    limit,
  );
}

function mergeUniqueStrings(
  base: string[] | undefined,
  incoming: string[],
  limit: number,
): string[] {
  const merged = [...(base ?? []), ...incoming]
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const deduped: string[] = [];
  for (let index = merged.length - 1; index >= 0; index -= 1) {
    const value = merged[index];
    if (!value || deduped.includes(value)) {
      continue;
    }
    deduped.unshift(value);
    if (deduped.length >= limit) {
      break;
    }
  }
  return deduped;
}

function formatSummarySection(title: string, lines: string[]): string {
  if (lines.length === 0) {
    return `${title}:\n- None recorded.`;
  }
  return `${title}:\n${lines.map((line) => `- ${line}`).join('\n')}`;
}
