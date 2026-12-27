import type { AlwaysScopeLevel } from '@openAwork/shared-ui';
import { formatAlwaysScopePattern } from '@openAwork/shared-ui';

import { toolDisplayName } from '../tool-call/shared/tool-call-presentation.js';

import type { ResolveInlinePermissionActionsFn } from './ChatPageSections.js';

export function isScopeLevelSelected(
  level: AlwaysScopeLevel,
  actions: NonNullable<ReturnType<ResolveInlinePermissionActionsFn>>,
): boolean {
  return (
    actions.selectedScopeCategory === level.category ||
    actions.selectedScopePattern === level.pattern
  );
}

export function renderCompactScopeSelector(
  actions: NonNullable<ReturnType<ResolveInlinePermissionActionsFn>>,
  buttonStyle: React.CSSProperties,
  /** 工具显示名：仅用于把 `*` 摊成「所有 X 调用」（缺省时退化为「所有调用」）。 */
  toolName?: string,
): React.ReactNode {
  // 只有 **1 个可用档**时不渲染选择器：那一档就是「仅本次指令」，点它等于没有
  // 选择，只会让用户以为批量授权可用（命令含 `$()` / 换行时正是这种情况）。
  //
  // 阈值判的是可用档数量，不是 `categorizeAlwaysPatterns` 的返回长度——后者
  // **恒为三档**（缺档带 `unavailable: true`），拿它判会让两个不可用档渲染成
  // 可点按钮。传进来的 `scopeLevels` 已由调用方用 `availableLevels` 过滤过。
  if (!actions.scopeLevels || actions.scopeLevels.length <= 1 || !actions.onSelectScopeLevel) {
    return null;
  }

  return actions.scopeLevels.map((level) => {
    const isSelected = isScopeLevelSelected(level, actions);
    return (
      <button
        key={level.category}
        type="button"
        onClick={() => actions.onSelectScopeLevel?.(level)}
        title={`${level.description} ${formatAlwaysScopePattern(level.pattern, { toolName })}`}
        aria-pressed={isSelected}
        style={{
          ...buttonStyle,
          border: isSelected
            ? '1px solid var(--accent)'
            : '1px solid color-mix(in srgb, var(--accent) 24%, var(--border-default))',
          background: isSelected
            ? 'color-mix(in srgb, var(--accent) 18%, transparent)'
            : 'var(--bg-overlay)',
          color: isSelected ? 'var(--accent)' : 'var(--fg-muted)',
        }}
      >
        {level.label}
      </button>
    );
  });
}

export interface InlinePermissionQuickBarProps {
  permissions: Array<{
    requestId: string;
    toolName: string;
    reason: string;
    scope: string;
    riskLevel: string;
    previewAction?: string;
  }>;
  resolveActions: ResolveInlinePermissionActionsFn;
  /**
   * 紧凑模式：去掉为「对话气泡左侧头像列」预留的列骨架。
   * 卡片墙等窄容器（<280px）里必须开 —— 否则可用宽度被白白吃掉六分之一。
   */
  dense?: boolean;
}

export function InlinePermissionQuickBar({
  permissions,
  resolveActions,
  dense = false,
}: InlinePermissionQuickBarProps) {
  if (permissions.length === 0) return null;

  const list = (
    <div
      data-testid="inline-permission-quick-bar"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
      }}
    >
      {permissions.map((permission) => {
        const actions = resolveActions(permission.requestId);
        return (
          <div
            key={permission.requestId}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
              fontSize: 10,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                flexWrap: 'wrap',
              }}
            >
              <span
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: '50%',
                  background: 'var(--warning)',
                  flexShrink: 0,
                }}
              />
              <span style={{ fontWeight: 700, color: 'var(--accent)' }}>
                {toolDisplayName(permission.toolName)}
              </span>
              <span
                style={{
                  color: 'var(--fg-default)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  minWidth: 0,
                }}
              >
                {permission.reason}
              </span>
              {actions &&
                renderCompactScopeSelector(
                  actions,
                  {
                    appearance: 'none',
                    height: 20,
                    padding: '0 7px',
                    borderRadius: 999,
                    fontSize: 10,
                    fontWeight: 700,
                    lineHeight: 1,
                    cursor: 'pointer',
                    flexShrink: 0,
                  },
                  toolDisplayName(permission.toolName),
                )}
              {actions &&
                actions.items.length > 0 &&
                actions.items.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    disabled={action.disabled}
                    onClick={action.onClick}
                    title={action.hint}
                    style={{
                      appearance: 'none',
                      height: 20,
                      padding: '0 7px',
                      borderRadius: 999,
                      border: 'none',
                      background: action.primary
                        ? 'color-mix(in srgb, var(--accent) 18%, transparent)'
                        : action.danger
                          ? 'color-mix(in srgb, var(--danger) 14%, transparent)'
                          : 'color-mix(in srgb, var(--accent) 10%, transparent)',
                      color: action.danger ? 'var(--danger)' : 'var(--accent)',
                      fontSize: 10,
                      fontWeight: 700,
                      lineHeight: 1,
                      cursor: action.disabled ? 'not-allowed' : 'pointer',
                      opacity: action.disabled ? 0.55 : 1,
                      flexShrink: 0,
                    }}
                  >
                    {action.label}
                  </button>
                ))}
              {actions?.errorMessage && (
                <span style={{ color: 'var(--danger)' }}>{actions.errorMessage}</span>
              )}
            </div>
            {permission.previewAction && (
              <div
                style={{
                  marginLeft: 11,
                  maxWidth: '100%',
                  color: 'var(--fg-muted)',
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: 10,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
                title={permission.previewAction}
              >
                {permission.previewAction}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  if (dense) {
    return list;
  }

  // 复用消息行的列骨架（占位头像 + 同一条 flex gap），保证权限条与相邻消息的
  // **内容列**左对齐；窄屏下 gap 收窄也自动跟随。写死 40px 缩进会在 ≤640px 或
  // compact 布局下与消息正文错位。
  return (
    <div className="chat-message-row chat-message-row--notice" data-role="synthetic">
      <div className="chat-message-avatar-frame" aria-hidden="true">
        <div className="chat-message-avatar-spacer" />
      </div>
      <div className="chat-message-main">{list}</div>
    </div>
  );
}
