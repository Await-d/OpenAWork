/**
 * `confirmAction` / `promptAction` / `AppDialogHost` 的测试替身。
 *
 * 为什么**不**转发真实实现：真实弹窗会 portal 出一个模态并**等待用户点击**。
 * 单测里没有人点，Promise 就永远 pending —— 调用方卡在 `await` 上，删除 / 重命名既不会
 * 执行也不会报错，测试只会超时。因此这里用可控替身。
 *
 * 默认值刻意对齐「改造前 jsdom 下的原生对话框」：
 * - `confirmAction` 默认 `true`（jsdom 的 `window.confirm` 恒为真，没显式 stub 的
 *   「破坏性操作」用例都表现成「用户点了确认」）；
 * - `promptAction` 默认 `null`（取消）。jsdom 的 `window.prompt` 返回 `undefined`，
 *   调用点会继续往下走并对它 `.trim()` —— 那是崩溃而非有效行为，所以这里取「取消」，
 *   让未覆盖该路径的用例保持「什么都没发生」。
 *
 * 用法：
 *
 * ```ts
 * setConfirmActionResult(false);            // 断言「取消时不提交」
 * setPromptActionResult('renamed.ts');      // 走「用户输入并确认」的路径
 * expect(getPromptActionCallCount()).toBe(1);
 * resetConfirmActionResult();               // 放在 afterEach
 * resetPromptActionResult();
 * ```
 *
 * 真实弹窗行为（确认 / 取消 / Esc / 校验 / 队列 / 卸载收口）由
 * `packages/shared-ui/src/feedback/app-dialogs.test.tsx` 覆盖，不在这里重复。
 */

type PromptResult = string | null;

let nextConfirmResult: boolean | (() => boolean) = true;
let confirmCallCount = 0;
let nextPromptResult: PromptResult | (() => PromptResult) = null;
let promptCallCount = 0;

/** 设定下一次（以及后续，直到复位）`confirmAction` 的返回值。 */
export function setConfirmActionResult(result: boolean | (() => boolean)): void {
  nextConfirmResult = result;
}

/** 复位为默认「确认」，并清零调用计数。 */
export function resetConfirmActionResult(): void {
  nextConfirmResult = true;
  confirmCallCount = 0;
}

/**
 * 本轮（自上次 reset 起）被询问过多少次确认。
 *
 * 取代改造前对 `window.confirm` spy 的 `toHaveBeenCalledTimes(1)` 断言——
 * 「点一次拒绝只问一次」这条契约仍然要守住。
 */
export function getConfirmActionCallCount(): number {
  return confirmCallCount;
}

/** 设定下一次（以及后续，直到复位）`promptAction` 的返回值（`null` = 取消）。 */
export function setPromptActionResult(result: PromptResult | (() => PromptResult)): void {
  nextPromptResult = result;
}

/** 复位为默认「取消」，并清零调用计数。 */
export function resetPromptActionResult(): void {
  nextPromptResult = null;
  promptCallCount = 0;
}

/** 本轮（自上次 reset 起）被询问过多少次输入。 */
export function getPromptActionCallCount(): number {
  return promptCallCount;
}

export function confirmAction(): Promise<boolean> {
  confirmCallCount += 1;
  const result = typeof nextConfirmResult === 'function' ? nextConfirmResult() : nextConfirmResult;
  return Promise.resolve(result);
}

export function promptAction(): Promise<string | null> {
  promptCallCount += 1;
  const result = typeof nextPromptResult === 'function' ? nextPromptResult() : nextPromptResult;
  return Promise.resolve(result);
}

/** 真实宿主只在应用根挂载；单测不渲染 portal。 */
export function AppDialogHost(): null {
  return null;
}
