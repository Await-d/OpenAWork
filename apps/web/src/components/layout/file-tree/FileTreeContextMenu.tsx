import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

const FilePlusIcon = () => (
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
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
    <line x1="12" y1="12" x2="12" y2="18" />
    <line x1="9" y1="15" x2="15" y2="15" />
  </svg>
);

const FolderPlusIcon = () => (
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
    <line x1="12" y1="11" x2="12" y2="17" />
    <line x1="9" y1="14" x2="15" y2="14" />
  </svg>
);

const RefreshIcon = () => (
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
    <polyline points="23 4 23 10 17 10" />
    <polyline points="1 20 1 14 7 14" />
    <path d="M3.51 9a9 9 0 0 1 14.13-3.36L23 10" />
    <path d="M20.49 15a9 9 0 0 1-14.13 3.36L1 14" />
  </svg>
);

const OpenIcon = () => (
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
    <path d="M14 3h7v7" />
    <path d="M10 14 21 3" />
    <path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
  </svg>
);

const CopyIcon = () => (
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
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);

const RelativePathIcon = () => (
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
    <path d="M4 7h16" />
    <path d="M4 12h10" />
    <path d="M4 17h7" />
    <path d="m15 16 3 3 3-3" />
    <path d="M18 8v11" />
  </svg>
);

const MessageIcon = () => (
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
    <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z" />
    <path d="M8 9h8" />
    <path d="M8 13h5" />
  </svg>
);

const SparkSessionIcon = () => (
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
    <path d="M12 3 9.8 8.2 4 10.4l5.8 2.1L12 18l2.2-5.5 5.8-2.1-5.8-2.2z" />
    <path d="M19 17v4" />
    <path d="M17 19h4" />
  </svg>
);

const DeleteIcon = () => (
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
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <line x1="10" y1="11" x2="10" y2="17" />
    <line x1="14" y1="11" x2="14" y2="17" />
  </svg>
);

const RenameIcon = () => (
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
    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
  </svg>
);

const ExternalOpenIcon = () => (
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
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    <polyline points="15 3 21 3 21 9" />
    <line x1="10" y1="14" x2="21" y2="3" />
  </svg>
);

export interface FileTreeContextMenuProps {
  x: number;
  y: number;
  targetLabel: string;
  targetType: 'root' | 'file' | 'directory';
  relativePath: string | null;
  canOpen: boolean;
  canCreateSession: boolean;
  onClose: () => void;
  onOpen: () => void;
  /**
   * 在系统里打开该条目：目录交给文件管理器，文件交给系统默认程序。
   *
   * 菜单项**始终展示**；能力不可用时置灰禁用，并用 `unavailableReason`
   * 说明原因（见 `useOpenPathInSystem`）——让用户知道这里点不动是环境
   * 限制，而不是功能还没做。
   */
  canOpenInSystem: boolean;
  /** 能力不可用时的 hover 提示；可用时可不传。 */
  unavailableReason?: string;
  onOpenInSystem?: () => void;
  onCopyPath: () => void;
  onCopyRelativePath: () => void;
  onReferenceInChat?: () => void;
  onCreateSession?: () => void;
  onCreateFile?: () => void;
  onCreateFolder?: () => void;
  onRefresh: () => void;
  onDelete?: () => void;
  onRename?: () => void;
  /**
   * 当前选中项数（默认 1）。
   *
   * >1 时菜单切成「多选语义」：只保留对一批条目都有意义的动作，文案带上数量，
   * 单项专属的动作（打开、新建、重命名、以此目录新建会话）一律隐藏——让它们
   * 置灰反而会诱导用户去点，而「重命名 5 个」在语义上根本不成立。
   */
  selectionCount?: number;
}

// 视口内夹取时四边保留的最小边距，避免菜单贴边。
const VIEWPORT_MARGIN = 8;

const menuStyle: React.CSSProperties = {
  position: 'fixed',
  zIndex: 9999,
  background: 'var(--bg-overlay)',
  border: '1px solid var(--border-default)',
  borderRadius: 10,
  padding: '6px 0',
  minWidth: 232,
  boxShadow: 'var(--shadow-lg)',
  // 菜单高于视口时可滚动，保证所有菜单项仍然可达。
  maxHeight: 'calc(100vh - 16px)',
  overflowY: 'auto',
};

const dividerStyle: React.CSSProperties = {
  height: 1,
  background: 'var(--border-subtle)',
  margin: '5px 8px',
};

function MenuItem({
  label,
  icon,
  onClick,
  disabled = false,
  danger = false,
  title,
}: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** hover 提示；主要用于解释「为什么这一项是禁用的」。 */
  title?: string;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <button
      type="button"
      disabled={disabled}
      role="menuitem"
      title={title}
      aria-disabled={disabled || undefined}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={onClick}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 9,
        width: '100%',
        padding: '7px 12px',
        border: 'none',
        background:
          hovered && !disabled
            ? danger
              ? 'color-mix(in oklch, var(--danger) 10%, transparent)'
              : 'var(--bg-overlay)'
            : 'transparent',
        color: disabled ? 'var(--fg-muted)' : danger ? 'var(--danger)' : 'var(--fg-strong)',
        fontSize: 12,
        textAlign: 'left',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        transition: 'background 80ms ease, color 80ms ease',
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

export default function FileTreeContextMenu({
  x,
  y,
  targetLabel,
  targetType,
  relativePath,
  canOpen,
  canCreateSession,
  onClose,
  onOpen,
  canOpenInSystem,
  unavailableReason,
  onOpenInSystem,
  onCopyPath,
  onCopyRelativePath,
  onReferenceInChat,
  onCreateSession,
  onCreateFile,
  onCreateFolder,
  onRefresh,
  onDelete,
  onRename,
  selectionCount = 1,
}: FileTreeContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ left: x, top: y });

  // 菜单是 fixed 定位：先渲染到原始鼠标坐标，再按实际尺寸夹取回视口内。
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    setPosition({
      left: Math.min(Math.max(x, VIEWPORT_MARGIN), maxLeft),
      top: Math.min(Math.max(y, VIEWPORT_MARGIN), maxTop),
    });
  }, [x, y]);

  const baseLabel =
    targetType === 'root'
      ? '根目录'
      : targetType === 'directory'
        ? targetLabel
        : `${targetLabel} 所在目录`;

  // 多选态：只保留「对一批条目都成立」的动作。
  const multiSelected = selectionCount > 1;

  // 关闭策略：使用全局 mousedown / contextmenu 监听，不用 fullscreen overlay 按钮。
  // 这样：(1) 用户在菜单外部点击 → 关闭菜单；(2) 用户在菜单外部右键 → 关闭当前菜单
  // 但事件能继续传到目标元素，由其自己的 onContextMenu 触发新的菜单。
  // 之前用 overlay button 的方式会拦截二次右键，导致只能触发一次。
  useEffect(() => {
    const handleMouseDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        // 不调用 preventDefault：让右键事件继续传播到目标元素
        onClose();
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    // 用 capture phase 确保比目标元素的 onContextMenu 先收到（关菜单），
    // 但不阻止 contextmenu 事件的默认行为或冒泡，所以目标元素的 handler
    // 仍然可以触发并打开新菜单。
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
        style={{ ...menuStyle, top: position.top, left: position.left }}
        role="menu"
        aria-label="文件树操作菜单"
      >
        <div
          style={{
            padding: '6px 12px 8px',
            borderBottom: '1px solid var(--border-subtle)',
            marginBottom: 4,
          }}
        >
          <div style={{ fontSize: 10, color: 'var(--fg-muted)', marginBottom: 3 }}>
            {multiSelected ? '多选操作' : '当前位置'}
          </div>
          <div
            style={{
              fontSize: 12,
              color: 'var(--fg-strong)',
              fontWeight: 600,
              maxWidth: 240,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={targetLabel}
          >
            {multiSelected ? `已选中 ${selectionCount} 项` : targetLabel}
          </div>
        </div>
        {targetType === 'file' && !multiSelected && (
          <MenuItem
            label="打开文件"
            icon={<OpenIcon />}
            disabled={!canOpen}
            onClick={() => {
              onOpen();
              onClose();
            }}
          />
        )}
        {/*
          目录交给文件管理器、文件交给系统默认程序——在系统侧本来就是同一个
          动作（打开该路径），文案如实区分。入口始终展示：不可用时置灰并
          说明原因，好过让用户猜这个功能是否存在。
        */}
        <MenuItem
          label={targetType === 'file' ? '用系统默认程序打开' : '在系统文件管理器中打开'}
          icon={<ExternalOpenIcon />}
          disabled={!canOpenInSystem || !onOpenInSystem}
          title={canOpenInSystem ? undefined : unavailableReason}
          onClick={() => {
            onOpenInSystem?.();
            onClose();
          }}
        />
        <MenuItem
          label="复制完整路径"
          icon={<CopyIcon />}
          onClick={() => {
            onCopyPath();
            onClose();
          }}
        />
        {/* 相对路径只在单选时有意义：多选下「复制相对路径」会产出 N 行不同前缀的
            相对串，用户拿到的是一份无法直接粘贴的清单。 */}
        {multiSelected ? null : (
          <MenuItem
            label={relativePath ? `复制相对路径：${relativePath}` : '复制相对路径'}
            icon={<RelativePathIcon />}
            disabled={!relativePath}
            onClick={() => {
              onCopyRelativePath();
              onClose();
            }}
          />
        )}
        {onReferenceInChat ? (
          <MenuItem
            label={
              multiSelected
                ? `引用 ${selectionCount} 项到对话`
                : targetType === 'directory' || targetType === 'root'
                  ? '引用目录到对话'
                  : '引用文件到对话'
            }
            icon={<MessageIcon />}
            onClick={() => {
              onReferenceInChat();
              onClose();
            }}
          />
        ) : null}
        {(targetType === 'directory' || targetType === 'root') &&
        onCreateSession &&
        !multiSelected ? (
          <MenuItem
            label="以此目录新建会话"
            icon={<SparkSessionIcon />}
            disabled={!canCreateSession}
            onClick={() => {
              onCreateSession();
              onClose();
            }}
          />
        ) : null}
        {(onCreateFile || onCreateFolder) && !multiSelected ? <div style={dividerStyle} /> : null}
        {onCreateFile && !multiSelected ? (
          <MenuItem
            label={`在${baseLabel}中新建文件`}
            icon={<FilePlusIcon />}
            onClick={() => {
              onCreateFile();
              onClose();
            }}
          />
        ) : null}
        {onCreateFolder && !multiSelected ? (
          <MenuItem
            label={`在${baseLabel}中新建文件夹`}
            icon={<FolderPlusIcon />}
            onClick={() => {
              onCreateFolder();
              onClose();
            }}
          />
        ) : null}
        <MenuItem
          label={targetType === 'root' ? '刷新文件树' : `刷新${baseLabel}`}
          icon={<RefreshIcon />}
          onClick={() => {
            onRefresh();
            onClose();
          }}
        />
        {targetType !== 'root' && (onRename || onDelete) && <div style={dividerStyle} />}
        {targetType !== 'root' && onRename && !multiSelected && (
          <MenuItem
            label={`重命名${targetType === 'directory' ? '文件夹' : '文件'}`}
            icon={<RenameIcon />}
            onClick={() => {
              onRename();
              onClose();
            }}
          />
        )}
        {targetType !== 'root' && onDelete && (
          <MenuItem
            label={
              multiSelected
                ? `删除 ${selectionCount} 项`
                : `删除${targetType === 'directory' ? '文件夹' : '文件'}`
            }
            icon={<DeleteIcon />}
            onClick={() => {
              onDelete();
              onClose();
            }}
            danger
          />
        )}
      </div>
    </>
  );
}
