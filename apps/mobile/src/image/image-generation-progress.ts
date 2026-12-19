import type {
  ImageGenerationBackground,
  ImageGenerationModeration,
  ImageGenerationOutputFormat,
  ImageGenerationQuality,
} from '@openAwork/shared';

export interface MobileImageGenerationRequest {
  background: ImageGenerationBackground;
  count: number;
  inputArtifacts?: Array<{ artifactId: string; fileName?: string; mimeType?: string }>;
  moderation: ImageGenerationModeration;
  outputFormat: ImageGenerationOutputFormat;
  prompt: string;
  quality: ImageGenerationQuality;
  size: string;
}

export interface PendingImageGenerationTask {
  id: string;
  request: MobileImageGenerationRequest;
  sessionId: string;
}

let pendingTask: PendingImageGenerationTask | null = null;
let taskSequence = 0;

export function createPendingImageGenerationTask(input: {
  request: MobileImageGenerationRequest;
  sessionId?: string;
}): PendingImageGenerationTask {
  taskSequence += 1;
  const task: PendingImageGenerationTask = {
    id: `image-task-${Date.now()}-${taskSequence}`,
    request: input.request,
    sessionId: input.sessionId ?? 'current',
  };
  pendingTask = task;
  return task;
}

/** 取出待执行任务；传入 taskId 时只在匹配时消费，避免旧路由误触发新任务。 */
export function takePendingImageGenerationTask(taskId?: string): PendingImageGenerationTask | null {
  if (!pendingTask) {
    return null;
  }
  if (taskId && pendingTask.id !== taskId) {
    return null;
  }
  const task = pendingTask;
  pendingTask = null;
  return task;
}

export function clearPendingImageGenerationTask(): void {
  pendingTask = null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 把流式生图的中间稿转成 RN `<Image>` 可直接消费的 data URI。 */
export function buildImagePartialDataUri(partial: {
  mimeType?: unknown;
  partialImageBase64?: unknown;
}): string | null {
  const base64 =
    typeof partial.partialImageBase64 === 'string' ? partial.partialImageBase64.trim() : '';
  if (base64.length === 0) {
    return null;
  }
  if (base64.startsWith('data:image/')) {
    return base64;
  }
  const mimeType =
    typeof partial.mimeType === 'string' && partial.mimeType.startsWith('image/')
      ? partial.mimeType
      : 'image/png';
  return `data:${mimeType};base64,${base64}`;
}

export interface GeneratedImageResult {
  count: number;
  title: string;
}

export function readGeneratedImageResult(payload: unknown): GeneratedImageResult {
  const root = asRecord(payload);
  const artifacts = Array.isArray(root?.['artifacts']) ? root['artifacts'] : [];
  const first = asRecord(root?.['artifact']) ?? asRecord(artifacts[0]);
  const title =
    typeof first?.['title'] === 'string' && first['title'].trim().length > 0
      ? first['title']
      : '图片已保存';
  const count = artifacts.length > 0 ? artifacts.length : first ? 1 : 0;
  return { count, title };
}
