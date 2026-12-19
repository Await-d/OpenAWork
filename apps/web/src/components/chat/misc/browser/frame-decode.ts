/**
 * 实时预览帧的解码。
 *
 * 三条路径，按「主线程成本」从低到高依次尝试：
 *
 * 1. **data URL + `fetch`**（首选）：base64 解析与 JPEG 解码都在浏览器实现层完成，
 *    主线程只做一次字符串拼接与一次 `Blob` 创建；`atob` + 逐字节搬运（百 KB 级
 *    帧要 2–5ms）完全消失——这是「画面掉帧 / 点击延迟」里最容易被低估的一块。
 * 2. **`createImageBitmap` + 手动 Blob**：JPEG 解码仍在主线程之外，但 `atob` 与
 *    字节搬运要占主线程；部分环境 CSP（`connect-src`）拦住 data: fetch 时走这里。
 * 3. **离屏 `<img>` + data URL**：老 WebKit 没有 `createImageBitmap` 时的兜底，
 *    保证画面不会凭空消失——回退路径只是慢，不是不可用。
 */

export interface FrameDecodeInput {
  /** `frame` 信封的 `data`：JPEG 的 base64（不含 `data:` 前缀）。 */
  base64: string;
  mimeType: string;
}

export interface DecodedFrame {
  source: CanvasImageSource;
  /** 位图像素尺寸（canvas 的 backing store 直接按它定尺寸）。 */
  width: number;
  height: number;
  /** 释放底层资源：`ImageBitmap` 需要 `close()`，`<img>` 需要断开回调。 */
  release: () => void;
}

/** 当前环境能否离主线程解码（能力探测，UI 与诊断都只看这一个口子）。 */
export function canDecodeFrameOffThread(): boolean {
  return typeof createImageBitmap === 'function';
}

/**
 * base64 → Blob。
 *
 * 不走 `data:` URL：那要先拼一个与 base64 等长的字符串再交给浏览器解析，
 * 每帧都复制一遍；这里只做一次 `atob` 与一次字节搬运。
 */
export function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

/**
 * data: URL 的 fetch 退避状态。
 *
 * 旧实现用一次性 `dataUrlFetchDisabled`：任何一次失败（单帧损坏、偶发解码失败）
 * 都会把整个页面生命周期永久切到慢路径，表现为预览「用着用着变卡，刷新才恢复」。
 * 现在改为失败后退避重试：单次失败不影响下一帧，持续失败才拉长重试间隔，
 * 成功后立刻恢复首选路径。
 */
const DATA_URL_FETCH_RETRY_BASE_MS = 1_000;
const DATA_URL_FETCH_RETRY_MAX_MS = 30_000;
let dataUrlFetchFailureCount = 0;
let dataUrlFetchRetryAt = 0;

/** 清空解码路径的退避状态（测试用）。 */
export function resetFrameDecodeState(): void {
  dataUrlFetchFailureCount = 0;
  dataUrlFetchRetryAt = 0;
}

function noteDataUrlFetchFailure(): void {
  dataUrlFetchFailureCount += 1;
  // 单次瞬时失败（例如单帧损坏）下一帧立刻重试首选路径；连续失败才进入退避，
  // 避免 CSP 拦截这类确定性失败每帧都白付一次异常开销。
  if (dataUrlFetchFailureCount < 2) {
    return;
  }
  const backoff = Math.min(
    DATA_URL_FETCH_RETRY_MAX_MS,
    DATA_URL_FETCH_RETRY_BASE_MS * 2 ** (dataUrlFetchFailureCount - 2),
  );
  dataUrlFetchRetryAt = Date.now() + backoff;
}

function resetDataUrlFetchState(): void {
  dataUrlFetchFailureCount = 0;
  dataUrlFetchRetryAt = 0;
}

interface FetchDecodeResult {
  /** `decoded` = 走完了解码（frame 为 null 表示数据本身无效）；`unavailable` = 环境不支持。 */
  readonly status: 'decoded' | 'unavailable';
  readonly frame: DecodedFrame | null;
}

/**
 * 首选路径：把「base64 → 字节」交给浏览器实现层。
 *
 * 返回 `unavailable` 而不是 null，是为了把「环境不支持」与「这帧数据坏了」区分开：
 * 前者必须继续向下回退，后者再走一遍手动解码也不会成功。
 */
async function decodeFrameWithFetch(input: FrameDecodeInput): Promise<FetchDecodeResult> {
  if (typeof fetch !== 'function' || typeof createImageBitmap !== 'function') {
    return { status: 'unavailable', frame: null };
  }
  if (Date.now() < dataUrlFetchRetryAt) {
    return { status: 'unavailable', frame: null };
  }

  try {
    const response = await fetch(`data:${input.mimeType};base64,${input.base64}`);
    if (!response.ok) {
      noteDataUrlFetchFailure();
      return { status: 'unavailable', frame: null };
    }
    const blob = await response.blob();
    if (blob.size === 0) {
      resetDataUrlFetchState();
      return { status: 'decoded', frame: null };
    }
    const bitmap = await createImageBitmap(blob);
    if (!(bitmap.width > 0) || !(bitmap.height > 0)) {
      bitmap.close();
      resetDataUrlFetchState();
      return { status: 'decoded', frame: null };
    }
    resetDataUrlFetchState();
    return {
      status: 'decoded',
      frame: {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      },
    };
  } catch {
    // CSP 拦截 / data: 不被支持 / 单帧损坏：交给手动解码路径再判一次。
    // 不永久禁用首选路径：失败计数达到阈值才短暂退避，避免「一次失败永久变慢」。
    noteDataUrlFetchFailure();
    return { status: 'unavailable', frame: null };
  }
}

/**
 * 直接解码原始 JPEG 字节（二进制帧路径）。
 *
 * 这条路径没有 base64、没有 data URL、也没有任何主线程字符串处理：拿到 ArrayBuffer
 * 后只剩一次 Blob 包装与离主线程解码。`createImageBitmap` 不可用的环境返回 null，
 * 调用方据此不协商二进制帧（见 `canDecodeFrameOffThread`）。
 */
export async function decodeFrameFromBytes(
  bytes: ArrayBuffer,
  mimeType: string,
): Promise<DecodedFrame | null> {
  if (typeof createImageBitmap !== 'function') {
    return null;
  }
  try {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
    if (!(bitmap.width > 0) || !(bitmap.height > 0)) {
      bitmap.close();
      return null;
    }
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      release: () => bitmap.close(),
    };
  } catch {
    return null;
  }
}

/** 解码一帧；数据无效 / 解码失败时返回 null（调用方仍必须回 ack）。 */
export async function decodeFrame(input: FrameDecodeInput): Promise<DecodedFrame | null> {
  const fetched = await decodeFrameWithFetch(input);
  if (fetched.status === 'decoded') {
    return fetched.frame;
  }

  if (canDecodeFrameOffThread()) {
    const bitmap = await createImageBitmap(base64ToBlob(input.base64, input.mimeType));
    if (!(bitmap.width > 0) || !(bitmap.height > 0)) {
      bitmap.close();
      return null;
    }
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      release: () => bitmap.close(),
    };
  }

  return await decodeFrameWithImageElement(input);
}

/** 回退路径：离屏 `<img>` + data URL，等 `load` 后交给 canvas 绘制。 */
async function decodeFrameWithImageElement(input: FrameDecodeInput): Promise<DecodedFrame | null> {
  return await new Promise<DecodedFrame | null>((resolve) => {
    const image = new Image();
    image.onload = () => {
      const width = image.naturalWidth;
      const height = image.naturalHeight;
      if (!(width > 0) || !(height > 0)) {
        resolve(null);
        return;
      }
      resolve({
        source: image,
        width,
        height,
        release: () => {
          image.onload = null;
          image.onerror = null;
          // 断开 data URL 引用，让解码后的位图能随 Image 一起被回收。
          image.src = '';
        },
      });
    };
    image.onerror = () => resolve(null);
    image.src = `data:${input.mimeType};base64,${input.base64}`;
  });
}
