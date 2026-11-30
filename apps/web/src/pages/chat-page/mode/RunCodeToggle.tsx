import type { CSSProperties } from 'react';
import './RunCodeToggle.css';

interface RunCodeToggleProps {
  /** `true` = 本会话禁用 `run_code`（工具从模型工具面移除）。 */
  disabled: boolean;
  onChange: (disabled: boolean) => void;
  style?: CSSProperties;
}

/**
 * 会话级「PTC 模式」开关（`run_code`）。
 *
 * 与 `DialogueModeToggle` **并列但不同轴**：对话模式是「这次对话要做什么」，
 * 本开关是「允许不允许模型用 PTC 模式」。两者正交，因此刻意做成独立控件而不是
 * 第 4 个模式——模式是单值，塞进去就没法同时表达「程序员模式 + 禁用 PTC 模式」。
 *
 * 视觉上复用模式按钮的胶囊语言（同高、同圆角、同字号），让它读起来是「同一排
 * 控件」而不是外挂物；但用**状态点**区分语义：模式是选中态（填充底色），本开关
 * 是开关态（点 + 文字变色）。
 *
 * 关闭态刻意保持中性色而不是 danger 色：禁用 PTC 模式是**正常选择**，不是错误状态。
 */
export default function RunCodeToggle({ disabled, onChange, style }: RunCodeToggleProps) {
  const enabled = !disabled;

  return (
    <button
      className="run-code-toggle"
      type="button"
      data-testid="run-code-toggle"
      data-on={enabled ? 'true' : 'false'}
      aria-pressed={enabled}
      aria-label={enabled ? 'PTC 模式已开启，点击关闭' : 'PTC 模式已关闭，点击开启'}
      title={
        enabled
          ? 'PTC 模式已开启：模型可在本会话用 run_code 编排工具调用（每次调用仍需审批）'
          : 'PTC 模式已关闭：本会话不向模型提供 run_code'
      }
      style={style}
      onClick={() => onChange(enabled)}
    >
      <span className="run-code-toggle__dot" aria-hidden="true" />
      <svg
        width="11"
        height="11"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <polyline points="4 17 10 11 4 5" />
        <line x1="12" y1="19" x2="20" y2="19" />
      </svg>
      <span className="run-code-toggle__label">PTC 模式</span>
    </button>
  );
}
