import { useCallback, useEffect, useRef, useState } from 'react';

interface UseToolCallExpandStateOptions {
  canExpand?: boolean;
  /** 该调用此刻「必须让用户看见」（运行中 / 待审批 / 失败等），会强制展开。 */
  shouldAutoExpand: boolean;
  /** 用户偏好维度的默认展开值（`useToolExpandDefault()` 的结果）。 */
  shouldExpandByDefault: boolean;
}

/**
 * 工具卡片的展开态。
 *
 * 三个输入的分工不可混：
 * - `canExpand`：有没有可展开的内容；
 * - `shouldAutoExpand`：**瞬时**原因（正在跑 / 等审批 / 失败），它会自己结束；
 * - `shouldExpandByDefault`：**偏好**原因（设置里的档位与类别开关），只有用户改设置才会变。
 *
 * ## 为什么必须跟着 `shouldExpandByDefault` 走
 *
 * 展开态的初值来自偏好，但偏好会在**卡片已经挂载之后**变化——用户在设置里切到
 * 「完全不折叠」，期望的是「现在就把过程与卡片全展开」，而不是「以后新出现的卡片才展开」。
 * 旧实现只在 `shouldAutoExpand` 为真时 `setExpanded(true)`，于是 `shouldExpandByDefault`
 * 从 `false → true` 这条路完全没人处理：已渲染的历史消息里所有卡片保持折叠，用户看到的就是
 * 「选了『完全不折叠』但没有任何反应」。反向（`true → false`）同样要收回去，否则那些卡片
 * 会一直展开到组件重新挂载。
 *
 * ## 偏好变化时丢弃手动覆盖
 *
 * 只认**偏好值真的变了**这一种情况，并且此时连手动覆盖一起丢弃。理由与
 * `useExecutionTraceCollapse` 的 `setOverride(null)`、`AssistantReasoningBlock` 的
 * `setUserInteracted(false)` 完全相同：改设置是比「手动拨某一张卡」更上层的意图。
 *
 * 反过来，**`shouldAutoExpand` 变化时不得碰手动意图**：用户手动展开一张已完成的卡片后，
 * 若 `shouldAutoExpand` 随后抖动（这类事件与用户操作无关），无条件回写偏好会把它收起来。
 */
export function useToolCallExpandState({
  canExpand = true,
  shouldAutoExpand,
  shouldExpandByDefault,
}: UseToolCallExpandStateOptions): [boolean, () => void] {
  // 初值直接取「自动展开 OR 偏好展开」：否则偏好为真的第一帧仍会渲染成折叠态，
  // 再由下面的 effect 纠正，视觉上是一次多余的展开动画。
  const [expanded, setExpanded] = useState(
    canExpand && (shouldAutoExpand || shouldExpandByDefault),
  );
  /** 因「自动展开」而展开，且**不是**偏好造成的（自动状态结束时需要收回去）。 */
  const autoExpandedRef = useRef(canExpand && shouldAutoExpand && !shouldExpandByDefault);
  /** 上一帧的偏好值：只有它变化才允许覆盖手动意图。 */
  const previousPreferenceRef = useRef(shouldExpandByDefault);

  useEffect(() => {
    const preferenceChanged = previousPreferenceRef.current !== shouldExpandByDefault;
    previousPreferenceRef.current = shouldExpandByDefault;

    if (!canExpand) {
      autoExpandedRef.current = false;
      setExpanded(false);
      return;
    }

    if (preferenceChanged) {
      // 目标态仍要尊重「此刻必须可见」：偏好改成折叠，但这条正在跑 → 继续展开。
      autoExpandedRef.current = shouldAutoExpand && !shouldExpandByDefault;
      setExpanded(shouldAutoExpand || shouldExpandByDefault);
      return;
    }

    if (shouldAutoExpand) {
      setExpanded(true);
      autoExpandedRef.current = !shouldExpandByDefault;
      return;
    }

    if (autoExpandedRef.current && !shouldExpandByDefault) {
      setExpanded(false);
    }
    autoExpandedRef.current = false;
  }, [canExpand, shouldAutoExpand, shouldExpandByDefault]);

  const toggle = useCallback(() => {
    autoExpandedRef.current = false;
    setExpanded((previous) => !previous);
  }, []);

  return [expanded, toggle];
}
