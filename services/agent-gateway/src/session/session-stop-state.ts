/**
 * 停止相关的进程内状态。
 *
 * 对齐 opencode 的 `coordinator.interruption` 语义（`session/run-coordinator.ts`）：
 * 「这次停止是用户点的」是**进程内**事实，不是会话的持久属性。
 *
 * 两个独立集合，都只服务于「停止之后」的那段窗口：
 *
 *   1. `stoppedByUser` —— 用户主动点了停止的父会话。子代理随后完成时**不得**唤醒它，
 *      否则用户刚停下就被自动拉起来继续跑（现场表现：点了停止，几秒后助手又自己说话了）。
 *      用户在会话里真实发言即清除。
 *
 *   2. `cancelledChildren` —— 停止级联超时后仍未停下的子会话。它们之后自己跑完时，
 *      投递状态降级为 `cancelled`：父会话已在停止时把它们判为取消，此时再把结果报成
 *      「正常完成」会让模型以为拿到了一份完整结论。
 *
 * **为什么是进程内而不是落库**：两者都只在本次进程生命周期内有意义。进程重启后由
 * `task/task-job-recovery.ts` 的集中 defer（恢复期一律不唤醒）兜底，因此不需要持久化，
 * 也就避开了 `metadata_json` 读-改-写的竞态（`updateSessionMetadata` 是整体覆盖）。
 * 这与 `task/task-wake-budget.ts` 的取舍一致：重启即清零，属可接受语义。
 */

import { resolveSessionRunPriority } from './session-run-priority.js';

const stoppedByUser = new Set<string>();
const cancelledChildren = new Set<string>();

function sessionKey(input: { sessionId: string; userId: string }): string {
  return `${input.userId}:${input.sessionId}`;
}

/** 用户主动停止该会话：后续子代理完成不得唤醒它。 */
export function markSessionStoppedByUser(input: { sessionId: string; userId: string }): void {
  stoppedByUser.add(sessionKey(input));
}

/** 该会话是否处于「用户已停止」状态。 */
export function isSessionStoppedByUser(input: { sessionId: string; userId: string }): boolean {
  return stoppedByUser.has(sessionKey(input));
}

/**
 * 用户在该会话里真实发言 → 解除停止标记。
 *
 * 判定**必须**走 `resolveSessionRunPriority`（「这一回合是不是用户真的在等」的唯一裁决处），
 * 而不是 `isGatewayInternalRequestKey`：后者会把 `team-inbound:user_input:` 判成网关内部键，
 * 而它恰恰是「用户正在团队会话里打字」。用错谓词的后果不是少唤醒一次，而是**抑制永久生效**
 * （用户在团队会话里停了会话、再发言，之后的子代理完成再也不会唤醒它，直到进程重启）。
 */
export function shouldClearStopOnRequest(clientRequestId: string): boolean {
  return resolveSessionRunPriority(clientRequestId) === 'interactive';
}

/**
 * 用户在该会话里真实发言 → 解除停止标记。
 *
 * ⚠️ 调用前先用 `shouldClearStopOnRequest` 判定（与 `noteManualSessionInteraction` 同口径）：
 * 自动唤醒自身也是请求，若它也清除标记，抑制就永远生效不了。
 */
export function clearSessionStoppedByUser(input: { sessionId: string; userId: string }): void {
  stoppedByUser.delete(sessionKey(input));
}

/** 停止级联超时后仍未停下的子会话：结算时降级为 cancelled。 */
export function markChildCancelledByStop(input: { childSessionId: string; userId: string }): void {
  cancelledChildren.add(sessionKey({ sessionId: input.childSessionId, userId: input.userId }));
}

/** 该子会话是否被父会话停止时的级联超时判为取消。 */
export function isChildCancelledByStop(input: { childSessionId: string; userId: string }): boolean {
  return cancelledChildren.has(
    sessionKey({ sessionId: input.childSessionId, userId: input.userId }),
  );
}

/** 投递完成后释放该子会话的降级标记（避免集合无界增长）。 */
export function clearChildCancelledByStop(input: { childSessionId: string; userId: string }): void {
  cancelledChildren.delete(sessionKey({ sessionId: input.childSessionId, userId: input.userId }));
}

/** 仅测试使用：清空全部状态。 */
export function resetSessionStopStateForTests(): void {
  stoppedByUser.clear();
  cancelledChildren.clear();
}
