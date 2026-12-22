import { describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_IMAGE_CACHE_CAPACITY,
  ARTIFACT_IMAGE_FILE_SEGMENT_MAX_LENGTH,
  ArtifactImageCacheController,
  ArtifactImageFailureTracker,
  ArtifactImageInFlight,
  ArtifactImageLruCache,
  buildArtifactImageFileName,
  decideArtifactImagePayload,
  deriveArtifactImageCacheKey,
  deriveArtifactImageDimensions,
  deriveArtifactImageMetadata,
  describeArtifactImageError,
  describeArtifactImageRejectReason,
  normalizeArtifactImageGatewayUrl,
  normalizeArtifactImageMimeType,
  normalizeBase64ImagePayload,
  resolveArtifactImageDimensions,
  resolveArtifactImageFileExtension,
  sanitizeArtifactImageFileSegment,
} from './artifact-image-cache';

/** 1×1 PNG 的合法 base64（远大于最小长度阈值）。 */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('normalizeArtifactImageMimeType', () => {
  it('白名单命中的 mime 小写化返回', () => {
    expect(normalizeArtifactImageMimeType('image/png')).toBe('image/png');
    expect(normalizeArtifactImageMimeType('IMAGE/JPEG')).toBe('image/jpeg');
    expect(normalizeArtifactImageMimeType('  image/svg+xml  ')).toBe('image/svg+xml');
    expect(normalizeArtifactImageMimeType('image/vnd.microsoft.icon')).toBe(
      'image/vnd.microsoft.icon',
    );
  });

  it('白名单外的 mime 回退 image/png', () => {
    expect(normalizeArtifactImageMimeType('text/html')).toBe('image/png');
    expect(normalizeArtifactImageMimeType('image/*')).toBe('image/png');
    expect(normalizeArtifactImageMimeType('image/')).toBe('image/png');
    expect(normalizeArtifactImageMimeType(undefined)).toBe('image/png');
    expect(normalizeArtifactImageMimeType(42)).toBe('image/png');
  });
});

describe('normalizeBase64ImagePayload', () => {
  it('去除空白并保留合法载荷', () => {
    const wrapped = `  ${PNG_BASE64.slice(0, 16)}\n${PNG_BASE64.slice(16)}  `;
    expect(normalizeBase64ImagePayload(wrapped)).toBe(PNG_BASE64);
  });

  it('拒绝过短与非法字符载荷', () => {
    expect(normalizeBase64ImagePayload('QUJD')).toBeNull();
    expect(normalizeBase64ImagePayload('/tmp/foobar')).toBeNull();
    expect(normalizeBase64ImagePayload('{"data":"image"}')).toBeNull();
    expect(normalizeBase64ImagePayload('!!!!not-base64!!!!')).toBeNull();
  });
});

describe('decideArtifactImagePayload', () => {
  it('非字符串载荷一律拒绝', () => {
    for (const value of [42, null, undefined, {}, [], true]) {
      expect(decideArtifactImagePayload(value)).toEqual({
        kind: 'reject',
        reason: 'not-a-string',
      });
    }
  });

  it('空载荷拒绝', () => {
    expect(decideArtifactImagePayload('   ')).toEqual({
      kind: 'reject',
      reason: 'empty-payload',
    });
  });

  it('data:image/...;base64 载荷应写盘，并保留声明 mime', () => {
    const decision = decideArtifactImagePayload(`data:image/png;base64,${PNG_BASE64}`);
    expect(decision).toEqual({ kind: 'write-base64', base64: PNG_BASE64, mimeType: 'image/png' });
  });

  it('data URI 的 mime 大小写不敏感且可带额外参数', () => {
    const upper = decideArtifactImagePayload(`data:IMAGE/SVG+XML;base64,${PNG_BASE64}`);
    expect(upper).toEqual({
      kind: 'write-base64',
      base64: PNG_BASE64,
      mimeType: 'image/svg+xml',
    });
    const parameterized = decideArtifactImagePayload(
      `data:image/png;charset=utf-8;base64,${PNG_BASE64}`,
    );
    expect(parameterized).toEqual({
      kind: 'write-base64',
      base64: PNG_BASE64,
      mimeType: 'image/png',
    });
  });

  it('data: 前缀只接受 data:image/，其余拒绝', () => {
    expect(decideArtifactImagePayload(`data:text/html;base64,${PNG_BASE64}`)).toEqual({
      kind: 'reject',
      reason: 'unsupported-data-uri',
    });
    expect(decideArtifactImagePayload('data:image/png;utf8,<svg />')).toEqual({
      kind: 'reject',
      reason: 'unsupported-data-uri',
    });
    expect(decideArtifactImagePayload(`data:image/png,${PNG_BASE64}`)).toEqual({
      kind: 'reject',
      reason: 'unsupported-data-uri',
    });
    expect(decideArtifactImagePayload('data:image/png')).toEqual({
      kind: 'reject',
      reason: 'unsupported-data-uri',
    });
  });

  it('data URI 内非法 base64 拒绝', () => {
    expect(decideArtifactImagePayload('data:image/png;base64,!!!broken!!!')).toEqual({
      kind: 'reject',
      reason: 'invalid-base64',
    });
  });

  it('裸 base64 应写盘：mime 回退 png / 采用 metadata mime', () => {
    expect(decideArtifactImagePayload(PNG_BASE64)).toEqual({
      kind: 'write-base64',
      base64: PNG_BASE64,
      mimeType: 'image/png',
    });
    expect(decideArtifactImagePayload(PNG_BASE64, 'image/jpeg')).toEqual({
      kind: 'write-base64',
      base64: PNG_BASE64,
      mimeType: 'image/jpeg',
    });
    expect(decideArtifactImagePayload(PNG_BASE64, 'application/pdf')).toEqual({
      kind: 'write-base64',
      base64: PNG_BASE64,
      mimeType: 'image/png',
    });
  });

  it('本地 file:// / content:// 地址可直接用', () => {
    expect(decideArtifactImagePayload('file:///data/user/0/app/cache/a.png', 'image/png')).toEqual({
      kind: 'direct-uri',
      uri: 'file:///data/user/0/app/cache/a.png',
      mimeType: 'image/png',
    });
    expect(decideArtifactImagePayload('content://media/external/images/1')).toEqual({
      kind: 'direct-uri',
      uri: 'content://media/external/images/1',
      mimeType: 'image/png',
    });
  });

  it('远端协议拒绝（取数层不做二次远端拉取）', () => {
    expect(decideArtifactImagePayload('https://example.com/a.png')).toEqual({
      kind: 'reject',
      reason: 'unsupported-uri-scheme',
    });
    expect(decideArtifactImagePayload('http://example.com/a.png')).toEqual({
      kind: 'reject',
      reason: 'unsupported-uri-scheme',
    });
  });

  it('拒绝原因都有中文文案', () => {
    const reasons = [
      'not-a-string',
      'empty-payload',
      'unsupported-data-uri',
      'invalid-base64',
      'unsupported-uri-scheme',
    ] as const;
    for (const reason of reasons) {
      expect(describeArtifactImageRejectReason(reason).length).toBeGreaterThan(0);
    }
  });
});

describe('deriveArtifactImageCacheKey', () => {
  it('稳定派生并归一网关地址', () => {
    expect(deriveArtifactImageCacheKey('http://10.0.0.2:3000', ' artifact-1 ')).toBe(
      'http://10.0.0.2:3000|artifact-1',
    );
    expect(deriveArtifactImageCacheKey('http://10.0.0.2:3000/', 'artifact-1')).toBe(
      'http://10.0.0.2:3000|artifact-1',
    );
    expect(normalizeArtifactImageGatewayUrl('  http://10.0.0.2:3000///  ')).toBe(
      'http://10.0.0.2:3000',
    );
  });

  it('artifactId 为空时返回 null（调用方据此不发请求）', () => {
    expect(deriveArtifactImageCacheKey('http://10.0.0.2:3000', '   ')).toBeNull();
  });

  it('不同网关的同一 artifactId 得到不同缓存键', () => {
    expect(deriveArtifactImageCacheKey('http://a:3000', 'artifact-1')).not.toBe(
      deriveArtifactImageCacheKey('http://b:3000', 'artifact-1'),
    );
  });
});

describe('sanitizeArtifactImageFileSegment / buildArtifactImageFileName', () => {
  it('路径穿越输入被安全化', () => {
    const segment = sanitizeArtifactImageFileSegment('../../etc/passwd');
    expect(segment).not.toContain('/');
    expect(segment).not.toContain('\\');
    expect(segment).not.toContain('..');
    expect(segment).toBe('etc-passwd');

    const windows = sanitizeArtifactImageFileSegment('..\\..\\windows\\system32');
    expect(windows).not.toContain('\\');
    expect(windows).not.toContain('..');
  });

  it('空串 / 纯分隔符回退为 artifact', () => {
    expect(sanitizeArtifactImageFileSegment('')).toBe('artifact');
    expect(sanitizeArtifactImageFileSegment('..')).toBe('artifact');
    expect(sanitizeArtifactImageFileSegment('///')).toBe('artifact');
  });

  it('文件名不含路径分隔符且不同 artifactId 不重名', () => {
    const first = buildArtifactImageFileName('http://a:3000|artifact-1', 'image/png');
    const second = buildArtifactImageFileName('http://a:3000|artifact-2', 'image/png');
    expect(first.startsWith('artifact-')).toBe(true);
    expect(first.endsWith('.png')).toBe(true);
    expect(first).not.toContain('/');
    expect(first).not.toBe(second);

    const traversal = buildArtifactImageFileName('http://a:3000|../../etc/passwd', 'image/png');
    expect(traversal).not.toContain('/');
    expect(traversal).not.toContain('..');
  });

  it('mime 映射扩展名：jpeg → jpg，svg+xml → svg', () => {
    expect(resolveArtifactImageFileExtension('image/jpeg')).toBe('jpg');
    expect(resolveArtifactImageFileExtension('image/svg+xml')).toBe('svg');
    expect(resolveArtifactImageFileExtension('image/webp')).toBe('webp');
    expect(resolveArtifactImageFileExtension('text/plain')).toBe('png');
  });

  it('超长 artifactId 片段被截断', () => {
    const segment = sanitizeArtifactImageFileSegment('a'.repeat(400));
    expect(segment.length).toBeLessThanOrEqual(ARTIFACT_IMAGE_FILE_SEGMENT_MAX_LENGTH);
  });
});

describe('尺寸派生', () => {
  it('从 metadata 派生宽高', () => {
    expect(deriveArtifactImageDimensions({ width: 1024, height: 768 })).toEqual({
      width: 1024,
      height: 768,
    });
  });

  it('非法尺寸返回 null', () => {
    expect(deriveArtifactImageDimensions({ width: '1024', height: 768 })).toBeNull();
    expect(deriveArtifactImageDimensions({ width: 0, height: 768 })).toBeNull();
    expect(deriveArtifactImageDimensions({ width: 1024, height: -1 })).toBeNull();
    expect(deriveArtifactImageDimensions({ width: Number.NaN, height: 768 })).toBeNull();
    expect(deriveArtifactImageDimensions({ width: 1024 })).toBeNull();
    expect(deriveArtifactImageDimensions([1024, 768])).toBeNull();
    expect(deriveArtifactImageDimensions(null)).toBeNull();
  });

  it('metadata 尺寸优先，缺失时回退到探测结果', () => {
    expect(
      resolveArtifactImageDimensions({ width: 1024, height: 768 }, { width: 1, height: 1 }),
    ).toEqual({ width: 1024, height: 768 });
    expect(resolveArtifactImageDimensions(null, { width: 1, height: 1 })).toEqual({
      width: 1,
      height: 1,
    });
    expect(resolveArtifactImageDimensions(null, null)).toBeNull();
  });

  it('metadata 归一化 fileName / mimeType / dimensions', () => {
    expect(
      deriveArtifactImageMetadata({
        fileName: ' photo.png ',
        mimeType: 'IMAGE/PNG',
        width: 512,
        height: 512,
      }),
    ).toEqual({
      fileName: 'photo.png',
      mimeType: 'image/png',
      dimensions: { width: 512, height: 512 },
    });
    expect(deriveArtifactImageMetadata(undefined)).toEqual({
      fileName: null,
      mimeType: 'image/png',
      dimensions: null,
    });
  });
});

describe('ArtifactImageLruCache', () => {
  it('超出容量淘汰最旧条目', () => {
    const cache = new ArtifactImageLruCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.has('a')).toBe(false);
    expect(cache.keys()).toEqual(['b', 'c']);
    expect(cache.size).toBe(2);
    expect(cache.maxSize).toBe(2);
  });

  it('get 命中会刷新热度，最近访问的条目不被淘汰', () => {
    const cache = new ArtifactImageLruCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.has('b')).toBe(false);
    expect(cache.keys()).toEqual(['a', 'c']);
  });

  it('peek 不刷新热度；覆盖同 key 不增长；delete / clear 生效', () => {
    const cache = new ArtifactImageLruCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.peek('a')).toBe(1);
    cache.set('a', 10);
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBe(10);
    expect(cache.delete('a')).toBe(true);
    expect(cache.delete('a')).toBe(false);
    expect(cache.get('missing')).toBeUndefined();
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('容量被收敛为至少 1', () => {
    expect(new ArtifactImageLruCache<number>(0).maxSize).toBe(1);
    expect(new ArtifactImageLruCache<number>(Number.NaN).maxSize).toBe(1);
    expect(ARTIFACT_IMAGE_CACHE_CAPACITY).toBeGreaterThan(1);
  });
});

describe('ArtifactImageInFlight', () => {
  it('同一 key 的并发调用只发一次请求并共享结果', async () => {
    const registry = new ArtifactImageInFlight<string>();
    let calls = 0;
    const factory = async (): Promise<string> => {
      calls += 1;
      await Promise.resolve();
      return 'value';
    };
    const [first, second] = await Promise.all([
      registry.run('k', factory),
      registry.run('k', factory),
    ]);
    expect(calls).toBe(1);
    expect(first).toBe('value');
    expect(second).toBe('value');
    expect(registry.size).toBe(0);
  });

  it('不同 key 各自请求', async () => {
    const registry = new ArtifactImageInFlight<number>();
    let calls = 0;
    const factory = async (): Promise<number> => {
      calls += 1;
      return calls;
    };
    await Promise.all([registry.run('a', factory), registry.run('b', factory)]);
    expect(calls).toBe(2);
  });

  it('失败后清理条目，下一次调用重新发起', async () => {
    const registry = new ArtifactImageInFlight<number>();
    let calls = 0;
    const factory = async (): Promise<number> => {
      calls += 1;
      if (calls === 1) {
        throw new Error('boom');
      }
      return 7;
    };
    await expect(registry.run('k', factory)).rejects.toThrow('boom');
    expect(registry.size).toBe(0);
    await expect(registry.run('k', factory)).resolves.toBe(7);
    expect(calls).toBe(2);
  });

  it('release 到 0 时中断共享请求，仍有消费者时不中断', async () => {
    const registry = new ArtifactImageInFlight<number>();
    const signals: AbortSignal[] = [];
    const factory = (signal: AbortSignal): Promise<number> => {
      signals.push(signal);
      return new Promise((resolve) => {
        setTimeout(() => resolve(1), 5);
      });
    };
    const first = registry.run('k', factory);
    const second = registry.run('k', factory);
    expect(registry.size).toBe(1);
    // factory 在微任务中执行（避免同步抛错逃逸出 run），先让出一次微任务。
    await Promise.resolve();
    expect(signals).toHaveLength(1);

    registry.release('k');
    expect(signals[0]?.aborted).toBe(false);
    registry.release('k');
    expect(signals[0]?.aborted).toBe(true);
    expect(registry.size).toBe(0);

    await Promise.all([first, second]);
  });

  it('cancel 立即中断请求；旧 handle 的 release 不会误伤取消后的新请求', async () => {
    const registry = new ArtifactImageInFlight<number>();
    const signals: AbortSignal[] = [];
    const factory =
      (value: number) =>
      (signal: AbortSignal): Promise<number> => {
        signals.push(signal);
        return new Promise((resolve) => {
          setTimeout(() => resolve(value), 5);
        });
      };
    const first = registry.runWithHandle('k', factory(1));
    await Promise.resolve();
    expect(registry.cancel('k')).toBe(true);
    expect(registry.cancel('k')).toBe(false);
    expect(registry.size).toBe(0);
    expect(signals[0]?.aborted).toBe(true);

    const second = registry.runWithHandle('k', factory(2));
    await Promise.resolve();
    expect(signals).toHaveLength(2);
    expect(registry.size).toBe(1);

    first.release();
    expect(signals[1]?.aborted).toBe(false);
    expect(registry.size).toBe(1);

    await Promise.all([first.promise, second.promise]);
    expect(registry.size).toBe(0);
  });
});

describe('ArtifactImageFailureTracker', () => {
  it('冷却窗口内禁止重试，窗口过后允许', () => {
    const tracker = new ArtifactImageFailureTracker(3, 30_000, 64);
    expect(tracker.canAttempt('k', 0)).toBe(true);
    tracker.recordFailure('k', '网络异常', 0);
    expect(tracker.get('k')).toEqual({ attempts: 1, lastFailedAt: 0, message: '网络异常' });
    expect(tracker.canAttempt('k', 10_000)).toBe(false);
    expect(tracker.canAttempt('k', 30_000)).toBe(true);
  });

  it('达到尝试上限后永久禁止自动重试，clear 后重置', () => {
    const tracker = new ArtifactImageFailureTracker(3, 30_000, 64);
    tracker.recordFailure('k', '失败', 0);
    tracker.recordFailure('k', '失败', 60_000);
    tracker.recordFailure('k', '失败', 120_000);
    expect(tracker.get('k')?.attempts).toBe(3);
    expect(tracker.canAttempt('k', 10_000_000)).toBe(false);
    tracker.clear('k');
    expect(tracker.canAttempt('k', 10_000_000)).toBe(true);
    expect(tracker.get('k')).toBeNull();
  });

  it('失败登记超过容量时淘汰最旧项', () => {
    const tracker = new ArtifactImageFailureTracker(3, 30_000, 2);
    tracker.recordFailure('a', '失败', 0);
    tracker.recordFailure('b', '失败', 1);
    tracker.recordFailure('c', '失败', 2);
    expect(tracker.size).toBe(2);
    expect(tracker.get('a')).toBeNull();
    expect(tracker.get('c')).not.toBeNull();
    tracker.clearAll();
    expect(tracker.size).toBe(0);
  });
});

describe('ArtifactImageCacheController', () => {
  const gateway = 'http://gw:3000';
  const key = 'http://gw:3000|artifact-1';

  function createController(): ArtifactImageCacheController<string> {
    return new ArtifactImageCacheController<string>({ capacity: 4 });
  }

  it('失效移除 ready 缓存、清除失败登记并通知订阅者', () => {
    const controller = createController();
    controller.commitSuccess(key, 'old-image');
    controller.recordFailure(key, 'boom', 1_000);
    expect(controller.hasCached(key)).toBe(true);
    expect(controller.canAttempt(key, 1_500)).toBe(false);
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(key, listener);

    const result = controller.invalidateKey(key);

    expect(result).toEqual({ invalidated: true, notified: 1 });
    expect(controller.hasCached(key)).toBe(false);
    expect(controller.getFailure(key)).toBeNull();
    expect(controller.canAttempt(key, 1_500)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(controller.getSubscriberCount(key)).toBe(0);
  });

  it('多个订阅者都会被通知，退订后不再通知且无残留', () => {
    const controller = createController();
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = controller.subscribe(key, first);
    const unsubscribeSecond = controller.subscribe(key, second);
    controller.commitSuccess(key, 'v1');

    expect(controller.invalidateKey(key)).toEqual({ invalidated: true, notified: 2 });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    unsubscribeFirst();
    unsubscribeFirst();
    expect(controller.getSubscriberCount(key)).toBe(1);

    expect(controller.invalidateKey(key)).toEqual({ invalidated: false, notified: 1 });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);

    unsubscribeSecond();
    expect(controller.getSubscriberCount(key)).toBe(0);
    expect(controller.invalidateKey(key)).toEqual({ invalidated: false, notified: 0 });
  });

  it('失效不存在的条目与空 artifactId 安全返回', () => {
    const controller = createController();
    expect(controller.invalidateKey(key)).toEqual({ invalidated: false, notified: 0 });
    expect(controller.invalidateArtifact(gateway, '   ')).toEqual({
      invalidated: false,
      notified: 0,
    });
    expect(controller.invalidateGateway(gateway)).toEqual({
      invalidatedKeys: [],
      notified: 0,
    });
  });

  it('失效后的旧代际成功/失败回写会被丢弃，新代际可正常写入', () => {
    const controller = createController();
    controller.commitSuccess(key, 'v1');
    const staleGeneration = controller.getGeneration(key);
    controller.invalidateKey(key);

    expect(controller.isGenerationCurrent(key, staleGeneration)).toBe(false);
    expect(controller.commitSuccess(key, 'stale', staleGeneration)).toBe(false);
    expect(controller.hasCached(key)).toBe(false);
    expect(controller.recordFailure(key, 'stale-failure', 1_000, staleGeneration)).toBe(false);
    expect(controller.getFailure(key)).toBeNull();

    const freshGeneration = controller.getGeneration(key);
    expect(controller.commitSuccess(key, 'v2', freshGeneration)).toBe(true);
    expect(controller.getCached(key)).toBe('v2');
  });

  it('失效会取消在途请求并拒绝迟到响应', async () => {
    const controller = createController();
    const signals: AbortSignal[] = [];
    let resolveRequest: (value: string) => void = () => {};
    const generation = controller.getGeneration(key);
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(key, listener);
    const handle = controller.runWithHandle(key, (signal) => {
      signals.push(signal);
      return new Promise<string>((resolve) => {
        resolveRequest = resolve;
      });
    });
    await Promise.resolve();
    expect(controller.inFlightSize).toBe(1);

    const result = controller.invalidateKey(key);
    expect(result).toEqual({ invalidated: true, notified: 1 });
    expect(controller.inFlightSize).toBe(0);
    expect(signals[0]?.aborted).toBe(true);

    resolveRequest('late-image');
    await expect(handle.promise).resolves.toBe('late-image');
    expect(controller.commitSuccess(key, 'late-image', generation)).toBe(false);
    expect(controller.hasCached(key)).toBe(false);
    handle.release();
    unsubscribe();
  });

  it('invalidateArtifact / invalidateGateway 只清理目标范围', () => {
    const controller = createController();
    const keyA1 = deriveArtifactImageCacheKey('http://a:3000/', 'a1') as string;
    const keyA2 = deriveArtifactImageCacheKey('http://a:3000', 'a2') as string;
    const keyB1 = deriveArtifactImageCacheKey('http://b:3000', 'a1') as string;
    controller.commitSuccess(keyA1, 'a1-v1');
    controller.commitSuccess(keyA2, 'a2-v1');
    controller.commitSuccess(keyB1, 'b1-v1');
    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const unsubscribeA = controller.subscribe(keyA1, listenerA);
    controller.subscribe(keyB1, listenerB);

    expect(controller.invalidateArtifact('http://a:3000', 'a1')).toEqual({
      invalidated: true,
      notified: 1,
    });
    expect(controller.hasCached(keyA1)).toBe(false);
    expect(controller.hasCached(keyA2)).toBe(true);
    expect(listenerA).toHaveBeenCalledTimes(1);
    unsubscribeA();

    controller.commitSuccess(keyA2, 'a2-v2');
    const result = controller.invalidateGateway('http://a:3000/');
    expect(result.invalidatedKeys).toEqual([keyA2]);
    expect(result.notified).toBe(0);
    expect(controller.hasCached(keyA2)).toBe(false);
    expect(controller.hasCached(keyB1)).toBe(true);
    expect(listenerB).not.toHaveBeenCalled();
  });

  it('删除清理：移除缓存/失败/在途并退订后不再通知', async () => {
    const controller = createController();
    const signals: AbortSignal[] = [];
    let resolveRequest: (value: string) => void = () => {};
    controller.commitSuccess(key, 'image');
    controller.recordFailure(key, 'boom', 1_000);
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(key, listener);
    const handle = controller.runWithHandle(key, (signal) => {
      signals.push(signal);
      return new Promise<string>((resolve) => {
        resolveRequest = resolve;
      });
    });
    await Promise.resolve();
    expect(controller.inFlightSize).toBe(1);

    const result = controller.invalidateKey(key);
    expect(result).toEqual({ invalidated: true, notified: 1 });
    expect(controller.hasCached(key)).toBe(false);
    expect(controller.getFailure(key)).toBeNull();
    expect(controller.canAttempt(key, 1_000)).toBe(true);
    expect(controller.inFlightSize).toBe(0);
    expect(signals[0]?.aborted).toBe(true);

    resolveRequest('settled');
    await expect(handle.promise).resolves.toBe('settled');
    handle.release();

    unsubscribe();
    expect(controller.invalidateKey(key)).toEqual({ invalidated: false, notified: 0 });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('describeArtifactImageError', () => {
  it('Error / 字符串 / 带 message 对象 / 未知值都有可读文案', () => {
    expect(describeArtifactImageError(new Error('读取产物详情失败（HTTP 404）。'))).toBe(
      '读取产物详情失败（HTTP 404）。',
    );
    expect(describeArtifactImageError('network down')).toBe('network down');
    expect(describeArtifactImageError({ message: '网关不可用' })).toBe('网关不可用');
    expect(describeArtifactImageError(new Error('   '))).toBe('图片加载失败。');
    expect(describeArtifactImageError(undefined)).toBe('图片加载失败。');
    expect(describeArtifactImageError({ code: 500 })).toBe('图片加载失败。');
  });
});
