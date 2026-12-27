import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

export interface VoiceRecorderProps {
  onRecordingComplete?: (audioBlob: Blob) => void;
  onTranscript?: (text: string) => void;
  isTranscribing?: boolean;
  autoConfirm?: boolean;
  style?: CSSProperties;
  /**
   * 收起整个语音面板。
   *
   * 语音面板由宿主（输入框）控制显隐，而面板内部唯一显眼的按钮是「开始 / 停止录音」——
   * 用户想关掉面板时会误点它，结果只是重新触发一次录音（权限被拒时就是反复弹同一条
   * 红色错误），于是体感上「打开了就关不掉」。宿主传入该回调后，面板右上角会出现显式
   * 的关闭入口；点击时先丢弃本地录音资源，再交回宿主收起面板。
   */
  onClose?: () => void;
}

interface BrowserSpeechRecognitionAlternative {
  transcript: string;
}

interface BrowserSpeechRecognitionResult {
  0: BrowserSpeechRecognitionAlternative | undefined;
  isFinal: boolean;
  length: number;
}

interface BrowserSpeechRecognitionResultList {
  [index: number]: BrowserSpeechRecognitionResult | undefined;
  length: number;
}

interface BrowserSpeechRecognitionEvent extends Event {
  results: BrowserSpeechRecognitionResultList;
}

interface BrowserSpeechRecognitionErrorEvent extends Event {
  error?: string;
}

interface BrowserSpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onend: ((event: Event) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onstart: ((event: Event) => void) | null;
  abort: () => void;
  start: () => void;
  stop: () => void;
}

interface SpeechRecognitionHost {
  SpeechRecognition?: new () => BrowserSpeechRecognition;
  webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
}

export interface VoiceRecognitionResultLike {
  isFinal: boolean;
  transcript: string;
}

const BAR_HEIGHTS = [3, 6, 10, 7, 4, 8, 5, 9, 6, 4] as const;

/** `MediaRecorder` 未给出mime 时的兜底容器，与 Chromium 主路径一致。 */
const DEFAULT_RECORDING_MIME = 'audio/webm';

/**
 * 面板内「关闭」按钮的样式。
 *
 * 该组件其余控件走内联样式（历史原因），但内联样式无法表达 `:hover` /
 * `:focus-visible`，而项目规范要求交互元素三态齐全，因此这两个新增按钮
 * 单独走一份注入样式，不触碰既有控件。
 */
const VOICE_RECORDER_DISMISS_CSS = `
.voice-recorder-dismiss {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /*
   * 24×24 是 WCAG 2.5.8 的可点击尺寸下限。关闭面板是这个面板里仅有的
   * 「退出」入口，热区小于此值时触控 / 手抖都容易点空，用户会重新回到
   * 「关不掉」的体感（图标本身仍保持 12px，视觉上不会变重）。
   */
  width: 24px;
  height: 24px;
  margin-left: auto;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg-muted);
  cursor: pointer;
  flex-shrink: 0;
  transition: background 150ms ease, color 150ms ease;
}
.voice-recorder-dismiss:hover {
  background: var(--bg-hover);
  color: var(--fg-default);
}
.voice-recorder-dismiss:focus-visible {
  /* 与 DESIGN-TOKENS.md 的统一 focus ring 一致（外轮廓 + 内层软光）。 */
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  box-shadow: 0 0 0 4px var(--accent-subtle);
}
`;

export function resolveSpeechRecognitionConstructor(
  host: SpeechRecognitionHost | null | undefined,
): (new () => BrowserSpeechRecognition) | null {
  return host?.SpeechRecognition ?? host?.webkitSpeechRecognition ?? null;
}

export function resolveSpeechRecognitionErrorMessage(error?: string): string | null {
  switch (error) {
    case 'aborted':
      return null;
    case 'audio-capture':
      return '未找到可用的麦克风设备';
    case 'network':
      return '语音识别服务暂时不可用，请稍后重试';
    case 'no-speech':
      return '没有识别到有效语音，请重试';
    case 'not-allowed':
    case 'service-not-allowed':
      return '麦克风或语音识别权限被拒绝';
    default:
      return '语音识别失败，请重试';
  }
}

export function collectSpeechRecognitionText(results: ReadonlyArray<VoiceRecognitionResultLike>): {
  finalTranscript: string;
  previewTranscript: string;
} {
  const finalParts: string[] = [];
  const interimParts: string[] = [];

  for (const result of results) {
    const text = result.transcript.trim();
    if (!text) {
      continue;
    }
    if (result.isFinal) {
      finalParts.push(text);
    } else {
      interimParts.push(text);
    }
  }

  const finalTranscript = finalParts.join(' ').trim();
  const previewTranscript = [finalTranscript, interimParts.join(' ').trim()]
    .filter((value) => value.length > 0)
    .join(' ')
    .trim();

  return { finalTranscript, previewTranscript };
}

/**
 * 「麦克风权限被拒」时应该指向哪儿去改。
 *
 * 浏览器里只能去地址栏站点设置改；桌面端（Tauri）没有地址栏，且 WebView 层的
 * 权限请求已由宿主自动放行（`apps/desktop/src-tauri/src/webview_media_permission.rs`），
 * 走到「被拒」这一步只剩操作系统层的麦克风权限，必须按平台指向系统设置。
 */
export type MicrophoneHintTarget =
  'browser' | 'desktop-macos' | 'desktop-windows' | 'desktop-linux';

interface TauriHostWindow {
  __TAURI__?: unknown;
  __TAURI_INTERNALS__?: unknown;
  isTauri?: boolean;
}

function isTauriHost(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  // 不扩展全局 Window：宿主（apps/web）可能通过 declare global 把
  // `__TAURI__` 声明为具体对象类型，`extends Window` 重声明为 unknown 会触发 TS2430。
  const host = window as unknown as TauriHostWindow;
  return Boolean(host.__TAURI__ || host.__TAURI_INTERNALS__ || host.isTauri);
}

export function resolveMicrophoneHintTarget(
  host: { isTauri: boolean; platform: string } = {
    isTauri: isTauriHost(),
    platform:
      typeof navigator === 'undefined'
        ? ''
        : `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`,
  },
): MicrophoneHintTarget {
  if (!host.isTauri) {
    return 'browser';
  }
  if (/mac/i.test(host.platform)) {
    return 'desktop-macos';
  }
  if (/win/i.test(host.platform)) {
    return 'desktop-windows';
  }
  return 'desktop-linux';
}

export function resolveMicrophonePermissionHint(target: MicrophoneHintTarget): string {
  switch (target) {
    case 'desktop-macos':
      return '麦克风权限已被拒绝。请前往「系统设置 → 隐私与安全性 → 麦克风」允许 OpenAWork 后重试。';
    case 'desktop-windows':
      return '麦克风权限已被拒绝。请前往「设置 → 隐私和安全性 → 麦克风」允许 OpenAWork 后重试。';
    case 'desktop-linux':
      return '麦克风权限已被拒绝。请在系统声音设置中启用麦克风输入后重试。';
    default:
      return '麦克风权限已被拒绝。请点浏览器地址栏左侧的站点图标，把「麦克风」改为允许后重试。';
  }
}

function resolveMediaAccessErrorMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : 'Error';

  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '未找到可用的麦克风设备';
  }

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return resolveMicrophonePermissionHint(resolveMicrophoneHintTarget());
  }

  return '无法访问麦克风';
}

function resolveSpeechLocale(): string {
  const locale = Intl.DateTimeFormat().resolvedOptions().locale;
  return locale?.replace('_', '-') || 'zh-CN';
}

/**
 * 当前页面是否处于非安全上下文（`http://<内网 IP>` 等）。
 *
 * 浏览器在非安全上下文下会直接禁用 `getUserMedia` 与 `SpeechRecognition`：
 * Chromium 上 `navigator.mediaDevices` 恒为 `undefined`，走转写链路则一律回
 * `not-allowed`。逐个 API 试过去只会让用户反复看到「权限被拒绝」，误以为授权
 * 没给够，因此入口处要优先把这个可执行的原因说出来。
 */
function isInsecureContext(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext === false;
}

/**
 * 麦克风权限的三态 + 「查不到」。
 *
 * `unknown` 不是「没权限」，而是**查询能力不可用**（Safari 不提供
 * `microphone` 描述符、非安全上下文、或实现差异）。此时必须退回「点击时才申请」
 * 的老路径，绝不能据此禁用入口。
 */
export type MicrophonePermissionState = 'granted' | 'denied' | 'prompt' | 'unknown';

/** 把 Permissions API 的原始 state 归一化；任何意外值都视为 unknown。 */
export function normalizeMicrophonePermissionState(raw: unknown): MicrophonePermissionState {
  return raw === 'granted' || raw === 'denied' || raw === 'prompt' ? raw : 'unknown';
}

function toVoiceRecognitionResults(
  results: BrowserSpeechRecognitionResultList,
): VoiceRecognitionResultLike[] {
  const normalized: VoiceRecognitionResultLike[] = [];

  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    const transcript = result?.[0]?.transcript?.trim() ?? '';

    if (!transcript) {
      continue;
    }

    normalized.push({
      isFinal: result?.isFinal === true,
      transcript,
    });
  }

  return normalized;
}

export function VoiceRecorder({
  onRecordingComplete,
  onTranscript,
  isTranscribing,
  autoConfirm = false,
  style,
  onClose,
}: VoiceRecorderProps) {
  const [recording, setRecording] = useState(false);
  const [starting, setStarting] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [transcript, setTranscript] = useState('');
  const [micError, setMicError] = useState<string | null>(null);
  /**
   * 麦克风权限状态（面板打开时探测，不申请）。
   *
   * 初始为 `unknown`：查询是异步的，且在 Safari / 非安全上下文下根本查不到。
   * `unknown` 绝不参与禁用判定，否则那些浏览器会直接变成「语音入口永远不可用」。
   */
  const [permissionState, setPermissionState] = useState<MicrophonePermissionState>('unknown');
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const transcriptRef = useRef('');
  const finalTranscriptRef = useRef('');
  const recognitionErroredRef = useRef(false);
  /**
   * `starting` 的同步镜像。
   *
   * `start()` 的并发守卫如果只读 state 快照，同一批处理内的两次触发（触控双击、
   * 连按回车）读到的都是旧的 `starting === false`，会并发起两次 `getUserMedia`；
   * 第二个 `MediaRecorder` 覆盖 `mediaRef`，第一个的音轨从此无人回收——麦克风
   * 指示灯常亮，而代码里已经没有任何引用能停掉它。按钮的 `disabled` 要等下一次
   * 渲染才生效，挡不住这条竞态，必须用 ref 做同步互斥。
   */
  const startingRef = useRef(false);
  /**
   * 已卸载标记。
   *
   * `getUserMedia` 是异步的：面板被收起（组件卸载）时它可能还挂在权限弹窗上。
   * 卸载清理拿不到还没 resolve 的 `MediaStream`，等它 resolve 后代码会继续
   * `new MediaRecorder(stream).start()` —— 于是面板已经消失、麦克风却在持续录音，
   * 且没有任何后续逻辑会停掉它。这里用标记在 await 之后立即收口。
   */
  const disposedRef = useRef(false);

  const recognitionConstructor = useMemo(() => {
    if (typeof window === 'undefined') {
      return null;
    }

    return resolveSpeechRecognitionConstructor(window as SpeechRecognitionHost);
  }, []);

  const recognitionSupported = recognitionConstructor !== null;
  /**
   * 录音与转写是两条独立链路：Firefox 等浏览器不提供 `SpeechRecognition`，
   * 但 `MediaRecorder` 可用。只要调用方接了 `onRecordingComplete`，就仍应允许
   * 录音（音频作为附件落库），代价是没有实时字幕。
   */
  const captureRequested = onRecordingComplete !== undefined;
  const canCaptureAudio =
    captureRequested &&
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function';
  /** 入口可用条件：能转写或能录音，任一成立即可。 */
  const recordingAvailable = recognitionSupported || canCaptureAudio;
  /**
   * 入口整体不可用时的原因。
   *
   * **非安全上下文优先**：它既会让 `navigator.mediaDevices` 消失、也会让
   * `SpeechRecognition` 一律回 `not-allowed`，而此时「当前浏览器不支持」这句
   * 话是错的——同一个浏览器换 `https` 就能用。把不可逆的环境问题说成浏览器能力
   * 不足，会让用户去换浏览器而不是换访问方式。
   */
  const unsupportedMessage = recordingAvailable
    ? null
    : isInsecureContext()
      ? '当前页面不是安全上下文（需 HTTPS 或 localhost 访问），浏览器已禁用麦克风与语音识别。'
      : captureRequested
        ? '当前浏览器不支持录音，请改用键盘输入。'
        : '当前浏览器不支持语音转写，请改用键盘输入。';

  /**
   * 权限被拒的常驻提示。
   *
   * 这是**前置**告知：用户不必先点一下、吃到一条红色错误才知道。言语里带上了
   * 「去哪儿改」（浏览器是地址栏站点图标，桌面端是各平台系统设置），否则用户
   * 只会重复点击。
   */
  const permissionDeniedHint = useMemo(
    () => resolveMicrophonePermissionHint(resolveMicrophoneHintTarget()),
    [],
  );
  const permissionHint = permissionState === 'denied' ? permissionDeniedHint : null;

  /** 阻塞性说明：环境不可用 > 权限被拒。两者都与「操作提示」不同层。 */
  const blockingMessage = unsupportedMessage ?? permissionHint;

  /**
   * 录音键的禁用条件。
   *
   * `denied` 是**永久**状态（Chrome 不会重弹权限框），置灰比让用户点出
   * `NotAllowedError` 更诚实；`permissionState` 变回 `granted` / `prompt`
   * （用户改了站点设置）时自动恢复可点。
   */
  const recordButtonDisabled = !recordingAvailable || starting || permissionState === 'denied';

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopMediaCapture = useCallback(() => {
    const recorder = mediaRef.current;
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
      mediaRef.current = null;
      return;
    }

    const stream = mediaStreamRef.current;
    if (stream) {
      stream.getTracks().forEach((track) => {
        track.stop();
      });
      mediaStreamRef.current = null;
    }
  }, []);

  /**
   * 丢弃当前录音（不产出音频）。
   *
   * 与 `stopMediaCapture` 的区别：那条路径会走 `recorder.onstop` 产出音频并作为
   * 附件回填给宿主，用于「用户主动停止录制」；这里是「面板被收起」的语义，等于
   * 取消，不该凭空多出一个录音附件。因此先摘回调再停止，并直接停掉音轨。
   */
  const discardMediaCapture = useCallback(() => {
    const recorder = mediaRef.current;
    mediaRef.current = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
    }

    const stream = mediaStreamRef.current;
    if (stream) {
      stream.getTracks().forEach((track) => {
        track.stop();
      });
      mediaStreamRef.current = null;
    }

    chunksRef.current = [];
  }, []);

  const disposeRecognition = useCallback((mode: 'abort' | 'none') => {
    const recognition = recognitionRef.current;
    if (!recognition) {
      return;
    }

    recognition.onstart = null;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    recognitionRef.current = null;

    if (mode === 'abort') {
      recognition.abort();
    }
  }, []);

  useEffect(() => {
    transcriptRef.current = transcript;
  }, [transcript]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      clearTimer();
      // 必须用「丢弃」而不是 `stopMediaCapture`：收起面板有两条路径——面板内的 ×
      // 走 `handleClose`，工具栏的麦克风按钮直接让宿主卸载本组件。两条都是「取消」，
      // 若卸载走 `stopMediaCapture`，`recorder.onstop` 会产出一段半截录音并作为
      // 附件回填给宿主，同一个动作两种结果。
      discardMediaCapture();
      disposeRecognition('abort');
    };
  }, [clearTimer, discardMediaCapture, disposeRecognition]);

  /**
   * 面板打开时**只读**探测麦克风权限，不发起申请。
   *
   * 两个必须守住的边界：
   *
   * 1. **不能在这里调 `getUserMedia` 代申请**——它要求用户手势，无手势调用会被
   *    浏览器直接判为拒绝；而且用户只是看一眼面板就被弹权限框也说不通。
   * 2. **不能把 `unknown` 当成「没权限」**——Safari 不提供 `microphone` 描述符
   *    （`query` 会 reject），非安全上下文也拿不到；那些环境必须维持原有
   *    「点击时才申请」的行为。
   *
   * 探测的收益：`denied` 是永久状态，不先告诉用户就只会在每次点击时重复弹同一条
   * 「权限被拒绝」——这正是本组件要收口的那个体感。
   */
  useEffect(() => {
    if (!recordingAvailable || typeof navigator === 'undefined') {
      return undefined;
    }
    const permissions = navigator.permissions;
    if (!permissions || typeof permissions.query !== 'function') {
      return undefined;
    }

    let cancelled = false;
    let status: PermissionStatus | null = null;
    const apply = (raw: unknown) => {
      if (!cancelled) {
        setPermissionState(normalizeMicrophonePermissionState(raw));
      }
    };
    const onChange = () => {
      if (status) {
        apply(status.state);
      }
    };

    void permissions
      .query({ name: 'microphone' })
      .then((next) => {
        if (cancelled) {
          return;
        }
        status = next;
        apply(next.state);
        // 用户改完权限（浏览器站点设置 / 桌面端系统设置）后要当场恢复，不必关掉面板重开。
        next.addEventListener('change', onChange);
      })
      .catch(() => {
        // Safari / 非安全上下文不提供 microphone 查询：保持 unknown，
        // 退回「点击才申请」路径。
        apply('unknown');
      });

    return () => {
      cancelled = true;
      status?.removeEventListener('change', onChange);
    };
  }, [recordingAvailable]);

  /** 进入录音态并启动计时。转写与纯录音两条链路共用。 */
  const beginRecordingUi = useCallback(() => {
    startingRef.current = false;
    setStarting(false);
    setRecording(true);
    clearTimer();
    timerRef.current = setInterval(() => {
      setSeconds((currentSeconds) => currentSeconds + 1);
    }, 1000);
  }, [clearTimer]);

  /**
   * 退出「启动中 / 录音中」并清理计时。两条链路共用，重复调用无害。
   *
   * `startingRef` 与 `starting` 必须同进同退——漏同步就会让 `start()` 的
   * 并发守卫失效（见 `startingRef` 注释）。所有收尾路径都走这里，避免散落的
   * `setStarting(false)` 漏改。
   */
  const endRecordingUi = useCallback(() => {
    startingRef.current = false;
    setStarting(false);
    setRecording(false);
    clearTimer();
  }, [clearTimer]);

  const start = useCallback(async () => {
    if (!recordingAvailable || startingRef.current || recording) {
      return;
    }

    /**
     * 非安全上下文（`http://<内网 IP>` 等）下浏览器会直接禁用麦克风与语音识别，
     * 逐个 API 试过去只会让用户反复看到同一条「权限被拒绝」，误以为授权没给够。
     * 这里提前给出可执行的原因，而不是让用户对着错误条反复重试。
     */
    if (isInsecureContext()) {
      setMicError('当前页面不是安全上下文，浏览器已禁用麦克风：请改用 HTTPS 或 localhost 访问');
      endRecordingUi();
      return;
    }

    /**
     * 第二道防线：按钮在 `denied` 时已经是禁用态，这里再拦一次。
     *
     * 调下去必然得到 `NotAllowedError`（Chrome 连权限弹框都不再弹），只是又一条
     * 同义错误；直接给指引比白跑一次 API 更有用。
     */
    if (permissionState === 'denied') {
      setMicError(permissionDeniedHint);
      return;
    }

    setMicError(null);
    setTranscript('');
    transcriptRef.current = '';
    finalTranscriptRef.current = '';
    recognitionErroredRef.current = false;
    setSeconds(0);
    startingRef.current = true;
    setStarting(true);

    // ─── 1. 录音链路（可选）：产出音频 blob，交给调用方落库 ───
    if (canCaptureAudio && onRecordingComplete) {
      let recorderStream: MediaStream;
      try {
        recorderStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (error) {
        setMicError(resolveMediaAccessErrorMessage(error));
        endRecordingUi();
        return;
      }

      // 权限弹窗期间面板可能已被收起：组件已卸载时直接停流，不再建录音器。
      if (disposedRef.current) {
        recorderStream.getTracks().forEach((track) => {
          track.stop();
        });
        return;
      }

      const recorder = new MediaRecorder(recorderStream);
      chunksRef.current = [];
      mediaStreamRef.current = recorderStream;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || DEFAULT_RECORDING_MIME,
        });
        mediaStreamRef.current?.getTracks().forEach((track) => {
          track.stop();
        });
        mediaStreamRef.current = null;
        // 纯录音模式没有 recognition.onend 兜底，录音态收尾必须落在这里。
        endRecordingUi();
        // 误触（秒内起停）会产生空音频，此时不投递附件。
        if (blob.size > 0) {
          onRecordingComplete(blob);
        }
      };
      recorder.start();
      mediaRef.current = recorder;
    }

    // ─── 2. 转写链路（可选）：实时字幕 ───
    if (!recognitionConstructor) {
      // 无 STT：录音已在上面启动，直接进入录音态。
      if (mediaRef.current) {
        beginRecordingUi();
      } else {
        endRecordingUi();
      }
      return;
    }

    const recognition = new recognitionConstructor();
    recognition.lang = resolveSpeechLocale();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      beginRecordingUi();
    };

    recognition.onresult = (event) => {
      const { finalTranscript, previewTranscript } = collectSpeechRecognitionText(
        toVoiceRecognitionResults(event.results),
      );
      finalTranscriptRef.current = finalTranscript;
      transcriptRef.current = previewTranscript;
      setTranscript(previewTranscript);
    };

    recognition.onerror = (event) => {
      recognitionErroredRef.current = true;
      endRecordingUi();
      stopMediaCapture();

      const message = resolveSpeechRecognitionErrorMessage(event.error);
      if (message) {
        setMicError(message);
      }
    };

    recognition.onend = () => {
      endRecordingUi();
      stopMediaCapture();
      disposeRecognition('none');

      const text = (finalTranscriptRef.current.trim() || transcriptRef.current.trim()).trim();
      if (!recognitionErroredRef.current && !text) {
        setMicError('没有识别到有效语音，请重试');
      } else if (!recognitionErroredRef.current && text && autoConfirm && onTranscript) {
        onTranscript(text);
      }
    };

    recognitionRef.current = recognition;

    try {
      recognition.start();
    } catch (error) {
      stopMediaCapture();
      disposeRecognition('none');
      endRecordingUi();
      setMicError(resolveMediaAccessErrorMessage(error));
    }
  }, [
    autoConfirm,
    beginRecordingUi,
    canCaptureAudio,
    clearTimer,
    disposeRecognition,
    endRecordingUi,
    onRecordingComplete,
    onTranscript,
    permissionDeniedHint,
    permissionState,
    recognitionConstructor,
    recording,
    recordingAvailable,
    stopMediaCapture,
  ]);

  const stop = useCallback(() => {
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      return;
    }
    // 纯录音模式没有 recognition 兜底，直接停 MediaRecorder，收尾走 recorder.onstop。
    if (mediaRef.current && mediaRef.current.state !== 'inactive') {
      mediaRef.current.stop();
    }
  }, []);

  const toggle = useCallback(() => {
    if (recording) {
      stop();
      return;
    }

    void start();
  }, [recording, start, stop]);

  /** 收起面板：先丢弃本地资源与错误态，再把显隐交回宿主。 */
  const handleClose = useCallback(() => {
    endRecordingUi();
    discardMediaCapture();
    disposeRecognition('abort');
    setTranscript('');
    transcriptRef.current = '';
    finalTranscriptRef.current = '';
    setMicError(null);
    setSeconds(0);
    onClose?.();
  }, [discardMediaCapture, disposeRecognition, endRecordingUi, onClose]);

  const fmt = useCallback(
    (value: number) =>
      `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`,
    [],
  );

  const busy = starting || recording;
  const hasTranscript = transcript.trim().length > 0;
  /**
   * 字幕面板只在有 STT 时才有意义：纯录音模式下 `transcript` 恒为空，展示
   * 「识别结果会实时显示在这里」是误导，改由 hintText 说明录音去向。
   */
  const showTranscriptPanel =
    recognitionSupported && (busy || Boolean(isTranscribing) || hasTranscript);
  /**
   * 当前状态的操作提示。
   *
   * 入口整体不可用时由 `unsupportedMessage` 单独承载原因（渲染处二者互斥），
   * 这里不再重复分支，避免让人误以为有两个渲染点。
   */
  const hintText = starting
    ? recognitionSupported
      ? '正在启动语音识别…'
      : '正在启动录音…'
    : recording
      ? recognitionSupported
        ? '正在识别语音…'
        : '正在录音，停止后音频将作为附件加入输入框'
      : hasTranscript
        ? '识别完成，确认后将文本填入输入框'
        : '点击开始语音输入';

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        ...style,
      }}
    >
      <style>{VOICE_RECORDER_DISMISS_CSS}</style>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <button
          type="button"
          onClick={toggle}
          disabled={recordButtonDisabled}
          aria-label={busy ? '停止语音输入' : '开始语音输入'}
          title={permissionHint ?? undefined}
          style={{
            width: 26,
            height: 26,
            borderRadius: 8,
            border: '1px solid var(--border-subtle)',
            cursor: recordButtonDisabled ? 'not-allowed' : 'pointer',
            background: busy
              ? 'color-mix(in oklch, var(--danger) 12%, transparent)'
              : 'var(--bg-overlay)',
            color: busy ? 'color-mix(in oklch, var(--danger) 82%, white 18%)' : 'var(--fg-muted)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
            opacity: recordButtonDisabled ? 0.45 : 1,
            transition: 'opacity 150ms ease, background 150ms ease, color 150ms ease',
          }}
        >
          {busy ? (
            <svg
              aria-hidden="true"
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          ) : (
            <svg
              aria-hidden="true"
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="9" y="2" width="6" height="12" rx="3" />
              <path d="M5 10a7 7 0 0 0 14 0" />
              <line x1="12" y1="19" x2="12" y2="22" />
              <line x1="8" y1="22" x2="16" y2="22" />
            </svg>
          )}
        </button>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: 'var(--fg-default)',
            fontVariantNumeric: 'tabular-nums',
            minWidth: 36,
          }}
        >
          {fmt(seconds)}
        </span>
        <div
          aria-hidden="true"
          style={{
            display: 'flex',
            alignItems: 'flex-end',
            gap: 2,
            height: 18,
          }}
        >
          {BAR_HEIGHTS.map((height, index) => (
            <div
              key={`bar-${index}-${height}`}
              style={{
                width: 3,
                height: busy ? height * 1.8 : 3,
                background: busy
                  ? 'color-mix(in oklch, var(--accent) 70%, white 30%)'
                  : 'var(--border-subtle)',
                borderRadius: 2,
                transition: 'height 0.15s ease, background 0.15s ease',
                animation: busy ? `wave-${index % 3} 0.6s ease-in-out infinite alternate` : 'none',
              }}
            />
          ))}
        </div>

        {busy && (
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: 'color-mix(in oklch, var(--danger) 70%, white 30%)',
              whiteSpace: 'nowrap',
            }}
          >
            REC
          </span>
        )}

        {onClose && (
          <button
            type="button"
            onClick={handleClose}
            className="voice-recorder-dismiss"
            aria-label="关闭语音输入"
            title="关闭语音输入"
          >
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        )}
      </div>

      {/* 阻塞原因（环境不可用 / 权限被拒）由下方说明块统一承载，此处不再重复。 */}
      {!blockingMessage && (
        <div style={{ fontSize: 10, color: 'var(--fg-muted)', lineHeight: 1.4 }}>{hintText}</div>
      )}

      {blockingMessage && (
        <div
          style={{
            fontSize: 10,
            color: 'color-mix(in oklch, var(--danger) 70%, var(--fg-muted) 30%)',
            background: 'var(--bg-overlay)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 6,
            padding: '4px 8px',
            lineHeight: 1.5,
          }}
        >
          {blockingMessage}
        </div>
      )}

      {micError && (
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 4,
            fontSize: 10,
            color: 'color-mix(in oklch, var(--danger) 80%, white 20%)',
            background: 'color-mix(in oklch, var(--danger) 8%, transparent)',
            border: '1px solid color-mix(in oklch, var(--danger) 20%, var(--border-subtle))',
            borderRadius: 6,
            padding: '4px 8px',
            lineHeight: 1.5,
          }}
        >
          <span style={{ flex: 1 }}>{micError}</span>
          <button
            type="button"
            onClick={() => setMicError(null)}
            className="voice-recorder-dismiss"
            aria-label="关闭错误提示"
            title="关闭错误提示"
            style={{ width: 20, height: 20, color: 'inherit', marginLeft: 0 }}
          >
            <svg
              aria-hidden="true"
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
            >
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        </div>
      )}

      {showTranscriptPanel && (
        <div
          style={{
            fontSize: 11,
            lineHeight: 1.6,
            color: isTranscribing ? 'var(--fg-muted)' : 'var(--fg-strong)',
            background: 'var(--bg-overlay)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 8,
            padding: '6px 8px',
            minHeight: 36,
          }}
        >
          {isTranscribing
            ? '转录中…'
            : transcript || (busy ? '识别结果会实时显示在这里' : '暂无可用识别文本')}
        </div>
      )}

      {onTranscript && hasTranscript && !busy && !isTranscribing && (
        <button
          type="button"
          onClick={() => {
            onTranscript(transcript.trim());
            setTranscript('');
            transcriptRef.current = '';
            finalTranscriptRef.current = '';
            setMicError(null);
          }}
          style={{
            fontSize: 10,
            fontWeight: 600,
            padding: '3px 8px',
            borderRadius: 6,
            border: '1px solid color-mix(in oklch, var(--accent) 24%, var(--border-subtle))',
            background: 'color-mix(in oklch, var(--accent) 10%, transparent)',
            color: 'var(--accent)',
            cursor: 'pointer',
            alignSelf: 'flex-start',
            transition: 'border-color 150ms ease, color 150ms ease, background 150ms ease',
          }}
        >
          使用转录结果
        </button>
      )}
    </div>
  );
}
