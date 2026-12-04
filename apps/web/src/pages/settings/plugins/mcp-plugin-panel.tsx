import type { ReactElement } from 'react';
import { McpServerManager } from '@openAwork/shared-ui';
import type { MCPServerEntry, MCPServerStatus } from '@openAwork/shared-ui';
import { McpWorkspaceDefaultsSection } from './mcp-workspace-defaults-section.js';

interface McpPluginPanelProps {
  active: boolean;
  gatewayUrl: string;
  servers: MCPServerEntry[];
  statuses: MCPServerStatus[];
  token: string | null;
  workspaceRoot: string | null;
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
 */
export function McpPluginPanel({
  active,
  gatewayUrl,
  servers,
  statuses,
  token,
  workspaceRoot,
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
      />

      {/* 工作区级默认白名单：语义是「本工作区下的会话默认能看到哪些 server」，
          与上方的服务器配置（用户级）是两个不同作用域。放列表之后是因为
          「默认启用哪些」依赖「有哪些服务器」，先看列表再配更自然。 */}
      <McpWorkspaceDefaultsSection
        active={active}
        gatewayUrl={gatewayUrl}
        servers={servers}
        token={token}
        workspaceRoot={workspaceRoot}
      />
    </div>
  );
}
