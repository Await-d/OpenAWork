import type { OrchestrationDepth } from './orchestration-depth.js';
import type { UpstreamErrorUserDescription } from '../../provider/retry-classify.js';
import {
  appendSessionMessageV2,
  getSessionMessageByRequestId,
} from '../../message/message-v2-adapter.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';

// ─── 内部：写 reception 端的 assistant ack 消息 ─────────────────────────────

export const FALLBACK_ACK_DEFERRED_ACTIVE_HANDOFF =
  '收到。当前已有任务在后台执行中，这条消息已记录；等当前任务收尾后我会自动继续处理，不需要你重复发送。';
export const FALLBACK_ACK_ALREADY_RUNNING =
  '收到。当前任务已经在后台运行中，无需重复触发；完成后会自动通知你。';
export const FALLBACK_ACK_ORCHESTRATION_IN_FLIGHT =
  '收到。上一条消息正在处理中，这条消息已记录，稍后会自动继续处理。';
export const FALLBACK_ACK_CANCELLED_ACTIVE_HANDOFF = '已停止当前正在执行的团队任务。';
export const FALLBACK_ACK_NO_ACTIVE_TEAM_WORK = '当前没有正在执行的团队任务。';
export const FALLBACK_ACK_NO_LLM = '收到。当前没有可用的辅助 LLM 配置，无法自动派发，请稍后重试。';
export const FALLBACK_ACK_LLM_FAILED = '收到，但团队暂时没能接管这条需求：意图改写调用失败。';

/**
 * 路由 LLM 调用失败时写给用户的提示。
 *
 * 与「意图不明确」区分开：路由模型超时 / 鉴权失败 / 限流时，团队并没有真正
 * 判断用户意图，不能回一句「我需要更多信息」把责任推给用户。写成前端
 * `parseTeamRuntimeNotice` 可识别的结构化提示（标题 + 原因 + 下一步 + 技术详情）。
 */
export function describeRouterFailure(error: string): string {
  const normalized = error.trim();
  if (normalized.length === 0) return '路由模型暂时不可用';
  if (/timeout|timed out|abort/i.test(normalized)) return '路由模型响应超时（8 秒）';
  if (/格式不匹配/.test(normalized)) return '路由模型返回格式异常';
  if (/401|403|unauthorized|forbidden|api[\s_-]*key|auth/i.test(normalized)) {
    return '路由模型鉴权失败，请检查 API Key 与权限配置';
  }
  if (/429|rate[\s_-]*limit|quota|insufficient/i.test(normalized)) {
    return '路由模型请求被限流或配额不足';
  }
  return '路由模型调用失败，请检查模型配置与网络';
}

export function buildRouterFailureAck(error: string): string {
  return [
    '⚠️ 团队暂时没能接管这条需求：意图路由调用失败。',
    '',
    `**原因**：${describeRouterFailure(error)}`,
    '**下一步**：请稍后重试，或检查模型配置 / 网络 / 配额后重新发送。',
    '',
    `_技术详情：${error}_`,
  ].join('\n');
}

/**
 * 意图改写失败时的 ack：必须带真实原因 + 涉及模型 + 上游地址，并区分「重试有效 /
 * 无效」。不要退化成一句「请稍后重试」——对 401/403 这类配置类错误那是误导。
 */
export function buildLlmFailureAck(input: {
  description: UpstreamErrorUserDescription;
  model: string;
  providerType?: string;
  apiBaseUrl: string;
}): string {
  const modelLabel = input.providerType
    ? `\`${input.model}\`（${input.providerType}）`
    : `\`${input.model}\``;
  const lines = [
    FALLBACK_ACK_LLM_FAILED,
    '',
    input.description.message,
    '',
    `_涉及模型：${modelLabel} @ ${describeUpstreamHost(input.apiBaseUrl)} · 重试是否有效：${
      input.description.retryable ? '是' : '否（需先修复配置）'
    }_`,
  ];
  return lines.join('\n');
}

/** 只暴露上游主机名（不泄漏路径与查询串），便于用户核对是哪家平台出的问题。 */
export function describeUpstreamHost(apiBaseUrl: string): string {
  try {
    return new URL(apiBaseUrl).host;
  } catch {
    return apiBaseUrl;
  }
}

export function buildSuccessAck(input: {
  rewrittenIntent: string;
  recommendedRole: string;
  recommendedNextStep: string;
  handoffId: string;
  orchestrationDepth?: OrchestrationDepth;
  executionFastPath?: boolean;
  supersededPreviousWork?: boolean;
}): string {
  return [
    '已收到你的需求，团队开始接管。',
    '',
    ...(input.supersededPreviousWork
      ? ['**已中止上一轮任务**：将按本次新要求重新规划与执行。', '']
      : []),
    ...(input.executionFastPath
      ? [
          '**执行方式**：执行型直达路径（跳过三段 spec/plan/tasks LLM 规划生成，直接交给执行层执行并验证）。',
          '',
        ]
      : []),
    ...(input.orchestrationDepth ? [describeOrchestrationDepth(input.orchestrationDepth), ''] : []),
    `**改写后的意图**：${input.rewrittenIntent}`,
    `**推荐起点角色**：${input.recommendedRole}`,
    `**下一步**：${input.recommendedNextStep}`,
    '',
    `_派发记录：handoff \`${input.handoffId.slice(0, 8)}\`_`,
  ].join('\n');
}

/**
 * T-17 深度可见：让用户知道本次按哪个深度执行、以及如何升级。
 * L1 走的是另一条快车道文案（见 buildFastLaneAck）。
 */
export function describeOrchestrationDepth(depth: OrchestrationDepth): string {
  const label: Record<OrchestrationDepth, string> = {
    L0: 'L0（只读回答）',
    L1: 'L1（小改动直接执行）',
    L2: 'L2（同模块改动）',
    L3: 'L3（跨模块 / 高风险改动）',
  };
  return `**编排深度**：本次按 ${label[depth]} 执行。如需完整流程（规划 + 派发 + 双评审），回复「升级为完整流程」即可。`;
}

/** L1 快车道的可见说明：明确没有创建规划与派发，并给出升级入口。 */
export function buildFastLaneAck(): string {
  return [
    '**编排深度**：本次按 L1（小改动直接执行）处理，未创建规划与派发。',
    '',
    '如需完整流程（规划 + 派发 + 双评审），回复「升级为完整流程」即可。',
  ].join('\n');
}

export function writeAck(userId: string, sessionId: string, text: string): void {
  try {
    appendSessionMessageV2({
      sessionId,
      userId,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text }],
    });
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 写 ack 消息失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** 写一条带稳定请求键的 ack；同一 inbound 反复 defer/确认时只落一次。 */
export function writeAckOnce(
  userId: string,
  sessionId: string,
  text: string,
  clientRequestId: string,
): void {
  try {
    const existing = getSessionMessageByRequestId({
      sessionId,
      userId,
      clientRequestId,
      role: 'assistant',
    });
    if (existing) {
      return;
    }
    appendSessionMessageV2({
      sessionId,
      userId,
      role: 'assistant',
      agentId: 'interaction-agent',
      content: [{ type: 'text', text }],
      clientRequestId,
    });
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 写幂等 ack 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
