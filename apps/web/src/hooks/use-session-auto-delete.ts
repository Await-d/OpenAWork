import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createSessionAutoDeleteClient,
  type SessionAutoDeletePreviewInput,
  type SessionAutoDeleteSettings,
  type SessionAutoDeleteSnapshot,
  type SessionAutoDeleteSweepOutcome,
} from '@openAwork/web-client';

interface State {
  snapshot: SessionAutoDeleteSnapshot | null;
  loading: boolean;
  error: string | null;
}

const INITIAL: State = { snapshot: null, loading: false, error: null };

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/**
 * 会话自动清理的配置读写 + 预览 / 立即执行。
 *
 * 不做跨组件缓存：这套配置只有「存储与清理」一个页面消费，加一层 store 只是
 * 多一份需要同步的状态。`requestRef` 用来丢弃晚到的读取响应 —— 保存成功后再被
 * 一个更早发出的读取覆盖回去，是这类表单最典型的一类「保存了但显示没变」。
 */
export function useSessionAutoDelete(gatewayUrl: string, token: string | null) {
  const client = useMemo(() => createSessionAutoDeleteClient(gatewayUrl), [gatewayUrl]);
  const [state, setState] = useState<State>(INITIAL);
  const requestRef = useRef(0);

  const reload = useCallback(async () => {
    if (!token) return;
    const ticket = ++requestRef.current;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const snapshot = await client.read(token);
      if (requestRef.current !== ticket) return;
      setState({ snapshot, loading: false, error: null });
    } catch (error) {
      if (requestRef.current !== ticket) return;
      // 保留旧快照：一次网络抖动不该把整页表单清空。
      setState((prev) => ({
        ...prev,
        loading: false,
        error: messageOf(error, '读取会话自动清理配置失败，请重试。'),
      }));
    }
  }, [client, token]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const save = useCallback(
    async (settings: SessionAutoDeleteSettings): Promise<SessionAutoDeleteSnapshot> => {
      if (!token) throw new Error('登录后才能保存配置。');
      const snapshot = await client.write(token, settings);
      requestRef.current += 1;
      setState({ snapshot, loading: false, error: null });
      return snapshot;
    },
    [client, token],
  );

  const preview = useCallback(
    async (input: SessionAutoDeletePreviewInput): Promise<SessionAutoDeleteSweepOutcome> => {
      if (!token) throw new Error('登录后才能预览。');
      return client.preview(token, input);
    },
    [client, token],
  );

  const run = useCallback(async (): Promise<SessionAutoDeleteSweepOutcome> => {
    if (!token) throw new Error('登录后才能执行。');
    return client.run(token);
  }, [client, token]);

  return { ...state, reload, save, preview, run };
}
