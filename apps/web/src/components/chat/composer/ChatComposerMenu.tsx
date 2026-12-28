/**
 * ChatComposerMenu — 命令/提及菜单
 *
 * 从 ChatComposer.tsx 拆分出来的斜杠命令和 @ 文件提及菜单。
 */

import type { RefObject } from 'react';
import type {
  ComposerMenuState,
  MentionItem,
  SlashCommandItem,
} from '../../conversation-runtime/messages/support.js';
import { FileIcon, FolderIcon } from '../../file-editor/preview/FileIcon.js';
import { writeRefItem } from '../../../utils/ref/ref-current.js';
import {
  ComposerHintChip,
  composerHeaderTitleStyle,
  composerListPrimaryTextStyle,
  getSlashBadgeStyle,
} from './chat-composer-primitives.js';
import { groupSlashCommandItems } from './composer-slash-groups.js';
import { groupMentionItems, type MentionGroupKey } from './composer-mention-groups.js';

export interface ChatComposerMenuProps {
  composerMenu: NonNullable<ComposerMenuState>;
  currentItems: Array<SlashCommandItem | MentionItem>;
  slashIncludesWorkspaceCatalog: boolean;
  composerListRef: RefObject<HTMLDivElement | null>;
  composerItemRefs: RefObject<Array<HTMLButtonElement | null>>;
  onComposerHover: (index: number) => void;
  onApplyComposerSelection: (item: SlashCommandItem | MentionItem) => void | Promise<void>;
  /** 工作区是否已索引出文件；用于区分「无文件」与「无匹配」两种空状态。 */
  hasWorkspaceFiles: boolean;
  /** @ 菜单检索是否进行中；空列表时优先展示检索提示。 */
  mentionLoading?: boolean;
  /** @ 菜单检索失败文案；非空时优先于 loading / 空状态展示。 */
  mentionError?: string | null;
  /** @ 菜单手动刷新工作区文件索引（跳过缓存重建并重新检索）。 */
  onRefreshMention?: () => void;
}

export function ChatComposerMenu({
  composerMenu,
  currentItems,
  slashIncludesWorkspaceCatalog,
  composerListRef,
  composerItemRefs,
  onComposerHover,
  onApplyComposerSelection,
  hasWorkspaceFiles,
  mentionLoading = false,
  mentionError = null,
  onRefreshMention,
}: ChatComposerMenuProps) {
  const slashGroups =
    composerMenu.type === 'slash'
      ? groupSlashCommandItems(
          currentItems.filter((item): item is SlashCommandItem => item.kind === 'slash'),
        )
      : [];
  const mentionGroups =
    composerMenu.type === 'mention'
      ? groupMentionItems(
          currentItems.filter((item): item is MentionItem => item.kind === 'mention'),
        )
      : [];
  const menuGroups =
    composerMenu.type === 'slash'
      ? slashGroups.map((group) => ({
          key: group.key,
          label: group.label,
          dotColor: getSlashBadgeStyle(group.key).color ?? 'var(--fg-muted)',
          entries: group.entries,
        }))
      : mentionGroups.map((group) => ({
          key: group.key,
          label: group.label,
          dotColor: getMentionGroupDotColor(group.key),
          entries: group.entries,
        }));
  // `@ssh` / `@ssh:` 查询且没有任何候选时给出明确的配置引导，而不是落到
  // 「未找到匹配的文件」——SSH 配置来源是设置里的连接表，不是工作区文件索引。
  const isSshQuery =
    composerMenu.type === 'mention' && /^ssh(?::|$)/i.test(composerMenu.query.trim());

  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 'calc(100% + 14px)',
        zIndex: 12,
        display: 'flex',
        justifyContent: 'center',
      }}
    >
      <div
        style={{
          width: 'min(100%, 600px)',
          border: '1px solid var(--border-default)',
          background: 'var(--bg-overlay)',
          borderRadius: 14,
          boxShadow: 'var(--shadow-lg)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '8px 10px 7px',
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-overlay)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span
              style={{
                width: 20,
                height: 20,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: 999,
                background: 'var(--accent-muted)',
                color: 'var(--accent)',
                flexShrink: 0,
              }}
            >
              {composerMenu.type === 'slash' ? '/' : '@'}
            </span>
            <div style={{ minWidth: 0 }}>
              <div style={composerHeaderTitleStyle}>
                {composerMenu.type === 'slash'
                  ? slashIncludesWorkspaceCatalog
                    ? '快捷命令与工作区能力'
                    : '快捷命令'
                  : '可引用内容'}
              </div>
              <div
                style={{
                  fontSize: 10,
                  color: 'var(--fg-muted)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {composerMenu.type === 'slash'
                  ? slashIncludesWorkspaceCatalog
                    ? '按 Enter 或 Tab 插入；仅 / 命令会在发送时直接执行'
                    : '按 Enter 或 Tab 插入 / 执行'
                  : '按 Enter 或 Tab 插入文件 / Bot / SSH 引用'}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <ComposerHintChip
              label={`${composerMenu.type === 'slash' ? '/' : '@'}${composerMenu.query}`}
              tone="accent"
            />
            {composerMenu.type === 'mention' && onRefreshMention && (
              <button
                type="button"
                className="composer-menu-refresh-btn"
                title={mentionLoading ? '正在刷新索引…' : '刷新工作区索引'}
                aria-label="刷新工作区索引"
                aria-busy={mentionLoading}
                disabled={mentionLoading}
                onMouseDown={(event) => {
                  // 鼠标点击不抢输入框焦点：刷新后用户可继续输入或按 Enter 选文件。
                  event.preventDefault();
                }}
                onClick={() => {
                  onRefreshMention();
                }}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  data-refreshing={mentionLoading ? 'true' : undefined}
                >
                  <polyline points="23 4 23 10 17 10" />
                  <polyline points="1 20 1 14 7 14" />
                  <path d="M3.51 9a9 9 0 0 1 14.13-3.36L23 10" />
                  <path d="M20.49 15a9 9 0 0 1-14.13 3.36L1 14" />
                </svg>
              </button>
            )}
          </div>
        </div>
        <div
          ref={composerListRef}
          style={{
            display: 'flex',
            flexDirection: 'column',
            padding: '6px 5px',
            gap: 2,
            maxHeight: 'min(320px, 45vh)',
            overflowY: 'auto',
          }}
        >
          {currentItems.length === 0 && composerMenu.type === 'mention' && (
            <div
              style={{
                padding: '14px 12px',
                color: 'var(--fg-muted)',
                fontSize: 12,
                lineHeight: 1.55,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              {mentionError ? (
                <span
                  style={{
                    color: 'var(--danger)',
                    fontWeight: 600,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={mentionError}
                >
                  {mentionError}
                </span>
              ) : mentionLoading ? (
                <span>正在检索工作区文件…</span>
              ) : isSshQuery ? (
                <>
                  <span style={{ color: 'var(--fg-default)', fontWeight: 600 }}>
                    暂无可引用的 SSH 配置
                  </span>
                  <span>请先在「设置 → 工作区 → SSH 连接」中添加连接，再输入 @ssh 引用。</span>
                </>
              ) : hasWorkspaceFiles ? (
                <>
                  <span style={{ color: 'var(--fg-default)', fontWeight: 600 }}>
                    未找到匹配「{composerMenu.query}」的文件
                  </span>
                  <span>试试更短的关键词，或用更靠前的目录名。</span>
                </>
              ) : (
                <>
                  <span style={{ color: 'var(--fg-default)', fontWeight: 600 }}>
                    暂无可引用的文件
                  </span>
                  <span>先打开工作区，索引完成后文件会出现在这里。</span>
                </>
              )}
            </div>
          )}
          {menuGroups.map((group, groupIndex) => (
            <div
              key={group.key}
              role="group"
              aria-label={group.label}
              {...(composerMenu.type === 'slash'
                ? { 'data-slash-group': group.key }
                : { 'data-mention-group': group.key })}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                marginTop: groupIndex === 0 ? 0 : 4,
                paddingTop: groupIndex === 0 ? 0 : 6,
                borderTop: groupIndex === 0 ? 'none' : '1px solid var(--border-subtle)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '2px 8px',
                  userSelect: 'none',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 999,
                    flexShrink: 0,
                    background: group.dotColor,
                  }}
                />
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: '0.02em',
                    color: 'var(--fg-muted)',
                  }}
                >
                  {group.label}
                </span>
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    color: 'var(--fg-subtle)',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {group.entries.length}
                </span>
                <span
                  aria-hidden="true"
                  style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }}
                />
              </div>
              {group.entries.map(({ item, index }) => (
                <ComposerMenuItemRow
                  key={item.id}
                  item={item}
                  index={index}
                  selected={index === composerMenu.selectedIndex}
                  composerItemRefs={composerItemRefs}
                  onComposerHover={onComposerHover}
                  onApplyComposerSelection={onApplyComposerSelection}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

interface ComposerMenuItemRowProps {
  item: SlashCommandItem | MentionItem;
  index: number;
  selected: boolean;
  composerItemRefs: RefObject<Array<HTMLButtonElement | null>>;
  onComposerHover: (index: number) => void;
  onApplyComposerSelection: (item: SlashCommandItem | MentionItem) => void | Promise<void>;
}

function ComposerMenuItemRow({
  item,
  index,
  selected,
  composerItemRefs,
  onComposerHover,
  onApplyComposerSelection,
}: ComposerMenuItemRowProps) {
  const slashItem = item.kind === 'slash' ? item : null;
  const mentionItem = item.kind === 'mention' ? item : null;
  return (
    <button
      ref={(node) => {
        // 元素表归父组件所有（键盘导航要按 index 聚焦），写它的 current 属
        // 「修改 props」，按 React Compiler 要求收进模块函数。
        writeRefItem(composerItemRefs, index, node);
      }}
      type="button"
      onMouseEnter={() => {
        onComposerHover(index);
      }}
      onClick={() => {
        void onApplyComposerSelection(item);
      }}
      style={{
        width: '100%',
        textAlign: 'left',
        border: 'none',
        borderRadius: 10,
        background: selected ? 'var(--accent-muted)' : 'transparent',
        color: 'var(--fg-strong)',
        padding: '5px 8px',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
      }}
    >
      <span
        style={{
          minWidth: 0,
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          gap: 5,
        }}
      >
        {mentionItem &&
          (mentionItem.source === 'ssh-category' ? (
            <SshIcon size={14} />
          ) : mentionItem.isDirectory ? (
            <FolderIcon name={getLastPathSegment(mentionItem.label)} size={14} />
          ) : (
            <FileIcon path={mentionItem.id} size={14} />
          ))}
        <span
          style={{
            ...composerListPrimaryTextStyle,
            flexShrink: 0,
            maxWidth: item.description ? '45%' : '100%',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={item.label}
        >
          {item.label}
        </span>
        {item.description && (
          <>
            <span
              aria-hidden="true"
              style={{
                color: 'var(--fg-subtle)',
                fontSize: 10,
                flexShrink: 0,
              }}
            >
              ·
            </span>
            <span
              style={{
                minWidth: 0,
                flex: 1,
                fontSize: 10,
                lineHeight: 1.45,
                color: 'var(--fg-muted)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                overflow: 'hidden',
              }}
              title={item.description}
            >
              {!mentionItem?.source && (
                <FolderIcon name={getLastPathSegment(item.description)} size={12} />
              )}
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {item.description}
              </span>
            </span>
          </>
        )}
      </span>
      <span
        style={{
          fontSize: 10,
          color: 'var(--fg-muted)',
          flexShrink: 0,
          marginLeft: 8,
          alignSelf: 'center',
        }}
      >
        {slashItem ? (
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              height: 18,
              padding: '0 6px',
              borderRadius: 999,
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: '0.01em',
              ...getSlashBadgeStyle(slashItem.source),
            }}
          >
            {slashItem.badgeLabel ?? '命令'}
          </span>
        ) : mentionItem?.source === 'ssh-category' ? (
          '›'
        ) : mentionItem?.source === 'ssh' ? (
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              height: 18,
              padding: '0 6px',
              borderRadius: 999,
              border: '1px solid color-mix(in oklch, var(--aux) 30%, transparent)',
              background: 'color-mix(in oklch, var(--aux) 12%, transparent)',
              color: 'var(--aux)',
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: '0.02em',
            }}
          >
            SSH
          </span>
        ) : mentionItem?.source === 'bot' ? (
          'Bot'
        ) : mentionItem?.isDirectory ? (
          '›'
        ) : (
          '@'
        )}
      </span>
    </button>
  );
}

/** 分组圆点颜色与 `/` 菜单保持同一套语义色（info / warning / accent / success）。 */
function getMentionGroupDotColor(key: MentionGroupKey): string {
  switch (key) {
    case 'ssh':
      return getSlashBadgeStyle('mcp').color ?? 'var(--info)';
    case 'bot':
      return getSlashBadgeStyle('agent').color ?? 'var(--warning)';
    case 'directory':
      return getSlashBadgeStyle('skill').color ?? 'var(--accent)';
    case 'file':
      return getSlashBadgeStyle('tool').color ?? 'var(--success)';
  }
}

function getLastPathSegment(path: string): string {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? '';
}

/** SSH 分类入口图标：双层机箱轮廓，与文件 / 文件夹图标区分开。 */
function SshIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect x="3" y="4" width="18" height="6" rx="2" />
      <rect x="3" y="14" width="18" height="6" rx="2" />
      <path d="M7 7h.01M7 17h.01" />
    </svg>
  );
}
