import { createHash } from 'node:crypto';
import {
  listIntegratedResourceAgents,
  listResourceSoulDescriptors,
  listSystemBuiltinAgentDescriptors,
} from '@openAwork/resources/node';
import {
  AGENTDOCS_PLAN_HANDOFF_SYSTEM_PROMPT,
  CLARIFY_LSP_TOOL_GUIDANCE_SYSTEM_PROMPT,
  DIALOGUE_MODE_INSTRUCTION_PRIORITY_SYSTEM_PROMPT,
  DIALOGUE_MODE_SYSTEM_PROMPTS,
  EXECUTABLE_MODE_COMMON_DISCIPLINE_SYSTEM_PROMPT,
  HARNESS_TOOL_CALL_DISCIPLINE_PTC_SYSTEM_PROMPT,
  HARNESS_TOOL_CALL_DISCIPLINE_SYSTEM_PROMPT,
  LSP_TOOL_GUIDANCE_SYSTEM_PROMPT,
  PTC_TOOL_SELECTION_SYSTEM_PROMPT,
  MODE_REFERRAL_SYSTEM_PROMPT,
  TOOL_OUTPUT_REFERENCE_SYSTEM_PROMPT,
  WEB_SEARCH_ROUTING_SYSTEM_PROMPT,
  YOLO_MODE_SYSTEM_PROMPT,
  buildWebSearchRoutingSystemPrompt,
} from '../routes/stream-system-prompts.js';
import { WORKFLOW_ROLE_PROMPTS, WORKFLOW_ROLE_LAYERS } from '../handoff/workflow/role-prompts.js';
import { ROUTER_CLASSIFICATION_SYSTEM_PROMPT } from '../handoff/runner/reception-router.js';
import { INTERACTION_AGENT_PROMPT_TEMPLATE } from '../handoff/runner/reception-orchestrator.js';
import { CONSTITUTION_CHECK_SYSTEM_PROMPT } from '../handoff/runner/pm2-runner.js';
import {
  QUALITY_REVIEW_SYSTEM_PROMPT,
  SPEC_REVIEW_SYSTEM_PROMPT,
} from '../handoff/workflow/review-aggregator.js';
import {
  PLANNING_INVESTIGATION_SYSTEM_PROMPT,
  PLANNING_INVESTIGATION_WRAP_UP_SYSTEM_PROMPT,
} from '../handoff/runner/planning-investigation.js';
import { SESSION_TITLE_SYSTEM_PROMPT } from '../session/session-title-llm.js';
import {
  PM1_PLAN_ROLE_INSTRUCTION,
  PM1_TASKS_ROLE_INSTRUCTION,
} from '../team-phase-c-content/plan-template.js';
import { PM1_SPEC_ROLE_INSTRUCTION } from '../team-phase-c-content/spec-template.js';
import {
  PM1_EXECUTOR_ROLE_INSTRUCTION,
  PM1_REVIEWER_ROLE_INSTRUCTION,
} from '../handoff/runner/role-instructions.js';
import { PM2_PLAN_FIX_SYSTEM_PROMPT } from '../handoff/runner/pm2-runner.js';
import { ORCHESTRATION_DEPTH_SYSTEM_PROMPT } from '../handoff/runner/orchestration-depth.js';
import {
  DISPATCH_EXECUTION_PROMPT,
  DISPATCH_PLANNING_PROMPT,
} from '../dispatch/dispatch-generation.js';
import { buildDynamicOrchestratorPrompt } from '../agent/dynamic-agent-prompt-builder.js';

export type BuiltInPromptKind =
  | 'dialogue-mode'
  | 'shared-policy'
  | 'system-guidance'
  | 'system-agent-role'
  | 'resource-agent-role'
  | 'channel-persona'
  | 'team-role'
  | 'internal-specialist';

export interface BuiltInPromptRecord {
  readonly id: string;
  readonly kind: BuiltInPromptKind;
  readonly version: string;
  readonly purpose: string;
  /** file path relative to resources root or gateway src root, followed by `#source symbol`. */
  readonly source: string;
  readonly sha256: string;
  readonly content: string;
}

function definePrompt(
  id: string,
  kind: BuiltInPromptKind,
  purpose: string,
  source: string,
  content: string,
  version: string,
): BuiltInPromptRecord {
  return {
    id,
    kind,
    version,
    purpose,
    source,
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    content,
  };
}

/** 主对话固定策略/对话模式提示词；角色资源另由 BUILT_IN_ROLE_PROMPT_CATALOG 登记。 */
export const BUILT_IN_PROMPT_CATALOG: readonly BuiltInPromptRecord[] = [
  definePrompt(
    'dialogue.clarify',
    'dialogue-mode',
    '只读澄清、决策树提问与方案审批门控',
    'routes/dialogue-mode-prompts/clarify.ts#CLARIFY_DIALOGUE_MODE_PROMPT',
    DIALOGUE_MODE_SYSTEM_PROMPTS.clarify,
    '1.0.0',
  ),
  definePrompt(
    'dialogue.coding',
    'dialogue-mode',
    '快速实现导向的工程执行模式',
    'routes/dialogue-mode-prompts/coding.ts#CODING_DIALOGUE_MODE_PROMPT',
    DIALOGUE_MODE_SYSTEM_PROMPTS.coding,
    '1.0.0',
  ),
  definePrompt(
    'dialogue.programmer',
    'dialogue-mode',
    '分析、设计、实现、验证闭环的工程协作模式',
    'routes/dialogue-mode-prompts/programmer.ts#PROGRAMMER_DIALOGUE_MODE_PROMPT',
    DIALOGUE_MODE_SYSTEM_PROMPTS.programmer,
    '1.0.0',
  ),
  definePrompt(
    'shared.instruction-priority',
    'shared-policy',
    '多来源提示词冲突时的优先级',
    'routes/dialogue-mode-prompts/shared.ts#DIALOGUE_MODE_INSTRUCTION_PRIORITY_SYSTEM_PROMPT',
    DIALOGUE_MODE_INSTRUCTION_PRIORITY_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'shared.executable-discipline',
    'shared-policy',
    '编程与程序员模式共用的工程纪律',
    'routes/dialogue-mode-prompts/shared.ts#EXECUTABLE_MODE_COMMON_DISCIPLINE_SYSTEM_PROMPT',
    EXECUTABLE_MODE_COMMON_DISCIPLINE_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'shared.mode-referral',
    'shared-policy',
    '遇到需求歧义或方案失效时的模式回流策略',
    'routes/dialogue-mode-prompts/shared.ts#MODE_REFERRAL_SYSTEM_PROMPT',
    MODE_REFERRAL_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'shared.agentdocs-handoff',
    'shared-policy',
    '澄清方案交接到执行模式时的计划登记流程',
    'routes/dialogue-mode-prompts/shared.ts#AGENTDOCS_PLAN_HANDOFF_SYSTEM_PROMPT',
    AGENTDOCS_PLAN_HANDOFF_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'system.tool-output-reference',
    'system-guidance',
    '恢复被折叠工具输出全文的引用读取策略',
    'routes/stream-system-prompts.ts#TOOL_OUTPUT_REFERENCE_SYSTEM_PROMPT',
    TOOL_OUTPUT_REFERENCE_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'system.tool-call-discipline',
    'system-guidance',
    '并行调用、工具目录与调用边界',
    'routes/stream-system-prompts.ts#HARNESS_TOOL_CALL_DISCIPLINE_SYSTEM_PROMPT',
    HARNESS_TOOL_CALL_DISCIPLINE_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'system.tool-call-discipline-ptc',
    'system-guidance',
    'PTC 开启时的工具调用纪律（多步编排优先 run_code，batch 仅用于独立且需逐条查看的调用）',
    'routes/stream-system-prompts.ts#HARNESS_TOOL_CALL_DISCIPLINE_PTC_SYSTEM_PROMPT',
    HARNESS_TOOL_CALL_DISCIPLINE_PTC_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'system.ptc-tool-selection',
    'system-guidance',
    'PTC 开启时 run_code、batch 与直接工具调用的选择策略',
    'routes/stream-system-prompts.ts#PTC_TOOL_SELECTION_SYSTEM_PROMPT',
    PTC_TOOL_SELECTION_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'system.web-search-flat',
    'system-guidance',
    'flat MCP 工具面下的网页与代码搜索路由',
    'routes/stream-system-prompts.ts#WEB_SEARCH_ROUTING_SYSTEM_PROMPT',
    WEB_SEARCH_ROUTING_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'system.web-search-legacy',
    'system-guidance',
    'legacy MCP 包装工具面下的网页与代码搜索路由',
    'routes/stream-system-prompts.ts#buildWebSearchRoutingSystemPrompt',
    buildWebSearchRoutingSystemPrompt({ flatMcpToolsEnabled: false }),
    '1.0.0',
  ),
  definePrompt(
    'system.lsp-guidance',
    'system-guidance',
    '默认模式的 Codegraph/LSP 查询与重命名纪律',
    'routes/stream-system-prompts.ts#LSP_TOOL_GUIDANCE_SYSTEM_PROMPT',
    LSP_TOOL_GUIDANCE_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'system.clarify-lsp-guidance',
    'system-guidance',
    '澄清模式下只读的 Codegraph/LSP 查询纪律',
    'routes/stream-system-prompts.ts#CLARIFY_LSP_TOOL_GUIDANCE_SYSTEM_PROMPT',
    CLARIFY_LSP_TOOL_GUIDANCE_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'system.yolo-mode',
    'system-guidance',
    'YOLO 执行偏好的轻量提醒',
    'routes/stream-system-prompts.ts#YOLO_MODE_SYSTEM_PROMPT',
    YOLO_MODE_SYSTEM_PROMPT,
    '1.0.0',
  ),
];

/** Role/resource prompts that participate in runtime agent selection or role routing. */
const RESOURCE_ROLE_RECORDS: readonly BuiltInPromptRecord[] = [
  ...listSystemBuiltinAgentDescriptors().map((agent) =>
    definePrompt(
      `system-agent.${agent.name}`,
      'system-agent-role',
      `系统内置 Agent：${agent.description}`,
      `packages/resources/resources/agents/builtin/${agent.name}.md#body`,
      agent.systemPrompt,
      '1.0.0',
    ),
  ),
  ...listIntegratedResourceAgents().map((agent) =>
    definePrompt(
      `resource-agent.${agent.name.replace(/^resource-/u, '')}`,
      'resource-agent-role',
      `集成资源 Agent：${agent.description}`,
      `packages/resources/resources/agents/reference/${agent.name.replace(/^resource-/u, '')}.md#body`,
      agent.systemPrompt,
      '1.0.0',
    ),
  ),
  ...listResourceSoulDescriptors().map((soul) => {
    const soulName = soul.name.replace(/^resource-soul-/u, '');
    return definePrompt(
      `channel-soul.${soulName}`,
      'channel-persona',
      `消息渠道人设：${soul.description}`,
      `packages/resources/resources/souls/reference/${soulName}.md#body`,
      soul.content,
      '1.0.0',
    );
  }),
];

const TEAM_WORKFLOW_ROLE_RECORDS: readonly BuiltInPromptRecord[] = WORKFLOW_ROLE_LAYERS.map(
  (role) =>
    definePrompt(
      `team-workflow-role.${role}`,
      'team-role',
      `模板驱动角色合同（runner 由 OPENAWORK_TEAM_WORKFLOW_DRIVEN=1 控制）：${role}`,
      'handoff/workflow/role-prompts.ts#WORKFLOW_ROLE_PROMPTS',
      WORKFLOW_ROLE_PROMPTS[role],
      '1.0.0',
    ),
);

const INTERNAL_SPECIALIST_RECORDS: readonly BuiltInPromptRecord[] = [
  definePrompt(
    'internal.reception-router',
    'internal-specialist',
    'reception 路由分类器：从用户意图选择 direct/light/orchestrate/clarify/resume。',
    'handoff/runner/reception-router.ts#ROUTER_CLASSIFICATION_SYSTEM_PROMPT',
    ROUTER_CLASSIFICATION_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.interaction-agent',
    'internal-specialist',
    '团队 reception 的结构化意图改写模板；运行时插入用户意图与上下文。',
    'handoff/runner/reception-orchestrator.ts#INTERACTION_AGENT_PROMPT_TEMPLATE',
    INTERACTION_AGENT_PROMPT_TEMPLATE('{{intent}}', '{{context}}'),
    '1.0.0',
  ),
  definePrompt(
    'internal.constitution-check',
    'internal-specialist',
    'PM2 对计划中明确违反宪法禁止项的硬门禁。',
    'handoff/runner/pm2-runner.ts#CONSTITUTION_CHECK_SYSTEM_PROMPT',
    CONSTITUTION_CHECK_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.spec-review',
    'internal-specialist',
    '对照 spec 验收场景检查实现证据。',
    'handoff/workflow/review-aggregator.ts#SPEC_REVIEW_SYSTEM_PROMPT',
    SPEC_REVIEW_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.quality-review',
    'internal-specialist',
    '按质量、安全与宪法要求评审变更证据。',
    'handoff/workflow/review-aggregator.ts#QUALITY_REVIEW_SYSTEM_PROMPT',
    QUALITY_REVIEW_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.planning-investigation',
    'internal-specialist',
    'PM1 规划前的只读项目调查协议。',
    'handoff/runner/planning-investigation.ts#PLANNING_INVESTIGATION_SYSTEM_PROMPT',
    PLANNING_INVESTIGATION_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.session-title',
    'internal-specialist',
    '生成会话标题与 emoji 的内部提示词。',
    'session/session-title-llm.ts#SESSION_TITLE_SYSTEM_PROMPT',
    SESSION_TITLE_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.planning-investigation-wrap-up',
    'internal-specialist',
    'PM1 只读调查的收尾充分性判定协议。',
    'handoff/runner/planning-investigation.ts#PLANNING_INVESTIGATION_WRAP_UP_SYSTEM_PROMPT',
    PLANNING_INVESTIGATION_WRAP_UP_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.pm1-spec',
    'internal-specialist',
    'PM1 将用户意图转成结构化 spec 的生成指令。',
    'team-phase-c-content/spec-template.ts#PM1_SPEC_ROLE_INSTRUCTION',
    PM1_SPEC_ROLE_INSTRUCTION,
    '1.0.0',
  ),
  definePrompt(
    'internal.pm1-plan',
    'internal-specialist',
    'PM1 将 spec 转成有映射、守卫和验收证据的 plan。',
    'team-phase-c-content/plan-template.ts#PM1_PLAN_ROLE_INSTRUCTION',
    PM1_PLAN_ROLE_INSTRUCTION,
    '1.0.0',
  ),
  definePrompt(
    'internal.pm1-tasks',
    'internal-specialist',
    'PM1 根据 plan/spec 生成可派发、可追踪的 tasks 清单。',
    'team-phase-c-content/plan-template.ts#PM1_TASKS_ROLE_INSTRUCTION',
    PM1_TASKS_ROLE_INSTRUCTION,
    '1.0.0',
  ),
  definePrompt(
    'internal.pm1-executor-protocol',
    'internal-specialist',
    'handoff executor 的用户消息角色指令与执行证据协议。',
    'handoff/runner/role-instructions.ts#PM1_EXECUTOR_ROLE_INSTRUCTION',
    PM1_EXECUTOR_ROLE_INSTRUCTION,
    '1.0.0',
  ),
  definePrompt(
    'internal.pm1-reviewer-protocol',
    'internal-specialist',
    'handoff reviewer 的用户消息角色指令与结构化审查协议。',
    'handoff/runner/role-instructions.ts#PM1_REVIEWER_ROLE_INSTRUCTION',
    PM1_REVIEWER_ROLE_INSTRUCTION,
    '1.0.0',
  ),
  definePrompt(
    'internal.pm2-plan-fix',
    'internal-specialist',
    'PM2 根据宪法检查违反项修订 plan 的角色提示词。',
    'handoff/runner/pm2-runner.ts#PM2_PLAN_FIX_SYSTEM_PROMPT',
    PM2_PLAN_FIX_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.orchestration-depth',
    'internal-specialist',
    'reception 对规则无法判断的请求判定实际编排深度。',
    'handoff/runner/orchestration-depth.ts#ORCHESTRATION_DEPTH_SYSTEM_PROMPT',
    ORCHESTRATION_DEPTH_SYSTEM_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.dispatch-planning',
    'internal-specialist',
    '个人文档派工助手将受限文档目标拆成可并行事项。',
    'dispatch/dispatch-generation.ts#DISPATCH_PLANNING_PROMPT',
    DISPATCH_PLANNING_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.dispatch-execution',
    'internal-specialist',
    '个人文档派工执行仅基于提供材料回答的角色协议。',
    'dispatch/dispatch-generation.ts#DISPATCH_EXECUTION_PROMPT',
    DISPATCH_EXECUTION_PROMPT,
    '1.0.0',
  ),
  definePrompt(
    'internal.orchestrator-routing',
    'internal-specialist',
    '编排型系统 Agent 的按需委派指引，角色目录由共享 Agent 元数据生成。',
    'agent/dynamic-agent-prompt-builder.ts#buildDynamicOrchestratorPrompt',
    buildDynamicOrchestratorPrompt(),
    '1.0.0',
  ),
];

export const BUILT_IN_ROLE_PROMPT_CATALOG: readonly BuiltInPromptRecord[] = [
  ...RESOURCE_ROLE_RECORDS,
  ...TEAM_WORKFLOW_ROLE_RECORDS,
  ...INTERNAL_SPECIALIST_RECORDS,
];

export const BUILT_IN_PROMPT_CATALOG_BY_ID: ReadonlyMap<string, BuiltInPromptRecord> = new Map(
  [...BUILT_IN_PROMPT_CATALOG, ...BUILT_IN_ROLE_PROMPT_CATALOG].map((prompt) => [
    prompt.id,
    prompt,
  ]),
);

/** Frozen initial fingerprints for built-in resource roles; prompted-text edits require review. */
export const BUILT_IN_ROLE_PROMPT_BASELINES: Readonly<
  Record<string, { version: string; sha256: string }>
> = {
  'system-agent.build': {
    version: '1.0.0',
    sha256: '91024a685f97d36dd4f840fd29cd71e629e8050079044003c8aed1aa75e088c4',
  },
  'system-agent.plan': {
    version: '1.0.0',
    sha256: '6c9f8076c94d60f7686e6b8859daf9508292359cc6dcad069a0f44b991b66b60',
  },
  'system-agent.general': {
    version: '1.0.0',
    sha256: '2dd3540eb7c1e306e25ab016987624e0ba33b946d1c3afaccedb38397a37a68a',
  },
  'system-agent.explore': {
    version: '1.0.0',
    sha256: '2bfddf0293abac28f3d6fc7b8e06433c7ab89bd73fc5dedbeb88cd78081dcd40',
  },
  'system-agent.sisyphus': {
    version: '1.0.0',
    sha256: '79b493ed392b3d069142881512ffe7e2440e1c4360bd41f03c011fa7b0f4a6ba',
  },
  'system-agent.hephaestus': {
    version: '1.0.0',
    sha256: '8c875becbc2c6b709033fecd586a64dd5323fcf0c014eca31dcb122cb029b042',
  },
  'system-agent.prometheus': {
    version: '1.0.0',
    sha256: '9b01ff9501a6fdb56c1f0aa212852c0c205129ca5979fb000a657f0c1f927ca3',
  },
  'system-agent.oracle': {
    version: '1.0.0',
    sha256: '6ac75f417e44a64e70a8adca8cf5051a6b03dbe98f00e163e1d7f45ccf977253',
  },
  'system-agent.zeus': {
    version: '1.0.0',
    sha256: '4fee672234d71a3bbaa17de6e720663e4c99f0f9fbecba4a908aba27336acd69',
  },
  'system-agent.librarian': {
    version: '1.0.0',
    sha256: '9a8f9c96e405fb3af0b00e147bdc70abba5c5b35cd1861b3ba9ef3b5b397c34c',
  },
  'system-agent.metis': {
    version: '1.0.0',
    sha256: 'b63cabcfad1b145660694ed61be921a9bd70b14b82c6b92ccaa1342feafc3898',
  },
  'system-agent.momus': {
    version: '1.0.0',
    sha256: '6d70441de57460590b5e36b380a5beb7395d4536769206cc4c080a1a32136876',
  },
  'system-agent.atlas': {
    version: '1.0.0',
    sha256: '30b76f21ae9aab67a362d4e5739ffa5e23c47b856533004bf54dcac831aa3bf5',
  },
  'system-agent.multimodal-looker': {
    version: '1.0.0',
    sha256: 'a1f00af9b455ae5edb15202a45d94cfabc9fa52b51385a4d039fdf3f6b2d98df',
  },
  'system-agent.sisyphus-junior': {
    version: '1.0.0',
    sha256: 'bb342dfa75fe9a47119740dda5b1a4e35b8975173cbfa4c48793f6df4f81eddc',
  },
  'system-agent.scout': {
    version: '1.0.0',
    sha256: 'd4f0efb88d99ac002df33448f9399c59ce2d87247c586f3d823687e5b95d621a',
  },
  'system-agent.web-researcher': {
    version: '1.0.0',
    sha256: 'f7d59c7eed0e52951b7ab72486b52ca0fe9ad5bdb38f6b81b337996612b8a02a',
  },
  'resource-agent.api-designer': {
    version: '1.0.0',
    sha256: '15652e07afb384ca59fe2f8d0a568ac5d0758fad6ff66e76c6913a493cc4ae0c',
  },
  'resource-agent.architect-reviewer': {
    version: '1.0.0',
    sha256: '475b4bab1b10bc38153c113533701362ba5a6bef4942120eb4f2136c594e6dbd',
  },
  'resource-agent.code-reviewer': {
    version: '1.0.0',
    sha256: 'b26dde9881c18a04aa04247a3950b03b28bab492efd18395a50896fc1792bdc6',
  },
  'resource-agent.copywriter': {
    version: '1.0.0',
    sha256: '5a8aa47461906f72d88459d6a49fe8d4bf7d40144ed185b13c8c7920fc2e7e15',
  },
  'resource-agent.data-analyst': {
    version: '1.0.0',
    sha256: '57c6c086044097ba1f9d0ae7d114b4ab97c1decc901d1549b55865b99402580b',
  },
  'resource-agent.debugger': {
    version: '1.0.0',
    sha256: 'feb45042205ee1bd07a21ad1bf42b014d6e2b4e8bc2f0a7c8d8f4a0f280595b6',
  },
  'resource-agent.frontend-developer': {
    version: '1.0.0',
    sha256: '348e81ca10ce826d7ac47a96dd37da99ea21eb4cb09b6abfb7e294ab4ee69565',
  },
  'resource-agent.fullstack-developer': {
    version: '1.0.0',
    sha256: '9cdcfc81da934ed53ae5b44ffc761c9a53fa8e63543ff68d15ed1600715d4bcd',
  },
  'resource-agent.meeting-summarizer': {
    version: '1.0.0',
    sha256: '1c24ff9ad7192c3f8ba210e77526e4ed7d99ac7c1680225bb11c16f1d55bd794',
  },
  'resource-agent.performance-engineer': {
    version: '1.0.0',
    sha256: '4e8604eb17aa2a8e591d7fb00eee47e80b4efa6fea8614a44bb7e0d22891f0cd',
  },
  'resource-agent.refactor-expert': {
    version: '1.0.0',
    sha256: '34d3408cf7c1ba13db90f9af920b575d9e6cee52859696c5c9e56859142b8721',
  },
  'resource-agent.security-auditor': {
    version: '1.0.0',
    sha256: '1e23acc2ad8e8ab5cf156c599106a69a7a52f44590486658468f0a884ab9f93e',
  },
  'resource-agent.test-automator': {
    version: '1.0.0',
    sha256: 'd2b6dbc3b08af46992a5f2407e45e478720c5b9b00bac443020a5688ab7cdf9f',
  },
  'resource-agent.translator': {
    version: '1.0.0',
    sha256: 'b42da82be72a9dd55fe9a50f6fe59017cda7a1cf86ff56dd19fd29602a0642bf',
  },
  'channel-soul.balanced-collaborator': {
    version: '1.0.0',
    sha256: 'e29fa29ba787062e5fce7218e2708fe24c51f0969459e93115ffeba08b3b5c62',
  },
  'channel-soul.daily-life-assistant': {
    version: '1.0.0',
    sha256: '5d9ea120bae5a41d126dd7b7989ffc755968e7db838edf2d9c916bf09e2c057c',
  },
  'channel-soul.emotionally-attuned-companion': {
    version: '1.0.0',
    sha256: 'd31f91362ea6b3c5c0132f99e7e4657dba3452052d622c1b1088936cfb9392c8',
  },
  'channel-soul.product-strategy-operator': {
    version: '1.0.0',
    sha256: '7daecf93eca380d25d436c6cbf74f65ba233024e5b3330050b8c2bfbfcac4550',
  },
  'channel-soul.research-writing-strategist': {
    version: '1.0.0',
    sha256: 'bd9b6b60127bab365660eda03cde96000e62d3a54c27bb053b4d30f9f0b4cb71',
  },
  'channel-soul.senior-engineering-partner': {
    version: '1.0.0',
    sha256: '17e01eb18823725291d1265bc55873289fb2a5e7f0c5a32fa332c27f1f71e7fc',
  },
  'team-workflow-role.reception': {
    version: '1.0.0',
    sha256: '193d101ecdac292351072291fda5ff4d92a37106fc096ec2a6417330e42c721a',
  },
  'team-workflow-role.pm1': {
    version: '1.0.0',
    sha256: 'fde42c7c58305c51ca1cbccb7f876ef8288958edcaf95cebce87631b02f73609',
  },
  'team-workflow-role.pm2': {
    version: '1.0.0',
    sha256: '7e5c9f45f75a1e07a837e50e7ed5d08d67955491eb65ac5b9185655e1e2032cb',
  },
  'team-workflow-role.executor': {
    version: '1.0.0',
    sha256: '58c96eefd5cac805747ae33c4fdbcccefcd18f18ef2a4a3af5656fa0860561da',
  },
  'team-workflow-role.reviewer': {
    version: '1.0.0',
    sha256: '7aed8e4d53e967cd95eb3e4a8befb141eb1c4b88419e737b339bbf161e45b7e6',
  },
  'internal.reception-router': {
    version: '1.0.0',
    sha256: '9d5444839b0e9386caded6aae8f1f8ba7aacecbfdf5939adf6930196eb5b3a4f',
  },
  'internal.interaction-agent': {
    version: '1.0.0',
    sha256: '8c6b6254574fc4a1218ee85927b1f28b9ce30c2c5b921ee93a6644ba2773fb2d',
  },
  'internal.constitution-check': {
    version: '1.0.0',
    sha256: '72a478c2c18a1dbee5c1e4e3fbfd06a2d48abf8c8f034e1b0cffa73b5ff5a512',
  },
  'internal.spec-review': {
    version: '1.0.0',
    sha256: '98ab36785188013746aa9f58ee58b70cddfc4c11197b0b3a3ba3583cad667a63',
  },
  'internal.quality-review': {
    version: '1.0.0',
    sha256: '81c0caceac61b0dc8ea6c7d6129624c29c47b8089ee074ae93a29e19a8b6eb96',
  },
  'internal.planning-investigation': {
    version: '1.0.0',
    sha256: '79a1ee1f141ca36097804a9b5913fc2b0f415f6183ea359a241bc4efb3a70e68',
  },
  'internal.session-title': {
    version: '1.0.0',
    sha256: '5a045290b689707127529bef7fa2bdaf84e0a57ec6b9287c283a02544fc3b512',
  },
  'internal.planning-investigation-wrap-up': {
    version: '1.0.0',
    sha256: 'a7ac6f034ade45bca0f81c7eb03d88b18a3b75bea209879b83180df804b91540',
  },
  'internal.pm1-spec': {
    version: '1.0.0',
    sha256: 'ea7c9d835b14a541f42ebea3bd2ac536cb860c12a63bd780affacd5f2cf64cbe',
  },
  'internal.pm1-plan': {
    version: '1.0.0',
    sha256: '374f82bba8a7f5219efda3691d91362e5835ac1820528602c1b6b18900758a8e',
  },
  'internal.pm1-tasks': {
    version: '1.0.0',
    sha256: 'f03789ac955603520d3e98f1b465ee7933acbc84dcd34c8be0a2b44dea636ade',
  },
  'internal.pm1-executor-protocol': {
    version: '1.0.0',
    sha256: '40af476d7931b63d60b0c072999a39eaac2fca9983828f991323c3e9e38c9b03',
  },
  'internal.pm1-reviewer-protocol': {
    version: '1.0.0',
    sha256: 'ff38479784155da4cf330d6f8be00466f8b96c9e5365d15e9d6512ebedf336a5',
  },
  'internal.pm2-plan-fix': {
    version: '1.0.0',
    sha256: '60c1d5ab3399c182aaa92a7ad245984d51105ac4af4373a4c542c5569f32dc97',
  },
  'internal.orchestration-depth': {
    version: '1.0.0',
    sha256: '9dbd4a99fc07aedc77518a1a586cfeb5f75c2e62ddee3f6739ecbb0e067b5328',
  },
  'internal.dispatch-planning': {
    version: '1.0.0',
    sha256: '7c82775ea934af388edb78bacf0bc80da1e5f86cfe65703141249e1a36dd907e',
  },
  'internal.dispatch-execution': {
    version: '1.0.0',
    sha256: 'cf96d1c12b93661085b6dd157d5a68f75cc9cdbe178fc12a1f28a6a2bdccbaa2',
  },
  'internal.orchestrator-routing': {
    version: '1.0.0',
    sha256: 'fa3d158b7f83e8b0bfabb96a449fd06d9f0db7dd955b897ee2fb91f3faf7d7c9',
  },
};

/**
 * Reviewed content fingerprints. Update the version and this baseline in the same change as a
 * deliberate prompt edit; the catalog's computed hash alone is not a drift detector.
 */
export const BUILT_IN_PROMPT_BASELINES: Readonly<
  Record<string, { version: string; sha256: string }>
> = {
  'dialogue.clarify': {
    version: '1.0.0',
    sha256: 'a8341244f493678b3f2eee308072c3f33184824b56af5c70bd9cd9b1f1a0de7d',
  },
  'dialogue.coding': {
    version: '1.0.0',
    sha256: '6bc27ffebe692137e941ff8322008781c3c0f2b4a047b38ce440a8e5c5712c43',
  },
  'dialogue.programmer': {
    version: '1.0.0',
    sha256: 'd59e32549c8095ab8b2504cf2fe9990a86b019c4c14d2fe0628dbf4fdeae5fb1',
  },
  'shared.instruction-priority': {
    version: '1.0.0',
    sha256: '604fb773ea26eaabd3119a25334c5c56c78f333af1ed9fad36e80534694cb1b2',
  },
  'shared.executable-discipline': {
    version: '1.0.0',
    sha256: 'e2cd9c7f6ed1bc7dabfd0e7d810afa0360bc50298bf4bca1bb9d00bbb3f1f718',
  },
  'shared.mode-referral': {
    version: '1.0.0',
    sha256: 'e1b3bf62ebd2b830d0c5c8df2184fcbda21a236217349e922ec1f68f33f984e1',
  },
  'shared.agentdocs-handoff': {
    version: '1.0.0',
    sha256: '8ebe776bff87845e1cebe89a1ef507f5ea591adb76f88bf9f14334a1ac034263',
  },
  'system.tool-output-reference': {
    version: '1.0.0',
    sha256: '4018d83de2c305ba6049f061c7362b400a62723e11b76d3a170b7c0852ec9ddf',
  },
  'system.tool-call-discipline': {
    version: '1.0.0',
    sha256: '747aa302ded76ed3757d71d9e5a30f6640cf072ac3d404d510e8ee3f1c8d2be6',
  },
  'system.tool-call-discipline-ptc': {
    version: '1.0.0',
    sha256: '2252cde18b8b7ea5e2ad1b5b8817d672ed9d60b0d7da4990b0e769a46ad46ef2',
  },
  'system.ptc-tool-selection': {
    version: '1.0.0',
    sha256: 'bcdf7694c6c7bbec956ba71fc5ce41907db343216c2cb9d86fa9b7f93546b298',
  },
  'system.web-search-flat': {
    version: '1.0.0',
    sha256: 'b8fb03d7b0aa5082ac60435efee2646b56f27e88feccc2655aadd471e52a159c',
  },
  'system.web-search-legacy': {
    version: '1.0.0',
    sha256: '816b2ccd441ce43c86a9e826db38fdc9e413ba1745da4a82287fc0afeee2697e',
  },
  'system.lsp-guidance': {
    version: '1.0.0',
    sha256: '35aa4b45e7d78d3b7e520868442156d962c809c53d334495c381a90755a91dc4',
  },
  'system.clarify-lsp-guidance': {
    version: '1.0.0',
    sha256: 'bcec8e84cd70852e026f4aadb596a79e91e027d9293979b2403ddcee837dd045',
  },
  'system.yolo-mode': {
    version: '1.0.0',
    sha256: 'ce5c5b1babdf719826a2a72587054d2138efed1017a33945dbe0130382ff445a',
  },
};
