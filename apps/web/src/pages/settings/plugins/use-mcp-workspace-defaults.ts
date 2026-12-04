/**
 * 工作区级 MCP 默认白名单 Hook。
 *
 * 读写 `/settings/mcp-workspace-defaults`：语义是**白名单**而不是**配置层**——
 * 只决定本工作区下、会话未显式声明绑定时默认能看到哪些 server，不改变服务器
 * 本身的启用状态、凭据与连接池键（见 `mcp/workspace-mcp-defaults.ts`）。
 *
 * 两个刻意的行为：
 *   - `workspaceRoot` 为空时**不发请求**：没有选中工作区就没有可配置的对象，
 *     发一次不带根的请求只会拿到默认根的配置，展示出来反而误导。
 *   - `save` 失败时**重新抛错**：调用方（组件）需要据此保留草稿，让用户能重试；
 *     吞掉异常会让「保存失败」看起来像「保存成功但没生效」。
 */

import { useCallback, useEffect, useState } from 'react';
import { createSettingsClient } from '@openAwork/web-client';
import { logger } from '../../../utils/log/logger.js';

interface UseMcpWorkspaceDefaultsArgs {
  active: boolean;
  gatewayUrl: string;
  token: string | null;
  workspaceRoot: string | null;
}

interface UseMcpWorkspaceDefaultsResult {
  error: string | null;
  loading: boolean;
  save: (serverIds: string[]) => Promise<void>;
  saving: boolean;
  serverIds: string[];
  /** 请求的根不在网关允许列表内，服务端回退到了默认根。 */
  workspaceRootFallback: boolean;
}

interface McpWorkspaceDefaultsPayload {
  serverIds?: unknown;
  workspaceRootFallback?: unknown;
}

function readPayload(data: unknown): { serverIds: string[]; fallback: boolean } {
  const payload = (data ?? {}) as McpWorkspaceDefaultsPayload;
  return {
    serverIds: Array.isArray(payload.serverIds)
      ? payload.serverIds.filter((entry): entry is string => typeof entry === 'string')
      : [],
    fallback: payload.workspaceRootFallback === true,
  };
}

export function useMcpWorkspaceDefaults({
  active,
  gatewayUrl,
  token,
  workspaceRoot,
}: UseMcpWorkspaceDefaultsArgs): UseMcpWorkspaceDefaultsResult {
  const [serverIds, setServerIds] = useState<string[]>([]);
  const [workspaceRootFallback, setWorkspaceRootFallback] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!active || !token || !workspaceRoot) {
      setServerIds([]);
      setWorkspaceRootFallback(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    createSettingsClient(gatewayUrl)
      .getMcpWorkspaceDefaults(token, { workspaceRoot })
      .then((data) => {
        if (cancelled) return;
        const parsed = readPayload(data);
        setServerIds(parsed.serverIds);
        setWorkspaceRootFallback(parsed.fallback);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        logger.warn('[mcp-workspace-defaults] 加载失败', err);
        setError(err instanceof Error ? err.message : '加载工作区 MCP 默认配置失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, gatewayUrl, token, workspaceRoot]);

  const save = useCallback(
    async (next: string[]) => {
      if (!token || !workspaceRoot) return;
      setSaving(true);
      setError(null);
      try {
        const data = await createSettingsClient(gatewayUrl).putMcpWorkspaceDefaults(token, {
          serverIds: next,
          workspaceRoot,
        });
        const parsed = readPayload(data);
        setServerIds(parsed.serverIds);
      } catch (err) {
        logger.warn('[mcp-workspace-defaults] 保存失败', err);
        setError(err instanceof Error ? err.message : '保存工作区 MCP 默认配置失败');
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [gatewayUrl, token, workspaceRoot],
  );

  return { error, loading, save, saving, serverIds, workspaceRootFallback };
}
