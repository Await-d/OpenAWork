/**
 * 设置 → 插件 → MCP 服务器 →「本工作区默认启用」。
 *
 * 配置的是**白名单**：本工作区下、会话未显式声明绑定 MCP 时，默认能看到哪些
 * server。它不改变服务器本身的启用状态、凭据与连接池键——关掉的 server 即使在
 * 这里被勾选也依然不可见（`enabled: false` 的短路在过滤链更前面）。
 *
 * 三个交互取舍：
 *   - 只列**已启用**的 server：把已关闭的列出来并允许勾选，等于给用户一个
 *     「我明明选了却看不到」的陷阱。
 *   - 保存按钮在无改动时禁用（`dirty` 判定），避免「点了一次不知道有没有生效」。
 *   - 保存失败**保留草稿**：用户改过的勾选不能因为一次网络抖动被重置。
 */

import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import type { MCPServerEntry } from '@openAwork/shared-ui';
import { useMcpWorkspaceDefaults } from './use-mcp-workspace-defaults.js';
import './mcp-workspace-defaults.css';

interface McpWorkspaceDefaultsSectionProps {
  active: boolean;
  gatewayUrl: string;
  servers: MCPServerEntry[];
  token: string | null;
  workspaceRoot: string | null;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((id) => setB.has(id));
}

export function McpWorkspaceDefaultsSection({
  active,
  gatewayUrl,
  servers,
  token,
  workspaceRoot,
}: McpWorkspaceDefaultsSectionProps): ReactElement {
  const { error, loading, save, saving, serverIds, workspaceRootFallback } =
    useMcpWorkspaceDefaults({
      active,
      gatewayUrl,
      token,
      workspaceRoot,
    });
  const [draft, setDraft] = useState<string[]>(serverIds);

  // 服务端值变化（保存成功 / 切换工作区）时同步草稿。保存失败不会走到这里，
  // 因此用户改过的勾选会被保留。
  useEffect(() => {
    setDraft(serverIds);
  }, [serverIds]);

  const enabledServers = servers.filter((server) => server.enabled !== false);
  const dirty = !sameIds(draft, serverIds);

  const toggle = (id: string): void => {
    setDraft((prev) => (prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id]));
  };

  return (
    <section className="mcp-workspace-defaults" aria-label="本工作区默认启用">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <h3 className="mcp-workspace-defaults__title">本工作区默认启用</h3>
        <p className="mcp-workspace-defaults__hint">
          只影响本工作区下<strong>新建且未显式绑定 MCP</strong>
          的会话；不改变服务器本身的启用状态与凭据。已关闭的服务器不会出现在这里。
        </p>
      </div>

      {!workspaceRoot ? (
        <p className="mcp-workspace-defaults__hint">
          当前没有选中工作区。选中一个工作区后，可为它配置默认 MCP 白名单。
        </p>
      ) : (
        <>
          {workspaceRootFallback ? (
            <p className="mcp-workspace-defaults__hint">
              当前工作区不在网关允许列表内，显示的是默认工作区的配置。
            </p>
          ) : null}

          {loading ? <p className="mcp-workspace-defaults__hint">加载中…</p> : null}

          {error ? (
            <p className="mcp-workspace-defaults__error" role="alert">
              {error}
            </p>
          ) : null}

          {!loading && enabledServers.length === 0 ? (
            <p className="mcp-workspace-defaults__hint">
              还没有已启用的 MCP 服务器。先在上方添加或启用一个。
            </p>
          ) : null}

          {enabledServers.length > 0 ? (
            <ul className="mcp-workspace-defaults__list">
              {enabledServers.map((server) => (
                <li key={server.id}>
                  <label className="mcp-workspace-defaults__row">
                    <input
                      type="checkbox"
                      checked={draft.includes(server.id)}
                      onChange={() => toggle(server.id)}
                    />
                    <span>{server.name}</span>
                    <code className="mcp-workspace-defaults__id">{server.id}</code>
                  </label>
                </li>
              ))}
            </ul>
          ) : null}

          <div className="mcp-workspace-defaults__footer">
            <button
              type="button"
              className="mcp-workspace-defaults__button"
              disabled={!dirty || saving}
              onClick={() => {
                void save(draft).catch(() => {
                  // 失败已由 Hook 记日志并展示在 error 里；这里只需阻止
                  // unhandled rejection，草稿保持原样供重试。
                });
              }}
            >
              {saving ? '保存中…' : '保存本工作区默认'}
            </button>
            {dirty && !saving ? (
              <span className="mcp-workspace-defaults__hint">有未保存的修改</span>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
