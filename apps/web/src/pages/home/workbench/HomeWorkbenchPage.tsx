import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import type { FormEvent } from 'react';
import { useSessions } from '../../../hooks/workspace/useSessions.js';
import { useTeamSidebarSessions } from '../../../hooks/workspace/useTeamSidebarSessions.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { HomeWorkbenchHeader, HomeWorkbenchTopbar } from './HomeWorkbenchHeader.js';
import { HomeWorkbenchColumns, HomeWorkbenchLoading } from './HomeWorkbenchColumns.js';
import { HomeWorkbenchComposer } from './HomeWorkbenchComposer.js';
import { HomeWorkbenchMinimap } from './HomeWorkbenchMinimap.js';
import {
  DEFAULT_UNBOUND_PROJECT,
  buildComposerProjectOptions,
  buildWorkbenchColumns,
  buildWorkbenchData,
  filterWorkbenchData,
  getWorkbenchGroupAnchorId,
} from './home-workbench-model.js';
import { useHomeWorkbenchActions } from './use-home-workbench-actions.js';
import type { WorkbenchFilter } from './home-workbench.types.js';
import './home-workbench.css';

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  const tagName = target.tagName.toLowerCase();
  if (tagName === 'input' || tagName === 'textarea' || tagName === 'select') {
    return true;
  }
  return target.closest('.xterm') !== null;
}

export default function HomeWorkbenchPage() {
  const { sessions, isLoadingSessions, sessionsError, fetchSessions } = useSessions();
  const {
    sessions: teamSessions,
    workspaces,
    loading: teamLoading,
    error: teamError,
    refresh: refreshTeam,
    runtime,
  } = useTeamSidebarSessions();
  const pinnedSessions = useUIStateStore((state) => state.pinnedSessions);
  const { createTask } = useHomeWorkbenchActions();
  const [filter, setFilter] = useState<WorkbenchFilter>('all');
  const [projectKey, setProjectKey] = useState('all');
  const [search, setSearch] = useState('');
  const [composerText, setComposerText] = useState('');
  const [composerProjectKey, setComposerProjectKey] = useState('');
  const [isSubmitting, startTransition] = useTransition();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const data = useMemo(
    () =>
      buildWorkbenchData({
        sessions,
        teamSessions,
        workspaces,
        runtime,
        pinnedSessionIds: pinnedSessions,
      }),
    [sessions, teamSessions, workspaces, runtime, pinnedSessions],
  );
  const filtered = useMemo(
    () => filterWorkbenchData(data, { filter, projectKey, search }),
    [data, filter, projectKey, search],
  );
  const columns = useMemo(() => buildWorkbenchColumns(filtered.groups), [filtered.groups]);
  const composerProjects = useMemo(() => buildComposerProjectOptions(data), [data]);
  const activeComposerProject =
    composerProjects.find((project) => project.key === composerProjectKey) ??
    composerProjects[0] ??
    DEFAULT_UNBOUND_PROJECT;

  const loading = isLoadingSessions || teamLoading;
  const hasAnyTasks = data.tasks.length > 0;
  const hasVisibleTasks = filtered.groups.length > 0;
  const loadError = [sessionsError, teamError].filter(Boolean).join(' · ') || null;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') {
        return;
      }
      if (isEditableShortcutTarget(event.target)) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const scrollToTop = () => {
    const container = scrollRef.current;
    if (container && typeof container.scrollTo === 'function') {
      container.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handlePendingClick = () => {
    setFilter('needs');
    scrollToTop();
  };

  const handleClearFilters = () => {
    setFilter('all');
    setProjectKey('all');
    setSearch('');
  };

  const handleRetry = () => {
    void fetchSessions();
    refreshTeam();
  };

  const handleSelectGroup = (groupId: string) => {
    const element = document.getElementById(getWorkbenchGroupAnchorId(groupId));
    if (!element) {
      return;
    }
    if (typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = composerText.trim();
    if (!text) {
      toast('先写下要开始的任务', 'error');
      return;
    }
    const project = activeComposerProject;
    startTransition(async () => {
      const created = await createTask({ text, project });
      if (created) {
        setComposerText('');
      }
    });
  };

  return (
    <section className="wb-home" aria-label="工作台首页">
      <div className="wb-scroll" ref={scrollRef}>
        <HomeWorkbenchTopbar
          counts={filtered.counts}
          search={search}
          searchInputRef={searchInputRef}
          onSearchChange={setSearch}
          onPendingClick={handlePendingClick}
        />
        <div className="wb-canvas">
          <HomeWorkbenchHeader
            counts={filtered.counts}
            filter={filter}
            projectKey={projectKey}
            projects={data.projects}
            onFilterChange={setFilter}
            onProjectChange={setProjectKey}
          />
          {loadError && hasAnyTasks ? (
            <div className="wb-error" role="alert">
              <div className="wb-error-copy">
                <strong>部分工作台数据加载失败</strong>
                <span>{loadError}</span>
              </div>
              <button type="button" className="wb-retry-button" onClick={handleRetry}>
                重试
              </button>
            </div>
          ) : null}

          {loading && !hasAnyTasks ? (
            <HomeWorkbenchLoading />
          ) : loadError && !hasAnyTasks ? (
            <div className="wb-empty wb-empty--error">
              <span className="wb-empty-mark" aria-hidden="true">
                !
              </span>
              <h2>暂时无法加载工作台</h2>
              <p>{loadError}</p>
              <button type="button" className="wb-secondary-button" onClick={handleRetry}>
                重试
              </button>
            </div>
          ) : !hasAnyTasks ? (
            <div className="wb-empty">
              <span className="wb-empty-mark" aria-hidden="true">
                ＋
              </span>
              <h2>还没有任务</h2>
              <p>
                在下方输入框描述你要做的事，回车创建第一个任务。团队工作区和对话会按项目自动归组。
              </p>
            </div>
          ) : !hasVisibleTasks ? (
            <div className="wb-empty">
              <span className="wb-empty-mark" aria-hidden="true">
                ⌕
              </span>
              <h2>没有找到匹配的任务</h2>
              <p>换一个关键词，或者清除筛选后回到完整画布。</p>
              <button type="button" className="wb-secondary-button" onClick={handleClearFilters}>
                清除筛选
              </button>
            </div>
          ) : (
            <HomeWorkbenchColumns columns={columns} />
          )}
        </div>
      </div>

      <HomeWorkbenchMinimap columns={columns} onSelectGroup={handleSelectGroup} />

      <HomeWorkbenchComposer
        value={composerText}
        projects={composerProjects}
        selectedProjectKey={activeComposerProject.key}
        counts={data.counts}
        isPending={isSubmitting}
        onChange={setComposerText}
        onProjectChange={setComposerProjectKey}
        onSubmit={handleSubmit}
      />
    </section>
  );
}
