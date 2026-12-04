import { useEffect, useRef } from 'react';

/**
 * 进入移动视口时收起一次会话右面板（`reviewPanelOpened`）。
 *
 * ## 为什么需要它
 *
 * `reviewPanelOpened` 是**持久化**的布局偏好，而它在两端承载的是**两种语义**：
 *
 * - 桌面端 = 「右面板停靠常驻」——刷新后保持展开是有意的；
 * - 移动端 = 「临时查看」——面板以 `presentation: 'fullscreen'`（经典布局）或
 *   65vh 底部 sheet + `position: fixed; inset: 0` 全屏遮罩（融合布局的
 *   `FusionMobileBottomPanel`）呈现，一旦沿用桌面存下来的 true，**一进会话
 *   就被盖住对话区**。
 *
 * 同一个键承担两种语义，必然在跨端 / 跨断点时错位。现场形态是：用户在手机上
 * 点过任一底部 tab（文件 / 浏览器 / 审查 / 会话概览）→ 偏好落盘为 true →
 * 之后每次进 Chat 页都自动弹出面板 + 全屏遮罩，用户看到的就是「界面被占住、
 * 点哪里都在关面板」。
 *
 * ## 判据为什么是「跨越边界」而不是「本次挂载只跑一次」
 *
 * 只跑一次会漏掉「桌面开着面板 → 把窗口缩到手机宽度」这条路径（那时 ref 已经
 * 被首次挂载消费掉了）。而「每次 `false → true` 都收起」并不会把用户手动打开
 * 的面板反复抢走——同一个移动视口内 `isMobileViewport` 不再变化，effect 也就
 * 不再触发；只有真的跨越断点时才重新按「临时面板」的语义收一次。
 *
 * 首帧即移动端时 `previous === null`，同样收起（等价于「首次进入」）。
 *
 * **不要改成监听 `reviewPanelOpened` 变化去纠正**：那会与用户的手动展开打架，
 * 且 `run-ensure-session.ts` 已有一处「新建会话后复位」的收口，两者职责不同
 * （那条管的是「新会话不该继承上一会话的展开态」）。
 */
export interface UseMobileReviewPanelCollapseOptions {
  readonly isMobileViewport: boolean;
  readonly setReviewPanelOpened: (open: boolean) => void;
}

export function useMobileReviewPanelCollapse({
  isMobileViewport,
  setReviewPanelOpened,
}: UseMobileReviewPanelCollapseOptions): void {
  const previousMobileRef = useRef<boolean | null>(null);

  useEffect(() => {
    const previous = previousMobileRef.current;
    previousMobileRef.current = isMobileViewport;

    // 离开移动视口：只记录边界，不动偏好（桌面端要继续保持它自己的语义）。
    if (!isMobileViewport) {
      return;
    }

    // 已经在移动端：这是同一视口内的重渲染（含用户手动展开后的那次），不得干扰。
    if (previous === true) {
      return;
    }

    setReviewPanelOpened(false);
  }, [isMobileViewport, setReviewPanelOpened]);
}
