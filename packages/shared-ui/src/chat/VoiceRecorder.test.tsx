// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  VoiceRecorder,
  normalizeMicrophonePermissionState,
  resolveMicrophoneHintTarget,
  resolveMicrophonePermissionHint,
} from './VoiceRecorder.js';

/**
 * 语音面板的关闭路径回归。
 *
 * 现场缺陷：「输入框里的语音功能打开后就无法关闭」——面板里唯一显眼的按钮是
 * 「开始 / 停止录音」，用户想关面板时会误点它，结果只是重新触发一次录音；权限被拒时
 * 每次都会弹出同一条红色错误，面板本身没有任何收起入口。这里锁住四条不变量：
 *
 * 1. 宿主传入 `onClose` 时必须有显式关闭入口，且点击后只调用一次；
 * 2. 关闭 = 取消，不得把正在进行的录音当成附件回填；
 * 3. 关闭发生在 `getUserMedia` 未决期间时，权限回来必须立刻停流（否则麦克风会
 *    在面板已经消失的情况下继续录音，且没有任何逻辑会停掉它）；
 * 4. 非安全上下文要给出可执行的原因，而不是让用户对着「权限被拒绝」反复重试。
 */

interface FakeTrack {
  stop: () => void;
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];

  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(readonly stream: MediaStream) {
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    this.state = 'recording';
  }

  stop(): void {
    this.state = 'inactive';
    this.onstop?.();
  }
}

function createFakeStream(): { stream: MediaStream; stopTrack: () => void } {
  const stopTrack = vi.fn();
  const track: FakeTrack = { stop: stopTrack };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { stream, stopTrack };
}

const originalMediaRecorder = Reflect.get(globalThis, 'MediaRecorder');
const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const originalPermissions = Object.getOwnPropertyDescriptor(navigator, 'permissions');
const originalIsSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');

/** 装一个可驱动的 `navigator.permissions`，返回能改状态的句柄（模拟用户在站点设置里改动）。 */
function installPermissionState(initial: 'granted' | 'denied' | 'prompt') {
  const listeners = new Set<() => void>();
  const status = {
    state: initial,
    addEventListener: (_type: string, listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      listeners.delete(listener);
    },
  };
  Object.defineProperty(navigator, 'permissions', {
    configurable: true,
    value: { query: vi.fn().mockResolvedValue(status) },
  });
  return {
    /** 模拟用户在浏览器里改了权限后触发的 `change`。 */
    changeTo: (next: 'granted' | 'denied' | 'prompt') => {
      status.state = next;
      for (const listener of listeners) listener();
    },
  };
}

function installSecureContext(value: boolean): void {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value });
}

function installMediaDevices(
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>,
): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
  });
}

beforeEach(() => {
  FakeMediaRecorder.instances = [];
  Reflect.set(globalThis, 'MediaRecorder', FakeMediaRecorder);
  installSecureContext(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalMediaRecorder === undefined) {
    Reflect.deleteProperty(globalThis, 'MediaRecorder');
  } else {
    Reflect.set(globalThis, 'MediaRecorder', originalMediaRecorder);
  }
  if (originalMediaDevices) {
    Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
  } else {
    Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'mediaDevices');
  }
  if (originalPermissions) {
    Object.defineProperty(navigator, 'permissions', originalPermissions);
  } else {
    Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'permissions');
  }
  if (originalIsSecureContext) {
    Object.defineProperty(window, 'isSecureContext', originalIsSecureContext);
  }
});

describe('VoiceRecorder 关闭入口', () => {
  it('未提供 onClose 时不渲染关闭按钮', () => {
    installMediaDevices(vi.fn().mockResolvedValue(createFakeStream().stream));

    render(<VoiceRecorder onRecordingComplete={() => undefined} />);

    expect(screen.queryByLabelText('关闭语音输入')).toBeNull();
  });

  it('提供 onClose 时点击关闭按钮会收起面板', () => {
    installMediaDevices(vi.fn().mockResolvedValue(createFakeStream().stream));
    const onClose = vi.fn();

    render(<VoiceRecorder onRecordingComplete={() => undefined} onClose={onClose} />);
    fireEvent.click(screen.getByLabelText('关闭语音输入'));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('录音中关闭面板只停麦克风，不把半截录音当成附件回填', async () => {
    const { stream, stopTrack } = createFakeStream();
    installMediaDevices(vi.fn().mockResolvedValue(stream));
    const onClose = vi.fn();
    const onRecordingComplete = vi.fn();

    render(<VoiceRecorder onRecordingComplete={onRecordingComplete} onClose={onClose} />);
    fireEvent.click(screen.getByLabelText('开始语音输入'));

    await waitFor(() => {
      expect(FakeMediaRecorder.instances).toHaveLength(1);
    });

    fireEvent.click(screen.getByLabelText('关闭语音输入'));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalled();
    expect(onRecordingComplete).not.toHaveBeenCalled();
    expect(FakeMediaRecorder.instances[0]?.state).toBe('inactive');
  });

  it('同一批次里连点两次只发起一次录音', async () => {
    // 触控双击 / 连按回车：两次 click 会在同一批处理里执行，此时按钮的
    // `disabled` 还没渲染出来。若 `start()` 的守卫只读 `starting` state，
    // 两次都会通过 → 两次 getUserMedia → 第二个 MediaRecorder 覆盖 `mediaRef`，
    // 第一个的音轨从此无人回收（麦克风指示灯常亮）。
    const { stream } = createFakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    installMediaDevices(getUserMedia);

    render(<VoiceRecorder onRecordingComplete={() => undefined} />);
    const button = screen.getByLabelText('开始语音输入');

    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    await waitFor(() => {
      expect(FakeMediaRecorder.instances).toHaveLength(1);
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('录音中直接卸载（点工具栏麦克风收起）同样只停麦克风，不产出附件', async () => {
    // 收起面板有两条路径：面板内的 × 走 `handleClose`，工具栏的麦克风按钮直接让
    // 宿主卸载本组件。两条都是「取消」，都必须不产出附件——卸载若走
    // `stopMediaCapture`，`recorder.onstop` 会把半截录音当成附件回填给宿主。
    const { stream, stopTrack } = createFakeStream();
    installMediaDevices(vi.fn().mockResolvedValue(stream));
    const onRecordingComplete = vi.fn();

    const view = render(<VoiceRecorder onRecordingComplete={onRecordingComplete} />);
    fireEvent.click(screen.getByLabelText('开始语音输入'));

    await waitFor(() => {
      expect(FakeMediaRecorder.instances).toHaveLength(1);
    });

    view.unmount();

    expect(stopTrack).toHaveBeenCalled();
    expect(onRecordingComplete).not.toHaveBeenCalled();
  });

  it('权限请求未决期间关闭面板，授权回来时必须立刻停流', async () => {
    let resolveStream: ((stream: MediaStream) => void) | undefined;
    installMediaDevices(
      vi.fn(
        () =>
          new Promise<MediaStream>((resolve) => {
            resolveStream = resolve;
          }),
      ),
    );
    const { stream, stopTrack } = createFakeStream();

    const view = render(<VoiceRecorder onRecordingComplete={() => undefined} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('开始语音输入'));
    view.unmount();

    expect(resolveStream).toBeDefined();
    resolveStream?.(stream);

    await waitFor(() => {
      expect(stopTrack).toHaveBeenCalled();
    });
    // 面板已经收起，绝不能再建出一个正在录音的 MediaRecorder。
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });
});

describe('VoiceRecorder 错误提示', () => {
  it('非安全上下文下直接给出原因，且不请求麦克风', async () => {
    installSecureContext(false);
    const getUserMedia = vi.fn();
    installMediaDevices(getUserMedia);

    render(<VoiceRecorder onRecordingComplete={() => undefined} />);
    fireEvent.click(screen.getByLabelText('开始语音输入'));

    expect(await screen.findByText(/不是安全上下文/)).toBeTruthy();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('错误提示可以单独关闭，不影响面板本身', async () => {
    installSecureContext(false);
    installMediaDevices(vi.fn());
    const onClose = vi.fn();

    render(<VoiceRecorder onRecordingComplete={() => undefined} onClose={onClose} />);
    fireEvent.click(screen.getByLabelText('开始语音输入'));

    const dismissError = await screen.findByLabelText('关闭错误提示');
    fireEvent.click(dismissError);

    expect(screen.queryByText(/不是安全上下文/)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('非安全上下文且浏览器未暴露任何语音 API 时，也要说环境原因而不是「浏览器不支持」', () => {
    // 真实场景：Firefox / Safari 走 http://内网IP 访问。它们本就不提供
    // SpeechRecognition，而非安全上下文又让 MediaRecorder / mediaDevices 消失，
    // 于是入口直接不可用。此时把原因归给「浏览器不支持」是错的——换个 https
    // 访问就能用。
    installSecureContext(false);
    Reflect.deleteProperty(globalThis, 'MediaRecorder');
    Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'mediaDevices');

    render(<VoiceRecorder onRecordingComplete={() => undefined} />);

    expect(screen.getByText(/不是安全上下文/)).toBeTruthy();
    expect(screen.queryByText(/当前浏览器不支持/)).toBeNull();
    // 入口不可用时按钮必须是禁用态，且提示不得重复渲染两遍。
    expect(screen.getByLabelText('开始语音输入')).toHaveProperty('disabled', true);
    expect(screen.getAllByText(/不是安全上下文/)).toHaveLength(1);
  });
});

describe('麦克风权限状态', () => {
  /**
   * 权限探测的目的不是「拦人」，而是**把永久失败前置说清楚**：
   * 用户不该先点一下、吃到一条红错，才知道要去浏览器站点设置里改。
   */

  it('normalizeMicrophonePermissionState 只认三态，其余一律 unknown', () => {
    expect(normalizeMicrophonePermissionState('granted')).toBe('granted');
    expect(normalizeMicrophonePermissionState('denied')).toBe('denied');
    expect(normalizeMicrophonePermissionState('prompt')).toBe('prompt');
    expect(normalizeMicrophonePermissionState('weird')).toBe('unknown');
    expect(normalizeMicrophonePermissionState(undefined)).toBe('unknown');
  });

  it('denied：入口置灰并前置给出「去哪儿改」，且不调用麦克风 API', async () => {
    const getUserMedia = vi.fn();
    installMediaDevices(getUserMedia);
    installPermissionState('denied');

    render(<VoiceRecorder onRecordingComplete={() => undefined} />);

    // 探测是异步的，等按钮变灰。
    await waitFor(() => {
      expect(screen.getByLabelText('开始语音输入')).toHaveProperty('disabled', true);
    });
    expect(screen.getByText(/麦克风权限已被拒绝/)).toBeTruthy();
    // 关键：不能白跑一次必然失败的 getUserMedia。
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('denied 后用户在浏览器里改为允许，入口当场恢复可点', async () => {
    const getUserMedia = vi.fn().mockResolvedValue(createFakeStream().stream);
    installMediaDevices(getUserMedia);
    const permission = installPermissionState('denied');

    render(<VoiceRecorder onRecordingComplete={() => undefined} />);
    await waitFor(() => {
      expect(screen.getByLabelText('开始语音输入')).toHaveProperty('disabled', true);
    });

    act(() => {
      permission.changeTo('prompt');
    });

    await waitFor(() => {
      expect(screen.getByLabelText('开始语音输入')).toHaveProperty('disabled', false);
    });
    expect(screen.queryByText(/麦克风权限已被拒绝/)).toBeNull();
  });

  it.each(['granted', 'prompt'] as const)(
    '%s：不额外提示、不置灰，保持「点击时才申请」',
    async (state) => {
      installMediaDevices(vi.fn().mockResolvedValue(createFakeStream().stream));
      installPermissionState(state);

      render(<VoiceRecorder onRecordingComplete={() => undefined} />);
      // 等一次查询往返结束，确认没有把正常状态误判成拒绝。
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.queryByText(/麦克风权限已被拒绝/)).toBeNull();
      expect(screen.getByLabelText('开始语音输入')).toHaveProperty('disabled', false);
    },
  );

  it('权限查询不可用（Safari）时降级：入口仍可用，不误报「权限被拒绝」', async () => {
    installMediaDevices(vi.fn().mockResolvedValue(createFakeStream().stream));
    // Safari 不认识 microphone 描述符，query 直接 reject。
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: vi.fn().mockRejectedValue(new TypeError('unknown permission descriptor')) },
    });

    render(<VoiceRecorder onRecordingComplete={() => undefined} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText(/麦克风权限已被拒绝/)).toBeNull();
    expect(screen.getByLabelText('开始语音输入')).toHaveProperty('disabled', false);
  });

  it('navigator.permissions 整个缺失时也不崩，入口保持可用', async () => {
    installMediaDevices(vi.fn().mockResolvedValue(createFakeStream().stream));
    Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'permissions');

    render(<VoiceRecorder onRecordingComplete={() => undefined} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByLabelText('开始语音输入')).toHaveProperty('disabled', false);
  });
});

describe('麦克风权限提示 · 按运行环境指向正确的设置入口', () => {
  it('浏览器给地址栏指引，桌面端按平台给系统设置路径', () => {
    expect(resolveMicrophonePermissionHint('browser')).toMatch(/地址栏/);
    expect(resolveMicrophonePermissionHint('desktop-macos')).toMatch(
      /系统设置 → 隐私与安全性 → 麦克风/,
    );
    expect(resolveMicrophonePermissionHint('desktop-windows')).toMatch(
      /设置 → 隐私和安全性 → 麦克风/,
    );
    expect(resolveMicrophonePermissionHint('desktop-linux')).toMatch(/系统声音设置/);
  });

  it('resolveMicrophoneHintTarget：非 Tauri 恒为 browser，Tauri 按平台分流', () => {
    expect(resolveMicrophoneHintTarget({ isTauri: false, platform: 'MacIntel' })).toBe('browser');
    expect(
      resolveMicrophoneHintTarget({
        isTauri: true,
        platform: 'MacIntel Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
      }),
    ).toBe('desktop-macos');
    expect(
      resolveMicrophoneHintTarget({
        isTauri: true,
        platform: 'Win32 Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      }),
    ).toBe('desktop-windows');
    expect(resolveMicrophoneHintTarget({ isTauri: true, platform: 'Linux x86_64' })).toBe(
      'desktop-linux',
    );
  });

  it('Tauri 桌面端 denied 时提示系统设置，不再出现「地址栏」', async () => {
    const host = window as Window & { __TAURI_INTERNALS__?: unknown };
    host.__TAURI_INTERNALS__ = {};
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15',
    });

    try {
      installMediaDevices(vi.fn());
      installPermissionState('denied');

      render(<VoiceRecorder onRecordingComplete={() => undefined} />);

      await waitFor(() => {
        expect(screen.getByLabelText('开始语音输入')).toHaveProperty('disabled', true);
      });
      expect(screen.getByText(/系统设置 → 隐私与安全性 → 麦克风/)).toBeTruthy();
      expect(screen.queryByText(/地址栏/)).toBeNull();
    } finally {
      delete host.__TAURI_INTERNALS__;
      Reflect.deleteProperty(navigator, 'platform');
      Reflect.deleteProperty(navigator, 'userAgent');
    }
  });
});
