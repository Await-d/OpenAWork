import type {
  FileDiffContent,
  InputImageContent,
  ToolCallObservabilityAnnotation,
} from './message-schema.js';
import type { UserInputFileMeta } from './user-input-file-reference.js';

export type * from './dispatch.js';

export type {
  TeamInitPhase,
  TeamInitProjectKind,
  TeamInitStepKey,
  TeamInitStepStatus,
  TeamInitStep,
  TeamInitLayerBinding,
  TeamInitBindings,
  TeamInitState,
} from './team-init.js';
export {
  TEAM_INIT_STATE_VERSION,
  TEAM_INIT_STEP_ORDER,
  isTeamInitFinished,
  deriveTeamInitPhase,
} from './team-init.js';

export type {
  AssistantReasoningBlockTiming,
  AssistantTracePart,
  AssistantTracePayload,
  AssistantTraceReasoningPart,
  AssistantTraceTextPart,
  AssistantTraceToolCall,
  AssistantTraceToolPart,
} from './assistant-trace.js';
export type { UpdateChannel, GitHubProxy } from './release-endpoints.js';
export {
  DESKTOP_PREVIEW_LATEST_TAG,
  GITHUB_PROXIES,
  LEGACY_PROXY_PREFIXES,
  normalizeUpdateChannel,
  OPENAWORK_GITHUB_REPO,
  primaryLatestJsonForChannel,
  RELEASE_ENDPOINTS,
  updaterJsonEndpointsForChannel,
} from './release-endpoints.js';
export {
  contentFromAssistantTraceParts,
  createAssistantTraceContent,
  parseAssistantTraceContent,
  partsFromAssistantTrace,
  readAssistantTracePayloadFromParts,
} from './assistant-trace.js';
export type { ActivityCategory, ActivityCounts, ActivityToolLike } from './activity-counts.js';
export {
  classifyActivityCategory,
  countActivitySources,
  formatActivityStatsText,
} from './activity-counts.js';
export {
  parseSyntheticNotice,
  /**
   * @deprecated 用 `parseSyntheticNotice`：旧函数只认 `source: 'subagent'`，
   * 会把定时任务结果投递（`source: 'cron'`）静默丢弃。
   */
  parseSubagentNotice,
  stripSubagentTruncationMarker,
  SUBAGENT_NOTICE_DEFAULT_AGENT,
} from './subagent-notice.js';
export type { SubagentNotice, SubagentNoticeTruncation } from './subagent-notice.js';
export {
  hasSubagentResultBlocks,
  isStructuredSubagentResult,
  isSubagentResultSectionVisible,
  parseSubagentResultBlocks,
  pickSubagentResultAnswer,
  summarizeSubagentResult,
  transformSubagentResultBlocks,
} from './subagent-results.js';
export type {
  SubagentResultItem,
  SubagentResultSection,
  SubagentResultSectionKind,
  SubagentResultTransformMode,
} from './subagent-results.js';
export type {
  ImageGenerationBackground,
  ImageGenerationModelCapability,
  ImageGenerationModeration,
  ImageGenerationOutputFormat,
  ImageGenerationQuality,
  ImageGenerationQualityOption,
  ImageGenerationQualityTier,
  ImageGenerationSizeAspect,
  ImageGenerationSizePreset,
  ImageGenerationSizePresetGroup,
  ImageGenerationSizePresetId,
  ImageGenerationSizePresetTier,
} from './image-generation.js';
export {
  clampImageGenerationQuality,
  DEFAULT_IMAGE_GENERATION_SIZE,
  downgradeImageGenerationSizeFrom4K,
  getImageGenerationQualityOptions,
  getImageGenerationSizeTier,
  IMAGE_GENERATION_COUNT_RANGE,
  IMAGE_GENERATION_OUTPUT_COMPRESSION_RANGE,
  IMAGE_GENERATION_PARTIAL_IMAGES_RANGE,
  IMAGE_GENERATION_QUALITY_OPTIONS,
  IMAGE_GENERATION_SIZE_AUTO,
  IMAGE_GENERATION_SIZE_PRESET_GROUPS,
  IMAGE_GENERATION_SIZE_PRESETS,
  IMAGE_GENERATION_TIMEOUT_MS_BY_TIER,
  normalizeImageGenerationSize,
  parseImageGenerationSize,
  requiresHighQualityForSize,
  resolveImageGenerationModelCapability,
  resolveImageGenerationSizePresetId,
  resolveImageGenerationTimeoutMs,
  shouldLiftQualityToHigh,
  sizeForPreset,
  validateImageGenerationBackgroundCombination,
  validateImageGenerationSize,
} from './image-generation.js';
export type {
  FileBackupKind,
  FileBackupRef,
  FileChangeGuaranteeLevel,
  FileChangeSourceKind,
  FileDiffContent,
  InputAudioContent,
  InputImageContent,
  InputVideoContent,
  Message,
  MessageContent,
  MessageRole,
  ModifiedFilesSummaryContent,
  DispatchAnchorMetadata,
  SubagentNoticeMetadata,
  SubagentNoticeState,
  SyntheticMessageMetadata,
  TextContent,
  ToolCallContent,
  ToolCallObservabilityAnnotation,
  ToolResultContent,
} from './message-schema.js';

export type {
  ScheduleKind,
  DeliveryMode,
  CronExecutionStatus,
  ScheduledTaskDefinition,
  ScheduledTaskExecution,
  ScheduledTaskView,
  ScheduledTaskCreateInput,
  ScheduledTaskUpdateInput,
  ScheduledTaskHistoryOptions,
  ScheduledTaskListResponse,
  ScheduledTaskDetailResponse,
  ScheduledTaskHistoryResponse,
  ScheduledTaskRunResponse,
  ScheduledTaskErrorResponse,
} from './scheduled-tasks.js';
export {
  scheduleKindSchema,
  deliveryModeSchema,
  cronExecutionStatusSchema,
  scheduledTaskCreateInputSchema,
  scheduledTaskUpdateInputSchema,
  scheduledTaskHistoryOptionsSchema,
} from './scheduled-tasks-validation.js';

export type DialogueMode = 'clarify' | 'coding' | 'programmer';

export type CommandSurface = 'composer' | 'palette';

export type CapabilityKind = 'agent' | 'skill' | 'mcp' | 'tool' | 'command';

export type CoreRole = 'general' | 'leader' | 'researcher' | 'planner' | 'executor' | 'reviewer';

export type TeamCoreRole = Extract<
  CoreRole,
  'leader' | 'planner' | 'researcher' | 'executor' | 'reviewer'
>;

export const FIXED_TEAM_CORE_ROLE_BINDINGS: Record<TeamCoreRole, string> = {
  leader: 'zeus',
  planner: 'prometheus',
  researcher: 'librarian',
  executor: 'hephaestus',
  reviewer: 'momus',
};

export const FIXED_TEAM_CORE_ROLE_ORDER: TeamCoreRole[] = [
  'leader',
  'planner',
  'researcher',
  'executor',
  'reviewer',
];

export const FIXED_TEAM_CORE_AGENT_IDS = Array.from(
  new Set(Object.values(FIXED_TEAM_CORE_ROLE_BINDINGS)),
);

export function isFixedTeamCoreAgentId(agentId: string): boolean {
  return FIXED_TEAM_CORE_AGENT_IDS.includes(agentId);
}

export type TeamRuntimeLayer = 'reception' | 'pm1' | 'pm2' | 'executor' | 'reviewer';

/**
 * 推理强度等级（与聊天端 ReasoningEffort 保持一致）。
 * 用于团队模板中按成员/层独立配置思考模式。
 */
export type TeamReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Model and thinking settings confirmed when a main-chat session is created. */
export interface CreatedSessionModelConfig {
  providerId: string;
  modelId: string;
  modelLabel?: string;
  thinkingEnabled: boolean;
  reasoningEffort?: TeamReasoningEffort;
}

export type TeamMemberSpecialty =
  | 'intake'
  | 'product-planning'
  | 'task-planning'
  | 'tech-lead'
  | 'dispatch'
  | 'release'
  | 'frontend'
  | 'backend'
  | 'data'
  | 'workflow'
  | 'integration'
  | 'qa'
  | 'docs'
  | 'devops'
  | 'platform'
  | 'code-review'
  | 'security'
  | 'sre'
  | 'observability'
  | 'quality'
  /**
   * 用户自定义角色。与上面的预置 specialty 不同，custom 成员的「身份」由
   * displayName + personaKey + systemPrompt 表达，可在任意层新增多个
   * （personaKey 区分），运行时按其 systemPrompt 注入人物设定。
   */
  | 'custom';

export interface FixedTeamMemberSlot {
  id: string;
  layer: TeamRuntimeLayer;
  specialty: TeamMemberSpecialty;
  displayName: string;
  personaKey: string;
  toolsets: string[];
  /**
   * 用户是否明确编辑过该成员的工具集。
   * 缺失时允许兼容升级旧版内置 roster；为 true 时尊重用户的显式选择。
   */
  toolsetsCustomized?: boolean;
  required: boolean;
  /**
   * 该成员运行时使用的模型绑定（可选，向后兼容）。
   * 未指定时运行时回退到层默认 → 模板 defaultProvider → 用户全局 active 选择。
   * 与「智能分配模型」功能配合：模板可一键按层填充，用户再逐槽微调。
   */
  providerId?: string;
  modelId?: string;
  variant?: string;
  /**
   * 该成员运行时是否启用思考模式（可选，向后兼容）。
   * 未指定时运行时回退到全局默认设置。
   * 仅对支持思考的模型（supportsThinking=true）生效。
   */
  thinkingEnabled?: boolean;
  /**
   * 思考强度等级（可选，向后兼容）。
   * 仅在 thinkingEnabled=true 时生效；未指定时默认 'medium'。
   */
  reasoningEffort?: TeamReasoningEffort;
  /**
   * 自定义角色专属字段（specialty === 'custom' 时有意义）：
   *   - custom: 标记这是用户自定义成员（UI / 运行时据此走自定义路径）
   *   - systemPrompt: 该角色的人物设定提示词（可由 AI 优化），运行时注入
   */
  custom?: boolean;
  systemPrompt?: string;
  /**
   * 模板初始绑定的能力（可选，向后兼容）：
   *   - skillIds: 该成员默认启用的 skill id 列表（运行时注入 metadata.requestedSkills）
   *   - mcpServerIds: 该成员默认可用的 MCP server id 列表
   * 仅列出用户已安装/启用的项；运行时仍按实际安装情况二次过滤。
   */
  skillIds?: string[];
  mcpServerIds?: string[];
  /**
   * 路由关键词（可选）：该成员「擅长处理什么」的关键词 / 领域词。
   *
   * 用于让上游派发（PM2 resolveAssignedMember）**动态识别**该成员的专长 ——
   * 尤其是自定义角色（specialty='custom' 本身不在预置关键词表里）。任务文本
   * 命中这里任一关键词时，该成员在同层候选中获得更高匹配分，从而被优先派发。
   * 预置角色一般无需填（已由 specialty 关键词表覆盖），自定义角色强烈建议填。
   */
  routingKeywords?: string[];
  /**
   * 派发优先级（可选）：同层多个候选打分相同时的排序权重。
   *   - high：优先派发
   *   - normal（默认）：常规
   *   - low：兜底，其他都不合适时才用
   * 仅影响「分数相同」时的次序，不会突破关键词 / specialty 的强匹配。
   */
  dispatchPriority?: 'high' | 'normal' | 'low';
}

export const DEFAULT_FIXED_TEAM_MEMBER_SLOTS: FixedTeamMemberSlot[] = [
  {
    id: 'reception-intake',
    layer: 'reception',
    specialty: 'intake',
    displayName: '接待官 / 需求澄清官',
    personaKey: 'reception:intake',
    toolsets: ['read'],
    required: true,
  },
  {
    id: 'pm1-product-planner',
    layer: 'pm1',
    specialty: 'product-planning',
    displayName: '产品规划师',
    personaKey: 'pm1:product-planning',
    toolsets: ['read'],
    required: true,
  },
  {
    id: 'pm1-task-planner',
    layer: 'pm1',
    specialty: 'task-planning',
    displayName: '任务拆解师',
    personaKey: 'pm1:task-planning',
    toolsets: ['read'],
    required: true,
  },
  {
    id: 'pm2-tech-lead',
    layer: 'pm2',
    specialty: 'tech-lead',
    displayName: '技术负责人',
    personaKey: 'pm2:tech-lead',
    toolsets: ['read', 'lsp', 'review'],
    required: true,
  },
  {
    id: 'pm2-dispatcher',
    layer: 'pm2',
    specialty: 'dispatch',
    displayName: '调度派发官',
    personaKey: 'pm2:dispatch',
    toolsets: ['read'],
    required: true,
  },
  {
    id: 'pm2-release-manager',
    layer: 'pm2',
    specialty: 'release',
    displayName: '发布经理',
    personaKey: 'pm2:release',
    toolsets: ['read', 'review'],
    required: false,
  },
  {
    id: 'executor-frontend',
    layer: 'executor',
    specialty: 'frontend',
    displayName: '前端开发者',
    personaKey: 'executor:frontend',
    toolsets: ['read', 'write', 'shell', 'lsp', 'test', 'desktop'],
    required: true,
  },
  {
    id: 'executor-backend',
    layer: 'executor',
    specialty: 'backend',
    displayName: '后端开发者',
    personaKey: 'executor:backend',
    toolsets: ['read', 'write', 'shell', 'lsp', 'test', 'desktop'],
    required: true,
  },
  {
    id: 'executor-data',
    layer: 'executor',
    specialty: 'data',
    displayName: '数据工程师',
    personaKey: 'executor:data',
    toolsets: ['read', 'write', 'shell', 'lsp', 'test', 'desktop'],
    required: false,
  },
  {
    id: 'executor-workflow',
    layer: 'executor',
    specialty: 'workflow',
    displayName: '工作流工程师',
    personaKey: 'executor:workflow',
    toolsets: ['read', 'write', 'shell', 'lsp', 'test', 'desktop'],
    required: false,
  },
  {
    id: 'executor-integration',
    layer: 'executor',
    specialty: 'integration',
    displayName: '集成工程师',
    personaKey: 'executor:integration',
    toolsets: ['read', 'write', 'shell', 'lsp', 'test', 'web', 'desktop'],
    required: false,
  },
  {
    id: 'executor-qa',
    layer: 'executor',
    specialty: 'qa',
    displayName: '测试验证工程师',
    personaKey: 'executor:qa',
    toolsets: ['read', 'write', 'shell', 'lsp', 'test', 'desktop'],
    required: false,
  },
  {
    id: 'executor-docs',
    layer: 'executor',
    specialty: 'docs',
    displayName: '文档工程师',
    personaKey: 'executor:docs',
    toolsets: ['read', 'write'],
    required: false,
  },
  {
    id: 'executor-devops',
    layer: 'executor',
    specialty: 'devops',
    displayName: 'DevOps 工程师',
    personaKey: 'executor:devops',
    toolsets: ['read', 'write', 'shell', 'test', 'desktop'],
    required: false,
  },
  {
    id: 'executor-platform',
    layer: 'executor',
    specialty: 'platform',
    displayName: '平台工程师',
    personaKey: 'executor:platform',
    toolsets: ['read', 'write', 'shell', 'lsp', 'test', 'desktop'],
    required: false,
  },
  {
    id: 'reviewer-code',
    layer: 'reviewer',
    specialty: 'code-review',
    displayName: '代码评审员',
    personaKey: 'reviewer:code-review',
    toolsets: ['read', 'lsp', 'review'],
    required: true,
  },
  {
    id: 'reviewer-security',
    layer: 'reviewer',
    specialty: 'security',
    displayName: '安全评审员',
    personaKey: 'reviewer:security',
    toolsets: ['read', 'lsp', 'review'],
    required: false,
  },
  {
    id: 'reviewer-sre',
    layer: 'reviewer',
    specialty: 'sre',
    displayName: 'SRE / 运维评审员',
    personaKey: 'reviewer:sre',
    toolsets: ['read', 'shell', 'review'],
    required: false,
  },
  {
    id: 'reviewer-observability',
    layer: 'reviewer',
    specialty: 'observability',
    displayName: '可观测性评审员',
    personaKey: 'reviewer:observability',
    toolsets: ['read', 'review'],
    required: false,
  },
  {
    id: 'reviewer-quality',
    layer: 'reviewer',
    specialty: 'quality',
    displayName: '质量评审员',
    personaKey: 'reviewer:quality',
    toolsets: ['read', 'lsp', 'test', 'review'],
    required: false,
  },
];

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * 把旧版内置 executor roster 升级到 desktop 工具集。
 *
 * 只匹配当前内置槽位的精确旧默认值，且 UI 明确编辑过工具集后不再自动升级；
 * 自定义角色和非默认工具组合始终保持原样，避免把 desktop 变成强制权限。
 */
export function upgradeLegacyExecutorToolsets(input: {
  layer: unknown;
  specialty: unknown;
  personaKey: unknown;
  toolsets: readonly string[];
  toolsetsCustomized?: unknown;
}): string[] {
  if (
    input.layer !== 'executor' ||
    input.specialty === 'custom' ||
    input.toolsetsCustomized === true ||
    typeof input.personaKey !== 'string'
  ) {
    return [...input.toolsets];
  }

  const preset = DEFAULT_FIXED_TEAM_MEMBER_SLOTS.find(
    (slot) => slot.personaKey === input.personaKey && slot.layer === 'executor',
  );
  if (!preset || !preset.toolsets.includes('desktop')) {
    return [...input.toolsets];
  }

  const legacyToolsets = preset.toolsets.filter((toolset) => toolset !== 'desktop');
  return sameStringArray(input.toolsets, legacyToolsets)
    ? [...preset.toolsets]
    : [...input.toolsets];
}

export const TEAM_RUNTIME_LAYER_ORDER = [
  'reception',
  'pm1',
  'pm2',
  'executor',
  'reviewer',
] as const;

export const TEAM_RUNTIME_LAYER_LABELS: Record<TeamRuntimeLayer, string> = {
  reception: '接待层',
  pm1: '规划层',
  pm2: '管控层',
  executor: '执行层',
  reviewer: '评审层',
};

export type RolePreset =
  | 'default'
  | 'coordinator'
  | 'explore'
  | 'analyst'
  | 'librarian'
  | 'architect'
  | 'debugger'
  | 'critic'
  | 'code-review'
  | 'test'
  | 'verifier';

export type RoleOverlay = 'writer' | 'multimodal';

export type RoleAliasConfidence = 'low' | 'medium' | 'high';

export type AgentCategory = 'exploration' | 'specialist' | 'advisor' | 'utility';

export type AgentCost = 'FREE' | 'CHEAP' | 'EXPENSIVE';

export interface DelegationTrigger {
  domain: string;
  trigger: string;
}

export interface RolePresetPack {
  description: string;
  supportedCoreRoles: CoreRole[];
  overlays?: RoleOverlay[];
}

export interface CanonicalRoleDescriptor {
  coreRole: CoreRole;
  preset?: RolePreset;
  overlays?: RoleOverlay[];
  confidence?: RoleAliasConfidence;
}

export interface RoleAliasMapping extends CanonicalRoleDescriptor {
  alias: string;
  notes?: string;
}

export const REFERENCE_AGENT_ROLE_METADATA: Record<
  string,
  {
    aliases?: string[];
    canonicalRole: CanonicalRoleDescriptor;
    category?: AgentCategory;
    cost?: AgentCost;
    triggers?: DelegationTrigger[];
    keyTrigger?: string;
    useWhen?: string[];
    avoidWhen?: string[];
  }
> = {
  build: {
    canonicalRole: {
      coreRole: 'general',
      preset: 'default',
      confidence: 'high',
    },
    category: 'specialist',
    cost: 'FREE',
  },
  zeus: {
    canonicalRole: {
      coreRole: 'leader',
      preset: 'coordinator',
      confidence: 'high',
    },
    aliases: ['leader', 'team-leader', 'coordinator', '/prompts:team-leader'],
    category: 'advisor',
    cost: 'EXPENSIVE',
    triggers: [
      {
        domain: '任务拆解',
        trigger: '意图需要分解为多个子任务并分派给团队角色',
      },
    ],
  },
  plan: {
    canonicalRole: {
      coreRole: 'planner',
      preset: 'default',
      confidence: 'high',
    },
    aliases: ['planner', '/prompts:planner', '/ccg:team-plan'],
    category: 'specialist',
    cost: 'FREE',
  },
  general: {
    canonicalRole: {
      coreRole: 'general',
      preset: 'default',
      confidence: 'high',
    },
    aliases: ['default', 'general-purpose'],
    category: 'specialist',
    cost: 'FREE',
  },
  explore: {
    canonicalRole: {
      coreRole: 'researcher',
      preset: 'explore',
      confidence: 'high',
    },
    aliases: ['explorer', 'codebase-explorer', 'repository-explorer'],
    category: 'exploration',
    cost: 'FREE',
    keyTrigger: '2+ 模块涉及 → 启动 explore 后台',
    triggers: [{ domain: 'Explore', trigger: '查找现有代码库结构、模式和风格' }],
    useWhen: ['需要多角度搜索', '不熟悉的模块结构', '跨层模式发现'],
    avoidWhen: ['确切知道搜索什么', '单个关键词/模式足够', '已知文件位置'],
  },
  sisyphus: {
    canonicalRole: {
      coreRole: 'general',
      preset: 'default',
      confidence: 'low',
    },
    aliases: ['sisyphus'],
    category: 'specialist',
    cost: 'EXPENSIVE',
    triggers: [{ domain: '编排', trigger: '复杂任务需要规划、委派、验证、交付' }],
  },
  hephaestus: {
    canonicalRole: {
      coreRole: 'executor',
      preset: 'default',
      confidence: 'high',
    },
    aliases: ['executor', '/prompts:executor', '/ccg:team-exec'],
    category: 'specialist',
    cost: 'EXPENSIVE',
    triggers: [{ domain: '实施', trigger: '代码实现、工程落地、深度修改' }],
  },
  prometheus: {
    canonicalRole: {
      coreRole: 'planner',
      preset: 'default',
      confidence: 'high',
    },
    aliases: ['planner'],
    category: 'advisor',
    cost: 'EXPENSIVE',
    triggers: [{ domain: '规划', trigger: '战略规划、工作计划设计、需求访谈' }],
  },
  oracle: {
    canonicalRole: {
      coreRole: 'researcher',
      preset: 'architect',
      confidence: 'high',
    },
    aliases: ['architect', 'debugger', 'code-reviewer', 'init-architect'],
    category: 'advisor',
    cost: 'EXPENSIVE',
    keyTrigger: '架构决策/困难调试 → 咨询 Oracle',
    triggers: [{ domain: '架构', trigger: '架构决策、困难调试、战略审查' }],
    useWhen: ['架构决策需要深度分析', '困难 bug 需要诊断', '代码审查需要战略视角'],
    avoidWhen: ['简单实现任务', '已知方案的直接执行'],
  },
  librarian: {
    canonicalRole: {
      coreRole: 'researcher',
      preset: 'librarian',
      confidence: 'high',
    },
    aliases: ['librarian', 'docs-librarian', 'research-librarian'],
    category: 'exploration',
    cost: 'CHEAP',
    keyTrigger: '外部库/文档提及 → 启动 librarian',
    triggers: [{ domain: 'Librarian', trigger: '搜索外部文档、官方 API、OSS 实现' }],
    useWhen: ['不熟悉的库需要查文档', '需要官方 API 用法', '需要 OSS 实现示例'],
    avoidWhen: ['搜索自己的代码库', '已知文件位置'],
  },
  metis: {
    canonicalRole: {
      coreRole: 'researcher',
      preset: 'analyst',
      confidence: 'high',
    },
    aliases: ['analyst', '/prompts:analyst', '/ccg:team-research'],
    category: 'advisor',
    cost: 'CHEAP',
    triggers: [{ domain: '预规划', trigger: '规划前分析请求，检测歧义和 AI-slop 风险' }],
  },
  momus: {
    canonicalRole: {
      coreRole: 'reviewer',
      preset: 'critic',
      confidence: 'high',
    },
    aliases: [
      'critic',
      'reviewer',
      'lazycodex-gate-reviewer',
      '/prompts:critic',
      '/ccg:team-review',
    ],
    category: 'advisor',
    cost: 'CHEAP',
    triggers: [{ domain: '审查', trigger: '工作计划审查，捕捉缺口、歧义和缺失上下文' }],
  },
  atlas: {
    canonicalRole: {
      coreRole: 'reviewer',
      preset: 'verifier',
      confidence: 'low',
    },
    aliases: ['verifier', 'verification-reviewer', '/prompts:verifier'],
    category: 'advisor',
    cost: 'EXPENSIVE',
    triggers: [{ domain: '验证', trigger: '编排验证，委派任务并验证完成证据' }],
  },
  'multimodal-looker': {
    canonicalRole: {
      coreRole: 'researcher',
      overlays: ['multimodal'],
      confidence: 'medium',
    },
    aliases: ['multimodal', 'ui-ux-designer'],
    category: 'utility',
    cost: 'CHEAP',
  },
  'sisyphus-junior': {
    canonicalRole: {
      coreRole: 'executor',
      preset: 'default',
      confidence: 'high',
    },
    aliases: ['junior', 'qa-executor', 'qa_executor', 'test-executor'],
    category: 'specialist',
    cost: 'CHEAP',
  },
};

export const ROLE_PRESET_PACKS: Record<RolePreset, RolePresetPack> = {
  default: {
    description: '通用兜底执行与基础编排',
    supportedCoreRoles: ['general', 'planner', 'executor'],
  },
  coordinator: {
    description: '团队任务拆解、角色分派与协作编排',
    supportedCoreRoles: ['leader'],
  },
  explore: {
    description: '代码库探索与模式检索',
    supportedCoreRoles: ['researcher'],
  },
  analyst: {
    description: '需求澄清、范围分析与约束提炼',
    supportedCoreRoles: ['researcher'],
  },
  librarian: {
    description: '外部文档与参考实现检索',
    supportedCoreRoles: ['researcher'],
  },
  architect: {
    description: '架构设计、系统边界与方案评审',
    supportedCoreRoles: ['planner'],
  },
  debugger: {
    description: '故障定位、根因分析与修复落地',
    supportedCoreRoles: ['executor'],
  },
  critic: {
    description: '计划/方案挑战与风险挑刺',
    supportedCoreRoles: ['reviewer'],
  },
  'code-review': {
    description: '代码质量、安全与一致性审查',
    supportedCoreRoles: ['reviewer'],
  },
  test: {
    description: '测试设计、TDD 与回归验证',
    supportedCoreRoles: ['reviewer'],
  },
  verifier: {
    description: '完成证明、证据校验与验收把关',
    supportedCoreRoles: ['reviewer'],
  },
};

export function formatCanonicalRole(descriptor: CanonicalRoleDescriptor): string {
  const preset = descriptor.preset ? `/${descriptor.preset}` : '';
  const overlays = descriptor.overlays?.length ? `+${descriptor.overlays.join('+')}` : '';
  return `${descriptor.coreRole}${preset}${overlays}`;
}

export type CapabilitySource =
  'builtin' | 'installed' | 'configured' | 'runtime' | 'reference' | 'custom';

export interface CapabilityDescriptor {
  id: string;
  kind: CapabilityKind;
  label: string;
  description: string;
  source: CapabilitySource;
  tags?: string[];
  enabled?: boolean;
  callable?: boolean;
  canonicalRole?: CanonicalRoleDescriptor;
  aliases?: string[];
}

export type ManagedAgentOrigin = 'builtin' | 'custom';

export interface ManagedAgentBody {
  label: string;
  description: string;
  aliases: string[];
  canonicalRole?: CanonicalRoleDescriptor;
  model?: string;
  variant?: string;
  fallbackModels?: string[];
  systemPrompt?: string;
  /** Hex accent color for this agent (e.g. "#FF6347"). Ported from oh-my-opencode agent color system. */
  color?: string;
  note?: string;
  /** When true, tools are sent with defer_loading and tool_search is enabled (Responses API only). */
  deferToolLoading?: boolean;
}

export interface ManagedAgentPromptMetadata {
  /** 当前版本的默认提示词（用户覆盖的回落目标，也是「恢复默认」的结果）。 */
  defaultText?: string;
  /** 是否存在用户级提示词覆盖（不能用 `hasOverrides` 代替，后者含模型字段）。 */
  hasPromptOverride: boolean;
}

export interface ManagedAgentRecord extends ManagedAgentBody {
  id: string;
  origin: ManagedAgentOrigin;
  source: CapabilitySource;
  enabled: boolean;
  removable: boolean;
  resettable: boolean;
  hasOverrides: boolean;
  /**
   * 提示词覆盖状态（仅内置 Agent 会填充）：UI 用它区分「默认 / 已覆盖」并展示
   * 「恢复提示词默认」，避免用含模型字段的 `hasOverrides` 误判提示词状态。
   */
  promptMetadata?: ManagedAgentPromptMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface CreateManagedAgentInput extends ManagedAgentBody {
  id?: string;
  enabled?: boolean;
}

export interface UpdateManagedAgentInput {
  label?: string;
  description?: string;
  aliases?: string[];
  canonicalRole?: CanonicalRoleDescriptor;
  model?: string;
  variant?: string;
  fallbackModels?: string[];
  /**
   * 提示词更新：`undefined` 表示不改动；`null` 表示删除用户覆盖、回落当前默认；
   * 非空字符串表示写入覆盖（空串按删除处理）。自定义 Agent 仍要求非空提示词。
   */
  systemPrompt?: string | null;
  color?: string;
  note?: string;
  enabled?: boolean;
  deferToolLoading?: boolean;
}

export interface AgentPreferenceRecord {
  agentId: string;
  displayNameOverride?: string;
  note?: string;
  favorite: boolean;
  hidden: boolean;
  updatedAt: string;
}

export type CompanionThemeVariant = 'default' | 'playful';

export type CompanionVerbosity = 'minimal' | 'normal';

export type CompanionInjectionMode = 'off' | 'mention_only' | 'always';

export type CompanionBehaviorTone = 'supportive' | 'focused' | 'playful';

export type CompanionVoiceOutputMode = 'off' | 'buddy_only' | 'important_only';

export type CompanionVoiceVariant = 'system' | 'bright' | 'calm';

export type CompanionSpecies =
  | 'duck'
  | 'goose'
  | 'blob'
  | 'cat'
  | 'dragon'
  | 'octopus'
  | 'owl'
  | 'penguin'
  | 'turtle'
  | 'snail'
  | 'ghost'
  | 'axolotl'
  | 'capybara'
  | 'cactus'
  | 'robot'
  | 'rabbit'
  | 'mushroom'
  | 'chonk';

export interface CompanionAgentBinding {
  displayName?: string;
  species: CompanionSpecies;
  themeVariant?: CompanionThemeVariant;
  behaviorTone?: CompanionBehaviorTone;
  injectionMode?: CompanionInjectionMode;
  verbosity?: CompanionVerbosity;
  voiceOutputMode?: CompanionVoiceOutputMode;
  voiceRate?: number;
  voiceVariant?: CompanionVoiceVariant;
}

export interface UpdateAgentPreferenceInput {
  displayNameOverride?: string;
  note?: string;
  favorite?: boolean;
  hidden?: boolean;
}

export type CommandExecutionMode = 'client' | 'server';

export type CommandAction =
  | { kind: 'navigate'; to: '/chat' | '/sessions' | '/settings' }
  | { kind: 'open_companion_panel' }
  | { kind: 'create_session' }
  | { kind: 'create_child_session' }
  | { kind: 'open_workspace_picker' }
  | { kind: 'open_model_picker' }
  | { kind: 'show_help' }
  | { kind: 'set_dialogue_mode'; mode: DialogueMode }
  | { kind: 'set_yolo_mode'; enabled: boolean }
  | { kind: 'toggle_thinking' }
  | { kind: 'compact_session' }
  | { kind: 'toggle_theme' }
  | { kind: 'generate_handoff' }
  | { kind: 'init_deep' }
  | { kind: 'start_ralph_loop' }
  | { kind: 'start_ulw_loop' }
  | { kind: 'verify_ulw_loop' }
  | { kind: 'cancel_ralph_loop' }
  | { kind: 'stop_continuation' }
  | { kind: 'refactor_session' }
  | { kind: 'remove_deadcode' }
  | { kind: 'start_work' }
  | { kind: 'submit_start_work_done_claim' }
  | { kind: 'review_start_work_done_claim' };

export interface CommandDescriptor {
  id: string;
  label: string;
  description?: string;
  shortcut?: string;
  contexts: CommandSurface[];
  execution: CommandExecutionMode;
  action: CommandAction;
  /**
   * 内部指令：不出现在输入框 `/` 菜单候选中，但仍保留在命令注册表里，
   * 供精确输入 / 内部工作流直接执行。
   */
  hidden?: boolean;
}

export interface StatusCommandResultCard {
  type: 'status';
  title: string;
  message: string;
  tone: 'info' | 'success' | 'warning' | 'error';
}

export interface CompactionCommandResultCard {
  type: 'compaction';
  title: string;
  summary: string;
  trigger: 'manual' | 'automatic';
}

export type CommandResultCard = StatusCommandResultCard | CompactionCommandResultCard;

export interface CommandExecutionResult {
  events: RunEvent[];
  card?: CommandResultCard;
  sessionId?: string;
}

export type WorkflowRuntimeMode = 'normal' | 'planning' | 'execution' | 'ulw';

export type WorkflowRuntimeVerificationStatus = 'none' | 'pending' | 'passed' | 'failed';

export type WorkflowRuntimeEvidenceStatus = 'none' | 'pending' | 'available';

export interface WorkflowRuntimePlanState {
  readonly path?: string;
  readonly progress?: string;
  readonly requestedWorktreePath?: string;
  readonly title?: string;
  readonly worktreePath?: string;
}

export interface WorkflowRuntimeLoopState {
  readonly completionPromise?: string;
  readonly kind: 'ralph' | 'ulw';
  readonly startedAt?: number;
  readonly strategy?: 'continue' | 'reset';
  readonly taskDescription?: string;
  readonly taskId?: string;
  readonly verificationRequired: boolean;
  readonly verificationStatus: WorkflowRuntimeVerificationStatus;
}

export interface WorkflowRuntimeEvidenceState {
  readonly artifactRefs: readonly string[];
  readonly status: WorkflowRuntimeEvidenceStatus;
}

export interface WorkflowRuntimeState {
  readonly activeLoop?: WorkflowRuntimeLoopState;
  readonly activePlan?: WorkflowRuntimePlanState;
  readonly evidence: WorkflowRuntimeEvidenceState;
  readonly mode: WorkflowRuntimeMode;
}

export interface TaskOwnership {
  principalKind: 'user' | 'agent' | 'system' | 'service' | 'session' | 'tool';
  principalId: string;
  scope?: string;
}

export interface TaskEntityRecord {
  id: string;
  kind: string;
  subject: string;
  description?: string;
  status: string;
  ownership?: TaskOwnership;
  createdBy?: TaskOwnership;
  assignedBy?: TaskOwnership;
  executor?: TaskOwnership;
  parentTaskId?: string;
  blockedBy: string[];
  blocks?: string[];
  revision: number;
  idempotencyKey?: string;
  causationId?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface TaskRunRecord {
  runId: string;
  taskId?: string;
  mode: 'sync' | 'async' | 'background' | 'remote' | 'worktree';
  presentationMode: 'foreground' | 'background';
  executorType: 'subagent' | 'shell' | 'remote' | 'teammate';
  sessionRef: string;
  status:
    'pending' | 'running' | 'waiting' | 'cancel_requested' | 'completed' | 'failed' | 'cancelled';
  deliveryState: 'pending_delivery' | 'delivered' | 'suppressed';
  outputRef?: string;
  outputOffset: number;
  revision: number;
  idempotencyKey?: string;
  causationId?: string;
  bindTaskPolicy?: 'bind-immediately' | 'bind-later' | 'ephemeral-only';
  startedAt?: number;
  finishedAt?: number;
}

export interface InteractionRecord {
  interactionId: string;
  taskId?: string;
  runId: string;
  type: 'question' | 'permission' | 'approval' | 'rejection' | 'clarification';
  toolCallRef?: string;
  channel: 'local' | 'mailbox' | 'leader-relay' | 'api';
  payload?: Record<string, unknown>;
  feedback?: string;
  approvalId?: string;
  approver?: TaskOwnership;
  decision?: 'approved' | 'rejected' | 'dismissed' | 'expired';
  planVersion?: string;
  planHash?: string;
  causationId?: string;
  status: 'pending' | 'answered' | 'rejected' | 'expired' | 'dismissed';
  answeredAt?: number;
}

export interface PlanTransitionRecord {
  planRef: string;
  prePlanMode: boolean;
  permissionSnapshot?: Record<string, unknown>;
  approvalChannel?: InteractionRecord['channel'];
  approvalId?: string;
  planVersion?: string;
  planHash?: string;
  metadata?: Record<string, unknown>;
  occurredAt?: number;
}

export interface SessionContextRecord {
  sessionId: string;
  parentSessionId?: string;
  rootSessionId?: string;
  status: 'idle' | 'busy' | 'retry' | 'paused';
  currentRunId?: string;
  planRef?: string;
  clientSurface?: string;
  revision: number;
  updatedAt: number;
}

export type PermissionRiskLevel = 'low' | 'medium' | 'high';

export type PermissionDecision = 'once' | 'session' | 'permanent' | 'reject';

/**
 * 权限请求状态。
 *
 * `deciding` 是父代理自动裁决（`task/task-parent-auto-decision.ts`）的中间态：
 * 请求仍然存活、等待裁决结果，对用户侧而言仍应出现在待审批列表里（展示为
 * 「正在裁决」且不可操作），不能当成已消解从列表里抹掉——否则子代理的权限
 * 申请弹窗会在父代理 LLM 裁决期间「一闪而过」。
 */
export type PermissionRequestStatus = 'pending' | 'deciding' | 'approved' | 'rejected';

/**
 * 会话级权限档位（权限阶梯）：
 * - `ask`：每个敏感操作都需要用户确认（默认档位）；
 * - `auto-edit`：自动放行编辑/写入类操作，其余仍需确认；
 * - `yolo`：跳过全部权限确认。
 */
export type SessionPermissionMode = 'ask' | 'auto-edit' | 'yolo';

/**
 * 单条语句的放宽候选。
 *
 * 一条命令可能由多条语句组成（`cd /a && dotnet build b | grep c`）。审批候选是
 * **语句内**前缀，因此需要保留「哪条模式属于哪条语句」的分组信息，弹窗才能把
 * 「同子命令 / 同类指令」两档逐段展示。
 */
export interface PermissionAlwaysGroup {
  /** 该段原文。 */
  statement: string;
  /** 同子命令档：该段最具体的可用前缀。 */
  partial: string;
  /** 同类指令档：该段的首命令名通配。 */
  base: string;
}

export interface PermissionRequestBase {
  requestId: string;
  toolName: string;
  scope: string;
  reason: string;
  riskLevel: PermissionRiskLevel;
  previewAction?: string;
  /**
   * 待执行内容的原文预览（目前只有 `run_code` / PTC 会填）。
   *
   * `scope` 是**权限匹配键**（`run_code:<整段代码指纹>`），既不适合当展示文本、也
   * 不包含源码；而批准一段会写文件 / 跑命令的脚本时，审批人必须能读到代码本身。
   * 因此单独给一个字段：弹窗把它渲染成代码块，`scope` 保持原样不动匹配语义。
   */
  codePreview?: string;
  /**
   * Broad-approval patterns computed at request time (mirrors opencode's
   * ctx.ask `always` array — e.g. `["ls *"]` for `bash ls -la`). When the
   * user picks "本会话允许" or "永久允许", every subsequent same-category
   * request whose scope wildcard-matches one of these patterns auto-resolves
   * without re-prompting. Surfacing them in the UI lets the user understand
   * exactly what the broad approval covers before clicking through.
   */
  always?: string[];
  /**
   * `always` 的逐段分组（仅 bash 类工具有）。
   *
   * `always` 是扁平聚合（去重后供匹配层与旧消费方使用）；本字段让 UI 能把
   * 「同子命令 / 同类指令」按语句分别渲染 —— 多语句命令逐段列出，而不是把它们
   * 混成一个看不懂的长列表。缺省表示该请求不区分语句（MCP / 文件类）。
   */
  alwaysGroups?: PermissionAlwaysGroup[];
}

export interface PendingPermissionRequest extends PermissionRequestBase {
  sessionId: string;
  status: PermissionRequestStatus;
  decision?: PermissionDecision;
  createdAt: string;
}

export interface PermissionReplyPayload {
  requestId: string;
  decision: PermissionDecision;
  feedback?: string;
  alwaysOverride?: string[];
}

export interface StreamTextChunk {
  type: 'text_delta';
  delta: string;
  eventId?: string;
  runId?: string;
  /** Agent ID that generated this text (for per-agent color rendering). */
  agentId?: string;
  occurredAt?: number;
  /**
   * 这段文本属于**第几轮**（网关按轮持久化，1 起）。
   *
   * ## 为什么需要它
   *
   * 网关按**轮**落库助手消息（中间轮 `clientRequestId` 是
   * `${req}:assistant:<n>`），而 `usage` 只在轮**结束**时下发。于是客户端在轮结束前
   * 拿不到任何「这段增量属于第几轮」的标签 —— attach 从 `seq 0` 重放时，**已提交轮**
   * 的增量会被当成新输出重新累积，收尾时提交成又一条消息（同一段回复出现两次）。
   *
   * ## 只在能确定时下发
   *
   * 由 `stream-routes-plugin.ts` 的 attach 信封层从重放行的 `client_request_id`
   * 解析：`req:assistant:2` → `2`。实时事件（非重放）的 `clientRequestId` 是当前
   * 请求的 base（无派生后缀），解析不出轮次，因此**不注入**该字段 —— 消费侧必须
   * 把 `undefined` 当成「未知」，退回原有启发式，而不是当成第 0 轮。
   */
  round?: number;
}

export interface StreamThinkingStartChunk {
  type: 'thinking_start';
  itemId?: string;
  outputIndex?: number;
  summaryIndex?: number;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamThinkingChunk {
  type: 'thinking_delta';
  delta: string;
  itemId?: string;
  outputIndex?: number;
  summaryIndex?: number;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
  /**
   * 本帧在落库前合并了多少条原始 delta（缺省 / 1 表示未合并）。
   *
   * 网关在同一 flush 批次内把 **相邻且同合并键** 的 `thinking_delta` /
   * `tool_call_delta` 合成一帧以减行数；消费侧仍按 `previous + delta` 累加，
   * 该字段仅用于审计与合并率观测，不要拿它做渲染判断。
   */
  mergedCount?: number;
  /** 这段思考属于第几轮；语义与 `StreamTextChunk.round` 完全一致。 */
  round?: number;
}

export interface StreamThinkingEndChunk {
  type: 'thinking_end';
  itemId?: string;
  outputIndex?: number;
  summaryIndex?: number;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
  /**
   * Provider-specific opaque payload bound to this reasoning block. Currently
   * used to carry per-block multi-turn data such as Responses API
   * `encrypted_content` so subsequent turns can replay reasoning on the
   * upstream side without leaking decrypted content to the client.
   */
  providerMetadata?: {
    encryptedContent?: string;
    summary?: string;
    responseId?: string;
    /**
     * Anthropic extended-thinking signature for this reasoning block.
     * Required for replaying thinking blocks on subsequent turns
     * (without it Anthropic rejects the assistant turn).
     */
    signature?: string;
    /**
     * OpenAI Chat 兼容网关的思维链字段名（`reasoning_content` / `reasoning` /
     * `reasoning_text`）。持久化后在后续轮次按同名写回上游。
     */
    reasoningField?: string;
    /** 结构化思维链条目（上游 `reasoning_details`），部分网关要求原样回传。 */
    reasoningDetails?: ReadonlyArray<unknown>;
    /**
     * 上述元数据的命名空间（路由 `providerMetadataKey`，未配置时回退 provider
     * 字符串）。持久化与回传都按它读写，使不同 provider 的元数据互不混淆。
     */
    providerMetadataKey?: string;
  };
}

export interface StreamToolCallChunk {
  type: 'tool_call_delta';
  toolCallId: string;
  toolName: string;
  inputDelta: string;
  requestId?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
  /**
   * 本帧在落库前合并了多少条原始 delta（缺省 / 1 表示未合并）。
   *
   * 与 `StreamThinkingChunk.mergedCount` 同义：网关在同一 flush 批次内把相邻且
   * 同 `toolCallId` 的片段合成一帧以减行数；消费侧仍按 `previous + inputDelta`
   * 累加，该字段仅用于审计与合并率观测。
   */
  mergedCount?: number;
  /**
   * Provider-attached metadata forwarded from the AI SDK
   * `tool-call.providerMetadata`. The OpenAI Responses API in particular
   * emits an `openai.itemId` (`fc_xxx`) that is *separate* from the call
   * id surfaced as `toolCallId` (`call_xxx`); persisting and replaying
   * it on subsequent rounds is required for the prompt-cache prefix to
   * stay byte-stable across turns. Only the final `tool_call_delta`
   * emitted at the end of the call (after `tool-input-end`) carries
   * this — the streaming opener and per-delta chunks leave it
   * undefined and downstream consumers must treat absence as "no
   * additional provider metadata".
   */
  providerMetadata?: Record<string, Record<string, unknown>>;
}

export type ToolSearchStatus = 'in_progress' | 'searching' | 'completed';

export interface StreamToolSearchChunk {
  type: 'tool_search';
  status: ToolSearchStatus;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface UpstreamRouteDescriptor {
  modelId: string;
  providerId?: string;
}

export interface StreamUpstreamRouteChunk extends UpstreamRouteDescriptor {
  type: 'upstream_route';
  requestId?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

/**
 * 网关已受理本次运行、开始准备（构建系统提示词与工具面、拉起 MCP 等）的即时确认。
 *
 * 客户端在发送瞬间渲染的「已收到」气泡只是乐观渲染，本事件才是服务端侧的凭据。
 * 复杂任务从受理到首个 token 可能长达数十秒，把「还在路上」与「已受理、正在准备」
 * 分开，用户才知道自己等的是哪一段。
 *
 * **它只走传输层（`input.writeChunk`），不落 `session_run_events`、不参与 attach 回放**：
 * 它描述的是「这一次连接此刻发生了什么」；重连时回放一个若干秒前的受理确认既没有
 * 意义，还会让客户端误判成新的一轮刚刚开始。因此它不进终态判定——`deriveRunEventBookend`
 * 对它的归类是「零信息」。
 */
export interface StreamRunAcceptedChunk {
  type: 'run_accepted';
  requestId?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

/**
 * Per-session cancellation summary surfaced on the terminal `done`
 * event when `stopReason === 'cancelled'`. Generated by the cascade
 * helper that propagates the abort to descendant `delegate_task` /
 * `look_at` streams so the UI can show a meaningful "stopped 1 task
 * + 2 children" toast instead of a bare "cancelled". Mirrors opencode
 * #25798 follow-up.
 */
export interface StreamCancellationSummary {
  /** High-level reason tag — what triggered the cancel locally. */
  reason: 'user_aborted' | 'parent_aborted' | 'ancestor_aborted';
  /** Number of descendant sessions that received a cascade signal. */
  descendantSessions: number;
  /** Total in-flight stream slots cancelled across descendants. */
  cancelledStreams: number;
  /** Wall-clock cost of the cascade, milliseconds. */
  cascadeDurationMs: number;
  /** True when the cascade exhausted its budget before completing. */
  timedOut: boolean;
}

export interface StreamDoneChunk {
  type: 'done';
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'error' | 'cancelled' | 'tool_permission';
  requestId?: string;
  eventId?: string;
  runId?: string;
  /** Agent ID that generated this response round (for per-agent color rendering). */
  agentId?: string;
  occurredAt?: number;
  /** Cascade summary; only present when `stopReason === 'cancelled'`. */
  cancellation?: StreamCancellationSummary;
  upstreamSummary?: UpstreamStreamSummary;
}

export interface UpstreamStreamSummary {
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'error' | 'cancelled' | 'tool_permission';
  textDeltaCount: number;
  reasoningDeltaCount: number;
  toolCallDeltaCount: number;
  modelId?: string;
  providerId?: string;
  sawDone: boolean;
  sawError: boolean;
  stalled: boolean;
  /** OpenAI's service tier echoed by the upstream response, when provided. */
  openaiServiceTier?: string;
}

export interface StreamErrorChunk {
  type: 'error';
  code: string;
  message: string;
  /**
   * 原始错误的技术上下文。`message` 保持可读的用户提示，前端按需展开此字段，
   * 以免网络/上游失败被泛化文案覆盖而无法诊断。
   */
  technicalDetail?: string;
  requestId?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
  upstreamSummary?: UpstreamStreamSummary;
}

/**
 * 「流内非终态」错误码清单 —— 网关与客户端**必须共用这一份**。
 *
 * 这类 error chunk 只表示「单次操作被放弃」，整条流仍在继续（例如上游把一次入参
 * 畸形 JSON 的工具调用丢弃后，模型会继续生成，后续工具调用与最终 `done` 都会照常
 * 到达）。两侧各存一份名单已经出过一次事故：
 *
 * - 客户端按非终态处理：只透传提示、不结算、不断连；
 * - 网关却按 `deriveRunEventBookend` 的通用语义（任何 `error` 都是 `run_failed`
 *   → `terminal: true`）把 attach 订阅当场收尾。
 *
 * 于是每出现一次这种错误，SSE 就被服务端正常 EOF 掉，而客户端收到的是一段没有
 * `done` 的普通错误 chunk——它只能把这次 EOF 判成「连接在流式传输中中断」，随后
 * 走重连退避；`/stream/active` 又始终报告活跃流（run 真的还在跑），重连永远收敛
 * 不了。观测到的症状就是「attach 成功 → 几秒后断开 → 自动重连 → 再断开」无限循环。
 *
 * 新增非终态发送点时必须同步登记到这里，否则该错误会退化成「流被截断」。
 */
export const NON_TERMINAL_STREAM_ERROR_CODES = ['TOOL_ERROR'] as const;

const NON_TERMINAL_STREAM_ERROR_CODE_SET: ReadonlySet<string> = new Set(
  NON_TERMINAL_STREAM_ERROR_CODES,
);

/** 该错误码是否只表示单次操作失败、不结束整条流。 */
export function isNonTerminalStreamErrorCode(code: string): boolean {
  return NON_TERMINAL_STREAM_ERROR_CODE_SET.has(code.trim());
}

export interface StreamToolResultChunk {
  type: 'tool_result';
  toolCallId: string;
  toolName: string;
  clientRequestId?: string;
  output: unknown;
  isError: boolean;
  reason?: string;
  attachments?: InputImageContent[];
  fileDiffs?: FileDiffContent[];
  pendingPermissionRequestId?: string;
  resumedAfterApproval?: boolean;
  observability?: ToolCallObservabilityAnnotation;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

/**
 * 实时进度通道（`tool_progress.subTools[]`）里单个子调用的状态。
 *
 * `pending` 表示「子调用撞审批、正在等用户点批准」。它与 `error` **必须分开**：
 * 网关给这类结果写的 `isError` 是 control-flow 信号（让本回合结算、会话转 paused），
 * 不是执行失败。词表缺 `pending` 时，实时进度只能把它压成 `error`，于是
 * batch / PTC 的子行会先闪一下红叉、再在落盘结果到达后跳成「待审批」。
 */
export type BatchSubToolStatus = 'running' | 'completed' | 'error' | 'skipped' | 'pending';

export interface BatchSubToolProgress {
  index: number;
  tool: string;
  status: BatchSubToolStatus;
  output?: unknown;
  /**
   * Live, growing stdout/stderr snapshot for sub-tools that support
   * streaming (currently bash). Populated only while `status === 'running'`
   * — once the sub-tool finishes it is cleared and the final value lands
   * in `output`. Throttled emission keeps SSE volume bounded.
   */
  partialOutput?: string;
  isError?: boolean;
  durationMs?: number;
}

export interface StreamToolProgressChunk {
  type: 'tool_progress';
  toolCallId: string;
  toolName: string;
  subTools: BatchSubToolProgress[];
  completedCount: number;
  totalCount: number;
  clientRequestId?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamPermissionAskedChunk extends PermissionRequestBase {
  type: 'permission_asked';
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamPermissionRepliedChunk {
  type: 'permission_replied';
  requestId: string;
  decision: PermissionDecision;
  feedback?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamQuestionAskedChunk {
  type: 'question_asked';
  requestId: string;
  toolName: string;
  title: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamQuestionRepliedChunk {
  type: 'question_replied';
  requestId: string;
  status: 'answered' | 'dismissed';
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

/** The only timeout source still produced automatically by the current runtime. */
export type TaskTimeoutSource = 'first_response';

export interface StreamTaskUpdateChunk {
  type: 'task_update';
  taskId: string;
  label: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'cancelled';
  assignedAgent?: string;
  category?: string;
  requestedSkills?: string[];
  result?: string;
  errorMessage?: string;
  reason?: string;
  timeoutSource?: TaskTimeoutSource;
  sessionId?: string;
  parentTaskId?: string;
  parentSessionId?: string;
  /** 任务记录的 metadata（如 `parentToolCallId`），供客户端把流内任务与消息里的 tool call 关联。 */
  metadata?: Record<string, unknown>;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamSessionChildChunk {
  type: 'session_child';
  sessionId: string;
  parentSessionId: string;
  title?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface CompactionTokenEstimate {
  /** Estimated model-facing conversation history, excluding system prompts and tool schemas. */
  before: number;
  after: number;
}

export interface StreamCompactionChunk {
  type: 'compaction';
  summary: string;
  trigger: 'manual' | 'automatic';
  phase?: 'started' | 'completed' | 'failed';
  cause?: 'manual' | 'usage_overflow' | 'provider_overflow' | 'proactive_near_overflow';
  strategy?: 'runtime_replace' | 'summary_only' | 'replay' | 'synthetic_continue';
  compactedMessages?: number;
  representedMessages?: number;
  historyTokenEstimate?: CompactionTokenEstimate;
  /** Identifies one compaction attempt when several happen in the same model round. */
  attemptId?: string;
  /**
   * 失败原因分类（仅 `phase === 'failed'` 时存在）。
   *
   * 与网关 `compaction/compaction-failure-reason.ts` 的 `CompactionFailureReason`
   * 同口径；shared 不依赖网关包，所以这里是**必须同步的副本**（改一处要改另一处）。
   * 客户端用它把状态条 / 概览里的「压缩失败」补成「压缩失败 · 上游不可用」，
   * 而不必自己再对原始错误文案做正则。
   */
  failureReason?: 'upstream_unavailable' | 'prompt_too_long' | 'empty_summary' | 'unknown';
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamUsageChunk {
  type: 'usage';
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Usage provenance; absent means unknown for older clients/events. */
  source?: 'provider' | 'estimated';
  contextBudget?: { windowTokens: number; autoCompactThresholdTokens: number | null };
  requestInputTokens?: number;
  round: number;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamAuditRefChunk {
  type: 'audit_ref';
  auditLogId: string;
  toolName?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

/**
 * Lifecycle status of a tracked terminal in a chat session. See
 * `.agentdocs/workflow/260512-session-terminal-tracking-spec.md` for the
 * authoritative state machine. `tmux-spawned` / `tmux-killed` are pseudo
 * terminal states emitted by interactive_bash lifecycle commands — the
 * underlying tmux session has no pid we own, so there is no `running`
 * transient state for them.
 */
export type SessionTerminalStatus =
  | 'running'
  | 'idle'
  | 'exited'
  | 'aborted'
  | 'timeout'
  | 'spawn_error'
  | 'killed'
  | 'stale'
  | 'tmux-spawned'
  | 'tmux-killed';

export type SessionTerminalKind = 'foreground' | 'background' | 'tmux';

export interface SessionTerminalSummary {
  terminalId: string;
  sessionId: string;
  clientRequestId?: string;
  toolName: string;
  kind: SessionTerminalKind;
  command: string;
  description?: string;
  /** User-defined display name for the terminal tab. */
  name?: string;
  cwd: string;
  pid?: number;
  status: SessionTerminalStatus;
  exitCode?: number;
  startedAtMs: number;
  endedAtMs?: number;
  lastActivityMs: number;
  outputBytesTotal: number;
  outputTail: string;
  outputPath?: string;
  /**
   * Server-resolved shell profile, additive. Contains only an opaque id and a
   * human label — never a filesystem path. Absent for terminals that did not
   * select a profile.
   */
  shell?: { id: string; label: string };
  /**
   * 谁创建了这个终端（加法扩展，缺省视为 `'agent'`）。
   *
   * - `'user'`：用户在终端面板里手动新建（`toolName === 'quick_terminal'`），
   *   可输入、可重启，是用户「自己的」终端；
   * - `'agent'`：agent 工具调用产生的终端（bash / 后台任务 / tmux）。
   *
   * 前端据此决定排序优先级、分组归属与视觉标识。缺失时按 `'agent'` 处理：
   * 旧网关不会下发该字段，把用户终端误判成 agent 终端只是排序降级，
   * 反过来（把 agent 终端标成「我的终端」）会误导用户。
   */
  source?: 'agent' | 'user';
  /**
   * 是否常驻终端（可输入 / 可原地重启）。加法扩展，`true` 才下发。
   *
   * 来源是 `session_terminals.metadata_json.persistent`；agent 的一次性命令
   * 不写该标记，因此缺失即「不可交互」。
   */
  persistent?: boolean;
  /**
   * 用户固定（pin）标记。加法扩展，`true` 才下发。
   *
   * 语义是「这个终端我要一直看得见」：固定项在 tab 条**置顶**，并且**不被
   * 「关闭其他终端 / 关闭全部终端」波及**（服务端批量关闭默认跳过固定项，
   * 见 `POST /sessions/:id/terminals/close-all`）。单个 × 关闭仍然生效 ——
   * 显式点关闭优先于固定。
   *
   * 权威存储在 `session_terminals.pinned_at_ms`，因此跨刷新 / 网关重启保持；
   * 排序列在 SQL 里就带 `pinned_at_ms DESC`，**不要**只在前端排序 —— 列表接口
   * 有取数上限（`limit`），只在前端排会让固定项被挤出那一页而彻底消失。
   */
  pinned?: boolean;
  /** 固定时刻（毫秒）。仅用于排序稳定性，前端一般只需 `pinned`。 */
  pinnedAtMs?: number;
}

export interface StreamTerminalStartedChunk {
  type: 'terminal_started';
  terminalId: string;
  sessionId: string;
  toolName: string;
  kind: SessionTerminalKind;
  command: string;
  description?: string;
  cwd: string;
  startedAtMs: number;
  clientRequestId?: string;
  toolCallId?: string;
  /**
   * 归属与常驻标记，与 `SessionTerminalSummary` 同名同义。
   *
   * 事件必须自带：客户端会先按 `terminal_started` 在本地建行（列表刷新要等下一拍
   * 轮询），缺这两个字段时「用户刚点＋建的终端」会被判成 agent 终端——排序被顶到
   * 后面、分组折叠起来，用户以为没创建成功。
   */
  source?: 'agent' | 'user';
  persistent?: boolean;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export interface StreamTerminalOutputChunk {
  type: 'terminal_output';
  terminalId: string;
  /**
   * Monotonic sequence number of the last byte in `data` (per terminal,
   * starting at 1). Optional so producers written before the PTY delta
   * upgrade remain assignable; new producers always set it.
   */
  seq?: number;
  /** Incremental text for this chunk (**not** cumulative). Optional for legacy producers. */
  data?: string;
  outputTail: string;
  outputBytesTotal: number;
  occurredAt?: number;
  eventId?: string;
  runId?: string;
}

export interface StreamTerminalExitedChunk {
  type: 'terminal_exited';
  terminalId: string;
  status: SessionTerminalStatus;
  exitCode?: number;
  endedAtMs: number;
  occurredAt?: number;
  eventId?: string;
  runId?: string;
}

/**
 * 一条用户消息在**运行途中**被插入会话历史（待发队列的「立刻发送」）。
 *
 * 语义与正常发送的用户轮不同：它不开启新的 run，而是在当前回合的下一个
 * 工具调用边界插进 `message_v2`，由下一轮 `runModelRound` 重新读取历史时
 * 一并带给模型（见 `services/agent-gateway/src/session/composer-queue-steering.ts`）。
 *
 * 客户端必须把它渲染成一条普通用户气泡（`messageId` 与落库主键一致，因此后续
 * snapshot 水合不会产生第二条）；`queueItemId` 用于把对应待发条目从队列里摘掉——
 * 网关此刻已出队，客户端不做这件事就会一直显示一条「永远不会发出」的待发气泡。
 */
export interface StreamUserMessageChunk {
  type: 'user_message';
  /** 新落库的 user 消息 id（等于 `message_v2` 主键，供客户端去重）。 */
  messageId: string;
  text: string;
  /**
   * 用户长输入自动落盘后的文件索引（网关 `metadata.userInputFile`）。
   *
   * 存在时：客户端把这条用户气泡渲染成文件索引卡，并按索引文本估算上下文用量。
   */
  userInputFile?: UserInputFileMeta;
  /** 来源待发队列条目 id；正常发送的用户轮不会带该字段。 */
  queueItemId?: string;
  eventId?: string;
  runId?: string;
  occurredAt?: number;
}

export type StreamChunk =
  | StreamTextChunk
  | StreamThinkingStartChunk
  | StreamThinkingChunk
  | StreamThinkingEndChunk
  | StreamToolCallChunk
  | StreamToolSearchChunk
  | StreamUpstreamRouteChunk
  | StreamRunAcceptedChunk
  | StreamDoneChunk
  | StreamErrorChunk;

export type RunEvent =
  | StreamChunk
  | StreamToolResultChunk
  | StreamPermissionAskedChunk
  | StreamPermissionRepliedChunk
  | StreamQuestionAskedChunk
  | StreamQuestionRepliedChunk
  | StreamTaskUpdateChunk
  | StreamSessionChildChunk
  | StreamCompactionChunk
  | StreamUsageChunk
  | StreamAuditRefChunk
  | StreamToolProgressChunk
  | StreamTerminalStartedChunk
  | StreamTerminalOutputChunk
  | StreamTerminalExitedChunk
  | StreamUserMessageChunk;

export interface RunEventCursor {
  clientRequestId: string;
  seq: number;
}

export type RunEventBookend =
  | {
      kind: 'run_completed';
      terminal: true;
      replayable: true;
      stopReason: StreamDoneChunk['stopReason'];
    }
  | {
      kind: 'run_cancelled';
      terminal: true;
      replayable: true;
      stopReason: 'cancelled';
      /**
       * Optional cancellation summary mirroring the matching `done`
       * chunk. Persisted alongside the envelope so a UI replaying
       * historical run events (timeline, transcript) can still
       * reconstruct "stopped by parent / cascade hit N children"
       * information after the live stream is gone (T-CANCEL-07,
       * workflow 260509).
       */
      cancellation?: StreamCancellationSummary;
    }
  | {
      kind: 'run_failed';
      terminal: true;
      replayable: true;
    }
  | {
      kind: 'interaction_wait';
      terminal: false;
      replayable: true;
      interactionType: 'permission' | 'question';
      requestId: string;
    }
  | {
      kind: 'interaction_resumed';
      terminal: false;
      replayable: false;
      interactionType: 'permission' | 'question';
      requestId: string;
    }
  | {
      kind: 'tool_handoff';
      terminal: false;
      replayable: false;
      stopReason: 'tool_use';
    }
  | {
      kind: 'permission_paused';
      terminal: false;
      replayable: true;
      stopReason: 'tool_permission';
    };

export interface EventEnvelope<TPayload = unknown, TAggregateType extends string = string> {
  eventId: string;
  aggregateType: TAggregateType;
  aggregateId: string;
  seq: number;
  version: number;
  causationId?: string;
  timestamp: number;
  payload: TPayload;
}

export interface RunEventEnvelopePayload {
  clientRequestId?: string;
  cursor?: RunEventCursor;
  deliveryState: TaskRunRecord['deliveryState'];
  outputOffset: number;
  bookend?: RunEventBookend;
  event: RunEvent;
}

export type RunEventEnvelope = EventEnvelope<RunEventEnvelopePayload, 'run'>;

export interface ApiError {
  code: string;
  message: string;
  retryable: boolean;
  statusCode?: number;
}

export function isRetryableError(error: ApiError): boolean {
  return error.retryable;
}

// ---------------------------------------------------------------------------
/**
 * 关联模型：将一次工具调用追踪条目锚定到 session + request + toolCall 三元组。
 *
 * sessionId        —— 会话唯一 ID（来自 sessions 表）
 * clientRequestId  —— 客户端请求 ID（session_messages.client_request_id 或
 *                      session_run_events.client_request_id）
 * requestId        —— 网关侧请求 ID（request_workflow_logs.request_id）
 * toolCallId       —— 工具调用 ID（ToolCallContent.toolCallId）
 *
 * 三元组完整时可做精确跨表 JOIN；部分缺失时按已有字段降级查询。
 */
export interface ToolCallTraceKey {
  sessionId: string;
  toolCallId: string;
  clientRequestId?: string;
  requestId?: string;
}

/**
 * 可被可观测性层消费的工具调用追踪条目（完整描述一次工具调用）。
 */
export interface ToolCallTraceEntry extends ToolCallTraceKey, ToolCallObservabilityAnnotation {
  /** 工具调用发生的毫秒时间戳（来源：session_run_events.occurred_at_ms）*/
  occurredAt?: number;
}

export {
  buildReasoningBlockKey,
  cleanReasoningInlineText,
  extractReasoningHeading,
  extractReasoningPreview,
  getReasoningHint,
  getReasoningLabel,
  mergeReasoningDisplayBlocks,
  REASONING_COLOR_TOKENS,
  REASONING_UI_TOKENS,
} from './reasoning-ui.js';

export type { MergedReasoningDisplayBlock, ReasoningDisplayBlock } from './reasoning-ui.js';

export type {
  BrowserLiveAckMessage,
  BrowserLiveA11yNode,
  BrowserLiveA11yPayload,
  BrowserLiveChannel,
  BrowserLiveClientMessage,
  BrowserLiveClipboardPayload,
  BrowserLiveConsoleLevel,
  BrowserLiveConsolePayload,
  BrowserLiveControlMessage,
  BrowserLiveDeviceMessage,
  BrowserLiveDevicePayload,
  BrowserLiveDomNode,
  BrowserLiveDomPayload,
  BrowserLiveEnvelope,
  BrowserLiveBinaryFramePayload,
  BrowserLiveErrorPayload,
  BrowserLiveFrameBinaryHeader,
  BrowserLiveFramePayload,
  BrowserLiveHelloPayload,
  BrowserLiveInputMessage,
  BrowserLiveNavPayload,
  BrowserLiveNetworkPayload,
  BrowserLiveNodePayload,
  BrowserLivePageExtractPayload,
  BrowserLiveScreenshotPayload,
  BrowserLiveScrollPayload,
  BrowserLiveTouchPoint,
} from './browser-live.js';
export {
  BROWSER_LIVE_BINARY_FRAME_KIND,
  BROWSER_LIVE_HIGH_WATER_FRAMES,
  BROWSER_LIVE_MAX_FRAME_BYTES,
  BROWSER_LIVE_REST_PREFIX,
  BROWSER_LIVE_WS_PATH,
} from './browser-live.js';
export {
  SLIM_DIFF_TEXT_MAX_CHARS,
  SLIM_STRING_MAX_CHARS,
  STORED_TOOL_OUTPUT_TRUNCATION_NOTICE,
  TOOL_OUTPUT_TRUNCATION_MARKER_PREFIX,
  TOOL_OUTPUT_TRUNCATION_MARKER_SUFFIX,
  findToolOutputTruncation,
  findToolOutputTruncationDeep,
  formatToolOutputTruncationMarker,
  stripToolOutputTruncation,
  stripToolOutputTruncationDeep,
  truncateToSlimBudget,
} from './tool-output-truncation.js';
export { ESTIMATED_IMAGE_TOKENS, TEXT_CHARS_PER_TOKEN } from './token-estimate.js';
export { decodeEscapedText, summarizeCallPreview } from './call-preview-summary.js';
export type { CallPreviewKind, CallPreviewSummary } from './call-preview-summary.js';

// 被截断 JSON 的结构修复：**唯一实现**。`shared-ui` 与 `apps/web` 从这里 re-export，
// 网关的 `/recovery` 瘦身也直接引用 —— 三处各写一份必然漂移，而漂移的表现是「同一条
// 结论在两种视图里修复结果不一样」。
export type { TolerantJson } from './truncated-json.js';
export { parseJsonTolerant, repairTruncatedJson } from './truncated-json.js';

export type {
  ChannelCapabilityToolGroupKey,
  ChannelCapabilityContextToolPromptInjections,
  NormalizedChannelCapabilityContextToolPromptInjections,
} from './channel-capability-tool-groups.js';
export {
  CHANNEL_CAPABILITY_TOOL_GROUP_KEYS,
  CHANNEL_CAPABILITY_TOOL_GROUP_CONTRACT,
  DEFAULT_CHANNEL_CAPABILITY_CONTEXT_TOOL_PROMPT_INJECTIONS,
  normalizeChannelCapabilityContextToolPromptInjections,
  resolveChannelCapabilityToolGroup,
} from './channel-capability-tool-groups.js';

// 能力目录去重：**唯一实现**。网关（`/capabilities`、提示词能力目录、会话概览）
// 与前端（`/` 触发的能力候选列表）都从这里取同一套判定标准，避免两端各写一份
// 归一化/优先级、随后漂移成「同一技能在两个视图里是两行」。
export type {
  CapabilityDedupeOptions,
  CapabilityDedupeResult,
  CapabilityDedupeDroppedEntry,
} from './capability-dedupe.js';
export {
  CAPABILITY_SOURCE_PRIORITY,
  UNKNOWN_CAPABILITY_SOURCE_PRIORITY,
  dedupeCapabilities,
  dedupeCapabilitiesByLabel,
  normalizeCapabilityLabel,
  resolveCapabilitySourcePriority,
} from './capability-dedupe.js';

export type { UserInputFileMeta } from './user-input-file-reference.js';
export {
  USER_INPUT_FILE_METADATA_KEY,
  USER_INPUT_FILE_OUTLINE_ENTRY_MAX_CHARS,
  USER_INPUT_FILE_OUTLINE_MAX_ENTRIES,
  USER_INPUT_FILE_PREVIEW_MAX_CHARS,
  buildUserInputFileIndexText,
  buildUserInputFilePreview,
  extractUserInputFileOutline,
  formatUserInputFileBytes,
  readUserInputFileMeta,
} from './user-input-file-reference.js';
export type { ServerTimestampInput } from './server-timestamp.js';
export {
  SQLITE_UTC_DATETIME_PATTERN,
  formatServerDate,
  formatServerDateTime,
  formatServerTime,
  parseServerTimestamp,
  toServerDate,
  toServerIsoString,
} from './server-timestamp.js';

export type { TeamHandoffSummaryInput } from './team-task-summary.js';
export {
  cleanUserFacingResultSummary,
  cleanUserFacingTaskTitle,
  formatTeamHandoffSummary,
} from './team-task-summary.js';
