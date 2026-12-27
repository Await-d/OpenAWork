import { useEffect, useRef } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { supportsFieldSizingContent } from '../../../utils/dom/field-sizing.js';
import type { WorkbenchFilterCounts, WorkbenchProjectOption } from './home-workbench.types.js';

const MAX_COMPOSER_HEIGHT = 132;

export interface HomeWorkbenchComposerProps {
  readonly value: string;
  readonly projects: readonly WorkbenchProjectOption[];
  readonly selectedProjectKey: string;
  readonly counts: WorkbenchFilterCounts;
  readonly isPending: boolean;
  readonly onChange: (value: string) => void;
  readonly onProjectChange: (projectKey: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export function HomeWorkbenchComposer({
  value,
  projects,
  selectedProjectKey,
  counts,
  isPending,
  onChange,
  onProjectChange,
  onSubmit,
}: HomeWorkbenchComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }
    // 支持 `field-sizing: content` 的引擎由 CSS 原生撑高，显式内联 height 会覆盖它。
    if (supportsFieldSizingContent()) {
      textarea.style.height = '';
      return;
    }
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, MAX_COMPOSER_HEIGHT)}px`;
  }, [value]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) {
      return;
    }
    if (event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    if (isPending) {
      return;
    }
    const form = event.currentTarget.form;
    if (!form) {
      return;
    }
    if (typeof form.requestSubmit === 'function') {
      form.requestSubmit();
      return;
    }
    form.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
  };

  return (
    <div className="wb-footer">
      <form className="wb-composer" aria-label="新建任务" onSubmit={onSubmit}>
        <div className="wb-composer-top">
          <span className="wb-composer-label">新任务</span>
          <span className="wb-composer-hint">回车创建 · Shift+Enter 换行</span>
        </div>
        <textarea
          ref={textareaRef}
          className="wb-composer-input"
          rows={1}
          value={value}
          placeholder="说一件想做的事，回车就在工作台创建任务…"
          aria-label="描述新任务"
          disabled={isPending}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        <div className="wb-composer-bottom">
          <div className="wb-composer-tools">
            <label className="wb-composer-project">
              <span className="wb-sr-only">任务所属项目</span>
              <select
                value={selectedProjectKey}
                aria-label="任务所属项目"
                disabled={isPending}
                onChange={(event) => onProjectChange(event.target.value)}
              >
                {projects.map((project) => (
                  <option key={project.key} value={project.key}>
                    {project.kind === 'team'
                      ? `团队 · ${project.label}`
                      : `项目 · ${project.label}`}
                  </option>
                ))}
              </select>
            </label>
            <span className="wb-composer-chip">自动选择 Agent</span>
          </div>
          <button
            type="submit"
            className="wb-composer-send"
            aria-label="创建任务"
            title="创建任务（Enter）"
            disabled={isPending || value.trim().length === 0}
          >
            {isPending ? (
              <span className="wb-spinner" aria-hidden="true" />
            ) : (
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 19V5" />
                <path d="m5 12 7-7 7 7" />
              </svg>
            )}
          </button>
        </div>
      </form>
      <div className="wb-status-strip" aria-label="工作台状态">
        <span>
          <i className="wb-status-dot wb-status-dot--running" aria-hidden="true" />
          在跑 <strong>{counts.running}</strong>
        </span>
        <span>
          <i className="wb-status-dot wb-status-dot--needs" aria-hidden="true" />
          等你处理 <strong>{counts.needs}</strong>
        </span>
        <span>
          <i className="wb-status-dot wb-status-dot--done" aria-hidden="true" />
          已结束 <strong>{counts.done}</strong>
        </span>
        <span className="wb-status-strip-spacer" />
        <span className="wb-status-strip-note">数据来自当前会话与团队工作区</span>
      </div>
    </div>
  );
}
