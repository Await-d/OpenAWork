/**
 * 把「当前会话是否正在生成」同步到顶部会话标签（`tab.streaming`）。
 *
 * 两个 effect 必须分开，各自负责一半语义：
 *
 * ① **写入**：会话 id 或流式状态一变就写一次。`tab.streaming` 是标签上三点跳动
 *    动画的唯一来源。
 * ② **收尾**：会话 id 变化 / 组件卸载时，把**上一个**会话的标记归零。只做 ① 的话，
 *    切走那一刻还停在 `true` 的旧标签再没人管——三点会永远转下去，直到用户点回它。
 *    同一个标记还参与标签上限淘汰的「不许动」判定（`isProtectedTitlebarTab`），
 *    残留的 `true` 会让那个标签永久免于淘汰。
 *
 * 为什么不合成一个 effect 用 cleanup 收尾：`streaming` 每次 true/false 翻转都会让
 * 合成后的 effect 重跑，cleanup 会先写一次 `false` 再写新值——动画每轮都闪一下。
 * ② 的依赖里刻意没有 `streaming`，只在会话真正换人时才触发。
 */
import { useEffect } from 'react';
import { useUIStateStore } from '../../../stores/ui/uiState.js';

export function useTitlebarTabStreamingSync(
  sessionId: string | null | undefined,
  streaming: boolean,
): void {
  const updateTabStreaming = useUIStateStore((s) => s.updateTabStreaming);

  useEffect(() => {
    if (!sessionId) {
      return;
    }
    updateTabStreaming(sessionId, streaming);
  }, [sessionId, streaming, updateTabStreaming]);

  useEffect(() => {
    if (!sessionId) {
      return;
    }
    return () => {
      updateTabStreaming(sessionId, false);
    };
  }, [sessionId, updateTabStreaming]);
}
