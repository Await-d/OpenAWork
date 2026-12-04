import type { InputImageContent } from '@openAwork/shared';
import type { RunArtifact } from '@openAwork/artifacts';
import { readFileSync, statSync } from 'node:fs';
import { hasCompleteImageStructure, sniffImageMediaType } from '../media/image-signature.js';
import { MAX_INPUT_IMAGE_BYTES, MAX_INPUT_IMAGE_URL_LENGTH } from './input-image-content.js';
import { resolveGatewayArtifactsIndexPath } from '../infra/storage-paths.js';

export function resolveSessionInputImage(
  sessionId: string,
  item: InputImageContent,
): InputImageContent {
  if (item.imageUrl || !item.artifactId) return item;
  try {
    const artifacts = JSON.parse(
      readFileSync(resolveGatewayArtifactsIndexPath(), 'utf-8'),
    ) as RunArtifact[];
    const artifact = artifacts.find(
      (entry) => entry.id === item.artifactId && entry.sessionId === sessionId,
    );
    if (!artifact?.path || !artifact.mimeType?.startsWith('image/')) return item;
    if (statSync(artifact.path).size > MAX_INPUT_IMAGE_BYTES) return item;
    const contentBase64 = readFileSync(artifact.path, 'base64');
    return {
      ...item,
      fileName: item.fileName ?? artifact.name,
      imageUrl: `data:${artifact.mimeType};base64,${contentBase64}`,
      mimeType: item.mimeType ?? artifact.mimeType,
    };
  } catch {
    return item;
  }
}

function parseInlineInputImage(image: InputImageContent) {
  const value = image.imageUrl?.trim();
  if (!value || value.length > MAX_INPUT_IMAGE_URL_LENGTH) return;
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return;
  const [, mediaType, encoded] = match;
  if (!encoded || !mediaType || encoded.length % 4 !== 0) return;
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const decodedBytes = (encoded.length / 4) * 3 - padding;
  if (
    decodedBytes > MAX_INPUT_IMAGE_BYTES ||
    (image.mimeType && image.mimeType.toLowerCase() !== mediaType)
  ) {
    return;
  }
  const header = Buffer.from(encoded.slice(0, 16), 'base64');
  if (sniffImageMediaType(header) !== mediaType) return;
  const buffer = Buffer.from(encoded, 'base64');
  if (!hasCompleteImageStructure(buffer, mediaType)) return;
  return { mediaType, encoded, buffer };
}

export function isInlineInputImage(image: InputImageContent): boolean {
  return parseInlineInputImage(image) !== undefined;
}

export async function validateInlineInputImages(
  images: readonly InputImageContent[],
  signal?: AbortSignal,
): Promise<boolean> {
  for (const image of images) {
    signal?.throwIfAborted();
    const parsed = parseInlineInputImage(image);
    if (!parsed) return false;
    const { validateImageBuffer } = await import('../media/ffmpeg-bridge.js');
    const result = await validateImageBuffer(parsed.buffer, parsed.mediaType, signal);
    // FFmpeg is optional. Only missing executable may fall back to the format check.
    if (result !== 'valid' && result !== 'unavailable') return false;
  }
  return true;
}
