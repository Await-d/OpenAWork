import type { ReactElement } from 'react';
import { McpServerManager } from '@openAwork/shared-ui';
import type { MCPServerEntry, MCPServerStatus } from '@openAwork/shared-ui';

interface McpPluginPanelProps {
  servers: MCPServerEntry[];
  statuses: MCPServerStatus[];
  workspaceRoots?: readonly string[];
  workspaceScopes?: Readonly<Record<string, readonly string[]>>;
  onUpdateWorkspaceScope?: (
    serverId: string,
    workspaceRoots: string[] | null,
  ) => void | Promise<void>;
  onAdd: (entry: MCPServerEntry) => void;
  onRemove: (id: string) => void;
  onUpdate: (id: string, entry: MCPServerEntry) => void;
  onRetry: (serverId: string) => void;
  loadError?: string | null;
}

/**
 * 设置 → 插件 → MCP 服务器。
 *
 * 配置与运行状态合并进 `McpServerManager` 的单列表：每行同时给出
 * 名称/来源/状态/工具数与全部操作，编辑与新增按需展开，取代旧的
 * 「配置卡片 + 状态卡片」上下堆叠布局。
 *
 * 每个 MCP 的「可用范围」（全局可用 / 仅指定工作区）也挂在行内，避免旧版
 * 依赖「当前选中工作区」的底部区块在设置页里长期显示「未选中工作区」。
 */
export function McpPluginPanel({
  servers,
  statuses,
  workspaceRoots,
  workspaceScopes,
  onUpdateWorkspaceScope,
  onAdd,
  onRemove,
  onUpdate,
  onRetry,
  loadError,
}: McpPluginPanelProps): ReactElement {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
      {loadError ? (
        <div role="alert" style={{ color: 'var(--danger)', fontSize: 11, lineHeight: 1.5 }}>
          {loadError}
        </div>
      ) : null}

      <McpServerManager
        servers={servers}
        statuses={statuses}
        onAdd={onAdd}
        onRemove={onRemove}
        onUpdate={onUpdate}
        onRetry={onRetry}
        workspaceRoots={workspaceRoots}
        workspaceScopes={workspaceScopes}
        onUpdateWorkspaceScope={onUpdateWorkspaceScope}
      />
    </div>
  );
}
