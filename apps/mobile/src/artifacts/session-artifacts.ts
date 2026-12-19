export interface SessionArtifactRecord {
  createdAt: number;
  id: string;
  mimeType?: string;
  name: string;
  sizeBytes: number;
  type: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

function parseTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function normalizeSessionArtifact(raw: unknown): SessionArtifactRecord | null {
  const record = asRecord(raw);
  if (!record) {
    return null;
  }
  const id = firstString(record['id']);
  if (!id) {
    return null;
  }
  const mimeType = firstString(record['mimeType']);
  const sizeRaw = record['sizeBytes'] ?? record['size'];
  const sizeBytes =
    typeof sizeRaw === 'number' && Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : 0;
  return {
    createdAt: parseTimestamp(record['createdAt'] ?? record['created_at'] ?? record['updatedAt']),
    id,
    ...(mimeType ? { mimeType } : {}),
    name: firstString(record['title'], record['name'], record['fileName']) ?? '未命名产物',
    sizeBytes,
    type: firstString(record['type']) ?? 'file',
  };
}

/**
 * 会话产物接口同时返回 `artifacts`（磁盘上传附件）与 `contentArtifacts`（内容型产物，
 * 例如生成图片）。移动端两处都要合并展示，否则上传附件与生成图片会各自缺失。
 */
export function extractSessionArtifacts(response: unknown): SessionArtifactRecord[] {
  const root = asRecord(response) ?? {};
  const merged = new Map<string, SessionArtifactRecord>();

  for (const list of [root['artifacts'], root['contentArtifacts']]) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const item of list) {
      const normalized = normalizeSessionArtifact(item);
      if (!normalized) {
        continue;
      }
      const existing = merged.get(normalized.id);
      if (!existing) {
        merged.set(normalized.id, normalized);
        continue;
      }
      const mimeType = existing.mimeType ?? normalized.mimeType;
      merged.set(normalized.id, {
        createdAt: Math.max(existing.createdAt, normalized.createdAt),
        id: normalized.id,
        ...(mimeType ? { mimeType } : {}),
        name: existing.name !== '未命名产物' ? existing.name : normalized.name,
        sizeBytes: existing.sizeBytes > 0 ? existing.sizeBytes : normalized.sizeBytes,
        type: existing.type !== 'file' ? existing.type : normalized.type,
      });
    }
  }

  return [...merged.values()].sort((left, right) => right.createdAt - left.createdAt);
}
