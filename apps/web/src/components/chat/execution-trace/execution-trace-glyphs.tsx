/**
 * 「简洁」档行首的 16px 图标 —— 参考实现里每一行都带一个图标（活动行一副「眼镜」、
 * 思考行一个「星芒」），行首有图标的行在竖排列表里更容易被扫读：用户靠形状就能分出
 * 「这行是模型在想」还是「这行在动工具」，不必逐字读中文。
 *
 * ## 为什么自带 SVG 而不是复用 `ToolGlyph`
 *
 * `ToolGlyph` 的入参是 `toolName`（内部映射到图标键），而这两处要表达的是**行的类别**
 * 而不是某个工具；为了拿一个「思考」图标去传一个假的工具名，会让图标与工具名的映射
 * 变成隐式契约——那边改一次映射，这里静默变成另一个图标。
 *
 * 尺寸固定 16（与 `--line-height-compact` 量级一致），颜色一律 `currentColor`：主题与
 * hover 态由宿主行的 `color` 决定，图标自己不做配色决策。
 */

export function ActivityGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg
      className="execution-trace-glyph"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      {/* 「眼镜」= 观察 / 活动：两片镜片 + 鼻梁 + 镜腿 */}
      <circle cx="5.1" cy="9.1" r="2.6" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="10.9" cy="9.1" r="2.6" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M7.7 9.1h.6M2.5 8.1 1.3 7.1M13.5 8.1l1.2-1"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function ThoughtGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg
      className="execution-trace-glyph"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      {/* 四角星芒 = 思考：与工具行的形状差异足够大，扫读时不会混 */}
      <path
        d="M8 1.8 9.35 6.65 14.2 8 9.35 9.35 8 14.2 6.65 9.35 1.8 8 6.65 6.65Z"
        fill="currentColor"
        fillOpacity="0.85"
      />
    </svg>
  );
}
