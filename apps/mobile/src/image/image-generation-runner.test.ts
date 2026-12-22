import { describe, expect, it, vi } from 'vitest';
import type { ImageGenerationInput, ImageGenerationStreamHandlers } from '@openAwork/web-client';
import type { PendingImageGenerationTask } from './image-generation-progress';
import {
  ImageGenerationRunner,
  type ImageGenerationClient,
  type ImageGenerationRunSnapshot,
} from './image-generation-runner';

interface StreamCall {
  handlers: ImageGenerationStreamHandlers;
  signal: AbortSignal | undefined;
  resolve: () => void;
  reject: (error: unknown) => void;
}

const CREDENTIALS = {
  accessToken: 'token-1',
  gatewayUrl: 'https://gateway.example.test',
};

function makeTask(id = 'task-1', count = 1): PendingImageGenerationTask {
  return {
    id,
    sessionId: 'session-1',
    request: {
      prompt: '一只猫',
      size: '1024x1024',
      quality: 'medium',
      outputFormat: 'png',
      background: 'auto',
      moderation: 'auto',
      count,
    },
  };
}

function createDeferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness() {
  const streamCalls: StreamCall[] = [];
  const generateImage =
    vi.fn<
      (
        token: string,
        sessionId: string,
        input: ImageGenerationInput,
        options?: { signal?: AbortSignal },
      ) => Promise<unknown>
    >();
  const generateImageStream = vi.fn<
    (
      token: string,
      sessionId: string,
      input: ImageGenerationInput,
      handlers: ImageGenerationStreamHandlers,
      options?: { signal?: AbortSignal },
    ) => Promise<void>
  >((_token, _sessionId, _input, handlers, options) => {
    const deferred = createDeferred();
    streamCalls.push({
      handlers,
      signal: options?.signal,
      resolve: deferred.resolve,
      reject: deferred.reject,
    });
    return deferred.promise;
  });

  const client: ImageGenerationClient = {
    generateImage,
    generateImageStream,
  };
  const createClient = vi.fn(() => client);
  const runner = new ImageGenerationRunner({ createClient });

  return { runner, createClient, generateImage, generateImageStream, streamCalls };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('ImageGenerationRunner', () => {
  it('单图流式：订阅时回放当前快照，partial 与 done 推送给订阅者', () => {
    const harness = createHarness();
    const task = makeTask();
    const running = harness.runner.startRun(task, CREDENTIALS);

    expect(running).toEqual({
      status: 'running',
      stage: 1,
      previewUri: null,
      previewIndex: null,
    });
    expect(harness.generateImageStream).toHaveBeenCalledTimes(1);
    expect(harness.generateImageStream.mock.calls[0]?.[0]).toBe(CREDENTIALS.accessToken);
    expect(harness.generateImageStream.mock.calls[0]?.[1]).toBe(task.sessionId);
    expect(harness.generateImageStream.mock.calls[0]?.[2]).toEqual(task.request);
    expect(harness.generateImageStream.mock.calls[0]?.[4]?.signal).toBeInstanceOf(AbortSignal);

    const listener = vi.fn();
    const unsubscribe = harness.runner.subscribe(task.id, listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(running);

    const call = harness.streamCalls[0];
    expect(call).toBeDefined();
    call?.handlers.onPartial?.({
      index: 2,
      mimeType: 'image/png',
      partialImageBase64: 'QUJD',
    });
    expect(listener).toHaveBeenLastCalledWith({
      status: 'running',
      stage: 1,
      previewUri: 'data:image/png;base64,QUJD',
      previewIndex: 2,
    });

    call?.handlers.onDone({
      artifact: { title: '猫' },
      artifacts: [{ title: '猫' }],
    });
    expect(harness.runner.getSnapshot(task.id)).toEqual({
      status: 'done',
      title: '猫',
      count: 1,
    });
    expect(listener).toHaveBeenLastCalledWith({
      status: 'done',
      title: '猫',
      count: 1,
    });

    unsubscribe();
    listener.mockClear();
    call?.handlers.onPartial?.({
      index: 3,
      mimeType: 'image/png',
      partialImageBase64: 'QUJD',
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it('取消订阅后不再收到推送，重复取消订阅安全', () => {
    const harness = createHarness();
    harness.runner.startRun(makeTask(), CREDENTIALS);

    const listener = vi.fn();
    const unsubscribe = harness.runner.subscribe('task-1', listener);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    unsubscribe();
    harness.runner.cancel('task-1');

    expect(listener).toHaveBeenCalledTimes(1);
    expect(harness.runner.getSnapshot('task-1')).toEqual({ status: 'cancelled' });
  });

  it('相同 listener 订阅两次时彼此独立', () => {
    const harness = createHarness();
    harness.runner.startRun(makeTask(), CREDENTIALS);

    const listener = vi.fn();
    const firstUnsub = harness.runner.subscribe('task-1', listener);
    const secondUnsub = harness.runner.subscribe('task-1', listener);
    expect(listener).toHaveBeenCalledTimes(2);

    firstUnsub();
    harness.runner.cancel('task-1');
    expect(listener).toHaveBeenCalledTimes(3);

    secondUnsub();
    listener.mockClear();
    harness.runner.retry('task-1', CREDENTIALS);
    expect(listener).not.toHaveBeenCalled();
  });

  it('重新进入时附加已有运行，不重复发起请求，并回放已完成结果', () => {
    const harness = createHarness();
    const task = makeTask();

    harness.runner.startRun(task, CREDENTIALS);
    const secondStart = harness.runner.startRun(task, CREDENTIALS);
    expect(secondStart.status).toBe('running');
    expect(harness.generateImageStream).toHaveBeenCalledTimes(1);

    const call = harness.streamCalls[0];
    call?.handlers.onDone({ artifact: { title: '猫' } });

    const lateListener = vi.fn();
    harness.runner.subscribe(task.id, lateListener);
    expect(lateListener).toHaveBeenCalledWith({
      status: 'done',
      title: '猫',
      count: 1,
    });

    const restartAfterDone = harness.runner.startRun(task, CREDENTIALS);
    expect(restartAfterDone).toEqual({
      status: 'done',
      title: '猫',
      count: 1,
    });
    expect(harness.generateImageStream).toHaveBeenCalledTimes(1);
  });

  it('多图走非流式端点并解析结果', async () => {
    const harness = createHarness();
    const task = makeTask('task-multi', 2);
    harness.generateImage.mockResolvedValue({
      artifacts: [{ title: '猫 1' }, { title: '猫 2' }],
    });

    harness.runner.startRun(task, CREDENTIALS);

    expect(harness.generateImageStream).not.toHaveBeenCalled();
    expect(harness.generateImage).toHaveBeenCalledTimes(1);
    expect(harness.generateImage).toHaveBeenCalledWith(
      CREDENTIALS.accessToken,
      task.sessionId,
      task.request,
      { signal: expect.any(AbortSignal) },
    );
    expect(harness.generateImage.mock.calls[0]?.[3]?.signal?.aborted).toBe(false);

    await flushMicrotasks();
    expect(harness.runner.getSnapshot(task.id)).toEqual({
      status: 'done',
      title: '猫 1',
      count: 2,
    });
  });

  it('多图失败时收敛到 error', async () => {
    const harness = createHarness();
    harness.generateImage.mockRejectedValue(new Error('上游超时'));

    harness.runner.startRun(makeTask('task-multi', 2), CREDENTIALS);
    await flushMicrotasks();

    expect(harness.runner.getSnapshot('task-multi')).toEqual({
      status: 'error',
      message: '上游超时',
    });
  });

  it('流式 onError 与流 promise 拒收都收敛到 error', async () => {
    const harness = createHarness();
    harness.runner.startRun(makeTask('task-a'), CREDENTIALS);
    const snapshots: ImageGenerationRunSnapshot[] = [];
    harness.runner.subscribe('task-a', (snapshot) => snapshots.push(snapshot));

    harness.streamCalls[0]?.handlers.onError({
      code: 'upstream_busy',
      message: '模型繁忙',
      retryable: true,
    });
    expect(harness.runner.getSnapshot('task-a')).toEqual({
      status: 'error',
      message: '模型繁忙',
    });
    expect(snapshots.at(-1)).toEqual({ status: 'error', message: '模型繁忙' });

    harness.runner.startRun(makeTask('task-b'), CREDENTIALS);
    harness.streamCalls[1]?.reject(new Error('网络中断'));
    await flushMicrotasks();
    expect(harness.runner.getSnapshot('task-b')).toEqual({
      status: 'error',
      message: '网络中断',
    });
  });

  it('显式取消：中止 AbortSignal，状态变为 cancelled，忽略迟到回调', async () => {
    const harness = createHarness();
    harness.runner.startRun(makeTask(), CREDENTIALS);
    const call = harness.streamCalls[0];
    expect(call?.signal?.aborted).toBe(false);

    const snapshots: ImageGenerationRunSnapshot[] = [];
    harness.runner.subscribe('task-1', (snapshot) => snapshots.push(snapshot));

    expect(harness.runner.cancel('task-1')).toBe(true);
    expect(call?.signal?.aborted).toBe(true);
    expect(harness.runner.getSnapshot('task-1')).toEqual({ status: 'cancelled' });
    expect(snapshots.at(-1)).toEqual({ status: 'cancelled' });
    expect(harness.runner.cancel('task-1')).toBe(false);

    call?.handlers.onPartial?.({
      index: 0,
      mimeType: 'image/png',
      partialImageBase64: 'QUJD',
    });
    call?.handlers.onDone({ artifact: { title: '不应成功' } });
    call?.handlers.onError({ code: 'aborted', message: '已取消', retryable: false });
    call?.resolve();
    await flushMicrotasks();

    expect(harness.runner.getSnapshot('task-1')).toEqual({ status: 'cancelled' });
    expect(snapshots.some((snapshot) => snapshot.status === 'done')).toBe(false);
    expect(snapshots.at(-1)).toEqual({ status: 'cancelled' });
  });

  it('多图取消后迟到的成功响应不会覆盖 cancelled', async () => {
    const harness = createHarness();
    let resolveImage!: (payload: unknown) => void;
    harness.generateImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveImage = resolve;
        }),
    );

    harness.runner.startRun(makeTask('task-multi', 2), CREDENTIALS);
    const signal = harness.generateImage.mock.calls[0]?.[3]?.signal;
    expect(signal?.aborted).toBe(false);
    expect(harness.runner.cancel('task-multi')).toBe(true);
    expect(signal?.aborted).toBe(true);
    resolveImage({ artifact: { title: '不应成功' } });
    await flushMicrotasks();

    expect(harness.runner.getSnapshot('task-multi')).toEqual({ status: 'cancelled' });
  });

  it('多图取消会中止请求信号，迟到拒绝不会覆盖 cancelled', async () => {
    const harness = createHarness();
    harness.generateImage.mockImplementation(
      (_token, _sessionId, _input, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              reject(new Error('The operation was aborted'));
            },
            { once: true },
          );
        }),
    );

    harness.runner.startRun(makeTask('task-multi', 2), CREDENTIALS);
    const signal = harness.generateImage.mock.calls[0]?.[3]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    expect(harness.runner.cancel('task-multi')).toBe(true);
    expect(signal?.aborted).toBe(true);
    await flushMicrotasks();

    expect(harness.runner.getSnapshot('task-multi')).toEqual({ status: 'cancelled' });
  });

  it('多图取消后重试会使用全新的请求信号', async () => {
    const harness = createHarness();
    harness.generateImage
      .mockResolvedValueOnce({ artifacts: [{ title: '旧结果' }, { title: '旧结果 2' }] })
      .mockResolvedValueOnce({ artifacts: [{ title: '新结果' }, { title: '新结果 2' }] });

    const task = makeTask('task-multi', 2);
    harness.runner.startRun(task, CREDENTIALS);
    const firstSignal = harness.generateImage.mock.calls[0]?.[3]?.signal;
    expect(firstSignal?.aborted).toBe(false);

    expect(harness.runner.cancel('task-multi')).toBe(true);
    expect(firstSignal?.aborted).toBe(true);

    const retried = harness.runner.retry('task-multi', CREDENTIALS);
    expect(retried?.status).toBe('running');
    expect(harness.generateImage).toHaveBeenCalledTimes(2);

    const secondSignal = harness.generateImage.mock.calls[1]?.[3]?.signal;
    expect(secondSignal).toBeInstanceOf(AbortSignal);
    expect(secondSignal).not.toBe(firstSignal);
    expect(secondSignal?.aborted).toBe(false);

    await flushMicrotasks();
    expect(harness.runner.getSnapshot('task-multi')).toEqual({
      status: 'done',
      title: '新结果',
      count: 2,
    });
  });

  it('重试保留原任务并启动全新运行，旧运行回调被忽略', () => {
    const harness = createHarness();
    const task = makeTask();

    harness.runner.startRun(task, CREDENTIALS);
    const firstCall = harness.streamCalls[0];

    // 运行中 retry 不会重复启动
    const retryWhileRunning = harness.runner.retry(task.id, CREDENTIALS);
    expect(retryWhileRunning?.status).toBe('running');
    expect(harness.generateImageStream).toHaveBeenCalledTimes(1);

    harness.runner.cancel(task.id);
    const listener = vi.fn();
    harness.runner.subscribe(task.id, listener);

    const retried = harness.runner.retry(task.id, CREDENTIALS);
    expect(retried).toEqual({
      status: 'running',
      stage: 1,
      previewUri: null,
      previewIndex: null,
    });
    expect(harness.generateImageStream).toHaveBeenCalledTimes(2);
    expect(harness.generateImageStream.mock.calls[1]?.[2]).toEqual(task.request);
    expect(listener).toHaveBeenLastCalledWith(retried);

    firstCall?.handlers.onDone({ artifact: { title: '旧结果' } });
    expect(harness.runner.getSnapshot(task.id)).toEqual(retried);

    const secondCall = harness.streamCalls[1];
    secondCall?.handlers.onPartial?.({
      index: 1,
      mimeType: 'image/png',
      partialImageBase64: 'QUJD',
    });
    expect(harness.runner.getSnapshot(task.id)).toEqual({
      status: 'running',
      stage: 1,
      previewUri: 'data:image/png;base64,QUJD',
      previewIndex: 1,
    });

    secondCall?.handlers.onDone({
      artifacts: [{ title: '新结果' }, { title: '新结果 2' }],
    });
    expect(harness.runner.getSnapshot(task.id)).toEqual({
      status: 'done',
      title: '新结果',
      count: 2,
    });
  });

  it('未知任务 retry 返回 null，getLatestTaskId 跟踪最近任务', () => {
    const harness = createHarness();
    expect(harness.runner.retry('missing', CREDENTIALS)).toBeNull();
    expect(harness.runner.getLatestTaskId()).toBeNull();

    harness.runner.startRun(makeTask('task-1'), CREDENTIALS);
    expect(harness.runner.getLatestTaskId()).toBe('task-1');
    harness.runner.startRun(makeTask('task-2'), CREDENTIALS);
    expect(harness.runner.getLatestTaskId()).toBe('task-2');
  });
});
