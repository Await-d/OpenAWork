import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createGatewayStorageClient,
  type GatewayRuntimeConfig,
  type GatewayStorageInfo,
  type GatewayStoragePathSource,
  type StorageMigrationResult,
  type StorageRollbackResult,
} from '@openAwork/web-client';

/**
 * 网关存储与运行配置的读取 / 修改入口。
 *
 * ## 两个环境各取所需
 *
 * 桌面端有「客户端数据根目录」（Tauri 的 `desktop-settings.json`）与「网关进程实际
 * 使用的目录」两份值，前者是迁移动作的输入、后者才是进程真相；浏览器 / 容器部署下
 * 只存在后者——那一份客户端根本不存在。
 *
 * ## 「已保存」不等于「已生效」
 *
 * 数据目录与端口都是**进程启动期**读的值。这里所有写操作只落引导配置（+ 拷数据），
 * 真正的切换在网关下次启动发生。界面必须消费 `info.pendingRestart` /
 * `config.pendingKeys` 来提示，**不要**用本地 state 猜测是否生效。
 */

export interface GatewayStorageConsoleState {
  info: GatewayStorageInfo | null;
  config: GatewayRuntimeConfig | null;
  loading: boolean;
  error: string | null;
  /** 正在迁移 / 保存的字段名（`null` = 空闲）。 */
  busy: 'migrate' | 'rollback' | 'port' | 'reset' | null;
  reload: () => void;
  migrate: (targetDir: string) => Promise<StorageMigrationResult>;
  /** 回滚到上一次迁移前的目录（目标由服务端从引导配置读取）。 */
  rollback: () => Promise<StorageRollbackResult>;
  updatePort: (port: number | null) => Promise<void>;
  resetConfig: () => Promise<void>;
}

export function describeStorageSource(source: GatewayStoragePathSource): string {
  switch (source) {
    case 'bootstrap':
      return '由本页保存的引导配置指定（重启后生效）';
    case 'env':
      return '由环境变量指定';
    case 'legacy':
      return '由遗留变量 DATABASE_URL 指定';
    case 'default':
      return '平台默认位置';
  }
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useGatewayStorageConsole(
  gatewayUrl: string,
  accessToken: string | null,
): GatewayStorageConsoleState {
  const [info, setInfo] = useState<GatewayStorageInfo | null>(null);
  const [config, setConfig] = useState<GatewayRuntimeConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'migrate' | 'rollback' | 'port' | 'reset' | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!accessToken) {
      setInfo(null);
      setConfig(null);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    setError(null);

    const client = createGatewayStorageClient(gatewayUrl);
    void (async () => {
      try {
        const [nextInfo, nextConfig] = await Promise.all([
          client.read(accessToken, { signal: controller.signal }),
          client.readConfig(accessToken, { signal: controller.signal }),
        ]);
        if (cancelled) return;
        setInfo(nextInfo);
        setConfig(nextConfig);
      } catch (loadError) {
        if (cancelled) return;
        // 辅助信息：读失败只展示原因，页面其余部分仍要可用。
        setError(toMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [gatewayUrl, accessToken, reloadToken]);

  const reload = useCallback(() => {
    setReloadToken((value) => value + 1);
  }, []);

  const migrate = useCallback(
    async (targetDir: string): Promise<StorageMigrationResult> => {
      if (!accessToken) throw new Error('未登录，无法迁移数据目录。');
      setBusy('migrate');
      setError(null);
      try {
        const client = createGatewayStorageClient(gatewayUrl);
        const result = await client.migrate(accessToken, targetDir);
        if (mountedRef.current) {
          setInfo(result.storage);
          // 端口等其它字段没变，但 pendingKeys 会因 dataDir 变化而变，重拉一次最稳。
          setReloadToken((value) => value + 1);
        }
        return result;
      } catch (migrateError) {
        if (mountedRef.current) setError(toMessage(migrateError));
        throw migrateError;
      } finally {
        if (mountedRef.current) setBusy(null);
      }
    },
    [accessToken, gatewayUrl],
  );

  const rollback = useCallback(async (): Promise<StorageRollbackResult> => {
    if (!accessToken) throw new Error('未登录，无法回滚数据目录。');
    setBusy('rollback');
    setError(null);
    try {
      const client = createGatewayStorageClient(gatewayUrl);
      const result = await client.rollback(accessToken);
      if (mountedRef.current) {
        setInfo(result.storage);
        setReloadToken((value) => value + 1);
      }
      return result;
    } catch (rollbackError) {
      if (mountedRef.current) setError(toMessage(rollbackError));
      throw rollbackError;
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [accessToken, gatewayUrl]);

  const updatePort = useCallback(
    async (port: number | null): Promise<void> => {
      if (!accessToken) throw new Error('未登录，无法修改网关端口。');
      setBusy('port');
      setError(null);
      try {
        const client = createGatewayStorageClient(gatewayUrl);
        const nextConfig = await client.updateConfig(accessToken, { port });
        if (mountedRef.current) {
          setConfig(nextConfig);
          setReloadToken((value) => value + 1);
        }
      } catch (updateError) {
        if (mountedRef.current) setError(toMessage(updateError));
        throw updateError;
      } finally {
        if (mountedRef.current) setBusy(null);
      }
    },
    [accessToken, gatewayUrl],
  );

  const resetConfig = useCallback(async (): Promise<void> => {
    if (!accessToken) throw new Error('未登录，无法重置网关配置。');
    setBusy('reset');
    setError(null);
    try {
      const client = createGatewayStorageClient(gatewayUrl);
      const nextConfig = await client.clearConfig(accessToken);
      if (mountedRef.current) {
        setConfig(nextConfig);
        setReloadToken((value) => value + 1);
      }
    } catch (resetError) {
      if (mountedRef.current) setError(toMessage(resetError));
      throw resetError;
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [accessToken, gatewayUrl]);

  return {
    info,
    config,
    loading,
    error,
    busy,
    reload,
    migrate,
    rollback,
    updatePort,
    resetConfig,
  };
}
