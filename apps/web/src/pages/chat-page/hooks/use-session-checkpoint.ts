import { useEffect, useMemo, useState } from 'react';
import { createSessionsClient, type SessionCheckpointFrameValue } from '@openAwork/web-client';
import { useSessionCheckpointsStore } from '../../../stores/session-checkpoints.js';

/**
 * 读取当前会话的 checkpoint：实时 store 覆盖优先，否则走轻量
 * `GET /sessions/:id/checkpoint` 补一次初始值。
 *
 * 不拉 `GET /sessions/:id`：顶栏只要一个进度快照，不该为它触发消息/运行态对账。
 */
export function useSessionCheckpoint(input: {
  readonly gatewayUrl: string;
  readonly sessionId: string | null;
  readonly token: string | null;
}): SessionCheckpointFrameValue | null {
  const { gatewayUrl, sessionId, token } = input;
  const client = useMemo(() => createSessionsClient(gatewayUrl), [gatewayUrl]);
  const override = useSessionCheckpointsStore((state) =>
    sessionId ? state.bySession[sessionId] : undefined,
  );
  const [fetched, setFetched] = useState<{
    checkpoint: SessionCheckpointFrameValue | null;
    sessionId: string;
  } | null>(null);

  useEffect(() => {
    if (!sessionId || !token) {
      setFetched(null);
      return;
    }
    const controller = new AbortController();
    void client
      .getSessionCheckpoint(token, sessionId, { signal: controller.signal })
      .then((checkpoint) => {
        if (!controller.signal.aborted) {
          setFetched({ checkpoint, sessionId });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFetched({ checkpoint: null, sessionId });
        }
      });
    return () => controller.abort();
  }, [client, sessionId, token]);

  if (override !== undefined) {
    return override;
  }
  return fetched?.sessionId === sessionId ? fetched.checkpoint : null;
}
