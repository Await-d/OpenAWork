/**
 * hooks 工作区信任的数据面。
 *
 * 数据来源两处：
 *   - `GET /hooks/trust`（已信任列表 + 逃生门状态）
 *   - `GET /workspace/root`（可作为「待信任」候选的工作区）
 *
 * ## 为什么候选列表要来自 `/workspace/root`
 *
 * 让用户手输绝对路径是最差的形态：打错一个字就信任了一个不存在的目录（服务端会 400，
 * 但用户仍不知道自己错在哪），而且他大概率根本不知道工作区根的真实绝对路径。候选来自
 * 网关自己认的工作区根，用户只需要点一下。
 *
 * ## React Compiler 约束
 *
 * 与 `useThirdPartyPlugins` 同口径：`try/catch/finally` 与 try 内的值块会让编译器整体脱靶，
 * 因此动作包装留在模块级函数里，hook 内只做状态赋值。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createHooksClient, createWorkspaceClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';

export interface UseHooksTrustResult {
  /** 可作为待信任候选的工作区根。 */
  roots: string[];
  /** 已信任的工作区根。 */
  trusted: string[];
  /** 逃生门 `OPENAWORK_TRUST_PROJECT_HOOKS` 是否打开。为真时 `trusted` 不参与判定。 */
  bypassed: boolean;
  /** 信任文件位置（排障用）。 */
  trustFilePath: string;
  loading: boolean;
  /** 加载失败信息（与动作失败共用同一条错误条）。 */
  error: string | null;
  /** 正在信任 / 撤销的那个路径（用于行级禁用，避免整块禁用）。 */
  busyRoot: string | null;
  statusMessage: string | null;
  refresh: () => Promise<void>;
  trustWorkspace: (root: string) => Promise<void>;
  untrustWorkspace: (root: string) => Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 统一动作包装：置 busy → 执行 → 收集错误 → 复位。
 *
 * `busyRoot` 按**具体路径**记而不是布尔值：撤销 A 时 B 那一行不应该跟着变灰，
 * 否则用户会以为整个面板在忙。
 */
async function runAction(input: {
  root: string;
  action: () => Promise<void>;
  setBusyRoot: (value: string | null) => void;
  setError: (value: string | null) => void;
  setStatusMessage: (value: string | null) => void;
  successMessage: string;
}): Promise<void> {
  input.setBusyRoot(input.root);
  input.setError(null);
  input.setStatusMessage(null);
  try {
    await input.action();
    input.setStatusMessage(input.successMessage);
  } catch (error) {
    input.setError(errorMessage(error));
  } finally {
    input.setBusyRoot(null);
  }
}

export function useHooksTrust(): UseHooksTrustResult {
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const token = useAuthStore((state) => state.accessToken);

  const [roots, setRoots] = useState<string[]>([]);
  const [trusted, setTrusted] = useState<string[]>([]);
  const [bypassed, setBypassed] = useState(false);
  const [trustFilePath, setTrustFilePath] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyRoot, setBusyRoot] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  /**
   * 卸载后不再写 state。
   *
   * 信任动作是一次 HTTP 往返，用户完全可能点完立刻切走；不加这道闸会在控制台留下
   * 「state update on unmounted component」的告警，而它没有任何可操作性。
   */
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (token === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [snapshot, workspaceRoots] = await Promise.all([
        createHooksClient(gatewayUrl).getTrust(token),
        // 候选根加载失败不该让整块面板报错——已信任列表仍然可用（撤销是本面板的主要动作）。
        createWorkspaceClient(gatewayUrl)
          .listRoots(token)
          .catch(() => [] as string[]),
      ]);
      if (!mountedRef.current) return;
      setTrusted(snapshot.trustedWorkspaces);
      setBypassed(snapshot.bypassed);
      setTrustFilePath(snapshot.trustFilePath);
      setRoots(workspaceRoots);
    } catch (loadError) {
      if (!mountedRef.current) return;
      setError(errorMessage(loadError));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [gatewayUrl, token]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const trustWorkspace = useCallback(
    async (root: string) => {
      if (token === null) return;
      await runAction({
        root,
        setBusyRoot,
        setError,
        setStatusMessage,
        successMessage: '已信任该工作区，其中的 hooks 会立即生效',
        action: async () => {
          const snapshot = await createHooksClient(gatewayUrl).trust(root, token);
          if (!mountedRef.current) return;
          setTrusted(snapshot.trustedWorkspaces);
          setBypassed(snapshot.bypassed);
          setTrustFilePath(snapshot.trustFilePath);
        },
      });
    },
    [gatewayUrl, token],
  );

  const untrustWorkspace = useCallback(
    async (root: string) => {
      if (token === null) return;
      await runAction({
        root,
        setBusyRoot,
        setError,
        setStatusMessage,
        successMessage: '已撤销信任，该工作区的项目级 hooks 不再加载',
        action: async () => {
          const snapshot = await createHooksClient(gatewayUrl).untrust(root, token);
          if (!mountedRef.current) return;
          setTrusted(snapshot.trustedWorkspaces);
          setBypassed(snapshot.bypassed);
          setTrustFilePath(snapshot.trustFilePath);
        },
      });
    },
    [gatewayUrl, token],
  );

  return {
    roots,
    trusted,
    bypassed,
    trustFilePath,
    loading,
    error,
    busyRoot,
    statusMessage,
    refresh,
    trustWorkspace,
    untrustWorkspace,
  };
}
