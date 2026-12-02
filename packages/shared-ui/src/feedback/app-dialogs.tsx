/**
 * 应用内模态对话框（替代 `window.confirm` / `window.prompt`）。
 *
 * 为什么必须有它：原生对话框会**阻塞主线程**（流式输出、终端心跳全部停住）、
 * 完全脱离应用主题、无法承载校验与「不可逆 / 危险」语义，桌面端（Tauri webview）里
 * 外观还不受应用控制。所有「必须由用户回答才能继续」的入口统一走这里。
 *
 * 两个命令式 API（与 `toast()` 同风格，不需要 hook）：
 *
 * ```ts
 * if (!(await confirmAction({ title: '删除文件', description: '…', tone: 'danger' }))) return;
 * const name = await promptAction({ title: '重命名', label: '新名称', defaultValue: 'a.ts' });
 * if (name === null) return; // 用户取消
 * ```
 *
 * 宿主 `<AppDialogHost />` 在应用根挂一次（web / desktop 各自的 `App.tsx`），
 * **两类请求共用一个队列**——并发的确认与输入框不会叠在一起，永远串行出现。
 *
 * 语义约定（与 `AppDialog` 一致）：
 * - 右上角 X / Esc / 点击遮罩 / 取消按钮 = **取消**，Promise resolve(false)，不做任何动作；
 * - 只有确认按钮 resolve(true)；
 * - 初始焦点给**取消**（与 `BackgroundTaskConfirmDialog` / `BatchStopSubAgentsControl`
 *   同口径），避免回车误触发不可逆操作。
 *
 * 三条不变量：
 * 1. **同一时刻只显示一个**，后到的请求排队（FIFO）——同时点两个删除不该丢掉其中一个；
 * 2. **宿主卸载时把未决请求收成「取消」**：Promise 永远 pending 会让调用方静默卡在
 *    `await` 上（例如路由切换后那次删除既不执行也不报错，用户以为点了没反应）；
 * 3. 宿主未挂载时退化为原生 `confirm` 而不是静默 resolve(false)：未挂载是接线问题，
 *    降级成原生确认仍能完成操作；静默拒绝会让功能整体失效且没有任何线索。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { isImeComposingNativeEvent } from '../utils/ime-composition.js';
import { ModalBody, ModalFooter, ModalHeader, ModalShell } from './modal-shell.js';

/** `danger` = 不可逆 / 破坏性操作（珊瑚主按钮），`default` = 普通确认（靛青）。 */
export type ConfirmDialogTone = 'default' | 'danger';

export interface ConfirmDialogOptions {
  /** 标题：一句话说清「在确认什么」。 */
  readonly title: string;
  /** 说明：这次操作会做什么、后果是什么（必填，不允许只给一个标题）。 */
  readonly description: string;
  /** 可选：目标对象 / 影响范围的单行补充（渲染成弱化的信息块）。 */
  readonly detail?: string;
  /** 确认按钮文案，默认「确认」。危险操作建议写明动作（如「删除」「回滚」）。 */
  readonly confirmLabel?: string;
  /** 取消按钮文案，默认「取消」。 */
  readonly cancelLabel?: string;
  readonly tone?: ConfirmDialogTone;
}

export interface PromptDialogOptions {
  /** 标题：一句话说清「在输入什么」。 */
  readonly title: string;
  /** 说明：这个值会被用来做什么（可省略，但建议给）。 */
  readonly description?: string;
  /** 输入框标签（必填：只有占位符时，输入后标签就消失了）。 */
  readonly label: string;
  /** 初始值，打开时**全选**（与原生 prompt 一致：直接输入即覆盖）。 */
  readonly defaultValue?: string;
  readonly placeholder?: string;
  /** 确认按钮文案，默认「确定」。 */
  readonly confirmLabel?: string;
  /** 取消按钮文案，默认「取消」。 */
  readonly cancelLabel?: string;
  /**
   * 同步校验：返回错误文案则**内联显示并阻止提交**（弹窗不关）；返回 `null` 表示通过。
   * 收到的是已 `trim` 的值。
   */
  readonly validate?: (value: string) => string | null;
  /** 是否允许空值，默认 `false`（trim 后为空即报「不能为空」）。 */
  readonly allowEmpty?: boolean;
}

interface ConfirmRequest extends ConfirmDialogOptions {
  readonly kind: 'confirm';
  readonly id: number;
  readonly resolve: (confirmed: boolean) => void;
}

interface PromptRequest extends PromptDialogOptions {
  readonly kind: 'prompt';
  readonly id: number;
  readonly resolve: (value: string | null) => void;
}

/** 宿主队列里的一项：两类模态共用一条 FIFO，天然不会叠加。 */
type DialogRequest = ConfirmRequest | PromptRequest;

type DialogEnqueue = (request: DialogRequest) => void;

/**
 * 宿主注册的入队函数。模块级单例（与 `ToastNotification` 的 `_addToast` 同模式）：
 * 调用方不需要 hook，也不受 React 树层级限制。
 */
let enqueueDialog: DialogEnqueue | null = null;

let requestSeq = 0;

function buildFallbackMessage(options: ConfirmDialogOptions): string {
  const lines = [options.title, '', options.description];
  if (options.detail) lines.push('', options.detail);
  return lines.join('\n');
}

/**
 * 宿主未挂载时的降级路径。**只应出现在接线缺失的场景**（正常运行时宿主恒在
 * 应用根），因此这里必须留下 warn：静默降级会让「弹窗没出现」变成一个查不到的现象。
 */
function fallbackToNativeConfirm(options: ConfirmDialogOptions): boolean {
  if (typeof globalThis.window === 'undefined') return false;
  if (typeof globalThis.window.confirm !== 'function') return false;
  try {
    // 以 window 为接收者直接调用：先把方法取成局部变量会丢 `this`
    // （jsdom / 某些 polyfill 的实现依赖它），ESLint 的 unbound-method 也会报错。
    return globalThis.window.confirm(buildFallbackMessage(options));
  } catch (error) {
    console.warn('[confirmAction] 宿主未挂载且原生确认不可用', error);
    return false;
  }
}

/**
 * 弹出应用内确认框，resolve `true` 表示用户确认。
 *
 * 调用方一律 `await`（或 `void` + 内部 async 包装）——**不要**把它塞进同步的
 * `if` 条件里：返回值是 Promise，恒为真值。
 */
export function confirmAction(options: ConfirmDialogOptions): Promise<boolean> {
  // 先取出局部引用：模块级 `let` 在 Promise executor 里会被 TS 判成「可能已被改成 null」。
  const enqueue = enqueueDialog;
  if (!enqueue) {
    console.warn('[confirmAction] 未找到 <AppDialogHost />，已降级为原生确认框');
    return Promise.resolve(fallbackToNativeConfirm(options));
  }
  return new Promise<boolean>((resolve) => {
    requestSeq += 1;
    enqueue({ ...options, kind: 'confirm', id: requestSeq, resolve });
  });
}

/**
 * 输入框的降级路径（宿主未挂载时）。与 confirm 同口径：宁可退化为原生输入框，
 * 也不要静默返回 null——那会让「重命名 / 新建」在接线缺失时整体失效且没有线索。
 */
function fallbackToNativePrompt(options: PromptDialogOptions): string | null {
  if (typeof globalThis.window === 'undefined') return null;
  if (typeof globalThis.window.prompt !== 'function') return null;
  try {
    const answer = globalThis.window.prompt(
      options.description ?? options.title,
      options.defaultValue ?? '',
    );
    if (answer === null) return null;
    const trimmed = answer.trim();
    if (trimmed === '' && options.allowEmpty !== true) return null;
    return trimmed;
  } catch (error) {
    console.warn('[promptAction] 宿主未挂载且原生输入框不可用', error);
    return null;
  }
}

/**
 * 弹出应用内输入框，resolve 用户输入（已 trim）或 `null`（取消）。
 *
 * 与 `confirmAction` 共用同一个宿主队列：**同一时刻只有一个模态**，不会出现
 * 「输入框叠在确认框上」。校验失败不会关闭弹窗，错误内联显示。
 */
export function promptAction(options: PromptDialogOptions): Promise<string | null> {
  const enqueue = enqueueDialog;
  if (!enqueue) {
    console.warn('[promptAction] 未找到 <AppDialogHost />，已降级为原生输入框');
    return Promise.resolve(fallbackToNativePrompt(options));
  }
  return new Promise<string | null>((resolve) => {
    requestSeq += 1;
    enqueue({ ...options, kind: 'prompt', id: requestSeq, resolve });
  });
}

// ── 外观（与 AppDialog 同款视觉语言，避免两套弹窗长得不一样） ──────────────
//
// 遮罩 / 卡片外框 / 入场动画 / Esc / 点击遮罩关闭统一由 `ModalShell` 提供：
// 这里只保留业务内容（徽标、标题、详情、输入框、按钮）。

function WarningGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 4.5 21 20H3L12 4.5Z" />
      <path d="M12 10v4.5" />
      <path d="M12 17.2h.01" />
    </svg>
  );
}

function QuestionGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.4a2.5 2.5 0 1 1 3.3 2.4c-.6.2-.9.7-.9 1.3v.4" />
      <path d="M12 16.6h.01" />
    </svg>
  );
}

function CloseGlyph() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.1}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

/** 焦点环：与全局约定一致（accent 2px outline + 4px subtle shadow）。 */
const FOCUS_RING = {
  outline: '2px solid var(--accent)',
  outlineOffset: 2,
  boxShadow: '0 0 0 4px var(--accent-subtle)',
} as const;

function DialogButton({
  tone,
  label,
  buttonRef,
  testId,
  onClick,
}: {
  tone: 'primary' | 'secondary' | 'danger';
  label: string;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  testId: string;
  onClick: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  const skin: CSSProperties =
    tone === 'primary'
      ? {
          border: '1px solid var(--accent-border)',
          background: hovered ? 'var(--accent-hover)' : 'var(--accent)',
          color: 'var(--fg-on-accent)',
          boxShadow: 'var(--shadow-glow)',
        }
      : tone === 'danger'
        ? {
            border:
              '1px solid var(--danger-border, color-mix(in srgb, var(--danger, #f87171) 45%, transparent))',
            background: hovered
              ? 'color-mix(in srgb, var(--danger, #f87171) 16%, transparent)'
              : 'var(--danger, #f87171)',
            color: hovered ? 'var(--danger, #f87171)' : 'var(--fg-on-accent)',
            boxShadow: 'var(--shadow-glow)',
          }
        : {
            border: `1px solid ${hovered ? 'var(--border-strong)' : 'var(--border-default)'}`,
            background: hovered ? 'var(--bg-hover)' : 'transparent',
            color: 'var(--fg-default)',
          };

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid={testId}
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 7,
        padding: '8px 14px',
        borderRadius: 10,
        fontSize: 12.5,
        fontWeight: 650,
        lineHeight: 1,
        whiteSpace: 'nowrap',
        cursor: 'pointer',
        transition: 'background 140ms ease, border-color 140ms ease, color 140ms ease',
        ...skin,
        ...(focused ? FOCUS_RING : {}),
      }}
    >
      {label}
    </button>
  );
}

function ConfirmDialogView({
  request,
  onSettle,
}: {
  request: ConfirmRequest;
  onSettle: (confirmed: boolean) => void;
}) {
  const titleId = useId();
  const descId = useId();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const [closeHovered, setCloseHovered] = useState(false);
  const tone = request.tone ?? 'default';

  // 打开时聚焦「取消」：危险操作不该让回车落到确认上。
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  // 关闭后把焦点还给触发元素：模态消失而焦点掉到 body 上，键盘用户会丢失位置。
  useEffect(() => {
    const active = document.activeElement;
    const previous = active instanceof HTMLElement ? active : null;
    return () => {
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  // Esc = 取消；Tab 在弹窗内的三个可聚焦元素之间循环（避免焦点跑到背后的页面）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Esc 由 `ModalShell` 统一处理（只让最上层响应），这里只保留 Tab 循环。
      // 保留本地 Esc 会变成一次按键结算两轮请求（队列 head 被取两次）。
      if (event.key !== 'Tab') return;
      const ring = [closeRef.current, cancelRef.current, confirmRef.current].filter(
        (element): element is HTMLButtonElement => element !== null,
      );
      if (ring.length === 0) return;
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onSettle]);

  if (typeof document === 'undefined') return null;

  const badgeSkin: CSSProperties =
    tone === 'danger'
      ? {
          width: 40,
          height: 40,
          borderRadius: 12,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          border: '1px solid var(--danger-border, transparent)',
          background:
            'var(--danger-muted, color-mix(in srgb, var(--danger, #f87171) 14%, transparent))',
          color: 'var(--danger, #f87171)',
        }
      : {
          width: 40,
          height: 40,
          borderRadius: 12,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          color: 'var(--fg-on-accent)',
          background: 'linear-gradient(140deg, var(--accent-hover), var(--accent-active))',
          boxShadow: 'var(--shadow-glow)',
        };

  return (
    <ModalShell
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      // Esc / 点击遮罩 = 取消：与「取消」按钮同语义，什么都不做。
      onDismiss={() => onSettle(false)}
      // 比 AppDialog（10000）再高一档：确认是「最后一道门」，被业务弹窗盖住等于
      // 用户看不到问题、调用方的 await 也永远不会结算。
      zIndex={10100}
      maxWidth={452}
      overlayTestId="app-confirm-dialog"
      overlayData={{ 'data-app-confirm-overlay': 'true' }}
      cardData={{ 'data-app-confirm-card': 'true' }}
    >
      <ModalHeader
        style={{ display: 'flex', alignItems: 'flex-start', gap: 14, padding: '20px 20px 16px' }}
      >
        <span style={badgeSkin} aria-hidden="true">
          {tone === 'danger' ? <WarningGlyph /> : <QuestionGlyph />}
        </span>
        <div style={{ flex: 1, minWidth: 0, paddingTop: 2 }}>
          <h2
            id={titleId}
            style={{
              margin: 0,
              fontSize: 15,
              fontWeight: 650,
              letterSpacing: '0.01em',
              color: 'var(--fg-strong)',
            }}
          >
            {request.title}
          </h2>
          <p
            id={descId}
            style={{
              margin: '4px 0 0',
              fontSize: 12,
              lineHeight: 1.55,
              color: 'var(--fg-muted)',
            }}
          >
            {request.description}
          </p>
        </div>
        <button
          ref={closeRef}
          type="button"
          data-testid="app-confirm-dialog-close"
          aria-label="关闭弹窗，不做任何操作"
          title="关闭（不做任何操作）"
          onClick={() => onSettle(false)}
          onMouseEnter={() => setCloseHovered(true)}
          onMouseLeave={() => setCloseHovered(false)}
          style={{
            width: 28,
            height: 28,
            flexShrink: 0,
            display: 'grid',
            placeItems: 'center',
            borderRadius: 8,
            border: '1px solid transparent',
            background: closeHovered ? 'var(--bg-hover)' : 'transparent',
            color: closeHovered ? 'var(--fg-strong)' : 'var(--fg-muted)',
            cursor: 'pointer',
          }}
        >
          <CloseGlyph />
        </button>
      </ModalHeader>

      {/* detail 可能是「要删除的 N 个文件」这类长清单：放滚动区，别把按钮顶出视口。 */}
      {request.detail ? (
        <ModalBody style={{ display: 'flex', padding: '0 20px 18px' }}>
          <div
            style={{
              flex: 1,
              minWidth: 0,
              padding: '8px 12px',
              borderRadius: 9,
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-overlay)',
              fontSize: 11,
              fontWeight: 600,
              color: 'var(--fg-strong)',
              overflowWrap: 'anywhere',
            }}
          >
            {request.detail}
          </div>
        </ModalBody>
      ) : null}

      <ModalFooter
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-end',
          gap: 8,
          padding: '14px 20px 18px',
          borderTop: '1px solid var(--border-subtle)',
          background: 'color-mix(in srgb, var(--bg-surface) 45%, transparent)',
        }}
      >
        <DialogButton
          tone="secondary"
          label={request.cancelLabel ?? '取消'}
          buttonRef={cancelRef}
          testId="app-confirm-dialog-cancel"
          onClick={() => onSettle(false)}
        />
        <DialogButton
          tone={tone === 'danger' ? 'danger' : 'primary'}
          label={request.confirmLabel ?? '确认'}
          buttonRef={confirmRef}
          testId="app-confirm-dialog-accept"
          onClick={() => onSettle(true)}
        />
      </ModalFooter>
    </ModalShell>
  );
}

function PromptDialogView({
  request,
  onSettle,
}: {
  request: PromptRequest;
  onSettle: (value: string | null) => void;
}) {
  const titleId = useId();
  const descId = useId();
  const inputId = useId();
  const errorId = useId();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [closeHovered, setCloseHovered] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [value, setValue] = useState(request.defaultValue ?? '');
  const [error, setError] = useState<string | null>(null);

  // 打开时聚焦输入框并**全选**初始值：与原生 prompt 一致，直接打字即覆盖。
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  // 关闭后把焦点还给触发元素（与 ConfirmDialogView 同口径）。
  useEffect(() => {
    const active = document.activeElement;
    const previous = active instanceof HTMLElement ? active : null;
    return () => {
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  const submit = useCallback(() => {
    const trimmed = value.trim();
    if (trimmed === '' && request.allowEmpty !== true) {
      setError('不能为空');
      inputRef.current?.focus();
      return;
    }
    const message = request.validate?.(trimmed) ?? null;
    if (message !== null) {
      setError(message);
      inputRef.current?.focus();
      return;
    }
    onSettle(trimmed);
  }, [onSettle, request, value]);

  // Esc = 取消；Enter = 提交（IME 组合态除外）；Tab 在弹窗内循环。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Esc 由 `ModalShell` 统一处理，这里只保留 Enter 提交与 Tab 循环。
      if (event.key === 'Enter' && !event.shiftKey) {
        // 中文输入法里 Enter 是「确认候选词」：不判 IME 会在选词时误提交。
        // 这里挂在 window 上，拿到的是原生事件，必须用 Native 版本（合成事件版本读 event.nativeEvent）。
        if (isImeComposingNativeEvent(event)) return;
        event.preventDefault();
        submit();
        return;
      }
      if (event.key !== 'Tab') return;
      const ring = [
        closeRef.current,
        inputRef.current,
        cancelRef.current,
        confirmRef.current,
      ].filter((element): element is HTMLButtonElement | HTMLInputElement => element !== null);
      if (ring.length === 0) return;
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onSettle, submit]);

  if (typeof document === 'undefined') return null;

  const hasError = error !== null;

  return (
    <ModalShell
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      // Esc / 点击遮罩 = 取消（resolve null），与「取消」按钮同语义。
      onDismiss={() => onSettle(null)}
      // 与确认弹窗同层级（10100）：两者共用一条队列，不会同时出现。
      zIndex={10100}
      maxWidth={452}
      overlayTestId="app-prompt-dialog"
      overlayData={{ 'data-app-prompt-overlay': 'true' }}
      cardData={{ 'data-app-prompt-card': 'true' }}
    >
      <ModalHeader
        style={{ display: 'flex', alignItems: 'flex-start', gap: 14, padding: '20px 20px 16px' }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 40,
            height: 40,
            borderRadius: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
            color: 'var(--fg-on-accent)',
            background: 'linear-gradient(140deg, var(--accent-hover), var(--accent-active))',
            boxShadow: 'var(--shadow-glow)',
          }}
        >
          <QuestionGlyph />
        </span>
        <div style={{ flex: 1, minWidth: 0, paddingTop: 2 }}>
          <h2
            id={titleId}
            style={{
              margin: 0,
              fontSize: 15,
              fontWeight: 650,
              letterSpacing: '0.01em',
              color: 'var(--fg-strong)',
            }}
          >
            {request.title}
          </h2>
          <p
            id={descId}
            style={{
              margin: '4px 0 0',
              fontSize: 12,
              lineHeight: 1.55,
              color: 'var(--fg-muted)',
            }}
          >
            {request.description ?? '请输入下面的内容后继续。'}
          </p>
        </div>
        <button
          ref={closeRef}
          type="button"
          data-testid="app-prompt-dialog-close"
          aria-label="关闭弹窗，不做任何操作"
          title="关闭（不做任何操作）"
          onClick={() => onSettle(null)}
          onMouseEnter={() => setCloseHovered(true)}
          onMouseLeave={() => setCloseHovered(false)}
          style={{
            width: 28,
            height: 28,
            flexShrink: 0,
            display: 'grid',
            placeItems: 'center',
            borderRadius: 8,
            border: '1px solid transparent',
            background: closeHovered ? 'var(--bg-hover)' : 'transparent',
            color: closeHovered ? 'var(--fg-strong)' : 'var(--fg-muted)',
            cursor: 'pointer',
          }}
        >
          <CloseGlyph />
        </button>
      </ModalHeader>

      <ModalBody
        style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '0 20px 18px' }}
      >
        <label
          htmlFor={inputId}
          style={{ fontSize: 11.5, fontWeight: 650, color: 'var(--fg-muted)' }}
        >
          {request.label}
        </label>
        <input
          id={inputId}
          ref={inputRef}
          value={value}
          placeholder={request.placeholder}
          aria-invalid={hasError}
          aria-describedby={hasError ? errorId : undefined}
          onChange={(event) => {
            setValue(event.target.value);
            // 边输边清错：保留红框会让用户以为新值也不合法。
            if (hasError) setError(null);
          }}
          onFocus={() => setInputFocused(true)}
          onBlur={() => setInputFocused(false)}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '9px 11px',
            borderRadius: 10,
            border: `1px solid ${hasError ? 'var(--danger)' : 'var(--border-default)'}`,
            background: 'var(--bg-overlay)',
            color: 'var(--fg-strong)',
            fontSize: 13,
            lineHeight: 1.4,
            ...(inputFocused ? FOCUS_RING : {}),
          }}
        />
        {hasError ? (
          <p
            id={errorId}
            role="alert"
            style={{ margin: 0, fontSize: 11.5, lineHeight: 1.5, color: 'var(--danger)' }}
          >
            {error}
          </p>
        ) : null}
      </ModalBody>

      <ModalFooter
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-end',
          gap: 8,
          padding: '14px 20px 18px',
          borderTop: '1px solid var(--border-subtle)',
          background: 'color-mix(in srgb, var(--bg-surface) 45%, transparent)',
        }}
      >
        <DialogButton
          tone="secondary"
          label={request.cancelLabel ?? '取消'}
          buttonRef={cancelRef}
          testId="app-prompt-dialog-cancel"
          onClick={() => onSettle(null)}
        />
        <DialogButton
          tone="primary"
          label={request.confirmLabel ?? '确定'}
          buttonRef={confirmRef}
          testId="app-prompt-dialog-accept"
          onClick={submit}
        />
      </ModalFooter>
    </ModalShell>
  );
}

/**
 * 应用内模态宿主：在应用根挂**一次**。
 *
 * 队列而不是单槽：并发的两次请求各自都要用户回答，覆盖式实现会让先到的那次
 * 永远 pending（调用方的 `await` 卡死）。confirm 与 prompt **共用这一条队列**，
 * 因此不会出现「输入框叠在确认框上」。
 */
export function AppDialogHost() {
  const [queue, setQueue] = useState<readonly DialogRequest[]>([]);
  // state 在 effect cleanup 里读不到最新值，队列另存一份 ref（卸载时要逐条收口）。
  const queueRef = useRef<readonly DialogRequest[]>([]);

  const publish = useCallback((next: readonly DialogRequest[]) => {
    queueRef.current = next;
    setQueue(next);
  }, []);

  useEffect(() => {
    const enqueue: DialogEnqueue = (request) => {
      publish([...queueRef.current, request]);
    };
    enqueueDialog = enqueue;
    return () => {
      // 只清自己注册的那个：宿主可能被重新挂载（路由 / 分支切换），
      // 无条件置 null 会把新宿主的注册抹掉。
      if (enqueueDialog === enqueue) enqueueDialog = null;
      const pending = queueRef.current;
      queueRef.current = [];
      // 卸载即收口：confirm 收成「取消」，prompt 收成 null（都不产生副作用）。
      for (const request of pending) {
        if (request.kind === 'confirm') request.resolve(false);
        else request.resolve(null);
      }
    };
  }, [publish]);

  const settleConfirm = useCallback(
    (confirmed: boolean) => {
      const [head, ...rest] = queueRef.current;
      publish(rest);
      if (head?.kind === 'confirm') head.resolve(confirmed);
    },
    [publish],
  );

  const settlePrompt = useCallback(
    (value: string | null) => {
      const [head, ...rest] = queueRef.current;
      publish(rest);
      if (head?.kind === 'prompt') head.resolve(value);
    },
    [publish],
  );

  const current = queue[0];
  if (!current) return null;
  if (current.kind === 'confirm') {
    return <ConfirmDialogView key={current.id} request={current} onSettle={settleConfirm} />;
  }
  return <PromptDialogView key={current.id} request={current} onSettle={settlePrompt} />;
}
