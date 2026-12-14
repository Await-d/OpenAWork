/**
 * SessionRowIcon — 会话行左侧的图标槽（会话标识 + 运行态状态点）。
 *
 * ## 为什么必须共用一份
 *
 * 这个槽位同时承载**两个**互不相干的信息：
 *
 * - **会话标识**：`metadata_json.icon`（emoji）优先，否则按对话模式给字形
 *   （coding → `</>`、programmer → 终端、其余 → 气泡）。
 * - **运行态状态点**：右下角 7px 圆点 —— 绿=运行中（带 pulse）、黄=等待处理、
 *   红=上次运行失败。
 *
 * 状态点寄生在图标槽里，而 `BaseSessionRow` 的 `running` / `stateLabel` 只影响
 * **时间槽位**的文案（「进行中」/「等待处理」）。所以「只传 running、不传 icon」
 * 的结果是：时间位有字，但**图标和状态点整块没有** —— 手机端「会话」面板
 * （`MobileSessionSwitcherSheet`）最初就是这样，看起来像「这个列表不支持状态」。
 *
 * 两份实现必然漂移（颜色、动画、aria 文案各改一处），因此收成唯一实现。
 *
 * ## 三条口径
 *
 * 1. **emoji 优先**：`metadata_json.icon` 是显式标识，优先于模式字形。
 * 2. **来源会话不走对话模式字形**（`isSourceManagedSessionMetadata`）：渠道 /
 *    定时任务没有「澄清 / 编程 / 程序员」模式，假模式字形会冒充它。
 * 3. **状态点只看调用方传进来的 `state_status`**：它必须是 `useSessions` 出口的
 *    聚合后值（`displaySessions`），否则会出现「子代理在跑、父会话图标不亮」。
 *    本组件不做任何聚合，也不读 store。
 */

import { useMemo } from 'react';
import {
  extractDialogueMode,
  extractSessionIcon,
  isSourceManagedSessionMetadata,
} from '../../../utils/session/session-metadata.js';
import {
  formatSessionStatusDotLabel,
  resolveSessionStatusDot,
} from '../../../utils/session/session-state-label.js';

/**
 * 图标槽需要的最小会话字段集。
 *
 * 刻意不用 `useSessions` 的 `Session`：本组件只关心这三个字段，收窄入参能让
 * 手机端面板、侧栏行、测试夹具共用同一份形状，也不会把「会话列表 hook」拖进
 * 纯展示组件。
 */
export interface SessionRowIconSession {
  metadata_json?: string;
  state_status?: 'idle' | 'running' | 'paused';
  last_turn_status?: 'completed' | 'cancelled' | 'error' | null;
}

export interface SessionRowIconProps {
  readonly session: SessionRowIconSession;
  /** 选中态：图标底色与前景色切到强调色。 */
  readonly active?: boolean;
}

/** 状态点的统一几何：右下角，7px。三档只差颜色 / 阴影 / 动画。 */
const STATUS_DOT_STYLE = {
  position: 'absolute',
  bottom: -1,
  right: -1,
  width: 7,
  height: 7,
  borderRadius: '50%',
} as const;

export function SessionRowIcon({ session, active = false }: SessionRowIconProps) {
  const sessionIcon = useMemo(
    () => extractSessionIcon(session.metadata_json),
    [session.metadata_json],
  );
  // 来源会话（渠道 / 定时任务）没有对话模式：别让假模式的字形冒充它，直接走默认会话图标。
  const dialogueMode = useMemo(
    () =>
      isSourceManagedSessionMetadata(session.metadata_json)
        ? undefined
        : extractDialogueMode(session.metadata_json),
    [session.metadata_json],
  );
  // 与顶栏标签共用同一个判定（见 `resolveSessionStatusDot` 的注释）。
  const dotTone = resolveSessionStatusDot(session.state_status, session.last_turn_status);

  return (
    <span
      style={{
        position: 'relative',
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 20,
        height: 20,
        borderRadius: 5,
        background: active ? 'color-mix(in oklch, var(--accent) 15%, transparent)' : 'transparent',
        color: active ? 'var(--accent)' : 'var(--fg-muted)',
        transition: 'background 120ms ease',
      }}
    >
      {sessionIcon ? (
        <span aria-hidden="true" style={{ fontSize: 14, lineHeight: 1 }}>
          {sessionIcon}
        </span>
      ) : dialogueMode === 'coding' ? (
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </svg>
      ) : dialogueMode === 'programmer' ? (
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <path d="M8 9l-3 3 3 3" />
          <path d="M16 9l3 3-3 3" />
          <path d="M12 7l-2 10" />
        </svg>
      ) : (
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      )}
      {dotTone === 'running' && (
        <span
          aria-label={formatSessionStatusDotLabel('running')}
          style={{
            ...STATUS_DOT_STYLE,
            background: 'var(--success)',
            boxShadow: '0 0 5px var(--success)',
            animation: 'pulse 1.5s ease-in-out infinite',
          }}
        />
      )}
      {dotTone === 'error' && (
        <span
          aria-label={formatSessionStatusDotLabel('error')}
          title={formatSessionStatusDotLabel('error')}
          style={{
            ...STATUS_DOT_STYLE,
            background: 'var(--danger)',
            boxShadow: '0 0 5px var(--danger)',
          }}
        />
      )}
      {dotTone === 'paused' && (
        <span
          aria-label={formatSessionStatusDotLabel('paused')}
          style={{
            ...STATUS_DOT_STYLE,
            background: 'var(--warning)',
          }}
        />
      )}
    </span>
  );
}
