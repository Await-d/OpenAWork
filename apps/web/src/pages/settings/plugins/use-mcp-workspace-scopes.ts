/**
 * 每个 MCP server 的工作区可用范围 Hook。
 *
 * 读写 `/settings/mcp-workspace-scopes`：`scopes` 只包含被限定到具体工作区的
 * server（缺省 = 全局可用），接口同时返回网关允许的工作区根列表供设置页勾选。
 *
 * 与旧「工作区默认白名单」不同，这里不需要当前选中工作区：范围是挂在每个
 * MCP server 上的限制层，在设置页即可一次性调整全局 / 指定工作区。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createSettingsClient } from '@openAwork/web-client';
import { logger } from '../../../utils/log/logger.js';

interface UseMcpWorkspaceScopesArgs {
  active: boolean;
  gatewayUrl: string;
  token: string | null;
}

interface UseMcpWorkspaceScopesResult {
  roots: string[];
  scopes: Record<string, string[]>;
  loading: boolean;
  /** 首次加载是否已结束（成功或失败）；未结束前不允许编辑，避免用空 map 覆盖服务端。 */
  loaded: boolean;
  error: string | null;
  saveScope: (serverId: string, workspaceRoots: string[] | null) => Promise<void>;
}

interface Payload {
  scopes?: unknown;
  workspaceRoots?: unknown;
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function readPayload(data: unknown): { scopes: Record<string, string[]>; roots: string[] } {
  const payload = (data ?? {}) as Payload;
  const scopes: Record<string, string[]> = {};
  if (payload.scopes && typeof payload.scopes === 'object' && !Array.isArray(payload.scopes)) {
    for (const [serverId, value] of Object.entries(payload.scopes as Record<string, unknown>)) {
      const roots = normalizeStringList(value);
      if (roots.length > 0) scopes[serverId] = roots;
    }
  }
  return { scopes, roots: normalizeStringList(payload.workspaceRoots) };
}

export function useMcpWorkspaceScopes({
  active,
  gatewayUrl,
  token,
}: UseMcpWorkspaceScopesArgs): UseMcpWorkspaceScopesResult {
  const [scopes, setScopes] = useState<Record<string, string[]>>({});
  const [roots, setRoots] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 保存是「读当前全量 map → 改一项 → 整体 PUT」，用 ref 拿最新值，
  // 避免连续保存不同 server 时闭包里的旧 scopes 把前一次结果覆盖掉。
  const scopesRef = useRef(scopes);

  useEffect(() => {
    scopesRef.current = scopes;
  }, [scopes]);

  useEffect(() => {
    if (!active || !token) {
      setLoading(false);
      setLoaded(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoaded(false);
    setError(null);
    createSettingsClient(gatewayUrl)
      .getMcpWorkspaceScopes(token)
      .then((data) => {
        if (cancelled) return;
        const parsed = readPayload(data);
        scopesRef.current = parsed.scopes;
        setScopes(parsed.scopes);
        setRoots(parsed.roots);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        logger.warn('[mcp-workspace-scopes] 加载失败', err);
        setError(err instanceof Error ? err.message : '加载 MCP 工作区可用范围失败');
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [active, gatewayUrl, token]);

  const saveScope = useCallback(
    async (serverId: string, workspaceRoots: string[] | null) => {
      if (!token) return;
      setError(null);
      const next: Record<string, string[]> = { ...scopesRef.current };
      const normalized = normalizeStringList(workspaceRoots ?? []);
      if (normalized.length > 0) {
        next[serverId] = normalized;
      } else {
        delete next[serverId];
      }
      try {
        const data = await createSettingsClient(gatewayUrl).putMcpWorkspaceScopes(token, {
          scopes: next,
        });
        const parsed = readPayload(data);
        scopesRef.current = parsed.scopes;
        setScopes(parsed.scopes);
        setRoots(parsed.roots);
      } catch (err) {
        // 保存失败由调用方（行内编辑器）展示错误并保留草稿；这里只记日志，
        // 不把顶层 loadError 也点亮成双份报错。
        logger.warn('[mcp-workspace-scopes] 保存失败', err);
        throw err;
      }
    },
    [gatewayUrl, token],
  );

  return { error, loaded, loading, roots, saveScope, scopes };
}
