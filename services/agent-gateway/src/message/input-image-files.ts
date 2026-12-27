/**
 * 入站内联图片落盘（渠道图片 → 会话工作区原图文件）。
 *
 * ## 为什么需要
 *
 * 渠道（QQ / Telegram / Slack / 企业微信等）入站图片在 `channels/auto-reply.ts`
 * 的 `buildInputImageParts` 里转成 `input_image` + base64 data URL：没有
 * `artifactId`，也没有工作区文件。模型虽然能在多模态请求里看到像素内容，却拿不到
 * 「可读取 / 可复用」的原图路径——工具（read / 发送图片 / 发布素材等）无从下手，
 * 模型只能回答「看不到图片文件」。
 *
 * 本模块在**落库前**把这类内联图片按内容寻址写到会话工作区的
 * `.openAwork/user-input/image-<sha256前16>.<ext>`，并在 part 上记录 `filePath`；
 * `native-message-bridge` 再把路径提示附到模型消息里，模型即可直接用工具复用原图。
 *
 * ## 不变量
 *
 * 1. **只处理无 artifactId 的内联图片**：artifact 图片已有自己的文件与解析链路，
 *    不重复落盘。
 * 2. **写文件在 SQLite 事务之外**：与用户长输入落盘同口径（同步 `bun:sqlite` 抢锁
 *    期间整个事件循环停摆）。
 * 3. **失败一律回落**：SSH 远端工作区 / 会话不存在 / 写盘失败 → 原样返回 part，
 *    内联图片照旧进模型请求，绝不因落盘失败丢图。
 * 4. **幂等**：文件名按内容 SHA-256 寻址，同内容重复落盘覆盖同一路径。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InputImageContent, MessageContent } from '@openAwork/shared';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import {
  resolveOffloadWorkspaceRoot,
  USER_INPUT_FILE_DIR_RELATIVE,
} from '../session/user-input-file-offload.js';
import { MAX_INPUT_IMAGE_BYTES, MAX_INPUT_IMAGE_URL_LENGTH } from './input-image-content.js';

/** 与 `input-image-resolver.ts` 的 `parseInlineInputImage` 同口径的 data URL 形态。 */
const INLINE_IMAGE_DATA_URL_PATTERN =
  /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

const IMAGE_EXTENSION_BY_MEDIA_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** 由内容哈希推导相对工作区根的落盘路径（内容寻址 → 天然幂等）。 */
export function buildInputImageFileRelativePath(sha256: string, mediaType: string): string {
  const extension = IMAGE_EXTENSION_BY_MEDIA_TYPE[mediaType] ?? 'png';
  return `${USER_INPUT_FILE_DIR_RELATIVE}/image-${sha256.slice(0, 16)}.${extension}`;
}

function parseInlineImageDataUrl(imageUrl: string): { mediaType: string; buffer: Buffer } | null {
  if (imageUrl.length > MAX_INPUT_IMAGE_URL_LENGTH) return null;
  const match = INLINE_IMAGE_DATA_URL_PATTERN.exec(imageUrl);
  if (!match) return null;
  const mediaType = match[1];
  const encoded = match[2];
  if (!mediaType || !encoded || encoded.length % 4 !== 0) return null;
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const decodedBytes = (encoded.length / 4) * 3 - padding;
  if (decodedBytes <= 0 || decodedBytes > MAX_INPUT_IMAGE_BYTES) return null;
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_INPUT_IMAGE_BYTES) return null;
  return { mediaType, buffer };
}

function isMaterializableInputImage(part: MessageContent): part is InputImageContent {
  return (
    part.type === 'input_image' &&
    !part.filePath &&
    !part.artifactId &&
    typeof part.imageUrl === 'string' &&
    part.imageUrl.trim().length > 0
  );
}

/**
 * 把用户消息里「无 artifactId 的内联图片」落到会话工作区，并在 part 上挂 `filePath`。
 *
 * 没有任何 part 需要落盘（或全部失败 / 工作区不可用）时原样返回 `content`
 * （同一引用，调用方可用 `===` 判未变）。
 */
export function materializeInputImageFiles(input: {
  sessionId: string;
  userId: string;
  content: MessageContent[] | undefined;
}): MessageContent[] | undefined {
  if (!input.content || input.content.length === 0) return input.content;
  if (!input.content.some(isMaterializableInputImage)) return input.content;

  let workspaceRoot: string | null;
  try {
    workspaceRoot = resolveOffloadWorkspaceRoot(input.sessionId, input.userId);
  } catch (error) {
    logGatewayWarn('入站图片落盘：解析会话工作区失败，保持内联图片', {
      sessionId: input.sessionId,
      ...(error instanceof Error ? { message: error.message } : { error: String(error) }),
    });
    return input.content;
  }
  if (!workspaceRoot) return input.content;

  const imageDir = join(workspaceRoot, USER_INPUT_FILE_DIR_RELATIVE);
  try {
    mkdirSync(imageDir, { recursive: true });
  } catch (error) {
    logGatewayWarn('入站图片落盘：创建目录失败，保持内联图片', {
      sessionId: input.sessionId,
      workspaceRoot,
      ...(error instanceof Error ? { message: error.message } : { error: String(error) }),
    });
    return input.content;
  }

  let changed = false;
  const next = input.content.map((part) => {
    if (!isMaterializableInputImage(part)) return part;
    const parsed = parseInlineImageDataUrl(part.imageUrl?.trim() ?? '');
    if (!parsed) return part;
    try {
      const sha256 = createHash('sha256').update(parsed.buffer).digest('hex');
      const relativePath = buildInputImageFileRelativePath(sha256, parsed.mediaType);
      const absolutePath = join(workspaceRoot, relativePath);
      writeFileSync(absolutePath, parsed.buffer);
      changed = true;
      return { ...part, filePath: absolutePath } satisfies InputImageContent;
    } catch (error) {
      logGatewayWarn('入站图片落盘失败，保持内联图片', {
        sessionId: input.sessionId,
        workspaceRoot,
        ...(error instanceof Error ? { message: error.message } : { error: String(error) }),
      });
      return part;
    }
  });

  return changed ? next : input.content;
}
