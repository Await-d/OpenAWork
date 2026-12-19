export type AttachmentSourceTab = 'all' | 'audio' | 'files' | 'images';

export type AttachmentAssetType = 'audio' | 'code' | 'file' | 'image';

export interface AttachmentAssetFilterInput {
  name: string;
  type: AttachmentAssetType;
}

const CODE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'swift',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'cs',
  'rb',
  'php',
  'sh',
  'bash',
  'zsh',
  'sql',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'xml',
  'css',
  'scss',
  'less',
  'html',
  'vue',
  'md',
  'mdx',
  'txt',
]);

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'opus', 'caf']);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/**
 * 用网关返回的 type、mimeType 与文件名后缀综合判断附件类别。
 * 网关对上传附件的 `type` 经常只有 `file`，必须靠 mimeType / 后缀补出 image/audio/code。
 */
export function inferAttachmentAssetType(
  rawType: string,
  name: string,
  mimeType?: string,
): AttachmentAssetType {
  const normalizedType = rawType.toLowerCase();
  const normalizedMime = mimeType?.toLowerCase() ?? '';
  if (normalizedType === 'image' || normalizedMime.startsWith('image/')) return 'image';
  if (normalizedType === 'audio' || normalizedMime.startsWith('audio/')) return 'audio';
  const ext = extensionOf(name);
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (normalizedType === 'code' || CODE_EXTENSIONS.has(ext)) return 'code';
  return 'file';
}

/**
 * 附件页来源 Tab 的真实过滤：全部显示所有素材；图片/语音按类型切分；
 * 文件同时包含普通文档与代码类附件。搜索关键词与 Tab 同时生效。
 */
export function filterAttachmentAssets<T extends AttachmentAssetFilterInput>(
  assets: T[],
  input: { search: string; tab: AttachmentSourceTab },
): T[] {
  const query = input.search.trim().toLowerCase();
  return assets.filter((asset) => {
    if (input.tab === 'images' && asset.type !== 'image') return false;
    if (input.tab === 'audio' && asset.type !== 'audio') return false;
    if (input.tab === 'files' && asset.type !== 'file' && asset.type !== 'code') return false;
    return query.length === 0 || asset.name.toLowerCase().includes(query);
  });
}

export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
