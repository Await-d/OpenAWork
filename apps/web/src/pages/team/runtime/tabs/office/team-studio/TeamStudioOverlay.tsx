/**
 * team-studio · 浮层 UI（纯展示组件）
 *
 * 名册、渲染实验室、成员详情卡、相机 Dock、顶栏与回退卡片。所有交互通过
 * 回调交给 OfficeThreeCanvas / 控制器；样式作用域在 `.team-studio` 下。
 */

import { memo, useMemo } from 'react';
import type {
  StudioAgent,
  StudioCapabilities,
  StudioCameraPreset,
  StudioParams,
  StudioPerfStats,
  StudioQualityKey,
} from './types.js';
import {
  STUDIO_PASS_DEFS,
  STUDIO_QUALITY,
  STUDIO_QUALITY_ORDER,
  STUDIO_SLIDERS,
  STUDIO_TOGGLES,
  buildStudioPassInfos,
  formatStudioParamValue,
} from './params.js';
import { CAMERA_PRESET_LABELS, type CameraPresetName } from './camera.js';
import { groupStudioAgentsByDepartment } from './studio-data.js';
import type { StudioFallbackState } from './studio-controller.js';
import { StudioSessionPicker } from './StudioLiveSession.js';
import type { StudioLiveSession } from './live-sessions.js';

export type StudioLabTab = 'effects' | 'fbo' | 'perf';

const CAMERA_PRESET_ORDER: CameraPresetName[] = ['overview', 'stage', 'top', 'window'];

function statusToneColor(status: string | null | undefined): string {
  if (status === 'paused') return '#f29a4a';
  if (status === 'failed') return '#e85a6a';
  if (status === 'idle') return '#7e91a8';
  return '#1f9e77';
}

/** 成员状态色：工作中 = 天蓝（主强调），讨论中 = 橙，休息中 = 绿。 */
function agentStatusColor(status: StudioAgent['status']): string {
  if (status === 'working') return '#2f9fe8';
  if (status === 'discussing') return '#ff9a5c';
  return '#35c28f';
}

function avatarChar(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1) : '·';
}

/* ── top strip ───────────────────────────────────────────────────────── */

export interface StudioTopStripProps {
  title: string;
  runtimeLabel: string;
  runtimeStatus: string;
  /** 当前处于「工作中」状态的成员数：>0 且运行中时顶栏切换为蓝色工作提示。 */
  workingCount: number;
  rosterOpen: boolean;
  labOpen: boolean;
  /** 调试模式：顶栏按钮与面板切换为「渲染实验室」，否则为面向用户的「显示设置」。 */
  debugMode?: boolean;
  techOpen: boolean;
  /** 是否提供对话面板（有主会话且未被全屏实例接管时为 true）。 */
  chatAvailable: boolean;
  chatOpen: boolean;
  /** 活跃会话列表（团队名称筛选器数据源）。 */
  liveSessions?: readonly StudioLiveSession[];
  /** 当前正在右侧实时渲染面板查看的会话 id。 */
  liveSessionId?: string | null;
  /** 右侧会话实时渲染面板是否打开。 */
  livePanelOpen?: boolean;
  onSelectLiveSession?: (sessionId: string) => void;
  onToggleRoster: () => void;
  onToggleLab: () => void;
  onToggleChat: () => void;
  onToggleTech: () => void;
  onScreenshot: () => void;
}

export const StudioTopStrip = memo(function StudioTopStrip({
  title,
  runtimeLabel,
  runtimeStatus,
  workingCount,
  rosterOpen,
  labOpen,
  debugMode = false,
  techOpen,
  chatAvailable,
  chatOpen,
  liveSessions = [],
  liveSessionId = null,
  livePanelOpen = false,
  onSelectLiveSession,
  onToggleRoster,
  onToggleLab,
  onToggleChat,
  onToggleTech,
  onScreenshot,
}: StudioTopStripProps) {
  const working = runtimeStatus === 'running' && workingCount > 0;
  return (
    <header className="ts-top">
      <div className="ts-top__meta">
        <span
          className={`ts-pill ts-pill--team${working ? ' ts-pill--working' : ''}`}
          style={{ ['--status' as string]: working ? '#2f9fe8' : statusToneColor(runtimeStatus) }}
          title={working ? `${workingCount} 名成员正在工作` : runtimeLabel}
        >
          <i className="ts-pill__dot" aria-hidden="true" />
          {working ? (
            <>
              <span className="ts-pill__bars" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span>工作中 · {workingCount}</span>
            </>
          ) : (
            runtimeLabel
          )}
        </span>
        <StudioSessionPicker
          title={title}
          sessions={liveSessions}
          selectedSessionId={liveSessionId}
          livePanelOpen={livePanelOpen}
          onSelectSession={(sessionId) => onSelectLiveSession?.(sessionId)}
        />
        <span className="ts-top__crumb">3D 视图</span>
      </div>
      <div className="ts-top__actions" aria-label="视图控制">
        <button
          type="button"
          className={`ts-btn${rosterOpen ? ' is-active' : ''}`}
          aria-pressed={rosterOpen}
          title="显示 / 隐藏团队名册"
          onClick={onToggleRoster}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <circle cx="9" cy="8" r="3" />
            <path d="M3.5 19c.6-3.2 2.7-4.8 5.5-4.8s4.9 1.6 5.5 4.8" />
            <circle cx="17" cy="9" r="2.2" />
            <path d="M16.2 14.2c2.3.2 3.9 1.6 4.3 4" />
          </svg>
          <span className="ts-btn__label">名册</span>
        </button>
        {chatAvailable ? (
          <button
            type="button"
            className={`ts-btn ts-btn--chat${chatOpen ? ' is-active' : ''}`}
            aria-pressed={chatOpen}
            title="显示 / 隐藏对话"
            onClick={onToggleChat}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M4.5 5.5h15A1.5 1.5 0 0 1 21 7v8a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.2V16.5h-1A1.5 1.5 0 0 1 3 15V7a1.5 1.5 0 0 1 1.5-1.5Z" />
              <path d="M7.5 9.5h9M7.5 12.5h6" />
            </svg>
            <span className="ts-btn__label">对话</span>
          </button>
        ) : null}
        <button
          type="button"
          className={`ts-btn${labOpen ? ' is-active' : ''}`}
          aria-pressed={labOpen}
          title={debugMode ? '显示 / 隐藏渲染实验室' : '显示 / 隐藏显示设置'}
          onClick={onToggleLab}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h7M15 17h5" />
            <circle cx="15" cy="7" r="2" />
            <circle cx="9" cy="12" r="2" />
            <circle cx="13" cy="17" r="2" />
          </svg>
          <span className="ts-btn__label">{debugMode ? '渲染' : '显示'}</span>
        </button>
        <button
          type="button"
          className={`ts-btn${techOpen ? ' is-active' : ''}`}
          aria-pressed={techOpen}
          title="查看团队协作指南"
          onClick={onToggleTech}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M5 4.5h9.5A2.5 2.5 0 0 1 17 7v12.5H7.5A2.5 2.5 0 0 1 5 17V4.5Z" />
            <path d="M5 17a2.5 2.5 0 0 1 2.5-2.5H17M8.5 8.5h5M8.5 11.5h4" />
          </svg>
          <span className="ts-btn__label">协作指南</span>
        </button>
        <button
          type="button"
          className="ts-btn ts-btn--icon"
          title="保存场景截图"
          aria-label="保存场景截图"
          onClick={onScreenshot}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 8.5h3l1.3-2h7.4L17 8.5h3v10H4v-10Z" />
            <circle cx="12" cy="13.2" r="3.2" />
          </svg>
        </button>
      </div>
    </header>
  );
});

/* ── roster ──────────────────────────────────────────────────────────── */

export interface StudioRosterPanelProps {
  agents: StudioAgent[];
  selectedAgentId: string;
  open: boolean;
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
}

export const StudioRosterPanel = memo(function StudioRosterPanel({
  agents,
  selectedAgentId,
  open,
  onSelect,
  onHover,
}: StudioRosterPanelProps) {
  const online = agents.filter((a) => a.status !== 'resting').length;
  const groups = groupStudioAgentsByDepartment(agents);
  return (
    <aside
      className={`ts-panel ts-roster${open ? '' : ' is-hidden'}`}
      data-studio-panel="roster"
      aria-label="团队名册"
      aria-hidden={!open}
    >
      <div className="ts-panel-head">
        <div>
          <p className="ts-eyebrow">TEAM ROSTER</p>
          <h3 className="ts-panel-title">团队名册</h3>
        </div>
        <span className="ts-chip">
          {online} / {agents.length} 在线
        </span>
      </div>
      <div className="ts-roster-list">
        {agents.length === 0 ? (
          <div className="ts-agent-role" style={{ padding: '10px 8px' }}>
            当前会话暂无角色数据
          </div>
        ) : (
          groups.map(({ department, agents: members }) => (
            <section
              key={department.id}
              className="ts-dept-group"
              aria-label={`${department.label}（${members.length} 人）`}
            >
              <div
                className="ts-dept-head"
                style={{ ['--dept' as string]: department.color }}
                title={department.duty}
              >
                <span className="ts-dept-head__dot" aria-hidden="true" />
                <span className="ts-dept-head__name">{department.label}</span>
                <span className="ts-dept-head__count">{members.length} 人</span>
              </div>
              {members.length === 0 ? (
                <div className="ts-dept-empty">暂无成员</div>
              ) : (
                members.map((agent) => {
                  const selected = agent.id === selectedAgentId;
                  const roleText =
                    agent.role && agent.role !== agent.name ? agent.role : agent.departmentLabel;
                  const actionText =
                    agent.action && agent.action !== agent.statusLabel ? agent.action : '';
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      className={`ts-agent-row${selected ? ' is-selected' : ''}${agent.status === 'working' ? ' is-working' : ''}${agent.latestMessageStreaming ? ' is-streaming' : ''}`}
                      style={{
                        ['--accent' as string]: agent.accent,
                        ['--accent-soft' as string]: agent.accentSoft,
                        ['--status' as string]: agentStatusColor(agent.status),
                      }}
                      aria-pressed={selected}
                      onClick={() => onSelect(agent.id)}
                      onMouseEnter={() => onHover(agent.id)}
                      onMouseLeave={() => onHover(null)}
                    >
                      <span className="ts-avatar" aria-hidden="true">
                        {avatarChar(agent.name)}
                      </span>
                      <span className="ts-agent-main">
                        <span className="ts-agent-top">
                          <span className="ts-agent-name">{agent.name}</span>
                          {agent.crown ? <span className="ts-lead-chip">LEAD</span> : null}
                          <span className="ts-pill">
                            <i className="ts-pill__dot" aria-hidden="true" />
                            {agent.statusLabel}
                          </span>
                        </span>
                        <span className="ts-agent-role">
                          {roleText}
                          {actionText ? ` · ${actionText}` : ''}
                        </span>
                        <span className="ts-agent-task">
                          {agent.latestMessage ? (
                            <span
                              key={agent.latestMessageId ?? agent.latestMessage}
                              className={`ts-agent-msg${agent.latestMessageStreaming ? ' is-streaming' : ''}`}
                            >
                              {agent.latestMessage}
                            </span>
                          ) : (
                            agent.note || agent.task || '等待团队调度'
                          )}
                        </span>
                      </span>
                    </button>
                  );
                })
              )}
            </section>
          ))
        )}
      </div>
      <div className="ts-roster-foot">
        <span>点击成员聚焦 · 3D 场景可点选</span>
        <span>
          <kbd>1</kbd>–<kbd>9</kbd>
        </span>
      </div>
    </aside>
  );
});

/* ── selection card ──────────────────────────────────────────────────── */

export interface StudioSelectionCardProps {
  agent: StudioAgent | null;
  onFocus: () => void;
  onClear: () => void;
}

export const StudioSelectionCard = memo(function StudioSelectionCard({
  agent,
  onFocus,
  onClear,
}: StudioSelectionCardProps) {
  if (!agent) {
    return <section className="ts-sel-card is-hidden" aria-hidden="true" />;
  }
  const roleExtra =
    agent.role &&
    agent.role !== agent.departmentShort &&
    agent.role !== agent.departmentLabel &&
    agent.role !== agent.name
      ? agent.role
      : '';
  return (
    <section
      className={`ts-sel-card${agent.status === 'working' ? ' is-working' : ''}`}
      aria-live="polite"
      style={{
        ['--accent' as string]: agent.accent,
        ['--accent-soft' as string]: agent.accentSoft,
        ['--status' as string]: agentStatusColor(agent.status),
      }}
    >
      <div className="ts-sel-body" key={agent.id}>
        <div className="ts-sel-head">
          <span className="ts-avatar" aria-hidden="true">
            {avatarChar(agent.name)}
          </span>
          <div style={{ minWidth: 0 }}>
            <div className="ts-sel-title">
              <span className="ts-sel-name">{agent.name}</span>
              {agent.crown ? <span className="ts-lead-chip">LEAD</span> : null}
              <span className="ts-pill">
                <i className="ts-pill__dot" aria-hidden="true" />
                {agent.statusLabel}
              </span>
            </div>
            <div className="ts-sel-role">
              <span
                className="ts-dept-chip"
                style={{ ['--dept' as string]: agent.departmentColor }}
              >
                {agent.departmentLabel}
              </span>
              {roleExtra ? <span className="ts-sel-role-text">{roleExtra}</span> : null}
            </div>
          </div>
          <button type="button" className="ts-sel-close" onClick={onClear} aria-label="取消选择">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </div>
        <div className="ts-sel-task">
          <span>
            <b>当前任务</b> · {agent.task || agent.note || '等待团队调度'}
          </span>
          {agent.status !== 'resting' ? (
            <span>{Math.round(Math.max(0, Math.min(100, agent.progress)))}%</span>
          ) : null}
        </div>
        {agent.status !== 'resting' ? (
          <div className="ts-progress" aria-hidden="true">
            <i style={{ width: `${Math.max(0, Math.min(100, agent.progress))}%` }} />
          </div>
        ) : null}
        <div className="ts-sel-action">
          <span>
            <b>实时动作</b> · {agent.action || agent.statusLabel}
          </span>
        </div>
        <div
          className={`ts-sel-msg${agent.latestMessageStreaming ? ' is-streaming' : ''}${agent.latestMessage ? '' : ' is-empty'}`}
        >
          <div className="ts-sel-msg-head">
            <span className="ts-sel-msg-label">
              <i className="ts-sel-msg-mark" aria-hidden="true" />
              {agent.latestMessageStreaming ? '正在输入' : '最新对话'}
            </span>
            {agent.latestMessageStreaming ? (
              <span className="ts-typing" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            ) : null}
          </div>
          <p
            key={agent.latestMessageId ?? agent.latestMessage ?? 'empty'}
            className="ts-sel-msg-text"
          >
            {agent.latestMessage || '暂无对话消息'}
          </p>
        </div>
        {agent.extraNote ? <div className="ts-sel-extra">{agent.extraNote}</div> : null}
        <div className="ts-sel-foot">
          <span className="ts-sel-note">运行状态由团队执行链路驱动</span>
          <div className="ts-sel-actions">
            <button type="button" className="ts-mini-btn ts-mini-btn--primary" onClick={onFocus}>
              聚焦视角
            </button>
          </div>
        </div>
      </div>
    </section>
  );
});

/* ── camera dock ─────────────────────────────────────────────────────── */

export interface StudioCameraDockProps {
  preset: StudioCameraPreset;
  autoOrbit: boolean;
  comparing: boolean;
  onPreset: (name: CameraPresetName) => void;
  onToggleAutoOrbit: () => void;
  onCompareStart: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onCompareEnd: () => void;
  onReset: () => void;
}

export const StudioCameraDock = memo(function StudioCameraDock({
  preset,
  autoOrbit,
  comparing,
  onPreset,
  onToggleAutoOrbit,
  onCompareStart,
  onCompareEnd,
  onReset,
}: StudioCameraDockProps) {
  return (
    <footer className="ts-dock" aria-label="相机与对比">
      <div className="ts-dock-group" role="group" aria-label="相机预设">
        {CAMERA_PRESET_ORDER.map((name) => (
          <button
            key={name}
            type="button"
            className={`ts-dock-btn${preset === name ? ' is-active' : ''}`}
            onClick={() => onPreset(name)}
          >
            {CAMERA_PRESET_LABELS[name]}
          </button>
        ))}
      </div>
      <span className="ts-dock-divider" aria-hidden="true" />
      <button
        type="button"
        className={`ts-dock-btn${autoOrbit ? ' is-active' : ''}`}
        aria-pressed={autoOrbit}
        title="自动环绕 (G)"
        onClick={onToggleAutoOrbit}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        >
          <path d="M20 12a8 8 0 0 1-13.7 5.6M4 12a8 8 0 0 1 13.7-5.6" />
          <path d="M17.8 3.6v3.2h-3.2M6.2 20.4v-3.2h3.2" />
        </svg>
        自动环绕
      </button>
      <span className="ts-dock-divider" aria-hidden="true" />
      <button
        type="button"
        className={`ts-dock-btn ts-dock-btn--compare${comparing ? ' is-active' : ''}`}
        title="按住查看关闭全部后处理的原始画面"
        onPointerDown={onCompareStart}
        onPointerUp={onCompareEnd}
        onPointerCancel={onCompareEnd}
        onLostPointerCapture={onCompareEnd}
        onContextMenu={(event) => event.preventDefault()}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
          <circle cx="12" cy="12" r="2.6" />
        </svg>
        <span>按住对比原图</span>
      </button>
      <button
        type="button"
        className="ts-dock-btn ts-dock-btn--icon"
        title="复位视角 (R)"
        aria-label="复位视角"
        onClick={onReset}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 12a8 8 0 1 0 2.4-5.7" />
          <path d="M4 5.2v4.2h4.2" />
        </svg>
      </button>
    </footer>
  );
});

/* ── render lab ──────────────────────────────────────────────────────── */

export interface StudioRenderPanelProps {
  open: boolean;
  tab: StudioLabTab;
  focusGroup: string | null;
  params: StudioParams;
  comparing: boolean;
  perf: StudioPerfStats | null;
  caps: StudioCapabilities | null;
  /** 调试模式：展开完整渲染实验室（效果 / FBO 管线 / 性能）；默认仅展示画质档位。 */
  debug?: boolean;
  onTabChange: (tab: StudioLabTab) => void;
  onFocusGroup: (group: string) => void;
  onSetParams: (partial: Partial<StudioParams>) => void;
  onResetParams: () => void;
  onResetCamera: () => void;
}

function formatTris(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export const StudioRenderPanel = memo(function StudioRenderPanel({
  open,
  tab,
  focusGroup,
  params,
  comparing,
  perf,
  caps,
  debug = false,
  onTabChange,
  onFocusGroup,
  onSetParams,
  onResetParams,
  onResetCamera,
}: StudioRenderPanelProps) {
  const quality = STUDIO_QUALITY[params.quality] ?? STUDIO_QUALITY.balanced;
  const fmtShort = caps?.hdr ? 'HDR' : 'SDR';
  const formatLabel = caps?.hdr ? 'RGBA16F · HDR' : 'RGBA8 · SDR';
  const bloomOn = params.bloom && !comparing;
  const fxaaOn = params.fxaa && !comparing;

  const passInfos = useMemo(() => {
    const w = perf?.width ?? 1;
    const h = perf?.height ?? 1;
    const labels = {
      full: `${w}×${h}`,
      half: `${Math.max(1, w >> 1)}×${Math.max(1, h >> 1)}`,
      quarter: `${Math.max(1, w >> 2)}×${Math.max(1, h >> 2)}`,
    };
    return buildStudioPassInfos(params, comparing, labels, caps?.hdr ? 'RGBA16F' : 'RGBA8');
  }, [params, comparing, perf, caps]);

  const fpsText = perf ? (perf.fps >= 10 ? perf.fps.toFixed(0) : perf.fps.toFixed(1)) : '--';
  const msText = perf ? `${perf.ms.toFixed(1)} ms` : '--';
  const resText = perf ? `${perf.width}×${perf.height}` : '--';

  const qualityGrid = (
    <div className="ts-quality-grid" role="group" aria-label="画质档位">
      {STUDIO_QUALITY_ORDER.map((key: StudioQualityKey) => {
        const q = STUDIO_QUALITY[key];
        return (
          <button
            key={key}
            type="button"
            className={`ts-quality-btn${params.quality === key ? ' is-active' : ''}`}
            aria-pressed={params.quality === key}
            onClick={() => onSetParams({ quality: key })}
          >
            <strong>{q.label}</strong>
            <span>
              {key === 'high' ? 'DPR ≤ 2' : key === 'balanced' ? 'DPR ≤ 1.5' : 'DPR 1 · 单级辉光'}
            </span>
          </button>
        );
      })}
    </div>
  );

  return (
    <aside
      className={`ts-panel ts-lab${open ? '' : ' is-hidden'}`}
      data-studio-panel="lab"
      aria-label={debug ? '渲染实验室' : '显示设置'}
      aria-hidden={!open}
    >
      <div className="ts-panel-head">
        <div>
          <p className="ts-eyebrow">{debug ? 'RENDER LAB' : 'DISPLAY'}</p>
          <h3 className="ts-panel-title">{debug ? '渲染实验室' : '显示设置'}</h3>
        </div>
        <span className="ts-chip ts-chip--cyan">{debug ? 'WebGL 1' : quality.label}</span>
      </div>

      {debug ? (
        <>
          <div className="ts-pipe">
            <div className="ts-pipe-head">
              <span className="ts-pipe-label">FBO PIPELINE</span>
              <span className="ts-pipe-format">{formatLabel}</span>
            </div>
            <div className="ts-pipe-flow" role="group" aria-label="FBO 渲染流程">
              <button
                type="button"
                className="ts-pipe-node is-active"
                title="Scene：主场景渲染到离屏纹理"
                onClick={() => onFocusGroup('scene')}
              >
                <span className="ts-pipe-node__name">Scene</span>
                <span className="ts-pipe-node__sub">{fmtShort} · 1×</span>
              </button>
              <span className="ts-pipe-arrow" aria-hidden="true">
                ›
              </span>
              <button
                type="button"
                className={`ts-pipe-node${bloomOn ? ' is-active' : ' is-off'}`}
                title="Bloom：亮部提取 + 1/2、1/4 两级模糊"
                onClick={() => onFocusGroup('bloom')}
              >
                <span className="ts-pipe-node__name">Bloom</span>
                <span className="ts-pipe-node__sub">
                  {quality.bloomLevels >= 2 ? '½ · ¼' : '½'}
                </span>
              </button>
              <span className="ts-pipe-arrow" aria-hidden="true">
                ›
              </span>
              <button
                type="button"
                className={`ts-pipe-node${comparing ? ' is-off' : ' is-active'}`}
                title="Composite：叠加辉光、ACES、调色与镜头质感"
                onClick={() => onFocusGroup('composite')}
              >
                <span className="ts-pipe-node__name">合成</span>
                <span className="ts-pipe-node__sub">{comparing ? 'RAW' : 'LDR · 1×'}</span>
              </button>
              <span className="ts-pipe-arrow" aria-hidden="true">
                ›
              </span>
              <button
                type="button"
                className={`ts-pipe-node${fxaaOn ? ' is-active' : ' is-off'}`}
                title="FXAA：在 LDR 空间做边缘抗锯齿"
                onClick={() => onFocusGroup('fxaa')}
              >
                <span className="ts-pipe-node__name">FXAA</span>
                <span className="ts-pipe-node__sub">1×</span>
              </button>
            </div>
          </div>

          <div className="ts-tabs" role="tablist" aria-label="渲染实验室分区">
            {(
              [
                ['effects', '效果'],
                ['fbo', 'FBO 管线'],
                ['perf', '性能'],
              ] as Array<[StudioLabTab, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={`ts-tab${tab === key ? ' is-active' : ''}`}
                onClick={() => onTabChange(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="ts-tab-body">
            {tab === 'effects' ? (
              <div>
                <div className="ts-group-title">后处理开关</div>
                <div className="ts-toggle-grid">
                  {STUDIO_TOGGLES.map((toggle) => {
                    const on = Boolean(params[toggle.key]);
                    return (
                      <button
                        key={toggle.key}
                        type="button"
                        className={`ts-toggle${on ? ' is-on' : ''}`}
                        aria-pressed={on}
                        onClick={() => onSetParams({ [toggle.key]: !on })}
                      >
                        <span className="ts-switch" aria-hidden="true" />
                        <span>{toggle.label}</span>
                      </button>
                    );
                  })}
                </div>
                {STUDIO_SLIDERS.map((slider) => {
                  const groupTitle =
                    slider.group &&
                    STUDIO_SLIDERS.findIndex((s) => s.key === slider.key) ===
                      STUDIO_SLIDERS.findIndex((s) => s.group === slider.group)
                      ? slider.group
                      : null;
                  const value = Number(params[slider.key]);
                  const disabled = Boolean(slider.dep && !params[slider.dep]);
                  const pct = Math.min(
                    100,
                    Math.max(0, ((value - slider.min) / (slider.max - slider.min)) * 100),
                  );
                  return (
                    <div key={slider.key}>
                      {groupTitle ? <div className="ts-group-title">{groupTitle}</div> : null}
                      <div className={`ts-slider-row${disabled ? ' is-disabled' : ''}`}>
                        <div className="ts-slider-row__top">
                          <span className="ts-slider-label">{slider.label}</span>
                          <span className="ts-slider-value">{formatStudioParamValue(value)}</span>
                        </div>
                        <input
                          type="range"
                          min={slider.min}
                          max={slider.max}
                          step={slider.step}
                          value={value}
                          disabled={disabled}
                          aria-label={slider.label}
                          style={{ ['--p' as string]: `${pct.toFixed(1)}%` }}
                          onChange={(event) =>
                            onSetParams({ [slider.key]: Number.parseFloat(event.target.value) })
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {tab === 'fbo' ? (
              <div>
                <div className="ts-fbo-note">
                  {caps?.hdr ? (
                    <>
                      <strong>RGBA16F 线性 HDR</strong> · 半浮点 FBO 完整性校验通过，高光保留 &gt; 1
                      的动态范围；场景与 4 个 Bloom 缓冲共享 RGBA16F，LDR 合成缓冲固定 RGBA8。
                    </>
                  ) : (
                    <>
                      <strong>RGBA8 SDR 回退</strong> · 未启用半浮点离屏渲染（
                      {caps?.hdrReason || '不可用'}）。管线、Shader
                      与参数保持一致，仅高光在写入时被钳制到 1.0。
                    </>
                  )}
                </div>
                {passInfos.map((info) => {
                  const def = STUDIO_PASS_DEFS.find((d) => d.id === info.id);
                  return (
                    <div
                      key={info.id}
                      className={`ts-pass${!info.active ? ' is-skipped' : ''}${
                        focusGroup && def?.group === focusGroup ? ' is-focus' : ''
                      }`}
                    >
                      <span className="ts-pass__idx">{def?.idx ?? '--'}</span>
                      <div>
                        <div className="ts-pass__name">{info.name}</div>
                        <div className="ts-pass__meta">{info.targetAndFormat}</div>
                        <div className="ts-pass__desc">{info.description}</div>
                      </div>
                      <span className={`ts-pass__tag${info.active ? ' is-on' : ''}`}>
                        {info.tag}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {tab === 'perf' ? (
              <div>
                <div className="ts-group-title">渲染档位</div>
                {qualityGrid}
                <div className="ts-quality-desc">
                  {quality.desc} 当前场景缓冲：{caps?.hdr ? 'RGBA16F（HDR）' : 'RGBA8（SDR 回退）'}
                  。
                </div>
                <div className="ts-group-title">实时指标</div>
                <div className="ts-stat-grid">
                  <div className="ts-stat">
                    <span>FPS</span>
                    <strong>{fpsText}</strong>
                  </div>
                  <div className="ts-stat">
                    <span>帧间隔</span>
                    <strong>{msText}</strong>
                  </div>
                  <div className="ts-stat">
                    <span>内部渲染尺寸</span>
                    <strong>{resText}</strong>
                  </div>
                  <div className="ts-stat">
                    <span>场景缓冲</span>
                    <strong>
                      {caps?.colorFormat ?? '--'} · {caps?.hdr ? 'HDR' : 'SDR'}
                    </strong>
                  </div>
                  <div className="ts-stat">
                    <span>绘制调用</span>
                    <strong>{perf ? perf.draws : '--'}</strong>
                  </div>
                  <div className="ts-stat">
                    <span>三角形</span>
                    <strong>{perf ? formatTris(perf.triangles) : '--'}</strong>
                  </div>
                  <div className="ts-stat">
                    <span>激活 Pass</span>
                    <strong>{perf ? `${perf.activePasses} / ${perf.totalPasses}` : '--'}</strong>
                  </div>
                  <div className="ts-stat">
                    <span>粒子数</span>
                    <strong>{perf ? perf.particles : '--'}</strong>
                  </div>
                </div>
                <div className="ts-perf-actions">
                  <button type="button" className="ts-mini-btn" onClick={onResetParams}>
                    重置后处理参数
                  </button>
                  <button type="button" className="ts-mini-btn" onClick={onResetCamera}>
                    复位相机
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="ts-lab-foot">
            <span className="ts-live">
              <i aria-hidden="true" />
              实时
            </span>
            <span>
              {fpsText} FPS · {msText}
            </span>
            <span>
              {resText} · {caps?.colorFormat ?? '--'}
            </span>
          </div>
        </>
      ) : (
        <div className="ts-tab-body ts-display-body">
          <div className="ts-group-title">画质档位</div>
          {qualityGrid}
          <div className="ts-quality-desc">{quality.desc}</div>
          <p className="ts-display-note">
            画质档位会自动平衡清晰度与流畅度；选择「性能」可降低设备负载、延长续航。
          </p>
          <div className="ts-perf-actions">
            <button type="button" className="ts-mini-btn" onClick={onResetCamera}>
              复位相机
            </button>
          </div>
        </div>
      )}
    </aside>
  );
});

/* ── tech drawer（协作指南，沿用 tech 命名与 .ts-tech-* 样式） ─────────── */

export interface StudioTechDrawerProps {
  open: boolean;
  onClose: () => void;
  /** 当前场景成员：用于在指南中展示实时的部门分工与任务快照。 */
  agents?: StudioAgent[];
  teamTitle?: string;
  runtimeLabel?: string;
  /** 点击指南中的部门 / 成员：关闭抽屉并在 3D 场景中聚焦对应成员。 */
  onSelectAgent?: (id: string) => void;
}

export const StudioTechDrawer = memo(function StudioTechDrawer({
  open,
  onClose,
  agents = [],
  teamTitle,
  runtimeLabel,
  onSelectAgent,
}: StudioTechDrawerProps) {
  if (!open) return null;
  const groups = groupStudioAgentsByDepartment(agents);
  const onlineCount = agents.filter((agent) => agent.status !== 'resting').length;
  const workingCount = agents.filter((agent) => agent.status === 'working').length;
  const discussingCount = agents.filter((agent) => agent.status === 'discussing').length;
  const restingCount = agents.filter((agent) => agent.status === 'resting').length;
  const averageProgress =
    agents.length > 0
      ? Math.round(
          agents.reduce(
            (sum, agent) => sum + (Number.isFinite(agent.progress) ? agent.progress : 0),
            0,
          ) / agents.length,
        )
      : 0;
  const safeTitle = teamTitle?.trim() || '当前团队';
  return (
    <>
      <div className="ts-tech-backdrop" onClick={onClose} aria-hidden="true" />
      <aside className="ts-tech-drawer" role="dialog" aria-modal="true" aria-label="团队协作指南">
        <header className="ts-tech-head">
          <div>
            <p className="ts-eyebrow">TEAM PLAYBOOK · 3D STUDIO</p>
            <h3 className="ts-tech-title">团队协作指南</h3>
            <p className="ts-tech-sub">
              把 3D
              办公室当作团队运行状态的可视化入口：四层分工、成员状态、中央数据舞台与交互方式都在这里说明。
            </p>
          </div>
          <button
            type="button"
            className="ts-sel-close"
            onClick={onClose}
            aria-label="关闭协作指南"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </header>
        <div className="ts-tech-body">
          <section>
            <h4>01 · 这个空间在展示什么</h4>
            <p>
              四个层级部门围坐在各自的圆桌旁，中央数据舞台汇总团队进度。成员的位置、姿态与颜色由当前团队会话的实时状态驱动，名册、指标卡与
              Sprint 白板会随运行进展同步更新。
            </p>
            <div className="ts-guide-stats">
              <div className="ts-guide-stat">
                <b title={safeTitle}>{safeTitle}</b>
                <span>{runtimeLabel || '运行状态'}</span>
              </div>
              <div className="ts-guide-stat">
                <b>{agents.length} 人</b>
                <span>{onlineCount} 在线</span>
              </div>
              <div className="ts-guide-stat">
                <b>{averageProgress}%</b>
                <span>平均任务进度</span>
              </div>
              <div className="ts-guide-stat">
                <b className="ts-guide-stat__split">
                  <i style={{ background: '#2f9fe8' }} />
                  {workingCount}
                  <i style={{ background: '#ff9a5c' }} />
                  {discussingCount}
                  <i style={{ background: '#35c28f' }} />
                  {restingCount}
                </b>
                <span>工作 · 讨论 · 休息</span>
              </div>
            </div>
          </section>
          <section>
            <h4>02 · 四层协作链路</h4>
            <div className="ts-guide-flow" aria-label="协作链路">
              <span>规划层</span>
              <i>→</i>
              <span>管控层</span>
              <i>→</i>
              <span>执行层</span>
              <i>→</i>
              <span>评审层</span>
            </div>
            <div className="ts-guide-depts">
              {groups.map(({ department, agents: members }) => {
                const first = members[0];
                const clickable = Boolean(first && onSelectAgent);
                const content = (
                  <>
                    <div className="ts-guide-dept__main">
                      <span className="ts-guide-dept__name" style={{ color: department.accent }}>
                        {department.label}
                      </span>
                      <span className="ts-guide-dept__duty">{department.duty}</span>
                    </div>
                    <span className="ts-guide-dept__count">
                      {members.length} 人
                      {clickable ? <span className="ts-guide-dept__go">定位</span> : null}
                    </span>
                  </>
                );
                return clickable ? (
                  <button
                    key={department.id}
                    type="button"
                    className="ts-guide-dept is-clickable"
                    title={`定位到${department.label}成员`}
                    onClick={() => first && onSelectAgent?.(first.id)}
                  >
                    {content}
                  </button>
                ) : (
                  <div key={department.id} className="ts-guide-dept">
                    {content}
                  </div>
                );
              })}
            </div>
            <p>
              任务沿「规划 → 管控 → 执行 →
              评审」流转：跨层交接时地面数据流会从来源圆桌亮起并飞向目标圆桌，评审结论再回流到规划层形成闭环。
            </p>
          </section>
          <section>
            <h4>03 · 当前成员与任务</h4>
            {agents.length === 0 ? (
              <p className="ts-guide-empty">当前会话暂无角色数据，成员就位后会在这里同步显示。</p>
            ) : (
              <div className="ts-guide-agents">
                {groups.map(({ department, agents: members }) =>
                  members.length === 0 ? null : (
                    <div key={department.id} className="ts-guide-group">
                      <div
                        className="ts-guide-group__head"
                        style={{ ['--dept' as string]: department.color }}
                      >
                        <span className="ts-guide-group__dot" aria-hidden="true" />
                        <span className="ts-guide-group__name">{department.label}</span>
                        <span className="ts-guide-group__count">{members.length} 人</span>
                      </div>
                      {members.map((agent) => {
                        const statusColor = agentStatusColor(agent.status);
                        const progress = Math.max(0, Math.min(100, agent.progress));
                        const content = (
                          <>
                            <span
                              className="ts-guide-agent__dot"
                              style={{ background: statusColor }}
                              aria-hidden="true"
                            />
                            <span className="ts-guide-agent__main">
                              <span className="ts-guide-agent__top">
                                <span className="ts-guide-agent__name">{agent.name}</span>
                                <span className="ts-guide-agent__role">{agent.role}</span>
                                <span
                                  className="ts-guide-agent__status"
                                  style={{ color: statusColor }}
                                >
                                  {agent.statusLabel}
                                </span>
                              </span>
                              <span className="ts-guide-agent__task">
                                {agent.task || agent.note || '等待团队调度'}
                              </span>
                              <span className="ts-guide-agent__progress" aria-hidden="true">
                                <i style={{ width: `${progress}%`, background: statusColor }} />
                              </span>
                            </span>
                          </>
                        );
                        return onSelectAgent ? (
                          <button
                            key={agent.id}
                            type="button"
                            className="ts-guide-agent is-clickable"
                            title={`聚焦 ${agent.name}`}
                            onClick={() => onSelectAgent(agent.id)}
                          >
                            {content}
                          </button>
                        ) : (
                          <div key={agent.id} className="ts-guide-agent">
                            {content}
                          </div>
                        );
                      })}
                    </div>
                  ),
                )}
              </div>
            )}
          </section>
          <section>
            <h4>04 · 成员状态与姿态</h4>
            <ul className="ts-guide-list">
              <li>
                <b style={{ color: '#2f9fe8' }}>工作中</b>
                ：伏案敲键盘、看屏幕点头，表示正在推进当前任务。
              </li>
              <li>
                <b style={{ color: '#ff9a5c' }}>讨论中</b>
                ：围坐圆桌、转头与手势，表示正在对齐方案或等待确认。
              </li>
              <li>
                <b style={{ color: '#35c28f' }}>休息中</b>
                ：靠坐、闭眼捧杯，表示本轮任务完成或等待下一轮调度。
              </li>
            </ul>
            <p>
              名册状态点、场景标签、地面数据流与详情卡进度条共用同一套状态色；点击成员可查看当前任务与进度。
            </p>
          </section>
          <section>
            <h4>05 · 场景元素速览</h4>
            <ul className="ts-guide-list">
              <li>
                <b>中央数据舞台</b>：部门占比数据环与团队看板，汇总当前团队整体状态。
              </li>
              <li>
                <b>指标卡</b>：悬停在舞台四周，实时展示成员、任务、汇报与运行态等关键指标。
              </li>
              <li>
                <b>Sprint 白板</b>：当前迭代的便签与检查项，反映成员、任务、汇报与链路健康。
              </li>
              <li>
                <b>数据流与气泡</b>：地面虚线表示跨层交接；「方案对齐中」与 Zzz 气泡表示讨论与休息。
              </li>
            </ul>
          </section>
          <section>
            <h4>06 · 交互与快捷键</h4>
            <ul className="ts-guide-list">
              <li>
                <b>视角</b>：拖拽旋转 · 右键 / Shift+左键平移 · 滚轮缩放 · 双击成员聚焦或空白复位。
              </li>
              <li>
                <b>键盘</b>：1–9 选择成员 · R 复位视角 · G 自动环绕 · Esc 关闭抽屉或取消选中。
              </li>
              <li>
                <b>面板</b>：名册按部门分组 · 对话与团队会话同源 · 显示可调画质档位 ·
                截图与全屏位于顶栏右侧。
              </li>
            </ul>
          </section>
        </div>
      </aside>
    </>
  );
});

/* ── fallback ────────────────────────────────────────────────────────── */

export const StudioFallback = memo(function StudioFallback({
  fallback,
}: {
  fallback: StudioFallbackState;
}) {
  return (
    <div className="ts-fallback" role="alert">
      <div className="ts-fallback-card">
        {fallback.loading ? <div className="ts-spinner" aria-hidden="true" /> : null}
        <h2>{fallback.title}</h2>
        <p>{fallback.message}</p>
      </div>
    </div>
  );
});
