import { catalogModelSupportsThinking } from '@openAwork/agent-core';
import type { CreatedSessionModelConfig } from '@openAwork/shared';
import { getCatalog } from '../provider/provider-catalog.js';
import type { validateSessionMetadataPatch } from './session-workspace-metadata.js';
import { readUserChatThinkingSettings } from '../user/user-thinking-defaults.js';
import { clampReasoningEffortForModel } from '../v2-runtime/upstream/provider-options.js';

type SessionMetadataPatch = Extract<
  ReturnType<typeof validateSessionMetadataPatch>,
  { success: true }
>['data'];

export async function resolveCreatedSessionModelConfig(
  userId: string,
  metadata: SessionMetadataPatch,
  options: { useDefaultModel: boolean; useDefaultThinking: boolean },
): Promise<CreatedSessionModelConfig | undefined> {
  const { providers, activeSelection } = await getCatalog(userId);
  const clientProvider = providers.find(
    (provider) => provider.enabled && provider.id === metadata.providerId,
  );
  const clientModel = clientProvider?.defaultModels.find(
    (item) => item.id === metadata.modelId && item.enabled,
  );
  // 客户端上报的选型必须优先于全局默认：它代表用户在输入框里**看到并认可**的那个
  // 模型（前端用的是 `resolveEffectiveChatModelSelection`，与输入框同一份解析）。
  // 用 `activeSelection.chat` 覆盖它就会得到「界面显示 A、首条消息用 B」，而 B 可能
  // 压根没配凭据 —— 用户看到的就是「新对话第一条必报错，重选一次模型才好」。
  //
  // 两档判定强度不同，不要合并：
  // - 手选（`useDefaultModel === false`）：provider enabled + 有 modelId 即可，允许
  //   catalog 未收录（与 stream 路由的显式选择口径一致）；
  // - 未手选（`useDefaultModel === true`）：客户端值是目录解析的结果，provider 与
  //   model 都必须在目录里成立；不成立说明目录已变，退回全局默认重新解析。
  const useManualModel = !options.useDefaultModel && Boolean(clientProvider && metadata.modelId);
  const useClientBinding = useManualModel || Boolean(clientProvider && clientModel);
  const provider = useClientBinding
    ? clientProvider
    : providers.find((item) => item.enabled && item.id === activeSelection.chat.providerId);
  const modelId = useClientBinding ? metadata.modelId : activeSelection.chat.modelId;
  if (!provider || !modelId) return undefined;
  const model = provider.defaultModels.find((item) => item.id === modelId);
  if (!useClientBinding && !model?.enabled) return undefined;

  const savedThinking = readUserChatThinkingSettings(userId);
  const requestedEnabled = options.useDefaultThinking
    ? savedThinking.enabled
    : (metadata.thinkingEnabled ?? savedThinking.enabled);
  const requestedEffort = options.useDefaultThinking
    ? savedThinking.effort
    : (metadata.reasoningEffort ?? savedThinking.effort);
  const supportsThinking =
    model?.supportsThinking === true || catalogModelSupportsThinking(provider.type, modelId);
  const modelLabel = model?.label ?? (useManualModel ? metadata.modelLabel : undefined);
  return {
    providerId: provider.id,
    modelId,
    ...(modelLabel ? { modelLabel } : {}),
    thinkingEnabled: supportsThinking && requestedEnabled,
    ...(supportsThinking && {
      reasoningEffort: clampReasoningEffortForModel(
        modelId,
        requestedEffort,
        model?.reasoningOptions,
      ),
    }),
  };
}
