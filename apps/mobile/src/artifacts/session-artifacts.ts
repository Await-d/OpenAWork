export type SessionArtifactKind = 'upload' | 'content';

export interface SessionArtifactRecord {
  createdAt: number;
  id: string;
  kind: SessionArtifactKind;
  mimeType?: string;
  name: string;
  sessionId?: string;
  sizeBytes: number;
  type: string;
  version?: number;
}

export interface NormalizeSessionArtifactOptions {
  kind?: SessionArtifactKind;
  sessionId?: string;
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

export function parseArtifactTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function parseKind(value: unknown): SessionArtifactKind | null {
  return value === 'upload' || value === 'content' ? value : null;
}

function inferKind(record: Record<string, unknown>): SessionArtifactKind {
  const explicit = parseKind(record['kind']);
  if (explicit) {
    return explicit;
  }
  if (
    typeof record['content'] === 'string' ||
    typeof record['version'] === 'number' ||
    typeof record['parentVersionId'] === 'string' ||
    typeof record['title'] === 'string'
  ) {
    return 'content';
  }
  return 'upload';
}

function parseVersion(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export function normalizeSessionArtifact(
  raw: unknown,
  options?: NormalizeSessionArtifactOptions,
): SessionArtifactRecord | null {
  const record = asRecord(raw);
  if (!record) {
    return null;
  }
  const id = firstString(record['id']);
  if (!id) {
    return null;
  }
  const mimeType = firstString(record['mimeType'], record['mime_type']);
  const sessionId = firstString(options?.sessionId, record['sessionId'], record['session_id']);
  const sizeRaw = record['sizeBytes'] ?? record['size_bytes'] ?? record['size'];
  const sizeBytes =
    typeof sizeRaw === 'number' && Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : 0;
  const version = parseVersion(record['version']);
  return {
    createdAt: parseArtifactTimestamp(
      record['createdAt'] ?? record['created_at'] ?? record['updatedAt'] ?? record['updated_at'],
    ),
    id,
    kind: options?.kind ?? inferKind(record),
    ...(mimeType ? { mimeType } : {}),
    name: firstString(record['title'], record['name'], record['fileName']) ?? '未命名产物',
    ...(sessionId ? { sessionId } : {}),
    sizeBytes,
    type: firstString(record['type']) ?? 'file',
    ...(version !== undefined ? { version } : {}),
  };
}

/**
 * 会话产物接口同时返回 `artifacts`（磁盘上传附件）与 `contentArtifacts`（内容型产物，
 * 例如生成图片）。移动端两处都要合并展示，否则上传附件与生成图片会各自缺失。
 *
 * 每条记录保留 `kind`（决定可用的管理动作：内容型可编辑 / 版本 / 删除，上传附件只能
 * 按会话删除）与 `sessionId`（多会话聚合列表里删除上传附件需要原始会话 id）。
 */
export function extractSessionArtifacts(
  response: unknown,
  options?: { sessionId?: string },
): SessionArtifactRecord[] {
  const root = asRecord(response) ?? {};
  const merged = new Map<string, SessionArtifactRecord>();
  const sources: Array<{ key: string; kind: SessionArtifactKind }> = [
    { key: 'artifacts', kind: 'upload' },
    { key: 'contentArtifacts', kind: 'content' },
  ];

  for (const source of sources) {
    const list = root[source.key];
    if (!Array.isArray(list)) {
      continue;
    }
    for (const item of list) {
      const normalized = normalizeSessionArtifact(item, {
        kind: source.kind,
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      });
      if (!normalized) {
        continue;
      }
      const existing = merged.get(normalized.id);
      if (!existing) {
        merged.set(normalized.id, normalized);
        continue;
      }
      const mimeType = existing.mimeType ?? normalized.mimeType;
      const sessionId = existing.sessionId ?? normalized.sessionId;
      const version =
        (existing.version ?? 0) >= (normalized.version ?? 0)
          ? existing.version
          : normalized.version;
      merged.set(normalized.id, {
        createdAt: Math.max(existing.createdAt, normalized.createdAt),
        id: normalized.id,
        // 同时存在于两张表时按内容型产物管理（删除 / 更新走 `/artifacts/:id`）。
        kind: existing.kind === 'content' || normalized.kind === 'content' ? 'content' : 'upload',
        ...(mimeType ? { mimeType } : {}),
        name: existing.name !== '未命名产物' ? existing.name : normalized.name,
        ...(sessionId ? { sessionId } : {}),
        sizeBytes: existing.sizeBytes > 0 ? existing.sizeBytes : normalized.sizeBytes,
        type: existing.type !== 'file' ? existing.type : normalized.type,
        ...(version !== undefined ? { version } : {}),
      });
    }
  }

  return [...merged.values()].sort((left, right) => right.createdAt - left.createdAt);
}

/** 删除成功后从列表移除目标项（返回新数组，不改原数组）。 */
export function filterArtifactsAfterDelete(
  artifacts: SessionArtifactRecord[],
  artifactId: string,
): SessionArtifactRecord[] {
  return artifacts.filter((artifact) => artifact.id !== artifactId);
}

/**
 * 更新 / 恢复成功后用服务端返回的产物记录替换列表项。
 *
 * 服务端返回的更新记录可能只带变更字段（或缺少 `sizeBytes` / `createdAt` 等），
 * 因此缺失字段沿用原记录的 `kind` / `sessionId` / 时间 / 大小 / 类型 / 版本号。
 */
export function replaceSessionArtifact(
  artifacts: SessionArtifactRecord[],
  rawUpdated: unknown,
): SessionArtifactRecord[] {
  const record = asRecord(rawUpdated);
  if (!record) {
    return artifacts;
  }
  const id = firstString(record['id']);
  if (!id) {
    return artifacts;
  }
  const index = artifacts.findIndex((artifact) => artifact.id === id);
  const existing = index >= 0 ? artifacts[index] : null;
  const normalized = normalizeSessionArtifact(record, {
    ...(existing ? { kind: existing.kind, sessionId: existing.sessionId } : {}),
  });
  if (!normalized) {
    return artifacts;
  }
  const mimeType = normalized.mimeType ?? existing?.mimeType;
  const sessionId = normalized.sessionId ?? existing?.sessionId;
  const version = normalized.version ?? existing?.version;
  const merged: SessionArtifactRecord = {
    createdAt: normalized.createdAt > 0 ? normalized.createdAt : (existing?.createdAt ?? 0),
    id: normalized.id,
    kind: existing?.kind ?? normalized.kind,
    ...(mimeType ? { mimeType } : {}),
    name: normalized.name !== '未命名产物' ? normalized.name : (existing?.name ?? normalized.name),
    ...(sessionId ? { sessionId } : {}),
    sizeBytes: normalized.sizeBytes > 0 ? normalized.sizeBytes : (existing?.sizeBytes ?? 0),
    type: normalized.type !== 'file' ? normalized.type : (existing?.type ?? normalized.type),
    ...(version !== undefined ? { version } : {}),
  };
  if (index >= 0) {
    const next = artifacts.slice();
    next[index] = merged;
    return next;
  }
  return [merged, ...artifacts].sort((left, right) => right.createdAt - left.createdAt);
}
