/**
 * 带 L2 检测的权限规则加载入口。
 *
 * 这是 `permission-ladder.ts` 唯一应该调用的规则加载函数——直接调 agent-core 的
 * `loadWorkspacePermissionRules` 会**绕过篡改检测**，让被改过的 `allow` 规则照常生效。
 *
 * ## 为什么降级而不是拒绝加载
 *
 * 拒绝加载（返回空规则）等价于「全部走 ask」，效果与降级相同但会丢掉规则本身——
 * 设置页读的是同一份 config，返回空会让用户以为规则全没了。逐条把 `allow` 改成
 * `ask` 既保持了规则的可见性（用户能在设置页看到「这条规则还在，只是不再自动放行」），
 * 也让「重新保存一次」成为自然的解除动作。
 *
 * `deny` 规则**不降级**：它比 `ask` 更严格，降级反而会放宽。
 *
 * ## 降级的解除
 *
 * 只有一条路径：用户在设置页重新保存规则（`PUT /settings/permission-rules` 会调用
 * `recordPolicyFileFingerprintByName` 推进基线）。基线推进后 `checkPolicyFilesForTamper`
 * 返回 `clean`，规则自然恢复。**不要**加「忽略本次」之类的临时开关——那会让降级
 * 变成一次性提示，用户点掉就永久失效。
 */

// 从**网关侧的本地门面** `permission/permission-rules.js` 取，而不是直接伸手到
// `@openAwork/agent-core`：网关内所有权限规则消费方（`permission-ladder.ts`、
// `permission-grants-store.ts`、既有测试的 mock）都走这个门面，直连 agent-core 会
// 形成第二条 import 路径——测试 mock 不到它，表现为「注入了规则却仍然走默认放行」。
import {
  loadWorkspacePermissionRules,
  type PermissionRule as WorkspacePermissionRule,
} from '../permission/permission-rules.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { notifyPolicyFileTampered } from '../session/policy-tamper-notification.js';
import { checkPolicyFilesForTamper } from './policy-file-fingerprint.js';

/**
 * 总开关。设为 `1` 时完全跳过指纹检测，行为退回到 L2 之前。
 *
 * 存在的理由只有一个：检测本身如果出问题（误报导致全量降级），用户需要一个
 * **不需要改代码**的逃生门。不要用它当「平时关掉省性能」的开关——检测有 5s
 * 进程内缓存，热路径开销是一次 stat + 每 5s 一次 sha256。
 */
export const POLICY_FINGERPRINT_DISABLE_ENV = 'OPENAWORK_DISABLE_POLICY_FINGERPRINT';

function isPolicyFingerprintDisabled(): boolean {
  const raw = globalThis.process?.env[POLICY_FINGERPRINT_DISABLE_ENV];
  return raw === '1' || raw === 'true';
}

/**
 * 把 `allow` 规则降级为 `ask`，其余原样保留。
 *
 * 保留规则顺序与 pattern：用户重新保存设置页时看到的仍是原来那批规则，
 * 只是生效档位变了——这比「清空规则」更容易理解，也不会丢掉用户的配置。
 */
export function degradeRulesToAsk(
  rules: readonly WorkspacePermissionRule[],
): WorkspacePermissionRule[] {
  return rules.map((rule) =>
    rule.action === 'allow' ? { ...rule, action: 'ask' as const } : rule,
  );
}

export interface GuardedRulesInput {
  readonly sessionId?: string | null;
  /**
   * 触发本次加载的用户。缺失时**仍然降级**，只是不投递通知——
   * 降级是安全属性，不能因为拿不到收件人而放弃。
   */
  readonly userId?: string | null;
  readonly workspaceRoot: string;
}

/**
 * 加载工作区权限规则，并对策略文件做 L2 篡改检测。
 *
 * 检测命中 `agent-tamper` 时：规则全部降级为 `ask` + 投递一条 actionable 通知 +
 * 记一条 warn 日志（日志是给「通知投递失败」或「用户在通知里看不到细节」时兜底的
 * 排查入口，不要因为它与通知重复就删掉）。
 */
export function loadGuardedWorkspacePermissionRules(
  input: GuardedRulesInput,
): WorkspacePermissionRule[] {
  // 复用 agent-core 的 `loadWorkspacePermissionRules`，**不在这里重拼**
  // `listEffectiveWorkspacePermissionRules(loadWorkspacePermissionConfig(...))`：
  // 那会形成第二份「规则从哪来」的实现，两份迟早漂移；而且既有测试通过 mock
  // 这个导出注入工作区规则，重拼一份会让那些 mock 静默失效（表现为规则为空、
  // 权限阶梯落到默认放行）。
  const rules = loadWorkspacePermissionRules(input.workspaceRoot);

  if (isPolicyFingerprintDisabled()) {
    return rules;
  }

  let verdict;
  try {
    verdict = checkPolicyFilesForTamper(input.workspaceRoot);
  } catch (error) {
    // 检测失败不能让工具调用失败：L1 仍然在拦「走工具的写入」，这里退化成
    // 「不降级 + 记录异常」，把「检测坏了」这件事暴露在日志里而不是暴露成 500。
    logGatewayWarn(
      `[guarded-permission-rules] 策略文件指纹检测失败（workspace=${input.workspaceRoot}）：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return rules;
  }

  if (verdict.kind !== 'agent-tamper') {
    return rules;
  }

  logGatewayWarn(
    `[guarded-permission-rules] 检测到策略文件被 agent 改写，规则已降级为 ask` +
      `（workspace=${input.workspaceRoot} file=${verdict.fileName}` +
      ` evidence=${verdict.evidence.map((item) => item.toolName).join(',')}）`,
  );

  if (input.userId) {
    notifyPolicyFileTampered({
      sessionId: input.sessionId ?? null,
      userId: input.userId,
      verdict,
      workspaceRoot: input.workspaceRoot,
    });
  }

  return degradeRulesToAsk(rules);
}
