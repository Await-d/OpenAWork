import type { RefObject } from 'react';
import type {
  WorkbenchFilter,
  WorkbenchFilterCounts,
  WorkbenchProjectOption,
} from './home-workbench.types.js';

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

const FILTER_OPTIONS: ReadonlyArray<{ readonly key: WorkbenchFilter; readonly label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'needs', label: '待处理' },
  { key: 'running', label: '在跑' },
  { key: 'done', label: '已结束' },
];

export interface HomeWorkbenchTopbarProps {
  readonly counts: WorkbenchFilterCounts;
  readonly search: string;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onSearchChange: (value: string) => void;
  readonly onPendingClick: () => void;
}

export interface HomeWorkbenchHeaderProps {
  readonly counts: WorkbenchFilterCounts;
  readonly filter: WorkbenchFilter;
  readonly projectKey: string;
  readonly projects: readonly WorkbenchProjectOption[];
  readonly onFilterChange: (filter: WorkbenchFilter) => void;
  readonly onProjectChange: (projectKey: string) => void;
}

function formatTodayLabel(now = new Date()): string {
  return `${now.getMonth() + 1} 月 ${now.getDate()} 日 · ${WEEKDAYS[now.getDay()] ?? ''}`;
}

/**
 * 顶部搜索条。它是 `.wb-scroll` 的直接子元素（吸顶、全宽），**不能**放进
 * `.wb-canvas`：后者是 `container-type: inline-size` 容器且带 `max-width` 与内边距，
 * 放进去会让吸顶条被限制在内容列里。
 */
export function HomeWorkbenchTopbar({
  counts,
  search,
  searchInputRef,
  onSearchChange,
  onPendingClick,
}: HomeWorkbenchTopbarProps) {
  return (
    <div className="wb-topbar">
      <div className="wb-topbar-inner">
        <div className="wb-topbar-title">
          <span className="wb-topbar-mark" aria-hidden="true" />
          <span>工作台</span>
        </div>
        <div className="wb-search">
          <svg
            className="wb-search-glyph"
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={searchInputRef}
            type="search"
            value={search}
            placeholder="搜索任务、项目或 Agent…"
            aria-label="搜索任务、项目或 Agent"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onSearchChange(event.target.value)}
          />
          <kbd>Ctrl K</kbd>
        </div>
        <button
          type="button"
          className="wb-pending-pill"
          aria-label={`查看待处理任务，共 ${counts.needs} 项`}
          onClick={onPendingClick}
        >
          <span className="wb-pending-dot" aria-hidden="true" />
          <span>待处理</span>
          <strong>{counts.needs}</strong>
        </button>
      </div>
    </div>
  );
}

/**
 * 画布标题与筛选。**必须**渲染在 `.wb-canvas` 内部：窄容器下把标题区改为纵向堆叠
 * 的规则挂在 `@container wb-canvas (max-width: 1080px)` 上，容器外的元素命中不了
 * 这条查询——小屏下标题块会被右侧 `flex-shrink: 0` 的筛选控件挤成 0 宽、逐字竖排。
 */
export function HomeWorkbenchHeader({
  counts,
  filter,
  projectKey,
  projects,
  onFilterChange,
  onProjectChange,
}: HomeWorkbenchHeaderProps) {
  return (
    <header className="wb-header">
      <div className="wb-title-block">
        <div className="wb-eyebrow">
          <span className="wb-eyebrow-dot" aria-hidden="true" />
          跨项目总览
        </div>
        <h1>
          工作台 <span className="wb-date">{formatTodayLabel()}</span>
        </h1>
        <p>所有项目的进展都在这里。需要你处理的任务集中到中间，其他工作按项目安静归档。</p>
      </div>
      <div className="wb-controls">
        <div className="wb-filter-tabs" role="group" aria-label="按状态筛选">
          {FILTER_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              className={`wb-filter-btn${filter === option.key ? ' is-active' : ''}`}
              aria-pressed={filter === option.key}
              onClick={() => onFilterChange(option.key)}
            >
              {option.label} <span className="wb-filter-count">{counts[option.key]}</span>
            </button>
          ))}
        </div>
        <label className="wb-project-filter">
          <span className="wb-sr-only">按项目筛选</span>
          <select
            value={projectKey}
            aria-label="按项目筛选"
            onChange={(event) => onProjectChange(event.target.value)}
          >
            <option value="all">全部项目</option>
            {projects.map((project) => (
              <option key={project.key} value={project.key}>
                {project.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    </header>
  );
}
