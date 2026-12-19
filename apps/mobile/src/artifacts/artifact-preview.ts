/** 产物预览的纯逻辑：决定预览方式、抽取文本内容、限制展示长度。 */

export type ArtifactPreviewKind = 'image' | 'text' | 'unsupported';

/** 文本预览最多展示的字符数，避免超长源码 / HTML 卡住 RN 文本布局。 */
export const ARTIFACT_TEXT_PREVIEW_MAX_CHARS = 20_000;

export function resolveArtifactPreviewKind(type: string): ArtifactPreviewKind {
  if (type === 'image') {
    return 'image';
  }
  if (type === 'code' || type === 'html') {
    return 'text';
  }
  return 'unsupported';
}

/** `GET /artifacts/:id` 返回的 artifact 记录里读取 `content` 字符串。 */
export function extractArtifactContent(artifact: unknown): string | null {
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
    return null;
  }
  const content = (artifact as Record<string, unknown>)['content'];
  return typeof content === 'string' ? content : null;
}

export function clipArtifactPreviewText(content: string): { text: string; truncated: boolean } {
  if (content.length <= ARTIFACT_TEXT_PREVIEW_MAX_CHARS) {
    return { text: content, truncated: false };
  }
  return {
    text: content.slice(0, ARTIFACT_TEXT_PREVIEW_MAX_CHARS),
    truncated: true,
  };
}
