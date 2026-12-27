/**
 * team 页 3D 办公场景全屏视图（纯展示组件）。
 *
 * 把 useTeamOfficeScene 的共享相机/参数状态接到 OfficeThreeCanvas 上；TeamPageV2 只负责在树中
 * 摆放，全屏开关 / ESC 退出与共享状态的接线细节在上层 hook 与调用方。
 */

import { OfficeThreeCanvas } from '../runtime/tabs/office/OfficeThreeCanvas.js';
import type { StudioSharedState } from '../runtime/tabs/office/team-studio/shared-state.js';
import type { AgentTeamsSidebarTeam } from '../runtime/data/team-runtime-types.js';

export interface TeamPageOfficeSceneProps {
  /** office tab 与全屏视图共享的相机 / 后处理参数状态。 */
  readonly studioState: StudioSharedState;
  readonly selectedAgentId: string;
  readonly runtimeStatus: AgentTeamsSidebarTeam['status'] | null;
  readonly selectedSessionTitle: string | null;
  readonly onSelectAgent: (agentId: string) => void;
  /** 团队主会话（接待层）id；全屏 3D 视图内嵌同一份对话流与 composer。 */
  readonly receptionSessionId?: string | null;
  readonly composerEnabled?: boolean;
  readonly classicWorkbench?: boolean;
  readonly onOpenSession?: (sessionId: string) => void;
  /** 退出全屏（ESC 关闭按钮）。 */
  readonly onExitFullscreen: () => void;
}

export function TeamPageOfficeScene({
  studioState,
  selectedAgentId,
  runtimeStatus,
  selectedSessionTitle,
  onSelectAgent,
  receptionSessionId = null,
  composerEnabled = false,
  classicWorkbench = false,
  onOpenSession,
  onExitFullscreen,
}: TeamPageOfficeSceneProps) {
  return (
    <div
      className="team-v2-fullscreen-shell"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 100,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--bg-base)',
      }}
      role="dialog"
      aria-label="3D 全屏视图"
    >
      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        <OfficeThreeCanvas
          selectedAgentId={selectedAgentId}
          runtimeStatus={runtimeStatus}
          selectedSessionTitle={selectedSessionTitle}
          onSelectAgent={onSelectAgent}
          studioState={studioState}
          fullscreen
          receptionSessionId={receptionSessionId}
          composerEnabled={composerEnabled}
          classicWorkbench={classicWorkbench}
          onOpenSession={onOpenSession}
        />
        {/* 浮层化 ESC 按钮：不再单独占用一条深色顶栏，按钮位置与 3D 顶栏/对话面板头部让位由 CSS 处理。 */}
        <button
          type="button"
          className="team-v2-control team-v2-control--surface"
          onClick={onExitFullscreen}
          style={{
            position: 'absolute',
            top: 12,
            right: 14,
            zIndex: 40,
            padding: '8px 12px',
            borderRadius: 10,
            border: '1px solid rgba(255, 255, 255, 0.85)',
            color: '#1d2c42',
            fontSize: 11,
            fontWeight: 700,
            cursor: 'pointer',
            backdropFilter: 'blur(6px)',
          }}
          aria-label="关闭全屏"
        >
          ESC 关闭
        </button>
      </div>
    </div>
  );
}
