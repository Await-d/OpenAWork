import { useEffect, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

/**
 * 由「偏好」驱动的展开态，签名与 `useState(defaultExpanded)` 完全一致，
 * 可以直接替换后者。
 *
 * ## 解决的问题
 *
 * 工具卡内部的二级预览（bash 输出 / 文件内容 / 路径列表 / 通用输出块）此前一律写成
 * `useState(defaultExpanded)`：初值只读一次，`defaultExpanded` 之后再怎么变都不会重新生效。
 * 而这些 `defaultExpanded` 正是从 `tool-output-preview.tsx` 传下来的
 * `shouldExpandByDefault`（设置里的档位与类别开关）。
 *
 * 结果是「完全不折叠」档只对**新挂载**的预览有效：用户切完档回头看历史消息，那些已经渲染
 * 过的预览仍然折叠着，观感与「档位没生效」完全一致。
 *
 * ## 与 `useToolCallExpandState` 的关系
 *
 * 两者是同一条口径（偏好变化即重设，连手动覆盖一起丢弃，理由与
 * `useExecutionTraceCollapse` 的 `setOverride(null)` 相同），区别只在输入：卡片需要额外
 * 处理「此刻必须可见」（`shouldAutoExpand`），预览没有这个概念，所以这里更薄。
 *
 * **不要**把它用于「用户手动拨过就该一直保留」的场景——这里刻意不追踪手动操作，
 * 因为切档位是比「收起某一段输出」更上层、也更低频的意图。
 */
export function usePreferenceDrivenExpanded(
  defaultExpanded: boolean,
): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [expanded, setExpanded] = useState(defaultExpanded);

  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [defaultExpanded]);

  return [expanded, setExpanded];
}
