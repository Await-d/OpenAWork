/**
 * 弹窗外壳：遮罩 + 卡片 + 可滚动内容区。
 *
 * ## 为什么需要它（「内容一多就关不掉」的根因）
 *
 * 项目里的弹窗长期是各写一套「`position: fixed; inset: 0` + flex 居中 + 卡片」，
 * 卡片没有高度上限、内容区没有滚动。于是内容一多就把卡片撑到超过视口：
 *
 * 1. `align-items: center` / `justify-content: center` 在内容高于容器时，溢出会向
 *    **上下两侧**同时扩展，而滚动容器只能向下滚 —— 顶部那半截永远滚不到（flexbox
 *    的经典行为：负向溢出不可滚动）；
 * 2. 关闭按钮在 header（顶部）、动作按钮在 footer（底部），两者一起被挤出视口；
 * 3. 很多弹窗只支持「点按钮关闭」（没有 Esc、没有点遮罩关闭），一旦按钮看不见，
 *    弹窗就**真的关不掉**了 —— 移动端没有 Esc，必然卡死，只能刷新页面。
 *
 * 所以这里把三件事一次性钉死：
 *
 * - **卡片高度上限**：`max-height: calc(100dvh - 2 * padding)`（`dvh` 不支持的浏览器
 *   回落到 `vh`；小屏另有一档更小的 padding 与上限），卡片自身永远不超出视口；
 * - **只有内容区滚动**：`ModalHeader` / `ModalFooter` 是 `flex: 0 0 auto`，
 *   中间 `ModalBody` 承担 `overflow-y: auto` + `min-height: 0`（flex 子项默认
 *   `min-height: auto`，会把内容高度当成最小高度，不写 `min-height: 0` 滚动区不生效）；
 * - **三条关闭通道恒在**：Esc、点击遮罩、调用方自己的关闭按钮。`onDismiss` 不传时
 *   前两条自动不生效（锁屏这类不该被随手关掉的场景）。
 *
 * ## 用法
 *
 * ```tsx
 * <ModalShell ariaLabel="选择重试方式" onDismiss={onClose} maxWidth={520} zIndex={70}>
 *   <ModalHeader>…标题…</ModalHeader>
 *   <ModalBody>…可能很长、需要滚动的内容…</ModalBody>
 *   <ModalFooter>…按钮…</ModalFooter>
 * </ModalShell>
 * ```
 *
 * **不要把长内容放进 `ModalHeader` / `ModalFooter`**：那两段刻意不滚动，放进去等于
 * 把上面这套问题原样搬回来。需要「整卡都滚」时，把内容全塞进 `ModalBody`。
 *
 * ## 叠层
 *
 * Esc 只由**最上层**的弹窗响应（模块级栈）：确认框叠在业务弹窗上时，按一次 Esc
 * 只关掉确认框；否则一次 Esc 会把两层一起关掉，而调用方的 `await` 还在等结果。
 */
import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useModalFocusManagement } from './modal-focus.js';

/** 遮罩内边距（大屏）。小屏另有一档（`MODAL_SHELL_COMPACT_PADDING_PX`）。 */
export const MODAL_SHELL_PADDING_PX = 24;
/** 遮罩内边距（小屏，`max-width: 480px`）。 */
export const MODAL_SHELL_COMPACT_PADDING_PX = 12;

/**
 * 内联注入的样式：只有 max-height 的 `dvh` 回落与动画需要「同一条规则写两遍」，
 * 内联 style 表达不了，因此走 `<style>`（与 `app-dialogs.tsx` 同模式）。
 */
const MODAL_SHELL_STYLES = `
[data-modal-card] {
  max-height: calc(100vh - ${MODAL_SHELL_PADDING_PX * 2}px);
  max-height: calc(100dvh - ${MODAL_SHELL_PADDING_PX * 2}px);
}
@keyframes modal-shell-overlay-in { from { opacity: 0 } to { opacity: 1 } }
@keyframes modal-shell-card-in {
  from { opacity: 0; transform: translateY(12px) scale(0.985) }
  to { opacity: 1; transform: none }
}
[data-modal-overlay] { animation: modal-shell-overlay-in 160ms ease-out }
[data-modal-card] { animation: modal-shell-card-in 200ms cubic-bezier(0.16, 1, 0.3, 1) }
@media (max-width: 480px) {
  [data-modal-overlay] {
    padding: ${MODAL_SHELL_COMPACT_PADDING_PX}px !important;
  }
  [data-modal-card] {
    max-height: calc(100vh - ${MODAL_SHELL_COMPACT_PADDING_PX * 2}px);
    max-height: calc(100dvh - ${MODAL_SHELL_COMPACT_PADDING_PX * 2}px);
  }
}
@media (prefers-reduced-motion: reduce) {
  [data-modal-overlay],
  [data-modal-card] { animation: none !important }
}
`;

/**
 * 叠层栈：只有最后压入的那一个响应 Esc。
 *
 * 用 `symbol` 而非组件实例做身份，避免 React 严格模式下 effect 双跑时的误判
 * （双跑会 push → pop → push，最终仍在栈顶，行为正确）。
 */
const escapeStack: symbol[] = [];

function useTopmostEscape(handler: (() => void) | null): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const enabled = handler !== null;
  const idRef = useRef<symbol>(Symbol('modal-shell'));

  useEffect(() => {
    if (!enabled) return;
    const id = idRef.current;
    escapeStack.push(id);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (escapeStack[escapeStack.length - 1] !== id) return;
      // 阻止默认行为后再关闭：否则某些宿主（桌面 WebView）会把 Esc 继续传给下一层。
      event.preventDefault();
      handlerRef.current?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      const index = escapeStack.lastIndexOf(id);
      if (index !== -1) escapeStack.splice(index, 1);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [enabled]);
}

export interface ModalShellProps {
  /** 无可见标题时的无障碍名称（与 `ariaLabelledBy` 二选一）。 */
  ariaLabel?: string;
  /** 可见标题元素的 id（推荐：标题用 `ModalHeader` 渲染时传它）。 */
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  /**
   * Esc / 点击遮罩的统一出口，语义必须是「取消，不做任何动作」。
   * 不传时 Esc 与遮罩点击都不生效（锁屏等场景）。
   */
  onDismiss?: () => void;
  /** 关闭目标本身是危险动作时（例如「放弃未保存内容」）不要绑在 Esc 上。 */
  closeOnEscape?: boolean;
  dismissOnBackdrop?: boolean;
  /** 卡片最大宽度（px），默认 520。 */
  maxWidth?: number;
  /**
   * 卡片高度上限；缺省走注入 CSS 里的 `calc(100dvh - 2 * padding)`（`vh` 兜底）。
   *
   * 传值时是**内联样式**，只能写一个长度单位 —— 请用 `vh` 而不是 `dvh`，
   * 否则不支持 `dvh` 的浏览器会整条忽略该声明，退回「没有高度上限」。
   */
  maxHeight?: string;
  zIndex?: number;
  testId?: string;
  /** 遮罩上的 test id（部分既有测试用遮罩模拟「点击空白处」）。 */
  overlayTestId?: string;
  /** 透传到遮罩 / 卡片上的额外 `data-*`（保留既有测试选择器）。 */
  overlayData?: Record<string, string>;
  cardData?: Record<string, string>;
  overlayStyle?: CSSProperties;
  cardStyle?: CSSProperties;
  children: ReactNode;
}

/**
 * 渲染到 `document.body` 的弹窗外壳。
 *
 * 只在需要弹出时挂载（调用方用 `open &&` 或 `if (!open) return null` 控制），
 * 这样 Esc 栈与动画都按「一次打开」为单位生效。
 */
export function ModalShell({
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  onDismiss,
  closeOnEscape = true,
  dismissOnBackdrop = true,
  maxWidth = 520,
  maxHeight,
  zIndex = 10000,
  testId,
  overlayTestId,
  overlayData,
  cardData,
  overlayStyle,
  cardStyle,
  children,
}: ModalShellProps) {
  useTopmostEscape(onDismiss && closeOnEscape ? onDismiss : null);
  const cardRef = useRef<HTMLElement | null>(null);
  useModalFocusManagement(cardRef);

  const overlay: CSSProperties = {
    position: 'fixed',
    inset: 0,
    zIndex,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    padding: MODAL_SHELL_PADDING_PX,
    // 兜底：卡片有 max-height 时不会走到这里；万一调用方给了 min-height，
    // 遮罩仍能整体滚动，而不是把内容裁掉。
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    background: 'color-mix(in srgb, var(--bg-base) 62%, transparent)',
    backdropFilter: 'blur(10px) saturate(120%)',
    ...overlayStyle,
  };

  const card: CSSProperties = {
    width: `min(${maxWidth}px, 100%)`,
    display: 'flex',
    flexDirection: 'column',
    // flex 子项默认 min-height:auto，会让内容把卡片顶回超屏；必须显式归零。
    minHeight: 0,
    overflow: 'hidden',
    // 垂直居中靠 auto margin，**不靠 overlay 的 justify-content: center**：
    // 一旦卡片真的比视口还高（例如调用方传了 90vh），flex 居中会把内容向上下两侧
    // 溢出，而滚动容器只能向下滚 —— 顶部那截永远滚不到（本文件要解决的就是这个）。
    // auto margin 在剩余空间为负时按 0 处理，卡片会回到顶部开始排列、可完整滚动。
    marginTop: 'auto',
    marginBottom: 'auto',
    // 让调用方能在卡内用 absolute 定位（例如右上角关闭按钮）。
    position: 'relative',
    borderRadius: 'var(--radius-xl, 16px)',
    border: '1px solid var(--border-emphasis)',
    background:
      'linear-gradient(180deg, color-mix(in srgb, var(--bg-elevated) 72%, var(--bg-overlay)) 0%, var(--bg-overlay) 100%)',
    boxShadow: 'var(--shadow-lg)',
    ...(maxHeight ? { maxHeight } : null),
    ...cardStyle,
  };

  return createPortal(
    <>
      <style>{MODAL_SHELL_STYLES}</style>
      <div
        {...overlayData}
        data-modal-overlay="true"
        data-testid={overlayTestId}
        style={overlay}
        onClick={
          dismissOnBackdrop && onDismiss
            ? (event) => {
                if (event.target === event.currentTarget) onDismiss();
              }
            : undefined
        }
      >
        <section
          {...cardData}
          ref={cardRef}
          data-modal-card="true"
          data-testid={testId}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          tabIndex={-1}
          style={{ outline: 'none', ...card }}
        >
          {children}
        </section>
      </div>
    </>,
    document.body,
  );
}

export interface ModalSectionProps {
  children: ReactNode;
  style?: CSSProperties;
}

/** 固定头（不滚动）。长内容不要放这里。 */
export function ModalHeader({ children, style }: ModalSectionProps) {
  return (
    <div data-modal-header="true" style={{ flex: '0 0 auto', ...style }}>
      {children}
    </div>
  );
}

/**
 * 滚动内容区。**长内容唯一该放的地方**。
 *
 * `minHeight: 0` 与 `overflowY: auto` 是一对：少了前者，flex 布局会把内容高度当成
 * 最小高度，滚动区永远不会出现。
 */
export function ModalBody({ children, style }: ModalSectionProps) {
  return (
    <div
      data-modal-body="true"
      style={{
        flex: '1 1 auto',
        minHeight: 0,
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/** 固定脚（不滚动）。动作按钮放这里，才能保证内容再长也点得到。 */
export function ModalFooter({ children, style }: ModalSectionProps) {
  return (
    <div data-modal-footer="true" style={{ flex: '0 0 auto', ...style }}>
      {children}
    </div>
  );
}
