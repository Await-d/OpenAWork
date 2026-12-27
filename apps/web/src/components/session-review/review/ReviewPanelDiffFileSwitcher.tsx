import { useEffect, useRef, useState } from 'react';
import './ReviewPanelDiffFileSwitcher.css';

/** 路径里最后两段（`src/chat/a.ts`），窄栏里比整条路径更好认，也不容易同名混淆。 */
function formatFileLabel(filePath: string): string {
  const segments = filePath.split(/[/\\]+/).filter((segment) => segment.length > 0);
  return segments.slice(-2).join('/') || filePath;
}

function ChevronIcon({ direction }: { readonly direction: 'down' | 'left' | 'right' }) {
  const path =
    direction === 'down'
      ? 'm6 9 6 6 6-6'
      : direction === 'left'
        ? 'm15 18-6-6 6-6'
        : 'm9 18 6-6-6-6';
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="12"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.2"
      viewBox="0 0 24 24"
      width="12"
    >
      <path d={path} />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="12"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      viewBox="0 0 24 24"
      width="12"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  );
}

export interface ReviewPanelDiffFileSwitcherProps {
  readonly activeFile: string;
  readonly additions: number;
  readonly deletions: number;
  /** 当前审查范围内的全部文件路径（顺序与左侧列表一致）。 */
  readonly files: readonly string[];
  readonly onSelect: (file: string) => void;
}

/**
 * 代码区顶部的文件切换器。
 *
 * 左侧列表仍是主入口；这里提供第二条入口，因为审查时目光停在代码上，
 * 回左侧列表点一下再回来会打断「这处改动对得上吗」的连续判断。
 * 两条入口共享同一个 `selectedFilePath` 状态，不存在两份选中态。
 */
export function ReviewPanelDiffFileSwitcher({
  activeFile,
  additions,
  deletions,
  files,
  onSelect,
}: ReviewPanelDiffFileSwitcherProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const index = files.indexOf(activeFile);
  const previousFile = index > 0 ? files[index - 1] : undefined;
  const nextFile = index >= 0 && index < files.length - 1 ? files[index + 1] : undefined;
  const multiple = files.length > 1;

  useEffect(() => {
    if (!open) {
      return;
    }
    const closeOnOutsidePointer = (event: PointerEvent): void => {
      if (rootRef.current?.contains(event.target as Node)) {
        return;
      }
      setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  // 切换文件后收起：列表还开着而内容已换，用户会以为下拉没生效。
  useEffect(() => {
    setOpen(false);
  }, [activeFile]);

  return (
    <div className="review-panel-diff-file-header">
      <div className="review-panel-diff-file-header__nav">
        <button
          aria-label="上一个文件"
          className="review-panel-diff-file-header__step"
          disabled={previousFile === undefined}
          onClick={() => {
            if (previousFile !== undefined) {
              onSelect(previousFile);
            }
          }}
          title={previousFile ?? '已经是第一个文件'}
          type="button"
        >
          <ChevronIcon direction="left" />
        </button>

        <div className="review-panel-diff-file-header__menu" ref={rootRef}>
          <button
            aria-expanded={multiple ? open : undefined}
            aria-haspopup={multiple ? 'listbox' : undefined}
            aria-label={multiple ? `当前文件 ${activeFile}，点击切换` : activeFile}
            className="review-panel-diff-file-header__trigger"
            disabled={!multiple}
            onClick={() => setOpen((previous) => !previous)}
            title={multiple ? `${activeFile}（点击切换文件）` : activeFile}
            type="button"
          >
            <FileIcon />
            <span className="review-panel-diff-file-header__name">
              {formatFileLabel(activeFile)}
            </span>
            {multiple ? <ChevronIcon direction="down" /> : null}
          </button>

          {open && multiple ? (
            <ul
              aria-label="切换文件"
              className="review-panel-diff-file-header__list"
              role="listbox"
            >
              {files.map((file) => {
                const selected = file === activeFile;
                const className = selected
                  ? 'review-panel-diff-file-header__option review-panel-diff-file-header__option--active'
                  : 'review-panel-diff-file-header__option';
                return (
                  <li aria-selected={selected} key={file} role="option">
                    <button
                      className={className}
                      onClick={() => onSelect(file)}
                      title={file}
                      type="button"
                    >
                      <span className="review-panel-diff-file-header__option-path">{file}</span>
                      {selected ? <span aria-hidden="true">✓</span> : null}
                    </button>
                  </li>
                );
              })}
              {/* 计数放在列表底部：快速确认「一共有几个文件」，不用去数。 */}
              <li aria-hidden="true" className="review-panel-diff-file-header__count">
                共 {files.length} 个文件{index >= 0 ? ` · 第 ${index + 1} 个` : ''}
              </li>
            </ul>
          ) : null}
        </div>

        <button
          aria-label="下一个文件"
          className="review-panel-diff-file-header__step"
          disabled={nextFile === undefined}
          onClick={() => {
            if (nextFile !== undefined) {
              onSelect(nextFile);
            }
          }}
          title={nextFile ?? '已经是最后一个文件'}
          type="button"
        >
          <ChevronIcon direction="right" />
        </button>
      </div>

      <span className="review-panel-diff-file-header__stat">
        <span className="review-panel-diff-file-header__additions">+{additions}</span>
        <span className="review-panel-diff-file-header__deletions">-{deletions}</span>
      </span>
    </div>
  );
}
