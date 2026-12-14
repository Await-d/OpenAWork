/**
 * MobileSessionSwitcherSheet — 手机端「会话」切换面板（方案 A）。
 *
 * ## 为什么需要它
 *
 * `≤640px` 时 `FusionSidebar` 的 Rail 不渲染、容器宽度为 0，会话列表只剩标题栏
 * 那个 `☰` 抽屉；底部 tab 条是「文件 / 浏览器 / 审查 / 会话概览」，**没有会话**。
 * 于是手机上切会话只有两条路：顶部已打开的标签，或一个不显眼的汉堡。用户反馈的
 * 「手机端只有顶部的会话切换」就是这两条路的必然结果。
 *
 * 本面板把「按工作区切换会话」放进拇指区：底部最左一个「会话」按钮，点开是
 * 底部 sheet —— 顶部一排工作区 chips，下面是该工作区的会话。
 *
 * ## 与侧栏抽屉的分工（**不要合并**）
 *
 * - 侧栏抽屉（`FusionSidebar` 的 `mobileDrawerOpen`）是**管理**视角：工作区分组可
 *   折叠、有父子会话、SSH 徽标、右键菜单、重命名 / 删除 / 导出。
 * - 本面板是**切换**视角：默认「全部」按工作区分组，点 chip 收窄到一个工作区；
 *   行只保留标题 / 时间 / 运行态 / 置顶，点一下就切走并收起。
 *
 * 两者都从 `useSessions()` 取数，但渲染模型不同（树 vs 扁平 + 筛选）。把抽屉
 * 撑成全屏并不能替代它：手机上真正稀缺的是「一次点击的可见范围」，不是宽度。
 *
 * ## 为什么自己调 `useSessions()` 而不是让 ChatPage 传数据
 *
 * 那需要把 20+ 个字段穿过三层 props（ChatPage → FusionChatMainShell → 本组件），
 * 而收益只是少一个 hook 实例。`useSessions` 明确支持多实例常驻（见其文件头），
 * 同参并发请求由 `loadSessionListSingleFlight` 压成一次，因此这里按需挂载即可。
 *
 * ## 数据不变量（改之前先读）
 *
 * 1. **`sessions` 已是子树聚合后的显示值**（`useSessions` 出口统一过
 *    `applySessionDisplayStates`），所以「子代理在跑、父会话空闲」会显示成忙碌。
 *    不要在这里再读原始 `state_status` 自行判断。
 * 2. **时间文案必须交给 `BaseSessionRow`**：它内部接 `useSessionRowClock` 按档位
 *    推进（1 分钟内 10s、1 小时内 30s），忙碌行则停 ticker 改显示「进行中」。
 *    自己 `formatSessionTime(updated_at)` 求值一次会冻在「刚刚」，直到下一次
 *    列表刷新 —— 而刷新在快照语义相等时保留旧数组引用，根本不会重渲染。
 * 3. **chips 的选中值是 `groupKey` 而不是路径**：`groupKey` 是
 *    `(sshConnectionId, workspacePath)` 二元组的编码，两台主机上的同名目录是两个
 *    工作区。只存路径会让远端筛选串到本地分组上。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Session } from '../../../hooks/workspace/useSessions.js';
import { useSessions } from '../../../hooks/workspace/useSessions.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { BaseSessionRow } from '../../../components/layout/sidebar/BaseSessionRow.js';
import { SessionRowIcon } from '../../../components/layout/sidebar/SessionRowIcon.js';
import { WorkspaceSshBadge } from '../../../components/layout/workspace/WorkspaceSshBadge.js';
import { useSshConnectionLabels } from '../../../hooks/workspace/useSshConnectionLabels.js';
import type { WorkspaceSessionTreeNode } from '../../../utils/session/session-grouping.js';
import {
  formatSessionBusyLabel,
  isSessionBusyState,
} from '../../../utils/session/session-state-label.js';
import './MobileSessionSwitcherSheet.css';

/**
 * chips 选中值的持久化键。
 *
 * 存 `groupKey`（含 U+0000 分隔符），因此写入前必须 `encodeURIComponent` —— 裸的
 * `\u0000` 在 localStorage 里合法但不可读，出问题时完全没法从 devtools 判断存了什么。
 */
const WORKSPACE_FILTER_STORAGE_KEY = 'openawork:mobile-session-workspace-filter';

const ALL_WORKSPACES = 'all';

/**
 * 分组头 SSH 徽标的宽度上限。
 *
 * 手机面板宽度有限，且同一行还要放工作区名与计数：别名不给上限就会把组名
 * 挤成省略号，而组名才是这个列表的主信息。超长别名先截断，完整连接名与
 * 端点仍在 `title` 提示里。
 */
const GROUP_SSH_BADGE_MAX_WIDTH = 140;

/**
 * 工作区 chips 上 SSH 徽标的宽度上限。
 *
 * chip 是横向滚动的筛选条，一枚 chip 要同时装下工作区名、远端标识与计数。
 * 别名口径与分组头一致（`SSH · 别名`），但上限更紧：一条 chip 占满屏宽就
 * 把剩下的工作区推到屏幕外，筛选反而变难。完整连接名仍在 `title` 提示里。
 */
const CHIP_SSH_BADGE_MAX_WIDTH = 96;

function readStoredWorkspaceFilter(): string {
  if (typeof window === 'undefined') return ALL_WORKSPACES;
  try {
    const raw = window.localStorage.getItem(WORKSPACE_FILTER_STORAGE_KEY);
    if (!raw) return ALL_WORKSPACES;
    return decodeURIComponent(raw) || ALL_WORKSPACES;
  } catch {
    // 隐私模式 / 存储被禁用时 localStorage 会抛；筛选退化成「全部」而不是让面板崩掉。
    return ALL_WORKSPACES;
  }
}

function writeStoredWorkspaceFilter(value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WORKSPACE_FILTER_STORAGE_KEY, encodeURIComponent(value));
  } catch {
    // 写失败只影响「下次打开记住筛选」，不影响本次操作。
  }
}

/**
 * 按谓词过滤会话树，**保留命中节点的祖先链**。
 *
 * 子会话命中而父会话不命中时，父节点必须留下 —— 否则缩进层级消失，用户看到的
 * 是一棵被压平的树，看不出这条子会话属于谁。父节点自身不命中时只作为容器渲染
 * （`matched` 为 false），由调用方决定是否弱化。
 */
function filterSessionTree(
  nodes: readonly WorkspaceSessionTreeNode<Session>[],
  predicate: (session: Session) => boolean,
): WorkspaceSessionTreeNode<Session>[] {
  const result: WorkspaceSessionTreeNode<Session>[] = [];
  for (const node of nodes) {
    const children = filterSessionTree(node.children, predicate);
    if (predicate(node.session) || children.length > 0) {
      result.push({ ...node, children });
    }
  }
  return result;
}

interface FlatRow {
  readonly session: Session;
  /** 子会话缩进层级：0 = 根，1 = 一级子会话（子代理派生的会话）。 */
  readonly depth: number;
}

/** 先序遍历成扁平列表：手机上不做树折叠，但要保留缩进让父子关系可见。 */
function flattenSessionTree(
  nodes: readonly WorkspaceSessionTreeNode<Session>[],
  depth = 0,
  out: FlatRow[] = [],
): FlatRow[] {
  for (const node of nodes) {
    out.push({ session: node.session, depth });
    flattenSessionTree(node.children, depth + 1, out);
  }
  return out;
}

export interface MobileSessionSwitcherSheetProps {
  /**
   * 面板是否展开。
   *
   * 组件本身**常驻挂载**，`open` 只控制 DOM：`useSessions` 每次挂载都要重新拉一次
   * `/sessions`，而「会话」是手机端的主入口 —— 每次点开都闪一下「正在加载」比多一个
   * hook 实例更伤体验（同参并发请求本来就会被 `loadSessionListSingleFlight` 合并）。
   */
  readonly open: boolean;
  readonly currentSessionId: string | null;
  readonly onClose: () => void;
  /** 选中一条会话：由宿主负责路由跳转，本组件只管收起自己。 */
  readonly onSelectSession: (sessionId: string) => void;
}

export function MobileSessionSwitcherSheet({
  open,
  currentSessionId,
  onClose,
  onSelectSession,
}: MobileSessionSwitcherSheetProps) {
  const {
    sessions,
    sessionTreeGroups,
    isLoadingSessions,
    sessionsError,
    fetchSessions,
    hasMoreSessions,
    isLoadingMoreSessions,
    loadMoreSessions,
    newSession,
  } = useSessions();
  const pinnedSessions = useUIStateStore((s) => s.pinnedSessions);
  // 只在列表里确实有远端工作区时才拉连接列表：无 SSH 用户不应为这个徽标
  // 多打一次网关（同 `FusionSidebarChatGroupSection` 的口径）。
  const sshConnections = useSshConnectionLabels(
    sessionTreeGroups.some((group) => (group.sshConnectionId ?? null) !== null),
  );

  const [query, setQuery] = useState('');
  const [workspaceFilter, setWorkspaceFilter] = useState(readStoredWorkspaceFilter);

  const pinned = useMemo(() => new Set(pinnedSessions), [pinnedSessions]);
  const normalizedQuery = query.trim().toLowerCase();

  /**
   * 实际生效的工作区筛选。
   *
   * 持久化下来的 `groupKey` 可能已经不存在了 —— 该工作区的会话被删光、或换一台设备
   * 后列表变了。此时若直接按它过滤，用户会看到一个空列表且没有任何 chip 高亮，
   * 完全无从判断「是被筛掉了还是真的没有会话」。
   *
   * 用**派生值**回落而不是 `setState`：不额外触发渲染，也不会把用户的持久化选择
   * 抹掉 —— 那个工作区回来时筛选会自动恢复。
   */
  const activeFilter = useMemo(() => {
    if (workspaceFilter === ALL_WORKSPACES) return ALL_WORKSPACES;
    return sessionTreeGroups.some((group) => group.groupKey === workspaceFilter)
      ? workspaceFilter
      : ALL_WORKSPACES;
  }, [workspaceFilter, sessionTreeGroups]);

  /**
   * 当前筛选下要渲染的分组。
   *
   * 顺序即 `sessionTreeGroups` 的顺序（组内按活跃度、组间按名称稳定位，见
   * `session-grouping.ts`），**不在这里重排**：面板与侧栏看到的分组顺序必须一致，
   * 否则同一个用户在两处切换会找不到刚才那一组。
   */
  const visibleGroups = useMemo(() => {
    const filterByChip =
      activeFilter === ALL_WORKSPACES
        ? sessionTreeGroups
        : sessionTreeGroups.filter((group) => group.groupKey === activeFilter);

    if (!normalizedQuery) {
      return filterByChip.map((group) => ({
        group,
        rows: flattenSessionTree(group.roots),
      }));
    }

    return filterByChip
      .map((group) => {
        const workspaceMatched = group.workspaceLabel.toLowerCase().includes(normalizedQuery);
        // 工作区名命中时保留整组：用户搜的是「那个工作区里的东西」，把组内会话
        // 按标题再过一遍只会得到「搜了工作区却只看到一条」的困惑。
        const roots = workspaceMatched
          ? group.roots
          : filterSessionTree(group.roots, (session) =>
              (session.title ?? session.id).toLowerCase().includes(normalizedQuery),
            );
        return { group, rows: flattenSessionTree(roots) };
      })
      .filter((entry) => entry.rows.length > 0);
  }, [sessionTreeGroups, activeFilter, normalizedQuery]);

  const visibleSessionCount = useMemo(
    () => visibleGroups.reduce((total, entry) => total + entry.rows.length, 0),
    [visibleGroups],
  );

  const totalSessionCount = sessions.length;

  const handleWorkspaceFilterChange = useCallback((next: string) => {
    setWorkspaceFilter(next);
    writeStoredWorkspaceFilter(next);
  }, []);

  const handleSelect = useCallback(
    (sessionId: string) => {
      onSelectSession(sessionId);
      // 面板是模态的：选中后必须自己收起，否则它继续盖住刚切换到的会话，
      // 用户还得多点一次遮罩才能看到内容 —— 那正是「手机上不好切换」的体感来源。
      onClose();
    },
    [onSelectSession, onClose],
  );

  const handleNewSession = useCallback(() => {
    // 带着当前筛选的工作区新建：用户在「gateway-api」这一组里点「新建会话」，
    // 期望的是「在这个工作区里开一个新会话」，而不是回到全局默认工作区。
    const target =
      activeFilter === ALL_WORKSPACES
        ? null
        : (sessionTreeGroups.find((group) => group.groupKey === activeFilter) ?? null);

    if (target) {
      void newSession(target.workspacePath, target.sshConnectionId ?? null);
    } else {
      void newSession();
    }
    onClose();
  }, [activeFilter, sessionTreeGroups, newSession, onClose]);

  // Esc 关闭：手机上没有物理 Esc，但外接键盘 / 桌面浏览器窄窗口下这是最自然的
  // 退出方式。不做焦点陷阱 —— 与 `FusionMobileBottomPanel` 的既有做法保持一致。
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const renderBody = () => {
    // 只有「一条数据都没有」时才整屏报错：已经有列表时把内容藏起来，等于让一次
    // 网络抖动把用户正在找的会话全部抹掉。与侧栏「错误条 + 列表」并存的做法一致。
    if (sessionsError && totalSessionCount === 0) {
      return (
        <div className="mobile-session-switcher__state" role="alert">
          <p className="mobile-session-switcher__state-title">{sessionsError}</p>
          <p className="mobile-session-switcher__state-hint">网络恢复后可以重试</p>
          <button
            type="button"
            className="mobile-session-switcher__state-action"
            onClick={() => void fetchSessions()}
          >
            重试
          </button>
        </div>
      );
    }

    if (isLoadingSessions && totalSessionCount === 0) {
      return (
        <div className="mobile-session-switcher__state" aria-live="polite">
          <p className="mobile-session-switcher__state-title">正在加载会话…</p>
        </div>
      );
    }

    if (visibleSessionCount === 0) {
      return (
        <div className="mobile-session-switcher__state">
          <p className="mobile-session-switcher__state-title">
            {normalizedQuery ? '没有匹配的会话' : '这个工作区还没有会话'}
          </p>
          <p className="mobile-session-switcher__state-hint">
            {normalizedQuery ? '换个关键词试试' : '新建一个会话开始工作'}
          </p>
        </div>
      );
    }

    return (
      <>
        {visibleGroups.map(({ group, rows }) => (
          <section
            key={group.groupKey}
            className="mobile-session-switcher__group"
            aria-label={group.workspaceLabel}
          >
            <h3 className="mobile-session-switcher__group-head">
              <span className="mobile-session-switcher__group-name">{group.workspaceLabel}</span>
              {(group.sshConnectionId ?? null) !== null && (
                <WorkspaceSshBadge
                  connectionId={group.sshConnectionId ?? null}
                  connections={sshConnections}
                  showConnectionName
                  maxWidth={GROUP_SSH_BADGE_MAX_WIDTH}
                />
              )}
              <span className="mobile-session-switcher__group-count">{rows.length}</span>
            </h3>
            {rows.map(({ session, depth }) => {
              const isActive = session.id === currentSessionId;
              return (
                <div
                  key={session.id}
                  className="mobile-session-switcher__row"
                  data-depth={depth > 0 ? 'nested' : 'root'}
                >
                  <BaseSessionRow
                    sessionId={session.id}
                    title={session.title?.trim() || '未命名会话'}
                    timeValue={session.updated_at}
                    running={isSessionBusyState(session.state_status)}
                    stateLabel={formatSessionBusyLabel(session.state_status)}
                    active={isActive}
                    // 图标槽同时承载**会话标识**（emoji / 对话模式字形）与**运行态状态点**
                    // （绿=运行中 / 黄=等待处理 / 红=上次失败）。漏传它的后果不只是少个
                    // 图标：`running` / `stateLabel` 只改**时间槽位**的文案，状态点整块
                    // 消失，面板看起来像「不支持状态」。
                    icon={<SessionRowIcon session={session} active={isActive} />}
                    pinned={pinned.has(session.id)}
                    density="cozy"
                    onSelect={handleSelect}
                  />
                </div>
              );
            })}
          </section>
        ))}

        {hasMoreSessions ? (
          <button
            type="button"
            className="mobile-session-switcher__more"
            disabled={isLoadingMoreSessions}
            onClick={() => void loadMoreSessions()}
          >
            {isLoadingMoreSessions ? '正在加载…' : '加载更早的会话'}
          </button>
        ) : null}
      </>
    );
  };

  // 所有 hook 已执行完，这里只决定 DOM 渲不渲染。
  if (!open) return null;

  return (
    <div
      className="mobile-session-switcher"
      role="dialog"
      aria-modal="true"
      aria-label="切换会话"
      data-testid="mobile-session-switcher"
    >
      <button
        type="button"
        className="mobile-session-switcher__backdrop"
        aria-label="关闭会话面板"
        onClick={onClose}
      />
      <div className="mobile-session-switcher__sheet">
        <div className="mobile-session-switcher__handle" aria-hidden="true" />

        <div className="mobile-session-switcher__head">
          <h2 className="mobile-session-switcher__title">会话</h2>
          <span className="mobile-session-switcher__subtitle">
            {totalSessionCount} 个 · {sessionTreeGroups.length} 个工作区
          </span>
          <button
            type="button"
            className="mobile-session-switcher__close"
            aria-label="关闭"
            onClick={onClose}
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="mobile-session-switcher__search">
          <svg
            aria-hidden="true"
            className="mobile-session-switcher__search-icon"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <circle cx="11" cy="11" r="7" />
            <line x1="20" y1="20" x2="16.5" y2="16.5" />
          </svg>
          <input
            className="mobile-session-switcher__search-input"
            type="search"
            inputMode="search"
            placeholder="搜索会话或工作区"
            aria-label="搜索会话或工作区"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        <div className="mobile-session-switcher__chips" role="group" aria-label="按工作区筛选">
          <button
            type="button"
            className="mobile-session-switcher__chip"
            aria-pressed={activeFilter === ALL_WORKSPACES}
            data-active={activeFilter === ALL_WORKSPACES ? 'true' : 'false'}
            onClick={() => handleWorkspaceFilterChange(ALL_WORKSPACES)}
          >
            全部
            <span className="mobile-session-switcher__chip-count">{totalSessionCount}</span>
          </button>
          {sessionTreeGroups.map((group) => {
            const active = group.groupKey === activeFilter;
            return (
              <button
                key={group.groupKey}
                type="button"
                className="mobile-session-switcher__chip"
                aria-pressed={active}
                data-active={active ? 'true' : 'false'}
                title={group.workspacePath ?? group.workspaceLabel}
                onClick={() => handleWorkspaceFilterChange(group.groupKey)}
              >
                {group.workspaceLabel}
                {(group.sshConnectionId ?? null) !== null && (
                  <WorkspaceSshBadge
                    connectionId={group.sshConnectionId ?? null}
                    connections={sshConnections}
                    showConnectionName
                    maxWidth={CHIP_SSH_BADGE_MAX_WIDTH}
                  />
                )}
                <span className="mobile-session-switcher__chip-count">{group.sessions.length}</span>
              </button>
            );
          })}
        </div>

        {sessionsError && totalSessionCount > 0 ? (
          <div className="mobile-session-switcher__error" role="alert">
            <span className="mobile-session-switcher__error-text">{sessionsError}</span>
            <button
              type="button"
              className="mobile-session-switcher__error-action"
              onClick={() => void fetchSessions()}
            >
              重试
            </button>
          </div>
        ) : null}

        <div className="mobile-session-switcher__list">{renderBody()}</div>

        <div className="mobile-session-switcher__foot">
          <button type="button" className="mobile-session-switcher__new" onClick={handleNewSession}>
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
            >
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            新建会话
          </button>
        </div>
      </div>
    </div>
  );
}
