import { Link } from 'react-router';
import { HomeRelativeTime } from '../HomeRelativeTime.js';
import { getWorkbenchGroupAnchorId } from './home-workbench-model.js';
import type { WorkbenchColumn, WorkbenchGroup, WorkbenchTask } from './home-workbench.types.js';

function HomeWorkbenchTaskCard({ task }: { readonly task: WorkbenchTask }) {
  const isRunning = task.status === 'running' && task.needs === null;
  const statusKey = task.needs ? 'needs' : task.status;
  return (
    <Link
      to={task.route}
      className={`wb-task-card wb-tone-${task.projectTone}${task.needs ? ' is-needs' : ''}`}
      data-status={statusKey}
      data-needs={task.needs?.type}
      aria-label={`${task.title}，${task.projectLabel}，${task.statusLabel}`}
    >
      <span className="wb-card-top">
        <span className="wb-project-tag">
          <span className="wb-project-tag-dot" aria-hidden="true" />
          {task.projectLabel}
        </span>
        <span className="wb-status-pill" data-status={statusKey} data-needs={task.needs?.type}>
          {task.statusLabel}
        </span>
      </span>
      <span className="wb-card-title">{task.title}</span>
      <span className="wb-card-snippet">{task.snippet}</span>
      <span className="wb-card-footer">
        <span className="wb-card-kind">{task.kind === 'team' ? '团队任务' : '对话'}</span>
        <span className="wb-card-time">
          {isRunning ? '进行中' : <HomeRelativeTime value={task.updatedAt} />}
        </span>
        {task.needs ? <span className="wb-card-action">{task.needs.actionLabel} →</span> : null}
      </span>
    </Link>
  );
}

function HomeWorkbenchGroup({ group }: { readonly group: WorkbenchGroup }) {
  const anchorId = getWorkbenchGroupAnchorId(group.id);
  const headingId = `${anchorId}-title`;
  return (
    <section
      id={anchorId}
      className={`wb-group wb-group--${group.kind} wb-tone-${group.tone}`}
      aria-labelledby={headingId}
    >
      <header className="wb-group-header">
        <span className="wb-group-dot" aria-hidden="true" />
        <h2 id={headingId} className="wb-group-title">
          {group.title}
        </h2>
        <span className="wb-group-count">{group.tasks.length}</span>
        <span className="wb-group-hint">{group.hint}</span>
      </header>
      <div className="wb-group-body">
        {group.tasks.map((task) => (
          <HomeWorkbenchTaskCard key={task.id} task={task} />
        ))}
      </div>
    </section>
  );
}

export function HomeWorkbenchColumns({
  columns,
}: {
  readonly columns: readonly WorkbenchColumn[];
}) {
  const layoutClass =
    columns.length === 1 ? 'wb-columns--single' : columns.length === 2 ? 'wb-columns--double' : '';
  return (
    <div className={`wb-columns ${layoutClass}`.trim()}>
      {columns.map((column) => (
        <div key={column.key} className={`wb-column wb-column--${column.key}`}>
          {column.groups.map((group) => (
            <HomeWorkbenchGroup key={group.id} group={group} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function HomeWorkbenchLoading() {
  return (
    <div className="wb-loading-grid" role="status" aria-label="正在加载工作台">
      {[0, 1, 2].map((column) => (
        <div key={column} className="wb-loading-column">
          <div className="wb-loading-group">
            <span className="wb-skeleton wb-skeleton--title" />
            <span className="wb-skeleton wb-skeleton--card" />
            <span className="wb-skeleton wb-skeleton--card" />
          </div>
        </div>
      ))}
    </div>
  );
}
