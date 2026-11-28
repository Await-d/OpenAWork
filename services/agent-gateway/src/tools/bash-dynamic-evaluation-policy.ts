/**
 * 动态求值命令（`$()` / 反引号）的审批策略。
 *
 * ## 为什么需要单独一档
 *
 * bash 的权限作用域锚定在**字面命令串**上：`permission/tool-permission-derivers.ts`
 * 把 command 原样作为 `scope`，`buildBashApprovalPatterns` 再按 token 前缀推导
 * `echo *` 之类的 always 模式。命令替换会把任意子命令带进这个字面串，于是
 * `echo $(rm -rf ~)` 会以 `echo *` 的身份被授权——授权范围被放大，而放大后的
 * 模式还会落库，影响后续每一次调用（`approvalCoversScope` 用 wildcard 匹配）。
 *
 * 旧实现因此在执行前一律拒绝（`assertSafeShellCommand`）。代价是 ask 档位下
 * 明明可以逐次人工确认，用户却只能拿到一条错误、连审批弹窗都看不到。
 *
 * ## 现在的两档
 *
 * - `defer-to-approval`：交互式会话（能弹审批）。放行给权限阶梯，由权限阶梯
 *   强制走 ask——跳过所有「不看完整命令就放行」的分支（作用域规则 / 已保存批准 /
 *   工作区永久权限 / yolo / team 后台 / 渠道策略），并且只认**精确 scope** 的
 *   批准行，`echo *` 不会再覆盖 `echo $(...)`。安全边界回到「人看过这条命令」。
 * - `reject`：没有人工审批通道的场景继续拒绝——yolo 档位、team 后台成员、渠道
 *   会话、定时任务会话，以及拿不到会话上下文的内部执行。这些场景下没有任何人
 *   能看到那条命令，放行等于无条件执行。
 *
 * ## 与权限层的关系
 *
 * 这一档是**纵深防御**，不是主门：主门在 `ensurePermissionForTool`。两处的输入
 * 刻意不同（权限层看分支路径，这里看会话档位），所以任一漏掉时另一处还能兜住。
 * 不要把这里简化成「权限层已经判过了」——那正是静默失效的起点。
 */

import { resolveSessionPermissionMode } from '@openAwork/agent-core';
import { isSourceManagedSessionMetadata } from '../session/session-runtime-policy.js';
import { containsCommandSubstitution } from './bash-arity.js';
import {
  getSessionMetadata,
  getSessionOwnerUserId,
  getSessionRoleContext,
  isBackgroundAutoApprovedTeamSession,
} from './sandbox/session-context.js';

export type BashDynamicEvaluationPolicy = 'reject' | 'defer-to-approval';

/**
 * 经 shell 执行的工具：命令串里的 `$()` / 反引号会被真正展开。
 *
 * `interactive_bash` 有意不在名单内——它把 `tmux_command` 直接作为 tmux 的
 * argv 传入，不经过 shell，`$()` 不会被展开，按 bash 语义拦截只会误伤。
 */
const DYNAMIC_EVALUATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'run_bash_in_background',
]);

/** 原始入参里的命令串是否含命令替换（判据统一走 `bash-arity`）。 */
export function commandHasDynamicEvaluation(rawInput: unknown): boolean {
  if (!rawInput || typeof rawInput !== 'object') return false;
  const command = (rawInput as Record<string, unknown>)['command'];
  return typeof command === 'string' && containsCommandSubstitution(command);
}

/**
 * 本次工具调用是否必须逐次人工审批。
 *
 * 供权限阶梯使用：命中的请求要跳过所有「不看完整命令就能放行」的分支，
 * 包括已保存的通配批准（`echo *` 覆盖 `echo $(...)` 是本缺陷的原始形态）。
 */
export function requestNeedsFreshHumanApproval(toolName: string, rawInput: unknown): boolean {
  return DYNAMIC_EVALUATION_TOOL_NAMES.has(toolName) && commandHasDynamicEvaluation(rawInput);
}

/**
 * 会话维度的执行期策略：这条命令能不能交给审批流程。
 *
 * 缺省（无 sessionId / 会话不存在 / 查不到会话元数据）一律 `reject`：内部脚本
 * 与测试直接调用 `runBashCommand` 时没有审批通道，保持改动前的「一律拒绝」不会
 * 引入回归。
 */
export function resolveBashDynamicEvaluationPolicy(
  sessionId: string | undefined,
): BashDynamicEvaluationPolicy {
  if (!sessionId) return 'reject';
  // 必须单独确认会话存在：`getSessionMetadata` 对不存在的会话也返回 `{}`，
  // 而空 metadata 会被 `resolveSessionPermissionMode` 解成 `ask`——那是一个
  // 并不存在的审批通道（内部脚本 / 测试直调正是这条路径）。
  if (!getSessionOwnerUserId(sessionId)) return 'reject';
  const metadata = getSessionMetadata(sessionId);
  // 渠道（`channel`）与定时任务（`cron`）都没有人工审批入口：落 pending 会把
  // 会话钉在 `paused` 上等一个永远不来的回复，因此继续在执行前拒绝。
  if (isSourceManagedSessionMetadata(metadata)) return 'reject';
  // team 后台成员无法与用户交互审批。
  if (isBackgroundAutoApprovedTeamSession(getSessionRoleContext(sessionId))) return 'reject';
  // yolo 档位是「用户已显式授权免审批」——正好等于「没人会看这条命令」。
  if (resolveSessionPermissionMode(metadata) === 'yolo') return 'reject';
  return 'defer-to-approval';
}
