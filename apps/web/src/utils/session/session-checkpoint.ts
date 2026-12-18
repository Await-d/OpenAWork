import type {
  SessionCheckpointFramePhase,
  SessionCheckpointFrameValue,
} from '@openAwork/web-client';

export const SESSION_CHECKPOINT_PHASE_LABELS: Record<SessionCheckpointFramePhase, string> = {
  blocked: '受阻',
  completed: '已完成',
  'in-progress': '进行中',
  'in-review': '待审查',
  todo: '待开始',
};

const SESSION_CHECKPOINT_PHASES: ReadonlySet<string> = new Set<SessionCheckpointFramePhase>([
  'todo',
  'in-progress',
  'in-review',
  'completed',
  'blocked',
]);

export function isSessionCheckpointPhase(value: unknown): value is SessionCheckpointFramePhase {
  return typeof value === 'string' && SESSION_CHECKPOINT_PHASES.has(value);
}

export function parseSessionCheckpointValue(
  checkpoint: unknown,
): SessionCheckpointFrameValue | null {
  if (typeof checkpoint !== 'object' || checkpoint === null || Array.isArray(checkpoint)) {
    return null;
  }
  const record = checkpoint as Record<string, unknown>;
  if (
    !isSessionCheckpointPhase(record['phase']) ||
    typeof record['note'] !== 'string' ||
    typeof record['updatedAt'] !== 'number' ||
    (record['updatedBy'] !== 'agent' && record['updatedBy'] !== 'user')
  ) {
    return null;
  }
  return {
    phase: record['phase'],
    note: record['note'],
    ...(typeof record['nextStep'] === 'string' ? { nextStep: record['nextStep'] } : {}),
    ...(typeof record['blockedReason'] === 'string'
      ? { blockedReason: record['blockedReason'] }
      : {}),
    updatedAt: record['updatedAt'],
    updatedBy: record['updatedBy'],
  };
}

/**
 * 从 `sessions.metadata_json` 解析 checkpoint。
 *
 * 形状不符（历史脏数据 / 手动改库）一律按「没有 checkpoint」处理，不让一个坏字段
 * 把整个会话列表打进错误边界。
 */
export function parseSessionCheckpointMetadata(
  metadataJson: string | null | undefined,
): SessionCheckpointFrameValue | null {
  if (!metadataJson) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadataJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parseSessionCheckpointValue((parsed as Record<string, unknown>)['checkpoint']);
}

export function formatSessionCheckpointPhase(phase: SessionCheckpointFramePhase): string {
  return SESSION_CHECKPOINT_PHASE_LABELS[phase];
}
