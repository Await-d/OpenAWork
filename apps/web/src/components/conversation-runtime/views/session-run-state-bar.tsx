import type { SessionStateStatus } from '../session/session-runtime.js';
import type { UpstreamStreamSummary } from '@openAwork/shared';
import { STATUS_STACK_CARD_STYLE, STATUS_STACK_TONES } from './status-stack-tone.js';
import type { StatusStackToneStyle } from './status-stack-tone.js';
// 失败原因 → 中文短标签的映射与概览 / 历史面板共用一份。标签表落在 messages/ 而不是
// pages 层的面板模块里：components 不得反向依赖 pages（那会让本组件无法独立复用 / 测试）。
import { formatCompactionFailureReason } from '../messages/compaction-failure.js';

type StopCapability = 'none' | 'precise' | 'best_effort' | 'observe_only';

/** 运行状态条相位：待办交互优先于 status，其余按重连、权限续跑、status 依次收敛。 */
type SessionRunStatePhase =
  'awaiting_permission' | 'awaiting_question' | 'continuing' | 'resuming' | 'running' | 'paused';

/**
 * 色调与卡片几何统一取自 `status-stack-tone.ts`：状态栈里的快照同步 / 排队 / 流错误
 * 四条提示共用同一份取值，本组件不再自带一份（此前是各自定义，形态与配色会悄悄漂移）。
 */
interface SessionRunStateMeta extends StatusStackToneStyle {
  badge: string;
}

/**
 * 把「待办交互 / 重连 / 权限续跑 / 服务端状态」收敛成唯一相位。
 * 优先级：待审批 > 待回答 > 恢复中(重连) > 继续中(权限续跑) > status。
 */
function resolveSessionRunStatePhase({
  latestUpstreamSummary,
  pendingPermissionsCount,
  pendingQuestionsCount,
  reconnecting,
  status,
}: {
  latestUpstreamSummary: UpstreamStreamSummary | null;
  pendingPermissionsCount: number;
  pendingQuestionsCount: number;
  reconnecting: boolean;
  status: Extract<SessionStateStatus, 'running' | 'paused'>;
}): SessionRunStatePhase {
  if (pendingPermissionsCount > 0) {
    return 'awaiting_permission';
  }

  if (pendingQuestionsCount > 0) {
    return 'awaiting_question';
  }

  // 传输出错后 attach 重试期间才算「重新接入」，与正常的「审批 → 续跑」happy path 无关。
  if (reconnecting) {
    return 'resuming';
  }

  // `tool_permission` 表示上一轮因权限暂停收尾；在恢复轮次产出新 summary 之前，
  // 回答仍是同一次，因此只表示「继续中」而非重连。
  if (latestUpstreamSummary?.stopReason === 'tool_permission') {
    return 'continuing';
  }

  return status;
}

/** 相位 → 徽标文案 / 色调的唯一纯函数映射；调用方不得复制分支内样式对象。 */
function getSessionRunStateMeta(phase: SessionRunStatePhase): SessionRunStateMeta {
  if (phase === 'awaiting_permission') {
    return { badge: '等待审批', ...STATUS_STACK_TONES.warning };
  }

  if (phase === 'awaiting_question') {
    return { badge: '等待回答', ...STATUS_STACK_TONES.warning };
  }

  if (phase === 'continuing') {
    return { badge: '继续中', ...STATUS_STACK_TONES.accent };
  }

  if (phase === 'resuming') {
    return { badge: '恢复中', ...STATUS_STACK_TONES.warning };
  }

  if (phase === 'paused') {
    return { badge: '等待处理', ...STATUS_STACK_TONES.warning };
  }

  return { badge: '持续运行中', ...STATUS_STACK_TONES.accent };
}

function getStopCapabilityCopy(capability: StopCapability): {
  badge: string;
  description: string;
} | null {
  if (capability === 'precise') {
    return {
      badge: '可直接停止',
      description: '当前页仍持有这次运行的控制句柄，可直接停止并继续同步结果。',
    };
  }

  if (capability === 'best_effort') {
    return {
      badge: '可尝试停止',
      description: '当前页已恢复会话状态，但未接管原始请求；可尝试停止本会话的活动运行。',
    };
  }

  if (capability === 'observe_only') {
    return {
      badge: '仅可观察',
      description: '当前页只会继续同步运行状态，无法直接停止这次运行。',
    };
  }

  return null;
}

function getStopCapabilityTone(capability: StopCapability): {
  background: string;
  border: string;
  color: string;
} {
  if (capability === 'best_effort') {
    return {
      background: 'color-mix(in srgb, var(--warning) 12%, transparent)',
      border: '1px solid color-mix(in srgb, var(--warning) 28%, var(--border-default))',
      color: 'var(--warning)',
    };
  }

  if (capability === 'precise') {
    return {
      background: 'color-mix(in oklch, var(--accent) 10%, transparent)',
      border: '1px solid color-mix(in oklch, var(--accent) 22%, var(--border-default))',
      color: 'var(--accent)',
    };
  }

  return {
    background: 'transparent',
    border: '1px solid var(--border-subtle)',
    color: 'var(--fg-muted)',
  };
}

export function SessionRunStateBar({
  checkpointCount = 0,
  latestCompaction = null,
  latestUpstreamSummary = null,
  onOpenRecovery,
  pendingPermissionsCount = 0,
  pendingQuestionsCount = 0,
  reconnecting = false,
  /**
   * 会话状态疑似卡住时为 true（`status` 为 running；或 paused 但已无待办交互），且持续
   * 无活跃流超过阈值；此时渲染「重新同步」按钮，让用户主动收敛而非无限禁用发送。
   * paused 分支的前提是调用方已排除「有待办交互」的正常等待态——判据见
   * `useStaleRunningResync` 的 `pendingInteractionCount`。
   */
  staleRunning = false,
  status,
  stopCapability = 'observe_only',
  onResync,
}: {
  checkpointCount?: number;
  latestCompaction?: {
    trigger: 'manual' | 'automatic';
    phase?: 'started' | 'completed' | 'failed';
    compactedMessages?: number;
    representedMessages?: number;
    cause?: 'manual' | 'usage_overflow' | 'provider_overflow' | 'proactive_near_overflow';
    /** 失败原因分类（仅 failed 时由网关下发）。 */
    failureReason?: 'upstream_unavailable' | 'prompt_too_long' | 'empty_summary' | 'unknown';
  } | null;
  latestUpstreamSummary?: UpstreamStreamSummary | null;
  onOpenRecovery?: () => void;
  pendingPermissionsCount?: number;
  pendingQuestionsCount?: number;
  /** 客户端是否正在重新接入（attach 重试待触发）；为 true 且无待办交互时展示「恢复中」。 */
  reconnecting?: boolean;
  staleRunning?: boolean;
  status: Extract<SessionStateStatus, 'running' | 'paused'>;
  stopCapability?: StopCapability;
  /** 「重新同步」点击回调；与 staleRunning 同时提供时才渲染按钮。 */
  onResync?: () => void;
}) {
  const phase = resolveSessionRunStatePhase({
    latestUpstreamSummary,
    pendingPermissionsCount,
    pendingQuestionsCount,
    reconnecting,
    status,
  });
  const meta = getSessionRunStateMeta(phase);
  const capabilityCopy = getStopCapabilityCopy(stopCapability);
  const capabilityTone = getStopCapabilityTone(stopCapability);

  const counterParts: string[] = [];
  if (checkpointCount > 0) counterParts.push(`检查点 ${checkpointCount}`);
  if (latestCompaction) {
    if (latestCompaction.phase === 'failed') {
      const reasonLabel = formatCompactionFailureReason(latestCompaction.failureReason);
      // 状态条空间有限：只加原因短标签（「压缩失败 · 上游不可用」），不再展开建议。
      counterParts.push(reasonLabel ? `压缩失败 · ${reasonLabel}` : '压缩失败');
    } else if (latestCompaction.phase === 'started') {
      counterParts.push(latestCompaction.trigger === 'manual' ? '压缩中' : '自动压缩中');
    } else if (
      typeof latestCompaction.representedMessages === 'number' &&
      latestCompaction.representedMessages > 0
    ) {
      counterParts.push(`摘要 ${latestCompaction.representedMessages} 条`);
    } else if (
      typeof latestCompaction.compactedMessages === 'number' &&
      latestCompaction.compactedMessages > 0
    ) {
      counterParts.push(`压缩 ${latestCompaction.compactedMessages} 条`);
    } else {
      counterParts.push(latestCompaction.trigger === 'manual' ? '已手动压缩' : '已自动压缩');
    }
  }
  if (pendingPermissionsCount > 0) counterParts.push(`审批 ${pendingPermissionsCount}`);
  if (pendingQuestionsCount > 0) counterParts.push(`问题 ${pendingQuestionsCount}`);

  // running 相位且无检查点 / 压缩等附加信息时,状态条只剩「会话持续运行中」这类与
  // composer 内联提示完全重复的内容,直接不渲染以免重复提示。staleRunning 是例外:
  // 此时状态条承载唯一的恢复入口(「重新同步」按钮),必须渲染。
  //
  // `latestUpstreamSummary` **不参与**这里的渲染判定:它是上游流的诊断计数(文本 /
  // 思考 / 工具 delta 数 + sawDone),只用于解析相位(`tool_permission` → 「继续中」)。
  // 把它当作「值得展示的附加信息」会让一条旧回合的 done 摘要把状态条常驻在界面上,
  // 与真实的运行状态混排,读起来就是「跑完了却还在运行中」。诊断数据不再进用户界面。
  if (phase === 'running' && !staleRunning && counterParts.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="chat-session-runtime-status"
      style={{
        padding: '0 10px 4px',
        flexShrink: 0,
      }}
    >
      <div
        style={{
          ...STATUS_STACK_CARD_STYLE,
          justifyContent: 'space-between',
          background: meta.background,
          border: meta.border,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
          <span
            aria-hidden="true"
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: meta.dotColor,
              boxShadow:
                status === 'running'
                  ? '0 0 0 3px color-mix(in oklch, var(--accent) 14%, transparent)'
                  : 'none',
              flexShrink: 0,
            }}
          />
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: 'var(--fg-strong)',
              whiteSpace: 'nowrap',
            }}
          >
            会话{meta.badge}
          </span>
          {capabilityCopy && (
            <span
              style={{
                fontSize: 10,
                color: capabilityTone.color,
                whiteSpace: 'nowrap',
              }}
            >
              · {capabilityCopy.badge}
            </span>
          )}
          {counterParts.length > 0 && (
            <span
              style={{
                fontSize: 10,
                color: 'var(--fg-muted)',
                whiteSpace: 'nowrap',
              }}
            >
              · {counterParts.join(' / ')}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
          {staleRunning && onResync ? (
            <button
              type="button"
              onClick={onResync}
              title="会话状态疑似卡住（长时间无活跃流）。点击让网关重新收敛会话状态并刷新。"
              style={{
                height: 20,
                padding: '0 7px',
                borderRadius: 999,
                border: '1px solid color-mix(in srgb, var(--warning) 28%, var(--border-default))',
                background: 'color-mix(in srgb, var(--warning) 12%, transparent)',
                color: 'var(--warning)',
                fontSize: 10,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              重新同步
            </button>
          ) : null}
          {onOpenRecovery ? (
            <button
              type="button"
              onClick={onOpenRecovery}
              style={{
                height: 20,
                padding: '0 7px',
                borderRadius: 999,
                border: '1px solid var(--border-subtle)',
                background: 'var(--bg-overlay)',
                color: 'var(--fg-default)',
                fontSize: 10,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              恢复策略
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function SessionRunStatePlaceholder({
  status,
  stopCapability = 'observe_only',
}: {
  status: Extract<SessionStateStatus, 'running' | 'paused'>;
  stopCapability?: StopCapability;
}) {
  // 占位符不携带待办计数与重连标记，走同一相位解析器以保持行为不变。
  const meta = getSessionRunStateMeta(
    resolveSessionRunStatePhase({
      latestUpstreamSummary: null,
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      reconnecting: false,
      status,
    }),
  );
  const capabilityCopy = getStopCapabilityCopy(stopCapability);
  const capabilityTone = getStopCapabilityTone(stopCapability);

  return (
    <div
      data-testid="chat-remote-session-placeholder"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 8,
        minHeight: 28,
        color: 'var(--fg-default)',
        animation: 'fade-in 180ms ease-out',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 8,
          height: 8,
          borderRadius: '50%',
          background: meta.dotColor,
          boxShadow:
            status === 'running'
              ? '0 0 0 4px color-mix(in oklch, var(--accent) 14%, transparent)'
              : 'none',
          flexShrink: 0,
        }}
      />
      <span
        style={{
          fontSize: 12,
          fontWeight: 600,
          letterSpacing: '0.01em',
          color: 'var(--fg-strong)',
        }}
      >
        会话{meta.badge}
      </span>
      {capabilityCopy && (
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            height: 20,
            padding: '0 7px',
            borderRadius: 999,
            fontSize: 10,
            fontWeight: 700,
            color: capabilityTone.color,
            border: capabilityTone.border,
            background: capabilityTone.background,
          }}
          title={capabilityCopy.description}
        >
          {capabilityCopy.badge}
        </span>
      )}
    </div>
  );
}
