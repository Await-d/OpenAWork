/**
 * 产物管理动作的纯逻辑：版本记录归一化 / 展示格式化、编辑表单构建与校验、
 * 以及动作错误文案（404 / 409 等状态给出明确提示）。
 */

import { clipArtifactPreviewText } from './artifact-preview';
import { parseArtifactTimestamp } from './session-artifacts';

export const ARTIFACT_TITLE_MAX_LENGTH = 200;
export const ARTIFACT_CONTENT_MAX_LENGTH = 500_000;
export const ARTIFACT_VERSION_PREVIEW_MAX_CHARS = 200;

export interface ArtifactEditForm {
  title: string;
  content: string;
}

export interface ArtifactEditFormErrors {
  title?: string;
  content?: string;
}

export interface ArtifactEditValidation {
  ok: boolean;
  errors: ArtifactEditFormErrors;
  normalized: ArtifactEditForm;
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

/** 编辑表单校验：标题 trim 后必填且 ≤200；内容 ≤500000（允许为空）。 */
export function validateArtifactEditForm(form: ArtifactEditForm): ArtifactEditValidation {
  const title = form.title.trim();
  const errors: ArtifactEditFormErrors = {};
  if (title.length === 0) {
    errors.title = '请输入产物标题';
  } else if (title.length > ARTIFACT_TITLE_MAX_LENGTH) {
    errors.title = `标题不能超过 ${ARTIFACT_TITLE_MAX_LENGTH} 个字符`;
  }
  if (form.content.length > ARTIFACT_CONTENT_MAX_LENGTH) {
    errors.content = `内容不能超过 ${ARTIFACT_CONTENT_MAX_LENGTH} 个字符`;
  }
  return {
    ok: Object.keys(errors).length === 0,
    errors,
    normalized: { title, content: form.content },
  };
}

/** 从 `GET /artifacts/:id` 返回的产物记录提取编辑表单初值。 */
export function buildArtifactEditDraft(
  artifact: unknown,
  options?: { fallbackTitle?: string },
): ArtifactEditForm | null {
  const record = asRecord(artifact);
  if (!record) {
    return null;
  }
  const content = record['content'];
  if (typeof content !== 'string') {
    return null;
  }
  const title = firstString(record['title'], record['name']) ?? options?.fallbackTitle ?? '';
  return { title, content };
}

export interface ArtifactVersionItem {
  id: string;
  label: string;
  versionNumber: number | null;
  title: string;
  contentPreview: string;
  createdAt: number;
  createdBy: string;
  createdByNote: string | null;
}

export interface ArtifactVersionsSnapshot {
  currentVersion: number | null;
  items: ArtifactVersionItem[];
}

function parseVersionNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

export function formatArtifactVersionLabel(
  versionNumber: number | null,
  versionId: string,
): string {
  if (versionNumber !== null && versionNumber > 0) {
    return `v${versionNumber}`;
  }
  const shortId = versionId.trim().slice(0, 8);
  return shortId ? `版本 ${shortId}` : '历史版本';
}

export function formatArtifactActor(actor: string | null | undefined): string {
  switch (actor) {
    case 'user':
      return '用户';
    case 'agent':
      return '智能体';
    case 'system':
      return '系统';
    default: {
      const trimmed = typeof actor === 'string' ? actor.trim() : '';
      return trimmed.length > 0 ? trimmed : '未知';
    }
  }
}

export function formatArtifactVersionTime(value: unknown, now: number = Date.now()): string {
  const timestamp = parseArtifactTimestamp(value);
  if (timestamp <= 0) {
    return '—';
  }
  const diff = now - timestamp;
  if (diff < 60_000) {
    return '刚刚';
  }
  if (diff < 3_600_000) {
    return `${Math.floor(diff / 60_000)} 分钟前`;
  }
  if (diff < 86_400_000) {
    return `${Math.floor(diff / 3_600_000)} 小时前`;
  }
  if (diff < 7 * 86_400_000) {
    return `${Math.floor(diff / 86_400_000)} 天前`;
  }
  const date = new Date(timestamp);
  const pad = (part: number): string => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function previewVersionContent(content: string): string {
  if (content.length === 0) {
    return '';
  }
  const clipped = clipArtifactPreviewText(content);
  const preview =
    clipped.text.length > ARTIFACT_VERSION_PREVIEW_MAX_CHARS
      ? clipped.text.slice(0, ARTIFACT_VERSION_PREVIEW_MAX_CHARS)
      : clipped.text;
  return clipped.truncated || preview.length < content.length ? `${preview}…` : preview;
}

export function normalizeArtifactVersion(
  raw: unknown,
  options?: { fallbackTitle?: string },
): ArtifactVersionItem | null {
  const record = asRecord(raw);
  if (!record) {
    return null;
  }
  const id = firstString(record['id'], record['versionId'], record['version_id']);
  if (!id) {
    return null;
  }
  const versionNumber = parseVersionNumber(
    record['versionNumber'] ?? record['version_number'] ?? record['version'],
  );
  const contentRaw = record['content'];
  const content = typeof contentRaw === 'string' ? contentRaw : '';
  return {
    id,
    label: formatArtifactVersionLabel(versionNumber, id),
    versionNumber,
    title: firstString(record['title'], record['name']) ?? options?.fallbackTitle ?? '未命名产物',
    contentPreview: previewVersionContent(content),
    createdAt: parseArtifactTimestamp(
      record['createdAt'] ?? record['created_at'] ?? record['updatedAt'] ?? record['updated_at'],
    ),
    createdBy: firstString(record['createdBy'], record['created_by']) ?? 'system',
    createdByNote: firstString(record['createdByNote'], record['created_by_note']),
  };
}

/**
 * 解析 `GET /artifacts/:id/versions` 响应：`artifact`（当前版本号）与 `versions`。
 * 版本按版本号倒序（缺失版本号时按时间倒序，再按原始顺序保持稳定）。
 */
export function extractArtifactVersions(
  response: unknown,
  options?: { fallbackTitle?: string },
): ArtifactVersionsSnapshot {
  const root = asRecord(response) ?? {};
  const artifact = asRecord(root['artifact']);
  const currentVersion = parseVersionNumber(artifact?.['version']);
  const rawVersions = Array.isArray(root['versions']) ? root['versions'] : [];
  const indexed = rawVersions
    .map((raw, index) => ({
      index,
      item: normalizeArtifactVersion(raw, options),
    }))
    .filter((entry): entry is { index: number; item: ArtifactVersionItem } => entry.item !== null);
  indexed.sort((left, right) => {
    const leftVersion = left.item.versionNumber;
    const rightVersion = right.item.versionNumber;
    if (leftVersion !== null && rightVersion !== null && leftVersion !== rightVersion) {
      return rightVersion - leftVersion;
    }
    if (left.item.createdAt !== right.item.createdAt) {
      return right.item.createdAt - left.item.createdAt;
    }
    return left.index - right.index;
  });
  return {
    currentVersion,
    items: indexed.map((entry) => entry.item),
  };
}

function readErrorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

/** 将动作失败统一成面向用户的文案；404 / 409 / 401 等给出明确解释。 */
export function describeArtifactActionError(error: unknown, actionLabel: string): string {
  const status = readErrorStatus(error);
  const message = error instanceof Error ? error.message.trim() : '';
  if (status === 404) {
    return message || `目标产物不存在或已被删除，无法${actionLabel}。`;
  }
  if (status === 409) {
    return message || `当前状态不允许${actionLabel}，请刷新后重试。`;
  }
  if (status === 401 || status === 403) {
    return message || `认证失效或无权${actionLabel}。`;
  }
  return message || `${actionLabel}失败，请稍后重试。`;
}
