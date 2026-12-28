import { useEffect, useMemo, useState } from 'react';
import { createTeamClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { MEDIA } from '../../../styles/breakpoints.js';

type TitlebarDensity = 'mobile' | 'tablet' | 'desktop';

// 手机档（≤640）标题栏为单行：摘要用紧凑「团队 + 短工作区」形态，给会话标签让出横向空间。
const MOBILE_TITLEBAR_QUERY = MEDIA.compactMobile;
/** 平板档上界 = 桌面下界之下（≤1179）。与 `useBreakpoint` 的 tablet 区间同口径。 */
const TABLET_TITLEBAR_QUERY = MEDIA.belowDesktop;

/** 路由里的 team workspace 段可能是 UUID；直接展示 id 很难看，解析成工作区名字。 */
const WORKSPACE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const workspaceNameCache = new Map<string, string>();

interface TeamTitlebarSummaryProps {
  readonly pathname: string;
  /**
   * 是否占满剩余宽度。与 Team 会话标签并排时传 false，让摘要按内容收缩、
   * 把横向空间留给标签列表；单独占据 Team 上下文行时保持 true。
   */
  readonly fill?: boolean;
}

function getWorkspaceId(pathname: string): string | null {
  const workspaceId = pathname.match(/^\/team\/([^/?#]+)/)?.[1];
  if (!workspaceId) {
    return null;
  }
  try {
    return decodeURIComponent(workspaceId);
  } catch {
    return workspaceId;
  }
}

function getTitlebarDensity(): TitlebarDensity {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'desktop';
  }

  if (window.matchMedia(MOBILE_TITLEBAR_QUERY).matches) {
    return 'mobile';
  }

  if (window.matchMedia(TABLET_TITLEBAR_QUERY).matches) {
    return 'tablet';
  }

  return 'desktop';
}

function useTitlebarDensity(): TitlebarDensity {
  const [density, setDensity] = useState<TitlebarDensity>(() => getTitlebarDensity());

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }

    const mobileMedia = window.matchMedia(MOBILE_TITLEBAR_QUERY);
    const tabletMedia = window.matchMedia(TABLET_TITLEBAR_QUERY);
    const update = () => setDensity(getTitlebarDensity());
    update();
    mobileMedia.addEventListener('change', update);
    tabletMedia.addEventListener('change', update);
    return () => {
      mobileMedia.removeEventListener('change', update);
      tabletMedia.removeEventListener('change', update);
    };
  }, []);

  return density;
}

export function TeamTitlebarSummary({ pathname, fill = true }: TeamTitlebarSummaryProps) {
  const accessToken = useAuthStore((state) => state.accessToken);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const workspaceId = useMemo(() => getWorkspaceId(pathname), [pathname]);
  const [workspaceName, setWorkspaceName] = useState<string | null>(() =>
    workspaceId ? (workspaceNameCache.get(workspaceId) ?? null) : null,
  );

  useEffect(() => {
    if (!workspaceId) {
      setWorkspaceName(null);
      return;
    }
    const cached = workspaceNameCache.get(workspaceId);
    if (cached) {
      setWorkspaceName(cached);
      return;
    }
    if (!accessToken || !gatewayUrl) {
      setWorkspaceName(null);
      return;
    }
    let cancelled = false;
    const client = createTeamClient(gatewayUrl);
    void client
      .listWorkspacesResult(accessToken)
      .then((result) => {
        if (cancelled || !result.ok || !result.workspaces) {
          return;
        }
        for (const workspace of result.workspaces) {
          workspaceNameCache.set(workspace.id, workspace.name);
        }
        const hit = result.workspaces.find((workspace) => workspace.id === workspaceId);
        setWorkspaceName(hit?.name ?? null);
      })
      .catch(() => {
        /* 名称解析失败时回退显示 id，不影响导航 */
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, accessToken, gatewayUrl]);

  const workspaceLabel = useMemo(() => {
    if (!workspaceId) {
      return '全部工作区';
    }
    const name = workspaceName ?? workspaceNameCache.get(workspaceId);
    if (name) {
      return name;
    }
    // 名称还没解析出来时不要把 UUID 露给用户（解析失败也一样）。
    return WORKSPACE_ID_PATTERN.test(workspaceId) ? '工作区' : workspaceId;
  }, [workspaceId, workspaceName]);
  const mobileWorkspaceLabel = useMemo(() => {
    if (!workspaceId) {
      return '全部';
    }
    return workspaceLabel.length > 6 ? `${workspaceLabel.slice(0, 6)}…` : workspaceLabel;
  }, [workspaceId, workspaceLabel]);
  const density = useTitlebarDensity();
  const compact = density !== 'desktop';

  if (density === 'mobile') {
    return (
      <div
        aria-label="Team 工作台层级"
        title={workspaceLabel}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          flex: fill ? 1 : '0 1 auto',
          minWidth: 0,
          overflow: 'hidden',
          color: 'var(--fg-muted)',
          fontSize: 11,
        }}
      >
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            height: 20,
            padding: '0 7px',
            borderRadius: 9999,
            border: '1px solid var(--accent-border)',
            background: 'var(--accent-subtle)',
            color: 'var(--accent)',
            fontWeight: 700,
            lineHeight: 1,
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          团队
        </span>
        <span
          style={{
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: 'var(--fg-strong)',
            fontWeight: 650,
          }}
        >
          {mobileWorkspaceLabel}
        </span>
      </div>
    );
  }

  return (
    <div
      aria-label="Team 工作台层级"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: density === 'desktop' ? 8 : 4,
        flex: fill ? 1 : '0 1 auto',
        minWidth: 0,
        overflow: 'hidden',
        color: 'var(--fg-muted)',
        fontSize: density === 'desktop' ? 12 : 11,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: density === 'desktop' ? 8 : 4,
          minWidth: 0,
          flexShrink: compact ? 1 : 0,
        }}
      >
        <span
          style={{
            color: 'var(--fg-default)',
            fontWeight: 650,
            whiteSpace: 'nowrap',
          }}
        >
          {density === 'desktop' ? '团队工作台' : '团队'}
        </span>
        <span aria-hidden="true" style={{ color: 'var(--border-strong)' }}>
          /
        </span>
        <span
          title={workspaceLabel}
          style={{
            maxWidth: density === 'tablet' ? 132 : 180,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: 'var(--fg-strong)',
            fontWeight: 650,
          }}
        >
          {workspaceLabel}
        </span>
      </div>

      {density === 'desktop' ? (
        <span
          aria-label="Team 页面内导航提示"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            height: 20,
            padding: '0 8px',
            borderRadius: 9999,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-overlay)',
            color: 'var(--fg-muted)',
            fontSize: 11,
            fontWeight: 600,
            lineHeight: 1,
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          会话与文件在页内切换
        </span>
      ) : (
        <span
          aria-label="Team 页面内导航提示"
          style={{
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: 'var(--fg-subtle)',
            fontSize: 11,
            fontWeight: 600,
          }}
        >
          页内切换
        </span>
      )}
    </div>
  );
}
