/**
 * Plugin UI extension routes.
 *
 *   GET /plugins/ui                        → 聚合投影（只含激活成功的插件）
 *   GET /plugins/:installId/assets/*path   → 插件素材字节流
 *
 * 安全边界（与 `.agentdocs/workflow/261202-插件UI扩展能力实施方案.md` 一致）：
 *   - 素材只能来自**已注册**（= 已激活）插件的安装目录；
 *   - `realpath` 之后必须仍在插件根内（防 `..` 与符号链接逃逸）；
 *   - 扩展名白名单 + `nosniff`，杜绝「素材被当脚本执行」；
 *   - 单文件大小上限，防一次请求打满内存。
 *
 * 缓存策略刻意用 `no-cache` + ETag 而不是 `immutable`：重装同 installId
 * 的插件时 URL 不变，`immutable` 会让浏览器永远用旧素材。
 */

import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../infra/error-response.js';
import { requireAuth } from '../infra/auth.js';
import { parseParams } from '../infra/parse-request.js';
import { UI_OVERLAY_ASSET_EXTENSIONS } from '../plugin/manifest.js';
import { buildUiOverlayProjection, getUiOverlayRegistration } from '../plugin/ui-registry.js';

/** 单文件上限。桌宠素材（webm / 精灵图）远小于这个量级。 */
export const UI_ASSET_MAX_BYTES = 8 * 1024 * 1024;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
};

const assetParamsSchema = z.object({
  installId: z.string().trim().min(1).max(64),
  '*': z.string().min(1).max(512),
});

/** Reject anything that is not a whitelisted asset path. */
function resolveMimeType(path: string): string | null {
  const extension = extname(path).toLowerCase();
  if (!(UI_OVERLAY_ASSET_EXTENSIONS as readonly string[]).includes(extension)) return null;
  return MIME_BY_EXTENSION[extension] ?? null;
}

export async function pluginUiRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/plugins/ui',
    { onRequest: [requireAuth] },
    async (_request: FastifyRequest, _reply: FastifyReply) => ({
      overlays: buildUiOverlayProjection(),
    }),
  );

  app.get(
    '/plugins/:installId/assets/*',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = parseParams(assetParamsSchema, request.params);
      const registration = getUiOverlayRegistration(params.installId);
      if (registration === undefined) {
        throw ApiError.notFound('Plugin asset not found.');
      }

      const relativePath = params['*'];
      if (relativePath.includes('\0')) {
        throw ApiError.notFound('Plugin asset not found.');
      }
      const mimeType = resolveMimeType(relativePath);
      if (mimeType === null) {
        throw ApiError.notFound('Plugin asset not found.');
      }

      // `realpath` on both sides: a symlink inside the plugin directory must
      // not be able to read files outside it.
      let rootReal: string;
      let fileReal: string;
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        rootReal = await realpath(registration.installDir);
        fileReal = await realpath(resolve(rootReal, relativePath));
        if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) {
          throw ApiError.notFound('Plugin asset not found.');
        }
        info = await stat(fileReal);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw ApiError.notFound('Plugin asset not found.');
      }

      if (!info.isFile()) {
        throw ApiError.notFound('Plugin asset not found.');
      }
      if (info.size > UI_ASSET_MAX_BYTES) {
        // 413 没有对应的 ApiErrorName 枚举值；用 BadRequest 保持响应格式统一。
        throw new ApiError(413, 'BadRequest', `Plugin asset exceeds ${UI_ASSET_MAX_BYTES} bytes.`);
      }

      const etag = `W/"${info.mtimeMs.toString(36)}-${info.size.toString(36)}"`;
      if (request.headers['if-none-match'] === etag) {
        return reply.code(304).send();
      }

      return reply
        .code(200)
        .header('content-type', mimeType)
        .header('content-length', String(info.size))
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-cache')
        .header('etag', etag)
        .send(createReadStream(fileReal));
    },
  );
}
