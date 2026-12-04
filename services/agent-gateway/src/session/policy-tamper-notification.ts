/**
 * 策略文件被篡改提醒（actionable 铃铛）。
 *
 * L2 检测到「策略文件内容变了、且审计日志显示有 agent 写过它」时，会把该工作区的
 * 审批规则降级为 `ask`（见 `workspace/guarded-permission-rules.ts`）。降级本身是
 * **静默**的——用户只会发现「怎么突然什么都要审批了」。这条通知负责解释原因，
 * 否则用户会以为审批系统坏了。
 *
 * ## 文案必须按 verdict 分档
 *
 * 两种触发路径的处置方式完全不同，混用会让用户做无效的事：
 *
 * - `agent-tamper`：规则已降级，用户需要**确认当前内容是否可接受**——接受就重新保存
 *   一次规则（这会推进指纹基线、解除降级），不接受就改回去。
 * - `audit-window-expired`：**不降级**（证据已过期，按用户编辑处理）。这条只是告知
 *   「检测到变化但无法判断来源」，不需要用户做任何事。
 *
 * 把后者写成「你的规则被改了」会让用户白紧张一次；把前者写成「检测到变化」则会让
 * 用户不知道自己的审批档位已经变了。
 *
 * ## 收口
 *
 * 只有一条路径：用户在设置页重新保存规则（`markPolicyTamperNotificationsActed`）。
 * 这是唯一能「推进指纹基线」的动作，因此也是唯一能证明用户已经知情并接受的动作。
 * 另有 24h TTL 兜底（actionable 的默认存活期）。
 *
 * 本模块的所有失败都必须被吞掉并只记 warn：它跑在权限判定的热路径上，提醒本身
 * 不能反过来把工具调用搞挂。
 */

import { randomUUID } from 'node:crypto';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import {
  buildPolicyTamperedDedupeKey,
  createNotification,
  POLICY_TAMPERED_NOTIFICATION_EVENT_TYPE,
} from './notification-store.js';
import type { PolicyTamperVerdict } from '../workspace/policy-file-fingerprint.js';

/** 审计证据里最多展示几条（与指纹模块的查询上限一致，这里再截一次以防调用方直传）。 */
const MAX_EVIDENCE_LINES = 3;

/** 文件路径在通知正文里的最大长度（超长路径会把正文挤成一团）。 */
const MAX_PATH_CHARS = 200;

function shortenPath(value: string): string {
  return value.length <= MAX_PATH_CHARS ? value : `…${value.slice(-(MAX_PATH_CHARS - 1))}`;
}

function formatEvidence(verdict: Extract<PolicyTamperVerdict, { kind: 'agent-tamper' }>): string {
  const lines = verdict.evidence
    .slice(0, MAX_EVIDENCE_LINES)
    .map((item) => `· ${item.createdAt} ${item.toolName}（request ${item.requestId}）`);
  if (lines.length === 0) {
    return '';
  }
  return `\n\n相关工具调用：\n${lines.join('\n')}`;
}

interface TamperNotificationInput {
  readonly sessionId?: string | null;
  readonly userId: string;
  readonly verdict: PolicyTamperVerdict;
  readonly workspaceRoot: string;
}

/**
 * 投递一条策略篡改提醒。
 *
 * `dedupeKey` 按工作区固定：同一工作区反复触发只刷新同一条未读项，不会让红点膨胀。
 * 这也是「每工作区一条」的实现方式——表里没有 `workspace_root` 列，识别靠 dedupe_key。
 *
 * 返回是否真的写入（`false` 表示 verdict 不需要通知，或写入失败已吞掉）。
 */
export function notifyPolicyFileTampered(input: TamperNotificationInput): boolean {
  const { verdict } = input;
  if (verdict.kind !== 'agent-tamper') {
    return false;
  }

  const fileName = verdict.fileName;
  const path = shortenPath(input.workspaceRoot);
  const title = `审批规则已被降级 · ${fileName}`;
  const body = [
    `检测到工作区策略文件被改写：`,
    `${path}/${fileName}`,
    '',
    `改动前的指纹：${verdict.previousSha256.slice(0, 12)}…`,
    `改动后的指纹：${verdict.currentSha256.slice(0, 12)}…`,
    '',
    // 关键：说明「谁改的」和「现在会怎样」。这两句决定了用户要不要采取行动。
    `审计日志显示改动来自 agent 的工具调用，不是你在设置页保存的。`,
    `为避免提权，该工作区的永久允许规则已全部降级为「每次询问」。`,
    `如果你认可当前内容，请到设置 → 权限规则重新保存一次（会解除降级）；否则请把文件改回去。`,
    formatEvidence(verdict),
  ].join('\n');

  try {
    createNotification({
      body,
      dedupeKey: buildPolicyTamperedDedupeKey(input.workspaceRoot),
      eventType: POLICY_TAMPERED_NOTIFICATION_EVENT_TYPE,
      id: randomUUID(),
      // 必须显式指定：`resolveNotificationKind` 对未登记事件返回 `informational`，
      // 而这条是需要用户动手的（重新保存规则才能解除降级），漏传就进不了红点。
      kind: 'actionable',
      sessionId: input.sessionId ?? null,
      title,
      userId: input.userId,
    });
    return true;
  } catch (error) {
    // 跑在权限判定热路径上：通知失败绝不能让工具调用失败。
    logGatewayWarn(
      `[policy-tamper-notification] 投递策略篡改提醒失败（workspace=${input.workspaceRoot}）：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}
