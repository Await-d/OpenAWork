/**
 * 状态栈通用条 —— composer 上方「纯状态、无动作」类提示的统一实现。
 *
 * 使用方：`ChatSnapshotSyncBar`（快照同步）、`SessionRunQueueBar`（排队）。
 * 两者此前各自复制了一份样式与延迟显形逻辑，且形态与状态栈里的邻居（运行状态条、
 * 流错误条）不一致：它们是「满宽贴边条」，邻居是「860 居中圆角卡片」。宽屏下同时出现
 * 时非常割裂。现在几何与配色统一由 `status-stack-tone.ts` 提供，本文件负责行为。
 *
 * 三条刻意保留的行为（改动前务必理解）：
 *  - **延迟显形**（`delayMs`）：请求很快时提示只闪一帧反而更吵，延迟后仍未就绪才出现；
 *  - **高度过渡**：展开 / 收起只压缩 / 释放**消息区**（滚动区 `flex: 1`、composer 贴底），
 *    composer 位置不动。瞬跳会让滚动视口在 34px 上突变，等同一次布局抖动；
 *  - **文案只在展开时写入 DOM**：外层 live region 常驻是为了高度过渡，而 live region
 *    的**初始内容不播报**（只响应变化）。若文案跟着常驻，展开只是把 `aria-hidden` 切掉，
 *    屏幕阅读器会静默略过这条提示。
 */
import type { CSSProperties } from 'react';
import { useEffect, useState } from 'react';
import { STATUS_STACK_CARD_STYLE, STATUS_STACK_TONES } from './status-stack-tone.js';
import type { StatusStackTone } from './status-stack-tone.js';

/** 卡片固定高度：高度过渡的目标值必须是确定量，否则收起方向会漏还 / 多还高度。 */
const CARD_HEIGHT = 28;

/** 卡片与下一个状态栈成员之间的留白（展开时一并计入外层高度）。 */
const PAD_BOTTOM = 6;

const BLOCK_HEIGHT = CARD_HEIGHT + PAD_BOTTOM;

const FOLD_MS = 160;

/**
 * 外层常驻 DOM 只做高度 / 透明度过渡。
 *
 * 不用「展开才挂载」：那需要在挂载后追加一帧才能触发过渡（否则初始高度直接是
 * `BLOCK_HEIGHT`，动画不生效），多一次时序状态机；常驻 + `height: 0` 更简单，且
 * `overflow: hidden` 下不占布局、`aria-hidden` 挡住辅助技术。
 */
const WRAP_STYLE: CSSProperties = {
  flexShrink: 0,
  overflow: 'hidden',
  transition: `height ${FOLD_MS}ms ease-out, opacity ${FOLD_MS}ms ease-out`,
};

/** 横向留白与卡片下间距放在内层：外层高度必须是纯 `0 / BLOCK_HEIGHT`，收起才能真的归零。 */
const PAD_STYLE: CSSProperties = {
  padding: `0 10px ${PAD_BOTTOM}px`,
};

const DOT_STYLE: CSSProperties = {
  width: 6,
  height: 6,
  borderRadius: '50%',
  flexShrink: 0,
};

const LABEL_STYLE: CSSProperties = {
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--fg-strong)',
  // 375 视口下文案仍可能超出：留给省略号而不是撑破卡片。
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

export interface StatusStackBarProps {
  /** 外层容器的 `data-testid`（单测与真实浏览器验收都以它为锚点）。 */
  testId: string;
  /** 是否需要显形：true 时延迟 `delayMs` 后展开，false 立即收起（不等延迟）。 */
  active: boolean;
  /** 展开后写入的文案。 */
  label: string;
  /** 语义色：进行中用 accent，等待 / 待处理用 warning。 */
  tone: StatusStackTone;
  /** 显形延迟，挡住「一闪而过」的噪声。 */
  delayMs: number;
  /** 状态点是否呼吸（`styles/loaders.css` 的 `omo-session-running-dot`）。 */
  animatedDot?: boolean;
}

export function StatusStackBar({
  testId,
  active,
  label,
  tone,
  delayMs,
  animatedDot = false,
}: StatusStackBarProps) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!active) {
      setExpanded(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setExpanded(true);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [active, delayMs]);

  const toneStyle = STATUS_STACK_TONES[tone];

  return (
    <div
      data-testid={testId}
      data-visible={expanded ? 'true' : 'false'}
      role="status"
      aria-busy={expanded ? 'true' : 'false'}
      aria-live="polite"
      aria-hidden={!expanded}
      style={{
        ...WRAP_STYLE,
        height: expanded ? BLOCK_HEIGHT : 0,
        opacity: expanded ? 1 : 0,
      }}
    >
      <div style={PAD_STYLE}>
        <div
          data-part="card"
          style={{
            ...STATUS_STACK_CARD_STYLE,
            height: CARD_HEIGHT,
            // 左对齐而非居中：同栈的运行状态条就是「圆点在左、文案左起」，两条并排时
            // 居中的那条会显得是另一套组件。右侧留空由 flex 自然吸收。
            justifyContent: 'flex-start',
            background: toneStyle.background,
            border: toneStyle.border,
          }}
        >
          <span
            data-part="dot"
            aria-hidden="true"
            className={animatedDot ? 'omo-session-running-dot' : undefined}
            style={{
              ...DOT_STYLE,
              background: toneStyle.dotColor,
              boxShadow: toneStyle.dotShadow,
            }}
          />
          <span data-part="label" style={LABEL_STYLE}>
            {expanded ? label : ''}
          </span>
        </div>
      </div>
    </div>
  );
}
