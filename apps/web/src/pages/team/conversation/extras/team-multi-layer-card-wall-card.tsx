import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';
import { InlinePermissionQuickBar } from '../../../../components/chat/session/ChatPageSections.js';
import type { ResolveInlinePermissionActionsFn } from '../../../../components/chat/session/ChatPageSections.js';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import { useTeamPlanningProgressStore } from '../../../../stores/team/team-events.js';
import {
  formatPlanningProgressDuration,
  formatPlanningProgressHeartbeat,
  formatPlanningProgressSummary,
} from '../../runtime/data/planning-progress-display.js';
import {
  getRoleLayerIdentity,
  getRoleLayerIdentityFromAgentId,
  type RoleLayerIdentity,
} from '../../runtime/data/role-layer-identity.js';
import {
  CARD_MAX_WIDTH,
  CARD_WIDTH,
  EXPANDED_MESSAGE_LIMIT,
  STATUS_TONES,
} from './team-multi-layer-card-wall-constants.js';
import {
  buildMessageSignature,
  formatEndedAt,
  hasStreamContent,
  instanceKey,
  resolveCardStatus,
  resolveTerminalStatus,
  selectPendingPermissions,
} from './team-multi-layer-card-wall-model.js';
import {
  BUBBLE_ASSISTANT_STYLE,
  BUBBLE_ROLE_STYLE,
  BUBBLE_TEXT_STYLE,
  BUBBLE_USER_STYLE,
  CARD_ACTION_STYLE,
  CARD_BASE_STYLE,
  CARD_EXPAND_BUTTON_STYLE,
  CARD_FOOTER_STYLE,
  CARD_HEADER_STYLE,
  CARD_NAME_STYLE,
  CARD_SUB_STYLE,
  CARD_TITLE_BUTTON_STYLE,
  CARD_TITLE_TEXT_STYLE,
  COLLAPSED_BODY_STYLE,
  EMPTY_BODY_STYLE,
  ENDED_STRIP_STYLE,
  EXPANDED_BODY_STYLE,
  FAILURE_REASON_CLAMPED_STYLE,
  FAILURE_REASON_STYLE,
  FAILURE_REASON_TOGGLE_STYLE,
  FAILURE_REASON_WRAP_STYLE,
  LATEST_MESSAGE_STYLE,
  LATEST_MESSAGE_TEXT_STYLE,
  LIVE_STATUS_DETAIL_STYLE,
  LIVE_STATUS_DOT_STYLE,
  LIVE_STATUS_LABEL_STYLE,
  LIVE_STATUS_STRIP_STYLE,
  OMITTED_STYLE,
  PERMISSION_STRIP_STYLE,
  STATUS_DOT_STYLE,
  STATUS_GLYPH_STYLE,
  STATUS_PILL_STYLE,
  UPSTREAM_ARROW_STYLE,
  UPSTREAM_STYLE,
} from './team-multi-layer-card-wall-styles.js';
import type { CardPendingPermission } from './team-multi-layer-card-wall-types.js';
import type { LayerMessages } from './team-layer-messages.js';
import { getTeamMessagePreviewText, TeamMessageBody } from './team-message-content.js';
import { humanizeTeamFailureReason } from './team-current-state.js';
import { TeamRoleTypingIndicator } from './TeamRoleTypingIndicator.js';
import { useStickToBottom } from './use-stick-to-bottom.js';

interface CardMessageProps {
  message: ChatMessage;
  fallbackIdentity: RoleLayerIdentity;
  /** `latest`：折叠态的紧凑单条；`bubble`：展开态的 chat 气泡。 */
  variant: 'latest' | 'bubble';
  streaming: boolean;
}

function CardMessage({
  message,
  fallbackIdentity,
  variant,
  streaming,
}: CardMessageProps): ReactElement {
  const isUser = message.role === 'user';
  // assistant 消息优先按 agentId 反解身份 —— 同一张卡片里的消息也可能来自不同 agent。
  const identity =
    !isUser && message.agentId
      ? getRoleLayerIdentityFromAgentId(message.agentId)
      : fallbackIdentity;
  const roleLabel = isUser ? '用户' : identity.short;

  if (variant === 'latest') {
    return (
      <div
        style={{
          ...LATEST_MESSAGE_STYLE,
          borderLeftColor: isUser
            ? 'color-mix(in srgb, var(--accent) 45%, transparent)'
            : `color-mix(in srgb, ${identity.color} 55%, transparent)`,
        }}
      >
        <span style={LATEST_MESSAGE_TEXT_STYLE}>{getTeamMessagePreviewText(message)}</span>
      </div>
    );
  }

  return (
    <div style={isUser ? BUBBLE_USER_STYLE : BUBBLE_ASSISTANT_STYLE}>
      <span
        style={{
          ...BUBBLE_ROLE_STYLE,
          color: isUser ? 'var(--fg-muted)' : identity.color,
        }}
      >
        {roleLabel}
        {streaming ? ' · 正在生成' : ''}
      </span>
      <TeamMessageBody message={message} textStyle={BUBBLE_TEXT_STYLE} />
    </div>
  );
}

interface LayerRoleCardProps {
  instance: LayerMessages;
  identity: RoleLayerIdentity;
  expanded: boolean;
  onToggleExpanded: (key: string) => void;
  onLayerSelect?: (layer: string) => void;
  /** 该实例自己那条 session 上未处理的权限请求。 */
  pendingPermissions?: readonly CardPendingPermission[];
  resolveInlinePermissionActions?: ResolveInlinePermissionActionsFn;
  onOpenSession?: (sessionId: string) => void;
}

export function LayerRoleCard({
  instance,
  identity,
  expanded,
  onToggleExpanded,
  onLayerSelect,
  pendingPermissions,
  resolveInlinePermissionActions,
  onOpenSession,
}: LayerRoleCardProps): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [failureExpanded, setFailureExpanded] = useState(false);

  // 终态实例一律不再显示流式内容：它已经结束了，残留的 streamingMessage（推送丢失时会留下）
  // 只会让人误以为它还在说话。折叠态因此回落到最后一条正式消息，正好是它的「临终留言」。
  const terminalStatus = resolveTerminalStatus(instance);
  const streaming = terminalStatus ? null : (instance.streamingMessage ?? null);
  const streamHasContent = hasStreamContent(streaming);
  const status = resolveCardStatus(instance);
  const tone = STATUS_TONES[status];
  const planningProgressEntries = useTeamPlanningProgressStore((state) => state.entries);
  const primarySessionId = instance.sessionIds[0] ?? null;
  const planningProgress = useMemo(() => {
    if (!primarySessionId) return null;
    for (const entry of planningProgressEntries.values()) {
      if (entry.sessionId === primarySessionId) return entry;
    }
    return null;
  }, [planningProgressEntries, primarySessionId]);
  const planningHandoffId = planningProgress?.handoffId ?? null;
  const [planningNow, setPlanningNow] = useState(() => Date.now());
  useEffect(() => {
    if (!planningHandoffId) return undefined;
    setPlanningNow(Date.now());
    const timer = setInterval(() => setPlanningNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [planningHandoffId]);
  const planningSummary = planningProgress
    ? formatPlanningProgressSummary(planningProgress, planningNow)
    : null;
  const planningStageElapsed = planningProgress
    ? formatPlanningProgressDuration(Math.max(0, planningNow - planningProgress.stageStartedAt))
    : null;
  const key = instanceKey(instance);
  const displayName = instance.displayName ?? identity.label;
  // 实例名与层级同名时（接待层 / 规划层 / 管控层…）副行不再重复一遍层级名，
  // 只留条数；自定义角色名（DevOps 工程师）才需要「执行层 · N 条消息」补身份。
  const subtitle =
    displayName === identity.label
      ? `${String(instance.messages.length)} 条消息`
      : `${identity.label} · ${String(instance.messages.length)} 条消息`;
  const endedLabel = terminalStatus ? formatEndedAt(instance.endedAt) : null;
  const failureReason =
    terminalStatus === 'failed' ? humanizeTeamFailureReason(instance.failureReason) : null;
  // 失败原因默认最多两行：超过两行体量才给展开按钮，短原因不额外占一行。
  const failureReasonIsLong = Boolean(
    failureReason && (failureReason.length > 48 || failureReason.includes('\n')),
  );

  // 折叠态不渲染历史消息（只留最新一条）；展开态渲染最近 EXPANDED_MESSAGE_LIMIT 条。
  const visibleMessages = useMemo(
    () => (expanded ? instance.messages.slice(-EXPANDED_MESSAGE_LIMIT) : []),
    [expanded, instance.messages],
  );
  const latestMessage = useMemo(
    () => streaming ?? instance.messages[instance.messages.length - 1] ?? null,
    [instance.messages, streaming],
  );
  const hiddenCount = expanded ? Math.max(0, instance.messages.length - visibleMessages.length) : 0;

  const signature = expanded
    ? buildMessageSignature(visibleMessages, streaming)
    : [
        String(instance.messages.length),
        latestMessage?.id ?? '',
        String(streaming?.content?.length ?? 0),
      ].join('|');
  const hasContent = latestMessage !== null;
  // 折叠态不滚动（只看最新一条），因此只在展开态开启贴底跟随。
  const { pinned, pinToBottom } = useStickToBottom(scrollRef, signature, expanded && hasContent);

  const sourceIdentity = instance.sourceLayer ? getRoleLayerIdentity(instance.sourceLayer) : null;
  const showTypingPlaceholder = streaming !== null && !streamHasContent;
  const liveActive = streaming !== null || status === 'running' || planningProgress !== null;
  const liveStatusLabel = planningProgress
    ? planningProgress.status === 'retrying'
      ? '等待重试'
      : '上游规划中'
    : '执行中';
  const liveDetail = planningProgress
    ? planningProgress.status === 'retrying'
      ? `「${planningProgress.stageLabel}」第 ${planningProgress.attempt + 1} 次模型调用 · 阶段耗时 ${planningStageElapsed}${planningProgress.reason ? ` · ${planningProgress.reason}` : ''}`
      : `正在调用规划模型「${planningProgress.stageLabel}」 · 第 ${planningProgress.attempt} 次模型调用 · 阶段耗时 ${planningStageElapsed} · 最近心跳 ${formatPlanningProgressHeartbeat(planningProgress.heartbeatAt, planningNow)}`
    : streaming
      ? streamHasContent
        ? '正在实时输出'
        : '正在思考…'
      : '正在处理…';

  // 权限请求按实例的 session 归位（见 selectPendingPermissions 注释）。
  const cardPermissions = selectPendingPermissions(pendingPermissions, instance);
  const showPermissionStrip =
    cardPermissions.length > 0 && resolveInlinePermissionActions !== undefined;

  // 主会话卡片不给「打开完整会话」入口 —— 用户此刻就在这个会话里，点了只会触发
  // 一次无意义的重新选中（还会顺带切 middle tab、关掉文件编辑器浮层）。
  const openSessionTarget = instance.isActive ? undefined : instance.sessionIds[0];
  const canOpenSession = Boolean(openSessionTarget && onOpenSession);
  // 「回到底部」只在展开态、有内容、且用户已经上滚离开底部时出现（见 useStickToBottom）。
  const showPinToBottom = expanded && hasContent && !pinned;

  const handleSelect = useCallback(() => {
    onLayerSelect?.(instance.layer);
  }, [instance.layer, onLayerSelect]);

  const handleToggle = useCallback(() => {
    onToggleExpanded(key);
  }, [key, onToggleExpanded]);

  const handleOpenSession = useCallback(() => {
    if (openSessionTarget) {
      onOpenSession?.(openSessionTarget);
    }
  }, [onOpenSession, openSessionTarget]);

  const cardStyle: CSSProperties = {
    ...CARD_BASE_STYLE,
    // 基准宽度 + 等分剩余空间（上限 CARD_MAX_WIDTH）：面板越宽，卡片越舒展。
    flex: `1 1 ${String(CARD_WIDTH)}px`,
    maxWidth: CARD_MAX_WIDTH,
    // 每张卡片带极轻的层级底色，加上头像的层级色块，让不同泳道的角色窗口一眼可辨。
    // 主会话卡片：底色按角色色轻微染色 + 一圈内描边做「当前窗口」的高亮。
    // 内描边走 boxShadow 而不是 border：它不参与布局，高亮切换时卡片不会跳 1px。
    background: terminalStatus
      ? `color-mix(in srgb, ${tone.color} 5%, var(--bg-overlay))`
      : liveActive
        ? `color-mix(in srgb, var(--accent) 6%, var(--bg-overlay))`
        : instance.isActive
          ? `color-mix(in srgb, ${identity.color} 6%, var(--bg-overlay))`
          : `color-mix(in srgb, ${identity.color} 3%, var(--bg-overlay))`,
    ...(liveActive
      ? {
          boxShadow:
            'inset 0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent), var(--shadow-sm)',
        }
      : null),
    ...(instance.isActive
      ? {
          boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${identity.color} 26%, transparent), var(--shadow-sm)`,
        }
      : null),
    // 终态：底色按状态色轻微染色 + 状态色内描边，和「活着」的卡片区分开。
    // 刻意不降低不透明度 —— 已结束的实例仍要被阅读，弱化到发灰就本末倒置了；
    // 也不再用虚线边框 —— 没有 borderWidth 的 dashed 会渲染成浏览器默认的 3px 粗虚线。
    ...(terminalStatus
      ? {
          boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${tone.color} 20%, transparent), var(--shadow-sm)`,
        }
      : null),
  };

  return (
    <section style={cardStyle} aria-label={`${displayName} 的对话窗口`}>
      <header style={CARD_HEADER_STYLE}>
        <button
          type="button"
          className="team-v2-control team-v2-control--transparent"
          style={CARD_TITLE_BUTTON_STYLE}
          onClick={handleSelect}
          title={`聚焦${identity.label}`}
        >
          <span
            aria-hidden
            style={{
              display: 'inline-grid',
              placeItems: 'center',
              width: 24,
              height: 24,
              borderRadius: 8,
              flexShrink: 0,
              fontSize: 12,
              fontWeight: 800,
              lineHeight: 1,
              color: identity.color,
              background: `linear-gradient(145deg, color-mix(in srgb, ${identity.color} 28%, var(--bg-surface)), color-mix(in srgb, ${identity.color} 10%, var(--bg-surface)))`,
              border: `1px solid color-mix(in srgb, ${identity.color} 50%, transparent)`,
              boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${identity.color} 16%, transparent)`,
            }}
          >
            {identity.initials}
          </span>
          <span style={CARD_TITLE_TEXT_STYLE}>
            <span style={CARD_NAME_STYLE}>{displayName}</span>
            <span style={CARD_SUB_STYLE}>{subtitle}</span>
          </span>
        </button>
        <button
          type="button"
          className="team-v2-control team-v2-control--surface"
          style={CARD_EXPAND_BUTTON_STYLE}
          onClick={handleToggle}
          aria-expanded={expanded}
          aria-label={`${expanded ? '收起' : '展开'}${displayName}的对话`}
          title={expanded ? '收起为最新一条' : '展开为对话详情'}
        >
          {expanded ? '▴' : '▾'}
        </button>
        {terminalStatus ? (
          // 终态：色点换成图标徽章。一眼能分出「还在跑」的脉冲点和「已经结束」的图标。
          <span
            role="img"
            aria-label={tone.label}
            title={endedLabel ? `${tone.label} · ${endedLabel}` : tone.label}
            style={{
              ...STATUS_GLYPH_STYLE,
              color: tone.color,
              background: `color-mix(in srgb, ${tone.color} 12%, transparent)`,
            }}
          >
            {tone.glyph}
          </span>
        ) : (
          // 非终态把状态从「只有一个色点」升级为「色点 + 文案」胶囊，扫一眼就能
          // 分出正在生成 / 当前角色 / 已就绪；终态由底部标识条承担文案，不重复。
          <span
            style={{
              ...STATUS_PILL_STYLE,
              color: tone.color,
              background: `color-mix(in srgb, ${tone.color} 10%, transparent)`,
            }}
          >
            <span
              role="img"
              aria-label={tone.label}
              title={tone.label}
              style={{
                ...STATUS_DOT_STYLE,
                background: tone.color,
                ...(tone.pulse
                  ? ({
                      animation: 'team-flow-node-pulse 1.8s ease-in-out infinite',
                      // team-flow-node-pulse 读取这两个变量（见 team-runtime-flow-animations.css）。
                      //
                      // CSS 变量不在 CSSProperties 已知属性里，断言必须放在整个对象上：
                      // key 位置写 `as string` 会让 React Compiler 报
                      // "TSAsExpression key in ObjectExpression" 并放弃优化本组件。
                      '--team-flow-glow': `color-mix(in srgb, ${identity.color} 45%, transparent)`,
                      '--team-flow-glow-mid': identity.color,
                    } as CSSProperties)
                  : null),
              }}
            />
            {tone.label}
          </span>
        )}
      </header>

      {liveActive ? (
        <div
          style={LIVE_STATUS_STRIP_STYLE}
          role="status"
          aria-label={`${liveStatusLabel}：${liveDetail}`}
          title={planningSummary ?? liveDetail}
          data-planning-stage={planningProgress?.stage}
        >
          <span
            aria-hidden="true"
            style={
              {
                ...LIVE_STATUS_DOT_STYLE,
                background: tone.color,
                animation: 'team-flow-node-pulse 1.8s ease-in-out infinite',
                '--team-flow-glow': `color-mix(in srgb, ${tone.color} 45%, transparent)`,
                '--team-flow-glow-mid': tone.color,
              } as CSSProperties
            }
          />
          <span style={LIVE_STATUS_LABEL_STYLE}>{liveStatusLabel}</span>
          <span style={LIVE_STATUS_DETAIL_STYLE}>{liveDetail}</span>
        </div>
      ) : null}

      {/* 上游来源 —— 层级对话的上下关系在这里落地（细字一行，不做徽章条） */}
      <div style={UPSTREAM_STYLE}>
        <span
          aria-hidden
          style={{
            ...UPSTREAM_ARROW_STYLE,
            ...(sourceIdentity ? { color: sourceIdentity.color } : null),
          }}
        >
          ↳
        </span>
        {sourceIdentity ? (
          <>
            <span style={{ color: sourceIdentity.color, fontWeight: 600, flexShrink: 0 }}>
              上游 {sourceIdentity.short}
            </span>
            <span
              style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}
              title={instance.sourceDisplayName ?? undefined}
            >
              {instance.sourceDisplayName ?? sourceIdentity.label}
            </span>
          </>
        ) : (
          <span>顶层入口</span>
        )}
      </div>

      {/* 待处理权限 —— 放在消息区之外，折叠态也不会被裁掉（见 PERMISSION_STRIP_STYLE） */}
      {showPermissionStrip && resolveInlinePermissionActions ? (
        <div style={PERMISSION_STRIP_STYLE}>
          <InlinePermissionQuickBar
            dense
            permissions={cardPermissions}
            resolveActions={resolveInlinePermissionActions}
          />
        </div>
      ) : null}

      {/*
        消息区。`data-testid` 是给真实浏览器验收用的稳定锚点：React 会把
        `overflowX` + `overflowY` 合成 `overflow: hidden auto` 简写，
        harness 里靠 style 字符串匹配会拿不到这个容器（曾因此误判「贴底失效」）。
      */}
      <div
        ref={scrollRef}
        data-testid="team-card-message-body"
        data-expanded={expanded ? 'true' : 'false'}
        style={expanded ? EXPANDED_BODY_STYLE : COLLAPSED_BODY_STYLE}
      >
        {hiddenCount > 0 ? <div style={OMITTED_STYLE}>更早 {hiddenCount} 条已折叠</div> : null}

        {expanded ? (
          <>
            {visibleMessages.length === 0 && !showTypingPlaceholder ? (
              <div style={EMPTY_BODY_STYLE}>该角色暂无消息。</div>
            ) : null}
            {visibleMessages.map((message) => (
              <CardMessage
                key={message.id}
                message={message}
                fallbackIdentity={identity}
                variant="bubble"
                streaming={false}
              />
            ))}
            {streaming && streamHasContent ? (
              <CardMessage
                message={streaming}
                fallbackIdentity={identity}
                variant="bubble"
                streaming
              />
            ) : null}
            {showTypingPlaceholder ? (
              <TeamRoleTypingIndicator roleLayer={instance.layer} visible />
            ) : null}
          </>
        ) : (
          <>
            {latestMessage && !showTypingPlaceholder ? (
              <CardMessage
                message={latestMessage}
                fallbackIdentity={identity}
                variant="latest"
                streaming={streaming !== null}
              />
            ) : null}
            {showTypingPlaceholder ? (
              // 折叠态消息区只有一行高：不再塞整颗 TeamRoleTypingIndicator，
              // 否则会被裁切 / 撑高；压成与最新消息同款的一行占位。
              <div
                style={{
                  ...LATEST_MESSAGE_STYLE,
                  borderLeftColor: `color-mix(in srgb, ${identity.color} 55%, transparent)`,
                }}
              >
                <span style={LATEST_MESSAGE_TEXT_STYLE}>{identity.short} 正在思考</span>
              </div>
            ) : null}
            {latestMessage === null ? <div style={EMPTY_BODY_STYLE}>该角色暂无消息。</div> : null}
          </>
        )}
      </div>

      {failureReason ? (
        <div style={FAILURE_REASON_WRAP_STYLE}>
          <div
            style={
              failureReasonIsLong && !failureExpanded
                ? FAILURE_REASON_CLAMPED_STYLE
                : FAILURE_REASON_STYLE
            }
          >
            {failureReason}
          </div>
          {failureReasonIsLong ? (
            <button
              type="button"
              className="team-v2-control team-v2-control--transparent"
              style={FAILURE_REASON_TOGGLE_STYLE}
              aria-expanded={failureExpanded}
              onClick={() => setFailureExpanded((previous) => !previous)}
            >
              {failureExpanded ? '收起完整原因' : '展开完整原因'}
            </button>
          ) : null}
        </div>
      ) : null}

      {/*
        底栏只在真的有内容时出现：终态状态文字折到左侧与「完整会话」同一行，
        不再单独占一条带底色的标识条；折叠态的「展开」已经在身份头右侧给了按钮。
      */}
      {terminalStatus || showPinToBottom || canOpenSession ? (
        <footer style={CARD_FOOTER_STYLE}>
          {terminalStatus ? (
            <span style={{ ...ENDED_STRIP_STYLE, color: tone.color }}>
              <span aria-hidden>{tone.glyph}</span>
              <span>{tone.label}</span>
              {endedLabel ? (
                <span style={{ color: 'var(--fg-muted)', fontWeight: 600 }}>· {endedLabel}</span>
              ) : null}
            </span>
          ) : null}
          {showPinToBottom ? (
            <button
              type="button"
              className="team-v2-control team-v2-control--surface"
              style={CARD_ACTION_STYLE}
              onClick={pinToBottom}
            >
              回到底部
            </button>
          ) : null}
          {canOpenSession ? (
            <button
              type="button"
              className="team-v2-control team-v2-control--surface"
              style={CARD_ACTION_STYLE}
              onClick={handleOpenSession}
              title="打开该角色的完整会话"
              aria-label={`打开${displayName}的完整会话`}
            >
              完整会话
            </button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}
