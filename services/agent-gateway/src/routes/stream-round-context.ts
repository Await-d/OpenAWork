/**
 * stream-round-context.ts — 「一轮」的 skill 上下文 / 工具面 / 思考档位组装（单一真源）
 *
 * 背景：同一个回合有两条执行入口——
 *   - `routes/stream.ts`：正常用户轮 / 唤醒轮；
 *   - `routes/stream-runtime.ts`：审批续跑、回答续跑、后台派遣续跑。
 *
 * 两条入口此前各自实现了一遍「本轮工具面 + pinned skills + 思考档位」的组装，并且
 * 已经漂移出四类差异。任何一处差异都意味着**同一个会话在相邻两次请求里拿到不同的
 * `tools` / stable system 字节**，上游 prompt-cache 前缀随之整段失效——现场表现就是
 * 「点一次批准之后 fresh input 暴涨、缓存命中率归零」，而且不会有任何测试失败。
 *
 * 收口前的实际漂移（均为「正常轮有、续跑轮没有」）：
 *   1. flat MCP 展开只对 team 层生效 → 普通 chat 会话审批续跑后工具面回退成
 *      `mcp_list_tools` / `mcp_call`，同时 `flatMcpToolsEnabled` 从 true 翻成 false，
 *      连 stable system 里的 websearch 路由段一起变；
 *   2. `getEnabledTools` 未传 `effectiveSkills` → `Skill` 工具描述丢失会话内技能清单；
 *   3. 未投影 `pinnedSkillsPrompt` → stable 段少一整块；
 *   4. 未加载工作区动态工具（`loadDynamicToolsForWorkspace`）；
 *   5. 思考档位没有「请求 → 会话 metadata → 用户默认」三级回退 → stable 段里的
 *      `thinkingLanguagePrompt` 槽位在审批前后翻转；
 *   6. `resolveSessionMcpPolicyForSession` 返回 undefined 时，一条入口当「不过滤」
 *      用、另一条当「空白名单」用。
 *
 * 因此把这些组装收口到本模块，两条入口只负责提供会话事实。**新增执行入口时必须复用
 * 这里**，不要复制一份。
 *
 * 依赖方向：只依赖叶子模块（mcp / skill / tools / session / 纯函数），
 * **不得 import `./stream.js`**——否则 `stream.ts → 本模块 → stream.ts` 成环
 *（与 `stream-prompt-assembly.ts` 的约束同源）。
 */

import type { DialogueMode } from '@openAwork/shared';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { buildFlatMcpToolDefinitions } from '../mcp/mcp-flat-tool-defs.js';
import {
  filterDisabledBuiltinMcpGatewayTools,
  listMcpToolsForSession,
} from '../mcp/mcp-runtime.js';
import { resolveSessionMcpPolicyForSession } from '../mcp/workspace-mcp-defaults.js';
import { isFlatMcpToolsDisabled } from '../mcp/mcp-tool-naming.js';
import {
  isChannelManagedSessionMetadata,
  type SessionRuntimePolicy,
} from '../session/session-runtime-policy.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import { resolveSessionWorkspacePath } from '../session/session-workspace-resolution.js';
import {
  resolveEffectiveThinkingSelection,
  withUserDefaultThinkingFallback,
  type EffectiveThinkingSelection,
} from '../session/session-route-selection.js';
import {
  filterEnabledGatewayToolsForDialogueMode,
  filterEnabledGatewayToolsForSession,
} from '../session/session-tool-visibility.js';
import { readSessionExtensionRevision } from '../session-extension/session-extension-store.js';
import { writeToolInvokeAllowlist } from '../session/tool-invoke-allowlist.js';
import { getEffectiveSkillsFromSessionContext } from '../skill/skill-selection-context.js';
import type { EffectiveSkill } from '../skill/skill-selection.js';
import {
  applyPinnedSnapshot,
  buildPinnedSkillsPromptSection,
  shouldRecapturePinnedSnapshot,
  snapshotFromEffective,
  type PinnedSkillsSnapshot,
} from '../skill/pinned-skills-prompt.js';
import {
  buildDynamicGatewayToolDefinitions,
  type DynamicToolEntry,
} from '../tools/dynamic-tool-loader.js';
import {
  applyTeamLayerToolGate,
  isTeamRoleLayer,
} from '../handoff/capability/apply-team-layer-tools.js';
import {
  buildFoldedToolSurface,
  isToolFoldingEnabled,
  TOOL_INVOKE_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
} from '../tools/tool-folding.js';
import type { GatewayToolDefinition } from '../tools/tool-definitions.js';
import { hasTeamDefinition } from './stream-model-route.js';
import { parseSessionProviderSelection } from './stream-auth.js';
import { resolveUserDefaultThinkingForChat } from '../user/user-thinking-defaults.js';

// ---------------------------------------------------------------------------
// 1. 技能上下文（effective skills + pinned skills 投影）
// ---------------------------------------------------------------------------

export interface RoundSkillContext {
  /**
   * 本轮生效的技能集合。
   *
   * 同时决定两处字节：`Skill` 工具描述（`getEnabledTools` 的入参）与 pinned 投影。
   * 少传一次就会让「工具定义 + 全部 system 段」的缓存前缀在两条入口之间不一致。
   */
  readonly effectiveSkills: EffectiveSkill[];
  /** 已投影为 stable system 槽位的 pinned 技能段；未启用 / 无内容时为 null 或空串。 */
  readonly pinnedSkillsPrompt: string | null;
}

/**
 * 解析本轮的技能上下文，并在需要时回写 `sessions.metadata.pinnedSkillsSnapshot`。
 *
 * 快照语义（PR3）：会话第一次渲染时捕获 pinned 清单并落库，此后所有轮次、所有入口
 * 都读同一份——会话中途改 pinned 只对新会话生效。因此这里必须由**所有**执行入口调用，
 * 否则「另一条入口不写快照」会让 pinned 段在两条入口之间跳动。
 */
export function resolveRoundSkillContext(input: {
  readonly userId: string;
  readonly sessionId: string;
  readonly metadataJson: string;
  readonly sessionMeta: Record<string, unknown>;
  readonly includePinnedSkillsPrompt: boolean;
}): RoundSkillContext {
  const effectiveSkills = getEffectiveSkillsFromSessionContext({
    userId: input.userId,
    sessionId: input.sessionId,
    metadataJson: input.metadataJson,
  });

  if (!input.includePinnedSkillsPrompt) {
    return { effectiveSkills, pinnedSkillsPrompt: '' };
  }

  let pinnedSnapshot: PinnedSkillsSnapshot | null =
    (input.sessionMeta['pinnedSkillsSnapshot'] as PinnedSkillsSnapshot | undefined) ?? null;
  const extensionRevision = readSessionExtensionRevision(input.sessionId);
  if (shouldRecapturePinnedSnapshot(pinnedSnapshot, extensionRevision)) {
    const captured = snapshotFromEffective(effectiveSkills);
    captured.extensionRevision = extensionRevision;
    pinnedSnapshot = captured;
    // 落库是**无条件**的（空清单也写）：`applyPinnedSnapshot` 把空快照读作
    // 「本会话开始时没有 pinned」，从而抑制会话中途新 pin 的技能泄漏进来。
    // 先重读整行，避免覆盖 read / write 之间发生的其它 metadata 变更。
    const sessionRowForSnapshot = sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
      [input.sessionId, input.userId],
    );
    const currentMetadata = sessionRowForSnapshot
      ? parseSessionMetadataJson(sessionRowForSnapshot.metadata_json)
      : {};
    currentMetadata['pinnedSkillsSnapshot'] = captured;
    sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ? AND user_id = ?', [
      JSON.stringify(currentMetadata),
      input.sessionId,
      input.userId,
    ]);
  }

  return {
    effectiveSkills,
    pinnedSkillsPrompt: buildPinnedSkillsPromptSection(
      applyPinnedSnapshot(effectiveSkills, pinnedSnapshot),
    ).section,
  };
}

// ---------------------------------------------------------------------------
// 2. 工具面（flat MCP → 会话/模式过滤 → team 门控 → 折叠 → allowlist）
// ---------------------------------------------------------------------------

export interface StreamToolSurfaceInput {
  readonly userId: string;
  readonly sessionId: string;
  readonly metadataJson: string;
  readonly sessionMeta: Record<string, unknown>;
  /** 团队角色层（`resolveTeamSessionRoleLayer` 的结果；普通 chat 为 null）。 */
  readonly roleLayer: string | null;
  readonly runtimePolicy: SessionRuntimePolicy;
  readonly dialogueMode?: DialogueMode;
  /**
   * 已按 websearch / 插件归属 / 模型能力过滤过的基础工具。
   *
   * 由调用方用 `getEnabledTools(...)` 构建：`getEnabledTools` 住在 `stream.ts` 里，
   * 本模块反向 import 会成环，所以只接收成品。
   */
  readonly baseTools: readonly GatewayToolDefinition[];
  readonly dynamicToolDefs: readonly DynamicToolEntry[];
  readonly deferToolLoading: boolean;
}

export interface StreamToolSurface {
  /** 本轮实际下发给模型的工具声明（折叠会话只含直连工具）。 */
  readonly enabledTools: GatewayToolDefinition[];
  /** 本轮模型可见的全部工具名（直连 + 折叠），用于 allowlist 与提示词投影。 */
  readonly visibleToolNames: string[];
  /**
   * flat MCP 模式是否开启。
   *
   * 注意语义是「模式开启」而不是「真的产出了 flat 工具」：stable system 里的
   * websearch 路由段按它选择 `mcp__server__tool` 还是 `mcp_call` 口径，必须与
   * 工具面同源，不能按「本轮有几条 flat 定义」判定。
   */
  readonly flatMcpToolsEnabled: boolean;
  /** 工具折叠目录（仅折叠启用时非空）。 */
  readonly toolCatalogPrompt: string;
}

/**
 * 组装本轮工具面。
 *
 * 顺序即不变量：flat 展开 → 会话可见性 → 对话模式白名单 → 内置 MCP 开关 → 团队层门控
 * → deferLoading 标记 → 折叠 → allowlist 刷新。任何一步换位都会让「模型看到的工具名」
 * 与「沙箱允许调用的工具名」错配。
 */
export async function assembleStreamToolSurface(
  input: StreamToolSurfaceInput,
): Promise<StreamToolSurface> {
  const flatMcpToolsEnabled =
    !isFlatMcpToolsDisabled() && input.runtimePolicy.includeFlatMcpToolDefinitions;

  let flatMcpDefs: GatewayToolDefinition[] = [];
  if (flatMcpToolsEnabled) {
    try {
      const isTeamSession = isTeamRoleLayer(input.roleLayer);
      // 未显式声明白名单时回落到「本工作区默认白名单」+「MCP 工作区可用范围」，
      // 两者都只是可见面过滤，不改变 server 归属 / 凭据 / 连接池键。
      //
      // `undefined` 与 `[]` 语义**不同**：undefined = 不过滤（沿用会话已有 MCP），
      // `[]` = 只保留内置 MCP。两条入口曾分别按这两种语义实现，普通 chat 会话在
      // 审批续跑后就少掉全部用户 MCP 工具。
      const mcpPolicy = resolveSessionMcpPolicyForSession({
        explicit: input.sessionMeta['requestedMcpServers'],
        isTeamSession,
        userId: input.userId,
        resolveWorkspaceRoot: () =>
          resolveSessionWorkspacePath({
            metadataJson: input.metadataJson,
            sessionId: input.sessionId,
            userId: input.userId,
          }),
      });
      const mcpFilter =
        mcpPolicy.allowedServerIds === undefined && mcpPolicy.deniedServerIds === undefined
          ? undefined
          : {
              ...(mcpPolicy.allowedServerIds !== undefined
                ? { allowedServerIds: mcpPolicy.allowedServerIds }
                : {}),
              ...(mcpPolicy.deniedServerIds !== undefined
                ? { deniedServerIds: mcpPolicy.deniedServerIds }
                : {}),
            };
      const catalogs = await listMcpToolsForSession(input.sessionId, mcpFilter);
      flatMcpDefs = buildFlatMcpToolDefinitions(catalogs).definitions;
    } catch (error) {
      // MCP 抖动绝不能阻塞对话轮：退化成「本轮看不到这些 MCP 工具」。
      logGatewayWarn(
        `[stream] Failed to build flat MCP tool defs: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // flat 模式下隐藏旧的两步包装工具，让模型只看到唯一入口（同时缩小提示词、
  // 稳定缓存前缀）。沙箱两条执行路径都保留，历史里已有的 `mcp_call` 调用仍可重放。
  const baseToolsForTurn = flatMcpToolsEnabled
    ? input.baseTools.filter(
        (tool) => tool.function.name !== 'mcp_list_tools' && tool.function.name !== 'mcp_call',
      )
    : [...input.baseTools];

  const allTools: GatewayToolDefinition[] = [
    ...baseToolsForTurn,
    ...flatMcpDefs,
    ...(input.dynamicToolDefs.length > 0
      ? buildDynamicGatewayToolDefinitions([...input.dynamicToolDefs])
      : []),
  ];

  const filteredTools = filterEnabledGatewayToolsForDialogueMode(
    filterEnabledGatewayToolsForSession(allTools, input.metadataJson),
    input.dialogueMode,
  );
  const builtinMcpFilteredTools = filterDisabledBuiltinMcpGatewayTools(
    input.sessionId,
    filteredTools,
  );
  const layerFilteredTools = await applyTeamLayerToolGate({
    roleLayer: input.roleLayer,
    metadataJson: input.metadataJson,
    filteredTools: builtinMcpFilteredTools,
  });
  const baseToolsForRound: GatewayToolDefinition[] = input.deferToolLoading
    ? layerFilteredTools.map((tool) => ({
        ...tool,
        function: { ...tool.function, deferLoading: true },
      }))
    : layerFilteredTools;

  // 工具折叠（对齐参考库 Code Mode 目录的模型可见面预算）：普通 chat 会话启用；
  // team / 渠道会话沿用完整工具面（它们有各自显式的工具清单与层级门控）。
  const foldedSurface =
    isToolFoldingEnabled() &&
    input.roleLayer === null &&
    !isChannelManagedSessionMetadata(input.sessionMeta)
      ? buildFoldedToolSurface(baseToolsForRound)
      : undefined;

  const enabledTools = foldedSurface
    ? foldedSurface.directTools
    : baseToolsForRound.filter(
        (tool) =>
          tool.function.name !== TOOL_INVOKE_TOOL_NAME &&
          tool.function.name !== TOOL_SEARCH_TOOL_NAME,
      );
  // 无论是否折叠都刷新 allowlist：名单始终等于「本轮实际可见工具名」，防止会话在
  // chat ↔ team / channel 之间切换后残留过宽名单被 tool_invoke 越权。
  const visibleToolNames = foldedSurface
    ? foldedSurface.visibleNames
    : enabledTools.map((tool) => tool.function.name);
  writeToolInvokeAllowlist(input.sessionId, input.userId, visibleToolNames);

  return {
    enabledTools,
    visibleToolNames,
    flatMcpToolsEnabled,
    toolCatalogPrompt: foldedSurface?.catalogPrompt ?? '',
  };
}

// ---------------------------------------------------------------------------
// 3. 思考档位（请求 → 会话 metadata → 用户默认）
// ---------------------------------------------------------------------------

/**
 * 解析本轮生效的思考档位（只读），与 `routes/stream.ts` 正常轮同源。
 *
 * 为什么续跑轮也必须走这里：`thinkingLanguagePrompt` 是 stable system 的一个槽位，
 * 一旦审批续跑解析出不同的档位，这个槽位就在两轮之间翻转，整段前缀失效。
 *
 * **不写回会话 metadata**：正常用户轮的落库由 `routes/stream.ts` 自己调
 * `persistSessionRouteSelection` 完成；审批续跑 / 后台派遣不是用户轮，只读不写，
 * 否则会把用户默认值或旧档位固化成会话选择。
 */
export function resolveRoundThinkingSelection(input: {
  readonly userId: string;
  readonly metadataJson: string;
  readonly roleLayer: string | null;
  readonly requestData: { thinkingEnabled?: boolean; reasoningEffort?: string };
}): EffectiveThinkingSelection {
  const sessionSelection = parseSessionProviderSelection(input.metadataJson);
  const hasAuthoritativeTeamModel =
    (isTeamRoleLayer(input.roleLayer) || hasTeamDefinition(input.metadataJson)) &&
    Boolean(sessionSelection.providerId && sessionSelection.modelId);

  const sessionThinking = resolveEffectiveThinkingSelection({
    ...(input.requestData.thinkingEnabled !== undefined
      ? { requestDataThinkingEnabled: input.requestData.thinkingEnabled }
      : {}),
    ...(input.requestData.reasoningEffort !== undefined
      ? { requestDataReasoningEffort: input.requestData.reasoningEffort }
      : {}),
    ...(sessionSelection.thinkingEnabled !== undefined
      ? { sessionThinkingEnabled: sessionSelection.thinkingEnabled }
      : {}),
    ...(sessionSelection.reasoningEffort !== undefined
      ? { sessionReasoningEffort: sessionSelection.reasoningEffort }
      : {}),
    hasAuthoritativeTeamModel,
  });

  // 第 4 级兜底：用户默认思考。通道 / cron 由网关自造 requestData，不带 thinking 字段，
  // 会话 metadata 里也没有该键；缺了这一层，这些轮次的思考永远收不到。
  const needsDefaultThinkingFallback =
    sessionThinking.thinkingEnabled === undefined || sessionThinking.reasoningEffort === undefined;
  const effectiveThinking = needsDefaultThinkingFallback
    ? withUserDefaultThinkingFallback(
        sessionThinking,
        resolveUserDefaultThinkingForChat(input.userId),
      )
    : sessionThinking;

  return effectiveThinking;
}
