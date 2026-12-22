import { resolveChannelPersonaSystemPrompt } from '../channels/channel-persona-prompt.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { resolveModelRoute, resolveModelRouteFromProvider } from '../provider/model-router.js';
import type { ModelRequest, ModelRouteConfig } from '../provider/model-router.js';
import { getProviderForSelection } from '../provider/provider-catalog.js';
import { loadGlobalUpstreamPrefixRules } from '../provider/upstream-prefix-rules-store.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import {
  normalizeRequestedProviderId,
  resolveStreamAgentSelection,
} from './stream-agent-resolution.js';
import type { StreamAgentSelection } from './stream-agent-resolution.js';
import { loadSessionContext, parseSessionProviderSelection } from './stream-auth.js';
import { TeamModelBindingUnavailableError } from './stream-error-handler.js';

type RouteRequest = Omit<ModelRequest, 'model'> & {
  model?: string;
  agentId?: string;
  providerId?: string;
  thinkingEnabled?: boolean;
  reasoningEffort?: string;
};

type ResolvedStreamModelRoute = ModelRouteConfig & StreamAgentSelection;

export function isTeamRoleLayer(value: string | null | undefined): boolean {
  return (
    value === 'reception' ||
    value === 'pm1' ||
    value === 'pm2' ||
    value === 'executor' ||
    value === 'reviewer'
  );
}

export function hasTeamDefinition(metadataJson: string): boolean {
  const metadata = parseSessionMetadataJson(metadataJson);
  const teamDefinition = metadata['teamDefinition'];
  return typeof teamDefinition === 'object' && teamDefinition !== null;
}

function normalizeRequestedModelId(modelId: string | undefined): string | undefined {
  if (!modelId || modelId === 'default') {
    return undefined;
  }

  return modelId;
}

export async function resolveStreamModelRoute(input: {
  metadataJson: string;
  requestData: RouteRequest;
  roleLayer?: string | null;
  userId: string;
  preserveSessionBinding?: boolean;
}): Promise<ResolvedStreamModelRoute> {
  const sessionSelection = parseSessionProviderSelection(input.metadataJson);
  const agentSelection = await resolveStreamAgentSelection({
    requestedAgentId: input.requestData.agentId,
    sessionAgentId: sessionSelection.agentId,
    userId: input.userId,
  });
  const requestedProviderId = normalizeRequestedProviderId(input.requestData.providerId);
  const requestedModelId = normalizeRequestedModelId(input.requestData.model);
  // 渠道会话没有 Agent 绑定，角色提示词来自渠道人设 SOUL（未绑定时是内置默认
  // 人设）。放在 systemPrompt 的最后一级：显式请求 / Agent / 会话绑定仍然优先。
  const channelPersonaSystemPrompt =
    resolveChannelPersonaSystemPrompt(input.metadataJson) ?? undefined;
  const hasAuthoritativeTeamModel =
    (isTeamRoleLayer(input.roleLayer) || hasTeamDefinition(input.metadataJson)) &&
    Boolean(sessionSelection.providerId && sessionSelection.modelId);
  const resolvedRequestData: RouteRequest = {
    ...input.requestData,
    model:
      hasAuthoritativeTeamModel && sessionSelection.modelId
        ? sessionSelection.modelId
        : (requestedModelId ??
          agentSelection.modelId ??
          sessionSelection.modelId ??
          input.requestData.model),
    providerId:
      hasAuthoritativeTeamModel && sessionSelection.providerId
        ? sessionSelection.providerId
        : (requestedProviderId ?? agentSelection.providerId ?? sessionSelection.providerId),
    variant:
      hasAuthoritativeTeamModel && sessionSelection.variant
        ? sessionSelection.variant
        : (input.requestData.variant ?? agentSelection.variant ?? sessionSelection.variant),
    systemPrompt:
      sessionSelection.delegatedSystemPrompt ??
      input.requestData.systemPrompt ??
      agentSelection.systemPrompt ??
      sessionSelection.systemPrompt ??
      channelPersonaSystemPrompt,
    // 团队模板思考模式配置：当 session metadata 中显式设置了 thinking 字段时，
    // 覆盖请求中的默认值（模板优先于全局默认）。
    thinkingEnabled:
      hasAuthoritativeTeamModel && sessionSelection.thinkingEnabled !== undefined
        ? sessionSelection.thinkingEnabled
        : input.requestData.thinkingEnabled,
    reasoningEffort:
      hasAuthoritativeTeamModel && sessionSelection.reasoningEffort
        ? sessionSelection.reasoningEffort
        : input.requestData.reasoningEffort,
  };
  const hasExplicitRequestSelection =
    requestedProviderId !== undefined && requestedModelId !== undefined;
  const requireBoundProvider =
    hasAuthoritativeTeamModel ||
    (input.preserveSessionBinding === true && Boolean(requestedProviderId && requestedModelId));

  /**
   * 会话级上下文挡位优先于模型级配置。
   *
   * 「上下文长度」的作用域是**会话**：模型级 `contextWindowOverride`
   * （`user_settings.providers`）只是该用户下所有会话共享的默认值，会话
   * metadata 里一旦写了 `contextWindowOverride`，本轮就必须用它。
   * 未写时保持模型级 / preset 的既有行为。
   */
  const sessionContextWindowOverride = sessionSelection.contextWindowOverride;
  const withSessionContextWindowOverride = <T extends { contextWindowOverride?: number }>(
    route: T,
  ): T =>
    sessionContextWindowOverride === undefined
      ? route
      : { ...route, contextWindowOverride: sessionContextWindowOverride };
  const providerConfig = await getProviderForSelection(
    input.userId,
    {
      providerId: resolvedRequestData.providerId,
      modelId: resolvedRequestData.model,
    },
    {
      fallbackToChat: !requireBoundProvider,
      honorRequestedModel: !hasAuthoritativeTeamModel && hasExplicitRequestSelection,
    },
  );

  if (providerConfig) {
    // 未显式指定 maxTokens 时不注入任何额度：`undefined` 会一路传到协议层，
    // 请求体里不含 `max_tokens` / `max_output_tokens`，由上游按模型自身默认
    // 上限决定（对齐 opencode 的 `generation.maxTokens === undefined`）。
    // 显式请求值与模型 / Provider 级 `requestOverrides.maxTokens` 原样生效。
    const route = resolveModelRouteFromProvider(
      providerConfig.provider,
      providerConfig.modelId,
      resolvedRequestData,
      { globalUpstreamPrefixRules: loadGlobalUpstreamPrefixRules(input.userId) },
    );
    return {
      ...agentSelection,
      ...withSessionContextWindowOverride(route),
    };
  }

  if (requireBoundProvider) {
    throw new TeamModelBindingUnavailableError();
  }

  const route = resolveModelRoute(
    {
      ...resolvedRequestData,
      model: resolvedRequestData.model ?? 'default',
    },
    { globalUpstreamPrefixRules: loadGlobalUpstreamPrefixRules(input.userId) },
  );
  return {
    ...agentSelection,
    ...withSessionContextWindowOverride(route),
  };
}

/** Resolve the same route as an ordinary turn sent without request-level overrides. */
export async function resolveSessionCompactionRoute(
  sessionId: string,
  userId: string,
): Promise<ModelRouteConfig | null> {
  const session = loadSessionContext(sessionId, userId);
  if (!session) return null;
  const { modelId, providerId, variant } = parseSessionProviderSelection(session.metadataJson);
  try {
    return await resolveStreamModelRoute({
      ...session,
      userId,
      preserveSessionBinding: true,
      requestData: { model: modelId ?? 'default', providerId, variant, temperature: 1 },
    });
  } catch (error) {
    // An unavailable session binding must not silently send history to another model.
    logGatewayWarn('session compaction route unavailable', error);
    return null;
  }
}
