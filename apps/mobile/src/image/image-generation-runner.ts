import {
  createArtifactsClient,
  type ImageGenerationInput,
  type ImageGenerationStreamHandlers,
} from '@openAwork/web-client';
import { IMAGE_GENERATION_COUNT_RANGE } from '@openAwork/shared';
import {
  buildImagePartialDataUri,
  readGeneratedImageResult,
  type PendingImageGenerationTask,
} from './image-generation-progress';

/** 移动端生图所需的最小 artifacts 客户端契约，便于单测注入。 */
export interface ImageGenerationClient {
  generateImage(
    token: string,
    sessionId: string,
    input: ImageGenerationInput,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  generateImageStream(
    token: string,
    sessionId: string,
    input: ImageGenerationInput,
    handlers: ImageGenerationStreamHandlers,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
}

export type ImageGenerationRunSnapshot =
  | {
      status: 'running';
      stage: number;
      previewUri: string | null;
      previewIndex: number | null;
    }
  | { status: 'done'; title: string; count: number }
  | { status: 'error'; message: string }
  | { status: 'cancelled' };

export type ImageGenerationRunListener = (snapshot: ImageGenerationRunSnapshot) => void;

export interface ImageGenerationRunCredentials {
  accessToken: string;
  gatewayUrl: string;
}

export interface ImageGenerationRunnerOptions {
  createClient?: (gatewayUrl: string) => ImageGenerationClient;
}

interface RunSubscription {
  listener: ImageGenerationRunListener;
}

interface ImageGenerationRunRecord {
  task: PendingImageGenerationTask;
  snapshot: ImageGenerationRunSnapshot;
  activeAttempt: number | null;
  controller: AbortController | null;
  subscriptions: Set<RunSubscription>;
}

const DEFAULT_ERROR_MESSAGE = '图片生成失败，请稍后重试。';

function createInitialRunningSnapshot(): ImageGenerationRunSnapshot {
  return { status: 'running', stage: 1, previewUri: null, previewIndex: null };
}

function normalizeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error;
  }
  return fallback;
}

/**
 * 模块级生图运行器：按 taskId 持有进行中的请求、当前快照与订阅者。
 *
 * 页面卸载只会移除订阅，不会中止请求；只有显式 `cancel` 或任务自身结束才会收敛。
 * 已结束（完成/失败/取消）的记录会保留原 task，便于页面重新进入时直接展示结果，
 * 或通过 `retry` 基于原任务重新发起一次全新的运行。
 */
export class ImageGenerationRunner {
  private readonly runs = new Map<string, ImageGenerationRunRecord>();
  private readonly createClient: (gatewayUrl: string) => ImageGenerationClient;
  private attemptSequence = 0;
  private latestTaskId: string | null = null;

  constructor(options: ImageGenerationRunnerOptions = {}) {
    this.createClient = options.createClient ?? ((gatewayUrl) => createArtifactsClient(gatewayUrl));
  }

  hasRun(taskId: string): boolean {
    return this.runs.has(taskId);
  }

  getSnapshot(taskId: string): ImageGenerationRunSnapshot | null {
    return this.runs.get(taskId)?.snapshot ?? null;
  }

  getLatestTaskId(): string | null {
    return this.latestTaskId;
  }

  /**
   * 订阅指定任务的快照变化；订阅时会同步推送当前快照。
   * 返回的取消函数幂等，多次调用安全。
   */
  subscribe(taskId: string, listener: ImageGenerationRunListener): () => void {
    const run = this.runs.get(taskId);
    if (!run) {
      return () => undefined;
    }
    const subscription: RunSubscription = { listener };
    run.subscriptions.add(subscription);
    listener(run.snapshot);

    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      const current = this.runs.get(taskId);
      current?.subscriptions.delete(subscription);
    };
  }

  /**
   * 确保任务有一次运行：已有记录时直接返回其当前快照，不会重复发起请求；
   * 没有记录时使用传入的任务启动一次新运行。
   */
  startRun(
    task: PendingImageGenerationTask,
    credentials: ImageGenerationRunCredentials,
  ): ImageGenerationRunSnapshot {
    const existing = this.runs.get(task.id);
    if (existing) {
      return existing.snapshot;
    }

    const run: ImageGenerationRunRecord = {
      task,
      snapshot: createInitialRunningSnapshot(),
      activeAttempt: null,
      controller: null,
      subscriptions: new Set(),
    };
    this.runs.set(task.id, run);
    this.latestTaskId = task.id;
    return this.startAttempt(run, credentials);
  }

  /** 基于原任务重新发起一次运行；任务仍在运行时不会重复启动。 */
  retry(
    taskId: string,
    credentials: ImageGenerationRunCredentials,
  ): ImageGenerationRunSnapshot | null {
    const run = this.runs.get(taskId);
    if (!run) {
      return null;
    }
    if (run.snapshot.status === 'running') {
      return run.snapshot;
    }
    this.latestTaskId = taskId;
    return this.startAttempt(run, credentials);
  }

  /** 取消进行中的运行：中止流式请求并收敛到 cancelled，忽略之后到达的回调。 */
  cancel(taskId: string): boolean {
    const run = this.runs.get(taskId);
    if (!run || run.snapshot.status !== 'running') {
      return false;
    }
    const controller = run.controller;
    run.activeAttempt = null;
    run.controller = null;
    controller?.abort();
    this.updateSnapshot(run, { status: 'cancelled' });
    return true;
  }

  /** 移除任务记录（中止未完成请求并清空订阅），用于显式清理。 */
  dispose(taskId: string): void {
    const run = this.runs.get(taskId);
    if (!run) {
      return;
    }
    run.activeAttempt = null;
    const controller = run.controller;
    run.controller = null;
    controller?.abort();
    run.subscriptions.clear();
    this.runs.delete(taskId);
    if (this.latestTaskId === taskId) {
      this.latestTaskId = null;
    }
  }

  /** 清理全部记录，主要供测试隔离使用。 */
  clear(): void {
    for (const taskId of Array.from(this.runs.keys())) {
      this.dispose(taskId);
    }
    this.latestTaskId = null;
    this.attemptSequence = 0;
  }

  private startAttempt(
    run: ImageGenerationRunRecord,
    credentials: ImageGenerationRunCredentials,
  ): ImageGenerationRunSnapshot {
    const previousController = run.controller;
    run.controller = null;
    previousController?.abort();

    const attempt = ++this.attemptSequence;
    const controller = new AbortController();
    run.activeAttempt = attempt;
    run.controller = controller;

    const running = createInitialRunningSnapshot();
    this.updateSnapshot(run, running);

    const isActive = (): boolean => run.activeAttempt === attempt;

    const finish = (next: Exclude<ImageGenerationRunSnapshot, { status: 'running' }>): void => {
      if (!isActive()) {
        return;
      }
      run.activeAttempt = null;
      if (run.controller === controller) {
        run.controller = null;
      }
      this.updateSnapshot(run, next);
    };

    const finishDone = (payload: unknown): void => {
      if (!isActive()) {
        return;
      }
      const result = readGeneratedImageResult(payload);
      finish({ status: 'done', title: result.title, count: result.count });
    };

    const finishError = (message: string): void => {
      finish({ status: 'error', message });
    };

    let client: ImageGenerationClient;
    try {
      client = this.createClient(credentials.gatewayUrl);
    } catch (error) {
      finishError(normalizeErrorMessage(error, DEFAULT_ERROR_MESSAGE));
      return run.snapshot;
    }

    // 多张（n > 1）的中间稿与结果序号没有稳定对应关系，走非流式端点。
    if (run.task.request.count > IMAGE_GENERATION_COUNT_RANGE.min) {
      try {
        void client
          .generateImage(credentials.accessToken, run.task.sessionId, run.task.request, {
            signal: controller.signal,
          })
          .then((payload) => finishDone(payload))
          .catch((error: unknown) =>
            finishError(normalizeErrorMessage(error, DEFAULT_ERROR_MESSAGE)),
          );
      } catch (error) {
        finishError(normalizeErrorMessage(error, DEFAULT_ERROR_MESSAGE));
      }
      return running;
    }

    const handlers: ImageGenerationStreamHandlers = {
      onPartial: (partial) => {
        if (!isActive()) {
          return;
        }
        this.updateSnapshot(run, {
          status: 'running',
          stage: 1,
          previewUri: buildImagePartialDataUri(partial),
          previewIndex: typeof partial.index === 'number' ? partial.index : null,
        });
      },
      onDone: finishDone,
      onError: (error) => finishError(error.message || DEFAULT_ERROR_MESSAGE),
    };

    try {
      void client
        .generateImageStream(
          credentials.accessToken,
          run.task.sessionId,
          run.task.request,
          handlers,
          { signal: controller.signal },
        )
        .then(() => {
          if (isActive()) {
            finishError('图片生成未返回结果，请重试。');
          }
        })
        .catch((error: unknown) =>
          finishError(normalizeErrorMessage(error, DEFAULT_ERROR_MESSAGE)),
        );
    } catch (error) {
      finishError(normalizeErrorMessage(error, DEFAULT_ERROR_MESSAGE));
    }

    return running;
  }

  private updateSnapshot(
    run: ImageGenerationRunRecord,
    snapshot: ImageGenerationRunSnapshot,
  ): void {
    run.snapshot = snapshot;
    for (const subscription of Array.from(run.subscriptions)) {
      if (!run.subscriptions.has(subscription)) {
        continue;
      }
      try {
        subscription.listener(snapshot);
      } catch (error) {
        console.warn('[image-generation-runner] 进度订阅回调失败', error);
      }
    }
  }
}

/** 单例运行器：页面重新进入时通过它附加到未结束或已结束的运行。 */
export const imageGenerationRunner = new ImageGenerationRunner();

export function getImageGenerationRunner(): ImageGenerationRunner {
  return imageGenerationRunner;
}
