import { type SetStateAction, useEffect, useState } from 'react';

/**
 * 不应跨刷新 / 切会话残留的瞬时错误。
 *
 * 「实时流连接已断开」是 attach 续接通道的单次传输中断：前端会自动重连，且重连
 * 成功后本就会清空错误条。把它持久化会让用户切走再切回、或刷新后仍看到这条提示，
 * 观感就是「一会儿就提示断流重连」。命中即丢弃（并清掉旧版本留下的存量记录）。
 */
const TRANSIENT_STREAM_ERROR_PATTERNS = ['实时流连接已断开'] as const;

function isTransientStreamError(message: string): boolean {
  return TRANSIENT_STREAM_ERROR_PATTERNS.some((pattern) => message.includes(pattern));
}

/**
 * attach 生命周期的**自动**清理（`run-session-attach-effect` / `attach-reconnect-handler`
 * 里那几处「没有活跃流 / 已接上 / 已终态」的 `setStreamError(null)`）只该抹掉瞬时传输噪声。
 *
 * 轮次失败（模型 / 网关在生成回复时报错）是持久事件：它在转录里留下了失败轮次，
 * 用户需要一个「继续对话」入口。若被连接层的清理顺手抹掉，现场表现就是
 * 「错误条上的继续对话只在当屏可见，切换会话或刷新一下就没了」——而此刻
 * `sessionStateStatus` 尚未收敛 / 仍读成 running，attach 一定会跑一遍自动清理。
 *
 * 所以这两类错误必须分开对待：
 *   - 瞬时传输错误（`TRANSIENT_STREAM_ERROR_PATTERNS`）→ 清掉（重连成功即失效）；
 *   - 其余错误（轮次失败等）→ 保持原值，只由**用户动作**清除
 *     （点「知道了」、发送新一轮、重试 / 继续）。
 */
export function preserveDurableStreamError(previous: string | null): string | null {
  if (previous === null) return null;
  return isTransientStreamError(previous) ? null : previous;
}

/**
 * 持久化流式错误状态
 * 将错误信息存储到 sessionStorage 中，刷新页面后仍能显示
 */
export function usePersistedStreamError(sessionId: string | null) {
  const [streamError, setStreamErrorState] = useState<string | null>(null);

  // 生成存储键
  const storageKey = sessionId ? `chat_stream_error_${sessionId}` : null;

  // 从 sessionStorage 恢复错误状态
  useEffect(() => {
    setStreamErrorState(null);
    if (!storageKey) return;

    // 读取与解析各自单独 try：`try` 块内只允许简单条件，混入 `&&` 之类逻辑运算
    // 会触发 React Compiler 的能力缺口，导致本 hook 整段放弃编译（丢全部 memo）。
    let stored: string | null = null;
    try {
      stored = sessionStorage.getItem(storageKey);
    } catch (err) {
      console.error('读取 streamError 失败:', err);
      return;
    }
    if (!stored) return;

    let parsed: { error: string; timestamp: number };
    try {
      parsed = JSON.parse(stored) as { error: string; timestamp: number };
    } catch (err) {
      console.error('解析 streamError 失败:', err);
      sessionStorage.removeItem(storageKey);
      return;
    }

    // 只恢复 5 分钟内、且不是瞬时传输错误的条目。
    const isFresh = Date.now() - parsed.timestamp < 5 * 60 * 1000;
    if (isFresh && !isTransientStreamError(parsed.error)) {
      setStreamErrorState(parsed.error);
      return;
    }
    // 过期的 / 瞬时传输错误清除掉（后者还会残留成「切回来仍提示断流」）。
    sessionStorage.removeItem(storageKey);
  }, [storageKey]);

  // 包装 setter，同时更新 sessionStorage
  const setStreamError = (action: SetStateAction<string | null>) => {
    setStreamErrorState((prevError) => {
      // 计算新的错误值
      const newError = typeof action === 'function' ? action(prevError) : action;

      // 值没变就别再写一次盘：attach 的自动清理（`preserveDurableStreamError`）会
      // 反复以同一值调用这里来实现「不改动」，每次都 setItem 会把 5 分钟 TTL 一直
      // 续期，等于「这条错误永不过期」。
      if (newError === prevError) return newError;

      if (!storageKey) return newError;

      // 判定放在 try/catch 之外：`try` 块内只允许简单条件，混入逻辑运算会让
      // React Compiler 放弃编译这个函数（compiler-limit），从而丢失全部 memo。
      const shouldPersist = Boolean(newError) && !isTransientStreamError(newError ?? '');

      try {
        if (shouldPersist) {
          sessionStorage.setItem(
            storageKey,
            JSON.stringify({
              error: newError,
              timestamp: Date.now(),
            }),
          );
        } else {
          // 瞬时传输错误只留在内存里：重连成功会立刻清掉，不写盘就不会残留。
          sessionStorage.removeItem(storageKey);
        }
      } catch (err) {
        console.error('保存 streamError 失败:', err);
      }

      return newError;
    });
  };

  return [streamError, setStreamError] as const;
}
