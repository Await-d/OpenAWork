import React, { useEffect, useRef, useState } from 'react';
import { useOpenPathInSystem } from '../file-tree/use-open-path-in-system.js';
import { formatWorkspaceGroupDeleteLabel } from './workspace-group-deletion.js';
import { formatWorkspaceGroupPathEditLabel } from './workspace-group-path-edit.js';

const PlusIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

const ChevronDownIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

const ChevronRightIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <polyline points="9 18 15 12 9 6" />
  </svg>
);

const FolderIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  </svg>
);

const TrashIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6" />
    <path d="M14 11v6" />
  </svg>
);

const PinIcon = () => (
  <svg
    aria-hidden="true"
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1Z" />
  </svg>
);

const PencilIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
);

export interface WorkspaceGroupMenuProps {
  workspacePath: string | null;
  workspaceLabel: string;
  sessionCount: number;
  x: number;
  y: number;
  isCollapsed: boolean;
  showCollapseAction?: boolean;
  canDelete?: boolean;
  onClose: () => void;
  onNewSession: () => void;
  onToggleCollapse: () => void;
  onDelete?: () => void;
  /** 触发重命名工作区（仅改展示名）；未传或无工作区时不展示该入口。 */
  onRename?: () => void;
  /**
   * 触发「编辑工作区路径」（改路径并迁移组内会话）。
   *
   * 与 `onRename` 严格区分：重命名只改**展示名**（存 localStorage 别名），不碰任何
   * 会话；编辑路径会改写组内会话的工作区绑定，必须走确认弹窗。未传时不展示该入口。
   */
  onEditPath?: () => void;
  /** 工作区是否已设置自定义名称：用于把菜单项文案区分为「重命名 / 清除名称」。 */
  hasCustomName?: boolean;
  /** 该工作区是否已置顶。未传 `onTogglePin` 时不展示置顶入口。 */
  isPinned?: boolean;
  /**
   * 切换置顶状态。与标签右键菜单共用同一份 `pinnedWorkspaces` 状态，
   * 因此两端看到的顺序始终一致（跨端也一致）。
   */
  onTogglePin?: () => void;
}

const menuStyle: React.CSSProperties = {
  position: 'fixed',
  zIndex: 9999,
  background: 'var(--bg-overlay)',
  border: '1px solid var(--border-default)',
  borderRadius: 8,
  padding: '4px 0',
  minWidth: 160,
  boxShadow: 'var(--shadow-md)',
};

const sepStyle: React.CSSProperties = {
  margin: '3px 0',
  border: 'none',
  borderTop: '1px solid var(--border-subtle)',
};

function MenuItem({
  label,
  icon,
  onClick,
  disabled,
  title,
  danger,
}: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  /** hover 提示；主要用于解释「为什么这一项是禁用的」。 */
  title?: string;
  /** 破坏性操作（删除）：用 danger 色与常规项区分，避免误点。 */
  danger?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <button
      type="button"
      disabled={disabled}
      aria-disabled={disabled || undefined}
      title={title}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={onClick}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        width: '100%',
        padding: '6px 12px',
        border: 'none',
        background: hovered && !disabled ? 'var(--bg-overlay)' : 'transparent',
        color: disabled ? 'var(--fg-muted)' : danger ? 'var(--danger)' : 'var(--fg-strong)',
        fontSize: 12,
        textAlign: 'left',
        cursor: disabled ? 'default' : 'pointer',
        transition: 'background 80ms ease',
      }}
    >
      <span
        style={{
          width: 14,
          height: 14,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        {icon}
      </span>
      {label}
    </button>
  );
}

export default function WorkspaceGroupMenu({
  workspacePath,
  workspaceLabel,
  sessionCount,
  x,
  y,
  isCollapsed,
  showCollapseAction = true,
  canDelete = false,
  onClose,
  onNewSession,
  onToggleCollapse,
  onDelete,
  onRename,
  onEditPath,
  hasCustomName = false,
  isPinned = false,
  onTogglePin,
}: WorkspaceGroupMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const { canOpen: canOpenSystem, unavailableReason, openInSystem } = useOpenPathInSystem();
  // 文案与删除语义共用 `workspace-group-deletion` 的唯一实现：有会话是「连同会话删」，
  // 没会话才是「移除工作区」，未绑定分组没有工作区可摘。
  const deleteLabel = formatWorkspaceGroupDeleteLabel({
    workspacePath,
    workspaceLabel,
    sessionCount,
  });

  // 关菜单策略：全局监听器（capture phase mousedown）。
  // 不用 fullscreen overlay 按钮——它会拦截二次右键，导致菜单只能弹一次。
  useEffect(() => {
    const handleMouseDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', handleMouseDown, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [onClose]);

  return (
    <>
      <div
        ref={menuRef}
        style={{ ...menuStyle, top: y, left: x }}
        role="menu"
        aria-label="工作区操作菜单"
      >
        <MenuItem
          label="在此新建会话"
          icon={<PlusIcon />}
          onClick={() => {
            onNewSession();
            onClose();
          }}
        />
        {onTogglePin && workspacePath !== null && (
          <MenuItem
            label={isPinned ? '取消置顶此工作区' : '置顶此工作区'}
            icon={<PinIcon />}
            onClick={() => {
              onTogglePin();
              onClose();
            }}
          />
        )}
        {showCollapseAction && (
          <>
            <MenuItem
              label={isCollapsed ? '展开' : '折叠'}
              icon={isCollapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
              onClick={() => {
                onToggleCollapse();
                onClose();
              }}
            />
            <hr style={sepStyle} />
          </>
        )}
        {/* 已从无效的 `window.open('file://' + path)`（在 WebView 里会被直接
            拦掉，点了没反应）换成 Tauri IPC。入口始终展示：环境不支持时
            置灰禁用并说明原因，而不是留一个会失败的活入口。 */}
        <MenuItem
          label="在系统文件管理器中打开"
          icon={<FolderIcon />}
          disabled={!canOpenSystem || workspacePath === null}
          title={
            !canOpenSystem
              ? unavailableReason
              : workspacePath === null
                ? '当前工作区没有关联本机目录'
                : undefined
          }
          onClick={() => {
            if (workspacePath) {
              openInSystem(workspacePath);
            }
            onClose();
          }}
        />
        {onRename && (
          <MenuItem
            label={hasCustomName ? '修改工作区名称' : '重命名工作区'}
            icon={<PencilIcon />}
            disabled={workspacePath === null}
            title={workspacePath === null ? '当前分组没有关联工作区目录' : undefined}
            onClick={() => {
              onRename();
              onClose();
            }}
          />
        )}
        {onEditPath && (
          <MenuItem
            label={formatWorkspaceGroupPathEditLabel({ workspacePath, sessionCount })}
            icon={<FolderIcon />}
            disabled={workspacePath === null}
            title={workspacePath === null ? '当前分组没有关联工作区目录' : undefined}
            onClick={() => {
              onEditPath();
              onClose();
            }}
          />
        )}
        {canDelete && onDelete && (
          <>
            <hr style={sepStyle} />
            <MenuItem
              label={deleteLabel}
              icon={<TrashIcon />}
              danger
              onClick={() => {
                onDelete();
                onClose();
              }}
            />
          </>
        )}
      </div>
    </>
  );
}
