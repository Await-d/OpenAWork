import { useCallback, useEffect, useRef, useState } from 'react';
import { PinInput } from './PinInput.js';
import { tauriInvoke } from '../../../pages/settings/shared/settings-page-helpers.js';
import { logger } from '../../../utils/log/logger.js';

interface VerifyPinResult {
  ok: boolean;
  lockoutSeconds: number;
  attemptsRemaining: number;
}

function formatLockoutHint(secs: number): string {
  const mins = Math.floor(secs / 60);
  const s = secs % 60;
  if (mins > 0) {
    return `${mins} 分 ${s.toString().padStart(2, '0')} 秒`;
  }
  return `${secs} 秒`;
}

/**
 * 全屏锁屏遮罩——仅在桌面端 + 已设 PIN + 当前 locked 时由 App 渲染。
 *
 * 触发场景：
 * - 应用启动后（若已设 PIN）；
 * - 隐藏到托盘后再次显示主窗口（Rust 端会 emit `lock-state-changed`）。
 *
 * 解锁流程：调 `verify_desktop_pin`，成功后 Rust 端会 emit 事件解锁；
 * 此组件不需要主动设置上层的 locked 状态，由 App 监听事件统一管理。
 */
const DEFAULT_PIN_DIGITS = 6;

/**
 * PIN 校验的统一包装：置 verifying / 清 error → try → catch 交给 `onError` → finally 清
 * verifying。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本组件这处 try
 * 会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runUnlockVerifyOnce(ctx: {
  setVerifying: (verifying: boolean) => void;
  setError: (message: string | null) => void;
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setVerifying(true);
  ctx.setError(null);
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.setVerifying(false);
  }
}

export function UnlockOverlay({ onUnlocked }: { onUnlocked: () => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [lockoutSeconds, setLockoutSeconds] = useState(0);
  const [pinDigits, setPinDigits] = useState(DEFAULT_PIN_DIGITS);
  const loadedRef = useRef(false);

  // 从 Rust 读 PIN 长度，确保解锁界面格子数与设置界面完全一致。
  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    void tauriInvoke<{ pinDigits: number }>('get_desktop_settings')
      .then((s) => setPinDigits(s.pinDigits ?? DEFAULT_PIN_DIGITS))
      .catch(() => undefined);
  }, []);

  // 锁死倒计时每秒 -1；归零时自动恢复可输入态。
  useEffect(() => {
    if (lockoutSeconds <= 0) return;
    const timer = setInterval(() => {
      setLockoutSeconds((prev) => {
        const next = prev - 1;
        if (next <= 0) {
          setError(null);
          return 0;
        }
        return next;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [lockoutSeconds]);

  const submit = useCallback(
    async (value: string) => {
      if (verifying || lockoutSeconds > 0) return;
      // 置 verifying / 清 error 与 try/catch/finally 一起下沉到
      // `runUnlockVerifyOnce`（见其注释）。
      await runUnlockVerifyOnce({
        setVerifying,
        setError,
        onError: (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          setError(msg);
          logger.error('verify_desktop_pin failed', err);
        },
        run: async () => {
          const result = await tauriInvoke<VerifyPinResult>('verify_desktop_pin', { pin: value });
          if (result.ok) {
            setPin('');
            onUnlocked();
          } else if (result.lockoutSeconds > 0) {
            setLockoutSeconds(result.lockoutSeconds);
            setPin('');
            setError(`尝试次数过多，已锁定 ${formatLockoutHint(result.lockoutSeconds)}`);
          } else {
            setError(`PIN 不正确，还可尝试 ${result.attemptsRemaining} 次`);
            setPin('');
          }
        },
      });
    },
    [lockoutSeconds, onUnlocked, verifying],
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="解锁 OpenAWork"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'color-mix(in srgb, var(--bg-base) 96%, black)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        // 锁屏不能关闭，但必须可滚动：小屏（横屏手机 / 375 宽）上内容会超出，
        // 否则 PIN 输入框直接被裁到视口外、永久锁死。
        padding: 24,
        overflowY: 'auto',
        overscrollBehavior: 'contain',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 24,
          padding: '40px 32px',
          borderRadius: 16,
          background: 'var(--bg-overlay)',
          border: '1px solid var(--border-subtle)',
          // 360px 在 375 宽 + 24*2 padding 的窄屏上必然溢出，用 min() 兜住。
          minWidth: 'min(360px, 100%)',
          maxWidth: 420,
          boxShadow: 'var(--shadow-lg)',
          // 内联样式只能写一个长度单位：用全平台可用的 `vh`。
          maxHeight: 'calc(100vh - 48px)',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          // auto margin：内容高于可视视口时归零、卡片回到顶部，否则 flex 居中会把顶部裁掉。
          marginTop: 'auto',
          marginBottom: 'auto',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          aria-hidden
          style={{
            width: 56,
            height: 56,
            borderRadius: '50%',
            background: 'color-mix(in srgb, var(--accent) 14%, var(--bg-overlay))',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 26,
          }}
        >
          🔒
        </div>

        <div style={{ textAlign: 'center' }}>
          <div
            style={{ fontSize: 18, fontWeight: 700, color: 'var(--fg-strong)', marginBottom: 6 }}
          >
            OpenAWork 已锁定
          </div>
          <div style={{ fontSize: 12, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
            请输入解锁 PIN 继续使用
          </div>
        </div>

        <PinInput
          value={pin}
          length={pinDigits}
          onChange={(next) => {
            setPin(next);
            if (lockoutSeconds === 0) setError(null);
          }}
          onComplete={(value) => void submit(value)}
          autoFocus
          disabled={verifying || lockoutSeconds > 0}
          error={!!error}
          ariaLabel="PIN 输入"
        />

        <div style={{ minHeight: 18, fontSize: 12, color: 'var(--danger)' }}>
          {lockoutSeconds > 0 ? (
            <span>已锁定，剩余 {formatLockoutHint(lockoutSeconds)}</span>
          ) : error ? (
            error
          ) : verifying ? (
            <span style={{ color: 'var(--fg-muted)' }}>验证中…</span>
          ) : null}
        </div>

        <div
          style={{ fontSize: 10, color: 'var(--fg-muted)', textAlign: 'center', lineHeight: 1.5 }}
        >
          忘记 PIN？请在桌面端可用时进入「设置 → 桌面端 → 解锁 PIN」， 或手动删除{' '}
          <code>~/.openAwork/desktop-settings.json</code> 中的 <code>pinHash</code> 字段。
        </div>
      </div>
    </div>
  );
}
