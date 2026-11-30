/**
 * 子调用全文的按需取回（移动端）—— 只负责副作用编排。
 *
 * 状态机与判据全在 `sub-call-output-state.ts`（零 import，可被 vitest 直接加载）。
 * 这个文件会经 `store/auth` / `web-client` 间接引入 `react-native`，
 * 把它一并放进测试导入路径会让整个测试文件在加载阶段失败。
 *
 * 分层与 `use-artifact-image-source.ts` 一致：纯逻辑与副作用分开，
 * 移动端没有组件测试设施时，这是唯一能被真的验证的结构。
 */
import { useCallback, useState } from 'react';

import { createSubCallOutputClient } from '@openAwork/web-client';

import { useAuthStore } from '../store/auth';
import {
  canLoadSubCallOutput,
  toSubCallOutputState,
  type SubCallOutputState,
} from './sub-call-output-state';

export interface SubCallOutputLoader {
  /** 按 index 取当前状态；未请求过返回 idle。 */
  getState(index: number): SubCallOutputState;
  /** 触发取回；已在加载中或条件不足时是空操作。 */
  load(index: number): void;
}

export function useSubCallOutputLoader(input: {
  sessionId?: string;
  toolCallId?: string;
}): SubCallOutputLoader {
  const [states, setStates] = useState<Record<number, SubCallOutputState>>({});
  const { sessionId, toolCallId } = input;

  const load = useCallback(
    (index: number): void => {
      if (!canLoadSubCallOutput({ sessionId, toolCallId, index })) return;
      // 已经在加载中就不重复发：用户连点两下不该打两次请求。
      setStates((previous) =>
        previous[index]?.status === 'loading'
          ? previous
          : { ...previous, [index]: { status: 'loading' } },
      );

      const finish = (next: SubCallOutputState): void => {
        setStates((previous) => ({ ...previous, [index]: next }));
      };

      void (async () => {
        const { accessToken, gatewayUrl } = useAuthStore.getState();
        if (!accessToken || !gatewayUrl) {
          // 未登录不是「没有全文」：状态要分开，否则会误导成「已过保留期」。
          finish({ status: 'error' });
          return;
        }
        try {
          const record = await createSubCallOutputClient(gatewayUrl).read(accessToken, {
            sessionId: sessionId ?? '',
            toolCallId: toolCallId ?? '',
            index,
          });
          finish(toSubCallOutputState(record));
        } catch {
          finish({ status: 'error' });
        }
      })();
    },
    [sessionId, toolCallId],
  );

  const getState = useCallback(
    (index: number): SubCallOutputState => states[index] ?? { status: 'idle' },
    [states],
  );

  return { getState, load };
}
